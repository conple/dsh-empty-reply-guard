/**
 * dsh-empty-reply-guard
 *
 * Detect one model call that finished with reasoning but produced no visible
 * reply (no non-whitespace text and no tool call), then re-issue the same
 * request. The retry stays inside the same assistant attempt, so no extra turn
 * is created and the user keeps a single assistant message.
 *
 * Why this exists: DSH already classifies a completion with ZERO content blocks
 * as `EMPTY_RESPONSE` and its retry policy repeats it. A completion that carries
 * a reasoning block but no text is not classified — the stream ends normally and
 * the user sees an empty message. The adapter's own `blocks.size === 0` check
 * cannot see that case, so it is handled here, above the adapter.
 *
 * Re-dispatch detail: cordis's waterfall `next` is single-use per dispatch
 * ("next() called multiple times"), so a retry cannot call it twice. Instead the
 * plugin calls `llm.stream(options)` again, which starts a NEW waterfall dispatch
 * (fresh `next`, fresh adapter request) with the same options. A WeakMap keyed by
 * the request object carries the remaining retry budget and the attempt counter
 * across those nested dispatches, which also prevents unbounded recursion.
 * Retry chunks are index-shifted past every index already emitted, so the loop's
 * BlockAssembler — which keys blocks by index — appends them instead of merging
 * them into the failed attempt's reasoning block.
 */

import { appendFileSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-empty-reply-guard'

/** Configuration defaults; the profile patch may override any of them. */
export const DEFAULTS = Object.freeze({
  /** Master switch. */
  enabled: true,
  /** Extra attempts after the first, per model call. Clamped to 0..5. */
  maxRetries: 2,
  /** Reasoning shorter than this is treated as an ordinary empty turn. */
  minReasoningChars: 32,
  /** Append one JSON line per decision to this file when non-empty; `auto` = $DSH_HOME/empty-reply-guard.jsonl. */
  logFile: 'auto',
  /** Rotate the log to `<file>.1` once it grows past this many bytes; 0 disables rotation. */
  maxLogBytes: 2 * 1024 * 1024,
  /** Visible text injected when every retry still came back empty; empty string disables. */
  fallbackText: '',
  /** Re-issue a cut stream with one extra reminder message so the model knows it was looping. */
  loopSteer: true,
  /** Record (never modify) a reply whose visible text carries leftover thinking markers. */
  dirtyTextDetect: true,
  /** Marker suffixes stripped from the END of visible text before it reaches the UI; empty list disables. */
  stripTailMarkers: ['end.'],
  /** Characters held back while streaming so a trailing marker can still be removed. */
  stripHoldbackChars: 16,
  /** Cut a thinking stream that keeps repeating itself and re-issue the request. */
  loopGuard: true,
  /** How many trailing reasoning characters the repeat detector looks at. */
  loopWindowChars: 1200,
  /** Fewer non-empty lines than this inside the window can never count as a loop. */
  loopMinLines: 8,
  /** A single line must appear at least this many times inside the window. */
  loopMinRepeat: 5,
  /** Duplicate lines must make up at least this share of the window's lines (0.1 = 10%). */
  loopRepeatRatio: 0.1,
  /** Mid-stream cuts allowed per model call. Clamped to 0..3. */
  maxLoopCuts: 1,
  /** Test-only: pretend the first N attempts were empty even when they were not. */
  testForceEmptyAttempts: 0,
})

/** Remaining retry budget for one in-flight request object. */
const retryBudget = new WeakMap()
/** Remaining mid-stream loop cuts for one in-flight request object. */
const loopBudget = new WeakMap()
/** Attempts already seen for one in-flight request object. */
const attemptCount = new WeakMap()
/** Episode number shared by every attempt of one outermost model call. */
const episodeId = new WeakMap()
/** Why the next attempt of this request object was started. */
const pendingVia = new WeakMap()
/** Monotonic episode counter; only used to group log lines. */
let episodeSeq = 0

/**
 * Spot a thinking stream that has stopped making progress and is instead
 * repeating a handful of short lines ("write. ]" / "做。" / "好。" ...).
 *
 * A loop is reported when, inside the trailing window, (a) one line occurs at
 * least `loopMinRepeat` times AND (b) duplicate lines make up at least
 * `loopRepeatRatio` of all non-empty lines (default 10%). Real prose — even when
 * it repeats a word or two — rarely repeats a whole line five times in ~1200
 * characters, so it stays below that bar.
 *
 * @param {string} text accumulated reasoning text
 * @param {typeof DEFAULTS} cfg resolved configuration
 * @returns {{totalLines:number, distinctLines:number, repeatedLines:number, topLineCount:number} | null}
 */
export function detectRepeat(text, cfg) {
  const window = text.slice(-cfg.loopWindowChars)
  const lines = window.split('\n').map((line) => line.trim()).filter(Boolean)
    // A line made only of punctuation/braces (code, JSON, tables) is not a stuck thought.
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
  if (lines.length < cfg.loopMinLines) return null
  const counts = new Map()
  for (const line of lines) counts.set(line, (counts.get(line) || 0) + 1)
  let topLineCount = 0
  let topLine = ''
  for (const [line, count] of counts) {
    if (count > topLineCount) {
      topLineCount = count
      topLine = line
    }
  }
  const repeatedLines = lines.length - counts.size
  if (topLineCount < cfg.loopMinRepeat) return null
  if (repeatedLines / lines.length < cfg.loopRepeatRatio) return null
  return { totalLines: lines.length, distinctLines: counts.size, repeatedLines, topLineCount, topLine: topLine.slice(0, 60) }
}

const DIRTY_ASCII = /^(good|ok|okay|done|short|output)\.?$/i
const DIRTY_ZH = /^(输出|定稿|写完了|完成|开始输出|结束|正文)[。.!]?$/i

/**
 * Look for leftover thinking markers in visible text.
 *
 * Deliberately narrow: a line only counts when it IS a bare marker ("Good.",
 * "输出。") or ENDS with "end." — the model appends "end." at the tail of a
 * reply. Lines that merely mention the marker ("`end.` 不是循环残留") are
 * ignored, and so are ordinary "好。"/"嗯。" lines common in roleplay.
 * Returns up to three matched lines; observation only.
 */
export function detectDirtyText(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const hits = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line.length === 0 || line.length > 40) continue
    if (line.includes('`') || line.includes('|') || line.includes('**')) continue
    const endsWithMarker = /end\.$/i.test(line)
    if (endsWithMarker || DIRTY_ASCII.test(line) || DIRTY_ZH.test(line)) {
      hits.push(line.slice(0, 40))
      if (hits.length >= 3) break
    }
  }
  return hits
}

