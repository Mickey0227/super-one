import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronUp, Plus, X } from 'lucide-react'
import { Button } from '@superone/ui/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@superone/ui/components/ui/dialog'
import { Input } from '@superone/ui/components/ui/input'
import { HARNESS_CAPABILITIES } from '@superone/shared/harness/harness-capabilities'
import { PROJECT_GROUP_DEFAULT_TURN_LIMIT, PROJECT_GROUP_MAX_MEMBERS, PROJECT_GROUP_MAX_TURN_LIMIT, type NativeSessionCandidate, type NativeSessionHarness, type ProjectGroupExecutionMode, type ProjectGroupMemberInput, type ProjectGroupsAPI, type ProjectGroupSummary } from '@superone/shared/project-groups'
import { projectGroupSessionTitle } from './project-group-labels'

type Project = { path: string; name: string }
type DraftMember = { key: string; defaultName: string; subtitle: string; searchText?: string; input: ProjectGroupMemberInput }
type Options = Awaited<ReturnType<ProjectGroupsAPI['options']>>
const nativeHarnesses: NativeSessionHarness[] = ['codex', 'acp-antigravity', 'dsh']
const selectClass = 'h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm'

export function ProjectGroupEditorDialog({ project, projects, group, api, onClose, onSaved }: {
  project: Project; projects: Project[]; group?: ProjectGroupSummary; api: ProjectGroupsAPI
  onClose: () => void; onSaved: (group: ProjectGroupSummary) => void
}) {
  const { t } = useTranslation()
  const [path, setPath] = useState(project.path)
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-4xl" aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{t(group ? 'projectGroups.edit' : 'projectGroups.create')}</DialogTitle></DialogHeader>
        <label className="grid gap-1 text-sm">
          {t('projectGroups.project')}
          <select className={selectClass} value={path} disabled={Boolean(group)} onChange={(event) => setPath(event.target.value)}>
            {[project, ...projects.filter((item) => item.path !== project.path)].map((item) => (
              <option key={item.path} value={item.path}>{item.name}</option>
            ))}
          </select>
        </label>
        <GroupFields key={path} path={path} group={group} api={api} onClose={onClose} onSaved={onSaved} />
      </DialogContent>
    </Dialog>
  )
}

