import { PassThrough, Readable, Writable } from 'node:stream'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import Database from 'better-sqlite3'
import { ndJsonStream } from '@agentclientprotocol/sdk'
import { LlmAdapter, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { generationLogPath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { SessionWriteLease } from '@deepseek-ai/dsh-session-persistence-jsonl/src/lease.ts'
import { scanZstdFrames } from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'
import { DeepseekRuntime } from '@superone/deepseek'
import { TEST_PRESET_OPTIONS } from '@superone/deepseek/test-presets'
import { ANTIGRAVITY_AUTH_REQUIRED, ANTIGRAVITY_CLI_ACCOUNT_ID } from '@superone/shared/antigravity-auth'
import type { AgentEvent } from '@superone/shared/agent-types'
import { readableContent } from '@superone/shared/codex-content'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { getDbMock, tempUserDataRef } = vi.hoisted(() => ({
  getDbMock: vi.fn<() => Database.Database>(),
  tempUserDataRef: { current: '' },
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => tempUserDataRef.current || tmpdir(),
    getAppPath: () => process.cwd(),
    getVersion: () => '0.88.1',
  },
}))

vi.mock('../logger', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}))

vi.mock('../db/database', () => ({
  getDb: () => getDbMock(),
}))

import { runDatabaseMigrations } from '../db/database-migrations'
import { resolveProviderSessionIdForResume, getSessionRecord, loadSessionStateBySid } from '../session/session-repo'
import { createCodexSession } from '../codex/codex-session'
import { resolveThread } from '../codex/codex-turn'
import { ANTIGRAVITY_AUTH_BROWSER_MARKER, antigravityAccountStore } from '../acp/antigravity-profile'
import { discoverDshSessions, NativeDshMirror } from './native-dsh-sessions'
import {
  codexHistory,
  listAntigravityNativeSessions,
  listNativeRpcSessions,
  registerNativeProjectGroupSession,
} from './native-sessions'

