import type { ImageAttachment } from '@superone/shared/agent-types'
import { validateTurnAttachments } from '@superone/shared/attachment-validation'
import { randomUUID } from 'node:crypto'
import { buildProjectGroupCompactSummary, formatProjectGroupTurnPrompt, isProjectGroupPass, PROJECT_GROUP_DEFAULT_TURN_LIMIT, PROJECT_GROUP_MAX_MEMBERS, PROJECT_GROUP_MAX_TURN_LIMIT, selectProjectGroupTurnMessages, type ProjectGroupCompactOptions, type ProjectGroupCompactResult, type ProjectGroupDraft, type ProjectGroupInput, type ProjectGroupMember, type ProjectGroupMessage, type ProjectGroupSummary } from '@superone/shared/project-groups'
import { ROOM_MESSAGE_MAX, ROOM_NAME_MAX, type RoomStructuredMention } from '@superone/shared/bot-rooms'
import { assistantReply } from '../bots/bot-room-seats'
import { turnEnded } from '../bots/bot-review'
import type { ProjectGroupStore } from '../db/db-project-groups'
import { runHostReaction } from '../session/control-context'
import type { SessionManager, Session } from '../session/types'
import { isNativeDshWritebackDeferred } from './native-dsh-writeback-status'

type GroupRow = NonNullable<ReturnType<ProjectGroupStore['get']>>
type Job = { memberId: string; sync?: { resolve: () => void; reject: (error: Error) => void } }
type Running = { draft?: ProjectGroupDraft; canceled: boolean; interrupt?: () => Promise<boolean>; onStopped?: () => void }
type FloorState = {
  pending: Job[]
  active: Map<string, Running>
  errors: Map<string, string>
  stopping: boolean
}

export class ProjectGroupFloor {
  private readonly states = new Map<string, FloorState>()
  private readonly activeSessions = new Set<string>()
  private readonly activeProjects = new Map<string, { serial: boolean; count: number }>()
  private readonly compacting = new Set<string>()

  constructor(private readonly deps: {
    store: ProjectGroupStore
    sessions: Pick<SessionManager, 'getSession' | 'resumeSession' | 'onAny'>
    draft: (id: string, draft: ProjectGroupDraft) => void
    changed: (projectPath: string, id: string) => void
    notifySessionList: (projectPath: string) => void
    summarize?: (input: {
      group: ProjectGroupSummary
      member: ProjectGroupMember
      messages: ProjectGroupMessage[]
      previousSummary?: string
    }) => Promise<string>
  }) {}

  private get store() { return this.deps.store }

  private summary(row: GroupRow): ProjectGroupSummary {
    const state = this.states.get(row.id)
    const members = this.store.members(row.id)
    return {
      ...row, members, unread: this.store.unread(row.id, row.userReadSeq),
      activeMemberIds: [...(state?.active.values() ?? [])].flatMap(run => run.draft ? [run.draft.memberId] : []), busy: Boolean(state?.active.size || state?.pending.length || this.compacting.has(row.id)),
      errors: [...(state?.errors ?? [])].map(([memberId, detail]) => ({ memberId, detail })),
      deferredWriteback: members.filter((member) => isNativeDshWritebackDeferred(member.sessionId)).map((member) => member.id),
    }
  }

  private state(id: string): FloorState {
    let state = this.states.get(id)
    if (!state) {
      state = { pending: [], active: new Map(), errors: new Map(), stopping: false }
      this.states.set(id, state)
    }
    return state
  }

  private require(id: string): GroupRow {
    const row = this.store.get(id)
    if (!row) throw new Error('Project group no longer exists')
    return row
  }

  list(path: string) { return this.store.list(path).map((row) => this.summary(row)) }

  get(id: string) {
    const row = this.store.get(id)
    const drafts = [...(this.states.get(id)?.active.values() ?? [])].flatMap(run => run.draft ?? [])
    return row ? { summary: this.summary(row), messages: this.store.messages(id), drafts } : null
  }