function isNonWhitespace(value) {
  return typeof value === 'string' && /\S/.test(value)
}

function describeRequest(options) {
  return {
    provider: options?.provider,
    model: options?.model,
    sessionId: options?.sessionId,
    purpose: options?.purpose,
  }
}

function record(cfg, event) {
  let line
  try {
    line = JSON.stringify({ time: new Date().toISOString(), ...event })
  } catch {
    return
  }
  try {
    console.log('[empty-reply-guard] ' + line)
  } catch {
    // A closed stdout must never break the model stream.
  }
  if (cfg.logFile) {
    try {
      if (cfg.maxLogBytes > 0) {
        try {
          if (statSync(cfg.logFile).size > cfg.maxLogBytes) renameSync(cfg.logFile, cfg.logFile + '.1')
        } catch {
          // Missing file or a rename race is fine: keep appending.
        }
      }
      appendFileSync(cfg.logFile, line + '\n')
    } catch {
      // Best-effort diagnostics only.
    }
  }
}

function newStats() {
  return {
    visibleText: false,
    toolCall: false,
    reasoningChars: 0,
    maxIndex: -1,
    text: '',
    textChars: 0,
  }
}

function track(stats, chunk) {
  switch (chunk.type) {
    case 'text-delta':
      if (isNonWhitespace(chunk.text)) stats.visibleText = true
      if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        stats.textChars += chunk.text.length
        stats.text = (stats.text + chunk.text).slice(-4000)
      }
      break
    case 'reasoning-delta':
      if (typeof chunk.text === 'string' && chunk.text.length > 0) {
        stats.reasoningChars += chunk.text.length
      }
      break
    case 'tool-call-delta':
      stats.toolCall = true
      break
    case 'block-start':
      if (chunk.blockType === 'tool-call') stats.toolCall = true
      break
    case 'block-end': {
      const block = chunk.block
      if (block?.type === 'text' && isNonWhitespace(block.text)) {
        stats.visibleText = true
        stats.text = block.text
        stats.textChars = block.text.length
      } else if (block?.type === 'reasoning' && typeof block.text === 'string') {
        stats.reasoningChars = Math.max(stats.reasoningChars, block.text.length)
      } else if (block?.type === 'tool-call') stats.toolCall = true
      break
    }
    default:
      break
  }
  if (typeof chunk.index === 'number' && Number.isFinite(chunk.index)) {
    stats.maxIndex = Math.max(stats.maxIndex, chunk.index)
  }
}

