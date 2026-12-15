import Database from 'better-sqlite3'
import type { ModelOption } from '@superone/shared/agent-types'
import { PROJECT_GROUP_CHANNELS, type ProjectGroupInput, type ProjectGroupMemberModelPatch, type ProjectGroupMemberModels, type ProjectGroupSummary } from '@superone/shared/project-groups'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { getDb } = vi.hoisted(() => ({ getDb: vi.fn<() => Database.Database>() }))

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }))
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

import { applyDesktopSessionSettings } from '../node-host/desktop-session-mutations'
import { registerNativeCodexProjectResolver } from './native-codex-projects'
import { registerNativeDshPathResolver } from './native-dsh-link'
import { runDatabaseMigrations } from '../db/database-migrations'
import { registerProjectGroupsIpc, type ProjectGroupMemberSettings } from './project-groups-ipc'

const codexModels: ModelOption[] = [
  { id: 'gpt-5.1-codex', name: 'GPT-5.1-Codex', description: 'Coding model', supportedEffortLevels: ['low', 'high'] },
  { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1-Codex-Mini', description: 'Smaller sibling' },
]
const claudeModels: ModelOption[] = [{ id: 'claude-opus-4-8', name: 'Opus 4.8', description: 'Deep reasoning', supportedEffortLevels: ['high'] }]

type Handler = (event: never, ...args: never[]) => unknown
let db: Database.Database
let handlers: Map<string, Handler>

beforeEach(() => {
  db = new Database(':memory:')
  runDatabaseMigrations(db)
  getDb.mockReturnValue(db)
  handlers = new Map()
})
afterEach(() => {
  registerNativeCodexProjectResolver(undefined)
  registerNativeDshPathResolver(undefined)
  db.close()
})

function seed(path: string): void {
  db.prepare('INSERT INTO projects (id, path, name, added_at) VALUES (?, ?, ?, ?)').run(path, path, 'Project', new Date().toISOString())
  const insert = db.prepare(`INSERT INTO sessions (id, project_id, title, created_at, provider_id, selected_model, selected_effort, api_provider_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const created = new Date().toISOString()
  insert.run('session-a', path, 'Codex', created, 'codex', 'gpt-5.1-codex', 'high', null)
  insert.run('session-b', path, 'Claude', created, 'claude', null, null, null)
}

function catalog(listModels: ProjectGroupMemberSettings['listModels'], apply: ProjectGroupMemberSettings['apply'] = vi.fn(async () => {})) {
  registerProjectGroupsIpc(
    { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) } },
    {} as never,
    {} as never,
    { listModels, apply },
  )
}

const call = <T>(channel: string, ...args: unknown[]): T =>
  (handlers.get(channel) as unknown as (event: unknown, ...rest: unknown[]) => T)(undefined, ...args)

async function saveGroup(path: string, members: ProjectGroupInput['members'] = [
  { kind: 'existing', sessionId: 'session-a' },
  { kind: 'existing', sessionId: 'session-b' },
]): Promise<ProjectGroupSummary> {
  return call<Promise<ProjectGroupSummary>>(PROJECT_GROUP_CHANNELS.save, { projectPath: path, name: 'Review', members })
}

const modelsOf = (harnessId: string): ModelOption[] => harnessId === 'codex' ? codexModels : claudeModels

function memberSession(harnessId: string) {
  return {
    lease: { assertMutation: vi.fn() }, snapshot: { harnessId },
    setSelectedSettings: vi.fn(), broadcastSettingsPatch: vi.fn(), setApiProviderId: vi.fn(),
    setPermissionMode: vi.fn(), setSandboxMode: vi.fn(), setAgentPreset: vi.fn(), dispatchBackendCommand: vi.fn(),
  }
}

it('lands a pick in the member session settings the next turn reads', async () => {
  const claude = memberSession('claude')
  await applyDesktopSessionSettings(claude as never, { model: 'claude-opus-4-8', effort: 'high' })
  expect(claude.setSelectedSettings).toHaveBeenCalledWith({ model: 'claude-opus-4-8', effort: 'high' })

  // Codex members mirror their pick into the selection broadcast the runtime reads.
  const codex = memberSession('codex')
  await applyDesktopSessionSettings(codex as never, { model: 'gpt-5.1-codex', effort: 'low' })
  expect(codex.setSelectedSettings).toHaveBeenCalledWith({ model: 'gpt-5.1-codex', effort: 'low' })
  expect(codex.broadcastSettingsPatch).toHaveBeenCalledWith({ selectedCodexModel: 'gpt-5.1-codex', selectedCodexReasoningEffort: 'low' })

  // ACP members clear selectedAcpModeId when effort is reset to default (null).
  const acp = memberSession('acp-antigravity')
  await applyDesktopSessionSettings(acp as never, { model: 'gemini-4-neon', effort: null, mode: null })
  expect(acp.setSelectedSettings).toHaveBeenCalledWith({ model: 'gemini-4-neon', effort: null, mode: null })
})

it('reports each member pick from its own session and lists only that harness catalog', async () => {
  seed('/project')
  const listModels = vi.fn(async (harnessId: string) => modelsOf(harnessId))
  catalog(listModels)
  const saved = await saveGroup('/project')
  const [codex, claude] = saved.members

  const entries = await call<Promise<ProjectGroupMemberModels[]>>(PROJECT_GROUP_CHANNELS.memberModels, saved.id)
  expect(entries).toEqual([
    {
      memberId: codex!.id, harnessId: 'codex', model: 'gpt-5.1-codex', effort: 'high',
      models: [
        { id: 'gpt-5.1-codex', label: 'GPT-5.1-Codex', efforts: ['low', 'high'] },
        { id: 'gpt-5.1-codex-mini', label: 'GPT-5.1-Codex-Mini', efforts: [] },
      ],
    },
    { memberId: claude!.id, harnessId: 'claude', model: null, effort: null, models: [{ id: 'claude-opus-4-8', label: 'Opus 4.8', efforts: ['high'] }] },
  ])
  expect(listModels).toHaveBeenCalledWith('codex', null)
  expect(listModels).toHaveBeenCalledWith('claude', null)
})

it('prefers the live session picks over the stored row', async () => {
  seed('/project')
  const listModels = vi.fn(async (harnessId: string) => modelsOf(harnessId))
  registerProjectGroupsIpc(
    { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) } },
    {} as never,
    {} as never,
    {
      listModels,
      apply: vi.fn(async () => {}),
      // The session has no messages yet, so the row still reads the old pick.
      read: (sessionId) => sessionId === 'session-a' ? { model: 'gpt-5.1-codex-mini', effort: 'low', apiProviderId: 'codex-work' } : null,
    },
  )
  const saved = await saveGroup('/project')
  const entries = await call<Promise<ProjectGroupMemberModels[]>>(PROJECT_GROUP_CHANNELS.memberModels, saved.id)
  expect(entries[0]).toMatchObject({ model: 'gpt-5.1-codex-mini', effort: 'low' })
  expect(entries[1]).toMatchObject({ model: null, effort: null })
  expect(listModels).toHaveBeenCalledWith('codex', 'codex-work')
})

it('keeps a broken harness catalog on its own member', async () => {
  seed('/project')
  const listModels = vi.fn(async (harnessId: string) => {
    if (harnessId === 'claude') throw new Error('Claude is signed out')
    return modelsOf(harnessId)
  })
  catalog(listModels)
  const saved = await saveGroup('/project')
  const entries = await call<Promise<ProjectGroupMemberModels[]>>(PROJECT_GROUP_CHANNELS.memberModels, saved.id)
  expect(entries[0]).toMatchObject({ harnessId: 'codex', model: 'gpt-5.1-codex', models: codexModels.map((model) => expect.objectContaining({ id: model.id })) })
  expect(entries[0]).not.toHaveProperty('error')
  expect(entries[1]).toMatchObject({ harnessId: 'claude', models: [], error: 'Claude is signed out' })
})

it('writes a pick through the member own session settings and echoes it back', async () => {
  seed('/project')
  const apply = vi.fn(async () => {})
  catalog(vi.fn(async (harnessId: string) => modelsOf(harnessId)), apply)
  const saved = await saveGroup('/project')
  const codex = saved.members[0]!

  const picked = await call<Promise<ProjectGroupMemberModels>>(PROJECT_GROUP_CHANNELS.selectMemberModel, saved.id, codex.id, { model: 'gpt-5.1-codex-mini', effort: null })
  expect(apply).toHaveBeenLastCalledWith('session-a', { model: 'gpt-5.1-codex-mini', effort: null })
  expect(picked).toMatchObject({ memberId: codex.id, model: 'gpt-5.1-codex-mini', effort: null })
  expect(picked.models).toHaveLength(2)

  const cleared = await call<Promise<ProjectGroupMemberModels>>(PROJECT_GROUP_CHANNELS.selectMemberModel, saved.id, codex.id, { model: null })
  expect(apply).toHaveBeenLastCalledWith('session-a', { model: null })
  expect(cleared).toMatchObject({ model: null })
})

it('rejects a model or effort the member harness does not offer', async () => {
  seed('/project')
  const apply = vi.fn(async () => {})
  catalog(vi.fn(async (harnessId: string) => modelsOf(harnessId)), apply)
  const saved = await saveGroup('/project')
  const codex = saved.members[0]!

  await expect(call(PROJECT_GROUP_CHANNELS.selectMemberModel, saved.id, codex.id, { model: 'gpt-9' })).rejects.toThrow('That model is not available for this member')
  await expect(call(PROJECT_GROUP_CHANNELS.selectMemberModel, saved.id, codex.id, { model: 'gpt-5.1-codex-mini', effort: 'high' }))
    .rejects.toThrow('That model does not support the selected reasoning effort')
  await expect(call(PROJECT_GROUP_CHANNELS.selectMemberModel, saved.id, codex.id, { model: null, effort: 'high' }))
    .rejects.toThrow('Choose a model before choosing its reasoning effort')
  expect(apply).not.toHaveBeenCalled()
})

it('refuses to switch models while a group turn runs', async () => {
  seed('/project')
  const apply = vi.fn(async () => {})
  catalog(vi.fn(async (harnessId: string) => modelsOf(harnessId)), apply)
  const session = {
    isStreaming: () => false, getPendingInteractions: () => [], lease: { isExternal: false },
    snapshot: { messages: [] }, send: () => new Promise(() => {}), cancel: vi.fn(), interrupt: vi.fn(),
  }
  handlers = new Map()
  registerProjectGroupsIpc(
    { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) } },
    { getSession: () => session, resumeSession: () => session } as never,
    {} as never,
    { listModels: vi.fn(async (harnessId: string) => modelsOf(harnessId)), apply },
  )
  const saved = await saveGroup('/project')
  const codex = saved.members[0]!
  call(PROJECT_GROUP_CHANNELS.post, saved.id, '@Codex please review', ['codex'])

  await expect(call(PROJECT_GROUP_CHANNELS.selectMemberModel, saved.id, codex.id, { model: 'gpt-5.1-codex-mini' }))
    .rejects.toThrow('Wait for the current group turn to finish before switching models')
  expect(apply).not.toHaveBeenCalled()
})

it('reports a member that left the group', async () => {
  seed('/project')
  catalog(vi.fn(async (harnessId: string) => modelsOf(harnessId)))
  const saved = await saveGroup('/project')
  await expect(call(PROJECT_GROUP_CHANNELS.selectMemberModel, saved.id, 'missing', { model: null }))
    .rejects.toThrow('That member is no longer in the project group')
  await expect(call(PROJECT_GROUP_CHANNELS.selectMemberModel, 'missing-group', saved.members[0]!.id, { model: null }))
    .rejects.toThrow('Project group no longer exists')
})
