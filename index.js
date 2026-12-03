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

import { appendFileSync } from 'node:fs'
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
  /** Test-only: pretend the first N attempts were empty even when they were not. */
  testForceEmptyAttempts: 0,
})

/** Remaining retry budget for one in-flight request object. */
const retryBudget = new WeakMap()
/** Attempts already seen for one in-flight request object. */
const attemptCount = new WeakMap()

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
  }
}

function track(stats, chunk) {
  switch (chunk.type) {
    case 'text-delta':
      if (isNonWhitespace(chunk.text)) stats.visibleText = true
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
      if (block?.type === 'text' && isNonWhitespace(block.text)) stats.visibleText = true
      else if (block?.type === 'reasoning' && typeof block.text === 'string') {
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
export async function* guardStream(options, next, cfg, llm) {
  const outermost = !retryBudget.has(options)
  if (outermost) retryBudget.set(options, cfg.maxRetries)
  const attempt = attemptCount.get(options) ?? 0
  attemptCount.set(options, attempt + 1)

  try {
    const stats = newStats()
    /** @type {any} */
    let finish

    for await (const chunk of next()) {
      if (chunk.type === 'finish') {
        finish = chunk
        continue
      }
      track(stats, chunk)
      yield chunk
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
          attempt,
          reasoningChars: stats.reasoningChars,
          finish: kind,
          ...describeRequest(options),
        })
      }
      if (finish) yield finish
      return
    }

    retryBudget.set(options, remaining - 1)
    record(cfg, {
      event: 'retry',
      attempt,
      remaining,
      reasoningChars: stats.reasoningChars,
      visibleText: stats.visibleText,
      toolCall: stats.toolCall,
      forced,
      ...describeRequest(options),
    })
    const offset = stats.maxIndex + 1
    yield* shiftedStream(llm.stream(options), offset)
  } finally {
    if (outermost) {
      retryBudget.delete(options)
      attemptCount.delete(options)
    }
  }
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
  }
  if (!cfg.enabled) return

  record(cfg, {
    event: 'armed',
    maxRetries: cfg.maxRetries,
    minReasoningChars: cfg.minReasoningChars,
    logFile: cfg.logFile || null,
  })

  ctx.inject(['llm'], (scope) => {
    scope.on('llm/stream', (options, next) => guardStream(options, next, cfg, scope.llm))
  })
}

export default { name, apply }
