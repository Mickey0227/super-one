import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import log from '../logger'
import { writeNativeAtomic } from './native-atomic-file'
import { normalizeNativeProjectPath } from './native-session-path'

type Timestamp = number | string
type Workspace = { path: string; title: string; sessionIds: string[]; createdAt: Timestamp; updatedAt: Timestamp; [key: string]: unknown }
type Index = {
  unit: { name: 'workspace'; version: 2 }
  global: { initialized: boolean; workspaceIds: string[]; defaultWorkspaceId?: string; pendingMutation?: unknown }
  tables: { workspaces: Record<string, Workspace> }
}

export function nativeDshHome(): string {
  return process.env.DSH_HOME?.trim() ? resolve(process.env.DSH_HOME.trim()) : join(homedir(), '.dsh')
}

export function dshHomeOfSession(path: string): string | undefined {
  for (let dir = dirname(path); dirname(dir) !== dir; dir = dirname(dir)) {
    if (basename(dir).toLowerCase() === 'sessions') return dirname(dir)
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function timestamp(value: unknown): value is Timestamp {
  return typeof value === 'number' ? Number.isFinite(value) : typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function readIndex(raw: Buffer): Index {
  const value: unknown = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''))
  if (!record(value) || !record(value.unit) || value.unit.name !== 'workspace' || value.unit.version !== 2
    || !record(value.global) || typeof value.global.initialized !== 'boolean' || !strings(value.global.workspaceIds)
    || !record(value.tables) || !record(value.tables.workspaces)
    || !Object.values(value.tables.workspaces).every((workspace) =>
      record(workspace) && typeof workspace.path === 'string' && typeof workspace.title === 'string'
      && strings(workspace.sessionIds) && timestamp(workspace.createdAt) && timestamp(workspace.updatedAt))) {
    throw new Error('Unsupported DSH workspace index')
  }
  return value as Index
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function readFileIfPresent(path: string): Promise<{ bytes: Buffer; mode: number } | undefined> {
  const stat = await statIfPresent(path)
  if (!stat) return undefined
  if (!stat.isFile()) throw new Error('DSH workspace index is not a regular file')
  return { bytes: await readFile(path), mode: stat.mode & 0o777 }
}

async function createIndex(home: string): Promise<Index> {
  const sessions = await statIfPresent(join(home, 'sessions'))
  return {
    unit: { name: 'workspace', version: 2 },
    // A sessions tree can predate this index. Let DSH bootstrap its existing history.
    global: { initialized: !sessions, workspaceIds: [] },
    tables: { workspaces: {} },
  }
}

const pending = new Map<string, Promise<boolean>>()

export function syncDshWorkspace(home: string, path: string, title: string, sessionId?: string): Promise<boolean> {
  const file = join(home, 'storages', 'workspace.json')
  const key = normalizeNativeProjectPath(file)
  const task = (pending.get(key) ?? Promise.resolve(true)).then(async () => {
    if (!(await lstat(home)).isDirectory()) throw new Error('DSH home is not a directory')
    const storage = await statIfPresent(dirname(file))
    if (storage && !storage.isDirectory()) throw new Error('DSH workspace storage is not a directory')

    const original = await readFileIfPresent(file)
    const index = original ? readIndex(original.bytes) : await createIndex(home)
    if (index.global.pendingMutation !== undefined) throw new Error('DSH workspace index has an unfinished native mutation')
    const workspaces = index.tables.workspaces
    const entries = Object.entries(workspaces)
    const pathKey = normalizeNativeProjectPath(path)
    let match = entries.find(([id, entry]) => index.global.workspaceIds.includes(id) && normalizeNativeProjectPath(entry.path) === pathKey)
    match ??= entries.find(([, entry]) => normalizeNativeProjectPath(entry.path) === pathKey)
    const now = Date.now()
    let changed = false
    if (!match) {
      const time = typeof entries[0]?.[1].createdAt === 'number' ? now : new Date(now).toISOString()
      const id = randomUUID()
      const entry: Workspace = { path, title, sessionIds: [], createdAt: time, updatedAt: time }
      workspaces[id] = entry
      match = [id, entry]
      if (!original) index.global.defaultWorkspaceId = id
      changed = true
    }
    const [id, workspace] = match
    if (!index.global.workspaceIds.includes(id)) {
      index.global.workspaceIds.push(id)
      changed = true
    }
    if (sessionId && !workspace.sessionIds.includes(sessionId)
      && !entries.some(([, other]) => other.sessionIds.includes(sessionId))) {
      workspace.sessionIds.push(sessionId)
      workspace.updatedAt = typeof workspace.updatedAt === 'number' ? now : new Date(now).toISOString()
      changed = true
    }
    if (!changed) return true
    await writeNativeAtomic(file, Buffer.from(JSON.stringify(index, null, 2) + '\n'), original?.mode, async () => {
      const current = await readFileIfPresent(file)
      if (original ? !current?.bytes.equals(original.bytes) : current) throw new Error('DSH workspace index changed during synchronization')
    }, !original)
    return true
  }).catch((error) => {
    log.warn('[project-groups] DSH workspace synchronization deferred: %s', String(error))
    return false
  }).finally(() => { if (pending.get(key) === task) pending.delete(key) })
  pending.set(key, task)
  return task
}
