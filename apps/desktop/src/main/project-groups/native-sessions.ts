import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import type { ChatMessage } from '@superone/shared/agent-types'
import { ANTIGRAVITY_AUTH_REQUIRED, ANTIGRAVITY_CLI_ACCOUNT_ID, antigravityAccountProviderId } from '@superone/shared/antigravity-auth'
import { CODEX_CLI_ACCOUNT_ID, codexAccountProviderId } from '@superone/shared/codex-accounts'
import type { NativeSessionCandidate, NativeSessionHarness } from '@superone/shared/project-groups'
import { baseSessionProviderId } from '@superone/shared/session-provider-definitions'
import { getDb } from '../db/database'
import { createSession, saveSessionState, sessionHasMessages } from '../db/db-sessions'
import { getProjectId } from '../recent-folders'
import { deriveHarnessId, updateAcpAgentId, updateProviderSessionId } from '../session/session-repo'
import { ensureShellPath } from '../shell-path'
import log from '../logger'
import { nativeProjectRootPath, normalizeNativeProjectPath } from './native-session-path'
import type { ProjectGroupNativeSessions } from './project-groups-ipc'

type Rpc = (method: string, params: Record<string, unknown>) => Promise<unknown>

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function date(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined
  const time = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value)
  return Number.isFinite(time.getTime()) ? time.toISOString() : undefined
}

function candidate(raw: unknown, harnessId: 'codex' | 'acp-antigravity'): NativeSessionCandidate | undefined {
  const row = record(raw)
  const id = harnessId === 'codex' ? row?.id : row?.sessionId
  if (typeof id !== 'string' || !id || typeof row?.cwd !== 'string') return undefined
  const title = [row.name, row.title, row.preview].find((value): value is string => typeof value === 'string' && Boolean(value.trim())) ?? id
  return { id, cwd: row.cwd, harnessId, title: title.trim().slice(0, 180), updatedAt: date(row.updatedAt) }
}

export async function listNativeRpcSessions(request: Rpc, projectPath: string, harnessId: 'codex' | 'acp-antigravity', scope: 'current' | 'all' = 'current'): Promise<NativeSessionCandidate[]> {
  const matches = new Map<string, NativeSessionCandidate>()
  const cursors = new Set<string>()
  const expectedPath = normalizeNativeProjectPath(projectPath)
  let cursor: string | undefined
  do {
    const codex = harnessId === 'codex'
    // Match locally so drive-letter, separator and trailing-slash variants survive the server's exact cwd matching.
    const page = record(await request(codex ? 'thread/list' : 'session/list', { ...(codex ? { limit: 100 } : {}), ...(cursor ? { cursor } : {}) }))
    const rows = codex ? page?.data : page?.sessions
    for (const row of Array.isArray(rows) ? rows : []) {
      const item = candidate(row, harnessId)
      if (!item?.cwd.trim()) continue
      if (normalizeNativeProjectPath(item.cwd) === expectedPath) matches.set(item.id, codex ? { ...item, cwd: projectPath } : item)
      else if (codex && scope === 'all') matches.set(item.id, { ...item, cwd: nativeProjectRootPath(item.cwd) })
    }
    cursor = typeof page?.nextCursor === 'string' ? page.nextCursor : undefined
    if (!cursor || cursors.has(cursor)) break
    cursors.add(cursor)
  } while (true)
  return [...matches.values()]
}

async function withCodex<T>(use: (request: Rpc) => Promise<T>): Promise<T> {
  const { openNativeCodexConnection } = await import('./native-codex-projects')
  const handle = await openNativeCodexConnection()
  try { return await use((method, params) => handle.connection.request(method, params)) }
  finally { await handle.close() }
}

export interface AntigravityListDeps {
  customHome?: string
  ensureShellPath?: () => Promise<unknown>
  prepareLaunch?: typeof import('../acp/antigravity-runtime-bridge').prepareAntigravityProcessLaunch
  resolveAcpLaunch?: typeof import('../acp/agent-catalog').resolveAcpLaunch
  spawnAcpProcess?: typeof import('../acp/acp-process').spawnAcpProcess
}

