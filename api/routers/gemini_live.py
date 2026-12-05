import asyncio
import base64
import json
import os
import threading
import urllib.request
from typing import Dict, List, Optional

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from loguru import logger

from open_notebook.ai.models import model_manager
from open_notebook.domain.notebook import (
    resolve_notebook_scope,
    text_search,
    vector_search,
)

router = APIRouter()

DEFAULT_GEMINI_LIVE_MODEL = "gemini-3.8-live"
EXTENDED_THINKING_LIVE_MODEL = "gemini-3.8-live-extended-thinking"
SUPPORTED_GEMINI_LIVE_MODELS = {
    DEFAULT_GEMINI_LIVE_MODEL,
    EXTENDED_THINKING_LIVE_MODEL,
}
VALID_THINKING_LEVELS = {"low", "medium", "high"}
DEFAULT_GEMINI_LIVE_VOICE = "Kore"
BRIDGE_SEARCH_URL = os.getenv("OPEN_NOTEBOOK_BRIDGE_SEARCH_URL", "http://127.0.0.1:8088/v1/search")

# Keep system_instruction and turn payloads well within Gemini 3.8 Live's 128k-token
# window (dense API/code docs average ~2 chars/token), preventing 1007 errors.
MAX_SYSTEM_INSTRUCTION_CHARS = 110_000
MAX_TURN_TEXT_CHARS = 50_000
LIVE_TOOL_RAG_MAX_CHARS = 18_000


def _normalize_live_model(requested: Optional[str]) -> str:
    """Resolve requested model ID to a current Gemini 3.8 Live model."""
    m = (requested or "").strip()
    if m.startswith("models/"):
        m = m[len("models/") :]
    if m in SUPPORTED_GEMINI_LIVE_MODELS:
        return m
    if m:
        logger.info(
            f"Upgrading legacy/unsupported Gemini Live model {m!r} -> {DEFAULT_GEMINI_LIVE_MODEL!r}"
        )
    return DEFAULT_GEMINI_LIVE_MODEL


def _normalize_thinking_level(requested: Optional[str]) -> str:
    lvl = (requested or "low").strip().lower()
    return lvl if lvl in VALID_THINKING_LEVELS else "low"


async def _run_notebook_rag(
    query: str,
    notebook_id: str,
    allowed_parent_ids: Optional[List[str]] = None,
    max_chars: int = LIVE_TOOL_RAG_MAX_CHARS,
    limit: int = 12,
    minimum_score: float = 0.22,
) -> str:
    """Run vector RAG (with text fallback) scoped to the active notebook's checked items."""
    q = (query or "").strip()
    if not q or not notebook_id:
        return ""

    try:
        notebook_ids = await resolve_notebook_scope([notebook_id])
        results = []
        if await model_manager.get_embedding_model():
            results = await vector_search(
                keyword=q,
                results=limit,
                source=True,
                note=True,
                minimum_score=minimum_score,
                notebook_ids=notebook_ids,
            )
        if not results:
            results = await text_search(
                keyword=q,
                results=limit,
                source=True,
                note=True,
                notebook_ids=notebook_ids,
            )
    except Exception as exc:
        logger.warning(f"Gemini Live RAG search failed for query {q!r}: {exc}")
        return ""

    allowed_set = set(allowed_parent_ids or [])
    blocks: List[str] = []
    used = 0
    for item in results or []:
        pid = str(item.get("parent_id") or "")
        item_id = str(item.get("id") or "")
        if allowed_set and pid not in allowed_set and item_id not in allowed_set:
            continue

        title = str(item.get("title") or pid or "Source")
        sim = item.get("similarity")
        sim_str = f"{sim:.3f}" if isinstance(sim, (int, float)) else "n/a"
        raw_matches = item.get("matches") or item.get("content") or ""
        if isinstance(raw_matches, list):
            body = "\n\n".join(str(m) for m in raw_matches if m)
        else:
            body = str(raw_matches)
        body = body.strip()
        if not body:
            continue

        chunk = f"[Retrieved from: {title} | similarity={sim_str}]\n{body}"
        if used + len(chunk) > max_chars:
            remaining = max_chars - used
            if remaining > 400:
                blocks.append(chunk[:remaining])
            break
        blocks.append(chunk)
        used += len(chunk)

    return "\n\n".join(blocks)


