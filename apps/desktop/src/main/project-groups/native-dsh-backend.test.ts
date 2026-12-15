import { copyFile, mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import Database from 'better-sqlite3'
import { LlmAdapter, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { generationLogPath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { SessionWriteLease } from '@deepseek-ai/dsh-session-persistence-jsonl/src/lease.ts'
import { scanZstdFrames } from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'
import { DeepseekRuntime } from '@superone/deepseek'
import { TEST_PRESET_OPTIONS } from '@superone/deepseek/test-presets'
import { PROJECT_GROUP_CHANNELS, type ProjectGroupInput, type ProjectGroupSummary } from '@superone/shared/project-groups'
import type { BackendEvent, BackendStartOptions } from '../session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { tempUserDataRef, runtimeRef, getDbMock } = vi.hoisted(() => ({
  tempUserDataRef: { current: '' },
  runtimeRef: { current: null as DeepseekRuntime | null },
  getDbMock: vi.fn<() => Database.Database>(),
}))

vi.mock('electron', () => ({
  app: {
    getPath: () => tempUserDataRef.current || tmpdir(),
    getAppPath: () => process.cwd(),
    getVersion: () => '0.88.1',
  },
  BrowserWindow: { getAllWindows: () => [] },
}))

vi.mock('../logger', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}))

vi.mock('../mcp/superone-mcp-server', () => ({
  addToolsChangedListener: () => () => {},
}))

vi.mock('../mcp/superone-mcp-tool-surface', () => ({
  listSuperoneMcpTools: () => [],
  executeSuperoneMcpTool: async () => null,
}))

vi.mock('../mcp/artifact-registry', () => ({
  runInLocalCallScope: async (_sid: string, fn: () => Promise<unknown>) => fn(),
}))

vi.mock('../mcp/terminal-tabs-harness-gate', () => ({
  isTerminalTabsTool: () => false,
  gateTerminalTabsCall: async () => null,
}))

vi.mock('../mcp/automation-harness-gate', () => ({
  isAutomationTool: () => false,
  gateAutomationCall: async () => null,
}))

vi.mock('../deepseek/deepseek-mcp-sync', () => ({
  readDshMcpServerSpecs: () => [],
  trackDshMcpConfig: () => {},
}))

vi.mock('../deepseek/deepseek-runtime-host', () => ({
  DEEPSEEK_DEFAULT_PROVIDER: 'mock',
  DEEPSEEK_DEFAULT_MODEL: 'mock-1',
  deepseekSessionsRoot: () => join(tempUserDataRef.current, 'deepseek-sessions'),
  getDeepseekRuntime: async () => {
    if (!runtimeRef.current) throw new Error('Test DeepseekRuntime not initialized')
    return runtimeRef.current
  },
  registerApprovalRouter: () => () => {},
}))

vi.mock('../db/database', () => ({ getDb: () => getDbMock() }))
vi.mock('../harness/service', () => ({ getHarnessManager: () => ({ get: () => ({ enabled: true }) }) }))
vi.mock('../session/session-list-watch', () => ({ notifySessionList: vi.fn(), watchSessionList: vi.fn() }))

import { runDatabaseMigrations } from '../db/database-migrations'
import { ProjectGroupStore } from '../db/db-project-groups'
import { DeepseekBackend } from '../session/backends/deepseek-backend'
import { newNativeDshSessionId, registerNativeDshPathResolver } from './native-dsh-link'
import { clearNativeDshWritebackDeferred, isNativeDshWritebackDeferred } from './native-dsh-writeback-status'
import { nativeDshExportPath, NativeDshMirror } from './native-dsh-sessions'
import { registerProjectGroupsIpc } from './project-groups-ipc'
import { registerNativeCodexProjectResolver } from './native-codex-projects'