export async function listAntigravityNativeSessions(path: string, deps: AntigravityListDeps = {}): Promise<NativeSessionCandidate[]> {
  const [
    { client, methods, PROTOCOL_VERSION },
    { resolveAcpLaunch: defaultResolveAcpLaunch },
    { prepareAntigravityProcessLaunch: defaultPrepareLaunch },
    { spawnAcpProcess: defaultSpawnAcpProcess },
    { antigravityAccountStore, extractAntigravityAuthUrlFromStdoutLine, extractAntigravityAuthUrlsFromStderrChunk, isAccountAuthSatisfied },
    { withTimeout },
  ] = await Promise.all([
    import('@agentclientprotocol/sdk'),
    import('../acp/agent-catalog'),
    import('../acp/antigravity-runtime-bridge'),
    import('../acp/acp-process'),
    import('../acp/antigravity-profile'),
    import('../codex/app-server-connection'),
  ])
  const account = antigravityAccountStore(deps.customHome).get(ANTIGRAVITY_CLI_ACCOUNT_ID)
  // The CLI account can be authenticated through Antigravity's own credential
  // store or desktop keychain. The local account index may lag behind that
  // state after Antigravity is restarted, so use the ACP handshake as the
  // source of truth for OAuth accounts. Keep the cheap preflight for API-key
  // accounts, where no ACP login flow is expected.
  if (account.authMethod !== 'oauth-personal' && !isAccountAuthSatisfied(account, deps.customHome)) {
    log.info('[project-groups] Antigravity discovery skipped: account %s is not authenticated', account.id)
    return []
  }
  await (deps.ensureShellPath ?? ensureShellPath)()
  const input = { agentId: 'antigravity', accountId: ANTIGRAVITY_CLI_ACCOUNT_ID, defaultCwd: path, cwd: path }
  const launch = (deps.resolveAcpLaunch ?? defaultResolveAcpLaunch)(input)
  const options = await (deps.prepareLaunch ?? defaultPrepareLaunch)(launch, input)
  let abortAuth!: () => void
  const authAbort = new Promise<void>((resolve) => { abortAuth = resolve })
  let authAborted = false
  const tripAuthAbort = () => {
    if (authAborted) return
    authAborted = true
    abortAuth()
  }
  const raceAuth = <T>(request: Promise<T>) => Promise.race([
    request, authAbort.then(() => { throw new Error(ANTIGRAVITY_AUTH_REQUIRED) }),
  ])
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    options.onExit?.()
  }
  let stderrTail = ''
  let acpProcess: ReturnType<typeof defaultSpawnAcpProcess>
  try {
    // The process gets the existing CLI credentials. This discovery client never triggers interactive OAuth.
    acpProcess = (deps.spawnAcpProcess ?? defaultSpawnAcpProcess)(launch, {
      ...options,
      onExit: cleanup,
      onStdoutLine: (line) => {
        if (extractAntigravityAuthUrlFromStdoutLine(line)) {
          tripAuthAbort()
          return true
        }
        return !line.trimStart().startsWith('{')
      },
      onStderrData: (chunk) => {
        const text = stderrTail + chunk
        if (extractAntigravityAuthUrlsFromStderrChunk(text).length > 0) tripAuthAbort()
        stderrTail = text.slice(text.lastIndexOf('\n') + 1).slice(-8192)
      },
    })
  } catch (error) {
    cleanup()
    throw error
  }
  try {
    if (authAborted) throw new Error(ANTIGRAVITY_AUTH_REQUIRED)
    const connection = client({ name: 'superone' }).connect(acpProcess.stream)
    try {
      await raceAuth(
        withTimeout(connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }), 6_000, 'Antigravity initialization'),
      )
      return await raceAuth(
        listNativeRpcSessions((_method, params) => withTimeout(
          connection.agent.request(methods.agent.session.list, params), 6_000, 'Antigravity session listing',
        ), path, 'acp-antigravity'),
      )
    } finally { connection.close() }
  } finally {
    try { if (acpProcess.child.pid) await acpProcess.kill() }
    finally { cleanup() }
  }
}