def _sync_exa_search(query: str, num_results: int = 5, max_characters: int = 4500) -> str:
    payload = json.dumps(
        {"query": query, "num_results": num_results, "max_characters": max_characters}
    ).encode("utf-8")
    req = urllib.request.Request(
        BRIDGE_SEARCH_URL,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=12) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
    items = data.get("results") if isinstance(data, dict) else None
    if not isinstance(items, list) or not items:
        return ""
    blocks = []
    for item in items:
        title = str(item.get("title") or item.get("url") or "Web result")
        url = str(item.get("url") or "")
        text = str(item.get("text") or "").strip()
        blocks.append(f"[{title}]({url})\n{text}")
    return "\n\n".join(blocks)


async def _run_web_search(query: str) -> str:
    q = (query or "").strip()
    if not q:
        return ""
    try:
        return await asyncio.to_thread(_sync_exa_search, q)
    except Exception as exc:
        logger.warning(f"Gemini Live web search failed for query {q!r}: {exc}")
        return ""


def _get_env_gemini_key() -> str:
    return (
        os.getenv("GOOGLE_GEMINI_API")
        or os.getenv("GEMINI_API_KEY")
        or os.getenv("GOOGLE_API_KEY")
        or ""
    ).strip().strip('"').strip("'")


def _normalize_enum_str(val: object) -> Optional[str]:
    if val is None:
        return None
    if hasattr(val, "value"):
        return str(getattr(val, "value"))
    s = str(val)
    if "." in s:
        return s.rsplit(".", 1)[-1]
    return s


@router.get("/gemini-live/status")
async def gemini_live_status():
    key = _get_env_gemini_key()
    return {
        "configured": bool(key),
        "default_model": DEFAULT_GEMINI_LIVE_MODEL,
        "supported_models": [
            DEFAULT_GEMINI_LIVE_MODEL,
            EXTENDED_THINKING_LIVE_MODEL,
        ],
        "default_voice": DEFAULT_GEMINI_LIVE_VOICE,
        "key_source": "env" if key else "none",
        "features": {
            "async_function_calling": True,
            "extended_thinking": True,
            "context_window_compression": True,
            "session_resumption": True,
        },
    }


