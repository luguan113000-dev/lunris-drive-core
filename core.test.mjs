import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IncrementalTokenizer, isStandaloneGreeting, normalizeReasoning,
  normalizeUsage, officeParts, preview, summarizeUsage, TokenStreamTracker } from './index.mjs'

test('short words split between chunks stay together', () => {
  const t = new IncrementalTokenizer()
  t.feed('hel')
  t.feed('lo')
  t.flush()
  const whole = new IncrementalTokenizer()
  whole.feed('hello')
  whole.flush()
  assert.ok(whole.totalTokens > 0)
  assert.equal(t.totalTokens, whole.totalTokens)
  assert.equal(t.flush(), 0)
})

test('waiting does not report a fabricated speed', () => {
  const t = new TokenStreamTracker()
  try {
    t.startTurn()
    assert.equal(t.snapshot().rawTps, null)
    t.onTextDelta('hi')
    t.onToolStart()
    assert.equal(t.snapshot().contentTokens, 1)
    t.finish()
    assert.equal(t.snapshot().phase, 'completed')
  } finally { t.dispose() }
})

test('cumulative usage replaces estimates without double counting', () => {
  const t = new TokenStreamTracker()
  try {
    t.startTurn()
    t.onTextDelta('hello world ')
    t.onProviderStreamUsage({ completion_tokens: 10, reasoning_tokens: 3 })
    t.onProviderStreamUsage({ completion_tokens: 10, reasoning_tokens: 3 })
    t.onProviderStreamUsage({ completion_tokens: 14, reasoning_tokens: 5 })
    t.onProviderStreamUsage({ completion_tokens: 90 }, true)
    assert.equal(t.snapshot().totalTokens, 14)
    assert.equal(t.snapshot().reasoningTokens, 5)
    assert.equal(t.snapshot().contentTokens, 9)
    assert.equal(t.snapshot().source, 'provider_usage')
  } finally { t.dispose() }
})

test('late breakdown changes attribution only', () => {
  const t = new TokenStreamTracker()
  try {
    t.startTurn()
    t.onProviderStreamUsage({ output_tokens: 18 })
    t.onProviderStreamUsage({ reasoning_tokens: 8 })
    assert.equal(t.snapshot().totalTokens, 18)
    assert.equal(t.snapshot().contentTokens, 10)
  } finally { t.dispose() }
})

test('missing, zero and inconsistent cache readings are distinct', () => {
  assert.equal(normalizeUsage({ prompt_tokens: 80 }).hitRate, null)
  assert.equal(normalizeUsage({ prompt_tokens: 80, prompt_cache_hit_tokens: 0 }).hitRate, 0)
  assert.equal(normalizeUsage({ prompt_tokens: 80, prompt_cache_hit_tokens: 99 }).hitRate, null)
})

test('cache creation contributes to prompt size', () => {
  const r = normalizeUsage({ input_tokens: 3, cache_read_input_tokens: 6, cache_creation_input_tokens: 1 })
  assert.equal(r.prompt, 10)
  assert.equal(r.hitRate, 0.6)
})

test('only measured requests contribute to the weighted hit rate', () => {
  const r = summarizeUsage([
    { prompt_cache_hit_tokens: 9, prompt_cache_miss_tokens: 1 },
    { prompt_tokens: 90, prompt_tokens_details: { cached_tokens: 1 } },
    { prompt_tokens: 900 }
  ])
  assert.equal(r.prompt, 1000)
  assert.equal(r.measuredPrompt, 100)
  assert.equal(r.hitRate, 0.1)
})

test('protocol denial overrides general levels', () => {
  const model = { api_capabilities: { chat_completions: false }, supported_effort_levels: ['high'] }
  assert.equal(normalizeReasoning(model).status, 'unsupported')
  assert.equal(normalizeReasoning(model, 'anthropic_messages').status, 'supported')
})

test('capability data is filtered and sorted without inferring from a name', () => {
  assert.equal(normalizeReasoning({ id: 'unknown' }).status, 'unknown')
  const data = normalizeReasoning({ reasoning: {
    supported_levels: ['high', 'off', 'low', 'low'], default_level: 'max'
  } })
  assert.deepEqual(data.levels, ['low', 'high'])
  assert.equal(data.canDisable, true)
  assert.equal(data.defaultLevel, null)
})

test('a task following a greeting does not get abbreviated', () => {
  assert.equal(isStandaloneGreeting('你好呀！'), true)
  assert.equal(isStandaloneGreeting('Hello, 帮我整理文件'), false)
})

test('preview limits text and does not interpret unsupported binary content', () => {
  assert.equal(preview('x.csv', Buffer.from('a,b')).kind, 'table')
  assert.equal(preview('x.md', Buffer.alloc(2000001, 65)).truncated, true)
  assert.equal(preview('x.bin', Buffer.alloc(10)).kind, 'unsupported')
  assert.throws(() => officeParts(Buffer.from('bad'), '.docx'), /directory/)
})

test('Office reader selects document XML and ignores unrelated items', () => {
  const data = Buffer.from('UEsDBBQAAAAIAHeLlF33IWvNEgAAABQAAAARAAAAd29yZC9kb2N1bWVudC54bWyzKcrPL7FzrUjMLchJtdEH8wBQSwMEFAAAAAgAd4uUXeLWiA0IAAAABgAAABUAAAB3b3JkL21lZGlhL2lnbm9yZS50eHTLTM/LL0oFAFBLAQIUAxQAAAAIAHeLlF33IWvNEgAAABQAAAARAAAAAAAAAAAAAACAAQAAAAB3b3JkL2RvY3VtZW50LnhtbFBLAQIUAxQAAAAIAHeLlF3i1ogNCAAAAAYAAAAVAAAAAAAAAAAAAACAAUEAAAB3b3JkL21lZGlhL2lnbm9yZS50eHRQSwUGAAAAAAIAAgCCAAAAfAAAAAAA', 'base64')
  const parts = officeParts(data, '.docx')
  assert.deepEqual(Object.keys(parts), ['word/document.xml'])
  assert.equal(parts['word/document.xml'], '<root>Example</root>')
})
