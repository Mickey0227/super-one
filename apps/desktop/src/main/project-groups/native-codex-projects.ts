import { createHash } from 'node:crypto'
import { CODEX_CLI_ACCOUNT_ID, codexAccountProviderId } from '@superone/shared/codex-accounts'
import type { AppServerConnection } from '../codex/app-server-connection'
import log from '../logger'
import { nativeProjectRootPath, normalizeNativeProjectPath } from './native-session-path'

type ProjectConnection = Pick<AppServerConnection, 'request'>
type OpenConnection = () => Promise<{ connection: ProjectConnection; close(): Promise<void> }>

export const nativeCodexProvider = codexAccountProviderId(CODEX_CLI_ACCOUNT_ID)
const PROJECT_RPC_DEADLINE = { timeoutMs: 5_000 }

export async function openNativeCodexConnection() {
  const { createAppServerConnection } = await import('../codex/app-server-connection')
  return createAppServerConnection({ mode: 'chatgpt', accountId: CODEX_CLI_ACCOUNT_ID }, undefined, undefined, undefined, nativeCodexProvider)
}

function readId(value: unknown): string | undefined {
  return value && typeof value === 'object' && 'id' in value && typeof value.id === 'string' && value.id ? value.id : undefined
}

export async function ensureCodexNativeProject(connection: ProjectConnection, path: string, name: string): Promise<string> {
  const { account } = await connection.request('account/read', { refreshToken: false }, PROJECT_RPC_DEADLINE)
  if (!account || typeof account !== 'object' || ('type' in account && account.type === 'apiKey')) {
    throw new Error('The default Codex CLI account is signed out')
  }
  // Codex Desktop stores plain roots (`E:\project`), so create and repair with that
  // spelling; matching still compares the lowered form to ignore casing.
  const root = nativeProjectRootPath(path)
  const key = normalizeNativeProjectPath(path)
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await connection.request('project/list', { limit: 100, ...(cursor ? { cursor } : {}) }, PROJECT_RPC_DEADLINE)
    if (!Array.isArray(page.data)) throw new Error('Invalid Codex project list')
    for (const item of page.data) {
      const id = readId(item)
      if (!id || !Array.isArray(item.roots)) continue
      const paths = item.roots.map((entry: { path?: unknown } | null) => typeof entry?.path === 'string' ? entry.path : undefined)
      if (!paths.some((entry: string | undefined) => entry !== undefined && normalizeNativeProjectPath(entry) === key)) continue
      await repairCodexProjectRoot(connection, id, paths, root)
      return id
    }
    cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined
    if (cursor && seen.has(cursor)) throw new Error('Codex project list repeated its cursor')
    if (cursor) seen.add(cursor)
  } while (cursor)
  const idempotencyKey = `superone-project-${createHash('sha256').update(key).digest('hex')}`
  const response = await connection.request('project/create', { idempotencyKey, name, roots: [{ path: root }] }, PROJECT_RPC_DEADLINE)
  const id = readId(response.project)
  if (!id) throw new Error('Invalid Codex project/create response')
  return id
}

/**
 * Earlier builds could record a root with the `\\?\` verbatim prefix, which Desktop
 * matches only as a different folder. Rewrite that single root in place; any other
 * difference (case, extra roots) is the user's own layout and is left untouched.
 */
async function repairCodexProjectRoot(connection: ProjectConnection, id: string, paths: (string | undefined)[], root: string): Promise<void> {
  if (paths.length !== 1) return
  const stored = paths[0]
  if (!stored || !/^\\\\\?\\/.test(stored)) return
  try {
    await connection.request('project/update', { projectId: id, roots: [{ path: root }] }, PROJECT_RPC_DEADLINE)
  } catch (error) {
    log.debug('[project-groups] Codex project root repair skipped: %s', String(error))
  }
}

const registered = new Map<string, string>()
const pending = new Map<string, Promise<string | undefined>>()

