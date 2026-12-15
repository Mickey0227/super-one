import Database from 'better-sqlite3'
import { PROJECT_GROUP_CHANNELS, type ProjectGroupInput, type ProjectGroupSummary } from '@superone/shared/project-groups'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { getDb, open, warn } = vi.hoisted(() => ({
  getDb: vi.fn<() => Database.Database>(),
  open: vi.fn(),
  warn: vi.fn(),
}))

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../db/database', () => ({ getDb }))
vi.mock('../harness/service', () => ({ getHarnessManager: () => ({ get: () => ({ enabled: true }) }) }))
vi.mock('../session/session-list-watch', () => ({ notifySessionList: vi.fn(), watchSessionList: vi.fn() }))
vi.mock('../logger', () => ({ default: { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() } }))
vi.mock('../codex/app-server-connection', async (original) => ({
  ...await original<typeof import('../codex/app-server-connection')>(),
  createAppServerConnection: open,
}))

import { JsonRpcError } from '../codex/app-server-connection'
import { createCodexSession } from '../codex/codex-session'
import { resolveThread } from '../codex/codex-turn'
import { runDatabaseMigrations } from '../db/database-migrations'
import { ensureCodexNativeProject, flushNativeCodexThreadProject, registerNativeCodexProjectResolver, syncCodexNativeProject } from './native-codex-projects'
import { registerNativeDshPathResolver } from './native-dsh-link'
import { registerProjectGroupsIpc } from './project-groups-ipc'

const limit = { timeoutMs: 5_000 }
const profile = {
  permissionPreset: 'default',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  sandboxMode: 'workspace-write',
  networkAccessEnabled: false,
} as const
let db: Database.Database

beforeEach(() => {
  db = new Database(':memory:')
  runDatabaseMigrations(db)
  getDb.mockReturnValue(db)
  open.mockReset()
  warn.mockClear()
})
afterEach(() => {
  registerNativeCodexProjectResolver(undefined)
  registerNativeDshPathResolver(undefined)
  db.close()
})

function saveGroup(projectPath: string) {
  db.prepare('INSERT INTO projects (id, path, name, added_at) VALUES (?, ?, ?, ?)').run(projectPath, projectPath, 'Project', new Date().toISOString())
  const handlers = new Map<string, (event: never, input: ProjectGroupInput) => Promise<ProjectGroupSummary>>()
  registerProjectGroupsIpc({ handle: (channel, handler) => { handlers.set(channel, handler) } }, {} as never, {} as never)
  return handlers.get(PROJECT_GROUP_CHANNELS.save)!(undefined as never, {
    projectPath, name: 'Review', members: [{ kind: 'new', harnessId: 'codex' }],
  })
}

const signedIn = { account: { type: 'chatgpt' } }

it('reuses a project root on a later page after Windows path normalization', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(signedIn)
    .mockResolvedValueOnce({ data: [{ id: 'other', roots: [{ path: 'D:/something' }] }], nextCursor: 'page-two' })
    .mockResolvedValueOnce({ data: [{ id: 'existing', roots: [{ path: 'd:/work/PROJECT/' }] }] })
  await expect(ensureCodexNativeProject({ request }, 'D:\\Work\\Project', 'Project')).resolves.toBe('existing')
  expect(request.mock.calls).toEqual([
    ['account/read', { refreshToken: false }, limit],
    ['project/list', { limit: 100 }, limit],
    ['project/list', { limit: 100, cursor: 'page-two' }, limit],
  ])
})

it('creates the project root without the verbatim prefix and keeps one idempotency key', async () => {
  const request = vi.fn(async (method: string) => {
    if (method === 'account/read') return signedIn
    if (method === 'project/list') return { data: [] }
    return { project: { id: 'created' } }
  })
  await expect(ensureCodexNativeProject({ request }, '\\\\?\\D:\\Work\\Verbatim', 'Project')).resolves.toBe('created')
  const created = request.mock.calls.find(([method]) => method === 'project/create')
  expect(created?.[1]).toMatchObject({ roots: [{ path: 'D:\\Work\\Verbatim' }] })
  const plain = vi.fn(request)
  await ensureCodexNativeProject({ request: plain }, 'd:/work/verbatim/', 'Project')
  expect(plain.mock.calls.find(([method]) => method === 'project/create')?.[1]?.idempotencyKey).toBe(created?.[1]?.idempotencyKey)
})

it('repairs a legacy verbatim root through project/update', async () => {
  const request = vi.fn(async (method: string) => {
    if (method === 'account/read') return signedIn
    if (method === 'project/list') return { data: [{ id: 'legacy', roots: [{ path: '\\\\?\\D:\\Work\\Legacy' }] }] }
    return { project: { id: 'legacy' } }
  })
  await expect(ensureCodexNativeProject({ request }, 'D:\\Work\\Legacy', 'Project')).resolves.toBe('legacy')
  expect(request.mock.calls).toEqual([
    ['account/read', { refreshToken: false }, limit],
    ['project/list', { limit: 100 }, limit],
    ['project/update', { projectId: 'legacy', roots: [{ path: 'D:\\Work\\Legacy' }] }, limit],
  ])
})

