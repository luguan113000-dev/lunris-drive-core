import { performance } from 'node:perf_hooks'

// Model-family BPE calibration profiles (subword density per pre-token unit).
// Used ONLY for incremental client-side tokenization when the upstream API
// streams text without mid-stream server token counts.
const MODEL_PROFILES = [
  { match: /deepseek/i, name: 'deepseek', cjkTokPerChar: 0.72, latinCharsPerTok: 4.35 },
  { match: /claude|anthropic/i, name: 'claude', cjkTokPerChar: 1.22, latinCharsPerTok: 4.15 },
  { match: /gpt-4o|gpt-5|gpt-6|o1|o3|o4|codex/i, name: 'o200k', cjkTokPerChar: 0.85, latinCharsPerTok: 4.45 },
  { match: /glm|zhipu/i, name: 'glm', cjkTokPerChar: 0.68, latinCharsPerTok: 4.25 },
]

const DEFAULT_PROFILE = { name: 'cl100k', cjkTokPerChar: 0.92, latinCharsPerTok: 4.25 }

// Pre-tokenization regex modeled after cl100k_base / o200k_base / DeepSeek BPE splitters:
// splits contractions, alphabetic runs, 1-3 digit numbers, CJK ideographs, punctuation, and whitespace.
const PRETOKEN_RE = /'(?:s|t|re|ve|m|ll|d)|[A-Za-zÀ-ÖØ-öø-ÿ]+|\d{1,3}|[\u3400-\u9fff\uf900-\ufaff]+|[\u3040-\u30ff\uac00-\ud7af]+|\r?\n|\s+|[^\sA-Za-zÀ-ÖØ-öø-ÿ\d\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/giu

const COMMON_SINGLE_TOKENS = new Set([
  'the', 'be', 'to', 'of', 'and', 'a', 'in', 'that', 'have', 'i', 'it', 'for', 'not', 'on', 'with',
  'as', 'you', 'do', 'at', 'this', 'but', 'his', 'by', 'from', 'they', 'we', 'say', 'her', 'she',
  'or', 'an', 'will', 'my', 'one', 'all', 'would', 'there', 'their', 'what', 'so', 'up', 'out',
  'if', 'about', 'who', 'get', 'which', 'go', 'me', 'when', 'make', 'can', 'like', 'time', 'no',
  'just', 'him', 'know', 'take', 'people', 'into', 'year', 'your', 'good', 'some', 'could', 'them',
  'see', 'other', 'than', 'then', 'now', 'look', 'only', 'come', 'its', 'over', 'think', 'also',
  'back', 'after', 'use', 'two', 'how', 'our', 'work', 'first', 'well', 'way', 'even', 'new', 'want',
  'function', 'const', 'let', 'var', 'return', 'import', 'export', 'default', 'async', 'await',
  'class', 'interface', 'type', 'string', 'number', 'boolean', 'null', 'undefined', 'true', 'false',
  'public', 'private', 'static', 'void', 'final', 'if', 'else', 'for', 'while', 'switch', 'case',
  'try', 'catch', 'throw', 'new', 'this', 'super', 'extends', 'implements', 'package', 'from',
  'div', 'span', 'style', 'class', 'width', 'height', 'color', 'display', 'flex', 'position',
])

export function profileForModel(model = '') {
  const m = String(model || '')
  for (const p of MODEL_PROFILES) {
    if (p.match.test(m)) return p
  }
  return DEFAULT_PROFILE
}

/**
 * Incremental, heuristic token estimator.
 * Maintains a boundary carry-over buffer so splitting a word across multiple
 * SSE chunks is less sensitive to short word splits. Chunking can affect estimates.
 * Never counts raw characters, packets, or SSE events as tokens.
 */
export class IncrementalTokenizer {
  constructor(model = '') {
    this.profile = profileForModel(model)
    this.carry = ''
    this.cjkResidual = 0
    this.totalTokens = 0
  }

