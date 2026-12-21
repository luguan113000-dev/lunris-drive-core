// Portable subset of normalizeReasoning. Accept only supplied capability data.
// No vendor-specific assumptions, credentials or network calls.
const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const off = new Set(['none', 'off', 'disabled'])
const result = status => ({ status, levels: [], canDisable: false, defaultLevel: null })

export function normalizeReasoning(model, protocol = 'chat_completions') {
  if (!['chat_completions', 'anthropic_messages'].includes(protocol)) {
    throw new TypeError('Unknown protocol')
  }
  const api = model?.api_capabilities?.[protocol]
  if (api === false || api?.supported === false || api?.effort?.supported === false
      || api?.reasoning?.supported === false) return result('unsupported')
  const props = model?.capabilities
  const candidates = [
    api?.effort, api?.reasoning, model?.effort, model?.reasoning,
    { supported_levels: model?.supported_effort_levels },
    { supported_levels: model?.supported_reasoning_efforts },
    props?.effort, props?.reasoning
  ]
  let entry
  for (const item of candidates) {
    if (item === false || item?.supported === false) return result('unsupported')
    if (Array.isArray(item?.supported_levels)) {
      entry = item
      break
    }
    if (item && order.some(k => typeof item[k]?.supported === 'boolean')) {
      entry = { ...item, supported_levels: order.filter(k => item[k]?.supported) }
      break
    }
  }
  if (!entry) return result('unknown')
  const raw = [...new Set(entry.supported_levels.filter(v =>
    typeof v === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(v)))]
  const levels = raw.filter(v => !off.has(v))
  const rank = v => order.includes(v) ? order.indexOf(v) : order.length
  levels.sort((a, b) => rank(a) - rank(b))
  const canDisable = typeof entry.can_disable === 'boolean' ? entry.can_disable :
    raw.some(v => off.has(v)) || props?.thinking?.types?.disabled?.supported === true
    || model?.thinking?.types?.disabled?.supported === true
  const value = entry.default_level
  const defaultLevel = levels.includes(value) ? value : canDisable && off.has(value) ? 'off' : null
  return { status: levels.length || canDisable ? 'supported' : 'unsupported',
    levels, canDisable, defaultLevel }
}
