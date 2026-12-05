'use client'

import { useMemo, useState, useEffect, useRef, useCallback } from 'react'
import { useNotebookChat } from '@/lib/hooks/use-notebook-chat'
import { useNotes, useCreateNote } from '@/lib/hooks/use-notes'
import { useNotebook } from '@/lib/hooks/use-notebooks'
import { useModels, useModelDefaults } from '@/lib/hooks/use-models'
import { chatApi } from '@/lib/api/chat'
import { LoadingSpinner } from '@/components/common/LoadingSpinner'
import { GeminiLiveIcon } from '@/components/common/GeminiLiveIcon'
import { MarkdownRenderer } from '@/components/ui/markdown-renderer'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { SessionManager } from '@/components/sources/SessionManager'
import {
  convertReferencesToCompactMarkdown,
  createCompactReferenceLinkComponent,
  formatReferencesForSavedNote,
} from '@/lib/utils/source-references'
import {
  prepareReadAloudDom,
  alignSentenceTimingsToDom,
  alignSentenceTimingsToDomRange,
  splitIntoSpeechSentences,
  normalizeWordToken,
  type ReadAloudDomHandle,
  type TimedWordEntry,
} from '@/lib/utils/read-aloud-highlight'
import { useModalManager } from '@/lib/hooks/use-modal-manager'
import {
  useVoiceSettingsStore,
  VOICE_ENGINE_OPTIONS,
  GEMINI_SEND_MODE_OPTIONS,
  GEMINI_LIVE_MODEL_OPTIONS,
  GEMINI_LIVE_THINKING_OPTIONS,
  REASONING_EFFORT_OPTIONS,
} from '@/lib/stores/voice-settings-store'
import { ContextSelections } from '../[id]/page'
import { SourceListResponse } from '@/lib/types/api'
import {
  ArrowUp,
  Pin,
  Copy,
  Check,
  Loader2,
  SlidersHorizontal,
  RefreshCw,
  Laptop,
  Sparkles,
  Globe,
  MessageSquare,
  Volume2,
  VolumeX,
  Trash2,
  X,
} from 'lucide-react'
import { format } from 'date-fns'
import { toast } from 'sonner'

const BRIDGE_BASE = 'http://127.0.0.1:8088'
const BRIDGE_CHAT_URL = `${BRIDGE_BASE}/v1/chat/completions`
const BRIDGE_SEARCH_URL = `${BRIDGE_BASE}/v1/search`
const LOCAL_STT_URL = `${BRIDGE_BASE}/v1/audio/transcriptions`
const LOCAL_TTS_URL = `${BRIDGE_BASE}/v1/audio/speech`
const SUMMARY_MODEL = 'gpt-6-luna'

interface ChatColumnProps {
  notebookId: string
  contextSelections: ContextSelections
  sources: SourceListResponse[]
  sourcesLoading: boolean
  onOpenSettings?: () => void
}

interface InlineVoiceTurn {
  id: string
  type: 'human' | 'ai'
  content: string
}