  _countPiece(piece) {
    if (!piece) return 0
    // Whitespace / newline run
    if (/^\s+$/.test(piece)) {
      const newlines = (piece.match(/\n/g) || []).length
      if (newlines > 0) return newlines + (piece.length - newlines > 4 ? 1 : 0)
      return piece.length <= 4 ? 1 : Math.ceil(piece.length / 4)
    }
    // 1-3 digit numeric run (cl100k/o200k merges up to 3 digits into 1 token)
    if (/^\d{1,3}$/.test(piece)) return 1
    // CJK Han ideographs (accumulated with fractional carry so multi-char words map accurately)
    if (/^[\u3400-\u9fff\uf900-\ufaff]+$/u.test(piece)) {
      const exact = piece.length * this.profile.cjkTokPerChar + this.cjkResidual
      const whole = Math.floor(exact)
      this.cjkResidual = exact - whole
      return Math.max(whole, piece.length >= 2 ? 1 : whole)
    }
    // Kana / Hangul
    if (/^[\u3040-\u30ff\uac00-\ud7af]+$/u.test(piece)) {
      return Math.max(1, Math.round(piece.length * 0.85))
    }
    // Latin words / identifiers
    if (/^'?[A-Za-zÀ-ÖØ-öø-ÿ]+$/u.test(piece)) {
      const low = piece.toLowerCase()
      if (piece.length <= 4 || COMMON_SINGLE_TOKENS.has(low)) return 1
      // camelCase / PascalCase sub-boundaries
      const camelParts = piece.split(/(?=[A-Z][a-z])/).filter(Boolean)
      if (camelParts.length > 1) {
        let sum = 0
        for (const sub of camelParts) {
          sum += sub.length <= 5 || COMMON_SINGLE_TOKENS.has(sub.toLowerCase())
            ? 1
            : Math.ceil(sub.length / this.profile.latinCharsPerTok)
        }
        return sum
      }
      return Math.max(1, Math.ceil(piece.length / this.profile.latinCharsPerTok))
    }
    // Punctuation / symbols / emoji (byte-level BPE fallback)
    const bytes = Buffer.byteLength(piece, 'utf8')
    if (bytes <= 2) return 1
    if (/^[.,;:!?()[\]{}<>=+\-*/&|^~%$#@"'`\\/_]+$/.test(piece)) {
      return Math.ceil(piece.length / 2.2)
    }
    return Math.max(1, Math.ceil(bytes / 2.5))
  }

  /**
   * Feed a new text delta and return the incremental token count produced.
   * Holds back a trailing incomplete alphabetic/numeric/CJK token until the
   * next boundary or flush() so cross-chunk splits are counted accurately.
   */
  feed(chunk) {
    if (typeof chunk !== 'string' || !chunk.length) return 0
    const combined = this.carry + chunk
    const matches = combined.match(PRETOKEN_RE)
    if (!matches || !matches.length) {
      this.carry = combined
      return 0
    }
    // Hold back the final piece if it could still be extended by the next chunk
    // (word, digits, or CJK cluster without a trailing delimiter) and isn't huge.
    const last = matches[matches.length - 1]
    let commitCount = matches.length
    if (last.length < 24 && /^[A-Za-zÀ-ÖØ-öø-ÿ\d\u3400-\u9fff\uf900-\ufaff]+$/u.test(last)) {
      this.carry = last
      commitCount = matches.length - 1
    } else {
      this.carry = ''
    }
    let delta = 0
    for (let i = 0; i < commitCount; i++) {
      delta += this._countPiece(matches[i])
    }
    this.totalTokens += delta
    return delta
  }

  flush() {
    let delta = 0
    if (this.carry) {
      const matches = this.carry.match(PRETOKEN_RE) || [this.carry]
      this.carry = ''
      for (const m of matches) delta += this._countPiece(m)
    }
    if (this.cjkResidual >= 0.5) {
      delta += 1
      this.cjkResidual = 0
    }
    this.totalTokens += delta
    return delta
  }
}

/**
 * Monotonic sliding-window real-time Token throughput monitor.
 * Strictly driven by real provider usage increments (when available mid-stream)
 * or real IncrementalTokenizer counts on observed streaming deltas.
 * Never fabricates TPS when reasoning is opaque / unobservable.
 */
export class TokenStreamTracker {
  constructor(model = '', onEmit = null) {
    this.model = model
    this.onEmit = onEmit
    this.reasoningTok = new IncrementalTokenizer(model)
    this.contentTok = new IncrementalTokenizer(model)

    this.windowMs = 750
    this.emitIntervalMs = 65

    this.requestStartTs = 0
    this.firstTokenTs = 0
    this.lastTokenTs = 0
    this.lastEmitTs = 0

    this.phase = 'idle' // idle | waiting | reasoning | generating | tool | stalled | error | completed
    this.source = 'unknown' // provider_usage | client_tokenizer | unknown
    this.confidence = 'unknown' // high | observed | unknown

    // Observed token totals
    this.reasoningTokens = 0
    this.contentTokens = 0
    this.providerReasoningTotal = 0
    this.providerOutputTotal = 0
    this.hasMidStreamProviderUsage = false

    // Monotonic ring buffer of { ts, count, kind }
    this.samples = []
    this.timer = null
    this.active = false
  }