function shifted(chunk, delta) {
  if (typeof chunk.index !== 'number') return chunk
  return { ...chunk, index: chunk.index + delta }
}

async function* shiftedStream(stream, delta) {
  for await (const chunk of stream) {
    if (chunk.type === 'finish' || typeof chunk.index !== 'number') yield chunk
    else yield shifted(chunk, delta)
  }
}

/**
 * Wrap one model-call stream.
 *
 * Non-finish chunks are forwarded as they arrive, so normal streaming is
 * untouched. The terminal `finish` chunk is held back just long enough to
 * decide: a normal completion forwards it unchanged; a reasoning-only
 * completion drops it and starts a fresh `llm.stream` dispatch.
 *
 * @param {object} options request passed to the `llm/stream` waterfall.
 * @param {() => AsyncIterable<any>} next downstream stream factory (single use).
 * @param {typeof DEFAULTS} cfg resolved configuration.
 * @param {{ stream: (options: object) => AsyncIterable<any> }} llm the LLM service.
 */
/**
 * Hold back the last few visible characters so a trailing thinking marker
 * ("end." at the end of a reply) can be dropped before it reaches the UI.
 * One state per text block index; only text-delta / block-end(text) are touched.
 */
function createTailStripper(cfg) {
  const markers = cfg.stripTailMarkers
  if (!markers.length) return null
  const holdback = Math.max(cfg.stripHoldbackChars, ...markers.map((m) => m.length)) + 2
  const pending = new Map()
  const emitted = new Map()
  const strip = (text) => {
    const trimmed = text.replace(/\s+$/u, '')
    for (const marker of markers) {
      if (trimmed.endsWith(marker)) return trimmed.slice(0, -marker.length).replace(/\s+$/u, '')
    }
    return text
  }
  return {
    push(chunk) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        const index = chunk.index
        const all = (pending.get(index) ?? '') + chunk.text
        const keep = all.slice(-holdback)
        const send = all.slice(0, Math.max(0, all.length - holdback))
        pending.set(index, keep)
        if (send.length === 0) return []
        emitted.set(index, (emitted.get(index) ?? 0) + send.length)
        return [{ type: 'text-delta', index, text: send }]
      }
      if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        const index = chunk.index
        const final = strip(chunk.block.text)
        const already = emitted.get(index) ?? 0
        if (final.length < already) return [chunk]
        const outs = []
        const rest = final.slice(already)
        if (rest.length > 0) outs.push({ type: 'text-delta', index, text: rest })
        outs.push({ ...chunk, block: { ...chunk.block, text: final } })
        pending.delete(index)
        emitted.delete(index)
        return outs
      }
      return [chunk]
    },
    flush() {
      const outs = []
      for (const [index, text] of pending) {
        const rest = strip(text)
        if (rest.length > 0) outs.push({ type: 'text-delta', index, text: rest })
      }
      pending.clear()
      emitted.clear()
      return outs
    },
  }
}