class ScriptedDshAdapter extends LlmAdapter {
  readonly seenPrompts: string[] = []
  private replyIndex = 0

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.seenPrompts.push(JSON.stringify(options.messages))
    const text = `scripted dsh reply #${++this.replyIndex}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  override providerInfo(provider: string) {
    return { id: provider, name: 'Mock' }
  }

  override async listModels(provider: string) {
    return [{ provider, id: 'mock-1', name: 'Mock One' }]
  }

  override async resolveModel(provider: string, model: string) {
    return {
      provider,
      id: model,
      name: 'Mock One',
      context: { contextWindow: 1000 },
      reasoning: { efforts: [{ id: ReasoningEffortId('high'), name: 'High' }] },
    }
  }
}

function createFakeAcpProcess(handler: (msg: { id?: unknown; method?: string; params?: Record<string, unknown> }, emitStdout: (line: string) => void, emitStderr: (chunk: string) => void) => void) {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  let onStdoutLine: ((line: string) => boolean) | undefined
  let onStderrData: ((chunk: string) => void) | undefined
  let onExit: (() => void) | undefined
  const filteredStdout = new PassThrough()

  const emitStdout = (line: string) => {
    if (!onStdoutLine?.(line)) {
      filteredStdout.write(`${line}\n`)
    }
  }
  const emitStderr = (chunk: string) => {
    onStderrData?.(chunk)
  }

  let buf = ''
  clientToAgent.on('data', (chunk: Buffer | string) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const raw of lines) {
      if (!raw.trim()) continue
      handler(JSON.parse(raw) as { id?: unknown; method?: string; params?: Record<string, unknown> }, emitStdout, emitStderr)
    }
  })

  const kill = vi.fn(async () => {
    clientToAgent.end()
    agentToClient.end()
    filteredStdout.end()
    onExit?.()
  })

  const stream = ndJsonStream(
    Writable.toWeb(clientToAgent) as WritableStream<Uint8Array>,
    Readable.toWeb(filteredStdout) as ReadableStream<Uint8Array>,
  )

  return {
    spawn: (options?: { onStdoutLine?: (line: string) => boolean; onStderrData?: (chunk: string) => void; onExit?: () => void }) => {
      onStdoutLine = options?.onStdoutLine
      onStderrData = options?.onStderrData
      onExit = options?.onExit
      return {
        child: { pid: 42424 } as never,
        stream,
        kill,
        closed: Promise.resolve({ code: 0, signal: null, stderr: '' }),
      }
    },
    kill,
  }
}

describe('isolated native session chains', () => {
  let db: Database.Database
  const cleanupRoots: string[] = []
  const runtimes: DeepseekRuntime[] = []
  const projectPath = 'D:\\isolated-repo'

  beforeEach(() => {
    db = new Database(':memory:')
    runDatabaseMigrations(db)
    db.prepare('INSERT INTO projects (id, path, name, added_at) VALUES (?, ?, ?, ?)').run(
      'proj-1',
      projectPath,
      'isolated-repo',
      '2026-12-05T00:00:00Z',
    )
    getDbMock.mockReturnValue(db)
  })

  afterEach(async () => {
    while (runtimes.length) await runtimes.pop()?.dispose().catch(() => undefined)
    db.close()
    await Promise.all(cleanupRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('Codex: discovers, imports with providerId/threadId metadata, and resumes exact native thread', async () => {
    const rpc = vi.fn(async (method: string) => {
      if (method === 'thread/list') {
        return {
          data: [
            { id: 'thread-native-1', cwd: 'd:/isolated-repo/', name: 'Auth Refactor', updatedAt: 1_764_000_000 },
            { id: 'thread-other', cwd: 'd:/other-repo', name: 'Other' },
          ],
        }
      }
      if (method === 'thread/read') {
        return {
          thread: {
            id: 'thread-native-1',
            cwd: 'd:/isolated-repo/',
            createdAt: 1_764_000_000,
            turns: [{
              startedAt: 1_764_000_005,
              items: [
                { type: 'userMessage', content: [{ type: 'text', text: 'Inspect login bug' }] },
                { type: 'agentMessage', text: 'Found a missing nonce check.' },
              ],
            }],
          },
        }
      }
      throw new Error(`Unexpected RPC ${method}`)
    })

    const discovered = await listNativeRpcSessions(rpc, projectPath, 'codex')
    expect(discovered).toHaveLength(1)
    expect(discovered[0]).toMatchObject({ id: 'thread-native-1', harnessId: 'codex', title: 'Auth Refactor' })

    const thread = (await rpc('thread/read') as { thread: unknown }).thread
    const localSessionId = registerNativeProjectGroupSession(projectPath, discovered[0]!, 'thread-native-1', thread)

    const record = getSessionRecord(localSessionId)
    expect(record).toMatchObject({
      id: localSessionId,
      projectPath,
      harnessId: 'codex',
      providerId: 'codex-base',
      providerSessionId: 'thread-native-1',
      apiProviderId: 'codex-account:cli',
      isHidden: false,
    })

    const state = loadSessionStateBySid(localSessionId)
    expect(state?.messages.map((m) => [m.role, m.providerId, m.metadata?.codex?.threadId])).toEqual([
      ['user', 'codex', undefined],
      ['assistant', 'codex', 'thread-native-1'],
    ])
    expect(readableContent(state!.messages[1]!)).toEqual([{ type: 'text', text: 'Found a missing nonce check.' }])

    const resumeThreadId = resolveProviderSessionIdForResume(record!, state!.messages)
    expect(resumeThreadId).toBe('thread-native-1')

    const codexSession = createCodexSession(
      localSessionId,
      projectPath,
      undefined,
      resumeThreadId ?? undefined,
      undefined,
      undefined,
      record!.apiProviderId,
    )
    const resumeConnection = {
      request: vi.fn(async (method: string) => {
        if (method === 'thread/resume') return { thread: { id: 'thread-native-1' } }
        throw new Error(`Unexpected resume method: ${method}`)
      }),
    }
    const resolved = await resolveThread(
      resumeConnection as never,
      codexSession,
      projectPath,
      projectPath,
      {
        permissionPreset: 'default',
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandboxMode: 'workspace-write',
        networkAccessEnabled: false,
      } as never,
    )
    expect(resolved).toBe('thread-native-1')
    expect(resumeConnection.request).toHaveBeenCalledTimes(1)
    expect(resumeConnection.request).toHaveBeenCalledWith('thread/resume', expect.objectContaining({
      threadId: 'thread-native-1',
      cwd: projectPath,
    }))
  })

  it('Antigravity: skips when unauthenticated, aborts immediately on OAuth prompt, and imports/resumes when signed in', async () => {
    const isolatedRoot = await mkdtemp(join(tmpdir(), 'superone-agy-chain-'))
    cleanupRoots.push(isolatedRoot)
    const customHome = join(isolatedRoot, 'superone-home')
    const store = antigravityAccountStore(customHome)

    // 1. Unauthenticated CLI account returns [] without spawning any ACP process.
    store.configure({ accountId: ANTIGRAVITY_CLI_ACCOUNT_ID, authMethod: 'gemini-api-key', clearApiKey: true })
    const neverSpawn = vi.fn(() => { throw new Error('Should not spawn') })
    await expect(listAntigravityNativeSessions(projectPath, {
      customHome,
      ensureShellPath: async () => {},
      spawnAcpProcess: neverSpawn as never,
    })).resolves.toEqual([])
    expect(neverSpawn).not.toHaveBeenCalled()

    // 2. Stale CLI account whose ACP process emits an OAuth prompt aborts immediately without hanging 6s.
    store.configure({ accountId: ANTIGRAVITY_CLI_ACCOUNT_ID, authMethod: 'oauth-personal', oauthSignedIn: true })
    const onExitSpy = vi.fn()
    const notifyInteractiveAuth = vi.fn()
    const oauthLine = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}https://accounts.google.com/o/oauth2/v2/auth?state=s1&redirect_uri=http://127.0.0.1:4321&response_type=code\n`
    const oauthFake = createFakeAcpProcess((msg, _emitStdout, emitStderr) => {
      if (msg.method === 'initialize') {
        emitStderr(oauthLine.slice(0, 8))
        emitStderr(oauthLine.slice(8))
      }
    })
    const t0 = Date.now()
    await expect(listAntigravityNativeSessions(projectPath, {
      customHome,
      ensureShellPath: async () => {},
      resolveAcpLaunch: () => ({ agentId: 'antigravity', command: 'agy', args: ['acp'], cwd: projectPath }),
      prepareLaunch: async () => ({ onExit: onExitSpy, onStderrData: notifyInteractiveAuth }),
      spawnAcpProcess: (_launch, options) => oauthFake.spawn(options) as never,
    })).rejects.toThrow(ANTIGRAVITY_AUTH_REQUIRED)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(oauthFake.kill).toHaveBeenCalledTimes(1)
    expect(onExitSpy).toHaveBeenCalledTimes(1)
    expect(notifyInteractiveAuth).not.toHaveBeenCalled()