  startTurn() {
    const now = performance.now()
    this.requestStartTs = now
    this.firstTokenTs = 0
    this.lastTokenTs = 0
    this.lastEmitTs = 0
    this.phase = 'waiting'
    this.source = 'unknown'
    this.confidence = 'unknown'
    this.reasoningTokens = 0
    this.contentTokens = 0
    this.providerReasoningTotal = 0
    this.providerOutputTotal = 0
    this.hasMidStreamProviderUsage = false
    this.reasoningTok = new IncrementalTokenizer(this.model)
    this.contentTok = new IncrementalTokenizer(this.model)
    this.samples = []
    this.active = true
    this._startTicker()
    this.emit(true)
  }

  onRequestSent() {
    const now = performance.now()
    if (!this.requestStartTs) this.requestStartTs = now
    if (this.phase === 'tool' || this.phase === 'idle') {
      this.phase = 'waiting'
      this.samples = []
      this.lastTokenTs = 0
      this.emit(true)
    }
  }

  onToolStart() {
    const reasoning = this.reasoningTok.flush()
    const content = this.contentTok.flush()
    if (!this.hasMidStreamProviderUsage) {
      this.reasoningTokens += reasoning
      this.contentTokens += content
    }
    this.phase = 'tool'
    this.samples = []
    this.emit(true)
  }

  onToolEnd() {
    if (this.phase === 'tool') {
      this.phase = 'waiting'
      this.emit(true)
    }
  }

  /**
   * Consume mid-stream provider token usage if the upstream API streams
   * cumulative output_tokens / completion_tokens / reasoning_tokens live.
   * Only called while streaming is active (never backfilled after end).
   */
  onProviderStreamUsage(rawUsage, isFinal = false) {
    if (!this.active || isFinal || !rawUsage || typeof rawUsage !== 'object') return
    const now = performance.now()
    const outTotal =
      typeof rawUsage.output_tokens === 'number' ? rawUsage.output_tokens
        : typeof rawUsage.completion_tokens === 'number' ? rawUsage.completion_tokens
          : null
    const reasonTotal =
      typeof rawUsage.reasoning_tokens === 'number' ? rawUsage.reasoning_tokens
        : typeof rawUsage.completion_tokens_details?.reasoning_tokens === 'number'
          ? rawUsage.completion_tokens_details.reasoning_tokens
          : null

    // A cumulative server sample replaces the estimates for the same interval.
    if (!this.hasMidStreamProviderUsage && [outTotal, reasonTotal].some(n => Number.isSafeInteger(n) && n > 0)) {
      this.samples.length = 0
      this.reasoningTokens = 0
      this.contentTokens = 0
    }
    const oldTotal = Math.max(this.providerOutputTotal, this.providerReasoningTotal)
    if (Number.isSafeInteger(reasonTotal) && reasonTotal > this.providerReasoningTotal) {
      this.providerReasoningTotal = reasonTotal
      this.reasoningTokens = reasonTotal
    }
    if (Number.isSafeInteger(outTotal) && outTotal > this.providerOutputTotal) {
      this.providerOutputTotal = outTotal
    }
    const delta = Math.max(this.providerOutputTotal, this.providerReasoningTotal) - oldTotal
    if (this.hasMidStreamProviderUsage || delta > 0) {
      this.contentTokens = Math.max(0, this.providerOutputTotal - this.providerReasoningTotal)
    }
    if (delta > 0) {
      this.hasMidStreamProviderUsage = true
      this.source = 'provider_usage'
      this.confidence = 'high'
      if (!this.firstTokenTs) this.firstTokenTs = now
      this.lastTokenTs = now
      if (this.phase === 'waiting' || this.phase === 'stalled') {
        this.phase = reasonTotal !== null && reasonTotal >= (outTotal || 0) ? 'reasoning' : 'generating'
      }
      this.samples.push({ ts: now, count: delta, kind: this.phase })
      this._prune(now)
      this.emit(false)
    }
  }

