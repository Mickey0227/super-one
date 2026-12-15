import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  extractCodexRetryDelayMs,
  parseCodexConfigDefaultsToml,
  readCodexConfigDefaults,
} from './codex-config-defaults'

describe('parseCodexConfigDefaultsToml', () => {
  it('parses top-level model, model_reasoning_effort, and service_tier and ignores sections/comments', () => {
    const toml = `
# Top-level defaults
model = "gpt-6-astra" # inline comment
model_reasoning_effort = 'low'
service_tier = "fast"

[profiles.other]
model = "gpt-6.2-sol"
model_reasoning_effort = "high"
service_tier = "standard"
`
    expect(parseCodexConfigDefaultsToml(toml)).toEqual({
      model: 'gpt-6-astra',
      reasoningEffort: 'low',
      serviceTier: 'fast',
    })
  })

  it('ignores invalid reasoning effort values', () => {
    expect(parseCodexConfigDefaultsToml('model = "gpt-5.4"\nmodel_reasoning_effort = "bogus"\n')).toEqual({
      model: 'gpt-5.4',
    })
  })
})

describe('readCodexConfigDefaults', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('reads config.toml from CODEX_HOME and returns {} when missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-cfg-'))
    dirs.push(dir)
    expect(readCodexConfigDefaults(dir)).toEqual({})

    writeFileSync(join(dir, 'config.toml'), 'model = "gpt-6-astra"\nservice_tier = "fast"\n')
    expect(readCodexConfigDefaults(dir)).toEqual({
      model: 'gpt-6-astra',
      serviceTier: 'fast',
    })
  })
})

describe('extractCodexRetryDelayMs', () => {
  it('extracts delay from structured params or prose', () => {
    expect(extractCodexRetryDelayMs({ retryAfterMs: 4500 }, '')).toBe(4500)
    expect(extractCodexRetryDelayMs({ retryAfterSec: 12 }, '')).toBe(12000)
    expect(extractCodexRetryDelayMs(null, 'Retrying in 300s due to capacity')).toBe(300_000)
    expect(extractCodexRetryDelayMs(null, 'stream reset')).toBe(0)
  })
})
