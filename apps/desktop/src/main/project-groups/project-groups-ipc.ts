import { randomUUID } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { nativeProjectRootPath, normalizeNativeProjectPath } from './native-session-path'
import { BrowserWindow, type IpcMain } from 'electron'
import type { HarnessId, ModelOption, SendMessageRequest } from '@superone/shared/agent-types'
import { HARNESS_CAPABILITIES } from '@superone/shared/harness/harness-capabilities'
import { buildProjectGroupCompactPrompt, PROJECT_GROUP_CHANNELS as channels, PROJECT_GROUP_MAX_MEMBERS, type NativeSessionHarness, type ProjectGroupCompactOptions, type ProjectGroupDraft, type ProjectGroupInput, type ProjectGroupMember, type ProjectGroupMemberModelOption, type ProjectGroupMemberModelPatch, type ProjectGroupMemberModels, type ProjectGroupsAPI } from '@superone/shared/project-groups'
import { BASE_SESSION_PROVIDERS, baseSessionProviderId } from '@superone/shared/session-provider-definitions'
import { assistantReply } from '../bots/bot-room-seats'
import { turnEnded } from '../bots/bot-review'
import { getDb } from '../db/database'
import { ProjectGroupStore } from '../db/db-project-groups'
import { createSession, deleteSession } from '../db/db-sessions'
import { getHarnessManager } from '../harness/service'
import log from '../logger'
import { addRecentFolder, getProjectId } from '../recent-folders'
import { deriveHarnessId, getSessionRecord, insertSessionRecord, updateAcpAgentId } from '../session/session-repo'
import { notifySessionList, watchSessionList } from '../session/session-list-watch'
import type { SessionManager } from '../session/types'
import { ProjectGroupFloor } from './project-group-floor'
import { registerNativeCodexProjectResolver, syncCodexNativeProject } from './native-codex-projects'
import { newNativeDshSessionId, registerNativeDshPathResolver } from './native-dsh-link'
import { watchNativeDshWritebackStatus } from './native-dsh-writeback-status'
import { dshHomeOfSession, nativeDshHome, syncDshWorkspace } from './native-dsh-workspace'

export interface ProjectGroupNativeSessions {
  discover: ProjectGroupsAPI['discover']
  prepare(path: string, harnessId: NativeSessionHarness, id: string): Promise<{ commit: () => { sessionId: string; externalDshPath?: string } }>
}

/**
 * The model half of a member's own 1v1 session. Both calls are the desktop's
 * existing catalog and settings routes, injected so the group layer keeps no
 * model logic of its own and tests can stand in for a harness.
 */
export interface ProjectGroupMemberSettings {
  listModels(harnessId: HarnessId, apiProviderId: string | null): Promise<ModelOption[]>
  /** Applies the pick to the member's session through the same path the 1v1 composer uses. */
  apply(sessionId: string, patch: { model: string | null; effort?: string | null }): Promise<void>
  /** The live session's picks. A session without messages holds them in memory before its first save. */
  read?(sessionId: string): { model: string | null; effort: string | null; apiProviderId: string | null } | null
}

/** Reasoning levels a catalog entry advertises, in the harness's own vocabulary. */
function modelEfforts(model: ModelOption): string[] {
  if (model.supportedEffortLevels?.length) return [...model.supportedEffortLevels]
  return (model.supportedReasoningEfforts ?? []).map((option) => option.value)
}

function memberModelOptions(models: ModelOption[]): ProjectGroupMemberModelOption[] {
  return models.map((model) => ({ id: model.id, label: model.name || model.id, efforts: modelEfforts(model) }))
}

function localProjectId(path: string): string {
  const projectId = getProjectId(path)
  if (!projectId || !getDb().prepare('SELECT 1 FROM projects WHERE id = ? AND owner_bot_id IS NULL AND hidden_at IS NULL').get(projectId)) {
    throw new Error('Local project not found')
  }
  return projectId
}