class EchoMarkerAdapter extends LlmAdapter {
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const serialized = JSON.stringify(options.messages)
    const match = serialized.match(/DSH_MARKER_[A-Z0-9_]+/g)
    const marker = match ? match.at(-1) : 'NONE'
    const text = `ACK:${marker}`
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

function decodeZstdEvents(bytes: Buffer): Array<{ type: string; [key: string]: unknown }> {
  const text = Buffer.concat(
    scanZstdFrames(bytes).frames.map((frame) => zstdDecompressSync(bytes.subarray(frame.start, frame.end))),
  ).toString('utf8')
  return text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as { type: string })
}

function decodeZstdText(bytes: Buffer): string {
  return Buffer.concat(
    scanZstdFrames(bytes).frames.map((frame) => zstdDecompressSync(bytes.subarray(frame.start, frame.end))),
  ).toString('utf8')
}

function waitForIdle(backend: DeepseekBackend): Promise<void> {
  return new Promise((resolve) => {
    const unsub = backend.onEvent((event: BackendEvent) => {
      if (event.type === 'status_change' && event.status === 'idle') {
        unsub()
        resolve()
      }
    })
  })
}

async function seedRealDshLog(persistenceRoot: string, cwd: string, sessionId: string, prompt: string): Promise<string> {
  const rt = await DeepseekRuntime.create({ ...TEST_PRESET_OPTIONS, persona: 'seed', persistenceRoot })
  try {
    ;(rt.context as unknown as {
      llm: { registerAdapter(providers: string[], adapter: LlmAdapter): void }
    }).llm.registerAdapter(['mock'], new EchoMarkerAdapter())
    let resolveIdle!: () => void
    const idle = new Promise<void>((resolve) => { resolveIdle = resolve })
    const agent = await rt.createAgent({
      sessionId,
      cwd,
      provider: 'mock',
      model: 'mock-1',
      onEvent: (event) => {
        if (event.type === 'status_change' && event.status === 'idle') resolveIdle()
      },
    })
    await agent.sendText(prompt)
    await idle
    await agent.dispose()
  } finally {
    await rt.dispose()
  }
  return generationLogPath(persistenceRoot, cwd, SessionId(sessionId), SESSION_FORMAT_VERSION, 'zstd')
}

function makeStartOpts(sessionId: string, cwd: string, providerSessionId?: string): BackendStartOptions {
  return {
    sessionId,
    projectPath: cwd,
    cwd,
    providerSessionId,
    config: { provider: 'mock', model: 'mock-1' },
    permissionMode: 'default',
    abortController: new AbortController(),
  }
}