  onReasoningDelta(text) {
    if (!this.active || typeof text !== 'string' || !text.length) return
    const now = performance.now()
    const prevPhase = this.phase
    this.phase = 'reasoning'
    if (!this.firstTokenTs) this.firstTokenTs = now
    const delta = this.reasoningTok.feed(text)
    if (!this.hasMidStreamProviderUsage) {
      this.source = 'client_tokenizer'
      this.confidence = 'observed'
      if (delta > 0) {
        this.reasoningTokens += delta
        this.lastTokenTs = now
        this.samples.push({ ts: now, count: delta, kind: 'reasoning' })
      } else if (!this.lastTokenTs) {
        // Carry buffer received partial first token; mark reception alive without fabricating token count
        this.lastTokenTs = now
      }
    }
    this._prune(now)
    this.emit(prevPhase !== this.phase)
  }

  onTextDelta(text) {
    if (!this.active || typeof text !== 'string' || !text.length) return
    const now = performance.now()
    const prevPhase = this.phase
    if (prevPhase === 'reasoning') {
      const rem = this.reasoningTok.flush()
      if (!this.hasMidStreamProviderUsage && rem > 0) {
        this.reasoningTokens += rem
        this.samples.push({ ts: now, count: rem, kind: 'reasoning' })
      }
    }
    this.phase = 'generating'
    if (!this.firstTokenTs) this.firstTokenTs = now
    const delta = this.contentTok.feed(text)
    if (!this.hasMidStreamProviderUsage) {
      this.source = 'client_tokenizer'
      this.confidence = 'observed'
      if (delta > 0) {
        this.contentTokens += delta
        this.lastTokenTs = now
        this.samples.push({ ts: now, count: delta, kind: 'generating' })
      } else if (!this.lastTokenTs) {
        this.lastTokenTs = now
      }
    }
    this._prune(now)
    this.emit(prevPhase !== this.phase)
  }

  finish(status = 'completed') {
    const now = performance.now()
    if (!this.hasMidStreamProviderUsage) {
      const rRem = this.reasoningTok.flush()
      const cRem = this.contentTok.flush()
      if (rRem > 0) this.reasoningTokens += rRem
      if (cRem > 0) this.contentTokens += cRem
    }
    this.active = false
    this._stopTicker()
    this.phase = status === 'failed' ? 'error' : 'completed'
    this._prune(now)
    this.emit(true)
  }

  dispose() {
    this.active = false
    this._stopTicker()
  }

  _startTicker() {
    this._stopTicker()
    this.timer = setInterval(() => {
      if (!this.active) { this._stopTicker(); return }
      const now = performance.now()
      this._prune(now)
      if ((this.phase === 'reasoning' || this.phase === 'generating') && this.lastTokenTs > 0 && now - this.lastTokenTs > 1800) {
        this.phase = 'stalled'
      }
      this.emit(true)
    }, 80)
    this.timer.unref?.()
  }

  _stopTicker() {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  _prune(now) {
    const cutoff = now - this.windowMs
    while (this.samples.length > 0 && this.samples[0].ts < cutoff) {
      this.samples.shift()
    }
  }

  snapshot() {
    const now = performance.now()
    this._prune(now)
    let windowTokens = 0
    for (let i = 0; i < this.samples.length; i++) windowTokens += this.samples[i].count
    const lastGapMs = this.lastTokenTs > 0 ? Math.max(0, Math.round(now - this.lastTokenTs)) : null
    const ttftMs = this.firstTokenTs > 0 && this.requestStartTs > 0 ? Math.max(0, Math.round(this.firstTokenTs - this.requestStartTs)) : null

    // Effective elapsed window: ramp smoothly over first 750ms after first token so early TPS doesn't spike artificially
    let rawTps = null
    if (this.source !== 'unknown' && this.firstTokenTs > 0) {
      const elapsedSinceFirst = Math.max(120, now - this.firstTokenTs)
      const effectiveWindowSec = Math.min(this.windowMs, elapsedSinceFirst) / 1000
      rawTps = Number((windowTokens / effectiveWindowSec).toFixed(2))
    }

    return {
      ts: Math.round(now),
      phase: this.phase,
      source: this.source,
      confidence: this.confidence,
      tokenizer: this.profileName(),
      ttftMs,
      lastChunkGapMs: lastGapMs,
      reasoningTokens: this.reasoningTokens,
      contentTokens: this.contentTokens,
      totalTokens: this.reasoningTokens + this.contentTokens,
      windowTokens,
      rawTps,
      stalled: this.phase === 'stalled',
    }
  }

  profileName() {
    return this.reasoningTok?.profile?.name || 'cl100k'
  }

  emit(force = false) {
    if (!this.onEmit) return
    const now = performance.now()
    if (!force && now - this.lastEmitTs < this.emitIntervalMs) return
    this.lastEmitTs = now
    try { this.onEmit(this.snapshot()) } catch {}
  }
}
