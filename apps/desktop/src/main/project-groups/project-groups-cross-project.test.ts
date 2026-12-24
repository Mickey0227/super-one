import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PROJECT_GROUP_CHANNELS as channels, type ProjectGroupInput, type ProjectGroupSummary, type ProjectGroupsAPI } from '@superone/shared/project-groups'

const { nativeRequest, getDb, send, watchSessionList, syncCodexNativeProject, syncDshWorkspace } = vi.hoisted(() => ({
  nativeRequest: vi.fn(), getDb: vi.fn<() => Database.Database>(), send: vi.fn(), watchSessionList: vi.fn(),
  syncCodexNativeProject: vi.fn(), syncDshWorkspace: vi.fn(),
}))
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [{
  isDestroyed: () => false, webContents: { send, isDestroyed: () => false },
}] } }))
vi.mock('../db/database', () => ({ getDb }))
vi.mock('../harness/service', () => ({ getHarnessManager: () => ({ get: () => ({ enabled: true }) }) }))
vi.mock('../session/session-list-watch', () => ({
  notifySessionList: (...args: unknown[]) => watchSessionList.mock.calls.at(-1)?.[0](...args),
  notifyProjectList: vi.fn(), notifySessionsDeleted: vi.fn(), watchSessionList,
}))
vi.mock('./native-codex-projects', () => ({ registerNativeCodexProjectResolver: vi.fn(), openNativeCodexConnection: async () => ({ connection: { request: nativeRequest }, close: async () => {} }), syncCodexNativeProject }))
vi.mock('./native-dsh-workspace', () => ({ dshHomeOfSession: vi.fn(), nativeDshHome: vi.fn(), syncDshWorkspace }))
vi.mock('../logger', () => ({ default: { warn: vi.fn(), debug: vi.fn(), info: vi.fn(), error: vi.fn() } }))

import { runDatabaseMigrations } from '../db/database-migrations'
import { deleteSession, deleteSessionsOlderThan } from '../db/db-sessions'
import { createNativeProjectGroupSessions } from './native-sessions'
import { registerProjectGroupsIpc } from './project-groups-ipc'
import { registerNativeDshPathResolver } from './native-dsh-link'

let db: Database.Database
const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
const call = <T>(channel: string, ...args: unknown[]): T => handlers.get(channel)!(undefined, ...args) as T
const save = (path: string, ids: string[]) => call<Promise<ProjectGroupSummary>>(channels.save, {
  projectPath: path, name: 'Team', members: ids.map(sessionId => ({ kind: 'existing', sessionId })),
} satisfies ProjectGroupInput)