// Preserve the spelling of an existing SuperOne root, including Windows drive casing.
function codexProjectResolver() {
  const projects = getDb().prepare('SELECT path, owner_bot_id, hidden_at FROM projects').all() as
    { path: string; owner_bot_id: string | null; hidden_at: string | null }[]
  const roots = new Map(projects.map(row => [normalizeNativeProjectPath(row.path), row]))
  return (cwd: string) => {
    const path = nativeProjectRootPath(cwd)
    const existing = roots.get(normalizeNativeProjectPath(path))
    if (existing) return existing.hidden_at === null && existing.owner_bot_id === null ? existing.path : undefined
    return isAbsolute(path) ? path : undefined
  }
}

function visibleSessions(path: string, selectedIds?: string[]) {
  const projectId = localProjectId(path)
  if (selectedIds?.length === 0) return []
  const selection = selectedIds
    ? `AND s.id IN (${selectedIds.map(() => '?').join(',')})`
    : 'ORDER BY CASE WHEN p.id = ? THEN 0 ELSE 1 END, s.last_user_message_at DESC, s.created_at DESC'
  type Row = Parameters<typeof deriveHarnessId>[0] & { id: string; title: string | null; projectPath: string; projectName: string | null }
  return (getDb().prepare(`SELECT s.id, s.title, s.provider_id, s.provider, s.acp_agent_id,
    p.path AS projectPath, p.name AS projectName FROM sessions s JOIN projects p ON p.id = s.project_id
    WHERE p.owner_bot_id IS NULL AND p.hidden_at IS NULL
    AND COALESCE(s.is_hidden, 0) = 0 AND s.bot_id IS NULL AND s.remote_controller_json IS NULL
    ${selection}`).all(...(selectedIds ?? [projectId])) as Row[])
    .map((row) => {
      const harnessId = deriveHarnessId(row)
      return { sessionId: row.id, title: row.title ?? HARNESS_CAPABILITIES[harnessId].displayName,
        harnessId, projectPath: row.projectPath, projectName: row.projectName || basename(row.projectPath) }
    })
}

function enabledHarnesses(): HarnessId[] {
  const manager = getHarnessManager()
  return (Object.keys(BASE_SESSION_PROVIDERS) as HarnessId[]).filter((id) => manager.get(id).enabled)
}

