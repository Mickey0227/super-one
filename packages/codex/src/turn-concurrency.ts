/**
 * Shared concurrency limiter and idle timeout helpers for Codex app-server turns.
 *
 * Multiple SuperOne sessions (and Project Group members) share one ChatGPT
 * account and `~/.codex` home; capping concurrent active turns avoids hitting
 * upstream WebSocket connection limits and 429 / capacity throttling.
 */

export interface CodexConcurrencyLimiter {
  acquire: (signal?: AbortSignal) => Promise<() => void>
  activeCount: () => number
  pendingCount: () => number
}

export const DEFAULT_CODEX_MAX_CONCURRENT_TURNS = 2
export const DEFAULT_CODEX_IDLE_TIMEOUT_MS = 180_000

/** Read max concurrent Codex turns from env (default 2; 0 disables limit). */
export function resolveCodexMaxConcurrentTurns(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SUPERONE_CODEX_MAX_CONCURRENT_TURNS?.trim()
  if (!raw) return DEFAULT_CODEX_MAX_CONCURRENT_TURNS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CODEX_MAX_CONCURRENT_TURNS
  return Math.floor(parsed)
}

/** Read idle connection close timeout in ms from env (default 180000; 0 disables). */
export function resolveCodexIdleTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SUPERONE_CODEX_IDLE_TIMEOUT_MS?.trim()
  if (!raw) return DEFAULT_CODEX_IDLE_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CODEX_IDLE_TIMEOUT_MS
  return Math.floor(parsed)
}

/**
 * FIFO semaphore for limiting concurrent Codex turns.
 * `maxConcurrent <= 0` or non-finite disables limiting and resolves immediately.
 */
export function createCodexConcurrencyLimiter(maxConcurrent: number): CodexConcurrencyLimiter {
  let active = 0
  let limit = Number.isFinite(maxConcurrent) && maxConcurrent > 0 ? Math.floor(maxConcurrent) : 0
  const waiters: Array<{ resolve: (release: () => void) => void; reject: (err: Error) => void; cleanup: () => void }> = []

  const makeRelease = (): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      active = Math.max(0, active - 1)
      pump()
    }
  }

  const pump = () => {
    while (waiters.length > 0 && (limit <= 0 || active < limit)) {
      const next = waiters.shift()!
      next.cleanup()
      if (limit > 0) active += 1
      next.resolve(makeRelease())
    }
  }

  return {
    acquire(signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) {
        return Promise.reject(new Error('Codex run interrupted'))
      }
      if (limit <= 0) {
        return Promise.resolve(() => {})
      }
      if (active < limit) {
        active += 1
        return Promise.resolve(makeRelease())
      }
      return new Promise<() => void>((resolve, reject) => {
        const onAbort = () => {
          const idx = waiters.indexOf(entry)
          if (idx !== -1) waiters.splice(idx, 1)
          entry.cleanup()
          reject(new Error('Codex run interrupted'))
        }
        const entry = {
          resolve,
          reject,
          cleanup: () => {
            signal?.removeEventListener('abort', onAbort)
          },
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        waiters.push(entry)
      })
    },
    activeCount: () => active,
    pendingCount: () => waiters.length,
  }
}