describe('DeepseekBackend + NativeDshMirror Track 4 edge cases', () => {
  const cleanupRoots: string[] = []
  const backends: DeepseekBackend[] = []
  const extraRuntimes: DeepseekRuntime[] = []

  afterEach(async () => {
    registerNativeDshPathResolver(undefined)
    registerNativeCodexProjectResolver(undefined)
    clearNativeDshWritebackDeferred('superone-edge')
    vi.unstubAllEnvs()
    while (backends.length) await backends.pop()?.close().catch(() => undefined)
    if (runtimeRef.current) {
      await runtimeRef.current.dispose().catch(() => undefined)
      runtimeRef.current = null
    }
    while (extraRuntimes.length) await extraRuntimes.pop()?.dispose().catch(() => undefined)
    await Promise.all(cleanupRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('saves a new group member and exports both turns through immediate idle release', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-dsh-group-new-'))
    cleanupRoots.push(root)
    tempUserDataRef.current = join(root, 'userdata')
    const localRoot = join(tempUserDataRef.current, 'deepseek-sessions')
    const home = join(root, '.dsh')
    const project = join(root, 'Project')
    vi.stubEnv('DSH_HOME', home)
    await Promise.all([mkdir(home), mkdir(project)])
    const db = new Database(':memory:')
    try {
      runDatabaseMigrations(db)
      db.prepare('INSERT INTO projects (id, path, name, added_at) VALUES (?, ?, ?, ?)').run('project-1', project, 'Group Project', new Date().toISOString())
      getDbMock.mockReturnValue(db)
      const handlers = new Map<string, (event: never, input: ProjectGroupInput) => Promise<ProjectGroupSummary>>()
      registerProjectGroupsIpc({ handle: (channel, listener) => { handlers.set(channel, listener) } }, {} as never, {} as never)
      const saved = await handlers.get(PROJECT_GROUP_CHANNELS.save)!(undefined as never, {
        projectPath: project, name: 'Research', members: [{ kind: 'new', harnessId: 'dsh' }],
      })
      const sessionId = saved.members[0]!.sessionId
      const nativeId = SessionId(newNativeDshSessionId(sessionId))
      const nativeLog = generationLogPath(join(home, 'sessions'), project, nativeId, SESSION_FORMAT_VERSION, 'zstd')
      expect(new ProjectGroupStore(() => db).externalPath(sessionId)).toBe(nativeLog)
      await expect(readFile(nativeLog)).rejects.toMatchObject({ code: 'ENOENT' })

      const rt = await DeepseekRuntime.create({ ...TEST_PRESET_OPTIONS, persona: 'test', persistenceRoot: localRoot })
      runtimeRef.current = rt
      ;(rt.context as unknown as {
        llm: { registerAdapter(providers: string[], adapter: LlmAdapter): void }
      }).llm.registerAdapter(['mock'], new EchoMarkerAdapter())
      const backend = new DeepseekBackend()
      backends.push(backend)
      await backend.start(makeStartOpts(sessionId, project))
      for (const marker of ['DSH_MARKER_NEW_FIRST', 'DSH_MARKER_NEW_SECOND']) {
        const switched = waitForIdle(backend).then(() => backend.releaseRuntime('idle'))
        await backend.send({ content: marker })
        await switched
        expect(decodeZstdText(await readFile(nativeLog))).toContain(marker)
      }
      const events = decodeZstdEvents(await readFile(nativeLog))
      for (const marker of ['DSH_MARKER_NEW_FIRST', 'DSH_MARKER_NEW_SECOND']) {
        expect(events.filter((event) => event.type === 'user/message' && JSON.stringify(event).includes(marker))).toHaveLength(1)
        expect(events.filter((event) => event.type === 'assistant/message' && JSON.stringify(event).includes(`ACK:${marker}`))).toHaveLength(1)
      }

      await handlers.get(PROJECT_GROUP_CHANNELS.save)!(undefined as never, {
        id: saved.id, projectPath: project, name: 'Research', members: [{ kind: 'existing', sessionId }],
      })
      const workspace = JSON.parse(await readFile(join(home, 'storages', 'workspace.json'), 'utf8'))
      expect(workspace.global.workspaceIds).toHaveLength(1)
      expect(Object.values(workspace.tables.workspaces)).toEqual([
        expect.objectContaining({ path: project, title: 'Group Project', sessionIds: [nativeId] }),
      ])
    } finally { db.close() }
  }, 30_000)

  it('preserves a new local session when the native home is missing, leased or independently created', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-dsh-first-collision-'))
    cleanupRoots.push(root)
    const project = join(root, 'project')
    const home = join(root, '.dsh')
    const local = join(root, 'superone-sessions')
    const id = SessionId('session-collision')
    vi.stubEnv('DSH_HOME', home)
    await mkdir(project)
    const localLog = await seedRealDshLog(local, project, id, 'DSH_MARKER_COLLISION_LOCAL')
    const nativeLog = nativeDshExportPath(project, id)
    const mirror = new NativeDshMirror(local, project, id, nativeLog, { publishNew: true })
    await mirror.writeBack()
    await expect(readFile(nativeLog)).rejects.toMatchObject({ code: 'ENOENT' })
    await mkdir(home)
    const lease = await SessionWriteLease.acquire(dirname(nativeLog), id)
    try {
      await mirror.writeBack()
      await expect(readFile(nativeLog)).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { await lease.release() }
    await seedRealDshLog(join(home, 'sessions'), project, id, 'DSH_MARKER_COLLISION_NATIVE')
    const external = await readFile(nativeLog)
    await expect(mirror.refresh()).rejects.toThrow('Both copies')
    await mirror.writeBack()
    expect(await readFile(nativeLog)).toEqual(external)
    expect(decodeZstdText(await readFile(localLog))).toContain('DSH_MARKER_COLLISION_LOCAL')
  }, 30_000)

  it('writes back two consecutive turns exactly once each even when releaseRuntime runs immediately on turn 2 idle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-dsh-backend-'))
    cleanupRoots.push(root)
    tempUserDataRef.current = join(root, 'userdata')
    const localRoot = join(tempUserDataRef.current, 'deepseek-sessions')
    const projectDir = join(root, 'Project')
    const externalDir = join(root, 'external-copy')
    await mkdir(projectDir, { recursive: true })

    const dshSessionId = SessionId('dsh-two-turns-1')
    const nativeLog = await seedRealDshLog(externalDir, projectDir, dshSessionId, 'DSH_MARKER_SEED')

    const rt = await DeepseekRuntime.create({ ...TEST_PRESET_OPTIONS, persona: 'test', persistenceRoot: localRoot })
    runtimeRef.current = rt
    ;(rt.context as unknown as {
      llm: { registerAdapter(providers: string[], adapter: LlmAdapter): void }
    }).llm.registerAdapter(['mock'], new EchoMarkerAdapter())

    const links = new Map<string, string>([['superone-s1', nativeLog]])
    registerNativeDshPathResolver((sid) => links.get(sid))

    const backend = new DeepseekBackend()
    backends.push(backend)
    await backend.start(makeStartOpts('superone-s1', projectDir, dshSessionId))

    // Turn 1
    const idle1 = waitForIdle(backend)
    await backend.send({ content: 'First round DSH_MARKER_ROUND_1' })
    await idle1

    // Turn 2 followed immediately (0ms) by releaseRuntime('idle') simulating session switch
    const idle2 = new Promise<void>((resolve) => {
      const unsub = backend.onEvent((event) => {
        if (event.type === 'status_change' && event.status === 'idle') {
          unsub()
          void backend.releaseRuntime('idle').then(resolve)
        }
      })
    })
    await backend.send({ content: 'Second round DSH_MARKER_ROUND_2' })
    await idle2

    const events = decodeZstdEvents(await readFile(nativeLog))
    const userMessages = events.filter((e) => e.type === 'user/message').map((e) => JSON.stringify(e))
    const assistantMessages = events.filter((e) => e.type === 'assistant/message').map((e) => JSON.stringify(e))
    expect(userMessages.filter((m) => m.includes('First round DSH_MARKER_ROUND_1'))).toHaveLength(1)
    expect(assistantMessages.filter((m) => m.includes('ACK:DSH_MARKER_ROUND_1'))).toHaveLength(1)
    expect(userMessages.filter((m) => m.includes('Second round DSH_MARKER_ROUND_2'))).toHaveLength(1)
    expect(assistantMessages.filter((m) => m.includes('ACK:DSH_MARKER_ROUND_2'))).toHaveLength(1)
  })

  it('defers writeback while external lease is held, preserves copy on diverging link change, and adopts identical relinked copy', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-dsh-edges-'))
    cleanupRoots.push(root)
    tempUserDataRef.current = join(root, 'userdata')
    const localRoot = join(tempUserDataRef.current, 'deepseek-sessions')
    const projectDir = join(root, 'Project')
    const copyADir = join(root, 'copy-a')
    const copyBDir = join(root, 'copy-b')
    const copyCDir = join(root, 'copy-c')
    await mkdir(projectDir, { recursive: true })

    const dshSessionId = SessionId('dsh-edges-1')
    const copyA = await seedRealDshLog(copyADir, projectDir, dshSessionId, 'DSH_MARKER_BASE_A')
    const copyC = await seedRealDshLog(copyCDir, projectDir, dshSessionId, 'DSH_MARKER_DIVERGENT_C')

    const rt = await DeepseekRuntime.create({ ...TEST_PRESET_OPTIONS, persona: 'test', persistenceRoot: localRoot })
    runtimeRef.current = rt
    ;(rt.context as unknown as {
      llm: { registerAdapter(providers: string[], adapter: LlmAdapter): void }
    }).llm.registerAdapter(['mock'], new EchoMarkerAdapter())

    const links = new Map<string, string>([['superone-edge', copyA]])
    registerNativeDshPathResolver((sid) => links.get(sid))

    const backend = new DeepseekBackend()
    backends.push(backend)
    await backend.start(makeStartOpts('superone-edge', projectDir, dshSessionId))

    // 1. Write-lock contention on copyA during turn 1
    const beforeLockBytes = await readFile(copyA)
    const heldLease = await SessionWriteLease.acquire(dirname(copyA), dshSessionId)
    try {
      const idleLocked = waitForIdle(backend)
      await backend.send({ content: 'Locked round DSH_MARKER_LOCKED_1' })
      await idleLocked
      await backend.releaseRuntime('idle')
      expect(await readFile(copyA)).toEqual(beforeLockBytes)
      // The waiting turn is a status, not an error: the pane says so and clears it.
      await vi.waitFor(() => expect(isNativeDshWritebackDeferred('superone-edge')).toBe(true))
    } finally {
      await heldLease.release()
    }

    // Resume and run turn 2 after lease released -> both turns sync to copyA
    await backend.send({ content: 'Unlocked round DSH_MARKER_UNLOCKED_2' })
    await waitForIdle(backend)
    await backend.releaseRuntime('idle')
    await vi.waitFor(() => expect(isNativeDshWritebackDeferred('superone-edge')).toBe(false))
    const copyAText = decodeZstdText(await readFile(copyA))
    expect(copyAText).toContain('DSH_MARKER_LOCKED_1')
    expect(copyAText).toContain('DSH_MARKER_UNLOCKED_2')

    // 2. External link switches to identical copyB -> adopts copyB and writes only to copyB
    const copyB = generationLogPath(copyBDir, projectDir, dshSessionId, SESSION_FORMAT_VERSION, 'zstd')
    await mkdir(dirname(copyB), { recursive: true })
    await copyFile(copyA, copyB)
    const copyABeforeRelink = await readFile(copyA)

    links.set('superone-edge', copyB)
    const idleRelink = waitForIdle(backend)
    await backend.send({ content: 'Relinked identical DSH_MARKER_RELINK_B' })
    await idleRelink
    await backend.releaseRuntime('idle')

    expect(await readFile(copyA)).toEqual(copyABeforeRelink)
    expect(decodeZstdText(await readFile(copyB))).toContain('DSH_MARKER_RELINK_B')

    // 3. External link switches to divergent copyC -> preserves both copyC and local without overwriting
    const copyCBefore = await readFile(copyC)
    const localLog = generationLogPath(localRoot, projectDir, dshSessionId, SESSION_FORMAT_VERSION, 'zstd')
    links.set('superone-edge', copyC)
    const idleDivergent = waitForIdle(backend)
    await backend.send({ content: 'Local after divergent link DSH_MARKER_LOCAL_ONLY' })
    await idleDivergent
    await backend.releaseRuntime('idle')

    expect(await readFile(copyC)).toEqual(copyCBefore)
    const localText = decodeZstdText(await readFile(localLog))
    expect(localText).toContain('DSH_MARKER_LOCAL_ONLY')
    expect(decodeZstdText(await readFile(copyC))).toContain('DSH_MARKER_DIVERGENT_C')
  }, 30_000)
})
