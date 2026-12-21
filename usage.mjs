// Adapted from Sessions.recordUsage in Lunris Drive 0.3.0.
// Feed one final usage object per request, never every cumulative stream sample.
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : undefined

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Expected a usage object')
  }
  const output = count(raw.output_tokens) ?? count(raw.completion_tokens) ?? 0
  const creation = count(raw.cache_creation_input_tokens) ?? 0
  const read = count(raw.prompt_cache_hit_tokens)
    ?? count(raw.prompt_tokens_details?.cached_tokens)
    ?? count(raw.cache_read_input_tokens)
  const miss = count(raw.prompt_cache_miss_tokens)
  const input = count(raw.input_tokens)
  const prompt = count(raw.prompt_tokens)
    ?? (miss !== undefined ? miss + (read ?? 0)
      : input !== undefined ? input + (read ?? 0) + creation : 0)
  const measured = read !== undefined && read <= prompt && prompt > 0
  const hit = measured ? read : 0
  return {
    prompt, output, cacheCreation: creation, cacheRead: measured ? hit : null,
    inputExcludingCacheReads: prompt - hit, hitRate: measured ? hit / prompt : null
  }
}

export function summarizeUsage(records) {
  const totals = {
    requests: 0, prompt: 0, output: 0, cacheCreation: 0, inputExcludingCacheReads: 0,
    measuredPrompt: 0, cacheRead: 0, hitRate: null
  }
  for (const record of records) {
    const row = normalizeUsage(record)
    totals.requests++
    for (const k of ['prompt', 'output', 'cacheCreation', 'inputExcludingCacheReads']) {
      totals[k] += row[k]
    }
    if (row.cacheRead !== null) {
      totals.measuredPrompt += row.prompt
      totals.cacheRead += row.cacheRead
    }
  }
  if (totals.measuredPrompt) totals.hitRate = totals.cacheRead / totals.measuredPrompt
  else totals.cacheRead = null
  return totals
}
