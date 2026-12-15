import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CodexReasoningEffort } from '@superone/shared/agent-types'

export interface CodexConfigDefaults {
  model?: string
  reasoningEffort?: CodexReasoningEffort
  serviceTier?: string
}

const VALID_REASONING_EFFORTS = new Set<CodexReasoningEffort>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
])

function unquoteTomlString(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length < 2) return null
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1)
  }
  return null
}

function stripInlineComment(value: string): string {
  let inDouble = false
  let inSingle = false
  let escaped = false
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (inDouble && ch === '\\') {
      escaped = true
      continue
    }
    if (!inSingle && ch === '"') inDouble = !inDouble
    else if (!inDouble && ch === "'") inSingle = !inSingle
    else if (!inDouble && !inSingle && ch === '#') return value.slice(0, i).trim()
  }
  return value.trim()
}

/**
 * Parse top-level `model`, `model_reasoning_effort`, and `service_tier` from
 * Codex's `config.toml` (`$CODEX_HOME/config.toml` or `~/.codex/config.toml`).
 */
export function parseCodexConfigDefaultsToml(content: string): CodexConfigDefaults {
  const result: CodexConfigDefaults = {}
  const lines = content.split(/\r?\n/)
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) break
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    if (key !== 'model' && key !== 'model_reasoning_effort' && key !== 'service_tier') continue
    const rawVal = stripInlineComment(line.slice(eq + 1))
    const strVal = unquoteTomlString(rawVal)?.trim()
    if (!strVal) continue
    if (key === 'model') {
      result.model = strVal
    } else if (key === 'model_reasoning_effort') {
      const normalized = strVal.toLowerCase() as CodexReasoningEffort
      if (VALID_REASONING_EFFORTS.has(normalized)) {
        result.reasoningEffort = normalized
      }
    } else if (key === 'service_tier') {
      result.serviceTier = strVal
    }
  }
  return result
}

export function resolveCodexHomeDir(codexHome?: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = codexHome?.trim() || env.CODEX_HOME?.trim()
  if (explicit) return explicit
  return join(homedir(), '.codex')
}

export function readCodexConfigDefaults(codexHome?: string, env: NodeJS.ProcessEnv = process.env): CodexConfigDefaults {
  try {
    const configPath = join(resolveCodexHomeDir(codexHome, env), 'config.toml')
    if (!existsSync(configPath)) return {}
    return parseCodexConfigDefaultsToml(readFileSync(configPath, 'utf8'))
  } catch {
    return {}
  }
}

/**
 * Extract retry delay in ms from a Codex error notification / message when available.
 */
export function extractCodexRetryDelayMs(params?: Record<string, unknown> | null, message?: string): number {
  if (params) {
    const candidates = [params.retryAfterMs, params.retry_after_ms, params.delayMs, params.delay_ms]
    for (const raw of candidates) {
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw)
    }
    const secCandidates = [params.retryAfterSec, params.retry_after_sec, params.retryAfterSeconds]
    for (const raw of secCandidates) {
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw * 1000)
    }
  }
  if (message) {
    const secMatch = message.match(/(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/i)
    if (secMatch?.[1]) {
      const parsed = Number(secMatch[1])
      if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed * 1000)
    }
    const msMatch = message.match(/(\d+)\s*ms\b/i)
    if (msMatch?.[1]) {
      const parsed = Number(msMatch[1])
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  return 0
}