function GroupFields({ path, group, api, onClose, onSaved }: {
  path: string; group?: ProjectGroupSummary; api: ProjectGroupsAPI; onClose: () => void; onSaved: (group: ProjectGroupSummary) => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState(group?.name ?? '')
  const [mode, setMode] = useState<ProjectGroupExecutionMode>(group?.executionMode ?? 'serial')
  const [limit, setLimit] = useState(String(group?.turnLimit ?? PROJECT_GROUP_DEFAULT_TURN_LIMIT))
  const [members, setMembers] = useState<DraftMember[]>(() => group?.members.map((member) => {
    const harnessName = HARNESS_CAPABILITIES[member.harnessId].displayName
    const sessionTitle = projectGroupSessionTitle(member, path, member.sessionTitle)
    return {
      key: member.sessionId,
      defaultName: harnessName,
      subtitle: sessionTitle ? `${harnessName} · ${sessionTitle}` : harnessName,
      input: { kind: 'existing', sessionId: member.sessionId, name: member.name },
    }
  }) ?? [])
  const [options, setOptions] = useState<Options>()
  const [optionError, setOptionError] = useState('')
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void api.options(path).then((value) => { if (active) setOptions(value) }, (cause) => {
      if (active) setOptionError(String(cause))
    })
    return () => { active = false }
  }, [api, path, revision])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving || !name.trim()) return
    setSaving(true)
    setError('')
    try {
      onSaved(await api.save({ id: group?.id, projectPath: path, name, executionMode: mode, turnLimit: Number(limit), members: members.map((member) => member.input) }))
    } catch (cause) { setError(String(cause)) }
    finally { setSaving(false) }
  }

  return (
    <form className="grid min-w-0 gap-4" onSubmit={(event) => void submit(event)}>
      <label className="grid gap-1 text-sm">
        {t('projectGroups.name')}
        <Input value={name} onChange={(event) => setName(event.target.value)} required maxLength={60} />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="grid gap-1 text-sm">
          {t('projectGroups.mode')}
          <select className={selectClass} value={mode} onChange={(event) => setMode(event.target.value === 'parallel' ? 'parallel' : 'serial')}>
            <option value="serial">{t('projectGroups.serial')}</option>
            <option value="parallel">{t('projectGroups.parallel')}</option>
          </select>
        </label>
        <label className="grid gap-1 text-sm">
          {t('projectGroups.limit')}
          <Input type="number" min={1} max={PROJECT_GROUP_MAX_TURN_LIMIT} required value={limit} onChange={(event) => setLimit(event.target.value)} />
        </label>
      </div>
      <fieldset disabled={saving} className="grid min-w-0 gap-4 md:grid-cols-2">
        <legend className="sr-only">{t('projectGroups.members')}</legend>
        <div className="min-w-0">
            {optionError ? <div className="flex flex-wrap items-center gap-2" role="alert">
              <span className="break-all text-xs text-destructive">{optionError}</span>
              <Button size="sm" type="button" variant="outline" onClick={() => { setOptionError(''); setRevision((current) => current + 1) }}>{t('common.retry')}</Button>
            </div> : options ? (
              <MemberPicker api={api} path={path} options={options} members={members}
                onChange={setMembers} />
            ) : <span role="status" className="text-sm text-muted-foreground">{t('common.loading')}</span>}
        </div>
        <div className="min-w-0 space-y-3 border-t pt-3 md:border-t-0 md:border-l md:pt-0 md:pl-4">
          <h3 className="flex justify-between text-sm font-medium" aria-live="polite">
            {t('projectGroups.selectedMembers')}
            <span className="tabular-nums">{members.length} / {PROJECT_GROUP_MAX_MEMBERS}</span>
          </h3>
          {!members.length && <p className="text-sm text-muted-foreground">{t('projectGroups.memberHint')}</p>}
          {members.length >= PROJECT_GROUP_MAX_MEMBERS && <p role="status" className="text-sm">{t('projectGroups.memberLimit')}</p>}
          <div className="max-h-72 space-y-2 overflow-y-auto p-1">
            {members.map((member, index) => (
              <div key={member.key} className="flex items-center gap-1">
                <span className="w-5 text-center text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                <div className="min-w-0 flex-1">
                  <Input aria-label={t('projectGroups.memberName')} placeholder={member.defaultName} value={member.input.name ?? ''} maxLength={60}
                    onChange={(event) => setMembers((current) => current.map((item) => item.key === member.key ? { ...item, input: { ...item.input, name: event.target.value } } : item))} />
                  <p className="truncate text-xs text-muted-foreground" title={member.subtitle}>{member.subtitle}</p>
                </div>
                <Button type="button" size="icon" variant="ghost" aria-label={t('projectGroups.moveUp')} disabled={index === 0}
                  onClick={() => setMembers((current) => { const next = [...current]; [next[index - 1], next[index]] = [next[index]!, next[index - 1]!]; return next })}><ChevronUp /></Button>
                <Button type="button" size="icon" variant="ghost" aria-label={t('projectGroups.moveDown')} disabled={index === members.length - 1}
                  onClick={() => setMembers((current) => { const next = [...current]; [next[index], next[index + 1]] = [next[index + 1]!, next[index]!]; return next })}><ChevronDown /></Button>
                <Button type="button" size="icon" variant="ghost" aria-label={t('projectGroups.remove', { name: member.subtitle })}
                  onClick={() => setMembers((current) => current.filter((item) => item.key !== member.key))}><X /></Button>
              </div>
            ))}
          </div>
        </div>
      </fieldset>
      {error && <p role="alert" className="break-all text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="submit" disabled={saving || !name.trim()}>{t('common.save')}</Button>
      </DialogFooter>
    </form>
  )
}

type Discovery = { loading: true } | { error: string } | { rows: NativeSessionCandidate[] }