let resolveProject: ((sessionId: string, projectPath: string) => string | undefined) | undefined

export function registerNativeCodexProjectResolver(resolver: typeof resolveProject): void {
  resolveProject = resolver
}

export function syncCodexNativeProject(path: string, name: string, open: OpenConnection = openNativeCodexConnection): Promise<string | undefined> {
  const key = normalizeNativeProjectPath(path)
  const current = pending.get(key)
  if (current) return current
  const task = (async () => {
    try {
      const handle = await open()
      try {
        const id = await ensureCodexNativeProject(handle.connection, path, name)
        registered.set(key, id)
        return id
      } finally { await handle.close() }
    } catch (error) {
      registered.delete(key)
      log.warn('[project-groups] Codex project registration unavailable: %s', String(error))
      return undefined
    }
  })().finally(() => pending.delete(key))
  pending.set(key, task)
  return task
}

export async function startNativeCodexProjectThread(
  connection: ProjectConnection,
  params: Record<string, unknown>,
  sessionId: string,
  path: string,
): Promise<Record<string, unknown>> {
  let name: string | undefined
  try { name = resolveProject?.(sessionId, path) }
  catch (error) { log.warn('[project-groups] Codex project lookup unavailable: %s', String(error)) }
  if (!name) return connection.request('thread/start', params)

  const key = normalizeNativeProjectPath(path)
  const cached = registered.get(key)
  if (cached) {
    try {
      return await connection.request('thread/start', { ...params, projectId: cached })
    } catch (error) {
      // Invalid params or missing/deleted project is a definite pre-creation rejection.
      // A timeout can already have created a thread.
      const code = (error as { code?: unknown } | null)?.code
      if (code !== -32602 && code !== -32600) throw error
      registered.delete(key)
      log.warn('[project-groups] Codex thread project assignment rejected: %s', String(error))
    }
  }

  const sync = syncCodexNativeProject(path, name)
  const result = await connection.request('thread/start', params)
  const threadId = readId(result.thread)
  if (threadId) {
    if (pendingThreadProjects.size >= PENDING_THREAD_PROJECT_LIMIT) {
      const oldest = pendingThreadProjects.keys().next().value
      if (oldest) pendingThreadProjects.delete(oldest)
    }
    pendingThreadProjects.set(threadId, { sync })
    void attachPendingThreadProject(connection, threadId, false)
  }
  return result
}

const PENDING_THREAD_PROJECT_LIMIT = 128
const pendingThreadProjects = new Map<string, { sync: Promise<string | undefined>; attaching?: Promise<void> }>()

function isUnmaterializedRolloutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /no rollout found/i.test(message)
}

async function attachPendingThreadProject(connection: ProjectConnection, threadId: string, waitForSync: boolean): Promise<void> {
  const entry = pendingThreadProjects.get(threadId)
  if (!entry) return
  if (entry.attaching) {
    if (!waitForSync) return
    await entry.attaching
    if (!pendingThreadProjects.has(threadId)) return
  }
  const run = (async () => {
    const id = await entry.sync
    if (!id) {
      pendingThreadProjects.delete(threadId)
      return
    }
    await connection.request('thread/metadata/update', { threadId, projectId: id }, PROJECT_RPC_DEADLINE)
    pendingThreadProjects.delete(threadId)
  })().catch((error) => {
    if (isUnmaterializedRolloutError(error)) {
      if (waitForSync) log.warn('[project-groups] Codex thread rollout still unmaterialized for project assignment: %s', String(error))
      return
    }
    pendingThreadProjects.delete(threadId)
    log.warn('[project-groups] Codex thread project assignment deferred: %s', String(error))
  }).finally(() => {
    if (entry.attaching === run) entry.attaching = undefined
  })
  entry.attaching = run
  await run
}

export async function flushNativeCodexThreadProject(connection: ProjectConnection, threadId: string): Promise<void> {
  await attachPendingThreadProject(connection, threadId, true)
}
