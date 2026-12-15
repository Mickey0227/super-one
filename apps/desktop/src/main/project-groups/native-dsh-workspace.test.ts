import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { syncDshWorkspace } from './native-dsh-workspace'

vi.mock('../logger', () => ({ default: { warn: vi.fn() } }))

let home: string
let file: string
const project = 'D:\\Work\\Project'

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'superone-dsh-workspace-'))
  file = join(home, 'storages', 'workspace.json')
  await mkdir(dirname(file))
})
afterEach(async () => { await rm(home, { recursive: true, force: true }) })

it('keeps existing order and unknown fields, appending new project and session IDs only once', async () => {
  const original = {
    unit: { name: 'workspace', version: 2, extra: true },
    global: { initialized: true, workspaceIds: ['old-b', 'old-a'], defaultWorkspaceId: 'old-a', custom: { sort: 'recent' } },
    tables: {
      extra: { entry: true },
      workspaces: {
        'old-a': { path: 'D:\\other-one', title: 'First', sessionIds: ['session-preserved'], createdAt: 100, updatedAt: 100 },
        'old-b': { path: 'D:\\other-two', title: 'Second', sessionIds: [], createdAt: 110, updatedAt: 110, notes: 'keep' },
      },
    },
    revision: 9,
  }
  await writeFile(file, JSON.stringify(original))
  expect(await Promise.all([
    syncDshWorkspace(home, project, 'Group Project'),
    syncDshWorkspace(home, 'd:/work/PROJECT/', 'Alternate title', 'session-added'),
    syncDshWorkspace(home, project, 'Again', 'session-added'),
  ])).toEqual([true, true, true])
  const bytes = await readFile(file, 'utf8')
  const index = JSON.parse(bytes)
  const ids: string[] = index.global.workspaceIds
  expect(ids).toHaveLength(3)
  expect(ids.slice(0, 2)).toEqual(original.global.workspaceIds)
  expect(index).toMatchObject({ unit: original.unit, global: { ...original.global, workspaceIds: ids }, tables: original.tables, revision: 9 })
  expect(index.tables.workspaces[ids[2]!]).toMatchObject({
    path: project, title: 'Group Project', sessionIds: ['session-added'], createdAt: expect.any(Number), updatedAt: expect.any(Number),
  })
  await expect(syncDshWorkspace(home, project, 'Again', 'session-added')).resolves.toBe(true)
  expect(await readFile(file, 'utf8')).toBe(bytes)
})

it('initializes an SDK-compatible workspace index under an existing DSH home', async () => {
  await expect(syncDshWorkspace(home, project, 'Project')).resolves.toBe(true)
  const index = JSON.parse(await readFile(file, 'utf8'))
  const id = index.global.defaultWorkspaceId
  expect(index.global.initialized).toBe(true)
  expect(index.global.workspaceIds).toEqual([id])
  expect(index.tables.workspaces[id]).toMatchObject({ path: project, sessionIds: [], createdAt: expect.any(String) })
})

it('preserves native history bootstrap when a sessions tree predates the index', async () => {
  await mkdir(join(home, 'sessions'))
  await expect(syncDshWorkspace(home, project, 'Project')).resolves.toBe(true)
  const index = JSON.parse(await readFile(file, 'utf8'))
  expect(index.global).toMatchObject({ initialized: false, workspaceIds: [expect.any(String)] })
})

it.each([
  ['malformed JSON', '{"unit":'],
  ['old version', '{"unit":{"name":"workspace","version":1},"global":{},"tables":{}}'],
  ['invalid v2 structure', '{"unit":{"name":"workspace","version":2},"global":{},"tables":{}}'],
  ['native mutation in progress', '{"unit":{"name":"workspace","version":2},"global":{"initialized":true,"workspaceIds":[],"pendingMutation":{"operation":"create","workspaceId":"pending"}},"tables":{"workspaces":{}}}'],
])('preserves the original bytes for %s', async (_description, original) => {
  await writeFile(file, original)
  await expect(syncDshWorkspace(home, project, 'Project', 'session-added')).resolves.toBe(false)
  expect(await readFile(file, 'utf8')).toBe(original)
})