function MemberPicker({ path, api, options, members, onChange }: {
  path: string; api: ProjectGroupsAPI; options: Options; members: DraftMember[]; onChange: (members: DraftMember[]) => void
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<NativeSessionHarness | 'existing'>('existing')
  const [scope, setScope] = useState<'current' | 'all'>('current')
  const [results, setResults] = useState<Partial<Record<NativeSessionHarness, Discovery>>>({})
  const full = members.length >= PROJECT_GROUP_MAX_MEMBERS
  const selected = new Set(members.map((member) => member.key))
  const state = source === 'existing' ? undefined : results[source]
  const discover = async (id: NativeSessionHarness) => {
    if (results[id] && 'loading' in results[id]) return
    const update = (value: Discovery) => setResults((prev) => ({ ...prev, [id]: value }))
    update({ loading: true })
    try { update({ rows: await api.discover(path, id, id === 'codex' ? 'all' : 'current') }) }
    catch (cause) { update({ error: String(cause) }) }
  }

  const rows: DraftMember[] = source === 'existing'
    ? options.sessions.filter((session) => scope === 'all' || !session.projectPath || session.projectPath === path).map((session) => {
      const { sessionId, title, harnessId } = session
      const agent = HARNESS_CAPABILITIES[harnessId].displayName
      return { key: sessionId, defaultName: agent, subtitle: agent + ' · ' + projectGroupSessionTitle(session, path, title),
        searchText: [agent, title, session.projectName].filter(Boolean).join(' '), input: { kind: 'existing', sessionId } }
    })
    : (state && 'rows' in state ? state.rows : [])
      .filter(row => source !== 'codex' || scope === 'all' || row.cwd === path)
      .map(({ id, title, harnessId, cwd }) => {
        const agent = HARNESS_CAPABILITIES[harnessId].displayName
        const origin = harnessId === 'codex' && cwd !== path ? { projectPath: cwd } : {}
        return { key: harnessId + ':' + id, defaultName: agent, searchText: cwd,
          subtitle: agent + ' · ' + projectGroupSessionTitle(origin, path, title),
          input: { kind: 'native', harnessId, candidateId: id, ...origin } }
      })
  const term = query.trim().toLowerCase()
  const visible = rows.filter((row) => `${row.subtitle} ${row.searchText ?? ''}`.toLowerCase().includes(term))

  return (
    <div className="grid min-w-0 gap-2">
      <h3 className="text-sm font-medium">{t('projectGroups.new')}</h3>
      <div className="flex max-h-24 flex-wrap gap-1 overflow-auto p-1">
        {options.harnesses.map((harnessId) => {
          const agent = HARNESS_CAPABILITIES[harnessId].displayName
          return <Button key={harnessId} type="button" variant="outline" size="sm" disabled={full}
            aria-label={t('projectGroups.newAgent', { agent })}
            onClick={() => onChange([...members, { key: crypto.randomUUID(), defaultName: agent,
              subtitle: agent + ' · ' + t('projectGroups.new'), input: { kind: 'new', harnessId } }])}>
            <Plus aria-hidden="true" />{agent}
          </Button>
        })}
      </div>
      <h3 className="border-t pt-2 text-sm font-medium">{t('projectGroups.choose')}</h3>
      <div role="group" aria-label={t('projectGroups.memberSource')} className="flex flex-wrap items-center gap-1">
        <Button type="button" size="sm" variant={source === 'existing' ? 'secondary' : 'ghost'}
          aria-pressed={source === 'existing'} onClick={() => setSource('existing')}>{t('projectGroups.existing')}</Button>
        {nativeHarnesses.some((id) => options.harnesses.includes(id)) && (
          <span className="border-l pl-2 text-xs text-muted-foreground">{t('projectGroups.native')}</span>
        )}
        {nativeHarnesses.filter((id) => options.harnesses.includes(id)).map((id) => (
          <Button key={id} type="button" size="sm" variant={source === id ? 'secondary' : 'ghost'}
            aria-pressed={source === id} onClick={() => { setSource(id); if (!results[id]) void discover(id) }}>
            {HARNESS_CAPABILITIES[id].displayName}
          </Button>
        ))}
      </div>
      {(source === 'existing' || source === 'codex') && <div role="group" aria-label={t('projectGroups.sessionScope')} className="flex flex-wrap gap-1">
        {(['current', 'all'] as const).map((value) => <Button key={value} type="button" size="sm"
          variant={scope === value ? 'secondary' : 'ghost'} aria-pressed={scope === value} onClick={() => setScope(value)}>
          {t(value === 'current' ? 'projectGroups.currentProject' : 'projectGroups.allProjects')}
        </Button>)}
      </div>}
      {source === 'codex' && scope === 'all' && (
        <p className="text-xs text-muted-foreground">{t('projectGroups.codexFolderHint')}</p>
      )}
      {source !== 'existing' && <div className="flex items-center justify-between text-xs text-muted-foreground">
        {HARNESS_CAPABILITIES[source].displayName}
        <Button type="button" variant="ghost" size="sm" disabled={!!state && 'loading' in state}
          onClick={() => void discover(source)}>{t(state && 'error' in state ? 'common.retry' : 'projectGroups.refresh')}</Button>
      </div>}
      <Input type="search" aria-label={t('projectGroups.searchSessions')} placeholder={t('projectGroups.searchSessions')}
        value={query} onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }} />
      <div className="max-h-52 min-h-16 overflow-y-auto text-sm">
        {state && 'loading' in state ? <p role="status">{t('common.loading')}</p>
          : state && 'error' in state ? <p role="alert" className="break-words text-destructive">{state.error}</p>
          : !visible.length ? <p role="status" className="p-2 text-muted-foreground">
            {t(term ? 'projectGroups.noMatches' : source === 'existing' ? scope === 'all' ? 'projectGroups.noLocalSessions' : 'projectGroups.noSessions' : 'projectGroups.noNative')}
          </p> : visible.map((row) => {
            const checked = selected.has(row.key)
            return <label key={row.key} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 hover:bg-muted has-checked:bg-accent has-disabled:opacity-50">
              <input type="checkbox" checked={checked} disabled={full && !checked}
                onChange={() => onChange(checked ? members.filter((item) => item.key !== row.key) : [...members, row])} />
              <span className="min-w-0 truncate" title={row.input.kind === 'native' && row.input.projectPath ? row.input.projectPath : row.subtitle}>{row.subtitle}</span>
            </label>
          })}
      </div>
    </div>
  )
}
