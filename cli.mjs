import { readFileSync, statSync } from 'node:fs'
import { IncrementalTokenizer, isStandaloneGreeting, normalizeReasoning,
  preview, summarizeUsage } from './index.mjs'

function estimate(text, model) {
  const counter = new IncrementalTokenizer(model)
  counter.feed(text)
  counter.flush()
  return { profile: counter.profile.name, estimatedTokens: counter.totalTokens,
    greetingOnly: isStandaloneGreeting(text) }
}

function input(name) {
  const file = statSync(name)
  if (!file.isFile() || file.size > 24 * 1024 * 1024) throw new Error('Expected a file up to 24 MiB')
  return readFileSync(name)
}

function run([command = 'help', arg, option]) {
  switch (command) {
    case 'demo':
      return {
        text: estimate('Hello, 世界！', 'deepseek'),
        usage: summarizeUsage([
          { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens: 120 },
          { input_tokens: 200, cache_read_input_tokens: 200, output_tokens: 80 }
        ]),
        reasoning: normalizeReasoning({ supported_effort_levels: ['low', 'high', 'off'] })
      }
    case 'estimate':
      if (arg === undefined) throw new Error('Provide text')
      return estimate(arg, option)
    case 'usage': {
      const raw = JSON.parse(input(arg))
      return summarizeUsage(Array.isArray(raw) ? raw : [raw])
    }
    case 'capabilities':
      return normalizeReasoning(JSON.parse(input(arg)), option)
    case 'inspect': {
      const bytes = input(arg)
      const data = preview(arg, bytes)
      const parts = data.parts ? Object.keys(data.parts) : undefined
      return { bytes: bytes.length, kind: data.kind, truncated: data.truncated, parts }
    }
    case 'help':
    case '--help':
      return 'demo | estimate <text> [model] | usage <file.json> | capabilities <file.json> [protocol] | inspect <file>'
    default:
      throw new Error('Unknown command. Run node cli.mjs --help')
  }
}

try {
  const data = run(process.argv.slice(2))
  console.log(typeof data === 'string' ? data : JSON.stringify(data, null, 2))
} catch (err) {
  console.error(err instanceof SyntaxError ? 'Invalid JSON' : err.message)
  process.exitCode = 1
}
