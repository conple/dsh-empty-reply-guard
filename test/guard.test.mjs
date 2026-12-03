import assert from 'node:assert/strict'
import { guardStream, DEFAULTS } from '../index.js'

const cfg = { ...DEFAULTS, maxRetries: 2, minReasoningChars: 32, logFile: '' }

const C = {
  text: (index, text) => ({ type: 'text-delta', index, text }),
  reasoning: (index, text) => ({ type: 'reasoning-delta', index, text }),
  finishStop: { type: 'finish', reason: { kind: 'stop' } },
  finishError: { type: 'finish', reason: { kind: 'error', failure: { message: 'x', code: 'X' } } },
  blockStartText: (index) => ({ type: 'block-start', index, blockType: 'text' }),
  blockEndText: (index, text) => ({ type: 'block-end', index, block: { type: 'text', text } }),
  tool: (index) => ({ type: 'tool-call-delta', index, id: 'call-1', name: 'x', argumentsDelta: '{}' }),
}

const streamOf = (chunks) => (async function* () { for (const c of chunks) yield c })()

/** A fake LLM service whose stream() starts a nested dispatch of the guard. */
function makeLlm(extraStreams) {
  let i = 0
  const llm = {
    stream(options) {
      const s = extraStreams[Math.min(i, extraStreams.length - 1)]
      i += 1
      return guardStream(options, () => s(), cfg, llm)
    },
  }
  return llm
}

async function collect(firstStream, extraStreams, optionsOverride = {}) {
  const llm = makeLlm(extraStreams)
  const options = { provider: 'test', model: 'fake', signal: new AbortController().signal, ...optionsOverride }
  const out = []
  for await (const c of guardStream(options, () => firstStream(), cfg, llm)) out.push(c)
  return out
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('normal response passes through untouched', async () => {
  const normal = [C.reasoning(0, 'thinking about it'), C.text(1, 'hello world'), C.finishStop]
  const out = await collect(() => streamOf(normal), [])
  assert.deepEqual(out, normal)
})

test('reasoning-only reply is retried and the answer arrives', async () => {
  const empty = () => streamOf([C.reasoning(0, 'x'.repeat(80)), C.finishStop])
  const good = () => streamOf([C.reasoning(0, 'y'.repeat(80)), C.blockStartText(1), C.blockEndText(1, 'answer'), C.finishStop])
  const out = await collect(empty, [good])
  const texts = out.filter((c) => c.type === 'block-end' && c.block.type === 'text')
  assert.equal(texts.length, 1)
  assert.equal(texts[0].block.text, 'answer')
})

test('retry chunk indexes are shifted past the failed attempt', async () => {
  const empty = () => streamOf([C.reasoning(0, 'x'.repeat(80)), C.finishStop])
  const good = () => streamOf([C.reasoning(0, 'y'.repeat(80)), C.blockStartText(1), C.blockEndText(1, 'answer'), C.finishStop])
  const out = await collect(empty, [good])
  const text = out.find((c) => c.type === 'block-end' && c.block.type === 'text')
  assert.equal(text.index, 2)
})

test('only the final finish chunk is forwarded', async () => {
  const empty = () => streamOf([C.reasoning(0, 'x'.repeat(80)), C.finishStop])
  const good = () => streamOf([C.text(1, 'answer'), C.finishStop])
  const out = await collect(empty, [good])
  assert.equal(out.filter((c) => c.type === 'finish').length, 1)
  assert.equal(out.at(-1), C.finishStop)
})

test('gives up after maxRetries', async () => {
  const empty = () => streamOf([C.reasoning(0, 'z'.repeat(80)), C.finishStop])
  const out = await collect(empty, [empty, empty, empty])
  assert.equal(out.filter((c) => c.type === 'finish').length, 1)
})

test('an aborted signal never retries', async () => {
  const controller = new AbortController()
  controller.abort()
  const empty = () => streamOf([C.reasoning(0, 'z'.repeat(80)), C.finishStop])
  const out = await collect(empty, [], { signal: controller.signal })
  assert.equal(out.filter((c) => c.type === 'finish').length, 1)
})

test('a tool call counts as output', async () => {
  const withTool = [C.reasoning(0, 'z'.repeat(80)), C.tool(1), C.finishStop]
  const out = await collect(() => streamOf(withTool), [])
  assert.equal(out.length, 3)
  assert.equal(out.filter((c) => c.type === 'finish').length, 1)
})

test('short reasoning stays under the threshold', async () => {
  const short = [C.reasoning(0, 'ok'), C.finishStop]
  const out = await collect(() => streamOf(short), [])
  assert.equal(out.length, 2)
})

test('an error finish never retries', async () => {
  const withError = [C.reasoning(0, 'z'.repeat(80)), C.finishError]
  const out = await collect(() => streamOf(withError), [])
  assert.equal(out.at(-1), C.finishError)
})

let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    console.log(`ok   - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL - ${name}`)
    console.error(error)
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`)
if (failed > 0) process.exitCode = 1