export function codexHistory(threadValue: unknown, sessionId: string): ChatMessage[] {
  const thread = record(threadValue)
  const turns = thread?.turns
  if (!Array.isArray(turns)) return []
  const threadId = typeof thread?.id === 'string' && thread.id ? thread.id : undefined
  const messages: ChatMessage[] = []
  for (const rawTurn of turns) {
    const turn = record(rawTurn)
    if (!Array.isArray(turn?.items)) continue
    const createdAt = date(turn.startedAt) ?? date(thread?.createdAt) ?? new Date().toISOString()
    for (const rawItem of turn.items) {
      const item = record(rawItem)
      if (item?.type !== 'userMessage' && item?.type !== 'agentMessage') continue
      const role = item.type === 'userMessage' ? 'user' : 'assistant'
      const text = role === 'assistant' ? item.text : (Array.isArray(item.content) ? item.content : [])
        .flatMap((part) => part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n')
      if (typeof text !== 'string' || !text.trim()) continue
      messages.push({
        id: `${sessionId}-native-${messages.length}`,
        role,
        status: 'complete',
        content: [{ type: 'text', text }],
        createdAt,
        providerId: 'codex',
        ...(role === 'assistant' && threadId ? { metadata: { codex: { threadId, usage: null, items: [] } } } : {}),
      })
    }
  }
  return messages
}

export function registerNativeProjectGroupSession(projectPath: string, target: NativeSessionCandidate, providerSessionId: string, history?: unknown): string {
  const providerId = baseSessionProviderId(target.harnessId)
  const account = target.harnessId === 'codex' ? codexAccountProviderId(CODEX_CLI_ACCOUNT_ID)
    : target.harnessId === 'acp-antigravity' ? antigravityAccountProviderId(ANTIGRAVITY_CLI_ACCOUNT_ID) : null
  const projectId = getProjectId(projectPath)
  if (!projectId) throw new Error('Local project not found')
  const db = getDb()
  type LookupRow = Parameters<typeof deriveHarnessId>[0] & { id: string; account: string | null }
  const known = db.prepare(`SELECT id, provider, provider_id, acp_agent_id, api_provider_id AS account FROM sessions
    WHERE project_id = ? AND provider_session_id = ? AND COALESCE(is_hidden, 0) = 0 AND bot_id IS NULL AND remote_controller_json IS NULL
    ORDER BY CASE WHEN api_provider_id IS ? THEN 0 WHEN api_provider_id IS NULL THEN 1 ELSE 2 END, created_at`)
    .all(projectId, providerSessionId, account) as LookupRow[]
  const reused = known.find((row) => deriveHarnessId(row) === target.harnessId)
  if (account && reused?.account && reused.account !== account) throw new Error('This native session is already registered with a different account')
  const sessionId = reused?.id ?? createSession(projectPath, randomUUID(), target.title, false, undefined, undefined, providerId)
  if (account) db.prepare('UPDATE sessions SET api_provider_id = ? WHERE id = ?').run(account, sessionId)
  if (target.harnessId === 'acp-antigravity') updateAcpAgentId(sessionId, 'antigravity')
  updateProviderSessionId(sessionId, providerSessionId)
  if (history && !sessionHasMessages(sessionId)) {
    const messages = codexHistory(history, sessionId)
    if (messages.length) saveSessionState(sessionId, { messages, totalCostUsd: 0, contextTokens: 0, provider: 'codex' })
  }
  return sessionId
}

export function createNativeProjectGroupSessions(): ProjectGroupNativeSessions {
  const findDsh = async (path: string) => {
    const { discoverDshSessions } = await import('./native-dsh-sessions')
    return discoverDshSessions(path, homedir(), process.env.DSH_HOME)
  }
  return {
    async discover(path, harnessId: NativeSessionHarness, scope) {
      try {
        if (harnessId === 'codex') return await withCodex((request) => listNativeRpcSessions(request, path, 'codex', scope))
        if (harnessId === 'acp-antigravity') return await listAntigravityNativeSessions(path)
        if (harnessId === 'dsh') return (await findDsh(path)).map((item) => item.candidate)
        return []
      } catch (error) {
        log.warn('[project-groups] Native session discovery failed for %s: %s', harnessId, String(error))
        if (harnessId === 'acp-antigravity') return []
        throw error
      }
    },
    async prepare(path, harnessId, id) {
      if (harnessId === 'dsh') {
        const entry = (await findDsh(path)).find((item) => item.candidate.id === id)
        if (!entry) throw new Error('The native DSH session is no longer available in this project')
        const [{ NativeDshMirror }, { deepseekAttachmentsHome, deepseekSessionsRoot }] = await Promise.all([
          import('./native-dsh-sessions'), import('../deepseek/deepseek-runtime-host'),
        ])
        await new NativeDshMirror(deepseekSessionsRoot(), path, entry.header.id, entry.path, {
          localAttachmentHome: deepseekAttachmentsHome(),
        }).refresh()
        return { commit: () => ({ sessionId: registerNativeProjectGroupSession(path, entry.candidate, entry.header.id), externalDshPath: entry.path }) }
      }
      if (harnessId === 'codex') return withCodex(async (request) => {
        const target = (await listNativeRpcSessions(request, path, 'codex')).find((item) => item.id === id)
        if (!target) throw new Error('The native Codex session is no longer available in this project')
        let history: unknown
        try {
          history = record(await request('thread/read', { threadId: id, includeTurns: true }))?.thread
        } catch (error) { log.warn('[project-groups] Codex history import failed: %s', String(error)) }
        const thread = candidate(history, 'codex')
        if (thread && (thread.id !== id || normalizeNativeProjectPath(thread.cwd) !== normalizeNativeProjectPath(path))) throw new Error('The Codex session moved to a different project')
        return { commit: () => ({ sessionId: registerNativeProjectGroupSession(path, target, id, history) }) }
      })
      if (harnessId !== 'acp-antigravity') throw new Error('Unknown native harness')
      const target = (await listAntigravityNativeSessions(path)).find((item) => item.id === id)
      if (!target) throw new Error('The native Antigravity session is no longer available in this project')
      return { commit: () => ({ sessionId: registerNativeProjectGroupSession(path, target, id) }) }
    },
  }
}