function buildQuickTitle(content: string, fallback: string): string {
  const cleaned = content
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*/g, '')
    .replace(/[`*_]/g, '')
    .trim()
  const firstLine = cleaned.split(/\n+/)[0] || fallback
  const firstSentence = firstLine.split(/(?<=[.!?])\s+/)[0] || firstLine
  if (firstSentence.length <= 68) return firstSentence
  return firstSentence.slice(0, 65).trim() + '...'
}

async function generateShortNoteTitle(content: string, fallback: string): Promise<string> {
  try {
    const res = await fetch(BRIDGE_CHAT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: SUMMARY_MODEL,
        reasoning_effort: 'low',
        messages: [
          {
            role: 'system',
            content:
              'Generate a single concise 5-to-8 word title summarizing the following note. Output ONLY the plain title with no quotes, markdown, or trailing period.',
          },
          { role: 'user', content: content.slice(0, 1500) },
        ],
        stream: false,
      }),
    })
    if (res.ok) {
      const data = await res.json()
      const candidate = (data?.choices?.[0]?.message?.content || '')
        .replace(/^["'#*\s]+|["'.\s]+$/g, '')
        .trim()
      if (candidate.length >= 4 && candidate.length <= 90) {
        return candidate
      }
    }
  } catch {
    // fall back cleanly
  }
  return buildQuickTitle(content, fallback)
}

function cleanForSpeech(raw: string): string {
  return raw
    .replace(/[*#_`~>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function floatTo16kPcmBase64(input: Float32Array, inputSampleRate: number): string {
  const ratio = inputSampleRate / 16000
  const outLen = Math.max(1, Math.floor(input.length / ratio))
  const pcm16 = new Int16Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const srcIdx = Math.min(input.length - 1, Math.floor(i * ratio))
    const s = Math.max(-1, Math.min(1, input[srcIdx]))
    pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }
  const bytes = new Uint8Array(pcm16.buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function base64Pcm24kToFloat32(b64: string): Float32Array {
  const binary = atob(b64)
  const len = binary.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  const pcm16 = new Int16Array(bytes.buffer)
  const float32 = new Float32Array(pcm16.length)
  for (let i = 0; i < pcm16.length; i++) {
    float32[i] = pcm16[i] / 32768
  }
  return float32
}

// Extract earliest natural phrase from streaming text so speech starts fast without chopping words
function popSpeakableChunk(buffer: string, isFirstChunk: boolean): [string, string] | null {
  // 1. Sentence boundary (. ! ? followed by space or newline)
  const sentenceMatch = buffer.match(/^([\s\S]*?[.!?])(?:\s+|\n|$)/)
  if (sentenceMatch && sentenceMatch[1].trim().length >= (isFirstChunk ? 10 : 18)) {
    return [sentenceMatch[1].trim(), buffer.slice(sentenceMatch[0].length)]
  }
  // 2. Newline boundary
  const nlIdx = buffer.indexOf('\n')
  if (nlIdx >= (isFirstChunk ? 14 : 22)) {
    return [buffer.slice(0, nlIdx).trim(), buffer.slice(nlIdx + 1)]
  }
  // 3. For the VERY FIRST chunk, flush on a clause break (, ; : —) after ~18 chars
  if (isFirstChunk && buffer.length >= 20) {
    const clauseMatch = buffer.match(/^([\s\S]{16,}?[,;:—–])(?:\s+)/)
    if (clauseMatch) {
      return [clauseMatch[1].trim(), buffer.slice(clauseMatch[0].length)]
    }
    // Or after 6 complete words (~34+ chars) so voice starts right behind streaming text!
    const words = buffer.match(/^\S+(?:\s+\S+){5,}\s+/)
    if (words && words[0].trim().length >= 24) {
      return [words[0].trim(), buffer.slice(words[0].length)]
    }
  }
  return null
}

// Custom "pencil with 3 dots" icon matching StudioColumn's edit button
function PencilDotsIcon({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L9 17l-4 1 1-4 10.5-10.5z" />
      <circle cx="7" cy="21" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="12" cy="21" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="17" cy="21" r="1.15" fill="currentColor" stroke="none" />
    </svg>
  )
}

export function ChatColumn({
  notebookId,
  contextSelections,
  sources,
  sourcesLoading,
}: ChatColumnProps) {
  const { data: notebook } = useNotebook(notebookId)
  const { data: notes = [], isLoading: notesLoading } = useNotes(notebookId)
  const { data: allModels = [] } = useModels()
  const { data: modelDefaults } = useModelDefaults()
  const createNote = useCreateNote()
  const { openModal } = useModalManager()
  const {
    engine,
    geminiSendMode,
    geminiLiveModel,
    geminiLiveThinkingLevel,
    readAloudTts,
    voiceModel,
    reasoningEffort,
    geminiVoice,
    kokoroVoice,
    edgeVoice,
    markNoteUnread,
    webSearchEnabled,
    setEngine,
    setGeminiSendMode,
    setGeminiLiveModel,
    setGeminiLiveThinkingLevel,
    setWebSearchEnabled,
    setReasoningEffort,
  } = useVoiceSettingsStore()

  // Resolve active LLM for streaming voice replies
  const defaultChatModelName =
    allModels.find((m) => m.id === modelDefaults?.default_chat_model)?.name || SUMMARY_MODEL
  const resolvedVoiceModel =
    voiceModel && voiceModel !== 'match-chat' ? voiceModel : defaultChatModelName

  // Inline Voice Mode state (no popup modal!)
  const [voiceModeActive, setVoiceModeActive] = useState(false)
  const [micLevel, setMicLevel] = useState(0) // 0..1 live audio level for flickering blue aura
  const [isTranscribingChunk, setIsTranscribingChunk] = useState(false)
  const [isStreamingVoiceReply, setIsStreamingVoiceReply] = useState(false)
  const [isAiSpeaking, setIsAiSpeaking] = useState(false)
  const [isReadAloudLoading, setIsReadAloudLoading] = useState(false)
  const [isGeminiThinking, setIsGeminiThinking] = useState(false)
  const [geminiStatusText, setGeminiStatusText] = useState<string | null>(null)
  const geminiRagModeRef = useRef(false)
  const geminiUserWasSpeakingRef = useRef(false)
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const [editingContent, setEditingContent] = useState('')
  const [isSavingEdit, setIsSavingEdit] = useState(false)
  const [streamingReplyText, setStreamingReplyText] = useState('')
  const [geminiRevealedWords, setGeminiRevealedWords] = useState<{
    before: string
    active: string
  } | null>(null)
  const [voiceTurns, setVoiceTurns] = useState<InlineVoiceTurn[]>([])

  // Session manager modal & composer sliders popover
  const [sessionManagerOpen, setSessionManagerOpen] = useState(false)
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false)
  const [isSearchingWeb, setIsSearchingWeb] = useState(false)
  const [isPreparingSend, setIsPreparingSend] = useState(false)
  const [pendingUserMessage, setPendingUserMessage] = useState<string | null>(null)
  const sendInFlightRef = useRef(false)
  const toolsMenuRef = useRef<HTMLDivElement>(null)

  // Composer state
  const [input, setInput] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)

  // Auto-summary state
  const [autoSummary, setAutoSummary] = useState<string>('')
  const [isGeneratingSummary, setIsGeneratingSummary] = useState(false)
  const lastSummaryKeyRef = useRef<string>('')

  // Per-message Save / Copy / Read Aloud / Delete UI feedback
  const [savingId, setSavingId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [readingId, setReadingId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)

  // Inline Voice Refs
  const voiceActiveRef = useRef(false)
  const isRespondingRef = useRef(false)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const levelTimerRef = useRef<number | null>(null)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null)
  const audioChunksRef = useRef<Blob[]>([])
  const speechDetectedRef = useRef(false)
  const silenceStartRef = useRef<number | null>(null)
  const speechRecRef = useRef<unknown>(null)
  const committedDictationRef = useRef('')
  const ttsAbortRef = useRef<AbortController | null>(null)
  const ttsAudioRef = useRef<HTMLAudioElement | null>(null)
  const ttsAudioUrlRef = useRef<string | null>(null)
  const readAloudCtxRef = useRef<AudioContext | null>(null)
  const readAloudSourceRef = useRef<AudioBufferSourceNode | null>(null)
  const readAloudStreamSourcesRef = useRef<AudioBufferSourceNode[]>([])
  const readAloudWsRef = useRef<WebSocket | null>(null)
  const readAloudEndTimerRef = useRef<number | null>(null)
  const readAloudDomRef = useRef<ReadAloudDomHandle | null>(null)
  const readAloudRafRef = useRef<number | null>(null)

  const engineRef = useRef(engine)
  const geminiSendModeRef = useRef(geminiSendMode)
  const geminiLiveModelRef = useRef(geminiLiveModel)
  const geminiLiveThinkingLevelRef = useRef(geminiLiveThinkingLevel)
  const readAloudTtsRef = useRef(readAloudTts)
  const webSearchEnabledRef = useRef(webSearchEnabled)
  const geminiVoiceRef = useRef(geminiVoice)
  const kokoroVoiceRef = useRef(kokoroVoice)
  const edgeVoiceRef = useRef(edgeVoice)
  const voiceModelRef = useRef(resolvedVoiceModel)

  // Gemini 3.8 Live S2S WebSocket + WebAudio refs
  const geminiWsRef = useRef<WebSocket | null>(null)
  const geminiMicCtxRef = useRef<AudioContext | null>(null)
  const geminiProcessorRef = useRef<ScriptProcessorNode | null>(null)
  const geminiPlayCtxRef = useRef<AudioContext | null>(null)
  const geminiNextPlayTimeRef = useRef(0)
  const geminiActiveSourcesRef = useRef<AudioBufferSourceNode[]>([])
  const geminiUserBufRef = useRef('')
  const geminiUserCommittedRef = useRef(false)
  const geminiAiBufRef = useRef('')
  const geminiTimedWordsRef = useRef<Array<{ token: string; audioTimeSec: number }>>([])
  const geminiTurnStartAudioTimeRef = useRef<number | null>(null)
  const geminiCumAudioSecRef = useRef(0)
  const geminiRevealRafRef = useRef<number | null>(null)
  const geminiLastRevealIdxRef = useRef(-1)
  const geminiPendingCommitRef = useRef<{
    userText: string
    alreadyCommitted: boolean
    aiText: string
  } | null>(null)
  const geminiSpeakingTimerRef = useRef<number | null>(null)
  const geminiAiSpeakingRef = useRef(false)
  const geminiEchoTailUntilRef = useRef(0)
  const geminiLastVoiceActivityRef = useRef(0)
  const geminiResumeHandleRef = useRef<string | null>(null)
  const geminiGoAwayPendingRef = useRef(false)
  const geminiResumingRef = useRef(false)
  const geminiInteractionInProgressRef = useRef(false)
  const geminiPendingToolsRef = useRef(false)
  const geminiAwaitingToolAnswerRef = useRef(false)
  const startGeminiLiveSessionRef = useRef<(resumeHandle?: string | null) => void>(() => {})
  const resumeDictationAfterAiRef = useRef<() => void>(() => {})
  const sourceTextCacheRef = useRef<
    Record<string, { title: string; text: string; fullLen: number; isLarge: boolean }>
  >({})
  const [geminiConnecting, setGeminiConnecting] = useState(false)

  useEffect(() => {
    engineRef.current = engine
  }, [engine])
  useEffect(() => {
    geminiSendModeRef.current = geminiSendMode
  }, [geminiSendMode])
  useEffect(() => {
    geminiLiveModelRef.current = geminiLiveModel
  }, [geminiLiveModel])
  useEffect(() => {
    geminiLiveThinkingLevelRef.current = geminiLiveThinkingLevel
  }, [geminiLiveThinkingLevel])
  useEffect(() => {
    readAloudTtsRef.current = readAloudTts
  }, [readAloudTts])
  useEffect(() => {
    webSearchEnabledRef.current = webSearchEnabled
  }, [webSearchEnabled])
  useEffect(() => {
    geminiVoiceRef.current = geminiVoice
  }, [geminiVoice])
  useEffect(() => {
    kokoroVoiceRef.current = kokoroVoice
  }, [kokoroVoice])
  useEffect(() => {
    edgeVoiceRef.current = edgeVoice
  }, [edgeVoice])
  useEffect(() => {
    voiceModelRef.current = resolvedVoiceModel
  }, [resolvedVoiceModel])

  useEffect(() => {
    if (!toolsMenuOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (toolsMenuRef.current && !toolsMenuRef.current.contains(e.target as Node)) {
        setToolsMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [toolsMenuOpen])

  const chat = useNotebookChat({
    notebookId,
    sources,
    notes,
    contextSelections,
  })

  // Clear local optimistic voice turns whenever user switches chat sessions
  useEffect(() => {
    setVoiceTurns([])
  }, [chat.currentSessionId])

  const appendVoiceTurn = useCallback((turn: InlineVoiceTurn) => {
    setVoiceTurns((prev) => [...prev, turn])
  }, [])

  // Fire-and-forget async database persistence via same-origin Next.js /api proxy + keepalive
  // (zero CORS preflight, survives immediate page refresh, never blocks voice playback!)
  const persistVoiceTurnToDb = useCallback(
    async (question: string, answer: string) => {
      try {
        let sessionId = chat.currentSessionId
        if (!sessionId) {
          const title = question.length > 36 ? `${question.slice(0, 36)}...` : question
          const createRes = await fetch('/api/chat/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              notebook_id: notebookId,
              title: title || 'Voice Chat',
            }),
            keepalive: true,
          })
          if (!createRes.ok) throw new Error(`Create session HTTP ${createRes.status}`)
          const created = await createRes.json()
          sessionId = created.id
        }
        if (!sessionId) return

        const appendRes = await fetch(
          `/api/chat/sessions/${encodeURIComponent(sessionId)}/append`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              user_message: question,
              ai_message: answer,
            }),
            keepalive: true,
          }
        )
        if (!appendRes.ok) {
          throw new Error(`Append HTTP ${appendRes.status}`)
        }
      } catch (err) {
        console.error('Failed to persist voice turn to database:', err)
        toast.error('Could not save voice turn to database')
      }
    },
    [chat.currentSessionId, notebookId]
  )

  // Auto-resize composer textarea whenever dictated or typed text updates
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto'
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 120)}px`
    }
  }, [input])

  const clearReadAloudHighlight = useCallback(() => {
    if (readAloudRafRef.current !== null) {
      window.cancelAnimationFrame(readAloudRafRef.current)
      readAloudRafRef.current = null
    }
    if (readAloudDomRef.current) {
      readAloudDomRef.current.cleanup()
      readAloudDomRef.current = null
    }
  }, [])

  // Stop active TTS playback + abort streaming reply cleanly
  const stopVoicePlayback = useCallback(() => {
    clearReadAloudHighlight()
    if (readAloudEndTimerRef.current !== null) {
      window.clearTimeout(readAloudEndTimerRef.current)
      readAloudEndTimerRef.current = null
    }
    if (readAloudWsRef.current) {
      try {
        if (readAloudWsRef.current.readyState === WebSocket.OPEN) {
          readAloudWsRef.current.send(JSON.stringify({ type: 'close' }))
        }
        readAloudWsRef.current.close()
      } catch {
        // ignore
      }
      readAloudWsRef.current = null
    }
    if (readAloudStreamSourcesRef.current.length > 0) {
      for (const src of readAloudStreamSourcesRef.current) {
        try {
          src.onended = null
          src.stop()
          src.disconnect()
        } catch {
          // ignore
        }
      }
      readAloudStreamSourcesRef.current = []
    }
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort()
      ttsAbortRef.current = null
    }
    if (readAloudSourceRef.current) {
      try {
        readAloudSourceRef.current.onended = null
        readAloudSourceRef.current.stop()
        readAloudSourceRef.current.disconnect()
      } catch {
        // ignore
      }
      readAloudSourceRef.current = null
    }
    if (ttsAudioRef.current) {
      ttsAudioRef.current.pause()
      ttsAudioRef.current.src = ''
      ttsAudioRef.current = null
    }
    if (ttsAudioUrlRef.current) {
      URL.revokeObjectURL(ttsAudioUrlRef.current)
      ttsAudioUrlRef.current = null
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel()
    }
    setIsAiSpeaking(false)
    setIsReadAloudLoading(false)
    setIsStreamingVoiceReply(false)
    setReadingId(null)
  }, [clearReadAloudHighlight])

  const fetchTtsTimed = useCallback(
    async (
      text: string,
      signal: AbortSignal,
      padLeadMs = 0
    ): Promise<{ blob: Blob; duration: number; words: TimedWordEntry[] } | null> => {
      const clean = cleanForSpeech(text)
      if (!clean) return null
      const provider = readAloudTtsRef.current || 'gemini-3.8-live'
      const isGeminiTts = provider.startsWith('gemini-')
      const voice = isGeminiTts
        ? geminiVoiceRef.current || 'Kore'
        : kokoroVoiceRef.current || 'af_heart'
      const fallbackVoice = kokoroVoiceRef.current || 'af_heart'

      const sendTtsRequest = async (reqProvider: string, reqVoice: string) =>
        fetch(LOCAL_TTS_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: reqProvider,
            voice: reqVoice,
            fallback_voice: fallbackVoice,
            input: clean,
            speed: 1.0,
            include_timings: true,
            pad_lead_ms: padLeadMs,
          }),
          signal,
        })

      let res = await sendTtsRequest(provider, voice)
      if (!res.ok && isGeminiTts) {
        // Automatic client-side fallback to Kokoro-82M (e.g. if the bridge wasn't restarted yet)
        res = await sendTtsRequest('kokoro', fallbackVoice)
      }
      if (!res.ok) return null
      const ct = res.headers.get('content-type') || ''
      if (ct.includes('application/json')) {
        const data = await res.json()
        const b64 = String(data?.audio_base64 || '')
        if (!b64) return null
        const bin = atob(b64)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) {
          bytes[i] = bin.charCodeAt(i)
        }
        const blob = new Blob([bytes], { type: data?.content_type || 'audio/wav' })
        const words: TimedWordEntry[] = Array.isArray(data?.words) ? data.words : []
        const duration = typeof data?.duration === 'number' ? data.duration : 0
        return { blob, duration, words }
      }
      const blob = await res.blob()
      return { blob, duration: 0, words: [] }
    },
    []
  )

  const playAudioBlobTimed = useCallback(
    async (
      blob: Blob,
      signal: AbortSignal,
      schedule: Array<{ domIdx: number; start: number; end: number }>,
      onHighlight?: (domIdx: number | null) => void,
      onSpeechStart?: () => void
    ): Promise<void> => {
      if (signal.aborted) return

      const stopRaf = () => {
        if (readAloudRafRef.current !== null) {
          window.cancelAnimationFrame(readAloudRafRef.current)
          readAloudRafRef.current = null
        }
      }

      // Prefer a single persistent Web Audio AudioContext so Windows/Bluetooth audio stays
      // warm across chunks and never clips the first words when playback starts.
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
        if (AudioCtx) {
          let ctx = readAloudCtxRef.current
          if (!ctx || ctx.state === 'closed') {
            ctx = new AudioCtx()
            readAloudCtxRef.current = ctx
          }
          if (ctx.state === 'suspended') {
            await ctx.resume()
          }
          const arrayBuf = await blob.arrayBuffer()
          if (signal.aborted) return
          const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0))
          if (signal.aborted) return

          await new Promise<void>((resolve) => {
            if (signal.aborted || !ctx) {
              resolve()
              return
            }
            const src = ctx.createBufferSource()
            src.buffer = audioBuf
            src.connect(ctx.destination)
            readAloudSourceRef.current = src

            let done = false
            let speechStarted = false
            const notifySpeechStart = () => {
              if (speechStarted || done || signal.aborted) return
              speechStarted = true
              onSpeechStart?.()
            }
            const leadDelayMs =
              schedule.length > 0 && schedule[0].start > 0.08
                ? Math.min(500, Math.round((schedule[0].start - 0.04) * 1000))
                : 0
            let startTimer: number | null = null

            const finish = () => {
              if (done) return
              done = true
              if (startTimer !== null) {
                window.clearTimeout(startTimer)
                startTimer = null
              }
              stopRaf()
              signal.removeEventListener('abort', onAbort)
              if (readAloudSourceRef.current === src) {
                readAloudSourceRef.current = null
              }
              try {
                src.disconnect()
              } catch {
                // ignore
              }
              resolve()
            }
            const onAbort = () => {
              try {
                src.onended = null
                src.stop()
              } catch {
                // ignore
              }
              finish()
            }
            signal.addEventListener('abort', onAbort, { once: true })
            src.onended = finish

            const startedAt = ctx.currentTime
            src.start(startedAt)

            if (leadDelayMs > 0) {
              startTimer = window.setTimeout(notifySpeechStart, leadDelayMs)
            } else {
              notifySpeechStart()
            }

            if (schedule.length > 0 && onHighlight) {
              const tick = () => {
                if (done || signal.aborted || !ctx) return
                const t = ctx.currentTime - startedAt
                let activeDomIdx: number | null = null
                for (let i = 0; i < schedule.length; i++) {
                  if (schedule[i].start <= t + 0.03) {
                    activeDomIdx = schedule[i].domIdx
                  } else {
                    break
                  }
                }
                if (activeDomIdx !== null) {
                  notifySpeechStart()
                  onHighlight(activeDomIdx)
                }
                readAloudRafRef.current = window.requestAnimationFrame(tick)
              }
              readAloudRafRef.current = window.requestAnimationFrame(tick)
            }
          })
          return
        }
      } catch {
        // Fall through to HTMLAudioElement fallback
      }

      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve()
          return
        }
        const url = URL.createObjectURL(blob)
        ttsAudioUrlRef.current = url
        const audio = new Audio(url)
        ttsAudioRef.current = audio

        const cleanup = () => {
          stopRaf()
          signal.removeEventListener('abort', onAbort)
          if (ttsAudioUrlRef.current === url) {
            URL.revokeObjectURL(url)
            ttsAudioUrlRef.current = null
          }
          if (ttsAudioRef.current === audio) {
            ttsAudioRef.current = null
          }
          resolve()
        }
        const onAbort = () => {
          stopRaf()
          audio.pause()
          audio.src = ''
          cleanup()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        audio.onended = cleanup
        audio.onerror = cleanup

        if (schedule.length > 0 && onHighlight) {
          const syncNow = () => {
            if (signal.aborted || audio.ended) return
            const t = audio.currentTime
            let activeDomIdx: number | null = null
            for (let i = 0; i < schedule.length; i++) {
              if (schedule[i].start <= t + 0.04) {
                activeDomIdx = schedule[i].domIdx
              } else {
                break
              }
            }
            if (activeDomIdx !== null) {
              onSpeechStart?.()
              onHighlight(activeDomIdx)
            }
          }
          const tick = () => {
            if (signal.aborted || audio.ended) {
              readAloudRafRef.current = null
              return
            }
            syncNow()
            if (!audio.paused && !audio.ended) {
              readAloudRafRef.current = window.requestAnimationFrame(tick)
            } else {
              readAloudRafRef.current = null
            }
          }
          const ensureLoopRunning = () => {
            if (signal.aborted || audio.ended) return
            if (readAloudRafRef.current === null) {
              readAloudRafRef.current = window.requestAnimationFrame(tick)
            }
          }
          audio.onplay = ensureLoopRunning
          audio.onplaying = ensureLoopRunning
          audio.ontimeupdate = () => {
            syncNow()
            ensureLoopRunning()
          }
          audio
            .play()
            .then(() => {
              onSpeechStart?.()
              syncNow()
              ensureLoopRunning()
            })
            .catch(cleanup)
        } else {
          audio
            .play()
            .then(() => onSpeechStart?.())
            .catch(cleanup)
        }
      })
    },
    []
  )

  // Low-latency streaming Gemini 3.8 Live Read Aloud over WebSocket:
  // Plays the exact same Gemini 3.8 Live voice as Live Chat, begins speaking in ~1s
  // instead of waiting for full-response synthesis + Whisper transcription, warms up the
  // AudioContext with 350ms silence to prevent clipped first words, flips Connecting ->
  // Speaking on Word 1, and bolds DOM words live in sync with Web Audio playback.
  const playGeminiLiveReadAloudStream = useCallback(
    async (
      text: string,
      getActiveDom: () => ReadAloudDomHandle | null,
      signal: AbortSignal,
      onSpeechStart?: () => void
    ): Promise<boolean> => {
      if (signal.aborted || !text.trim()) return true

      const AudioCtx =
        typeof window !== 'undefined'
          ? window.AudioContext ||
            (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
          : null
      if (!AudioCtx) return false

      let ctx = readAloudCtxRef.current
      if (!ctx || ctx.state === 'closed') {
        ctx = new AudioCtx()
        readAloudCtxRef.current = ctx
      }
      if (ctx.state === 'suspended') {
        try {
          await ctx.resume()
        } catch {
          // ignore
        }
      }
      if (signal.aborted) return true

      const wsHost =
        typeof window !== 'undefined' ? window.location.hostname || '127.0.0.1' : '127.0.0.1'
      const wsProto =
        typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss' : 'ws'
      const wsUrl = `${wsProto}://${wsHost}:5055/api/gemini-live/read-aloud`
      const voice = geminiVoiceRef.current || 'Kore'

      return await new Promise<boolean>((resolve) => {
        if (signal.aborted || !ctx) {
          resolve(true)
          return
        }

        const activeCtx = ctx
        const ws = new WebSocket(wsUrl)
        readAloudWsRef.current = ws

        const WARMUP_PAD_SEC = 0.35
        let settled = false
        let receivedAnyAudio = false
        let speechNotified = false
        let speechStartTimer: number | null = null
        let streamStartTime: number | null = null
        let nextPlayTime = activeCtx.currentTime
        let cumAudioSec = 0

        // Layer 1: Calibrated streaming output_transcript schedule (instant from Word 1)
        const streamTimedWords: Array<{ domIdx: number; audioTimeSec: number }> = []
        let domCursor = 0
        let txPending = ''
        let lastStampedEnd = 0

        // Layer 2: Progressive exact acoustic word timings from backend faster-whisper
        let whisperSchedule: Array<{ domIdx: number; start: number; end: number }> | null = null
        let whisperCoveredUntilSec = 0
        let whisperIsFinal = false

        const notifySpeechStart = () => {
          if (speechNotified || settled || signal.aborted) return
          speechNotified = true
          onSpeechStart?.()
        }

        const stopRaf = () => {
          if (readAloudRafRef.current !== null) {
            window.cancelAnimationFrame(readAloudRafRef.current)
            readAloudRafRef.current = null
          }
        }

        const clearTimers = () => {
          if (speechStartTimer !== null) {
            window.clearTimeout(speechStartTimer)
            speechStartTimer = null
          }
          if (readAloudEndTimerRef.current !== null) {
            window.clearTimeout(readAloudEndTimerRef.current)
            readAloudEndTimerRef.current = null
          }
        }

        const stopAllSources = () => {
          for (const src of readAloudStreamSourcesRef.current) {
            try {
              src.onended = null
              src.stop()
              src.disconnect()
            } catch {
              // ignore
            }
          }
          readAloudStreamSourcesRef.current = []
        }

        const finish = (ok: boolean) => {
          if (settled) return
          settled = true
          clearTimers()
          stopRaf()
          signal.removeEventListener('abort', onAbort)
          if (readAloudWsRef.current === ws) {
            readAloudWsRef.current = null
          }
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'close' }))
            }
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
              ws.close()
            }
          } catch {
            // ignore
          }
          resolve(ok)
        }

        const onAbort = () => {
          stopAllSources()
          finish(true)
        }
        signal.addEventListener('abort', onAbort, { once: true })

        const ensureRafRunning = () => {
          if (settled || signal.aborted || readAloudRafRef.current !== null) return
          const tick = () => {
            if (settled || signal.aborted) {
              readAloudRafRef.current = null
              return
            }
            if (streamStartTime !== null) {
              const rawLatency =
                (activeCtx.baseLatency || 0) +
                ((activeCtx as AudioContext & { outputLatency?: number }).outputLatency || 0)
              const audioLatency = Math.min(0.25, Math.max(0, rawLatency))
              const elapsed = activeCtx.currentTime - streamStartTime - audioLatency
              if (elapsed >= -0.01) {
                notifySpeechStart()
                const activeDom = getActiveDom()
                if (activeDom) {
                  let activeDomIdx: number | null = null
                  if (
                    whisperSchedule &&
                    whisperSchedule.length > 0 &&
                    (whisperIsFinal || elapsed <= whisperCoveredUntilSec)
                  ) {
                    for (let i = 0; i < whisperSchedule.length; i++) {
                      if (whisperSchedule[i].start <= elapsed + 0.02) {
                        activeDomIdx = whisperSchedule[i].domIdx
                      } else {
                        break
                      }
                    }
                  } else if (streamTimedWords.length > 0) {
                    for (let i = 0; i < streamTimedWords.length; i++) {
                      if (streamTimedWords[i].audioTimeSec <= elapsed + 0.02) {
                        activeDomIdx = streamTimedWords[i].domIdx
                      } else {
                        break
                      }
                    }
                  }
                  if (activeDomIdx !== null) {
                    activeDom.highlightIndex(activeDomIdx)
                  }
                }
              }
            }
            readAloudRafRef.current = window.requestAnimationFrame(tick)
          }
          readAloudRafRef.current = window.requestAnimationFrame(tick)
        }

        const applyWhisperTimings = (
          rawWords: TimedWordEntry[],
          audioDur: number,
          isFinal: boolean
        ) => {
          if (rawWords.length === 0) return
          const activeDom = getActiveDom()
          if (!activeDom || activeDom.words.length === 0) return
          const domWords = activeDom.words

          let rangeEnd = domWords.length
          if (!isFinal) {
            // Partial Pass 1: find how far into the DOM these words reach so we never
            // stretch a 4-second prefix across the entire remaining message.
            let cursor = 0
            let lastMatch = -1
            for (const w of rawWords) {
              const target = normalizeWordToken(w.word)
              if (!target) continue
              const limit = Math.min(domWords.length, cursor + 12)
              for (let i = cursor; i < limit; i++) {
                const cand = domWords[i].norm
                if (
                  (target === 'and' && domWords[i].raw === '&') ||
                  (cand &&
                    (cand === target ||
                      (target.length >= 3 && cand.startsWith(target)) ||
                      (cand.length >= 3 && target.startsWith(cand)) ||
                      (target.length >= 4 && cand.includes(target))))
                ) {
                  lastMatch = i
                  cursor = i + 1
                  break
                }
              }
            }
            if (lastMatch < 0) return
            rangeEnd = Math.min(domWords.length, lastMatch + 1)
          }

          const aligned = alignSentenceTimingsToDomRange(
            rawWords,
            domWords,
            0,
            rangeEnd,
            audioDur > 0 ? audioDur : cumAudioSec
          )
          if (aligned.length > 0) {
            whisperSchedule = aligned
            const lastEnd = aligned[aligned.length - 1].end
            whisperCoveredUntilSec = Math.max(0, Math.min(audioDur || lastEnd, lastEnd) - 0.1)
            if (isFinal) {
              whisperIsFinal = true
            }
          }
        }

        const matchAndStampTokens = (tokens: string[]) => {
          if (tokens.length === 0) return
          const activeDom = getActiveDom()
          if (!activeDom || activeDom.words.length === 0) return
          const domWords = activeDom.words

          const findNextDomIdx = (normTarget: string): number => {
            if (!normTarget) return -1
            const limit = Math.min(domWords.length, domCursor + 14)
            for (let i = domCursor; i < limit; i++) {
              const cand = domWords[i].norm
              const raw = domWords[i].raw
              if (normTarget === 'and' && raw === '&') return i
              if (!cand) continue
              if (
                cand === normTarget ||
                (normTarget.length >= 3 && cand.startsWith(normTarget)) ||
                (cand.length >= 3 && normTarget.startsWith(cand)) ||
                (normTarget.length >= 4 && cand.includes(normTarget))
              ) {
                return i
              }
            }
            return -1
          }

          const matchedIndices: number[] = []
          for (const rawTok of tokens) {
            const norm = normalizeWordToken(rawTok)
            if (!norm) continue
            const idx = findNextDomIdx(norm)
            if (idx === -1) continue
            // Smoothly include up to 3 skipped speakable words (e.g. hyphen/slash tokens)
            if (idx > domCursor && idx - domCursor <= 3) {
              for (let g = domCursor; g < idx; g++) {
                if (domWords[g].norm) {
                  matchedIndices.push(g)
                }
              }
            }
            matchedIndices.push(idx)
            domCursor = idx + 1
          }

          if (matchedIndices.length === 0) return

          // Calibrated to Gemini 3.8 Live's empirically measured emission cadence:
          // Chunk 0 (cumAudioSec ~ 0) spans [0.00s .. 1.30s]; each subsequent 1s chunk
          // emitted at `cumAudioSec` describes the upcoming window [cumAudioSec + 0.45s .. +1.41s].
          const isFirstBatch = streamTimedWords.length === 0
          const windowStart = isFirstBatch
            ? 0
            : Math.max(lastStampedEnd, cumAudioSec + 0.45)
          const targetWindowEnd = isFirstBatch
            ? Math.max(1.25, matchedIndices.length * 0.36)
            : Math.max(windowStart + matchedIndices.length * 0.18, cumAudioSec + 1.41)
          const windowDur = Math.max(0.18, targetWindowEnd - windowStart)

          // Syllable + punctuation weighted distribution inside the chunk window
          const weights = matchedIndices.map((idx) => {
            const raw = domWords[idx]?.raw || ''
            const syllables = (raw.toLowerCase().match(/[aeiouy]+/g) || []).length
            const pause = /[.!?]["')\]]*$/.test(raw)
              ? 2.2
              : /[,;:—–]$/.test(raw)
              ? 1.3
              : 0
            return Math.max(1, syllables * 1.1 + raw.length * 0.1 + pause)
          })
          const totalW = weights.reduce((a, b) => a + b, 0)
          let acc = 0
          for (let i = 0; i < matchedIndices.length; i++) {
            const t = windowStart + (acc / totalW) * windowDur
            acc += weights[i]
            streamTimedWords.push({ domIdx: matchedIndices[i], audioTimeSec: t })
          }
          lastStampedEnd = windowStart + windowDur
        }

        const ingestTranscriptChunk = (chunk: string, flushAll = false) => {
          txPending += chunk
          if (flushAll) {
            const tokens = txPending.trim().split(/\s+/).filter(Boolean)
            txPending = ''
            matchAndStampTokens(tokens)
            return
          }
          // Flush all space-terminated words immediately; hold trailing partial word until next chunk
          const lastSpace = txPending.search(/\s[^\s]*$/)
          if (lastSpace !== -1) {
            const ready = txPending.slice(0, lastSpace + 1)
            txPending = txPending.slice(lastSpace + 1)
            const tokens = ready.trim().split(/\s+/).filter(Boolean)
            matchAndStampTokens(tokens)
          }
        }

        ws.onopen = () => {
          if (settled || signal.aborted) return
          ws.send(JSON.stringify({ text, voice }))
        }

        ws.onmessage = (event) => {
          if (settled || signal.aborted) return
          try {
            const msg = JSON.parse(String(event.data || '{}'))
            if (msg.type === 'audio' && msg.data) {
              const float32 = base64Pcm24kToFloat32(msg.data)
              if (float32.length === 0) return

              if (!receivedAnyAudio) {
                receivedAnyAudio = true
                // Play a 350ms silent warm-up buffer immediately so Windows/Bluetooth audio
                // wakes cleanly BEFORE Word 1 starts (zero cut-off first syllables).
                const warmupBuf = activeCtx.createBuffer(
                  1,
                  Math.round(24000 * WARMUP_PAD_SEC),
                  24000
                )
                const warmupSrc = activeCtx.createBufferSource()
                warmupSrc.buffer = warmupBuf
                warmupSrc.connect(activeCtx.destination)
                const now = activeCtx.currentTime
                warmupSrc.start(now)
                readAloudStreamSourcesRef.current.push(warmupSrc)
                warmupSrc.onended = () => {
                  readAloudStreamSourcesRef.current = readAloudStreamSourcesRef.current.filter(
                    (n) => n !== warmupSrc
                  )
                }

                nextPlayTime = now + WARMUP_PAD_SEC
                streamStartTime = nextPlayTime
                cumAudioSec = 0

                speechStartTimer = window.setTimeout(() => {
                  speechStartTimer = null
                  notifySpeechStart()
                }, Math.round((WARMUP_PAD_SEC - 0.03) * 1000))
              }

              const audioBuf = activeCtx.createBuffer(1, float32.length, 24000)
              audioBuf.getChannelData(0).set(float32)
              const src = activeCtx.createBufferSource()
              src.buffer = audioBuf
              src.connect(activeCtx.destination)
              const startAt = Math.max(activeCtx.currentTime + 0.01, nextPlayTime)
              src.start(startAt)
              nextPlayTime = startAt + audioBuf.duration
              cumAudioSec += audioBuf.duration
              readAloudStreamSourcesRef.current.push(src)
              src.onended = () => {
                readAloudStreamSourcesRef.current = readAloudStreamSourcesRef.current.filter(
                  (n) => n !== src
                )
              }
              ensureRafRunning()
            } else if (msg.type === 'output_transcript' && msg.text) {
              ingestTranscriptChunk(String(msg.text), false)
              ensureRafRunning()
            } else if (msg.type === 'word_timings' && Array.isArray(msg.words)) {
              const rawWords: TimedWordEntry[] = msg.words
                .filter(
                  (w: unknown): w is TimedWordEntry =>
                    Boolean(w) &&
                    typeof (w as TimedWordEntry).word === 'string' &&
                    typeof (w as TimedWordEntry).start === 'number'
                )
              applyWhisperTimings(
                rawWords,
                typeof msg.audio_duration === 'number' ? msg.audio_duration : cumAudioSec,
                Boolean(msg.is_final)
              )
              ensureRafRunning()
            } else if (msg.type === 'done') {
              ingestTranscriptChunk('', true)
              if (!receivedAnyAudio) {
                finish(false)
                return
              }
              const remainMs = Math.max(80, (nextPlayTime - activeCtx.currentTime) * 1000 + 120)
              readAloudEndTimerRef.current = window.setTimeout(() => {
                readAloudEndTimerRef.current = null
                finish(true)
              }, remainMs)
            } else if (msg.type === 'error') {
              console.warn('Gemini Live Read Aloud stream error:', msg.message)
              if (!receivedAnyAudio) {
                finish(false)
              } else {
                const remainMs = Math.max(80, (nextPlayTime - activeCtx.currentTime) * 1000 + 120)
                readAloudEndTimerRef.current = window.setTimeout(() => {
                  readAloudEndTimerRef.current = null
                  finish(true)
                }, remainMs)
              }
            }
          } catch {
            // ignore malformed event
          }
        }

        ws.onerror = () => {
          if (settled || signal.aborted) return
          if (!receivedAnyAudio) {
            finish(false)
          }
        }

        ws.onclose = () => {
          if (settled || signal.aborted) return
          if (!receivedAnyAudio) {
            finish(false)
          } else if (readAloudEndTimerRef.current === null) {
            ingestTranscriptChunk('', true)
            const remainMs = Math.max(80, (nextPlayTime - activeCtx.currentTime) * 1000 + 120)
            readAloudEndTimerRef.current = window.setTimeout(() => {
              readAloudEndTimerRef.current = null
              finish(true)
            }, remainMs)
          }
        }
      })
    },
    []
  )

  const fetchTtsBlob = useCallback(async (text: string, signal: AbortSignal): Promise<Blob | null> => {
    const clean = cleanForSpeech(text)
    if (!clean) return null
    const provider = 'kokoro'
    const voice = kokoroVoiceRef.current || 'af_heart'

    const res = await fetch(LOCAL_TTS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, voice, input: clean, speed: 1.0 }),
      signal,
    })
    if (!res.ok) return null
    return await res.blob()
  }, [])

  const playAudioBlob = useCallback((blob: Blob, signal: AbortSignal): Promise<void> => {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      const url = URL.createObjectURL(blob)
      ttsAudioUrlRef.current = url
      const audio = new Audio(url)
      ttsAudioRef.current = audio

      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
        if (ttsAudioUrlRef.current === url) {
          URL.revokeObjectURL(url)
          ttsAudioUrlRef.current = null
        }
        if (ttsAudioRef.current === audio) {
          ttsAudioRef.current = null
        }
        resolve()
      }
      const onAbort = () => {
        audio.pause()
        audio.src = ''
        cleanup()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      audio.onended = cleanup
      audio.onerror = cleanup
      audio.play().catch(cleanup)
    })
  }, [])

  // Stop all mic capture + speech recognition
  const stopMicCapture = useCallback(() => {
    if (levelTimerRef.current) {
      window.clearInterval(levelTimerRef.current)
      levelTimerRef.current = null
    }
    if (speechRecRef.current) {
      try {
        ;(speechRecRef.current as { stop: () => void }).stop()
      } catch {
        // ignore
      }
      speechRecRef.current = null
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.stop()
      } catch {
        // ignore
      }
    }
    mediaRecorderRef.current = null
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop())
      mediaStreamRef.current = null
    }
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => {})
      audioCtxRef.current = null
    }
    setMicLevel(0)
  }, [])

  // Rolling local faster-whisper dictation fallback (for embedded webviews without Web Speech API)
  const startWhisperDictationCycleRef = useRef<() => void>(() => {})

  const transcribeDictationBlob = useCallback(async (blob: Blob) => {
    if (!voiceActiveRef.current || isRespondingRef.current || blob.size < 1400) return
    setIsTranscribingChunk(true)
    try {
      const res = await fetch(LOCAL_STT_URL, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/webm' },
        body: blob,
      })
      if (res.ok) {
        const data = await res.json()
        const chunk = (data?.text || '').trim()
        if (chunk && voiceActiveRef.current && !isRespondingRef.current) {
          setInput((prev) => {
            const base = prev.trim()
            const next = base ? `${base} ${chunk}` : chunk
            committedDictationRef.current = next
            return next
          })
        }
      }
    } catch (err) {
      console.error('Dictation STT error:', err)
    } finally {
      setIsTranscribingChunk(false)
    }
  }, [])

  const startWhisperDictationCycle = useCallback(() => {
    const stream = mediaStreamRef.current
    if (!stream || !voiceActiveRef.current || isRespondingRef.current) return
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') return

    audioChunksRef.current = []
    speechDetectedRef.current = false
    silenceStartRef.current = null

    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm')
      ? 'audio/webm'
      : ''
    const recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream)

    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        audioChunksRef.current.push(e.data)
      }
    }

    recorder.onstop = () => {
      const chunks = audioChunksRef.current
      audioChunksRef.current = []
      const hadSpeech = speechDetectedRef.current
      speechDetectedRef.current = false
      silenceStartRef.current = null

      if (hadSpeech && chunks.length > 0 && voiceActiveRef.current && !isRespondingRef.current) {
        const blob = new Blob(chunks, { type: mimeType || 'audio/webm' })
        transcribeDictationBlob(blob)
      }
      if (voiceActiveRef.current && !isRespondingRef.current && !speechRecRef.current) {
        setTimeout(() => startWhisperDictationCycleRef.current(), 120)
      }
    }

    mediaRecorderRef.current = recorder
    recorder.start(250)
  }, [transcribeDictationBlob])

  useEffect(() => {
    startWhisperDictationCycleRef.current = startWhisperDictationCycle
  }, [startWhisperDictationCycle])

  // Start Inline Voice Mode (mic aura + live dictation into chat bar)
  const startInlineVoiceMode = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      mediaStreamRef.current = stream
      voiceActiveRef.current = true
      setVoiceModeActive(true)
      committedDictationRef.current = input.trim()

      // Live mic RMS level analyser for the flickering blue aura + Whisper VAD pause trigger
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const ctx = new AudioCtx()
      audioCtxRef.current = ctx
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      source.connect(analyser)
      const dataArray = new Uint8Array(analyser.fftSize)

      levelTimerRef.current = window.setInterval(() => {
        if (!voiceActiveRef.current) return
        analyser.getByteTimeDomainData(dataArray)
        let sumSq = 0
        for (let i = 0; i < dataArray.length; i++) {
          const v = (dataArray[i] - 128) / 128
          sumSq += v * v
        }
        const rms = Math.sqrt(sumSq / dataArray.length)
        // Smooth normalized 0..1 level for the glowing aura
        const level = isRespondingRef.current ? 0 : Math.min(1, rms * 9)
        setMicLevel(level)

        // If using Whisper fallback recorder, flush a dictated phrase on a brief 750ms pause
        if (!speechRecRef.current && !isRespondingRef.current) {
          const rec = mediaRecorderRef.current
          if (rec && rec.state === 'recording') {
            if (rms > 0.022) {
              speechDetectedRef.current = true
              silenceStartRef.current = null
            } else if (speechDetectedRef.current) {
              if (silenceStartRef.current === null) {
                silenceStartRef.current = Date.now()
              } else if (Date.now() - silenceStartRef.current >= 750) {
                rec.stop()
              }
            }
          }
        }
      }, 75)

      // Try browser native SpeechRecognition first for instant word-by-word typing;
      // auto-fallback to rolling local faster-whisper if unavailable or network-blocked
      const SpeechRec =
        (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown })
          .SpeechRecognition ||
        (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition

      if (SpeechRec) {
        try {
          const rec = new SpeechRec() as {
            continuous: boolean
            interimResults: boolean
            lang: string
            onresult: (e: {
              resultIndex: number
              results: { length: number; [i: number]: { isFinal: boolean; 0: { transcript: string } } }
            }) => void
            onerror: (e: { error: string }) => void
            onend: () => void
            start: () => void
            stop: () => void
          }
          rec.continuous = true
          rec.interimResults = true
          rec.lang = 'en-US'

          rec.onresult = (event) => {
            if (!voiceActiveRef.current || isRespondingRef.current) return
            let interim = ''
            let finalAdded = ''
            for (let i = event.resultIndex; i < event.results.length; i++) {
              const transcript = event.results[i][0].transcript
              if (event.results[i].isFinal) {
                finalAdded += transcript + ' '
              } else {
                interim += transcript
              }
            }
            if (finalAdded.trim()) {
              committedDictationRef.current = [
                committedDictationRef.current.trim(),
                finalAdded.trim(),
              ]
                .filter(Boolean)
                .join(' ')
            }
            const combined = [committedDictationRef.current.trim(), interim.trim()]
              .filter(Boolean)
              .join(' ')
            setInput(combined)
          }

          rec.onerror = (e) => {
            if (e.error === 'network' || e.error === 'service-not-allowed' || e.error === 'not-allowed') {
              // Seamless fallback to local faster-whisper dictation!
              speechRecRef.current = null
              try {
                rec.stop()
              } catch {
                // ignore
              }
              if (voiceActiveRef.current && !isRespondingRef.current) {
                startWhisperDictationCycleRef.current()
              }
            }
          }

          rec.onend = () => {
            if (voiceActiveRef.current && !isRespondingRef.current && speechRecRef.current === rec) {
              try {
                rec.start()
              } catch {
                // ignore
              }
            }
          }

          speechRecRef.current = rec
          rec.start()
        } catch {
          speechRecRef.current = null
          startWhisperDictationCycleRef.current()
        }
      } else {
        startWhisperDictationCycleRef.current()
      }

      textareaRef.current?.focus()
    } catch (err: unknown) {
      toast.error('Microphone access denied: ' + ((err as Error)?.message || 'Allow mic permission'))
    }
  }, [input])

  const flushPendingGeminiReveal = useCallback(() => {
    if (geminiRevealRafRef.current !== null) {
      window.cancelAnimationFrame(geminiRevealRafRef.current)
      geminiRevealRafRef.current = null
    }
    geminiTimedWordsRef.current = []
    geminiTurnStartAudioTimeRef.current = null
    geminiCumAudioSecRef.current = 0
    geminiLastRevealIdxRef.current = -1
    setGeminiRevealedWords(null)
    setStreamingReplyText('')

    const pending = geminiPendingCommitRef.current
    if (pending) {
      geminiPendingCommitRef.current = null
      if (pending.userText && !pending.alreadyCommitted) {
        appendVoiceTurn({
          id: `voice-user-${Date.now()}`,
          type: 'human',
          content: pending.userText,
        })
      }
      if (pending.aiText) {
        appendVoiceTurn({
          id: `voice-ai-${Date.now() + 1}`,
          type: 'ai',
          content: pending.aiText,
        })
      }
    }
  }, [appendVoiceTurn])

  const startGeminiRevealLoop = useCallback(() => {
    if (geminiRevealRafRef.current !== null) return
    const tick = () => {
      const pCtx = geminiPlayCtxRef.current
      const turnStart = geminiTurnStartAudioTimeRef.current
      const words = geminiTimedWordsRef.current

      if (pCtx && turnStart !== null && words.length > 0) {
        const playedSec = Math.max(0, pCtx.currentTime - turnStart)
        let idx = -1
        for (let i = 0; i < words.length; i++) {
          if (words[i].audioTimeSec <= playedSec) {
            idx = i
          } else {
            break
          }
        }
        if (idx >= 0 && idx !== geminiLastRevealIdxRef.current) {
          geminiLastRevealIdxRef.current = idx
          let before = ''
          for (let i = 0; i < idx; i++) {
            before += words[i].token
          }
          setGeminiRevealedWords({ before, active: words[idx].token })
        }
      }

      if (geminiAiSpeakingRef.current || geminiPendingCommitRef.current !== null) {
        geminiRevealRafRef.current = window.requestAnimationFrame(tick)
      } else {
        geminiRevealRafRef.current = null
      }
    }
    geminiRevealRafRef.current = window.requestAnimationFrame(tick)
  }, [])

  // Stop scheduled Gemini Live audio buffers (used on barge-in, Stop button, or disconnect)
  const stopGeminiLivePlayback = useCallback(() => {
    if (geminiSpeakingTimerRef.current) {
      window.clearTimeout(geminiSpeakingTimerRef.current)
      geminiSpeakingTimerRef.current = null
    }
    for (const src of geminiActiveSourcesRef.current) {
      try {
        src.stop()
      } catch {
        // ignore
      }
    }
    geminiActiveSourcesRef.current = []
    if (geminiPlayCtxRef.current) {
      geminiNextPlayTimeRef.current = geminiPlayCtxRef.current.currentTime
    }
    geminiAiSpeakingRef.current = false
    geminiEchoTailUntilRef.current = Date.now() + 500
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getAudioTracks().forEach((t) => {
        t.enabled = true
      })
    }
    flushPendingGeminiReveal()
    setIsAiSpeaking(false)
  }, [flushPendingGeminiReveal])

  const stopGeminiLiveSession = useCallback(() => {
    voiceActiveRef.current = false
    isRespondingRef.current = false
    geminiRagModeRef.current = false
    geminiUserWasSpeakingRef.current = false
    geminiInteractionInProgressRef.current = false
    geminiPendingToolsRef.current = false
    geminiAwaitingToolAnswerRef.current = false
    geminiGoAwayPendingRef.current = false
    geminiResumingRef.current = false
    geminiResumeHandleRef.current = null
    setVoiceModeActive(false)
    setIsStreamingVoiceReply(false)
    setIsGeminiThinking(false)
    setGeminiStatusText(null)
    setGeminiConnecting(false)
    stopGeminiLivePlayback()
    stopMicCapture()

    if (geminiProcessorRef.current) {
      try {
        geminiProcessorRef.current.disconnect()
      } catch {
        // ignore
      }
      geminiProcessorRef.current = null
    }
    if (geminiMicCtxRef.current && geminiMicCtxRef.current.state !== 'closed') {
      geminiMicCtxRef.current.close().catch(() => {})
      geminiMicCtxRef.current = null
    }
    if (geminiPlayCtxRef.current && geminiPlayCtxRef.current.state !== 'closed') {
      geminiPlayCtxRef.current.close().catch(() => {})
      geminiPlayCtxRef.current = null
    }
    if (geminiWsRef.current) {
      try {
        if (geminiWsRef.current.readyState === WebSocket.OPEN) {
          geminiWsRef.current.send(JSON.stringify({ type: 'close' }))
        }
        geminiWsRef.current.close()
      } catch {
        // ignore
      }
      geminiWsRef.current = null
    }

    // Preserve any partial AI transcript generated before stopping
    const leftoverUser = geminiUserBufRef.current.trim()
    const leftoverUserCommitted = geminiUserCommittedRef.current
    const leftoverAi = geminiAiBufRef.current.trim()
    geminiUserBufRef.current = ''
    geminiUserCommittedRef.current = false
    geminiAiBufRef.current = ''
    if (leftoverAi) {
      if (leftoverUser && !leftoverUserCommitted) {
        appendVoiceTurn({ id: `voice-user-${Date.now()}`, type: 'human', content: leftoverUser })
      }
      appendVoiceTurn({ id: `voice-ai-${Date.now() + 1}`, type: 'ai', content: leftoverAi })
      void persistVoiceTurnToDb(leftoverUser || '(Voice message)', leftoverAi)
    }
    setStreamingReplyText('')
    setMicLevel(0)
  }, [stopGeminiLivePlayback, stopMicCapture, appendVoiceTurn, persistVoiceTurnToDb])

  // Fetch and cache source text metadata: full text for short articles (<= 35k chars),
  // opening Table of Contents (12k chars) for massive textbooks (> 35k chars).
  const loadCheckedSourceSummaries = useCallback(async () => {
    const checkedSources = sources.filter(
      (s) => (contextSelections.sources[s.id] ?? 'off') !== 'off'
    )
    const entries = await Promise.all(
      checkedSources.map(async (s) => {
        const cached = sourceTextCacheRef.current[s.id]
        if (cached) return cached
        try {
          const res = await fetch(`/api/sources/${encodeURIComponent(s.id)}`)
          if (res.ok) {
            const detail = await res.json()
            const raw = String(detail.full_text || detail.content || '')
            const ghMarkerIdx = raw.indexOf('<!-- GITHUB_INDEXED_FILES_START -->')
            const isLarge = raw.length > 35000 || ghMarkerIdx !== -1
            const summaryText =
              ghMarkerIdx !== -1
                ? raw.slice(0, Math.min(ghMarkerIdx, 16000)).trim()
                : isLarge
                  ? raw.slice(0, 12000)
                  : raw
            const entry = {
              title: String(detail.title || s.title || s.id),
              text: summaryText,
              fullLen: raw.length,
              isLarge,
            }
            sourceTextCacheRef.current[s.id] = entry
            return entry
          }
        } catch {
          // ignore
        }
        return {
          title: String(s.title || s.id),
          text: '',
          fullLen: 0,
          isLarge: false,
        }
      })
    )
    return entries
  }, [sources, contextSelections.sources])

  // Hybrid Vector RAG lookup strictly scoped to the active notebook's checked sources & notes
  const retrieveNotebookRagBlock = useCallback(
    async (question: string, maxChars = 55000, signal?: AbortSignal): Promise<string> => {
      const checkedSources = sources.filter(
        (s) => (contextSelections.sources[s.id] ?? 'off') !== 'off'
      )
      if (checkedSources.length === 0) return ''

      const allowedParentIds = new Set<string>([
        ...checkedSources.map((s) => s.id),
        ...notes.map((n) => n.id),
      ])

      try {
        const res = await fetch('/api/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: question,
            type: 'vector',
            limit: 25,
            search_sources: true,
            search_notes: true,
            minimum_score: 0.2,
            scope_notebook_ids: [notebookId],
          }),
          signal,
        })
        if (!res.ok) return ''
        const data = await res.json()
        const rawResults = Array.isArray(data?.results) ? data.results : []

        const scoped = rawResults.filter((item: Record<string, unknown>) => {
          const pid = String(item.parent_id || '')
          const id = String(item.id || '')
          return allowedParentIds.has(pid) || allowedParentIds.has(id)
        })
        if (scoped.length === 0) return ''

        const blocks: string[] = []
        let used = 0
        for (const item of scoped) {
          const title = String(item.title || item.parent_id || 'Source')
          const sim = typeof item.similarity === 'number' ? item.similarity.toFixed(3) : 'n/a'
          const rawMatches = item.matches ?? item.content ?? ''
          const body = Array.isArray(rawMatches)
            ? rawMatches.map((m) => String(m)).join('\n\n')
            : String(rawMatches)
          if (!body.trim()) continue
          const chunk = `[Retrieved from: ${title} | similarity=${sim}]\n${body}`
          if (used + chunk.length > maxChars) {
            const remaining = maxChars - used
            if (remaining > 400) {
              blocks.push(chunk.slice(0, remaining))
            }
            break
          }
          blocks.push(chunk)
          used += chunk.length
        }
        return blocks.join('\n\n')
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err
        console.error('Hybrid Vector RAG search error:', err)
        return ''
      }
    },
    [sources, contextSelections.sources, notes, notebookId]
  )

  const startGeminiLiveSession = useCallback(async (resumeHandleOverride?: string | null) => {
    const isManualMode = geminiSendModeRef.current === 'manual'
    const isResume = Boolean(resumeHandleOverride)
    if (!isResume) {
      geminiResumeHandleRef.current = null
      setGeminiConnecting(true)
    }
    geminiGoAwayPendingRef.current = false
    geminiResumingRef.current = false
    geminiInteractionInProgressRef.current = false
    geminiPendingToolsRef.current = false
    geminiAwaitingToolAnswerRef.current = false
    try {
      let handsFreeStream: MediaStream | null = null
      if (!isManualMode) {
        handsFreeStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        })
        mediaStreamRef.current = handsFreeStream
      }

      // Adaptive context strategy for Gemini Live:
      // - Small notebooks (<= 40k total source chars, no large books/repos): pre-load full text
      //   for instant replies and zero retrieval misses.
      // - Large notebooks (> 40k chars or large books/repos): send only a lightweight Source Catalog
      //   in system_instruction and retrieve only meaningful RAG chunks per question (Press ↑ runs
      //   RAG directly; Hands-free uses the backend `search_notebook` Live tool call).
      const LIVE_FULL_CONTEXT_THRESHOLD = 40_000
      const MAX_LIVE_NOTES_CHARS = 12_000
      const sourceEntries = await loadCheckedSourceSummaries()
      const totalFullChars = sourceEntries.reduce((sum, e) => sum + e.fullLen, 0)
      const hasLargeSource = sourceEntries.some((e) => e.isLarge)
      const useRagMode = totalFullChars > LIVE_FULL_CONTEXT_THRESHOLD || hasLargeSource
      geminiRagModeRef.current = useRagMode

      const checkedSourceIds = sources
        .filter((s) => (contextSelections.sources[s.id] ?? 'off') !== 'off')
        .map((s) => s.id)
      const allowedParentIds = [...checkedSourceIds, ...notes.map((n) => n.id)]

      const ctx = await chat.buildContext()
      const rawNotes = (ctx?.notes as Array<Record<string, unknown>>) || []

      let systemInstruction: string
      if (!useRagMode) {
        const sourcesText = sourceEntries
          .map((e) =>
            e.text.trim()
              ? `[Source: ${e.title}]\n${e.text}`
              : `[Source: ${e.title}]\n(No extracted text available)`
          )
          .join('\n\n')
        const rawNotesText = rawNotes
          .map(
            (n) =>
              `[Note: ${n.title || n.id || 'Untitled'}]\n${String(n.content || n.text || '').slice(
                0,
                6000
              )}`
          )
          .join('\n\n')
        const notesText =
          rawNotesText.length > MAX_LIVE_NOTES_CHARS
            ? `${rawNotesText.slice(0, MAX_LIVE_NOTES_CHARS)}\n...[additional notes truncated]`
            : rawNotesText

        systemInstruction = `You are a knowledgeable, helpful voice research assistant for the notebook "${
          notebook?.name || 'Notebook'
        }".
Answer the user's spoken or typed questions directly based on the complete notebook sources and notes below.
Give clear, thorough, well-explained spoken answers — cite specific source names, numbers, and concrete details whenever relevant, and speak in natural conversational sentences rather than overly terse one-liners.

NOTEBOOK SOURCES:
---
${sourcesText.trim() || 'No source documents selected.'}
---

NOTEBOOK NOTES:
---
${notesText.trim() || 'No notes available.'}
---`
      } else {
        const catalogLines = sourceEntries.map((e, i) => {
          const preview = e.text.replace(/\s+/g, ' ').trim().slice(0, 180)
          return `${i + 1}. ${e.title}${preview ? ` — ${preview}...` : ''}`
        })
        const noteTitles = rawNotes
          .map((n) => `- ${String(n.title || n.id || 'Untitled')}`)
          .join('\n')

        systemInstruction = `You are a knowledgeable, helpful voice research assistant for the notebook "${
          notebook?.name || 'Notebook'
        }".
This notebook contains ${sourceEntries.length} checked sources (~${totalFullChars.toLocaleString()} chars total), so full source content is retrieved on demand via RAG rather than pre-loaded here.

CRITICAL GROUNDING RULES:
1. If the user's turn includes "TOP VECTOR-RETRIEVED PASSAGES FROM THIS NOTEBOOK", answer directly from those passages and cite the source names.
2. If the user speaks a question without attached passages (hands-free voice), you MUST call the asynchronous \`search_notebook\` tool with a focused search query BEFORE answering any factual question about the notebook. Because \`search_notebook\` runs asynchronously, you may briefly acknowledge that you are checking the sources and then deliver the grounded answer once the passages arrive.
3. If \`search_web\` is available and the user asks about current external facts not in the notebook, call \`search_web\` asynchronously.
4. Give clear, thorough, natural spoken answers grounded in the retrieved passages, citing source titles and concrete details.

SOURCE CATALOG (${sourceEntries.length} checked sources):
---
${catalogLines.join('\n') || 'No source documents selected.'}
---

NOTEBOOK NOTES:
---
${noteTitles || 'No notes available.'}
---`
      }

      const wsHost =
        typeof window !== 'undefined' ? window.location.hostname || '127.0.0.1' : '127.0.0.1'
      const wsProto = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'wss' : 'ws'
      const ws = new WebSocket(`${wsProto}://${wsHost}:5055/api/gemini-live/ws`)
      geminiWsRef.current = ws
      geminiUserBufRef.current = ''
      geminiUserCommittedRef.current = false
      geminiAiBufRef.current = ''
      geminiUserWasSpeakingRef.current = false

      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const playCtx = new AudioCtx({ sampleRate: 24000 })
      geminiPlayCtxRef.current = playCtx
      geminiNextPlayTimeRef.current = playCtx.currentTime

      const activeModel = geminiLiveModelRef.current || 'gemini-3.8-live'
      const activeThinkingLevel = geminiLiveThinkingLevelRef.current || 'low'

      const triggerTransparentResume = () => {
        const handle = geminiResumeHandleRef.current
        if (!handle || !voiceActiveRef.current || geminiResumingRef.current) return
        geminiResumingRef.current = true
        geminiGoAwayPendingRef.current = false
        try {
          if (geminiProcessorRef.current) {
            geminiProcessorRef.current.disconnect()
            geminiProcessorRef.current = null
          }
          if (geminiMicCtxRef.current && geminiMicCtxRef.current.state !== 'closed') {
            geminiMicCtxRef.current.close().catch(() => {})
            geminiMicCtxRef.current = null
          }
          if (geminiPlayCtxRef.current && geminiPlayCtxRef.current.state !== 'closed') {
            geminiPlayCtxRef.current.close().catch(() => {})
            geminiPlayCtxRef.current = null
          }
          if (geminiWsRef.current) {
            try {
              if (geminiWsRef.current.readyState === WebSocket.OPEN) {
                geminiWsRef.current.send(JSON.stringify({ type: 'close' }))
              }
              geminiWsRef.current.close()
            } catch {
              // ignore
            }
            geminiWsRef.current = null
          }
        } catch {
          // ignore
        }
        startGeminiLiveSessionRef.current(handle)
      }

      const finalizeGeminiTurn = () => {
        setIsGeminiThinking(false)
        setGeminiStatusText(null)
        geminiUserWasSpeakingRef.current = false
        geminiInteractionInProgressRef.current = false
        geminiPendingToolsRef.current = false
        geminiAwaitingToolAnswerRef.current = false
        const audioStillPlaying = Boolean(geminiSpeakingTimerRef.current)
        const userText = geminiUserBufRef.current.trim()
        const alreadyCommitted = geminiUserCommittedRef.current
        const aiText = geminiAiBufRef.current.trim()
        geminiUserBufRef.current = ''
        geminiUserCommittedRef.current = false
        geminiAiBufRef.current = ''
        if (!isManualMode) {
          setInput('')
        }

        // Persist to DB immediately so the turn is never lost
        if (aiText) {
          void persistVoiceTurnToDb(userText || '(Voice message)', aiText)
        }

        if (audioStillPlaying && aiText) {
          // Keep sequential word-by-word reveal running in sync until the audio finishes!
          geminiPendingCommitRef.current = { userText, alreadyCommitted, aiText }
          startGeminiRevealLoop()
        } else {
          geminiAiSpeakingRef.current = false
          geminiEchoTailUntilRef.current = Date.now() + 700
          geminiLastVoiceActivityRef.current = 0
          if (isManualMode) {
            isRespondingRef.current = false
            setIsStreamingVoiceReply(false)
            if (voiceActiveRef.current) {
              resumeDictationAfterAiRef.current()
            }
          } else if (voiceActiveRef.current && mediaStreamRef.current) {
            mediaStreamRef.current.getAudioTracks().forEach((t) => {
              t.enabled = true
            })
          }
          setIsStreamingVoiceReply(false)
          geminiPendingCommitRef.current = aiText
            ? { userText, alreadyCommitted, aiText }
            : null
          flushPendingGeminiReveal()
          if (geminiGoAwayPendingRef.current && geminiResumeHandleRef.current) {
            triggerTransparentResume()
          }
        }
      }

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'setup',
            model: activeModel,
            thinking_level: activeThinkingLevel,
            voice: geminiVoiceRef.current || 'Kore',
            system_instruction: systemInstruction,
            enable_rag_tool: useRagMode,
            enable_web_search: webSearchEnabledRef.current,
            notebook_id: notebookId,
            allowed_parent_ids: allowedParentIds,
            resume_handle: resumeHandleOverride || null,
          })
        )
      }

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string)
          if (msg.type === 'ready') {
            setGeminiConnecting(false)
            if (isManualMode) {
              // Press ↑ to send mode: dictate into the chat box (user reviews/edits and presses ↑)
              if (!isResume) {
                void startInlineVoiceMode()
              }
            } else if (handsFreeStream) {
              voiceActiveRef.current = true
              setVoiceModeActive(true)
              // Hands-free mode: stream 16kHz PCM mic audio directly to Gemini 3.8 Live
              const micCtx = new AudioCtx()
              geminiMicCtxRef.current = micCtx
              const micSrc = micCtx.createMediaStreamSource(handsFreeStream)
              const processor = micCtx.createScriptProcessor(4096, 1, 1)
              geminiProcessorRef.current = processor

              processor.onaudioprocess = (e) => {
                if (!voiceActiveRef.current || ws.readyState !== WebSocket.OPEN) return
                if (geminiAiSpeakingRef.current || Date.now() < geminiEchoTailUntilRef.current) {
                  setMicLevel(0)
                  return
                }
                const inputData = e.inputBuffer.getChannelData(0)
                let sumSq = 0
                for (let i = 0; i < inputData.length; i++) {
                  sumSq += inputData[i] * inputData[i]
                }
                const rms = Math.sqrt(sumSq / inputData.length)
                setMicLevel(Math.min(1, rms * 9))

                const now = Date.now()
                if (rms > 0.015) {
                  geminiLastVoiceActivityRef.current = now
                  geminiUserWasSpeakingRef.current = true
                }
                if (now - geminiLastVoiceActivityRef.current <= 1200) {
                  const b64 = floatTo16kPcmBase64(inputData, micCtx.sampleRate)
                  ws.send(JSON.stringify({ type: 'audio', data: b64 }))
                } else if (geminiUserWasSpeakingRef.current) {
                  geminiUserWasSpeakingRef.current = false
                  // Hybrid VAD: signal end of speech stream immediately for lower latency
                  ws.send(JSON.stringify({ type: 'audio_stream_end' }))
                  if (geminiUserBufRef.current.trim()) {
                    setIsGeminiThinking(true)
                    setGeminiStatusText(
                      activeModel === 'gemini-3.8-live-extended-thinking'
                        ? 'Thinking deeply...'
                        : 'Thinking...'
                    )
                  }
                }
              }

              micSrc.connect(processor)
              processor.connect(micCtx.destination)
            }
          } else if (msg.type === 'session_resumption' && msg.handle) {
            geminiResumeHandleRef.current = String(msg.handle)
          } else if (msg.type === 'go_away') {
            geminiGoAwayPendingRef.current = true
            if (
              !geminiAiSpeakingRef.current &&
              !geminiInteractionInProgressRef.current &&
              !geminiPendingToolsRef.current &&
              !isRespondingRef.current
            ) {
              triggerTransparentResume()
            }
          } else if (msg.type === 'status') {
            if (msg.status === 'searching_sources') {
              geminiPendingToolsRef.current = true
              geminiAwaitingToolAnswerRef.current = true
              setIsGeminiThinking(true)
              setGeminiStatusText('Searching notebook sources...')
            } else if (msg.status === 'searching_web') {
              geminiPendingToolsRef.current = true
              geminiAwaitingToolAnswerRef.current = true
              setIsGeminiThinking(true)
              setGeminiStatusText('Searching the web...')
            } else if (msg.status === 'idle') {
              geminiPendingToolsRef.current = false
              if (geminiInteractionInProgressRef.current) {
                setGeminiStatusText('Thinking deeply...')
              } else if (geminiAwaitingToolAnswerRef.current) {
                setGeminiStatusText('Thinking...')
              }
            }
          } else if (msg.type === 'interaction_status') {
            if (msg.status === 'IN_PROGRESS') {
              geminiInteractionInProgressRef.current = true
              if (!geminiAiSpeakingRef.current) {
                setIsGeminiThinking(true)
                if (!geminiPendingToolsRef.current) {
                  setGeminiStatusText('Thinking deeply...')
                }
              }
            } else if (msg.status === 'IDLE') {
              const wasInProgress = geminiInteractionInProgressRef.current
              geminiInteractionInProgressRef.current = false
              geminiPendingToolsRef.current = false
              geminiAwaitingToolAnswerRef.current = false
              if (wasInProgress && (geminiAiBufRef.current.trim() || isRespondingRef.current)) {
                finalizeGeminiTurn()
              } else {
                setIsGeminiThinking(false)
                setGeminiStatusText(null)
              }
            }
          } else if (msg.type === 'input_transcript' && msg.text) {
            if (!isManualMode && !geminiAiSpeakingRef.current && Date.now() >= geminiEchoTailUntilRef.current) {
              geminiUserBufRef.current += msg.text
              setInput(geminiUserBufRef.current.trim())
            }
          } else if (msg.type === 'output_transcript' && msg.text) {
            setIsGeminiThinking(false)
            if (!geminiPendingToolsRef.current) {
              geminiAwaitingToolAnswerRef.current = false
            }
            if (!geminiAiSpeakingRef.current) {
              // If a previous turn's reveal was still pending commit, flush it cleanly first
              if (geminiPendingCommitRef.current) {
                flushPendingGeminiReveal()
              }
              geminiAiSpeakingRef.current = true
              if (!isManualMode) {
                if (handsFreeStream) {
                  handsFreeStream.getAudioTracks().forEach((t) => {
                    t.enabled = false
                  })
                }
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'audio_stream_end' }))
                }
                // Show spoken user question bubble immediately BEFORE the streaming answer!
                const spokenUser = geminiUserBufRef.current.trim()
                if (spokenUser && !geminiUserCommittedRef.current) {
                  geminiUserCommittedRef.current = true
                  appendVoiceTurn({ id: `voice-user-${Date.now()}`, type: 'human', content: spokenUser })
                  setInput('')
                }
              }
            }
            geminiAiBufRef.current += msg.text
            // Stamp incoming transcript tokens with the current scheduled Web Audio offset
            // (empirically aligned within ~100-200ms of actual spoken playback)
            const chunkTokens = String(msg.text).match(/\s*\S+/g) || []
            const list = geminiTimedWordsRef.current
            const baseSec = Math.max(0, geminiCumAudioSecRef.current - 0.14)
            let lastTime = list.length > 0 ? list[list.length - 1].audioTimeSec : -0.18
            for (let ti = 0; ti < chunkTokens.length; ti++) {
              const stamped = Math.max(baseSec + ti * 0.18, lastTime + 0.12)
              list.push({ token: chunkTokens[ti], audioTimeSec: stamped })
              lastTime = stamped
            }
            startGeminiRevealLoop()
          } else if (msg.type === 'audio' && msg.data) {
            setIsGeminiThinking(false)
            if (!geminiPendingToolsRef.current) {
              geminiAwaitingToolAnswerRef.current = false
            }
            if (!geminiAiSpeakingRef.current) {
              if (geminiPendingCommitRef.current) {
                flushPendingGeminiReveal()
              }
              geminiAiSpeakingRef.current = true
              if (!isManualMode) {
                if (handsFreeStream) {
                  handsFreeStream.getAudioTracks().forEach((t) => {
                    t.enabled = false
                  })
                }
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'audio_stream_end' }))
                }
                const spokenUser = geminiUserBufRef.current.trim()
                if (spokenUser && !geminiUserCommittedRef.current) {
                  geminiUserCommittedRef.current = true
                  appendVoiceTurn({ id: `voice-user-${Date.now()}`, type: 'human', content: spokenUser })
                  setInput('')
                }
              }
            }
            const pCtx = geminiPlayCtxRef.current
            if (pCtx && pCtx.state !== 'closed') {
              if (pCtx.state === 'suspended') {
                pCtx.resume().catch(() => {})
              }
              const float32 = base64Pcm24kToFloat32(msg.data)
              const audioBuf = pCtx.createBuffer(1, float32.length, 24000)
              audioBuf.getChannelData(0).set(float32)
              const srcNode = pCtx.createBufferSource()
              srcNode.buffer = audioBuf
              srcNode.connect(pCtx.destination)
              const startAt = Math.max(pCtx.currentTime, geminiNextPlayTimeRef.current)
              if (geminiTurnStartAudioTimeRef.current === null) {
                geminiTurnStartAudioTimeRef.current = startAt
                geminiCumAudioSecRef.current = 0
              }
              srcNode.start(startAt)
              geminiNextPlayTimeRef.current = startAt + audioBuf.duration
              geminiCumAudioSecRef.current += audioBuf.duration
              geminiActiveSourcesRef.current.push(srcNode)
              startGeminiRevealLoop()
              srcNode.onended = () => {
                geminiActiveSourcesRef.current = geminiActiveSourcesRef.current.filter(
                  (n) => n !== srcNode
                )
              }
              setIsAiSpeaking(true)
              if (geminiSpeakingTimerRef.current) {
                window.clearTimeout(geminiSpeakingTimerRef.current)
              }
              const remainMs = Math.max(150, (geminiNextPlayTimeRef.current - pCtx.currentTime) * 1000 + 180)
              geminiSpeakingTimerRef.current = window.setTimeout(() => {
                geminiSpeakingTimerRef.current = null
                geminiAiSpeakingRef.current = false
                geminiEchoTailUntilRef.current = Date.now() + 700
                geminiLastVoiceActivityRef.current = 0
                setIsAiSpeaking(false)

                // If Gemini 3.8 Extended Thinking or an async tool call is still in progress
                // (e.g., right after a spoken filler like "Checking your sources..."),
                // keep the thinking indicator visible and wait for the follow-up answer.
                if (geminiInteractionInProgressRef.current || geminiPendingToolsRef.current) {
                  setIsGeminiThinking(true)
                  return
                }

                // Audio finished playing: cleanly swap live word-by-word reveal into final chat message
                flushPendingGeminiReveal()
                if (isManualMode) {
                  isRespondingRef.current = false
                  setIsStreamingVoiceReply(false)
                  if (voiceActiveRef.current) {
                    resumeDictationAfterAiRef.current()
                  }
                } else if (voiceActiveRef.current && mediaStreamRef.current) {
                  mediaStreamRef.current.getAudioTracks().forEach((t) => {
                    t.enabled = true
                  })
                }
                if (geminiGoAwayPendingRef.current && geminiResumeHandleRef.current) {
                  triggerTransparentResume()
                }
              }, remainMs)
            }
          } else if (msg.type === 'interrupted') {
            setIsGeminiThinking(false)
            setGeminiStatusText(null)
            geminiInteractionInProgressRef.current = false
            geminiPendingToolsRef.current = false
            geminiAwaitingToolAnswerRef.current = false
            stopGeminiLivePlayback()
          } else if (msg.type === 'turn_complete') {
            const stillWorking =
              msg.interaction_status === 'IN_PROGRESS' ||
              geminiInteractionInProgressRef.current ||
              (typeof msg.pending_tools === 'number' && msg.pending_tools > 0) ||
              geminiPendingToolsRef.current ||
              geminiAwaitingToolAnswerRef.current

            if (stillWorking) {
              // Gemini 3.8 Live is still running an async tool or background extended thinking
              // (e.g. after a spoken conversational filler). Keep accumulating seamlessly.
              if (geminiAiBufRef.current && !/\s$/.test(geminiAiBufRef.current)) {
                geminiAiBufRef.current += ' '
              }
              if (!geminiAiSpeakingRef.current) {
                setIsGeminiThinking(true)
              }
              return
            }

            finalizeGeminiTurn()
          } else if (msg.type === 'error') {
            toast.error(`Gemini 3.8 Live: ${msg.message || 'Connection error'}`)
            stopGeminiLiveSession()
          }
        } catch {
          // ignore malformed event
        }
      }

      ws.onerror = () => {
        if (geminiResumingRef.current) return
        toast.error('Gemini Live WebSocket error — check that the Open Notebook API is running')
        stopGeminiLiveSession()
      }

      ws.onclose = () => {
        if (geminiResumingRef.current) {
          return
        }
        if (voiceActiveRef.current && geminiGoAwayPendingRef.current && geminiResumeHandleRef.current) {
          triggerTransparentResume()
          return
        }
        if (voiceActiveRef.current) {
          stopGeminiLiveSession()
        } else {
          setGeminiConnecting(false)
        }
      }
    } catch (err: unknown) {
      setGeminiConnecting(false)
      toast.error('Gemini 3.8 Live failed: ' + ((err as Error)?.message || 'Allow microphone permission'))
      stopGeminiLiveSession()
    }
  }, [
    chat,
    loadCheckedSourceSummaries,
    notebook?.name,
    notebookId,
    sources,
    contextSelections.sources,
    notes,
    startInlineVoiceMode,
    stopGeminiLivePlayback,
    stopGeminiLiveSession,
    flushPendingGeminiReveal,
    startGeminiRevealLoop,
    appendVoiceTurn,
    persistVoiceTurnToDb,
  ])

  useEffect(() => {
    startGeminiLiveSessionRef.current = (handle) => {
      void startGeminiLiveSession(handle)
    }
  }, [startGeminiLiveSession])

  const stopInlineVoiceMode = useCallback(() => {
    voiceActiveRef.current = false
    isRespondingRef.current = false
    setVoiceModeActive(false)
    stopVoicePlayback()
    stopMicCapture()
    if (geminiWsRef.current) {
      stopGeminiLiveSession()
    }
  }, [stopVoicePlayback, stopMicCapture, stopGeminiLiveSession])

  useEffect(() => {
    return () => {
      voiceActiveRef.current = false
      stopVoicePlayback()
      stopMicCapture()
      if (geminiWsRef.current) {
        stopGeminiLiveSession()
      }
    }
  }, [stopVoicePlayback, stopMicCapture, stopGeminiLiveSession])

  // Pause mic + SpeechRecognition completely while AI speaks so speaker audio NEVER bleeds into the input box
  const pauseDictationForAi = useCallback(() => {
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getAudioTracks().forEach((t) => {
        t.enabled = false
      })
    }
    if (speechRecRef.current) {
      try {
        const rec = speechRecRef.current as { abort?: () => void; stop: () => void }
        if (rec.abort) rec.abort()
        else rec.stop()
      } catch {
        // ignore
      }
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      speechDetectedRef.current = false
      try {
        mediaRecorderRef.current.stop()
      } catch {
        // ignore
      }
    }
    setMicLevel(0)
  }, [])

  // Resume mic + SpeechRecognition after a short acoustic tail delay so speaker echo has faded
  const resumeDictationAfterAi = useCallback(() => {
    setTimeout(() => {
      if (!voiceActiveRef.current || isRespondingRef.current) return
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getAudioTracks().forEach((t) => {
          t.enabled = true
        })
      }
      if (speechRecRef.current) {
        try {
          ;(speechRecRef.current as { start: () => void }).start()
        } catch {
          // already started
        }
      } else {
        startWhisperDictationCycleRef.current()
      }
    }, 350)
  }, [])

  useEffect(() => {
    resumeDictationAfterAiRef.current = resumeDictationAfterAi
  }, [resumeDictationAfterAi])

  const handleToggleVoiceButton = () => {
    if (geminiConnecting) {
      stopGeminiLiveSession()
      return
    }
    // If AI is currently speaking (in Local Voice or Gemini Live Press-↑ mode), clicking interrupts speech & resumes dictation
    if (
      (engineRef.current !== 'gemini-live' || geminiSendModeRef.current === 'manual') &&
      (isAiSpeaking || isStreamingVoiceReply)
    ) {
      stopVoicePlayback()
      stopGeminiLivePlayback()
      isRespondingRef.current = false
      setIsStreamingVoiceReply(false)
      resumeDictationAfterAi()
      return
    }
    if (voiceModeActive) {
      if (geminiWsRef.current) {
        stopGeminiLiveSession()
      } else {
        stopInlineVoiceMode()
      }
    } else if (engineRef.current === 'gemini-live') {
      startGeminiLiveSession()
    } else {
      startInlineVoiceMode()
    }
  }

  // Count selected sources for the composer pill
  const selectedSourceCount = useMemo(() => {
    return sources.filter((s) => (contextSelections.sources[s.id] ?? 'off') !== 'off').length
  }, [sources, contextSelections.sources])

  // Ready sources signature to trigger auto-summary when sources are added/completed
  const readySourceIds = useMemo(() => {
    return sources
      .filter((s) => !s.status || s.status === 'completed')
      .map((s) => s.id)
      .sort()
  }, [sources])

  const readySourcesKey = useMemo(() => readySourceIds.join(','), [readySourceIds])

  const generateOverviewSummary = useCallback(
    async (forceRefresh = false) => {
      if (!readySourcesKey || readySourceIds.length === 0) {
        setAutoSummary('')
        return
      }
      const cacheKey = `notebook_auto_summary_v2:${notebookId}:${readySourcesKey}`
      if (!forceRefresh && typeof window !== 'undefined') {
        const cached = localStorage.getItem(cacheKey)
        if (cached && cached.trim()) {
          setAutoSummary(cached)
          return
        }
      }

      setIsGeneratingSummary(true)
      try {
        const res = await fetch('/api/transformations/studio-generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            notebook_id: notebookId,
            source_ids: readySourceIds,
            prompt:
              'Write a crisp, high-signal single-paragraph NotebookLM-style overview (4-6 sentences) summarizing the provided notebook source(s). Bold the most important concepts/terms using **bold**. Do not add a heading, bullet list, or preamble.',
            system_prompt:
              'You are a concise research assistant. Write a single clear 4-6 sentence overview paragraph grounded strictly in the provided sources. Bold key concepts with **bold**. Output ONLY the paragraph with no heading or preamble.',
            max_source_chars: 48000,
          }),
        })

        if (res.ok) {
          const data = await res.json()
          const summary = String(data?.output || '').trim()
          if (summary) {
            setAutoSummary(summary)
            if (typeof window !== 'undefined') {
              localStorage.setItem(cacheKey, summary)
            }
          }
        } else {
          // Allow retry if backend returned a transient error
          lastSummaryKeyRef.current = ''
        }
      } catch (err) {
        console.error('Auto-summary failed:', err)
        lastSummaryKeyRef.current = ''
      } finally {
        setIsGeneratingSummary(false)
      }
    },
    [notebookId, readySourcesKey, readySourceIds]
  )

  useEffect(() => {
    if (sourcesLoading || !readySourcesKey) return
    if (lastSummaryKeyRef.current === `${notebookId}:${readySourcesKey}`) return
    lastSummaryKeyRef.current = `${notebookId}:${readySourcesKey}`
    generateOverviewSummary(false)
  }, [notebookId, readySourcesKey, sourcesLoading, generateOverviewSummary])

  // Auto-scroll ONLY when new messages are added or streaming text updates (never on deletion!)
  const prevTotalMessagesRef = useRef(0)
  useEffect(() => {
    const totalCount = chat.messages.length + voiceTurns.length
    const prevCount = prevTotalMessagesRef.current
    prevTotalMessagesRef.current = totalCount
    if (
      totalCount > prevCount ||
      pendingUserMessage ||
      isGeminiThinking ||
      streamingReplyText ||
      geminiRevealedWords
    ) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
    }
  }, [
    chat.messages.length,
    voiceTurns.length,
    pendingUserMessage,
    isGeminiThinking,
    streamingReplyText,
    geminiRevealedWords,
  ])

  // Save any summary or chat reply (optionally paired with the user's question) as a 1-line card in Studio
  const handleSaveToNote = async (itemId: string, content: string, question?: string) => {
    if (!content.trim() || savingId) return
    setSavingId(itemId)
    try {
      const titleSource = question ? `${question}\n${content}` : content
      const shortTitle = await generateShortNoteTitle(titleSource, notebook?.name || 'Saved Note')
      const contentWithRefs = formatReferencesForSavedNote(
        content,
        sources.map((s) => ({
          id: s.id,
          title: s.title,
          url: s.asset?.url ?? null,
          filePath: s.asset?.file_path ?? null,
        })),
        notes.map((n) => ({
          id: n.id,
          title: n.title,
        })),
        'References'
      )
      const noteBody = question
        ? `**Question:** ${question}\n\n---\n\n${contentWithRefs}`
        : contentWithRefs
      const created = await createNote.mutateAsync({
        notebook_id: notebookId,
        title: shortTitle,
        content: noteBody,
        note_type: 'ai',
      })
      if (created?.id) {
        markNoteUnread(created.id)
      }
      toast.success('Saved to Studio notes!')
    } catch (err) {
      console.error('Save to note failed:', err)
      toast.error('Failed to save note')
    } finally {
      setSavingId(null)
    }
  }

  const handleCopy = async (itemId: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content)
      setCopiedId(itemId)
      setTimeout(() => setCopiedId(null), 1800)
    } catch {
      toast.error('Failed to copy')
    }
  }

  // Enter inline edit mode for an LLM response
  const handleStartEditMessage = (messageId: string, content: string) => {
    if (readingId === messageId) {
      stopVoicePlayback()
    }
    setEditingMessageId(messageId)
    setEditingContent(content)
  }

  const handleCancelEditMessage = () => {
    if (isSavingEdit) return
    setEditingMessageId(null)
    setEditingContent('')
  }

  const handleSaveEditMessage = async (messageId: string, originalContent: string) => {
    const trimmed = editingContent.trim()
    if (!trimmed) {
      toast.error('Response cannot be empty')
      return
    }
    if (trimmed === originalContent.trim()) {
      setEditingMessageId(null)
      setEditingContent('')
      return
    }
    if (isSavingEdit) return
    setIsSavingEdit(true)
    try {
      const ok = await chat.updateMessage(messageId, trimmed, originalContent)
      if (ok) {
        // Also update optimistic local voice turns if present
        setVoiceTurns((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, content: trimmed } : m))
        )
        setEditingMessageId(null)
        setEditingContent('')
        toast.success('Response saved to chat history')
      }
    } finally {
      setIsSavingEdit(false)
    }
  }

  // Delete an AI answer from both the chat canvas and Open Notebook's database
  const handleDeleteMessage = async (messageId: string, content: string) => {
    if (deletingId) return
    setDeletingId(messageId)
    try {
      // Remove immediately from local optimistic voice turns if present
      setVoiceTurns((prev) => {
        const idx = prev.findIndex((m) => m.id === messageId)
        if (idx === -1) return prev
        const removeIndices = new Set<number>([idx])
        if (idx > 0 && prev[idx - 1].type === 'human' && prev[idx - 1].content.trim() === '(Voice message)') {
          removeIndices.add(idx - 1)
        }
        return prev.filter((_, i) => !removeIndices.has(i))
      })

      const ok = await chat.deleteMessage(messageId, content)
      if (ok) {
        toast.success('Message deleted')
      }
    } finally {
      setDeletingId(null)
    }
  }

  // Read any overview summary or AI reply aloud sentence-by-sentence using Kokoro-82M / Edge Neural
  const handleReadAloud = async (itemId: string, content: string) => {
    if (readingId === itemId) {
      stopVoicePlayback()
      isRespondingRef.current = false
      if (voiceActiveRef.current) resumeDictationAfterAi()
      return
    }

    stopVoicePlayback()
    const clean = cleanForSpeech(content)
    if (!clean) return

    const wasVoiceOn = voiceActiveRef.current
    if (wasVoiceOn) {
      isRespondingRef.current = true
      pauseDictationForAi()
    }

    const abort = new AbortController()
    ttsAbortRef.current = abort
    setReadingId(itemId)
    setIsReadAloudLoading(true)
    setIsAiSpeaking(false)

    try {
      const selector = `[data-readaloud-id="${itemId.replace(/"/g, '\\"')}"]`
      let domHandle: ReadAloudDomHandle | null = null
      let domCursor = 0

      const ensureDomHandle = (): ReadAloudDomHandle | null => {
        if (domHandle && domHandle.isConnected()) {
          return domHandle
        }
        if (domHandle) {
          domHandle.cleanup()
          domHandle = null
        }
        const containerEl =
          typeof document !== 'undefined'
            ? (document.querySelector(selector) as HTMLElement | null)
            : null
        if (!containerEl) return null
        domHandle = prepareReadAloudDom(containerEl)
        readAloudDomRef.current = domHandle
        return domHandle
      }

      // Wait one animation frame after setReadingId/setIsAiSpeaking so React finishes committing
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      if (abort.signal.aborted) return

      const initialDom = ensureDomHandle()
      const domSentences = initialDom?.sentences || []
      const useDomSentences = domSentences.length > 0
      const rawChunks: Array<{ text: string; startIdx?: number; endIdx?: number }> = useDomSentences
        ? domSentences.map((s) => ({ text: s.text, startIdx: s.startIdx, endIdx: s.endIdx }))
        : splitIntoSpeechSentences(clean).map((text) => ({ text }))
      if (rawChunks.length === 0) return

      // Fast-path: when Read Aloud is set to Gemini 3.8 Live (default), stream PCM audio +
      // output_transcript live over WebSocket so the exact Live Chat voice starts in ~1s!
      const activeReadAloudProvider = readAloudTtsRef.current || 'gemini-3.8-live'
      if (activeReadAloudProvider === 'gemini-3.8-live') {
        const streamText = useDomSentences
          ? domSentences.map((s) => s.text).join(' ')
          : clean
        const streamedOk = await playGeminiLiveReadAloudStream(
          streamText,
          ensureDomHandle,
          abort.signal,
          () => {
            setIsReadAloudLoading(false)
            setIsAiSpeaking(true)
          }
        )
        if (streamedOk || abort.signal.aborted) {
          return
        }
      }

      // When using Gemini 3.8 TTS, batch consecutive DOM sentences (up to ~1,200 chars) into
      // 1 API call per answer so Free Tier quota lasts 10x longer and speech flows seamlessly
      // without inter-sentence pauses or voice drift. Local Kokoro stays sentence-by-sentence.
      const isGeminiReadAloud = activeReadAloudProvider.startsWith('gemini-')
      const chunks: Array<{ text: string; startIdx?: number; endIdx?: number }> = []
      if (isGeminiReadAloud) {
        const MAX_GEMINI_CHUNK_CHARS = 1200
        for (const item of rawChunks) {
          const prev = chunks[chunks.length - 1]
          if (
            prev &&
            prev.text.length + item.text.length + 1 <= MAX_GEMINI_CHUNK_CHARS &&
            typeof prev.endIdx === 'number' &&
            typeof item.startIdx === 'number' &&
            item.startIdx >= prev.endIdx
          ) {
            prev.text = `${prev.text} ${item.text}`
            prev.endIdx = item.endIdx
          } else {
            chunks.push({ ...item })
          }
        }
      } else {
        chunks.push(...rawChunks)
      }

      // Prepend 400ms warm-up silence to Chunk 0 so Windows/Bluetooth audio output wakes
      // cleanly BEFORE Word 1 is spoken (subsequent chunks reuse the warm AudioContext).
      let currentPromise: Promise<{ blob: Blob; duration: number; words: TimedWordEntry[] } | null> | null =
        fetchTtsTimed(chunks[0].text, abort.signal, 400).catch(() => null)

      for (let i = 0; i < chunks.length; i++) {
        if (abort.signal.aborted) break
        const timed = currentPromise ? await currentPromise : null
        if (abort.signal.aborted) break

        // Immediately prefetch the next chunk while this chunk plays
        currentPromise =
          i + 1 < chunks.length
            ? fetchTtsTimed(chunks[i + 1].text, abort.signal, 0).catch(() => null)
            : null

        if (!timed) continue

        // Verify DOM spans are still connected (re-wrap if a React re-render replaced nodes)
        const activeDom = ensureDomHandle()
        const chunk = chunks[i]

        let schedule: Array<{ domIdx: number; start: number; end: number }> = []
        if (activeDom && activeDom.words.length > 0) {
          if (
            typeof chunk.startIdx === 'number' &&
            typeof chunk.endIdx === 'number' &&
            chunk.endIdx <= activeDom.words.length
          ) {
            // Exact 1:1 DOM sentence range — zero cumulative drift across sentences!
            schedule = alignSentenceTimingsToDomRange(
              timed.words,
              activeDom.words,
              chunk.startIdx,
              chunk.endIdx,
              timed.duration
            )
            domCursor = chunk.endIdx
          } else {
            const aligned = alignSentenceTimingsToDom(
              chunk.text,
              timed.words,
              activeDom.words,
              domCursor,
              timed.duration
            )
            schedule = aligned.schedule
            domCursor = aligned.nextCursor
          }
        }

        await playAudioBlobTimed(
          timed.blob,
          abort.signal,
          schedule,
          activeDom ? activeDom.highlightIndex : undefined,
          () => {
            setIsReadAloudLoading(false)
            setIsAiSpeaking(true)
          }
        )
      }
    } catch (err: unknown) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        console.error('Read aloud error:', err)
        toast.error('Read aloud failed — check local voice bridge')
      }
    } finally {
      clearReadAloudHighlight()
      setReadingId((prev) => (prev === itemId ? null : prev))
      setIsReadAloudLoading(false)
      setIsAiSpeaking(false)
      if (wasVoiceOn) {
        isRespondingRef.current = false
        if (voiceActiveRef.current) resumeDictationAfterAi()
      }
    }
  }

  // Streaming answer + pipelined first-phrase neural TTS when Voice Mode (blue icon) is ON
  const handleSendStreamingVoice = async (question: string) => {
    isRespondingRef.current = true
    stopVoicePlayback()
    pauseDictationForAi()

    const userTurnId = `voice-user-${Date.now()}`
    appendVoiceTurn({ id: userTurnId, type: 'human', content: question })
    setInput('')
    committedDictationRef.current = ''
    setIsStreamingVoiceReply(true)
    setStreamingReplyText('')

    const turnAbort = new AbortController()
    ttsAbortRef.current = turnAbort

    try {
      // 1. Build Hybrid RAG notebook context (full text for short sources, TOC + live vector RAG chunks for large books)
      const [sourceEntries, ragBlock, ctx] = await Promise.all([
        loadCheckedSourceSummaries(),
        retrieveNotebookRagBlock(question, 60000, turnAbort.signal),
        chat.buildContext(),
      ])
      const sourcesText = sourceEntries
        .map((e) =>
          e.text.trim()
            ? e.isLarge
              ? `[Source (Table of Contents / Opening of ${e.fullLen.toLocaleString()}-char book): ${e.title}]\n${e.text}`
              : `[Source: ${e.title}]\n${e.text}`
            : `[Source: ${e.title}]\n(No extracted text available)`
        )
        .join('\n\n')
      const notesText = ((ctx?.notes as Array<Record<string, unknown>>) || [])
        .map(
          (n) =>
            `[Note: ${n.title || n.id || 'Untitled'}]\n${n.content || n.text || JSON.stringify(n)}`
        )
        .join('\n\n')
      const ragSection = ragBlock
        ? `\n\nTOP VECTOR-RETRIEVED PASSAGES FOR THIS QUESTION:\n---\n${ragBlock}\n---`
        : ''

      // 2. Optional Exa full-content web search if 🌐 Web is ON
      let webBlock = ''
      if (webSearchEnabled) {
        setIsSearchingWeb(true)
        try {
          const searchRes = await fetch(BRIDGE_SEARCH_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: question, num_results: 5, max_characters: 4500 }),
            signal: turnAbort.signal,
          })
          if (searchRes.ok) {
            const searchData = await searchRes.json()
            const items = Array.isArray(searchData?.results) ? searchData.results : []
            if (items.length > 0) {
              webBlock =
                '\n\nLIVE WEB SEARCH RESULTS (EXA FULL CONTENT):\n---\n' +
                items
                  .map(
                    (r: { title?: string; url?: string; text?: string }) =>
                      `[${r.title || r.url}](${r.url})\n${r.text || ''}`
                  )
                  .join('\n\n') +
                '\n---'
            }
          }
        } catch (err) {
          if ((err as { name?: string })?.name === 'AbortError') return
          console.error('Exa search error:', err)
        } finally {
          setIsSearchingWeb(false)
        }
      }

      const systemPrompt = `You are a helpful, clear research assistant for the notebook "${notebook?.name || 'Notebook'}".
Answer the user's question directly based on the notebook sources, notes, and any live web results below.
Keep your answer well-structured and natural to listen to (avoid markdown tables; use clear sentences).

NOTEBOOK SOURCES:
---
${sourcesText.trim() || 'No source documents selected.'}
---

NOTEBOOK NOTES:
---
${notesText.trim() || 'No notes available.'}
---${ragSection}${webBlock}`

      const combinedHistory = [
        ...chat.messages.slice(-8).map((m) => ({
          role: m.type === 'human' ? 'user' : 'assistant',
          content: m.content,
        })),
        ...voiceTurns.slice(-8).map((m) => ({
          role: m.type === 'human' ? 'user' : 'assistant',
          content: m.content,
        })),
      ]

      // 3. Stream answer live from warm codex app-server
      const chatRes = await fetch(BRIDGE_CHAT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: voiceModelRef.current || SUMMARY_MODEL,
          reasoning_effort: reasoningEffort || 'none',
          stream: true,
          messages: [
            { role: 'system', content: systemPrompt },
            ...combinedHistory,
            { role: 'user', content: question },
          ],
        }),
        signal: turnAbort.signal,
      })

      if (!chatRes.ok || !chatRes.body) {
        throw new Error(`Streaming bridge returned HTTP ${chatRes.status}`)
      }

      // 4. Pipelined TTS queue: speaks right behind the streaming text!
      const audioQueue: Promise<Blob | null>[] = []
      let streamFinished = false
      let queueNotify: (() => void) | null = null
      let firstChunkQueued = false

      const wakeQueue = () => {
        const fn = queueNotify
        queueNotify = null
        if (fn) fn()
      }

      const enqueueSpeakable = (phrase: string) => {
        const clean = cleanForSpeech(phrase)
        if (!clean) return
        firstChunkQueued = true
        const blobPromise = fetchTtsBlob(clean, turnAbort.signal).catch(() => null)
        audioQueue.push(blobPromise)
        wakeQueue()
      }

      const playbackPromise = (async () => {
        while (!turnAbort.signal.aborted) {
          if (audioQueue.length === 0) {
            if (streamFinished) break
            await new Promise<void>((resolve) => {
              queueNotify = resolve
            })
            continue
          }
          const nextPromise = audioQueue.shift()!
          const blob = await nextPromise
          if (!blob || turnAbort.signal.aborted) continue
          setIsAiSpeaking(true)
          await playAudioBlob(blob, turnAbort.signal)
        }
      })()

      // 5. Read SSE tokens live into center canvas + feed TTS queue
      const reader = chatRes.body.getReader()
      const decoder = new TextDecoder()
      let sseBuffer = ''
      let fullReply = ''
      let pendingSpeech = ''
      let replyCommitted = false

      const commitReply = () => {
        if (replyCommitted) return
        const finalText = fullReply.trim()
        if (finalText) {
          replyCommitted = true
          appendVoiceTurn({ id: `voice-ai-${Date.now()}`, type: 'ai', content: finalText })
          // Persist asynchronously to Open Notebook's database without interfering with voice playback
          void persistVoiceTurnToDb(question, finalText)
        }
        setStreamingReplyText('')
        setIsStreamingVoiceReply(false)
      }

      try {
        while (!turnAbort.signal.aborted) {
          const { value, done } = await reader.read()
          if (done) break
          sseBuffer += decoder.decode(value, { stream: true })
          const lines = sseBuffer.split('\n')
          sseBuffer = lines.pop() || ''

          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (payload === '[DONE]') continue
            try {
              const ev = JSON.parse(payload)
              const delta: string = ev?.choices?.[0]?.delta?.content || ''
              if (!delta) continue
              fullReply += delta
              pendingSpeech += delta
              setStreamingReplyText(fullReply)

              let popped = popSpeakableChunk(pendingSpeech, !firstChunkQueued)
              while (popped) {
                const [phrase, rest] = popped
                enqueueSpeakable(phrase)
                pendingSpeech = rest
                popped = popSpeakableChunk(pendingSpeech, !firstChunkQueued)
              }
            } catch {
              // ignore malformed chunk
            }
          }
        }
      } finally {
        // ALWAYS preserve whatever text was generated, even if Stop was clicked mid-stream or mid-speech!
        commitReply()
      }

      if (pendingSpeech.trim() && !turnAbort.signal.aborted) {
        enqueueSpeakable(pendingSpeech.trim())
      }
      streamFinished = true
      wakeQueue()

      await playbackPromise
    } catch (err: unknown) {
      if ((err as { name?: string })?.name !== 'AbortError') {
        console.error('Streaming voice error:', err)
        toast.error(`Voice stream error: ${(err as Error)?.message || 'Check local bridge'}`)
      }
      setStreamingReplyText('')
      setIsStreamingVoiceReply(false)
    } finally {
      setIsAiSpeaking(false)
      setIsSearchingWeb(false)
      isRespondingRef.current = false
      // Automatically resume live dictation after acoustic echo tail fades
      if (voiceActiveRef.current) {
        resumeDictationAfterAi()
      }
    }
  }

  const handleSend = async () => {
    const trimmed = input.trim()
    if (
      !trimmed ||
      sendInFlightRef.current ||
      chat.isSending ||
      isPreparingSend ||
      isSearchingWeb ||
      isStreamingVoiceReply
    ) {
      return
    }

    sendInFlightRef.current = true
    try {
      // If Voice Mode (blue wavy icon) is ON:
      if (voiceModeActive) {
        if (
          engineRef.current === 'gemini-live' &&
          geminiWsRef.current &&
          geminiWsRef.current.readyState === WebSocket.OPEN
        ) {
          isRespondingRef.current = true
          setIsStreamingVoiceReply(true)
          setIsGeminiThinking(true)
          pauseDictationForAi()
          geminiUserBufRef.current = trimmed
          geminiUserCommittedRef.current = true
          geminiAiBufRef.current = ''
          appendVoiceTurn({ id: `voice-user-${Date.now()}`, type: 'human', content: trimmed })
          setInput('')
          committedDictationRef.current = ''

          // Adaptive RAG: in large notebooks (>40k chars), retrieve only the top meaningful chunks
          // for this question; in small notebooks, full text is already in system_instruction!
          const ragBlock = geminiRagModeRef.current
            ? await retrieveNotebookRagBlock(trimmed, 22000)
            : ''

          let webPrefix = ''
          if (webSearchEnabled) {
            setIsSearchingWeb(true)
            try {
              const searchRes = await fetch(BRIDGE_SEARCH_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ query: trimmed, num_results: 5, max_characters: 4500 }),
              })
              if (searchRes.ok) {
                const searchData = await searchRes.json()
                const items = Array.isArray(searchData?.results) ? searchData.results : []
                if (items.length > 0) {
                  const webBlock = items
                    .map(
                      (r: { title?: string; url?: string; text?: string }) =>
                        `[${r.title || r.url}](${r.url})\n${r.text || ''}`
                    )
                    .join('\n\n')
                  webPrefix = `LIVE WEB SEARCH RESULTS (EXA):\n${webBlock}\n\n`
                }
              }
            } catch (err) {
              console.error('Exa search error in Gemini Live:', err)
            } finally {
              setIsSearchingWeb(false)
            }
          }

          const ragPrefix = ragBlock
            ? `TOP VECTOR-RETRIEVED PASSAGES FROM THIS NOTEBOOK:\n${ragBlock}\n\n`
            : ''
          const payloadText =
            ragPrefix || webPrefix
              ? `${ragPrefix}${webPrefix}USER QUESTION: ${trimmed}`
              : trimmed

          if (geminiWsRef.current && geminiWsRef.current.readyState === WebSocket.OPEN) {
            geminiWsRef.current.send(JSON.stringify({ type: 'text', text: payloadText }))
          }
          return
        }
        await handleSendStreamingVoice(trimmed)
        return
      }

      // Immediately lock composer, clear input, and show the user's message while RAG/search runs
      setIsPreparingSend(true)
      setPendingUserMessage(trimmed)
      setInput('')
      committedDictationRef.current = ''
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto'
      }

      const extraContext: Record<string, unknown> = {}
      // Hybrid Vector RAG for Typed Chat (critical for large textbooks that exceed raw prompt limits)
      const [ragBlock, sourceEntries] = await Promise.all([
        retrieveNotebookRagBlock(trimmed, 80000),
        loadCheckedSourceSummaries(),
      ])
      if (ragBlock) {
        extraContext.hybrid_vector_rag_note =
          'Top vector-matched passages retrieved via bge-base-en-v1.5 from the active notebook sources for this question. Prioritize these exact passages and cite chapters/sources accurately.'
        extraContext.vector_rag_passages = ragBlock
      }
      const largeBookTocs = sourceEntries
        .filter((e) => e.isLarge && e.text.trim())
        .map((e) => `[Table of Contents / Opening of ${e.title}]\n${e.text}`)
        .join('\n\n')
      if (largeBookTocs) {
        extraContext.textbook_table_of_contents = largeBookTocs
      }

      if (webSearchEnabled) {
        setIsSearchingWeb(true)
        try {
          const res = await fetch(BRIDGE_SEARCH_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              query: trimmed,
              num_results: 5,
              max_characters: 4500,
            }),
          })
          if (res.ok) {
            const data = await res.json()
            const results = Array.isArray(data?.results) ? data.results : []
            if (results.length > 0) {
              extraContext.web_search_note =
                'Live web search (Exa) is enabled for this turn. You have full page contents below in web_search_results. Synthesize them alongside the notebook sources and include clickable markdown links [Title](url) when citing web pages.'
              extraContext.web_search_results = results
            }
          } else {
            toast.error('Exa web search failed; answering from notebook sources only.')
          }
        } catch (err) {
          console.error('Exa search error:', err)
          toast.error('Web search unreachable; answering from notebook sources only.')
        } finally {
          setIsSearchingWeb(false)
        }
      }

      // Hand off optimistic user bubble cleanly to chat.sendMessage
      setPendingUserMessage(null)
      const ok = await chat.sendMessage(
        trimmed,
        undefined,
        Object.keys(extraContext).length > 0 ? extraContext : undefined
      )
      if (!ok) {
        setInput((prev) => (prev ? prev : trimmed))
      }
    } catch (err) {
      console.error('Error preparing chat send:', err)
      setInput((prev) => (prev ? prev : trimmed))
    } finally {
      setPendingUserMessage(null)
      setIsPreparingSend(false)
      sendInFlightRef.current = false
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  const handleReferenceClick = useCallback(
    (type: string, id: string) => {
      const modalType =
        type === 'source_insight' ? 'insight' : (type as 'source' | 'note' | 'insight')
      try {
        openModal(modalType, id)
      } catch {
        toast.error('Reference not found')
      }
    },
    [openModal]
  )

  const LinkComponent = useMemo(
    () => createCompactReferenceLinkComponent(handleReferenceClick),
    [handleReferenceClick]
  )

  const markdownComponents = useMemo(() => ({ a: LinkComponent }), [LinkComponent])

  if (sourcesLoading || notesLoading) {
    return (
      <div className="h-full flex items-center justify-center bg-[#0e0f12]">
        <LoadingSpinner size="lg" />
      </div>
    )
  }

  const formattedDate = notebook?.updated
    ? format(new Date(notebook.updated), 'MMM d, yyyy')
    : format(new Date(), 'MMM d, yyyy')

  const allDisplayMessages = [
    ...chat.messages.map((m) => ({ id: m.id, type: m.type, content: m.content })),
    ...voiceTurns,
  ]

  const isBusy = chat.isSending || isPreparingSend || isSearchingWeb || isStreamingVoiceReply

  return (
    <>
      <div className="h-full flex flex-col bg-[#0e0f12] overflow-hidden relative">
        {/* Scrollable Reading & Conversation Canvas */}
        <div className="flex-1 overflow-y-auto min-h-0 px-6 pt-5 pb-6">
          <div className="max-w-[740px] mx-auto space-y-6">
            {/* NotebookLM Overview Header + Auto-Summary */}
            <div className="space-y-4">
              <div className="h-10 w-10 rounded-xl bg-[#1c1d20] border border-[#2a2c31] flex items-center justify-center text-[#8ab4f8]">
                <Laptop className="h-5 w-5" />
              </div>

              <div>
                <h1 className="text-[28px] font-normal text-[#e8eaed] tracking-tight leading-snug">
                  {notebook?.name || 'Untitled Notebook'}
                </h1>
                <p className="text-[12.5px] text-[#9aa0a6] mt-1">
                  {sources.length} {sources.length === 1 ? 'source' : 'sources'} · {formattedDate}
                </p>
              </div>

              {/* Auto-generated Summary */}
              {sources.length === 0 ? (
                <div className="p-5 rounded-2xl bg-[#16171b] border border-[#26282e] text-sm text-[#9aa0a6] flex items-center gap-3">
                  <Sparkles className="h-5 w-5 text-[#8ab4f8] shrink-0" />
                  <span>
                    Add a source on the left to generate an automatic notebook overview and start
                    chatting or talking with your documents.
                  </span>
                </div>
              ) : isGeneratingSummary ? (
                <div className="py-4 flex items-center gap-2.5 text-sm text-[#9aa0a6]">
                  <Loader2 className="h-4 w-4 animate-spin text-[#8ab4f8]" />
                  <span>Summarizing your notebook sources...</span>
                </div>
              ) : autoSummary ? (
                <div className="space-y-3">
                  <div
                    data-readaloud-id="overview-summary"
                    className="text-[14.5px] leading-[1.7] text-[#dcdfe4] prose prose-invert prose-p:my-0 prose-strong:text-[#ffffff] max-w-none"
                  >
                    <MarkdownRenderer>{autoSummary}</MarkdownRenderer>
                  </div>

                  {/* NotebookLM-style Save to Note Action Row */}
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => handleSaveToNote('overview-summary', autoSummary)}
                      disabled={savingId === 'overview-summary'}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-[#c4c7c5] hover:text-[#ffffff] hover:bg-[#1e1f24] border border-transparent hover:border-[#2f3136] transition-colors"
                    >
                      {savingId === 'overview-summary' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Pin className="h-3.5 w-3.5" />
                      )}
                      Save to note
                    </button>

                    <button
                      type="button"
                      onClick={() => handleCopy('overview-summary', autoSummary)}
                      className="h-7 w-7 rounded-full flex items-center justify-center text-[#9aa0a6] hover:text-[#e8eaed] hover:bg-[#1e1f24] transition-colors"
                      title="Copy summary"
                    >
                      {copiedId === 'overview-summary' ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => handleReadAloud('overview-summary', autoSummary)}
                      className={`h-7 w-7 rounded-full flex items-center justify-center transition-colors ${
                        readingId === 'overview-summary'
                          ? 'bg-[#213352] text-[#8ab4f8]'
                          : 'text-[#9aa0a6] hover:text-[#e8eaed] hover:bg-[#1e1f24]'
                      }`}
                      title={readingId === 'overview-summary' ? 'Stop reading' : 'Read aloud'}
                      aria-label={readingId === 'overview-summary' ? 'Stop reading' : 'Read aloud'}
                    >
                      {readingId === 'overview-summary' ? (
                        <VolumeX className="h-3.5 w-3.5" />
                      ) : (
                        <Volume2 className="h-3.5 w-3.5" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => generateOverviewSummary(true)}
                      className="h-7 w-7 rounded-full flex items-center justify-center text-[#9aa0a6] hover:text-[#e8eaed] hover:bg-[#1e1f24] transition-colors"
                      title="Regenerate overview"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ) : readySourcesKey ? (
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => generateOverviewSummary(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-[#9aa0a6] hover:text-[#e8eaed] hover:bg-[#1e1f24] border border-[#2b2d32] transition-colors"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Generate notebook overview
                  </button>
                </div>
              ) : null}
            </div>

            {/* Divider if conversation started */}
            {(allDisplayMessages.length > 0 || pendingUserMessage || streamingReplyText || geminiRevealedWords) && (
              <div className="border-t border-[#23252b]" />
            )}

            {/* Chat Conversation Messages */}
            <div className="space-y-6">
              {allDisplayMessages.map((message, idx) => {
                if (message.type === 'human') {
                  return (
                    <div key={message.id} className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleDeleteMessage(message.id, message.content)}
                        disabled={deletingId === message.id}
                        className="h-7 w-7 rounded-full flex items-center justify-center shrink-0 text-[#9aa0a6] hover:text-red-400 hover:bg-[#1e1f24] transition-colors disabled:opacity-50"
                        title="Delete question from chat & database"
                        aria-label="Delete question"
                      >
                        {deletingId === message.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <div className="max-w-[82%] rounded-2xl bg-[#25262b] border border-[#32343a] px-4 py-2.5 text-[14px] text-[#e8eaed] leading-relaxed">
                        {message.content}
                      </div>
                    </div>
                  )
                }

                // Pair this AI answer with the immediately preceding user question (if present)
                const precedingQuestion =
                  idx > 0 && allDisplayMessages[idx - 1]?.type === 'human'
                    ? allDisplayMessages[idx - 1].content
                    : undefined

                const compactMd = convertReferencesToCompactMarkdown(
                  message.content,
                  'References'
                )
                const isEditingThis = editingMessageId === message.id
                const editRows = isEditingThis
                  ? Math.min(24, Math.max(5, editingContent.split('\n').length + Math.ceil(editingContent.length / 85)))
                  : 5

                return (
                  <div key={message.id} className="space-y-2.5">
                    {isEditingThis ? (
                      <div className="space-y-2.5">
                        <textarea
                          value={editingContent}
                          onChange={(e) => setEditingContent(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.preventDefault()
                              handleCancelEditMessage()
                            } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                              e.preventDefault()
                              handleSaveEditMessage(message.id, message.content)
                            }
                          }}
                          rows={editRows}
                          disabled={isSavingEdit}
                          autoFocus
                          aria-label="Edit response"
                          className="w-full rounded-xl bg-[#16171b] border border-[#3a3d45] focus:border-[#8ab4f8] focus:outline-none px-3.5 py-3 text-[14.5px] leading-[1.7] text-[#e8eaed] resize-y min-h-[120px] disabled:opacity-60"
                        />
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11.5px] text-[#7c828c]">
                            Markdown supported · Ctrl+Enter to save · Esc to cancel
                          </span>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={handleCancelEditMessage}
                              disabled={isSavingEdit}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-[#c4c7c5] hover:text-white hover:bg-[#1e1f24] border border-[#2f3136] transition-colors disabled:opacity-50"
                            >
                              <X className="h-3.5 w-3.5" />
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={() => handleSaveEditMessage(message.id, message.content)}
                              disabled={isSavingEdit || !editingContent.trim()}
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full text-xs font-medium bg-[#8ab4f8] text-[#0e0f12] hover:bg-[#aecbfa] transition-colors disabled:opacity-50"
                            >
                              {isSavingEdit ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Check className="h-3.5 w-3.5" />
                              )}
                              Save changes
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div
                        data-readaloud-id={message.id}
                        className="text-[14.5px] leading-[1.7] text-[#dcdfe4] prose prose-invert prose-strong:text-white prose-code:bg-[#1c1d20] prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded max-w-none"
                      >
                        <MarkdownRenderer components={markdownComponents}>
                          {compactMd}
                        </MarkdownRenderer>
                      </div>
                    )}

                    {/* Exact NotebookLM Action Bar underneath AI reply */}
                    {!isEditingThis && (
                    <div className="flex items-center gap-1.5 pt-0.5">
                      <button
                        type="button"
                        onClick={() => handleSaveToNote(message.id, message.content, precedingQuestion)}
                        disabled={savingId === message.id}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium text-[#c4c7c5] hover:text-white hover:bg-[#1e1f24] border border-transparent hover:border-[#2f3136] transition-colors"
                      >
                        {savingId === message.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Pin className="h-3.5 w-3.5" />
                        )}
                        Save to note
                      </button>

                      <button
                        type="button"
                        onClick={() => handleCopy(message.id, message.content)}
                        className="h-7 w-7 rounded-full flex items-center justify-center text-[#9aa0a6] hover:text-[#e8eaed] hover:bg-[#1e1f24] transition-colors"
                        title="Copy response"
                      >
                        {copiedId === message.id ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => handleStartEditMessage(message.id, message.content)}
                        className="h-7 w-7 rounded-full flex items-center justify-center text-[#9aa0a6] hover:text-[#e8eaed] hover:bg-[#1e1f24] transition-colors"
                        title="Edit response"
                        aria-label="Edit response"
                      >
                        <PencilDotsIcon className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        onClick={() => handleReadAloud(message.id, message.content)}
                        className={`h-7 w-7 rounded-full flex items-center justify-center transition-colors ${
                          readingId === message.id
                            ? 'bg-[#213352] text-[#8ab4f8]'
                            : 'text-[#9aa0a6] hover:text-[#e8eaed] hover:bg-[#1e1f24]'
                        }`}
                        title={readingId === message.id ? 'Stop reading' : 'Read aloud'}
                        aria-label={readingId === message.id ? 'Stop reading' : 'Read aloud'}
                      >
                        {readingId === message.id ? (
                          <VolumeX className="h-3.5 w-3.5" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => handleDeleteMessage(message.id, message.content)}
                        disabled={deletingId === message.id}
                        className="h-7 w-7 rounded-full flex items-center justify-center text-[#9aa0a6] hover:text-red-400 hover:bg-[#1e1f24] transition-colors disabled:opacity-50"
                        title="Delete answer from chat & database"
                        aria-label="Delete answer"
                      >
                        {deletingId === message.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                    )}
                  </div>
                )
              })}

              {/* Immediate optimistic user bubble while RAG/web search prepares the send */}
              {pendingUserMessage && (
                <div className="flex items-center justify-end gap-1.5">
                  <div className="max-w-[82%] rounded-2xl bg-[#25262b] border border-[#32343a] px-4 py-2.5 text-[14px] text-[#e8eaed] leading-relaxed">
                    {pendingUserMessage}
                  </div>
                </div>
              )}

              {/* Live Gemini Live Sequential Word-by-Word Reveal (active spoken word bolded!) */}
              {geminiRevealedWords ? (
                <div className="space-y-2">
                  <div className="text-[14.5px] leading-[1.7] text-[#dcdfe4] whitespace-pre-wrap max-w-none">
                    <span>{geminiRevealedWords.before}</span>
                    <strong className="font-bold text-white">{geminiRevealedWords.active}</strong>
                  </div>
                </div>
              ) : streamingReplyText ? (
                <div className="space-y-2">
                  <div className="text-[14.5px] leading-[1.7] text-[#dcdfe4] prose prose-invert prose-strong:text-white prose-code:bg-[#1c1d20] prose-code:px-1.5 prose-code:py-0.5 prose-code:rounded max-w-none">
                    <MarkdownRenderer>{streamingReplyText}</MarkdownRenderer>
                  </div>
                </div>
              ) : null}

              {/* Status indicator (Searching / Thinking / Connecting / Speaking) */}
              {(isSearchingWeb ||
                isReadAloudLoading ||
                (isGeminiThinking && !isAiSpeaking && !geminiRevealedWords) ||
                (isBusy && !streamingReplyText && !geminiRevealedWords) ||
                isAiSpeaking) && (
                <div className="flex items-center gap-2.5 text-xs text-[#9aa0a6] py-1">
                  {isAiSpeaking ? (
                    <>
                      <Volume2 className="h-3.5 w-3.5 text-[#60a5fa]" />
                      <span className="text-[#8ab4f8]">Speaking...</span>
                      <button
                        type="button"
                        onClick={() => {
                          stopVoicePlayback()
                          stopGeminiLivePlayback()
                          if (
                            engineRef.current === 'gemini-live' &&
                            geminiSendModeRef.current === 'manual'
                          ) {
                            isRespondingRef.current = false
                            setIsStreamingVoiceReply(false)
                            if (voiceActiveRef.current) {
                              resumeDictationAfterAi()
                            }
                          }
                        }}
                        className="ml-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#1e2026] hover:bg-[#2a2d36] text-[#c4c7c5] transition-colors"
                      >
                        <VolumeX className="h-3 w-3" /> Stop
                      </button>
                    </>
                  ) : isReadAloudLoading ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#8ab4f8]" />
                      <span className="text-[#8ab4f8]">Connecting...</span>
                      <button
                        type="button"
                        onClick={() => {
                          stopVoicePlayback()
                          isRespondingRef.current = false
                          if (voiceActiveRef.current) {
                            resumeDictationAfterAi()
                          }
                        }}
                        className="ml-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#1e2026] hover:bg-[#2a2d36] text-[#c4c7c5] transition-colors"
                      >
                        <VolumeX className="h-3 w-3" /> Stop
                      </button>
                    </>
                  ) : (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#8ab4f8]" />
                      <span>
                        {isSearchingWeb
                          ? 'Searching the web with Exa...'
                          : isGeminiThinking
                          ? geminiStatusText || 'Thinking...'
                          : isPreparingSend && !chat.isSending
                          ? 'Searching sources...'
                          : 'Thinking...'}
                      </span>
                    </>
                  )}
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          </div>
        </div>

        {/* Floating NotebookLM Pill Composer (Inline Dictation + Blue Voice Aura + ArrowUp Send) */}
        <div className="flex-shrink-0 px-6 pb-3 pt-2 bg-gradient-to-t from-[#0e0f12] via-[#0e0f12] to-transparent">
          <div className="max-w-[740px] mx-auto relative" ref={toolsMenuRef}>
            {/* NotebookLM-style Popover above the Sliders Icon */}
            {toolsMenuOpen && (
              <div className="absolute bottom-full left-0 mb-2.5 w-[275px] rounded-2xl bg-[#1c1d21] border border-[#2f3138] shadow-2xl p-3 space-y-2.5 z-50">
                {/* 2-Option Speech-to-Speech Switcher */}
                <div className="px-2 py-1 space-y-1.5">
                  <span className="text-[11px] font-medium text-[#9aa0a6] uppercase tracking-wider block">
                    Speech-to-Speech
                  </span>
                  <div
                    role="radiogroup"
                    aria-label="Speech-to-Speech Engine"
                    className="grid grid-cols-2 gap-1.5"
                  >
                    {VOICE_ENGINE_OPTIONS.map((opt) => {
                      const active = engine === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => {
                            if (voiceModeActive && engine !== opt.id) {
                              stopInlineVoiceMode()
                            }
                            setEngine(opt.id)
                          }}
                          className={`py-1.5 px-2 rounded-lg text-[11.5px] font-medium border transition-colors text-center ${
                            active
                              ? 'bg-[#8ab4f8] text-[#0e0f12] border-[#8ab4f8]'
                              : 'bg-[#141518] text-[#c4c7c5] border-[#2f3138] hover:bg-[#26282e]'
                          }`}
                        >
                          {opt.shortLabel}
                        </button>
                      )
                    })}
                  </div>

                  {engine === 'gemini-live' && (
                    <div className="pt-1.5 space-y-2">
                      <div className="space-y-1">
                        <span className="text-[10.5px] font-medium text-[#9aa0a6] block">
                          Gemini 3.8 Mode
                        </span>
                        <div
                          role="radiogroup"
                          aria-label="Gemini 3.8 Live Model"
                          className="grid grid-cols-2 gap-1.5"
                        >
                          {GEMINI_LIVE_MODEL_OPTIONS.map((modelOpt) => {
                            const active = geminiLiveModel === modelOpt.id
                            return (
                              <button
                                key={modelOpt.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onClick={() => {
                                  if (voiceModeActive && geminiLiveModel !== modelOpt.id) {
                                    stopInlineVoiceMode()
                                  }
                                  setGeminiLiveModel(modelOpt.id)
                                }}
                                className={`py-1 px-2 rounded-lg text-[11px] font-medium border transition-colors text-center ${
                                  active
                                    ? 'bg-[#253a5e] text-[#a8c7fa] border-[#8ab4f8]/60'
                                    : 'bg-[#141518] text-[#9aa0a6] border-[#2f3138] hover:bg-[#26282e] hover:text-[#e8eaed]'
                                }`}
                              >
                                {modelOpt.shortLabel}
                              </button>
                            )
                          })}
                        </div>
                        {geminiLiveModel === 'gemini-3.8-live-extended-thinking' && (
                          <div className="flex items-center justify-between gap-1.5 pt-0.5">
                            <span className="text-[10px] text-[#9aa0a6]">Depth</span>
                            <div className="flex items-center gap-1">
                              {GEMINI_LIVE_THINKING_OPTIONS.map((lvl) => {
                                const active = geminiLiveThinkingLevel === lvl.id
                                return (
                                  <button
                                    key={lvl.id}
                                    type="button"
                                    onClick={() => {
                                      if (voiceModeActive && geminiLiveThinkingLevel !== lvl.id) {
                                        stopInlineVoiceMode()
                                      }
                                      setGeminiLiveThinkingLevel(lvl.id)
                                    }}
                                    className={`px-2 py-0.5 rounded-md text-[10.5px] font-medium border transition-colors ${
                                      active
                                        ? 'bg-[#253a5e] text-[#a8c7fa] border-[#8ab4f8]/60'
                                        : 'bg-[#141518] text-[#9aa0a6] border-[#2f3138] hover:bg-[#26282e] hover:text-[#e8eaed]'
                                    }`}
                                  >
                                    {lvl.label}
                                  </button>
                                )
                              })}
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="space-y-1">
                        <span className="text-[10.5px] font-medium text-[#9aa0a6] block">
                          Gemini Live Input
                        </span>
                        <div
                          role="radiogroup"
                          aria-label="Gemini Live Input Mode"
                          className="grid grid-cols-2 gap-1.5"
                        >
                          {GEMINI_SEND_MODE_OPTIONS.map((modeOpt) => {
                            const active = geminiSendMode === modeOpt.id
                            return (
                              <button
                                key={modeOpt.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onClick={() => {
                                  if (voiceModeActive && geminiSendMode !== modeOpt.id) {
                                    stopInlineVoiceMode()
                                  }
                                  setGeminiSendMode(modeOpt.id)
                                }}
                                className={`py-1 px-2 rounded-lg text-[11px] font-medium border transition-colors text-center ${
                                  active
                                    ? 'bg-[#253a5e] text-[#a8c7fa] border-[#8ab4f8]/60'
                                    : 'bg-[#141518] text-[#9aa0a6] border-[#2f3138] hover:bg-[#26282e] hover:text-[#e8eaed]'
                                }`}
                              >
                                {modeOpt.label}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <div className="border-t border-[#2c2e35]" />

                <button
                  type="button"
                  role="switch"
                  aria-checked={webSearchEnabled}
                  onClick={() => setWebSearchEnabled(!webSearchEnabled)}
                  className="w-full flex items-center justify-between px-2 py-1.5 rounded-xl hover:bg-[#26282e] transition-colors"
                >
                  <div className="flex items-center gap-3">
                    <Globe className="h-4 w-4 text-[#4285f4]" />
                    <div className="text-left">
                      <span className="text-[13.5px] font-medium text-[#e8eaed] block leading-tight">
                        Web
                      </span>
                      <span className="text-[10.5px] text-[#9aa0a6]">Exa full page content</span>
                    </div>
                  </div>
                  <span
                    className={`w-10 h-6 rounded-full p-0.5 flex items-center transition-colors ${
                      webSearchEnabled ? 'bg-[#e8eaed] justify-end' : 'bg-[#35373e] justify-start'
                    }`}
                  >
                    <span
                      className={`h-5 w-5 rounded-full flex items-center justify-center transition-colors ${
                        webSearchEnabled ? 'bg-[#1a3c78] text-white' : 'bg-[#80868b] text-[#1c1d21]'
                      }`}
                    >
                      {webSearchEnabled && <Check className="h-3 w-3 stroke-[3]" />}
                    </span>
                  </span>
                </button>

                <div className="border-t border-[#2c2e35]" />

                {/* Thinking Effort Row (defaults to Off for snappy chat!) */}
                <div className="px-2 py-1 space-y-1.5">
                  <span className="text-[11px] font-medium text-[#9aa0a6] uppercase tracking-wider block">
                    Thinking Effort
                  </span>
                  <div className="grid grid-cols-4 gap-1">
                    {REASONING_EFFORT_OPTIONS.map((opt) => {
                      const active = reasoningEffort === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setReasoningEffort(opt.id)}
                          className={`py-1 rounded-lg text-[11.5px] font-medium border transition-colors ${
                            active
                              ? 'bg-[#8ab4f8] text-[#0e0f12] border-[#8ab4f8]'
                              : 'bg-[#141518] text-[#c4c7c5] border-[#2f3138] hover:bg-[#26282e]'
                          }`}
                        >
                          {opt.label}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className="border-t border-[#2c2e35]" />

                <button
                  type="button"
                  onClick={() => {
                    setToolsMenuOpen(false)
                    setSessionManagerOpen(true)
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 rounded-xl bg-[#141518] hover:bg-[#26282e] border border-[#2f3138] text-[13px] text-[#e8eaed] transition-colors"
                >
                  <MessageSquare className="h-4 w-4 text-[#9aa0a6]" />
                  <span>Chat sessions</span>
                </button>
              </div>
            )}

            <div
              className={`flex items-end gap-2 rounded-[28px] bg-[#1c1d20] border px-3 py-2 shadow-xl transition-colors ${
                voiceModeActive
                  ? 'border-[#3b82f6]/60 shadow-[0_0_24px_rgba(59,130,246,0.14)]'
                  : 'border-[#32343a] focus-within:border-[#4b4f58]'
              }`}
            >
              {/* Left: Sliders Button (opens Web toggle popover) */}
              <button
                type="button"
                onClick={() => setToolsMenuOpen((prev) => !prev)}
                className={`h-9 w-9 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                  webSearchEnabled || toolsMenuOpen
                    ? 'bg-[#213352] text-[#8ab4f8] border border-[#4285f4]/50'
                    : 'bg-[#26282e] hover:bg-[#32353d] text-[#c4c7c5]'
                }`}
                title="Search tools & sessions"
                aria-label="Search tools & sessions"
              >
                <SlidersHorizontal className="h-4 w-4" />
              </button>

              {/* Subtle active Web pill when Web Search is ON */}
              {webSearchEnabled && (
                <button
                  type="button"
                  onClick={() => setWebSearchEnabled(false)}
                  className="mb-1 px-2.5 py-1 rounded-full bg-[#1a2b49] border border-[#4285f4]/40 text-[#8ab4f8] text-[11px] font-medium flex items-center gap-1 shrink-0 hover:bg-[#22375c] transition-colors"
                  title="Exa Web Search is ON (click to turn off)"
                >
                  <Globe className="h-3 w-3" />
                  <span>Web</span>
                </button>
              )}

              {/* Center Input (receives live dictated words when Voice Mode is ON!) */}
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value)
                  committedDictationRef.current = e.target.value
                }}
                onKeyDown={handleKeyDown}
                placeholder={
                  geminiConnecting
                    ? 'Connecting to Gemini Live...'
                    : voiceModeActive
                    ? engine === 'gemini-live' && geminiSendMode === 'hands-free'
                      ? 'Gemini Live (Hands-free) — speak naturally, or type and press ↑'
                      : isTranscribingChunk
                      ? 'Transcribing...'
                      : 'Listening — speak now, then press ↑ to send...'
                    : 'Ask a question or create something'
                }
                disabled={isBusy}
                rows={1}
                className="flex-1 bg-transparent border-0 outline-none resize-none overflow-hidden text-[14px] text-[#e8eaed] placeholder:text-[#80868b] py-2 px-1.5 max-h-[120px] leading-snug"
              />

              {/* Source Count */}
              <span className="text-[11.5px] text-[#9aa0a6] px-1.5 pb-2.5 shrink-0 select-none">
                {selectedSourceCount} {selectedSourceCount === 1 ? 'source' : 'sources'}
              </span>

              {/* Icon 1: Arrow Pointing Up (Send typed or dictated text) */}
              <button
                type="button"
                onClick={handleSend}
                disabled={!input.trim() || isBusy}
                aria-label="Send message"
                title={voiceModeActive ? 'Send & speak streaming answer' : 'Send message'}
                className={`h-9 w-9 rounded-full flex items-center justify-center shrink-0 transition-colors ${
                  input.trim() && !isBusy
                    ? 'bg-[#e8eaed] text-[#0e0f12] hover:bg-white'
                    : 'bg-[#2a2c32] text-[#6d7178] cursor-not-allowed'
                }`}
              >
                {isBusy ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4 stroke-[2.25]" />
                )}
              </button>

              {/* Icon 2: Inline Voice Mode Toggle (Blue + live mic-reactive flickering aura!) */}
              <div className="relative flex items-center justify-center shrink-0">
                {voiceModeActive && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-0 rounded-full bg-[#3b82f6] blur-md transition-transform duration-75"
                    style={{
                      transform: `scale(${isAiSpeaking ? 1.35 : 1.05 + micLevel * 0.65})`,
                      opacity: isAiSpeaking ? 0.6 : 0.25 + micLevel * 0.7,
                    }}
                  />
                )}
                <button
                  type="button"
                  onClick={handleToggleVoiceButton}
                  aria-label={voiceModeActive ? 'Turn off voice mode' : 'Turn on inline voice mode'}
                  aria-pressed={voiceModeActive}
                  title={
                    isAiSpeaking
                      ? 'Click to stop speaking'
                      : voiceModeActive
                      ? 'Voice mode ON — click to turn off'
                      : 'Turn on inline voice mode (dictate into chat + spoken streaming replies)'
                  }
                  className={`relative z-10 h-9 w-9 rounded-full flex items-center justify-center border transition-all duration-150 ${
                    voiceModeActive
                      ? 'bg-[#2563eb] hover:bg-[#1d4ed8] border-[#60a5fa] text-white'
                      : 'bg-[#262932] hover:bg-[#323846] border-[#3d4456] text-[#a8c7fa] hover:text-white'
                  }`}
                  style={
                    voiceModeActive
                      ? {
                          boxShadow: `0 0 ${10 + Math.round(micLevel * 18)}px rgba(59, 130, 246, ${
                            0.55 + micLevel * 0.45
                          })`,
                        }
                      : undefined
                  }
                >
                  <GeminiLiveIcon className="h-5 w-5" />
                </button>
              </div>
            </div>

            <p className="text-center text-[11px] text-[#757a82] mt-2 select-none">
              {geminiConnecting
                ? `Connecting to ${
                    geminiLiveModel === 'gemini-3.8-live-extended-thinking'
                      ? 'Gemini 3.8 Deep Think'
                      : 'Gemini 3.8 Live'
                  }...`
                : voiceModeActive
                ? engine === 'gemini-live'
                  ? geminiSendMode === 'hands-free'
                    ? `${
                        geminiLiveModel === 'gemini-3.8-live-extended-thinking'
                          ? 'Gemini 3.8 Deep Think'
                          : 'Gemini 3.8 Live'
                      } ON (Hands-free · ${geminiVoice}) — speak naturally`
                    : `${
                        geminiLiveModel === 'gemini-3.8-live-extended-thinking'
                          ? 'Gemini 3.8 Deep Think'
                          : 'Gemini 3.8 Live'
                      } ON (${geminiVoice}) — speak into the box and press ↑ to send`
                  : `Local Voice ON (${resolvedVoiceModel} · Kokoro-82M) — speak into the box and press ↑`
                : `Voice ready: ${
                    engine === 'gemini-live'
                      ? `${
                          geminiLiveModel === 'gemini-3.8-live-extended-thinking'
                            ? 'Gemini 3.8 Deep Think'
                            : 'Gemini 3.8 Live'
                        } (${geminiSendMode === 'hands-free' ? 'Hands-free' : 'Press ↑ to send'})`
                      : 'Local Voice + Chat Model'
                  } · Click the voice icon to talk.`}
            </p>
          </div>
        </div>
      </div>

      {/* Session Manager Dialog */}
      <Dialog open={sessionManagerOpen} onOpenChange={setSessionManagerOpen}>
        <DialogContent className="sm:max-w-[420px] p-0 overflow-hidden bg-[#1c1d20] border-[#2f3136] text-[#e8eaed] rounded-2xl">
          <DialogTitle className="sr-only">Chat Sessions</DialogTitle>
          <SessionManager
            sessions={chat.sessions}
            currentSessionId={chat.currentSessionId ?? null}
            onCreateSession={(title) => chat.createSession(title)}
            onSelectSession={(id) => {
              chat.switchSession(id)
              setSessionManagerOpen(false)
            }}
            onUpdateSession={(sessionId, title) => chat.updateSession(sessionId, { title })}
            onDeleteSession={chat.deleteSession}
            loadingSessions={chat.loadingSessions}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
