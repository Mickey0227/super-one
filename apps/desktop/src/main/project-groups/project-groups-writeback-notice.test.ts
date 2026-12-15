import Database from 'better-sqlite3'
import { PROJECT_GROUP_CHANNELS, type ProjectGroupInput, type ProjectGroupSummary } from '@superone/shared/project-groups'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { getDb, windows } = vi.hoisted(() => ({
  getDb: vi.fn<() => Database.Database>(),
  windows: [] as {
    isDestroyed: () => boolean
    webContents: { send: (channel: string, payload: unknown) => void; isDestroyed: () => boolean }
  }[],
}))

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => windows } }))
vi.mock('../db/database', () => ({ getDb }))
vi.mock('../harness/service', () => ({ getHarnessManager: () => ({ get: () => ({ enabled: true }) }) }))
vi.mock('../session/session-list-watch', () => ({ notifySessionList: vi.fn(), watchSessionList: vi.fn() }))
vi.mock('../logger', () => ({ default: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() } }))
// The group save path mirrors itself into Codex; keep it off the real app-server.
vi.mock('../codex/app-server-connection', async (original) => ({
  ...await original<typeof import('../codex/app-server-connection')>(),
  createAppServerConnection: vi.fn(async () => ({
    connection: { request: vi.fn(async () => { throw new Error('codex unavailable in tests') }) },
    close: vi.fn(async () => {}),
  })),
}))

import { runDatabaseMigrations } from '../db/database-migrations'
import { registerNativeCodexProjectResolver } from './native-codex-projects'
import { registerNativeDshPathResolver } from './native-dsh-link'
import { clearNativeDshWritebackDeferred, markNativeDshWritebackDeferred } from './native-dsh-writeback-status'
import { registerProjectGroupsIpc } from './project-groups-ipc'

type Handler = (event: never, ...args: never[]) => unknown
let db: Database.Database
let handlers: Map<string, Handler>
let send: ReturnType<typeof vi.fn>

beforeEach(() => {
  db = new Database(':memory:')
  runDatabaseMigrations(db)
  getDb.mockReturnValue(db)
  handlers = new Map()
  send = vi.fn()
  windows.splice(0, windows.length, { isDestroyed: () => false, webContents: { send, isDestroyed: () => false } })
  registerProjectGroupsIpc(
    { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) } },
    {} as never,
    {} as never,
  )
})
afterEach(() => {
  registerNativeCodexProjectResolver(undefined)
  registerNativeDshPathResolver(undefined)
  clearNativeDshWritebackDeferred('session-a')
  clearNativeDshWritebackDeferred('session-b')
  windows.splice(0)
  db.close()
})

const call = <T>(channel: string, ...args: unknown[]): T =>
  (handlers.get(channel) as unknown as (event: unknown, ...rest: unknown[]) => T)(undefined, ...args)

function seed(path: string): void {
  db.prepare('INSERT INTO projects (id, path, name, added_at) VALUES (?, ?, ?, ?)').run(path, path, 'Project', new Date().toISOString())
  const insert = db.prepare(`INSERT INTO sessions (id, project_id, title, created_at, provider_id)
    VALUES (?, ?, ?, ?, ?)`)
  const created = new Date().toISOString()
  insert.run('session-a', path, 'Codex', created, 'codex')
  insert.run('session-b', path, 'DeepSeek', created, 'dsh')
}

const saveGroup = (members: ProjectGroupInput['members'] = [
  { kind: 'existing', sessionId: 'session-a' },
  { kind: 'existing', sessionId: 'session-b' },
]) => call<Promise<ProjectGroupSummary>>(PROJECT_GROUP_CHANNELS.save, { projectPath: '/project', name: 'Review', members })

it('reports a deferred DSH writeback and refreshes the pane when the session catches up', async () => {
  seed('/project')
  const summary = await saveGroup()
  const member = summary.members.find(({ sessionId }) => sessionId === 'session-b')!
  expect(summary.deferredWriteback).toEqual([])
  send.mockClear()

  markNativeDshWritebackDeferred('session-b')
  expect(send).toHaveBeenCalledWith(PROJECT_GROUP_CHANNELS.changed, '/project', summary.id)
  const waiting = call<{ summary: ProjectGroupSummary } | null>(PROJECT_GROUP_CHANNELS.get, summary.id)
  expect(waiting?.summary.deferredWriteback).toEqual([member.id])

  send.mockClear()
  clearNativeDshWritebackDeferred('session-b')
  expect(send).toHaveBeenCalledWith(PROJECT_GROUP_CHANNELS.changed, '/project', summary.id)
  expect(call<{ summary: ProjectGroupSummary } | null>(PROJECT_GROUP_CHANNELS.get, summary.id)?.summary.deferredWriteback).toEqual([])

  // A session outside every group, or a repeat clear, stays quiet.
  send.mockClear()
  markNativeDshWritebackDeferred('session-elsewhere')
  clearNativeDshWritebackDeferred('session-b')
  expect(send).not.toHaveBeenCalled()
  clearNativeDshWritebackDeferred('session-elsewhere')
})
