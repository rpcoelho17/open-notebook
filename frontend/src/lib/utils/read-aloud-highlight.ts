/**
 * DOM-level word-by-word karaoke highlighter for existing rendered Markdown chat messages.
 *
 * Wraps visible text-node words inside a container in lightweight `<span data-ra-word>`
 * elements during active Read Aloud playback, builds exact DOM-indexed speech sentences so
 * TTS speaks the exact visible text (zero `[source:id]` or code-block drift), highlights
 * and bolds the active word synced to `audio.currentTime`, and unwraps all spans cleanly on
 * stop/completion so React's DOM stays clean.
 */

export interface TimedWordEntry {
  word: string
  start: number
  end: number
}

export interface DomWordNode {
  el: HTMLSpanElement
  norm: string
  raw: string
  blockEl: Element | null
}

export interface DomSpeechSentence {
  text: string
  startIdx: number
  endIdx: number // exclusive
}

export interface ReadAloudDomHandle {
  words: DomWordNode[]
  sentences: DomSpeechSentence[]
  isConnected: () => boolean
  highlightIndex: (idx: number | null) => void
  cleanup: () => void
}

export function normalizeWordToken(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function shouldSkipTextNode(node: Text): boolean {
  const parent = node.parentElement
  if (!parent) return true
  if (
    parent.closest(
      'pre, script, style, svg, button, [data-ra-word], [data-ra-skip], a[href^="#ref-"]'
    )
  ) {
    return true
  }
  return !node.nodeValue || !node.nodeValue.trim()
}

function findOwningBlock(el: Element | null): Element | null {
  if (!el) return null
  return el.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, dt, dd') || el
}

function applyActiveStyle(el: HTMLSpanElement) {
  el.setAttribute('data-ra-active', 'true')
  el.style.fontWeight = '700'
  el.style.color = '#ffffff'
  el.style.backgroundColor = 'rgba(138, 180, 248, 0.28)'
  el.style.borderRadius = '3px'
  el.style.padding = '0 2px'
  el.style.margin = '0 -2px'
  el.style.transition = 'background-color 60ms ease, color 60ms ease'
}

function clearActiveStyle(el: HTMLSpanElement) {
  el.removeAttribute('data-ra-active')
  el.style.fontWeight = ''
  el.style.color = ''
  el.style.backgroundColor = ''
  el.style.borderRadius = ''
  el.style.padding = ''
  el.style.margin = ''
  el.style.transition = ''
}

function isSentenceEndToken(raw: string, nextRaw?: string): boolean {
  if (!/[.!?]["')\]]*$/.test(raw)) return false
  // Avoid breaking on common abbreviations or decimals/filenames like e.g., i.e., v1.0, api.md
  if (/^(?:e\.g\.|i\.e\.|etc\.|vs\.|dr\.|mr\.|ms\.|mrs\.|sr\.|jr\.|no\.|\d+\.)$/i.test(raw)) {
    return false
  }
  if (nextRaw && /^[a-z]/.test(nextRaw)) {
    return false
  }
  return true
}

/**
 * Group wrapped DOM words into natural, bounded speech sentences carrying exact
 * `[startIdx, endIdx)` bounds into `words`. Because each sentence maps 1:1 onto its
 * rendered DOM words, word-sync can never drift across sentences.
 */
function buildDomSpeechSentences(words: DomWordNode[]): DomSpeechSentence[] {
  const sentences: DomSpeechSentence[] = []
  if (words.length === 0) return sentences

  let segStart = 0
  let segCharLen = 0

  const flush = (endExclusive: number) => {
    if (endExclusive <= segStart) return
    const tokens = words.slice(segStart, endExclusive).map((w) => w.raw)
    const text = tokens.join(' ').replace(/\s+/g, ' ').trim()
    // Skip punctuation-only spans (e.g. lone bullet separators or empty brackets)
    if (/[a-zA-Z0-9]/.test(text)) {
      sentences.push({ text, startIdx: segStart, endIdx: endExclusive })
    }
    segStart = endExclusive
    segCharLen = 0
  }

  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const next = words[i + 1]
    segCharLen += w.raw.length + 1

    const blockChanged = next && next.blockEl !== w.blockEl
    const sentenceEnded = isSentenceEndToken(w.raw, next?.raw)
    const longClauseBreak = segCharLen >= 220 && /[,;:—–]$/.test(w.raw)
    const hardCap = segCharLen >= 300

    if (blockChanged || sentenceEnded || longClauseBreak || hardCap || !next) {
      flush(i + 1)
    }
  }

  return sentences
}

/**
 * Wrap each visible word inside `containerEl` with `<span data-ra-word="i">` and return a
 * handle to bold/unbold words, iterate exact DOM speech sentences, and cleanly restore the DOM.
 */
export function prepareReadAloudDom(containerEl: HTMLElement): ReadAloudDomHandle {
  const textNodes: Text[] = []
  const walker = document.createTreeWalker(containerEl, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    if (current.nodeType === Node.TEXT_NODE && !shouldSkipTextNode(current as Text)) {
      textNodes.push(current as Text)
    }
    current = walker.nextNode()
  }

  const words: DomWordNode[] = []
  const createdSpans: HTMLSpanElement[] = []

  for (const textNode of textNodes) {
    const value = textNode.nodeValue || ''
    const parts = value.match(/(\s+|\S+)/g)
    if (!parts || parts.length === 0) continue

    const blockEl = findOwningBlock(textNode.parentElement)
    const frag = document.createDocumentFragment()
    for (const part of parts) {
      if (/^\s+$/.test(part)) {
        frag.appendChild(document.createTextNode(part))
      } else {
        const span = document.createElement('span')
        span.setAttribute('data-ra-word', String(words.length))
        span.textContent = part
        const norm = normalizeWordToken(part)
        words.push({ el: span, norm, raw: part, blockEl })
        createdSpans.push(span)
        frag.appendChild(span)
      }
    }
    textNode.parentNode?.replaceChild(frag, textNode)
  }

  const sentences = buildDomSpeechSentences(words)
  let activeIdx: number | null = null

  const isConnected = () => createdSpans.length > 0 && createdSpans[0].isConnected

  const highlightIndex = (nextIdx: number | null) => {
    if (nextIdx === activeIdx) return
    if (activeIdx !== null && words[activeIdx]) {
      clearActiveStyle(words[activeIdx].el)
    }
    activeIdx = nextIdx
    if (nextIdx !== null && words[nextIdx]) {
      const el = words[nextIdx].el
      applyActiveStyle(el)
      const rect = el.getBoundingClientRect()
      if (rect.top < 72 || rect.bottom > window.innerHeight - 130) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    }
  }

  const cleanup = () => {
    highlightIndex(null)
    const touchedParents = new Set<Node>()
    for (const span of createdSpans) {
      const parent = span.parentNode
      if (!parent) continue
      touchedParents.add(parent)
      parent.replaceChild(document.createTextNode(span.textContent || ''), span)
    }
    touchedParents.forEach((parent) => {
      if ('normalize' in parent && typeof parent.normalize === 'function') {
        parent.normalize()
      }
    })
  }

  return { words, sentences, isConnected, highlightIndex, cleanup }
}

/**
 * Split cleaned speech text into natural sentences without breaking inside filenames
 * (e.g. `GLOSSARY.md`), version numbers (`v1.0`), or decimals (`3.14`).
 */
export function splitIntoSpeechSentences(cleanText: string): string[] {
  const raw = cleanText
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'\[\(\/`])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
  return raw.length > 0 ? raw : cleanText.trim() ? [cleanText.trim()] : []
}

function buildWeightedFallbackSchedule(
  domIndices: number[],
  domWords: DomWordNode[],
  startTime: number,
  endTime: number
): Array<{ domIdx: number; start: number; end: number }> {
  const dur = endTime - startTime
  if (domIndices.length === 0 || dur <= 0) return []
  const weights = domIndices.map((idx) => {
    const raw = domWords[idx]?.raw || ''
    const syllables = (raw.toLowerCase().match(/[aeiouy]+/g) || []).length
    const pause = /[,;:—–]$/.test(raw) ? 1.4 : 0
    return Math.max(1, syllables * 1.1 + raw.length * 0.1 + pause)
  })
  const totalW = weights.reduce((a, b) => a + b, 0)
  const out: Array<{ domIdx: number; start: number; end: number }> = []
  let acc = 0
  for (let i = 0; i < domIndices.length; i++) {
    const s = startTime + (acc / totalW) * dur
    acc += weights[i]
    const e = startTime + (acc / totalW) * dur
    out.push({ domIdx: domIndices[i], start: s, end: e })
  }
  return out
}

/**
 * Align Whisper word timestamps for one spoken sentence strictly onto DOM indices
 * `[rangeStart, rangeEnd)`, interpolating any unmatched gap words smoothly between
 * matched anchors so every word bolds in tight sync with the audio.
 */
export function alignSentenceTimingsToDomRange(
  whisperWords: TimedWordEntry[],
  domWords: DomWordNode[],
  rangeStart: number,
  rangeEnd: number,
  fallbackDurationSec: number
): Array<{ domIdx: number; start: number; end: number }> {
  const safeStart = Math.max(0, rangeStart)
  const safeEnd = Math.min(domWords.length, rangeEnd)
  if (safeEnd <= safeStart) return []

  const speakableIndices: number[] = []
  for (let i = safeStart; i < safeEnd; i++) {
    if (domWords[i].norm || /[a-zA-Z0-9&%]/.test(domWords[i].raw)) {
      speakableIndices.push(i)
    }
  }
  if (speakableIndices.length === 0) return []

  const anchors: Array<{ domIdx: number; start: number; end: number }> = []
  let cursor = safeStart

  const findNextDomIdx = (normTarget: string, maxLookahead = 10): number => {
    if (!normTarget) return -1
    const limit = Math.min(safeEnd, cursor + maxLookahead)
    for (let i = cursor; i < limit; i++) {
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

  if (whisperWords.length > 0) {
    for (const w of whisperWords) {
      const norm = normalizeWordToken(w.word)
      if (!norm) continue
      const matchIdx = findNextDomIdx(norm, 10)
      if (matchIdx !== -1) {
        anchors.push({ domIdx: matchIdx, start: w.start, end: w.end })
        const matchedFull = domWords[matchIdx].norm
        const isPartialCompound =
          matchedFull.length > norm.length + 2 &&
          (matchedFull.startsWith(norm) ||
            (norm.length >= 4 && matchedFull.includes(norm) && !matchedFull.endsWith(norm)))
        cursor = isPartialCompound ? matchIdx : matchIdx + 1
      }
    }
  }

  const totalDur =
    fallbackDurationSec > 0
      ? fallbackDurationSec
      : anchors.length > 0
      ? anchors[anchors.length - 1].end
      : 0

  // If fewer than 25% of DOM words matched Whisper anchors, use syllable-weighted pacing
  if (anchors.length === 0 || (speakableIndices.length >= 4 && anchors.length < speakableIndices.length * 0.25)) {
    return buildWeightedFallbackSchedule(
      speakableIndices,
      domWords,
      0,
      Math.max(0.2, totalDur * 0.94)
    )
  }

  // Fill any gaps between matched Whisper anchors so every visible word highlights smoothly
  const schedule: Array<{ domIdx: number; start: number; end: number }> = []
  let prevDomIdx = safeStart - 1
  let prevTime = 0

  for (const anchor of anchors) {
    const gapIndices: number[] = []
    for (let idx = prevDomIdx + 1; idx < anchor.domIdx; idx++) {
      if (domWords[idx].norm) gapIndices.push(idx)
    }
    if (gapIndices.length > 0 && anchor.start > prevTime) {
      schedule.push(
        ...buildWeightedFallbackSchedule(gapIndices, domWords, prevTime, anchor.start)
      )
    }
    // Avoid duplicate entry for partial compound tokens
    if (schedule.length === 0 || schedule[schedule.length - 1].domIdx !== anchor.domIdx) {
      schedule.push(anchor)
    } else {
      schedule[schedule.length - 1].end = Math.max(schedule[schedule.length - 1].end, anchor.end)
    }
    prevDomIdx = anchor.domIdx
    prevTime = Math.max(prevTime, anchor.end)
  }

  const tailIndices: number[] = []
  for (let idx = prevDomIdx + 1; idx < safeEnd; idx++) {
    if (domWords[idx].norm) tailIndices.push(idx)
  }
  const tailEnd = Math.max(prevTime + 0.05, totalDur * 0.96)
  if (tailIndices.length > 0 && tailEnd > prevTime) {
    schedule.push(...buildWeightedFallbackSchedule(tailIndices, domWords, prevTime, tailEnd))
  }

  return schedule
}

/**
 * Legacy helper retained for fallback alignment when a DOM sentence range isn't available.
 */
export function alignSentenceTimingsToDom(
  sentenceText: string,
  whisperWords: TimedWordEntry[],
  domWords: DomWordNode[],
  cursorStart: number,
  fallbackDurationSec: number
): {
  schedule: Array<{ domIdx: number; start: number; end: number }>
  nextCursor: number
} {
  const tokenCount = Math.max(1, sentenceText.trim().split(/\s+/).filter(Boolean).length)
  const approxEnd = Math.min(domWords.length, cursorStart + tokenCount + 12)
  const schedule = alignSentenceTimingsToDomRange(
    whisperWords,
    domWords,
    cursorStart,
    approxEnd,
    fallbackDurationSec
  )
  const lastDom = schedule.length > 0 ? schedule[schedule.length - 1].domIdx : cursorStart - 1
  return { schedule, nextCursor: Math.max(cursorStart, lastDom + 1) }
}