    const spawnError = new Error('Failed to open ACP pipes')
    const cleanupFailedSpawn = vi.fn()
    await expect(listAntigravityNativeSessions(projectPath, {
      customHome,
      ensureShellPath: async () => {},
      resolveAcpLaunch: () => ({ agentId: 'antigravity', command: 'agy', args: ['acp'], cwd: projectPath }),
      prepareLaunch: async () => ({ onExit: cleanupFailedSpawn }),
      spawnAcpProcess: (_launch, options) => {
        options?.onStderrData?.(oauthLine)
        options?.onExit?.()
        throw spawnError
      },
    })).rejects.toBe(spawnError)
    expect(cleanupFailedSpawn).toHaveBeenCalledTimes(1)

    // 3. Authenticated ACP process serves session/list -> import -> SQLite state ready for session/resume.
    const happyFake = createFakeAcpProcess((msg, emitStdout) => {
      if (msg.method === 'initialize') {
        emitStdout(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        }))
      } else if (msg.method === 'session/list') {
        emitStdout(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessions: [
              { sessionId: 'agy-native-1', cwd: 'd:/isolated-repo/', title: 'Fix ACP sync', updatedAt: '2026-12-05T01:00:00Z' },
              { sessionId: 'agy-other', cwd: 'd:/other', title: 'Other' },
            ],
            nextCursor: null,
          },
        }))
      }
    })
    // ACP remains the source of truth when the persisted OAuth marker is stale
    // after the external Antigravity process has been restarted.
    store.configure({ accountId: ANTIGRAVITY_CLI_ACCOUNT_ID, authMethod: 'oauth-personal', oauthSignedIn: false })
    const candidates = await listAntigravityNativeSessions(projectPath, {
      customHome,
      ensureShellPath: async () => {},
      resolveAcpLaunch: () => ({ agentId: 'antigravity', command: 'agy', args: ['acp'], cwd: projectPath }),
      prepareLaunch: async () => ({}),
      spawnAcpProcess: (_launch, options) => happyFake.spawn(options) as never,
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({ id: 'agy-native-1', harnessId: 'acp-antigravity', title: 'Fix ACP sync' })

    const localSessionId = registerNativeProjectGroupSession(projectPath, candidates[0]!, 'agy-native-1')
    const record = getSessionRecord(localSessionId)
    expect(record).toMatchObject({
      id: localSessionId,
      harnessId: 'acp-antigravity',
      providerId: 'acp-antigravity',
      acpAgentId: 'antigravity',
      providerSessionId: 'agy-native-1',
      apiProviderId: 'antigravity-account:cli',
      isHidden: false,
    })
    const loadedAgy = loadSessionStateBySid(localSessionId)
    expect(loadedAgy?.record.providerSessionId).toBe('agy-native-1')
    expect(resolveProviderSessionIdForResume(loadedAgy!.record, loadedAgy!.messages)).toBe('agy-native-1')
  })

  it('Antigravity: spawns real OS child process, aborts on chunked OAuth without browser/orphans, and exits cleanly when signed in', async () => {
    const isolatedRoot = await mkdtemp(join(tmpdir(), 'superone-agy-realproc-'))
    cleanupRoots.push(isolatedRoot)
    const customHome = join(isolatedRoot, 'superone-home')
    const store = antigravityAccountStore(customHome)
    store.configure({ accountId: ANTIGRAVITY_CLI_ACCOUNT_ID, authMethod: 'oauth-personal', oauthSignedIn: true })

    const isPidAlive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true }
      catch { return false }
    }

    // 1. Real child process emitting chunked OAuth URL on stderr -> immediate abort, no browser, zero orphan process.
    const oauthScript = join(isolatedRoot, 'fake-agy-oauth.cjs')
    await writeFile(oauthScript, `
      const marker = ${JSON.stringify(ANTIGRAVITY_AUTH_BROWSER_MARKER)};
      const url = 'https://accounts.google.com/o/oauth2/v2/auth?state=s1&redirect_uri=http://127.0.0.1:4321&response_type=code\\n';
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('initialize')) {
          process.stderr.write(marker.slice(0, 6));
          setTimeout(() => process.stderr.write(marker.slice(6) + url), 20);
        }
      });
      setInterval(() => {}, 1000);
    `, 'utf8')

    let spawnedOauthPid: number | undefined
    const { spawnAcpProcess: realSpawnAcpProcess } = await import('../acp/acp-process')
    const t0 = Date.now()
    await expect(listAntigravityNativeSessions(projectPath, {
      customHome,
      ensureShellPath: async () => {},
      resolveAcpLaunch: () => ({ agentId: 'antigravity', command: process.execPath, args: [oauthScript], cwd: isolatedRoot }),
      prepareLaunch: async () => ({}),
      spawnAcpProcess: (launch, options) => {
        const handle = realSpawnAcpProcess(launch, options)
        spawnedOauthPid = handle.child.pid
        return handle
      },
    })).rejects.toThrow(ANTIGRAVITY_AUTH_REQUIRED)
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(spawnedOauthPid).toBeTypeOf('number')
    expect(isPidAlive(spawnedOauthPid!)).toBe(false)

    // 2. Real child process serving ACP initialize + session/list -> lists project session only, zero orphan process.
    const happyScript = join(isolatedRoot, 'fake-agy-ok.cjs')
    await writeFile(happyScript, `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }) + '\\n');
        } else if (msg.method === 'session/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessions: [
                { sessionId: 'agy-proc-1', cwd: ${JSON.stringify(projectPath)}, title: 'Real Child Session' },
                { sessionId: 'agy-proc-other', cwd: 'D:\\\\other-project', title: 'Other Project' },
              ],
              nextCursor: null,
            },
          }) + '\\n');
        }
      });
    `, 'utf8')

    let spawnedHappyPid: number | undefined
    const listed = await listAntigravityNativeSessions(projectPath, {
      customHome,
      ensureShellPath: async () => {},
      resolveAcpLaunch: () => ({ agentId: 'antigravity', command: process.execPath, args: [happyScript], cwd: isolatedRoot }),
      prepareLaunch: async () => ({}),
      spawnAcpProcess: (launch, options) => {
        const handle = realSpawnAcpProcess(launch, options)
        spawnedHappyPid = handle.child.pid
        return handle
      },
    })
    expect(listed).toEqual([
      expect.objectContaining({ id: 'agy-proc-1', harnessId: 'acp-antigravity', title: 'Real Child Session' }),
    ])
    expect(spawnedHappyPid).toBeTypeOf('number')
    expect(isPidAlive(spawnedHappyPid!)).toBe(false)
  })

  it('DSH: runs real DeepseekRuntime turn, flushes before writeBack, defers on external lease, and keeps both logs on conflict', async () => {
    const decodeZstdText = (bytes: Buffer) => Buffer.concat(
      scanZstdFrames(bytes).frames.map((frame) => zstdDecompressSync(bytes.subarray(frame.start, frame.end))),
    ).toString('utf8')

    const bootScriptedRuntime = async (persistenceRoot: string) => {
      const rt = await DeepseekRuntime.create({ ...TEST_PRESET_OPTIONS, persona: 'test agent', persistenceRoot })
      runtimes.push(rt)
      const adapter = new ScriptedDshAdapter()
      ;(rt.context as unknown as {
        llm: { registerAdapter(providers: string[], adapter: LlmAdapter): void }
      }).llm.registerAdapter(['mock'], adapter)
      return { rt, adapter }
    }

    const root = await mkdtemp(join(tmpdir(), 'superone-dsh-chain-'))
    cleanupRoots.push(root)
    tempUserDataRef.current = join(root, 'userdata')
    const localRoot = join(tempUserDataRef.current, 'deepseek-sessions')
    const projectDir = join(root, 'Project')
    const externalDir = join(root, '.dsh', 'profiles', 'desktop', 'sessions')
    await mkdir(projectDir, { recursive: true })
    await mkdir(externalDir, { recursive: true })

    const sessionId = SessionId('dsh-native-chain-1')
    const nativeLog = generationLogPath(externalDir, projectDir, sessionId, SESSION_FORMAT_VERSION, 'zstd')

    // Seed a genuine native DSH v4 session log in the external DSH profile dir.
    const { rt: seedRt } = await bootScriptedRuntime(externalDir)
    let resolveSeedIdle!: () => void
    const seedIdle = new Promise<void>((resolve) => { resolveSeedIdle = resolve })
    const seedAgent = await seedRt.createAgent({
      sessionId,
      cwd: projectDir,
      provider: 'mock',
      model: 'mock-1',
      onEvent: (event) => {
        if (event.type === 'status_change' && event.status === 'idle') resolveSeedIdle()
      },
    })
    await seedAgent.sendText('initial native question')
    await seedIdle
    await seedAgent.dispose()
    await seedRt.dispose()
    runtimes.pop()

    // 1. Discover and mirror native DSH session into SuperOne's local persistence root.
    const discovered = await discoverDshSessions(projectDir, root)
    expect(discovered).toHaveLength(1)
    expect(discovered[0]!.path).toBe(nativeLog)

    const mirror = new NativeDshMirror(localRoot, projectDir, sessionId, nativeLog)
    await mirror.refresh()

    // 2. Boot real DeepseekRuntime, resume mirrored session, run a scripted turn, and writeBack immediately on idle.
    const { rt: runtime, adapter } = await bootScriptedRuntime(localRoot)
    const events: AgentEvent[] = []
    let resolveIdle!: () => void
    let idlePromise = new Promise<void>((resolve) => { resolveIdle = resolve })
    const agent = await runtime.createAgent({
      sessionId,
      cwd: projectDir,
      provider: 'mock',
      model: 'mock-1',
      resume: true,
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'status_change' && event.status === 'idle') resolveIdle()
      },
    })

    await agent.sendText('follow-up from project group')
    await idlePromise
    // Immediately flush + writeBack (0ms after idle; previously failed due to 200ms write-behind batching).
    await mirror.writeBack(() => runtime.flushSession(sessionId))

    expect(adapter.seenPrompts[0]).toContain('initial native question')
    const afterFirstTurnBytes = await readFile(nativeLog)
    const afterFirstTurnText = decodeZstdText(afterFirstTurnBytes)
    expect(afterFirstTurnText).toContain('follow-up from project group')
    expect(afterFirstTurnText).toContain('scripted dsh reply #1')

    // 3. External write lease busy: writeBack defers without corrupting, then succeeds once released.
    idlePromise = new Promise<void>((resolve) => { resolveIdle = resolve })
    await agent.sendText('second turn while external busy')
    await idlePromise
    const heldLease = await SessionWriteLease.acquire(dirname(nativeLog), sessionId)
    try {
      await mirror.writeBack(() => runtime.flushSession(sessionId))
      expect(await readFile(nativeLog)).toEqual(afterFirstTurnBytes)
    } finally { await heldLease.release() }
    await mirror.writeBack(() => runtime.flushSession(sessionId))
    const afterSecondTurnBytes = await readFile(nativeLog)
    const afterSecondTurnText = decodeZstdText(afterSecondTurnBytes)
    expect(afterSecondTurnText).toContain('second turn while external busy')
    expect(afterSecondTurnText).toContain('scripted dsh reply #2')

    // 4. Both sides diverge: writeBack keeps native write intact, and refresh preserves local log on conflict error.
    idlePromise = new Promise<void>((resolve) => { resolveIdle = resolve })
    await agent.sendText('local diverging turn')
    await idlePromise
    await runtime.flushSession(sessionId)

    const { rt: nativeDivergeRt } = await bootScriptedRuntime(externalDir)
    let resolveNativeIdle!: () => void
    const nativeIdle = new Promise<void>((resolve) => { resolveNativeIdle = resolve })
    const nativeAgent = await nativeDivergeRt.createAgent({
      sessionId,
      cwd: projectDir,
      provider: 'mock',
      model: 'mock-1',
      resume: true,
      onEvent: (event) => {
        if (event.type === 'status_change' && event.status === 'idle') resolveNativeIdle()
      },
    })
    await nativeAgent.sendText('native diverging turn')
    await nativeIdle
    await nativeAgent.dispose()
    await nativeDivergeRt.dispose()
    runtimes.pop()

    const nativeAfterDiverge = await readFile(nativeLog)
    expect(decodeZstdText(nativeAfterDiverge)).toContain('native diverging turn')

    await mirror.writeBack(() => runtime.flushSession(sessionId))
    expect(await readFile(nativeLog)).toEqual(nativeAfterDiverge)

    await agent.dispose()
    const localLog = generationLogPath(localRoot, projectDir, sessionId, SESSION_FORMAT_VERSION, 'zstd')
    const localBeforeConflict = await readFile(localLog)
    await expect(mirror.refresh()).rejects.toThrow(/Both copies/)
    expect(await readFile(localLog)).toEqual(localBeforeConflict)
    expect(await readFile(nativeLog)).toEqual(nativeAfterDiverge)
  }, 30_000)
})