@router.websocket("/gemini-live/ws")
async def gemini_live_ws(websocket: WebSocket):
    await websocket.accept()

    try:
        from google import genai
        from google.genai import types
    except Exception as exc:
        await websocket.send_json(
            {"type": "error", "message": f"google-genai SDK not installed: {exc}"}
        )
        await websocket.close(code=1011)
        return

    try:
        raw_setup = await asyncio.wait_for(websocket.receive_text(), timeout=15.0)
        setup = json.loads(raw_setup)
    except Exception as exc:
        await websocket.send_json({"type": "error", "message": f"Invalid setup payload: {exc}"})
        await websocket.close(code=1008)
        return

    api_key = (setup.get("api_key") or "").strip() or _get_env_gemini_key()
    if not api_key:
        await websocket.send_json(
            {
                "type": "error",
                "message": "No Gemini API key configured in .env (GOOGLE_GEMINI_API / GEMINI_API_KEY).",
            }
        )
        await websocket.close(code=1008)
        return

    model = _normalize_live_model(setup.get("model"))
    is_extended_thinking = model == EXTENDED_THINKING_LIVE_MODEL
    thinking_level = _normalize_thinking_level(setup.get("thinking_level"))
    voice = (setup.get("voice") or DEFAULT_GEMINI_LIVE_VOICE).strip()
    enable_rag_tool = bool(setup.get("enable_rag_tool", False))
    enable_web_search = bool(setup.get("enable_web_search", False))
    resume_handle: Optional[str] = (setup.get("resume_handle") or "").strip() or None
    notebook_id: Optional[str] = (setup.get("notebook_id") or "").strip() or None
    raw_allowed = setup.get("allowed_parent_ids")
    allowed_parent_ids: List[str] = (
        [str(x) for x in raw_allowed if x] if isinstance(raw_allowed, list) else []
    )
    system_instruction: Optional[str] = (setup.get("system_instruction") or "").strip() or None
    if system_instruction and len(system_instruction) > MAX_SYSTEM_INSTRUCTION_CHARS:
        logger.warning(
            f"Truncating Gemini Live system_instruction from {len(system_instruction):,} "
            f"to {MAX_SYSTEM_INSTRUCTION_CHARS:,} chars to stay within Live API limits."
        )
        system_instruction = (
            system_instruction[:MAX_SYSTEM_INSTRUCTION_CHARS]
            + "\n\n[Additional source content omitted for Live context budget; use per-turn retrieved passages.]"
        )

    config_kwargs = dict(
        response_modalities=[types.Modality.AUDIO],
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
        speech_config=types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice)
            )
        ),
        # Extend audio sessions beyond the 15-minute uncompressed window
        context_window_compression=types.ContextWindowCompressionConfig(
            sliding_window=types.SlidingWindow(),
        ),
        # Enable server resumption tokens to survive ~10-minute WebSocket resets
        session_resumption=types.SessionResumptionConfig(
            handle=resume_handle,
        ),
    )

    # ThinkingConfig is required for gemini-3.8-live-extended-thinking and must be
    # omitted for gemini-3.8-live (which has built-in interleaved reasoning).
    if is_extended_thinking:
        config_kwargs["thinking_config"] = types.ThinkingConfig(
            thinking_level=thinking_level,
        )

    if system_instruction:
        config_kwargs["system_instruction"] = types.Content(
            parts=[types.Part(text=system_instruction)]
        )

    fn_declarations: List[types.FunctionDeclaration] = []
    if enable_rag_tool and notebook_id:
        fn_declarations.append(
            types.FunctionDeclaration(
                name="search_notebook",
                description=(
                    "Asynchronously search the active notebook's indexed sources and notes for "
                    "the most relevant passages to answer the user's question. "
                    "Call this before answering any factual question about the notebook "
                    "when passages were not already provided in the turn."
                ),
                behavior=types.Behavior.NON_BLOCKING,
                parameters=types.Schema(
                    type=types.Type.OBJECT,
                    properties={
                        "query": types.Schema(
                            type=types.Type.STRING,
                            description="Focused search query with key terms from the user's question.",
                        )
                    },
                    required=["query"],
                ),
            )
        )
    if enable_web_search:
        fn_declarations.append(
            types.FunctionDeclaration(
                name="search_web",
                description=(
                    "Asynchronously search the live web using Exa for up-to-date external "
                    "information not found in the notebook sources."
                ),
                behavior=types.Behavior.NON_BLOCKING,
                parameters=types.Schema(
                    type=types.Type.OBJECT,
                    properties={
                        "query": types.Schema(
                            type=types.Type.STRING,
                            description="Concise web search query.",
                        )
                    },
                    required=["query"],
                ),
            )
        )

    if fn_declarations:
        config_kwargs["tools"] = [types.Tool(function_declarations=fn_declarations)]

    config = types.LiveConnectConfig(**config_kwargs)
    client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta"})

    try:
        async with client.aio.live.connect(model=model, config=config) as session:
            ws_send_lock = asyncio.Lock()
            session_send_lock = asyncio.Lock()
            active_tool_tasks: Dict[str, asyncio.Task] = {}

            async def safe_ws_send(payload: dict) -> None:
                async with ws_send_lock:
                    await websocket.send_json(payload)

            async def execute_async_tool(call_id: str, fn_name: str, query: str) -> None:
                """Run a NON_BLOCKING tool call in the background so audio & fillers stream uninterrupted."""
                try:
                    if fn_name == "search_notebook" and notebook_id:
                        logger.info(
                            f"Gemini 3.8 Live async tool search_notebook(id={call_id}, query={query!r}) on {notebook_id}"
                        )
                        await safe_ws_send(
                            {
                                "type": "status",
                                "status": "searching_sources",
                                "query": query,
                                "tool_call_id": call_id,
                            }
                        )
                        passages = await _run_notebook_rag(
                            query=query,
                            notebook_id=notebook_id,
                            allowed_parent_ids=allowed_parent_ids,
                        )
                        result_payload = {
                            "passages": passages
                            or "No matching passages found in the selected notebook sources."
                        }
                    elif fn_name == "search_web":
                        logger.info(
                            f"Gemini 3.8 Live async tool search_web(id={call_id}, query={query!r})"
                        )
                        await safe_ws_send(
                            {
                                "type": "status",
                                "status": "searching_web",
                                "query": query,
                                "tool_call_id": call_id,
                            }
                        )
                        web_results = await _run_web_search(query)
                        result_payload = {
                            "results": web_results or "No live web results found for that query."
                        }
                    else:
                        result_payload = {"error": f"Unknown tool: {fn_name}"}

                    fn_resp_kwargs = dict(
                        id=call_id,
                        name=fn_name,
                        response=result_payload,
                    )
                    # Function scheduling is supported on gemini-3.8-live (WHEN_IDLE lets
                    # spoken acknowledgments finish smoothly) and must be omitted on
                    # gemini-3.8-live-extended-thinking.
                    if not is_extended_thinking:
                        fn_resp_kwargs["scheduling"] = types.FunctionResponseScheduling.WHEN_IDLE

                    async with session_send_lock:
                        await session.send_tool_response(
                            function_responses=[types.FunctionResponse(**fn_resp_kwargs)]
                        )
                except asyncio.CancelledError:
                    logger.info(f"Gemini 3.8 Live async tool {fn_name}(id={call_id}) cancelled.")
                    raise
                except Exception as exc:
                    logger.warning(f"Gemini 3.8 Live async tool {fn_name}(id={call_id}) failed: {exc}")
                    try:
                        async with session_send_lock:
                            await session.send_tool_response(
                                function_responses=[
                                    types.FunctionResponse(
                                        id=call_id,
                                        name=fn_name,
                                        response={"error": str(exc)},
                                    )
                                ]
                            )
                    except Exception:
                        pass
                finally:
                    active_tool_tasks.pop(call_id, None)
                    if not active_tool_tasks:
                        try:
                            await safe_ws_send({"type": "status", "status": "idle"})
                        except Exception:
                            pass

            await safe_ws_send(
                {
                    "type": "ready",
                    "model": model,
                    "voice": voice,
                    "extended_thinking": is_extended_thinking,
                    "thinking_level": thinking_level if is_extended_thinking else None,
                    "resumed": bool(resume_handle),
                }
            )

            async def client_to_gemini():
                try:
                    while True:
                        raw = await websocket.receive_text()
                        msg = json.loads(raw)
                        msg_type = msg.get("type")

                        if msg_type == "audio":
                            b64 = msg.get("data")
                            if b64:
                                pcm_bytes = base64.b64decode(b64)
                                async with session_send_lock:
                                    await session.send_realtime_input(
                                        audio=types.Blob(
                                            data=pcm_bytes, mime_type="audio/pcm;rate=16000"
                                        )
                                    )
                        elif msg_type == "audio_stream_end":
                            async with session_send_lock:
                                await session.send_realtime_input(audio_stream_end=True)
                        elif msg_type == "text":
                            text = (msg.get("text") or "").strip()
                            if text:
                                if len(text) > MAX_TURN_TEXT_CHARS:
                                    text = text[:MAX_TURN_TEXT_CHARS]
                                # Per Gemini 3.8 Live best practices, use send_realtime_input
                                # for real-time user text input (audio, video, and text).
                                async with session_send_lock:
                                    await session.send_realtime_input(text=text)
                        elif msg_type == "client_content":
                            text = (msg.get("text") or "").strip()
                            role = msg.get("role") if msg.get("role") in ("user", "model") else "user"
                            turn_complete = bool(msg.get("turn_complete", False))
                            if text:
                                if len(text) > MAX_TURN_TEXT_CHARS:
                                    text = text[:MAX_TURN_TEXT_CHARS]
                                async with session_send_lock:
                                    await session.send_client_content(
                                        turns=types.Content(
                                            role=role, parts=[types.Part(text=text)]
                                        ),
                                        turn_complete=turn_complete,
                                    )
                        elif msg_type == "close":
                            break
                except WebSocketDisconnect:
                    pass
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    logger.warning(f"Gemini Live client_to_gemini error: {exc}")

            async def gemini_to_client():
                try:
                    while True:
                        async for response in session.receive():
                            # 1. Session resumption handles (for transparent reconnect across 10m resets)
                            resumption = getattr(response, "session_resumption_update", None)
                            if resumption and getattr(resumption, "resumable", False):
                                new_handle = getattr(resumption, "new_handle", None)
                                if new_handle:
                                    await safe_ws_send(
                                        {
                                            "type": "session_resumption",
                                            "handle": new_handle,
                                            "resumable": True,
                                        }
                                    )

                            # 2. GoAway notice before server WebSocket reset
                            go_away = getattr(response, "go_away", None)
                            if go_away is not None:
                                time_left = getattr(go_away, "time_left", None)
                                await safe_ws_send(
                                    {
                                        "type": "go_away",
                                        "time_left": str(time_left) if time_left is not None else None,
                                    }
                                )

                            # 3. Cancel in-flight async tool calls if the user barges in
                            tool_cancel = getattr(response, "tool_call_cancellation", None)
                            if tool_cancel and getattr(tool_cancel, "ids", None):
                                for cid in tool_cancel.ids:
                                    task = active_tool_tasks.pop(str(cid), None)
                                    if task and not task.done():
                                        task.cancel()

                            # 4. Launch NON_BLOCKING tool calls asynchronously without blocking receive()
                            tool_call = getattr(response, "tool_call", None)
                            if tool_call and getattr(tool_call, "function_calls", None):
                                for fc in tool_call.function_calls:
                                    call_id = str(getattr(fc, "id", "") or "")
                                    fn_name = str(getattr(fc, "name", "") or "")
                                    args = getattr(fc, "args", None) or {}
                                    query = str(args.get("query") or "").strip()
                                    if call_id and fn_name:
                                        task = asyncio.create_task(
                                            execute_async_tool(call_id, fn_name, query)
                                        )
                                        active_tool_tasks[call_id] = task

                            # 5. Top-level or server_content interaction_status (Extended Thinking lifecycle)
                            top_status = _normalize_enum_str(
                                getattr(response, "interaction_status", None)
                            )
                            sc = getattr(response, "server_content", None)
                            sc_status = (
                                _normalize_enum_str(getattr(sc, "interaction_status", None))
                                if sc
                                else None
                            )
                            interaction_status = sc_status or top_status
                            if interaction_status:
                                await safe_ws_send(
                                    {
                                        "type": "interaction_status",
                                        "status": interaction_status,
                                    }
                                )

                            if not sc:
                                continue

                            if getattr(sc, "interrupted", False):
                                await safe_ws_send({"type": "interrupted"})

                            in_tx = getattr(sc, "input_transcription", None)
                            if in_tx and getattr(in_tx, "text", None):
                                await safe_ws_send(
                                    {"type": "input_transcript", "text": in_tx.text}
                                )

                            out_tx = getattr(sc, "output_transcription", None)
                            if out_tx and getattr(out_tx, "text", None):
                                await safe_ws_send(
                                    {"type": "output_transcript", "text": out_tx.text}
                                )

                            # Process ALL parts in each server event (audio + any additional chunks)
                            mt = getattr(sc, "model_turn", None)
                            if mt and getattr(mt, "parts", None):
                                for part in mt.parts:
                                    inline = getattr(part, "inline_data", None)
                                    if inline and inline.data:
                                        b64_audio = base64.b64encode(inline.data).decode("ascii")
                                        await safe_ws_send(
                                            {"type": "audio", "data": b64_audio}
                                        )

                            if getattr(sc, "turn_complete", False):
                                await safe_ws_send(
                                    {
                                        "type": "turn_complete",
                                        "interaction_status": interaction_status,
                                        "pending_tools": len(active_tool_tasks),
                                    }
                                )
                except WebSocketDisconnect:
                    pass
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    logger.warning(f"Gemini Live gemini_to_client error: {exc}")
                    try:
                        await safe_ws_send({"type": "error", "message": str(exc)})
                    except Exception:
                        pass

            t_in = asyncio.create_task(client_to_gemini())
            t_out = asyncio.create_task(gemini_to_client())
            try:
                done, pending = await asyncio.wait(
                    {t_in, t_out}, return_when=asyncio.FIRST_COMPLETED
                )
                for task in pending:
                    task.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
            finally:
                for task in list(active_tool_tasks.values()):
                    if not task.done():
                        task.cancel()
                if active_tool_tasks:
                    await asyncio.gather(*active_tool_tasks.values(), return_exceptions=True)
                active_tool_tasks.clear()

    except Exception as exc:
        logger.error(f"Gemini Live WebSocket session failed: {exc}")
        try:
            await websocket.send_json({"type": "error", "message": str(exc)})
            await websocket.close(code=1011)
        except Exception:
            pass