export async function* guardStream(options, next, cfg, llm) {
  const outermost = !retryBudget.has(options)
  if (outermost) {
    retryBudget.set(options, cfg.maxRetries)
    loopBudget.set(options, cfg.maxLoopCuts)
    episodeSeq += 1
    episodeId.set(options, episodeSeq)
  }
  const episode = episodeId.get(options)
  const via = pendingVia.get(options)
  pendingVia.delete(options)
  const startedAt = Date.now()
  const attempt = attemptCount.get(options) ?? 0
  attemptCount.set(options, attempt + 1)

  try {
    const stats = newStats()
    /** @type {any} */
    let finish
    let reasoningText = ''
    /** @type {ReturnType<typeof detectRepeat>} */
    let cut = null
    const stripper = createTailStripper(cfg)

    for await (const chunk of next()) {
      if (chunk.type === 'finish') {
        finish = chunk
        continue
      }
      track(stats, chunk)
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        reasoningText = (reasoningText + chunk.text).slice(-cfg.loopWindowChars * 3)
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'reasoning'
        && typeof chunk.block.text === 'string') {
        reasoningText = chunk.block.text
      }
      cut = detectCut(cfg, stats, options, reasoningText)
      if (cut) break
      if (stripper) {
        for (const out of stripper.push(chunk)) yield out
      } else {
        yield chunk
      }
    }

    if (cut) {
      const left = loopBudget.get(options) ?? 0
      loopBudget.set(options, left - 1)
      const steered = cfg.loopSteer ? buildSteer(options, cut) : null
      const target = steered ? steered.options : options
      if (steered) {
        attemptCount.set(target, attempt + 1)
        retryBudget.set(target, retryBudget.get(options) ?? 0)
        loopBudget.set(target, loopBudget.get(options) ?? 0)
        episodeId.set(target, episode)
      }
      record(cfg, {
        event: 'loop-cut',
        episode,
        via,
        attempt,
        reasoningChars: stats.reasoningChars,
        ...cut,
        steer: Boolean(steered),
        ...describeRequest(options),
      })
      if (stripper) for (const out of stripper.flush()) yield out
      pendingVia.set(target, 'loop-cut')
      yield* shiftedStream(llm.stream(target), stats.maxIndex + 1)
      return
    }

    const kind = finish?.reason?.kind
    const reasoningOnly = !stats.visibleText && !stats.toolCall
      && stats.reasoningChars >= cfg.minReasoningChars
    const forced = attempt < cfg.testForceEmptyAttempts
    const remaining = retryBudget.get(options) ?? 0
    const canRetry = Boolean(finish)
      && kind === 'stop'
      && (reasoningOnly || forced)
      && !options?.signal?.aborted
      && remaining > 0

    if (!canRetry) {
      if (reasoningOnly) {
        record(cfg, {
          event: 'reasoning-only-accepted',
          episode,
          via,
          attempt,
          reasoningChars: stats.reasoningChars,
          finish: kind,
          ...describeRequest(options),
        })
        if (cfg.fallbackText && kind === 'stop'
          && !stats.toolCall && !options?.signal?.aborted) {
          const index = stats.maxIndex + 1
          record(cfg, {
            event: 'fallback-injected',
            episode,
            via,
            attempt,
            chars: cfg.fallbackText.length,
            ...describeRequest(options),
          })
          yield { type: 'block-start', index, blockType: 'text' }
          yield { type: 'text-delta', index, text: cfg.fallbackText }
          yield { type: 'block-end', index, block: { type: 'text', text: cfg.fallbackText } }
        }
      } else if (via && stats.visibleText && kind === 'stop') {
        record(cfg, {
          event: 'recovered',
          episode,
          via,
          attempt,
          reasoningChars: stats.reasoningChars,
          elapsedMs: Date.now() - startedAt,
          ...describeRequest(options),
        })
      }
      if (finish && stats.visibleText && cfg.dirtyTextDetect) {
        const markers = detectDirtyText(stats.text)
        if (markers.length > 0) {
          record(cfg, {
            event: 'dirty-text',
            episode,
            via,
            attempt,
            markers,
            textChars: stats.textChars,
            preview: stats.text.slice(0, 80),
            ...describeRequest(options),
          })
        }
      }
      if (stripper) for (const out of stripper.flush()) yield out
      if (finish) yield finish
      return
    }

    retryBudget.set(options, remaining - 1)
    record(cfg, {
      event: 'retry',
      episode,
      via,
      attempt,
      remaining,
      reasoningChars: stats.reasoningChars,
      visibleText: stats.visibleText,
      toolCall: stats.toolCall,
      forced,
      ...describeRequest(options),
    })
    if (stripper) for (const out of stripper.flush()) yield out
    pendingVia.set(options, 'retry')
    const offset = stats.maxIndex + 1
    yield* shiftedStream(llm.stream(options), offset)
  } finally {
    if (outermost) {
      retryBudget.delete(options)
      loopBudget.delete(options)
      attemptCount.delete(options)
      episodeId.delete(options)
      pendingVia.delete(options)
    }
  }
}

/**
 * Build a copy of the request with one extra user message telling the model what
 * it was repeating. Returns null when the request carries no message array (then
 * the caller re-issues the original request unchanged).
 */
