import { describe, expect, it } from 'vitest'
import {
  createCodexConcurrencyLimiter,
  DEFAULT_CODEX_IDLE_TIMEOUT_MS,
  DEFAULT_CODEX_MAX_CONCURRENT_TURNS,
  resolveCodexIdleTimeoutMs,
  resolveCodexMaxConcurrentTurns,
} from './turn-concurrency'

describe('createCodexConcurrencyLimiter', () => {
  it('enforces maxConcurrentTurns and wakes queued callers in FIFO order', async () => {
    const limiter = createCodexConcurrencyLimiter(2)
    const order: string[] = []

    const release1 = await limiter.acquire()
    const release2 = await limiter.acquire()
    expect(limiter.activeCount()).toBe(2)

    const p3 = limiter.acquire().then((rel) => { order.push('p3'); return rel })
    const p4 = limiter.acquire().then((rel) => { order.push('p4'); return rel })
    expect(limiter.pendingCount()).toBe(2)

    release1()
    // Idempotent second release must not over-decrement
    release1()
    const release3 = await p3
    expect(order).toEqual(['p3'])
    expect(limiter.activeCount()).toBe(2)

    release2()
    const release4 = await p4
    expect(order).toEqual(['p3', 'p4'])

    release3()
    release4()
    expect(limiter.activeCount()).toBe(0)
    expect(limiter.pendingCount()).toBe(0)
  })

  it('rejects aborted queued callers and removes them from the queue', async () => {
    const limiter = createCodexConcurrencyLimiter(1)
    const release1 = await limiter.acquire()

    const ac = new AbortController()
    const queued = limiter.acquire(ac.signal)
    expect(limiter.pendingCount()).toBe(1)

    ac.abort()
    await expect(queued).rejects.toThrow('Codex run interrupted')
    expect(limiter.pendingCount()).toBe(0)

    release1()
    expect(limiter.activeCount()).toBe(0)
  })

  it('disables limiting when maxConcurrent <= 0', async () => {
    const limiter = createCodexConcurrencyLimiter(0)
    const r1 = await limiter.acquire()
    const r2 = await limiter.acquire()
    const r3 = await limiter.acquire()
    expect(limiter.activeCount()).toBe(0)
    r1(); r2(); r3()
  })
})

describe('env resolvers', () => {
  it('uses defaults when env vars are unset or invalid', () => {
    expect(resolveCodexMaxConcurrentTurns({})).toBe(DEFAULT_CODEX_MAX_CONCURRENT_TURNS)
    expect(resolveCodexMaxConcurrentTurns({ SUPERONE_CODEX_MAX_CONCURRENT_TURNS: 'abc' })).toBe(DEFAULT_CODEX_MAX_CONCURRENT_TURNS)
    expect(resolveCodexMaxConcurrentTurns({ SUPERONE_CODEX_MAX_CONCURRENT_TURNS: '4' })).toBe(4)
    expect(resolveCodexMaxConcurrentTurns({ SUPERONE_CODEX_MAX_CONCURRENT_TURNS: '0' })).toBe(0)

    expect(resolveCodexIdleTimeoutMs({})).toBe(DEFAULT_CODEX_IDLE_TIMEOUT_MS)
    expect(resolveCodexIdleTimeoutMs({ SUPERONE_CODEX_IDLE_TIMEOUT_MS: '-1' })).toBe(DEFAULT_CODEX_IDLE_TIMEOUT_MS)
    expect(resolveCodexIdleTimeoutMs({ SUPERONE_CODEX_IDLE_TIMEOUT_MS: '60000' })).toBe(60000)
  })
})