  save(input: ProjectGroupInput, resolve: Parameters<ProjectGroupStore['save']>[1]): ProjectGroupSummary {
    const name = input.name.trim()
    const executionMode = input.executionMode ?? 'serial'
    const turnLimit = input.turnLimit ?? PROJECT_GROUP_DEFAULT_TURN_LIMIT
    if (!name || name.length > ROOM_NAME_MAX) throw new Error('Enter a group name of 1 to 60 characters')
    if (executionMode !== 'serial' && executionMode !== 'parallel') throw new Error('Unknown execution mode')
    if (!Number.isInteger(turnLimit) || turnLimit < 1 || turnLimit > PROJECT_GROUP_MAX_TURN_LIMIT) throw new Error('Invalid turn limit')
    if (input.members.length > PROJECT_GROUP_MAX_MEMBERS) throw new Error('Too many project group members')
    if (input.id) {
      const previous = this.require(input.id)
      if (previous.projectPath !== input.projectPath) throw new Error('The group belongs to a different project')
      if (this.summary(previous).busy) throw new Error('Wait for the group or stop it before editing')
    }
    const id = input.id ?? randomUUID()
    this.store.save({ id, projectPath: input.projectPath, name, executionMode, turnLimit }, resolve)
    this.states.delete(id)
    this.deps.changed(input.projectPath, id)
    this.deps.notifySessionList(input.projectPath)
    return this.summary(this.require(id))
  }

  async remove(id: string): Promise<void> {
    const row = this.require(id)
    const stopped = this.stop(id)
    this.store.remove(id)
    this.states.delete(id)
    this.deps.changed(row.projectPath, id)
    await stopped
  }

  post(id: string, content: string, mentions?: readonly RoomStructuredMention[], attachments?: readonly ImageAttachment[]): void {
    const row = this.require(id)
    content = content.trim()
    validateTurnAttachments(attachments, content)
    if ((!content && !attachments?.length) || content.length > ROOM_MESSAGE_MAX) throw new Error('Invalid group message length')
    const state = this.state(id)
    if (state.stopping) throw new Error('The group is still stopping')
    state.errors.clear()
    this.enqueue(id, this.store.append(id, { kind: 'user' }, content, mentions, attachments))
    this.deps.changed(row.projectPath, id)
    this.pump(id)
  }

  private enqueue(id: string, message: ProjectGroupMessage): void {
    const state = this.state(id)
    for (const memberId of message.mentions) {
      if (!state.pending.some((job) => job.memberId === memberId && !job.sync)) state.pending.push({ memberId })
    }
  }

  sync(id: string, memberId: string): Promise<void> {
    const row = this.require(id)
    if (!this.store.members(id).some((member) => member.id === memberId)) throw new Error('Project group member no longer exists')
    const state = this.state(id)
    if (state.stopping) throw new Error('The group is still stopping')
    return new Promise((resolve, reject) => {
      state.pending.push({ memberId, sync: { resolve, reject } })
      this.deps.changed(row.projectPath, id)
      this.pump(id)
    })
  }

  async compact(id: string, options?: ProjectGroupCompactOptions): Promise<ProjectGroupCompactResult> {
    const row = this.require(id)
    const currentSummary = this.summary(row)
    if (currentSummary.busy) throw new Error('Wait for the current group turn to finish before compacting')
    const compactSeq = row.compactSeq ?? 0
    const uncompacted = this.store.messages(id, compactSeq)
    if (uncompacted.length === 0) throw new Error('No new group messages to compact')
    const targetSeq = uncompacted.at(-1)!.seq
    const memberId = options?.memberId?.trim()
    const member = memberId ? currentSummary.members.find((candidate) => candidate.id === memberId) : undefined
    if (memberId && !member) throw new Error('Project group member no longer exists')

    let text = ''
    let mode: 'agent' | 'local' = 'local'
    let summarizerName: string | undefined
    let fallbackReason: string | undefined

    this.compacting.add(id)
    this.deps.changed(row.projectPath, id)
    try {
      if (member) {
        if (!this.deps.summarize) {
          fallbackReason = 'Agent summarization is unavailable'
        } else {
          try {
            const generated = (await this.deps.summarize({
              group: currentSummary,
              member,
              messages: uncompacted,
              previousSummary: row.compactSummary,
            })).trim()
            if (generated) {
              text = generated
              mode = 'agent'
              summarizerName = member.name
            } else {
              fallbackReason = 'Empty summary returned'
            }
          } catch (error) {
            fallbackReason = error instanceof Error ? error.message : String(error)
          }
        }
      }
      if (!text) {
        text = buildProjectGroupCompactSummary(uncompacted, row.compactSummary)
      }
      if (!this.store.get(id)) throw new Error('Project group no longer exists')
      this.store.compact(id, targetSeq, text)
    } finally {
      this.compacting.delete(id)
      this.deps.changed(row.projectPath, id)
    }
    return {
      summary: this.summary(this.require(id)),
      mode,
      summarizerName,
      fallbackReason,
      compactedCount: uncompacted.length,
    }
  }