function buildSteer(options, cut) {
  const messages = options?.messages
  if (!Array.isArray(messages)) return null
  const quoted = cut.topLine ? `「${cut.topLine}」` : '同几行内容'
  const text = `（系统提示）你刚才的思考在原地重复：${quoted} 反复出现。`
    + '不要重写这段，接着你没想完的地方往下继续；如果已经想清楚，就直接写正文。'
  return {
    options: { ...options, messages: [...messages, { role: 'user', content: [{ type: 'text', text }] }] },
    text,
  }
}

/**
 * Decide whether the reasoning stream currently running should be cut short.
 *
 * Only fires before any visible text or tool call exists (cutting later would
 * throw away work the user can already see), never when aborted, and only while
 * loop cuts remain for this request.
 */
function detectCut(cfg, stats, options, text) {
  if (!cfg.loopGuard) return null
  if (stats.visibleText || stats.toolCall) return null
  if (options?.signal?.aborted) return null
  if ((loopBudget.get(options) ?? 0) <= 0) return null
  if (text.length < cfg.loopMinLines * 2) return null
  return detectRepeat(text, cfg)
}

function clampRetries(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULTS.maxRetries
  return Math.min(5, Math.max(0, Math.floor(parsed)))
}

function clampMinChars(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return DEFAULTS.minReasoningChars
  return Math.max(0, Math.floor(parsed))
}

function clampInt(value, fallback, min, max) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

function clampRatio(value, fallback) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(1, Math.max(0.01, parsed))
}

function resolveLogFile(value) {
  if (typeof value !== 'string' || value === '') return ''
  if (value !== 'auto') return value
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'empty-reply-guard.jsonl')
}

/**
 * Mount the guard on the LLM service.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULTS>} [config] profile patch entry config.
 */
export function apply(ctx, config) {
  const merged = { ...DEFAULTS, ...(config ?? {}) }
  const cfg = {
    ...merged,
    maxRetries: clampRetries(merged.maxRetries),
    minReasoningChars: clampMinChars(merged.minReasoningChars),
    logFile: resolveLogFile(merged.logFile),
    testForceEmptyAttempts: Math.max(0, Math.floor(Number(merged.testForceEmptyAttempts) || 0)),
    loopGuard: merged.loopGuard !== false,
    loopWindowChars: clampInt(merged.loopWindowChars, DEFAULTS.loopWindowChars, 200, 20000),
    loopMinLines: clampInt(merged.loopMinLines, DEFAULTS.loopMinLines, 3, 200),
    loopMinRepeat: clampInt(merged.loopMinRepeat, DEFAULTS.loopMinRepeat, 2, 100),
    loopRepeatRatio: clampRatio(merged.loopRepeatRatio, DEFAULTS.loopRepeatRatio),
    maxLoopCuts: clampInt(merged.maxLoopCuts, DEFAULTS.maxLoopCuts, 0, 3),
    maxLogBytes: clampInt(merged.maxLogBytes, DEFAULTS.maxLogBytes, 0, 100 * 1024 * 1024),
    fallbackText: typeof merged.fallbackText === 'string' ? merged.fallbackText : DEFAULTS.fallbackText,
    loopSteer: merged.loopSteer === undefined ? DEFAULTS.loopSteer : merged.loopSteer !== false,
    dirtyTextDetect: merged.dirtyTextDetect === undefined ? DEFAULTS.dirtyTextDetect : merged.dirtyTextDetect !== false,
    stripTailMarkers: Array.isArray(merged.stripTailMarkers)
      ? merged.stripTailMarkers.filter((m) => typeof m === 'string' && m.length > 0).slice(0, 5)
      : DEFAULTS.stripTailMarkers,
    stripHoldbackChars: clampInt(merged.stripHoldbackChars, DEFAULTS.stripHoldbackChars, 0, 64),
  }
  if (!cfg.enabled) return

  record(cfg, {
    event: 'armed',
    maxRetries: cfg.maxRetries,
    minReasoningChars: cfg.minReasoningChars,
    loopGuard: cfg.loopGuard,
    loopRepeatRatio: cfg.loopRepeatRatio,
    maxLoopCuts: cfg.maxLoopCuts,
    loopSteer: cfg.loopSteer,
    dirtyTextDetect: cfg.dirtyTextDetect,
    stripTailMarkers: cfg.stripTailMarkers,
    fallback: cfg.fallbackText ? 'on' : 'off',
    logFile: cfg.logFile || null,
  })

  ctx.inject(['llm'], (scope) => {
    scope.on('llm/stream', (options, next) => guardStream(options, next, cfg, scope.llm))
  })
}

export default { name, apply }
