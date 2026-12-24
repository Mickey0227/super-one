import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { projectGroupSessionTitle } from './project-group-labels'
import { ArrowDown, Check, Copy, FileText, Loader2, Minimize2, Pencil, RefreshCw, Sparkles, Trash2, X } from 'lucide-react'
import { RoomLogPresenter } from '@superone/chat-view/presenters/RoomLog'
import type { RoomMember, RoomMessage } from '@superone/shared/bot-rooms'
import { HARNESS_CAPABILITIES } from '@superone/shared/harness/harness-capabilities'
import type { ProjectGroupCompactResult, ProjectGroupMember, ProjectGroupMemberModelPatch, ProjectGroupMemberModels, ProjectGroupsAPI, ProjectGroupSummary } from '@superone/shared/project-groups'
import { Button } from '@superone/ui/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@superone/ui/components/ui/dialog'
import { useProjectGroup } from '@/lib/project-groups/use-project-groups'
import { tryCopy } from '@/lib/clipboard'
import { RoomChatInput } from '../chat/composer/RoomChatInput'
import { clearRoomDraft } from '@/stores/room-drafts'
import { DesktopUserBubblePorts } from '../chat/transcript/user-bubble-ports'
import { useRoomScroll } from '../rooms/use-room-scroll'
import { ProjectGroupEditorDialog } from './ProjectGroupEditorDialog'

export interface ProjectGroupViewProps {
  id: string
  api: ProjectGroupsAPI
  projectName: (path: string) => string
  onOpenMember: (projectPath: string, sessionId: string) => Promise<void>
  onRemoved: () => void
  renderMarkdown?: (text: string) => ReactNode
  markRead?: boolean
}

/** One member chip's model and effort pickers: compact enough for the header bar. */
const chipSelect = 'h-6 max-w-[9rem] min-w-0 rounded border border-input bg-background px-1 text-xs disabled:opacity-50'