it('keeps the project when a legacy root repair is refused', async () => {
  const request = vi.fn()
    .mockResolvedValueOnce(signedIn)
    .mockResolvedValueOnce({ data: [{ id: 'legacy', roots: [{ path: '\\\\?\\D:\\Work\\Legacy' }] }] })
    .mockRejectedValueOnce(new JsonRpcError(-32601, 'Method not found'))
  await expect(ensureCodexNativeProject({ request }, 'D:\\Work\\Legacy', 'Project')).resolves.toBe('legacy')
  expect(request.mock.calls.map(([method]) => method)).toEqual(['account/read', 'project/list', 'project/update'])
})

it('coalesces concurrent registrations and uses a stable idempotency key across path spellings', async () => {
  const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
    if (method === 'account/read') return signedIn
    if (method === 'project/list') return { data: [] }
    return { project: { id: 'created-project' } }
  })
  const close = vi.fn(async () => {})
  const connect = vi.fn(async () => ({ connection: { request }, close }))
  const path = 'D:\\Work\\Coalesced'
  expect(await Promise.all([
    syncCodexNativeProject(path, 'Project', connect),
    syncCodexNativeProject('d:/work/Coalesced/', 'Project', connect),
  ])).toEqual(['created-project', 'created-project'])
  expect(connect).toHaveBeenCalledTimes(1)
  expect(close).toHaveBeenCalledTimes(1)
  await syncCodexNativeProject('d:/work/Coalesced/', 'Project', connect)
  const creates = request.mock.calls.filter(([method]) => method === 'project/create')
  expect(creates).toHaveLength(2)
  expect(creates[0]?.[1]).toMatchObject({ name: 'Project', roots: [{ path }], idempotencyKey: expect.any(String) })
  expect(creates[0]?.[1]?.idempotencyKey).toBe(creates[1]?.[1]?.idempotencyKey)
})

it.each(['signed out', 'method unavailable'] as const)('saves the group and starts a thread with registration %s', async (state) => {
  const path = `D:\\Work\\Fallback-${state}`
  const request = vi.fn().mockResolvedValueOnce(state === 'signed out' ? { account: null } : signedIn)
    .mockRejectedValue(new JsonRpcError(-32601, 'Method not found'))
  const close = vi.fn(async () => {})
  open.mockResolvedValue({ connection: { request }, close })
  const saved = await saveGroup(path)
  expect(saved.members).toHaveLength(1)
  const member = createCodexSession(saved.members[0]!.sessionId, path)
  const turn = { request: vi.fn().mockResolvedValue({ thread: { id: 'local-fallback' } }) }
  await expect(resolveThread(turn as never, member, path, path, profile)).resolves.toBe('local-fallback')
  await vi.waitFor(() => expect(warn).toHaveBeenCalled())
  expect(close).toHaveBeenCalled()
  expect(request.mock.calls.map(([method]) => method)).toEqual(state === 'signed out' ? ['account/read'] : ['account/read', 'project/list'])
  expect(turn.request).toHaveBeenCalledExactlyOnceWith('thread/start', expect.not.objectContaining({ projectId: expect.anything() }))
})

it('attaches the new thread through metadata during an in-flight registration, then uses projectId for new threads', async () => {
  const path = 'D:\\Work\\DelayedProject'
  let finishProject!: (value: { project: { id: string } }) => void
  const pendingProject = new Promise<{ project: { id: string } }>((resolve) => { finishProject = resolve })
  const request = vi.fn().mockResolvedValueOnce(signedIn).mockResolvedValueOnce({ data: [] }).mockReturnValueOnce(pendingProject)
  open.mockResolvedValue({ connection: { request }, close: vi.fn(async () => {}) })
  const saved = await saveGroup(path)
  const sessionId = saved.members[0]!.sessionId
  const turn = { request: vi.fn().mockResolvedValue({ thread: { id: 'thread-for-project' } }) }
  await expect(resolveThread(turn as never, createCodexSession(sessionId, path), path, path, profile)).resolves.toBe('thread-for-project')
  expect(turn.request).toHaveBeenCalledExactlyOnceWith('thread/start', expect.not.objectContaining({ projectId: expect.anything() }))
  finishProject({ project: { id: 'native-project' } })
  await vi.waitFor(() => expect(turn.request).toHaveBeenCalledWith('thread/metadata/update', {
    threadId: 'thread-for-project', projectId: 'native-project',
  }, limit))

  const following = { request: vi.fn().mockResolvedValue({ thread: { id: 'another-thread' } }) }
  await expect(resolveThread(following as never, createCodexSession(sessionId, path), path, path, profile)).resolves.toBe('another-thread')
  expect(following.request).toHaveBeenCalledExactlyOnceWith('thread/start', expect.objectContaining({ projectId: 'native-project' }))

  const regular = { request: vi.fn().mockResolvedValue({ thread: { id: 'regular-thread' } }) }
  await expect(resolveThread(regular as never, createCodexSession('ungrouped', path), path, path, profile)).resolves.toBe('regular-thread')
  expect(regular.request).toHaveBeenCalledExactlyOnceWith('thread/start', expect.not.objectContaining({ projectId: expect.anything() }))
})