export function registerProjectGroupsIpc(ipc: Pick<IpcMain, 'handle'>, sessions: SessionManager, native: ProjectGroupNativeSessions, memberSettings?: ProjectGroupMemberSettings): void {
  const changed = (projectPath: string, id: string) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channels.changed, projectPath, id)
    }
  }
  const store = new ProjectGroupStore(getDb)
  // Unlike change notifications, drafts carry message content. Only forward
  // them to windows currently displaying this group, including split panes.
  const viewers = new WeakMap<Electron.WebContents, Map<string, number>>()
  ipc.handle(channels.watchDraft, ({ sender }, id: string, subscribe: boolean) => {
    const groups = viewers.get(sender) ?? new Map<string, number>()
    const count = (groups.get(id) ?? 0) + (subscribe ? 1 : -1)
    if (count > 0) groups.set(id, count)
    else groups.delete(id)
    viewers.set(sender, groups)
  })
  const draft = (id: string, value: ProjectGroupDraft) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.isDestroyed()) continue
      const target = window.webContents
      if (!target.isDestroyed() && viewers.get(target)?.has(id)) target.send(channels.draft, id, value)
    }
  }
  const summarize: NonNullable<ConstructorParameters<typeof ProjectGroupFloor>[0]['summarize']> = async ({ group, member, messages, previousSummary }) => {
    const record = getSessionRecord(member.sessionId)
    const live = memberSettings?.read?.(member.sessionId) ?? null
    const providerId = record?.providerId ?? baseSessionProviderId(member.harnessId)
    const acpAgentId = record?.acpAgentId
      ?? (member.harnessId === 'acp-antigravity' ? 'antigravity' : member.harnessId === 'acp-grok' ? 'grok-build' : null)
    const apiProviderId = live?.apiProviderId ?? record?.apiProviderId ?? null
    const model = live?.model ?? record?.selectedModel ?? undefined
    const effort = (live?.effort ?? record?.selectedEffort ?? undefined) as SendMessageRequest['effort']
    const tempSessionId = randomUUID()
    insertSessionRecord({
      id: tempSessionId,
      projectPath: group.projectPath,
      providerId,
      title: `[Compact] ${group.name}`,
      isHidden: true,
    })
    if (acpAgentId) updateAcpAgentId(tempSessionId, acpAgentId)
    const ended = turnEnded(sessions, tempSessionId, 3 * 60_000)
    try {
      const tempSession = sessions.createSession({
        id: tempSessionId,
        projectPath: group.projectPath,
        providerId,
        model,
        effort,
        apiProviderId,
        acpAgentId,
        unattended: true,
        permissionMode: 'default',
        systemPromptAppend: 'You are summarizing a multi-agent project group chat. Do not call any tools, do not read or modify files, and output only the structured Markdown summary.',
      })
      const baseline = tempSession.snapshot.messages.length
      await tempSession.send({
        content: buildProjectGroupCompactPrompt(messages, previousSummary),
        clientMessageId: `project-group-compact-${randomUUID()}`,
        source: 'collaboration',
      }, { providerOrigin: 'host' })
      const outcome = await ended.done
      if (outcome === 'timeout') throw new Error('Summary timed out')
      if (outcome === 'error') throw new Error('Summary failed')
      return assistantReply(tempSession.snapshot.messages.slice(baseline)).trim()
    } finally {
      ended.cancel()
      await sessions.disposeSession(tempSessionId).catch((error) => {
        log.warn('[project-groups] failed to dispose compact session sid=%s: %s', tempSessionId, String(error))
      })
      try { deleteSession(tempSessionId) } catch (error) {
        log.warn('[project-groups] failed to delete compact session sid=%s: %s', tempSessionId, String(error))
      }
    }
  }
  const floor = new ProjectGroupFloor({ store, sessions, changed, draft, notifySessionList, summarize })
  registerNativeDshPathResolver((id) => store.externalPath(id))
  registerNativeCodexProjectResolver((sessionId, path) => store.codexProjectName(sessionId, path))
  watchSessionList((path, removedMemberships = []) => {
    const groups = store.groupsAffectedByProject(path)
    for (const group of groups) changed(group.projectPath, group.id)
    for (const group of removedMemberships) {
      if (!groups.some(current => current.id === group.id)) changed(group.projectPath, group.id)
    }
  })
  // A deferred DSH writeback clears itself on the next successful turn, so tell
  // the pane to refresh the group that member belongs to.
  watchNativeDshWritebackStatus((sessionId) => {
    for (const group of store.groupsForSession(sessionId)) changed(group.projectPath, group.id)
  })
  const save = async (input: ProjectGroupInput) => {
    if (!Array.isArray(input.members) || input.members.length > PROJECT_GROUP_MAX_MEMBERS) throw new Error('Invalid member list')
    const projectId = localProjectId(input.projectPath)
    const dsh = input.members.some((member) => member.kind === 'new' && member.harnessId === 'dsh')
      ? await import('./native-dsh-sessions') : undefined
    const resolveRoot = input.members.some(m => m.kind === 'native' && m.harnessId === 'codex' && m.projectPath)
      ? codexProjectResolver() : undefined
    const prepared = await Promise.all(input.members.map(async (member) => {
      if (member.kind !== 'native') return null
      const path = member.harnessId === 'codex' && member.projectPath ? resolveRoot?.(member.projectPath) : input.projectPath
      if (!path) throw new Error('Invalid native project')
      // prepare checks the selected thread against its live Codex cwd before any project is added.
      const session = await native.prepare(path, member.harnessId, member.candidateId)
      return { path, session }
    }))
    const result = floor.save(input, () => {
      const selectedIds = input.members.flatMap(member => member.kind === 'existing' ? [member.sessionId] : [])
      const visible = new Map(visibleSessions(input.projectPath, selectedIds).map((row) => [row.sessionId, row]))
      const enabled = enabledHarnesses()
      return input.members.map((member, index) => {
        if (member.kind === 'existing') {
          const row = visible.get(member.sessionId)
          if (!row) throw new Error('The session is not in a visible local project')
          return { ...row, name: member.name?.trim().slice(0, 60) || HARNESS_CAPABILITIES[row.harnessId].displayName, externalDshPath: store.externalPath(row.sessionId) }
        }
        if (!enabled.includes(member.harnessId)) throw new Error('Enable the selected harness first')
        if (member.kind === 'native') {
          const { path, session } = prepared[index]!
          if (path !== input.projectPath && !getProjectId(path)) addRecentFolder(path)
          localProjectId(path)
          const imported = session.commit()
          const row = getSessionRecord(imported.sessionId)
          if (!row || row.projectPath !== path || row.isHidden) throw new Error('Cannot import that session in this project')
          return { ...imported, harnessId: member.harnessId, name: member.name?.trim().slice(0, 60) || HARNESS_CAPABILITIES[member.harnessId].displayName }
        }
        if (member.kind !== 'new') throw new Error('Unknown member source')
        const name = member.name?.trim().slice(0, 60) || HARNESS_CAPABILITIES[member.harnessId].displayName
        const sessionId = createSession(input.projectPath, randomUUID(), name, false, undefined, undefined, baseSessionProviderId(member.harnessId))
        // Antigravity registers sessions through ACP session/new with cwd. ACP exposes no
        // project registration method, and Antigravity owns its protobuf and SQLite indexes.
        if (member.harnessId === 'acp-antigravity') updateAcpAgentId(sessionId, 'antigravity')
        if (member.harnessId === 'acp-grok') updateAcpAgentId(sessionId, 'grok-build')
        const externalDshPath = member.harnessId === 'dsh'
          ? dsh!.nativeDshExportPath(input.projectPath, newNativeDshSessionId(sessionId)) : undefined
        return { sessionId, name, harnessId: member.harnessId, externalDshPath }
      })
    })
    const project = getDb().prepare('SELECT name FROM projects WHERE id = ?').get(projectId) as { name: string } | undefined
    for (const path of new Set(prepared.map(entry => entry?.path))) {
      if (path && path !== input.projectPath) notifySessionList(path)
    }
    const title = project?.name || basename(input.projectPath)
    if (result.members.some((member) => member.harnessId === 'codex' && member.projectPath === input.projectPath)) void syncCodexNativeProject(input.projectPath, title)
    for (const member of result.members) {
      if (member.harnessId !== 'dsh') continue
      if (member.projectPath && member.projectPath !== input.projectPath) continue
      const path = store.externalPath(member.sessionId)
      const home = (path && dshHomeOfSession(path)) || nativeDshHome()
      void syncDshWorkspace(home, input.projectPath, title)
      if (path) {
        void (async () => {
          const { nativeDshSessionIdAt } = dsh ?? await import('./native-dsh-sessions')
          const id = await nativeDshSessionIdAt(path, input.projectPath)
          if (id) await syncDshWorkspace(home, input.projectPath, title, id)
        })().catch((error) => log.warn('[project-groups] DSH workspace membership deferred: %s', String(error)))
      }
    }
    return result
  }
  const settingsPort = () => {
    if (!memberSettings) throw new Error('Model selection is unavailable on this client')
    return memberSettings
  }
  const requireMember = (id: string, memberId: string): ProjectGroupMember => {
    const member = floor.get(id)?.summary.members.find((item) => item.id === memberId)
    if (!member) throw new Error('That member is no longer in the project group')
    return member
  }
  /**
   * A member's pick lives in its own 1v1 session, so the group reads and writes
   * exactly what the member's single chat shows. The live session wins over the
   * stored row, and `applied` reports a pick this call just made.
   */
  const describeMember = async (member: ProjectGroupMember, applied?: ProjectGroupMemberModelPatch): Promise<ProjectGroupMemberModels> => {
    const port = settingsPort()
    const record = getSessionRecord(member.sessionId)
    const live = port.read?.(member.sessionId) ?? null
    const current = {
      memberId: member.id, harnessId: record?.harnessId ?? member.harnessId,
      model: applied ? applied.model : live?.model ?? record?.selectedModel ?? null,
      effort: applied ? applied.effort ?? null : live?.effort ?? record?.selectedEffort ?? null,
    }
    try {
      const models = await port.listModels(current.harnessId, live?.apiProviderId ?? record?.apiProviderId ?? null)
      return { ...current, models: memberModelOptions(models) }
    } catch (error) {
      return { ...current, models: [], error: error instanceof Error ? error.message : String(error) }
    }
  }
  const readMemberModels = async (id: string): Promise<ProjectGroupMemberModels[]> => {
    const summary = floor.get(id)?.summary
    if (!summary) throw new Error('Project group no longer exists')
    return Promise.all(summary.members.map((member) => describeMember(member)))
  }
  const selectMemberModel = async (id: string, memberId: string, patch: ProjectGroupMemberModelPatch): Promise<ProjectGroupMemberModels> => {
    if (!floor.get(id)) throw new Error('Project group no longer exists')
    const member = requireMember(id, memberId)
    const models = await settingsPort().listModels(member.harnessId, getSessionRecord(member.sessionId)?.apiProviderId ?? null)
    const selected = models.find((model) => model.id === patch.model)
    if (patch.model !== null && !selected) throw new Error('That model is not available for this member')
    const effort = patch.effort ?? null
    if (effort !== null) {
      if (!selected) throw new Error('Choose a model before choosing its reasoning effort')
      if (!modelEfforts(selected).includes(effort)) throw new Error('That model does not support the selected reasoning effort')
    }
    const applied: ProjectGroupMemberModelPatch = selected ? { model: selected.id, effort } : { model: null }
    await settingsPort().apply(member.sessionId, applied)
    return describeMember(member, applied)
  }
  const methods = {
    list: (path: string) => floor.list(path), get: (id: string) => floor.get(id), save,
    remove: (id: string) => floor.remove(id), stop: (id: string) => floor.stop(id),
    post: (...args: Parameters<ProjectGroupsAPI['post']>) => floor.post(...args),
    sync: (id: string, memberId: string) => floor.sync(id, memberId),
    compact: (id: string, options?: ProjectGroupCompactOptions) => floor.compact(id, options),
    markRead: (id: string, seq: number) => floor.markRead(id, seq),
    options: (path: string) => ({ sessions: visibleSessions(path), harnesses: enabledHarnesses() }),
    discover: async (path: string, harnessId: NativeSessionHarness, scope?: 'current' | 'all') => {
      localProjectId(path)
      if (harnessId !== 'codex' || scope !== 'all') return native.discover(path, harnessId)
      const rows = await native.discover(path, harnessId, 'all')
      const resolveRoot = codexProjectResolver()
      return rows.flatMap(row => {
        const cwd = resolveRoot(row.cwd)
        return cwd ? [{ ...row, cwd }] : []
      }).sort((a, b) => Number(b.cwd === path) - Number(a.cwd === path))
    },
    memberModels: (id: string) => readMemberModels(id),
    selectMemberModel: async (id: string, memberId: string, patch: ProjectGroupMemberModelPatch) => {
      // The group may switch models only between rounds: a running turn already
      // started on the old one, and rewriting it mid-turn would race the runtime.
      if (floor.get(id)?.summary.busy) throw new Error('Wait for the current group turn to finish before switching models')
      return selectMemberModel(id, memberId, patch)
    },
  }
  for (const key of Object.keys(methods) as (keyof typeof methods)[]) {
    ipc.handle(channels[key], (_event, ...args: unknown[]) => Reflect.apply(methods[key], undefined, args))
  }
}