  async stop(id: string): Promise<void> {
    const row = this.require(id)
    const state = this.state(id)
    state.stopping = state.active.size > 0
    for (const job of state.pending.splice(0)) job.sync?.reject(new Error('Group stopped'))
    const stopping = Promise.allSettled([...state.active.values()].map(async (run) => {
      if (run.canceled) return
      run.canceled = true
      run.draft = undefined
      try { await run.interrupt?.() }
      finally { run.onStopped?.() }
    }))
    this.deps.changed(row.projectPath, id)
    await stopping
  }

  markRead(id: string, seq: number): void {
    const row = this.require(id)
    if (Number.isSafeInteger(seq) && seq >= 0 && this.store.markRead(id, seq)) this.deps.changed(row.projectPath, id)
  }

  private pump(id: string): void {
    const row = this.store.get(id)
    const state = this.states.get(id)
    if (!row || !state || state.stopping) return
    const serial = row.executionMode === 'serial'
    const members = this.store.members(id)
    let turns = row.agentTurnsSinceUser
    for (const job of [...state.pending]) {
      const member = members.find((candidate) => candidate.id === job.memberId)
      // Keep the group's serial order and also protect the checkout the session runs in.
      const paths = [row.projectPath]
      if (member?.projectPath && member.projectPath !== row.projectPath) paths.push(member.projectPath)
      const blocked = paths.some(path => {
        const active = this.activeProjects.get(path)
        return active && (serial || active.serial)
      })
      if (blocked) {
        if (serial) break
        continue
      }
      if (member && this.activeSessions.has(member.sessionId)) continue
      state.pending.splice(state.pending.indexOf(job), 1)
      if (!member) {
        job.sync?.reject(new Error('Project group member no longer exists'))
        continue
      }
      if (this.store.cursor(id, member.id) >= row.lastSeq) {
        job.sync?.resolve()
        continue
      }
      if (!job.sync && turns >= row.turnLimit) continue
      if (!job.sync) {
        turns++
        this.store.incrementTurns(id)
      }
      const run: Running = {
        canceled: false,
        draft: job.sync ? undefined : { memberId: member.id, turnId: randomUUID(), text: '', revision: 0 },
      }
      state.errors.delete(member.id)
      state.active.set(member.id, run)
      this.activeSessions.add(member.sessionId)
      for (const path of paths) {
        const project = this.activeProjects.get(path) ?? { serial, count: 0 }
        project.count++
        this.activeProjects.set(path, project)
      }
      void this.run(row, member, members, job, run).catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error))
        if (!run.canceled) state.errors.set(member.id, failure.message)
        job.sync?.reject(failure)
      }).finally(() => {
        state.active.delete(member.id)
        if (!state.active.size) state.stopping = false
        this.activeSessions.delete(member.sessionId)
        for (const path of paths) {
          const project = this.activeProjects.get(path)!
          if (--project.count === 0) this.activeProjects.delete(path)
        }
        for (const path of paths) this.deps.notifySessionList(path)
        this.deps.changed(row.projectPath, id)
        for (const [waitingId, waiting] of this.states) {
          if (waiting.pending.length) this.pump(waitingId)
        }
      })
    }
    this.deps.changed(row.projectPath, id)
  }

  private async run(row: GroupRow, member: ProjectGroupMember, members: ProjectGroupMember[], job: Job, run: Running): Promise<void> {
    const cursor = this.store.cursor(row.id, member.id)
    const compactSeq = row.compactSeq ?? 0
    const after = Math.max(cursor, compactSeq)
    const messages = selectProjectGroupTurnMessages(this.store.messages(row.id, after), cursor, compactSeq)
    const includeCompactSummary = Boolean(row.compactSummary && cursor < compactSeq)
    const through = messages.at(-1)?.seq ?? (includeCompactSummary ? compactSeq : undefined)
    if (through === undefined) { job.sync?.resolve(); return }
    const { sessions } = this.deps
    const checkAvailable = (session: Session | null) => {
      if (run.canceled) throw new Error('Group stopped')
      if (session && (session.isStreaming() || session.getPendingInteractions().length || session.lease.isExternal)) {
        throw new Error(`${member.name}'s session is busy or controlled by another device`)
      }
    }
    let ended: ReturnType<typeof turnEnded> | undefined
    let completed: Promise<'idle' | 'error' | 'timeout'> | undefined
    let start = 0
    let unsubscribe: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let accepted = false
    const replayIds = new Set<string>()
    const liveIds = new Set<string>()
    const clearDraft = () => {
      if (!run.draft) return
      run.draft = undefined
      this.deps.changed(row.projectPath, row.id)
    }
    try {
      const live = sessions.getSession(member.sessionId)
      checkAvailable(live)
      const session = live ?? runHostReaction(() => sessions.resumeSession(member.sessionId, { passive: true }))
      checkAvailable(session)
      const { modelPrompt, displayTranscript } = formatProjectGroupTurnPrompt({
        member, members, messages, sync: Boolean(job.sync),
        fileRoot: member.projectPath && member.projectPath !== row.projectPath ? row.projectPath : undefined,
        compactSummary: row.compactSummary, includeCompactSummary,
      })
      const images = messages.flatMap(message => message.attachments ?? [])
      validateTurnAttachments(images, modelPrompt)
      const result = await runHostReaction(() => session.send({
        content: modelPrompt,
        images: images.length ? images : undefined,
        userMessageContent: [
          { type: 'text', text: displayTranscript },
          ...images.map(({ name, id, mimeType }) => ({
            type: mimeType === 'application/pdf' ? 'document' as const : 'image' as const, name, id,
          })),
        ],
        clientMessageId: `project-group-${randomUUID()}`, source: 'collaboration',
      }, {
        providerOrigin: 'host',
        beforeInput: () => {
          checkAvailable(session)
          start = session.snapshot.messages.length
          ended = turnEnded(sessions, member.sessionId, 25 * 60_000)
          run.interrupt = () => runHostReaction(() => session.interrupt())
          // Subscribe before send can block. Read reduced text so replacements and
          // multiple assistant blocks have the same semantics as the final reply.
          unsubscribe = sessions.onAny((id, event, replay) => {
            if (id !== member.sessionId || run.canceled) return
            if (replay || (event.type === 'content_delta' && event.isReplay)) {
              if (event.type === 'message_start') replayIds.add(event.message.id)
              if (event.type === 'content_delta') replayIds.add(event.messageId)
              return
            }
            if (!accepted) return
            if (event.type === 'message_interrupted') {
              run.canceled = true
              clearDraft()
              run.onStopped?.()
              return
            }
            if (!run.draft) return
            if (event.type === 'content_delta' && event.delta.type === 'text') liveIds.add(event.messageId)
            else if (event.type === 'message_start' && event.message.role === 'assistant') liveIds.add(event.message.id)
            else if (event.type !== 'message_complete') return
            if (timer) return
            timer = setTimeout(() => {
              timer = undefined
              if (!run.draft) return
              const reply = assistantReply(session.snapshot.messages.slice(start).filter(message => liveIds.has(message.id)))
              const text = isProjectGroupPass(reply) ? '' : reply
              if (text === run.draft.text) return
              run.draft = { ...run.draft, text, revision: run.draft.revision + 1 }
              this.deps.draft(row.id, run.draft)
            }, 40)
          })
          completed = ended.done.then(async (outcome) => {
            if (outcome !== 'idle') clearDraft()
            if (outcome === 'timeout') await run.interrupt?.().catch(() => false)
            return outcome
          })
        },
        onInputAccepted: () => {
          accepted = true
          if (this.store.get(row.id) && this.store.members(row.id).some((item) => item.id === member.id)) this.store.advance(row.id, member.id, through)
        },
      }))
      if (run.canceled) throw new Error('Group stopped')
      if (!completed || result?.duplicate) throw new Error('The session did not accept the group message')
      const stopped = new Promise<void>((resolve) => { run.onStopped = resolve })
      const outcome = await Promise.race([completed, stopped])
      if (run.canceled) throw new Error('Group stopped')
      if (outcome !== 'idle') throw new Error(`Group turn ${outcome}`)
      if (job.sync) { job.sync.resolve(); return }
      const reply = assistantReply(session.snapshot.messages.slice(start)
        .filter(message => !replayIds.has(message.id) || liveIds.has(message.id)))
      if (!reply || isProjectGroupPass(reply) || !this.store.members(row.id).some((item) => item.id === member.id)) return
      const message = this.store.append(row.id, { kind: 'agent', memberId: member.id }, reply)
      this.enqueue(row.id, message)
    } finally {
      unsubscribe?.()
      clearTimeout(timer)
      run.draft = undefined
      ended?.cancel()
      run.interrupt = undefined
    }
  }
}