it('falls back after a definitive project parameter rejection and never retries a thread timeout', async () => {
  const path = 'D:\\Work\\RejectedProject'
  const request = vi.fn().mockResolvedValueOnce(signedIn).mockResolvedValueOnce({ data: [{ id: 'stale-project', roots: [{ path }] }] })
  open.mockResolvedValue({ connection: { request }, close: vi.fn(async () => {}) })
  const saved = await saveGroup(path)
  await syncCodexNativeProject(path, 'Project')
  const sessionId = saved.members[0]!.sessionId

  const timedOut = { request: vi.fn().mockRejectedValue(new Error('thread/start timed out')) }
  await expect(resolveThread(timedOut as never, createCodexSession(sessionId, path), path, path, profile)).rejects.toThrow('timed out')
  expect(timedOut.request).toHaveBeenCalledTimes(1)

  request.mockResolvedValueOnce({ account: null })
  const rejected = { request: vi.fn()
    .mockRejectedValueOnce(new JsonRpcError(-32602, 'Invalid projectId'))
    .mockResolvedValueOnce({ thread: { id: 'without-project' } }) }
  await expect(resolveThread(rejected as never, createCodexSession(sessionId, path), path, path, profile)).resolves.toBe('without-project')
  expect(rejected.request).toHaveBeenNthCalledWith(1, 'thread/start', expect.objectContaining({ projectId: 'stale-project' }))
  expect(rejected.request).toHaveBeenNthCalledWith(2, 'thread/start', expect.not.objectContaining({ projectId: expect.anything() }))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
})

it('also falls back when thread/start rejects a deleted projectId with -32600', async () => {
  const path = 'D:\\Work\\MissingProject'
  const request = vi.fn()
    .mockResolvedValueOnce(signedIn)
    .mockResolvedValueOnce({ data: [{ id: 'deleted-project', roots: [{ path }] }] })
  open.mockResolvedValue({ connection: { request }, close: vi.fn(async () => {}) })
  const saved = await saveGroup(path)
  await syncCodexNativeProject(path, 'Project')
  const sessionId = saved.members[0]!.sessionId

  request.mockResolvedValueOnce({ account: null })
  const rejected = { request: vi.fn()
    .mockRejectedValueOnce(new JsonRpcError(-32600, 'project not found: deleted-project'))
    .mockResolvedValueOnce({ thread: { id: 'fallback-32600' } }) }
  await expect(resolveThread(rejected as never, createCodexSession(sessionId, path), path, path, profile)).resolves.toBe('fallback-32600')
  expect(rejected.request).toHaveBeenNthCalledWith(1, 'thread/start', expect.objectContaining({ projectId: 'deleted-project' }))
  expect(rejected.request).toHaveBeenNthCalledWith(2, 'thread/start', expect.not.objectContaining({ projectId: expect.anything() }))
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3))
})

it('retries deferred thread/metadata/update after turn materialization when early attempt hits no rollout found', async () => {
  const path = 'D:\\Work\\UnmaterializedThread'
  const request = vi.fn().mockResolvedValueOnce(signedIn).mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ project: { id: 'native-proj-2' } })
  open.mockResolvedValue({ connection: { request }, close: vi.fn(async () => {}) })
  const saved = await saveGroup(path)
  const sessionId = saved.members[0]!.sessionId

  const turn = {
    request: vi.fn()
      .mockResolvedValueOnce({ thread: { id: 'thread-unmaterialized' } })
      .mockRejectedValueOnce(new JsonRpcError(-32603, 'failed to read thread metadata: invalid thread-store request: no rollout found for thread id thread-unmaterialized'))
      .mockResolvedValueOnce({ thread: { id: 'thread-unmaterialized', projectId: 'native-proj-2' } }),
  }
  await expect(resolveThread(turn as never, createCodexSession(sessionId, path), path, path, profile)).resolves.toBe('thread-unmaterialized')
  await vi.waitFor(() => expect(turn.request).toHaveBeenCalledTimes(2))

  await flushNativeCodexThreadProject(turn as never, 'thread-unmaterialized')
  expect(turn.request).toHaveBeenNthCalledWith(3, 'thread/metadata/update', {
    threadId: 'thread-unmaterialized', projectId: 'native-proj-2',
  }, limit)

  await flushNativeCodexThreadProject(turn as never, 'thread-unmaterialized')
  expect(turn.request).toHaveBeenCalledTimes(3)
})