_read_aloud_whisper_lock = threading.Lock()
_read_aloud_whisper_model = None


def _get_read_aloud_whisper_model():
    """Lazily load and cache faster-whisper tiny.en for in-memory Read Aloud word alignment."""
    global _read_aloud_whisper_model
    if _read_aloud_whisper_model is not None:
        return _read_aloud_whisper_model
    with _read_aloud_whisper_lock:
        if _read_aloud_whisper_model is None:
            from faster_whisper import WhisperModel

            _read_aloud_whisper_model = WhisperModel("tiny.en", device="cpu", compute_type="int8")
    return _read_aloud_whisper_model


def _transcribe_pcm24k_word_timings(pcm_bytes: bytes) -> List[Dict[str, object]]:
    """Run fast in-memory word-level acoustic alignment on 24kHz mono int16 PCM."""
    if not pcm_bytes or len(pcm_bytes) < 4800:
        return []
    try:
        import numpy as np

        model = _get_read_aloud_whisper_model()
        samples = np.frombuffer(pcm_bytes, dtype=np.int16).astype(np.float32) / 32768.0
        if len(samples) == 0:
            return []
        out_len = int(round(len(samples) * 16000 / 24000))
        if out_len <= 0:
            return []
        x_old = np.linspace(0.0, 1.0, len(samples), endpoint=False)
        x_new = np.linspace(0.0, 1.0, out_len, endpoint=False)
        audio16 = np.interp(x_new, x_old, samples).astype(np.float32)

        segs, _ = model.transcribe(
            audio16,
            language="en",
            word_timestamps=True,
            vad_filter=False,
        )
        words: List[Dict[str, object]] = []
        for seg in segs:
            for w in seg.words or []:
                tok = (w.word or "").strip()
                if tok:
                    words.append(
                        {
                            "word": tok,
                            "start": float(round(w.start, 3)),
                            "end": float(round(w.end, 3)),
                        }
                    )
        return words
    except Exception as exc:
        logger.debug(f"Read Aloud Whisper alignment skipped: {exc}")
        return []