beforeEach(() => {
  vi.clearAllMocks()
  handlers.clear()
  db = new Database(':memory:')
  runDatabaseMigrations(db)
  getDb.mockReturnValue(db)
  const now = '2026-01-01T00:00:00Z'
  for (const [path, name] of [['/project', 'Current'], ['/other', 'Other Project'], ['/unnamed', '']]) {
    db.prepare('INSERT INTO projects (id, path, name, added_at) VALUES (?, ?, ?, ?)').run(path, path, name, now)
  }
  for (const [id, path, provider, last, created] of [
    ['local-old', '/project', 'claude', '2026-01-01', '2026-01-01'],
    ['local-new', '/project', 'codex', '2026-01-02', '2026-01-02'],
    ['foreign-old', '/other', 'claude', '2026-01-03', '2026-01-03'],
    ['foreign-new', '/other', 'codex', '2026-01-03', '2026-01-04'],
    ['foreign-dsh', '/other', 'dsh', '2026-01-01', '2026-01-01'],
    ['fallback', '/unnamed', 'claude', '2026-01-01', '2026-01-01'],
  ]) db.prepare(`INSERT INTO sessions (id, project_id, title, provider_id, created_at, last_user_message_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, path, id, provider, created, last)
  registerProjectGroupsIpc({ handle: (channel, handler) => {
    handlers.set(channel, handler as unknown as (event: unknown, ...args: unknown[]) => unknown)
  } }, {} as never, createNativeProjectGroupSessions())
})
afterEach(() => { registerNativeDshPathResolver(undefined); db.close() })

it('imports a Codex Desktop thread from a previously unregistered folder only on save', async () => {
  const cwd = resolve('blender test')
  const thread = { id: 'blender-thread', cwd, name: 'Lighting' }
  nativeRequest.mockImplementation(async (method: string) => method === 'thread/list'
    ? { data: [thread, { id: 'local', cwd: '/project' }] } : { thread })
  const discover = (scope: string) => call<ReturnType<ProjectGroupsAPI['discover']>>(channels.discover, '/project', 'codex', scope)
  expect((await discover('current')).map(row => row.id)).toEqual(['local'])
  expect((await discover('all')).map(row => row.id)).toEqual(['local', thread.id])
  expect(db.prepare('SELECT id FROM projects WHERE path = ?').get(cwd)).toBeUndefined()
  const submit = (projectPath: string) => call<Promise<ProjectGroupSummary>>(channels.save, {
    projectPath: '/project', name: 'Team', members: [{ kind: 'native', harnessId: 'codex', candidateId: thread.id, projectPath }],
  } satisfies ProjectGroupInput)
  await expect(submit(resolve('wrong'))).rejects.toThrow(/no longer available/)
  const group = await submit(cwd)
  expect(group.projectPath).toBe('/project')
  expect(group.members[0]).toMatchObject({ projectPath: cwd, projectName: 'blender test' })
  expect(db.prepare('SELECT provider_session_id FROM sessions WHERE id = ?').get(group.members[0]!.sessionId))
    .toEqual({ provider_session_id: thread.id })
  expect((await submit(cwd)).members[0]?.sessionId).toBe(group.members[0]?.sessionId)
  expect(syncCodexNativeProject).not.toHaveBeenCalled()
})

it('offers all local visible sessions with the current project first and stable recency order', () => {
  const options = call<Awaited<ReturnType<ProjectGroupsAPI['options']>>>(channels.options, '/project')
  expect(options.sessions.map(row => row.sessionId).slice(0, 4)).toEqual(['local-new', 'local-old', 'foreign-new', 'foreign-old'])
  expect(options.sessions.find(row => row.sessionId === 'foreign-new')).toEqual({
    sessionId: 'foreign-new', title: 'foreign-new', harnessId: 'codex', projectPath: '/other', projectName: 'Other Project',
  })
  expect(options.sessions.find(row => row.sessionId === 'fallback')?.projectName).toBe('unnamed')
  expect(() => call(channels.options, '/missing')).toThrow('Local project not found')
})

it('saves foreign members without moving their sessions or mirroring them into the current native project', async () => {
  const group = await save('/project', ['foreign-new', 'foreign-dsh'])
  expect(group.members.map(member => member.projectPath)).toEqual(['/other', '/other'])
  expect(group.members.map(member => member.projectName)).toEqual(['Other Project', 'Other Project'])
  expect(db.prepare("SELECT DISTINCT project_id FROM sessions WHERE id IN ('foreign-new', 'foreign-dsh')").all()).toEqual([{ project_id: '/other' }])
  expect(syncCodexNativeProject).not.toHaveBeenCalled()
  expect(syncDshWorkspace).not.toHaveBeenCalled()
})

it.each(['hidden-project', 'bot-project', 'hidden-session', 'bot-session', 'remote-session'])(
  'does not offer or admit %s', async (reason) => {
    if (reason === 'hidden-project') db.prepare('UPDATE projects SET hidden_at = ? WHERE id = ?').run('now', '/other')
    if (reason === 'bot-project' || reason === 'bot-session') {
      db.prepare("INSERT INTO bots (id, slug, name, spec_json, created_at, updated_at) VALUES ('bot', 'bot', 'Bot', '{}', 'now', 'now')").run()
      if (reason === 'bot-project') db.exec("UPDATE projects SET owner_bot_id = 'bot' WHERE id = '/other'")
      else db.exec("UPDATE sessions SET bot_id = 'bot' WHERE id = 'foreign-old'")
    }
    if (reason === 'hidden-session') db.exec("UPDATE sessions SET is_hidden = 1 WHERE id = 'foreign-old'")
    if (reason === 'remote-session') db.exec("UPDATE sessions SET remote_controller_json = '{}' WHERE id = 'foreign-old'")
    const options = call<Awaited<ReturnType<ProjectGroupsAPI['options']>>>(channels.options, '/project')
    expect(options.sessions.some(row => row.sessionId === 'foreign-old')).toBe(false)
    await expect(save('/project', ['foreign-old'])).rejects.toThrow('visible local project')
    expect(db.prepare('SELECT id FROM project_groups').all()).toEqual([])
  },
)

it.each(['single', 'bulk'])('refreshes borrowing groups after their last source membership cascades away (%s)', async mode => {
  const borrowing = await save('/project', mode === 'single' ? ['foreign-old'] : ['foreign-old', 'foreign-new'])
  await save('/project', ['local-old'])
  send.mockClear()
  if (mode === 'single') deleteSession('foreign-old')
  else deleteSessionsOlderThan('/other', '2027-01-01')
  expect(db.prepare('SELECT id FROM project_group_members WHERE group_id = ?').all(borrowing.id)).toEqual([])
  expect(send.mock.calls).toEqual([[channels.changed, '/project', borrowing.id]])
})

it('refreshes local and borrowing groups once when a source session is renamed', async () => {
  const local = await save('/other', ['foreign-old'])
  const borrowing = await save('/project', ['foreign-old', 'foreign-new'])
  const unrelated = await save('/project', ['local-old'])
  send.mockClear()
  db.exec("UPDATE sessions SET title = 'Renamed' WHERE id = 'foreign-old'")
  const watcher = watchSessionList.mock.calls.at(-1)![0] as (path: string) => void
  watcher('/other')
  expect(send.mock.calls).toHaveLength(2)
  expect(send).toHaveBeenCalledWith(channels.changed, '/other', local.id)
  expect(send).toHaveBeenCalledWith(channels.changed, '/project', borrowing.id)
  expect(send).not.toHaveBeenCalledWith(channels.changed, '/project', unrelated.id)
  const detail = call<ReturnType<ProjectGroupsAPI['get']> extends Promise<infer T> ? T : never>(channels.get, borrowing.id)
  expect(detail?.summary.members[0].sessionTitle).toBe('Renamed')
})