export function ProjectGroupView({ id, api, projectName, onOpenMember, onRemoved, renderMarkdown, markRead = true }: ProjectGroupViewProps) {
  const { t } = useTranslation()
  const { data, error, reload, streamingReplies } = useProjectGroup(id, api)
  const summary = data?.summary
  const messages = useMemo<RoomMessage[] | null>(() => data?.messages.map(({ groupId, sender, ...message }) => ({
    ...message, roomId: groupId, sender: sender.kind === 'user' ? sender : { kind: 'bot', botId: sender.memberId },
  })) ?? null, [data?.messages])
  const members = useMemo<RoomMember[]>(() => summary?.members.map(({ id: botId, name, slug }) => ({ botId, name, slug })) ?? [], [summary?.members])
  const logMembers = useMemo(() => {
    const result = new Map(members.map((member) => [member.botId, member]))
    for (const { sender, senderName } of data?.messages ?? []) {
      if (sender.kind === 'agent' && senderName && !result.has(sender.memberId)) result.set(sender.memberId, { botId: sender.memberId, name: senderName, slug: '' })
    }
    return [...result.values()]
  }, [members, data?.messages])
  const { viewportRef, contentRef, atBottom, reading, newCount, scrollToBottom } = useRoomScroll(messages)
  const [editing, setEditing] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [compacting, setCompacting] = useState(false)
  const [compactingTarget, setCompactingTarget] = useState<string | null>(null)
  const [choosingCompact, setChoosingCompact] = useState(false)
  const [viewingCompactSummary, setViewingCompactSummary] = useState(false)
  const [copiedSummary, setCopiedSummary] = useState(false)
  const [compactNotice, setCompactNotice] = useState<{ kind: 'success' | 'fallback'; text: string } | null>(null)
  const [showCompactSummary, setShowCompactSummary] = useState(false)
  const [syncing, setSyncing] = useState<string[]>([])
  const [actionError, setActionError] = useState('')
  const [memberModels, setMemberModels] = useState<ProjectGroupMemberModels[]>([])
  const [modelsError, setModelsError] = useState('')
  const [savingMember, setSavingMember] = useState('')
  const busy = Boolean(summary?.busy)
  // Members whose DSH session another client holds open: their turn is saved
  // here and written to the native session on the next one.
  const deferredNames = (summary?.deferredWriteback ?? [])
    .map((memberId) => summary?.members.find((member) => member.id === memberId)?.name)
    .filter((name): name is string => Boolean(name))
  const memberKey = summary?.members.map((member) => `${member.id}:${member.sessionId}`).join('|') ?? ''

  const lastSeq = summary?.lastSeq
  const unread = summary?.unread
  useEffect(() => {
    if (reading && markRead && unread && lastSeq !== undefined) void api.markRead(id, lastSeq).catch(() => {})
  }, [api, id, lastSeq, markRead, reading, unread])

  const run = async (action: () => Promise<void>) => {
    setActionError('')
    try { await action() }
    catch (cause) { setActionError(String(cause)) }
  }

  // Every member's pick lives in its own 1v1 session, so the catalog is read per
  // member and refreshed whenever the roster or the running turn changes.
  useEffect(() => {
    if (!summary) return
    let live = true
    api.memberModels(id).then((list) => {
      if (!live) return
      setMemberModels(list)
      setModelsError('')
    }, (cause) => { if (live) setModelsError(String(cause)) })
    return () => { live = false }
  }, [api, id, memberKey, busy, summary])

  const saveMemberModel = async (member: ProjectGroupMember, patch: ProjectGroupMemberModelPatch) => {
    setSavingMember(member.id)
    try {
      const updated = await api.selectMemberModel(id, member.id, patch)
      setMemberModels((current) => current.map((entry) => entry.memberId === updated.memberId ? updated : entry))
    } finally { setSavingMember('') }
  }

  const sync = (member: ProjectGroupMember) => run(async () => {
    setSyncing((current) => [...current, member.id])
    try { await api.sync(id, member.id) }
    finally { setSyncing((current) => current.filter((item) => item !== member.id)) }
  })

  // Switching the model drops the effort the new one does not offer, so a turn
  // never starts with a combination the harness would reject.
  const changeModel = (member: ProjectGroupMember, model: string, entry: ProjectGroupMemberModels) => run(async () => {
    const picked = entry.models.find((item) => item.id === model)
    const effort = picked && entry.effort && picked.efforts.includes(entry.effort) ? entry.effort : null
    await saveMemberModel(member, { model: picked?.id ?? null, effort })
  })

  const changeEffort = (member: ProjectGroupMember, effort: string, entry: ProjectGroupMemberModels) => run(async () => {
    await saveMemberModel(member, { model: entry.model, effort: effort || null })
  })

  if (!summary) {
    return <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-sm text-muted-foreground">
      {error ? <>
        <p role="alert">{t('projectGroups.loadFailed')} {error}</p>
        <Button size="sm" variant="outline" onClick={reload}>{t('common.retry')}</Button>
      </> : data === null ? <p role="status">{t('projectGroups.unavailable')}</p> : <Loader2 aria-label={t('common.loading')} className="size-5 animate-spin" />}
    </div>
  }

  const compactWith = (member?: ProjectGroupMember) => run(async () => {
    setChoosingCompact(false)
    setCompactNotice(null)
    setCompacting(true)
    setCompactingTarget(member?.name ?? null)
    try {
      const result: ProjectGroupCompactResult = await api.compact(id, member ? { memberId: member.id } : undefined)
      await reload()
      if (result.mode === 'agent') {
        setCompactNotice({
          kind: 'success',
          text: t('projectGroups.compactDoneAgent', { name: result.summarizerName ?? member?.name ?? '', count: result.compactedCount }),
        })
      } else if (result.fallbackReason && member) {
        setCompactNotice({
          kind: 'fallback',
          text: t('projectGroups.compactDoneFallback', { name: member.name, reason: result.fallbackReason, count: result.compactedCount }),
        })
      } else {
        setCompactNotice({
          kind: 'success',
          text: t('projectGroups.compactDoneLocal', { count: result.compactedCount }),
        })
      }
    } finally {
      setCompacting(false)
      setCompactingTarget(null)
    }
  })

  const copySummary = () => {
    if (!summary.compactSummary) return
    tryCopy(summary.compactSummary)
    setCopiedSummary(true)
    setTimeout(() => setCopiedSummary(false), 1800)
  }

  const hasCompactSummary = Boolean(summary.compactSeq && summary.compactSeq > 0 && summary.compactSummary)
  const alreadyCompacted = Boolean(summary.compactSeq && summary.compactSeq > 0 && summary.lastSeq <= summary.compactSeq)

  const remove = () => run(async () => {
    setDeleting(true)
    try { await api.remove(id); clearRoomDraft(`project-group:${id}`); onRemoved() }
    finally { setDeleting(false); setConfirmingDelete(false) }
  })

  const project = { path: summary.projectPath, name: projectName(summary.projectPath) }
  return (
    <section aria-label={summary.name} className="chat-transcript-layout flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="z-20 flex flex-wrap items-center gap-2 border-b border-border bg-card px-4 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs text-muted-foreground">{project.name}</p>
          <h2 className="truncate text-sm font-semibold" title={summary.name}>{summary.name}</h2>
        </div>
        <span className="text-xs text-muted-foreground">{t(`projectGroups.${summary.executionMode}`)}</span>
        <div className="flex flex-col items-end gap-0.5">
          <Button size="sm" variant="ghost" aria-label={t('projectGroups.compact')} title={alreadyCompacted ? t('projectGroups.compactStatusBadge', { count: summary.compactSeq }) : t('projectGroups.compact')}
            disabled={summary.busy || compacting || summary.lastSeq <= (summary.compactSeq ?? 0)} onClick={() => setChoosingCompact(true)}>
            {compacting
              ? <><Loader2 data-icon="inline-start" className="animate-spin" />{compactingTarget ? t('projectGroups.compactingWith', { name: compactingTarget }) : t('projectGroups.compacting')}</>
              : alreadyCompacted
                ? <><Check data-icon="inline-start" className="text-emerald-600 dark:text-emerald-400" />{t('projectGroups.compacted')}</>
                : <><Minimize2 data-icon="inline-start" />{t('projectGroups.compact')}</>}
          </Button>
          {hasCompactSummary && (
            <button type="button" className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              onClick={() => setViewingCompactSummary(true)}>
              <FileText className="size-3" />
              <span>{t('projectGroups.showCompactSummary')}</span>
              <span className="text-muted-foreground/70">({t('projectGroups.compactStatusBadge', { count: summary.compactSeq })})</span>
            </button>
          )}
        </div>
        <Button size="icon" variant="ghost" aria-label={t('projectGroups.edit')} disabled={summary.busy} onClick={() => setEditing(true)}><Pencil /></Button>
        <Button size="icon" variant="ghost" aria-label={t('projectGroups.delete')} onClick={() => setConfirmingDelete(true)}><Trash2 /></Button>
        <div className="flex w-full min-w-0 flex-wrap gap-1.5">
          {summary.members.map((member) => {
            const entry = memberModels.find((item) => item.memberId === member.id)
            const efforts = entry?.models.find((item) => item.id === entry.model)?.efforts ?? []
            const disabled = busy || savingMember === member.id
            const harnessName = HARNESS_CAPABILITIES[member.harnessId].displayName
            const sessionTitle = projectGroupSessionTitle(member, summary.projectPath, member.sessionTitle)
            const fullSubtitle = sessionTitle ? `${harnessName} · ${sessionTitle}` : harnessName
            const compactSubtitle = member.name === harnessName ? sessionTitle : fullSubtitle
            return (
              <div key={member.id} className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-md border border-border px-1">
                <Button size="sm" variant="ghost" className="h-auto min-w-0 max-w-56 flex-col items-start gap-0 py-1 leading-tight" title={fullSubtitle} onClick={() => void run(() => onOpenMember(member.projectPath ?? project.path, member.sessionId))}>
                  <span className="max-w-full truncate">{member.name}</span>
                  {compactSubtitle && <span className="max-w-full truncate text-[10px] font-normal text-muted-foreground">{compactSubtitle}</span>}
                </Button>
                <Button size="sm" variant="ghost" aria-label={t('projectGroups.syncMember', { name: member.name })} disabled={syncing.includes(member.id)} onClick={() => void sync(member)}>
                  <RefreshCw data-icon="inline-start" />{t('projectGroups.sync')}
                </Button>
                {entry?.error && <span className="px-1 text-xs text-muted-foreground" title={entry.error}>{t('projectGroups.modelUnavailable')}</span>}
                {/* A harness without a model list (ACP agents) has nothing to pick. */}
                {entry && !entry.error && (entry.models.length > 0 || entry.model) && <>
                  <select className={chipSelect} aria-label={t('projectGroups.modelFor', { name: member.name })}
                    value={entry.model ?? ''} disabled={disabled} onChange={(event) => void changeModel(member, event.target.value, entry)}>
                    <option value="">{t('projectGroups.modelDefault')}</option>
                    {entry.model && !entry.models.some((model) => model.id === entry.model) && <option value={entry.model}>{entry.model}</option>}
                    {entry.models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
                  </select>
                  {efforts.length > 0 && <select className={chipSelect} aria-label={t('projectGroups.effortFor', { name: member.name })}
                    value={entry.effort ?? ''} disabled={disabled} onChange={(event) => void changeEffort(member, event.target.value, entry)}>
                    <option value="">{t('projectGroups.effortDefault')}</option>
                    {efforts.map((effort) => <option key={effort} value={effort}>{effort}</option>)}
                  </select>}
                </>}
              </div>
            )
          })}
          {modelsError && <p role="alert" className="w-full break-words text-xs text-destructive">{modelsError}</p>}
        </div>
      </header>
      {compactNotice && (
        <div role="status" className={`flex flex-wrap items-center justify-between gap-2 border-b px-4 py-1.5 text-xs ${compactNotice.kind === 'fallback' ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200' : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'}`}>
          <span className="inline-flex items-center gap-1.5">
            <Check className="size-3.5 shrink-0" />
            <span>{compactNotice.text}</span>
          </span>
          <div className="flex items-center gap-2">
            {hasCompactSummary && (
              <button type="button" className="font-medium underline underline-offset-2 hover:opacity-80" onClick={() => setViewingCompactSummary(true)}>
                {t('projectGroups.showCompactSummary')}
              </button>
            )}
            <button type="button" aria-label={t('common.close')} className="opacity-70 hover:opacity-100" onClick={() => setCompactNotice(null)}>
              <X className="size-3.5" />
            </button>
          </div>
        </div>
      )}
      <div ref={viewportRef} className="min-h-0 flex-1 overflow-y-auto">
        <div ref={contentRef} className="mx-auto w-full max-w-4xl px-4 py-4">
          {Boolean(summary.compactSeq && summary.compactSeq > 0) && (
            <div className="mb-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{t('projectGroups.compactAnchor', { count: summary.compactSeq })}</span>
                {summary.compactSummary && (
                  <button type="button" className="underline-offset-2 hover:text-foreground hover:underline"
                    onClick={() => setShowCompactSummary((v) => !v)}>
                    {showCompactSummary ? t('projectGroups.hideCompactSummary') : t('projectGroups.showCompactSummary')}
                  </button>
                )}
              </div>
              {showCompactSummary && summary.compactSummary && (
                <pre className="mt-2 whitespace-pre-wrap break-words font-sans text-xs text-foreground/80">{summary.compactSummary}</pre>
              )}
            </div>
          )}
          {messages?.length ? <DesktopUserBubblePorts>
            <RoomLogPresenter messages={messages} members={logMembers} replyingBotIds={summary.activeMemberIds} streamingReplies={streamingReplies} renderMarkdown={renderMarkdown} onCopy={tryCopy} />
          </DesktopUserBubblePorts> : <p className="py-8 text-center text-sm text-muted-foreground">{t('projectGroups.empty')}</p>}
          {summary.agentTurnsSinceUser >= summary.turnLimit && !summary.busy && <p role="status" className="text-sm text-muted-foreground">{t('projectGroups.limitReached')}</p>}
          {summary.errors.map(({ memberId, detail }) => <p key={memberId} role="alert" className="break-words text-sm text-destructive">{detail}</p>)}
          {actionError && <p role="alert" className="break-words text-sm text-destructive">{actionError}</p>}
        </div>
      </div>
      {!atBottom && <div className="flex justify-center">
        <Button size="sm" variant="outline" aria-label={t('rooms.jumpToLatest')} onClick={scrollToBottom}>
          <ArrowDown data-icon="inline-start" />{newCount > 0 && t('rooms.newMessages', { count: newCount })}
        </Button>
      </div>}
      {deferredNames.length > 0 && <p role="status" className="border-t border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
        {t('projectGroups.writebackDeferred', { names: deferredNames.join(', ') })}
      </p>}
      <RoomChatInput enableAttachments draftKey={`project-group:${id}`} members={members} projectPath={summary.projectPath} placeholder={t('projectGroups.composerPlaceholder')} replying={summary.busy}
        onSend={(text, options) => api.post(id, text, options?.mentions, options?.attachments)} onStop={() => run(() => api.stop(id))} />
      {editing && <ProjectGroupEditorDialog project={project} projects={[]} group={summary} api={api} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />}
      {choosingCompact && <Dialog open onOpenChange={(open) => { if (!open && !compacting) setChoosingCompact(false) }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{t('projectGroups.compactDialogTitle')}</DialogTitle>
            <DialogDescription>{t('projectGroups.compactDialogDescription')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 py-1">
            {summary.members.map((member) => {
              const entry = memberModels.find((item) => item.memberId === member.id)
              const harnessName = HARNESS_CAPABILITIES[member.harnessId].displayName
              const modelLabel = entry?.models.find((m) => m.id === entry.model)?.label ?? entry?.model ?? ''
              const meta = modelLabel ? `${harnessName} · ${modelLabel}` : harnessName
              return (
                <button key={member.id} type="button" disabled={compacting}
                  className="flex w-full items-start gap-2.5 rounded-md border border-border bg-card px-3 py-2 text-left transition-colors hover:bg-accent disabled:opacity-50"
                  onClick={() => void compactWith(member)}>
                  <Sparkles className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium">{member.name}</span>
                      <span className="truncate text-[11px] text-muted-foreground">{meta}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">{t('projectGroups.compactMemberHint')}</p>
                  </div>
                </button>
              )
            })}
            <button type="button" disabled={compacting}
              className="flex w-full items-start gap-2.5 rounded-md border border-dashed border-border bg-muted/30 px-3 py-2 text-left transition-colors hover:bg-accent disabled:opacity-50"
              onClick={() => void compactWith(undefined)}>
              <Minimize2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <span className="text-sm font-medium">{t('projectGroups.compactLocalOption')}</span>
                <p className="text-xs text-muted-foreground">{t('projectGroups.compactLocalHint')}</p>
              </div>
            </button>
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={compacting} onClick={() => setChoosingCompact(false)}>{t('common.cancel')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {viewingCompactSummary && summary.compactSummary && <Dialog open onOpenChange={(open) => { if (!open) setViewingCompactSummary(false) }}>
        <DialogContent className="flex max-h-[80vh] max-w-2xl flex-col">
          <DialogHeader>
            <DialogTitle>{t('projectGroups.compactSummaryTitle')}</DialogTitle>
            <DialogDescription>{t('projectGroups.compactSummarySubtitle', { count: summary.compactSeq ?? 0 })}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto rounded-md border border-border bg-muted/30 p-3 text-sm">
            {renderMarkdown
              ? renderMarkdown(summary.compactSummary)
              : <pre className="whitespace-pre-wrap break-words font-sans text-xs text-foreground/90">{summary.compactSummary}</pre>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={copySummary}>
              {copiedSummary ? <><Check data-icon="inline-start" />{t('projectGroups.compactCopied')}</> : <><Copy data-icon="inline-start" />{t('projectGroups.compactCopySummary')}</>}
            </Button>
            <Button onClick={() => setViewingCompactSummary(false)}>{t('common.close')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {confirmingDelete && <Dialog open onOpenChange={(open) => { if (!open && !deleting) setConfirmingDelete(false) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('projectGroups.delete')}</DialogTitle><DialogDescription>{t('projectGroups.deletePrompt')}</DialogDescription></DialogHeader>
          <DialogFooter>
            <Button variant="outline" disabled={deleting} onClick={() => setConfirmingDelete(false)}>{t('common.cancel')}</Button>
            <Button variant="destructive" disabled={deleting} onClick={() => void remove()}>{t('projectGroups.delete')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
    </section>
  )
}