def _split_read_aloud_segments(text: str, max_chars: int = 1800) -> List[str]:
    """Split very long text into natural segments on sentence boundaries for streaming read-aloud."""
    cleaned = (text or "").strip()
    if not cleaned:
        return []
    if len(cleaned) <= max_chars:
        return [cleaned]
    import re

    sentences = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", cleaned) if s.strip()]
    segments: List[str] = []
    buf: List[str] = []
    buf_len = 0
    for s in sentences:
        if buf and buf_len + len(s) + 1 > max_chars:
            segments.append(" ".join(buf))
            buf = [s]
            buf_len = len(s)
        else:
            buf.append(s)
            buf_len += len(s) + 1
    if buf:
        segments.append(" ".join(buf))
    return segments


@router.websocket("/gemini-live/read-aloud")
async def gemini_live_read_aloud_ws(websocket: WebSocket):
    """Low-latency streaming verbatim Read Aloud using Gemini 3.8 Live's exact voice."""
    await websocket.accept()

    try:
        from google import genai
        from google.genai import types
    except Exception as exc:
        await websocket.send_json({"type": "error", "message": f"google-genai SDK not installed: {exc}"})
        await websocket.close(code=1011)
        return

    try:
        raw_req = await asyncio.wait_for(websocket.receive_text(), timeout=15.0)
        req = json.loads(raw_req)
    except Exception as exc:
        await websocket.send_json({"type": "error", "message": f"Invalid read-aloud payload: {exc}"})
        await websocket.close(code=1008)
        return

    api_key = (req.get("api_key") or "").strip() or _get_env_gemini_key()
    if not api_key:
        await websocket.send_json({"type": "error", "message": "No Gemini API key configured in .env."})
        await websocket.close(code=1008)
        return

    text = (req.get("text") or "").strip()
    if not text:
        await websocket.send_json({"type": "done"})
        await websocket.close()
        return

    voice = (req.get("voice") or DEFAULT_GEMINI_LIVE_VOICE).strip()
    segments = _split_read_aloud_segments(text, max_chars=1800)

    config = types.LiveConnectConfig(
        response_modalities=[types.Modality.AUDIO],
        output_audio_transcription=types.AudioTranscriptionConfig(),
        speech_config=types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=voice)
            )
        ),
        system_instruction=types.Content(
            parts=[
                types.Part(
                    text=(
                        "Read any text the user gives you aloud verbatim, word for word, "
                        "with no intro, commentary, or outro."
                    )
                )
            ]
        ),
    )

    client = genai.Client(api_key=api_key, http_options={"api_version": "v1beta"})

    # Pre-warm tiny.en in a background thread while Gemini Live performs its handshake
    # so the first progressive acoustic alignment pass incurs zero model-load latency.
    prewarm_task = asyncio.create_task(asyncio.to_thread(_get_read_aloud_whisper_model))

    try:
        async with client.aio.live.connect(model=DEFAULT_GEMINI_LIVE_MODEL, config=config) as session:
            stop_event = asyncio.Event()
            ws_send_lock = asyncio.Lock()
            pcm_buf = bytearray()
            last_aligned_bytes = 0
            early_pass_triggered = False
            align_tasks: List[asyncio.Task] = []
            debounce_task: Optional[asyncio.Task] = None

            async def send_ws_json(payload: Dict[str, object]):
                if stop_event.is_set():
                    return
                async with ws_send_lock:
                    if not stop_event.is_set():
                        await websocket.send_json(payload)

            async def run_alignment(snapshot: bytes, is_final: bool):
                try:
                    words = await asyncio.to_thread(_transcribe_pcm24k_word_timings, snapshot)
                    if words and not stop_event.is_set():
                        await send_ws_json(
                            {
                                "type": "word_timings",
                                "words": words,
                                "audio_duration": float(round(len(snapshot) / 48000.0, 3)),
                                "is_final": is_final,
                            }
                        )
                except asyncio.CancelledError:
                    pass
                except Exception as exc:
                    logger.debug(f"Read Aloud alignment emit error: {exc}")

            def trigger_alignment(is_final: bool):
                nonlocal last_aligned_bytes
                if stop_event.is_set():
                    return
                cur_len = len(pcm_buf)
                if cur_len < 9600 or cur_len <= last_aligned_bytes:
                    return
                last_aligned_bytes = cur_len
                snapshot = bytes(pcm_buf)
                t = asyncio.create_task(run_alignment(snapshot, is_final))
                align_tasks.append(t)

            def arm_idle_alignment(is_last_segment: bool):
                nonlocal debounce_task
                if debounce_task and not debounce_task.done():
                    debounce_task.cancel()

                async def _wait_and_align():
                    try:
                        await asyncio.sleep(0.65)
                        if not stop_event.is_set():
                            trigger_alignment(is_final=is_last_segment)
                    except asyncio.CancelledError:
                        pass

                debounce_task = asyncio.create_task(_wait_and_align())

            async def watch_client_cancel():
                try:
                    while True:
                        raw = await websocket.receive_text()
                        msg = json.loads(raw)
                        if msg.get("type") == "close":
                            stop_event.set()
                            return
                except WebSocketDisconnect:
                    stop_event.set()
                except asyncio.CancelledError:
                    pass
                except Exception:
                    stop_event.set()

            async def stream_segments():
                nonlocal early_pass_triggered
                total_segments = len(segments)
                for seg_idx, seg in enumerate(segments):
                    if stop_event.is_set():
                        return
                    is_last_seg = seg_idx == total_segments - 1
                    await session.send_realtime_input(
                        text=f"Read aloud verbatim without any extra words:\n{seg}"
                    )
                    async for response in session.receive():
                        if stop_event.is_set():
                            return
                        sc = getattr(response, "server_content", None)
                        if not sc:
                            continue

                        out_tx = getattr(sc, "output_transcription", None)
                        if out_tx and getattr(out_tx, "text", None):
                            await send_ws_json(
                                {"type": "output_transcript", "text": out_tx.text}
                            )

                        mt = getattr(sc, "model_turn", None)
                        if mt and getattr(mt, "parts", None):
                            for part in mt.parts:
                                inline = getattr(part, "inline_data", None)
                                if inline and inline.data:
                                    b64_audio = base64.b64encode(inline.data).decode("ascii")
                                    await send_ws_json(
                                        {"type": "audio", "data": b64_audio}
                                    )
                                    pcm_buf.extend(inline.data)
                                    # Pass 1: early acoustic lock once 5.5s of PCM has arrived
                                    # (~0.75s after audio chunk 1, overlapping Pass 2's arrival with zero gap)
                                    if not early_pass_triggered and len(pcm_buf) >= int(24000 * 2 * 5.5):
                                        early_pass_triggered = True
                                        trigger_alignment(is_final=False)
                                    # Pass 2: full acoustic lock 0.65s after Gemini's fast burst ends
                                    arm_idle_alignment(is_last_seg)

                        if getattr(sc, "turn_complete", False):
                            break

                if debounce_task and not debounce_task.done():
                    debounce_task.cancel()
                if not stop_event.is_set():
                    trigger_alignment(is_final=True)
                    if align_tasks:
                        await asyncio.gather(*align_tasks, return_exceptions=True)
                    await send_ws_json({"type": "done"})

            t_cancel = asyncio.create_task(watch_client_cancel())
            t_stream = asyncio.create_task(stream_segments())
            done, pending = await asyncio.wait(
                {t_cancel, t_stream}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            if debounce_task and not debounce_task.done():
                debounce_task.cancel()
            for at in align_tasks:
                if not at.done():
                    at.cancel()
            await asyncio.gather(*pending, *align_tasks, return_exceptions=True)

            # Surface any exception raised inside stream_segments
            if t_stream in done and not t_stream.cancelled():
                exc = t_stream.exception()
                if exc is not None:
                    raise exc

    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.error(f"Gemini Live read-aloud failed: {exc}")
        try:
            await websocket.send_json({"type": "error", "message": str(exc)})
            await websocket.close(code=1011)
        except Exception:
            pass
    finally:
        if not prewarm_task.done():
            prewarm_task.cancel()

