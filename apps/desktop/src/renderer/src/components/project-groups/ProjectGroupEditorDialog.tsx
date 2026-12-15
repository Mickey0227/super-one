import { useEffect, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { Button } from '@superone/ui/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@superone/ui/components/ui/dialog'
import { Input } from '@superone/ui/components/ui/input'
import { HARNESS_CAPABILITIES } from '@superone/shared/harness/harness-capabilities'
import type { HarnessId } from '@superone/shared/agent-types'
import { PROJECT_GROUP_DEFAULT_TURN_LIMIT, PROJECT_GROUP_MAX_MEMBERS, PROJECT_GROUP_MAX_TURN_LIMIT, type NativeSessionCandidate, type NativeSessionHarness, type ProjectGroupExecutionMode, type ProjectGroupMemberInput, type ProjectGroupsAPI, type ProjectGroupSummary } from '@superone/shared/project-groups'

type Project = { path: string; name: string }
type DraftMember = { key: string; defaultName: string; subtitle: string; input: ProjectGroupMemberInput }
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
      <DialogContent className="max-h-[85vh] overflow-y-auto" aria-describedby={undefined}>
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
    const sessionTitle = member.sessionTitle?.trim() ?? ''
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
    <form className="grid gap-4" onSubmit={(event) => void submit(event)}>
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
      <fieldset className="grid min-w-0 gap-2">
        <legend className="mb-1 text-sm font-medium">{t('projectGroups.members')}</legend>
        {members.map((member, index) => (
          <div key={member.key} className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <Input aria-label={t('projectGroups.memberName')} placeholder={member.defaultName} value={member.input.name ?? ''} maxLength={60}
                onChange={(event) => setMembers((current) => current.map((item) => item.key === member.key ? { ...item, input: { ...item.input, name: event.target.value } } : item))} />
              <p className="truncate text-xs text-muted-foreground" title={member.subtitle}>{member.subtitle}</p>
            </div>
            <Button type="button" size="icon" variant="ghost" aria-label="Move member up" disabled={index === 0}
              onClick={() => setMembers((current) => { const next = [...current]; [next[index - 1], next[index]] = [next[index]!, next[index - 1]!]; return next })}><ChevronUp /></Button>
            <Button type="button" size="icon" variant="ghost" aria-label="Move member down" disabled={index === members.length - 1}
              onClick={() => setMembers((current) => { const next = [...current]; [next[index], next[index + 1]] = [next[index + 1]!, next[index]!]; return next })}><ChevronDown /></Button>
            <Button type="button" size="icon" variant="ghost" aria-label={t('projectGroups.remove', { name: member.subtitle })}
              onClick={() => setMembers((current) => current.filter((item) => item.key !== member.key))}><X /></Button>
          </div>
        ))}
        {optionError ? <div className="flex flex-wrap items-center gap-2" role="alert">
          <span className="break-all text-xs text-destructive">{optionError}</span>
          <Button size="sm" type="button" variant="outline" onClick={() => { setOptionError(''); setRevision((current) => current + 1) }}>{t('common.retry')}</Button>
        </div> : options ? (
          members.length < PROJECT_GROUP_MAX_MEMBERS && <MemberPicker api={api} path={path} options={options} members={members}
            onAdd={(member) => setMembers((current) => [...current, member])} />
        ) : <span role="status" className="text-sm text-muted-foreground">{t('common.loading')}</span>}
      </fieldset>
      {error && <p role="alert" className="break-all text-sm text-destructive">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="submit" disabled={saving || !name.trim()}>{t('common.save')}</Button>
      </DialogFooter>
    </form>
  )
}

function MemberPicker({ path, api, options, members, onAdd }: {
  path: string; api: ProjectGroupsAPI; options: Options; members: DraftMember[]; onAdd: (member: DraftMember) => void
}) {
  const { t } = useTranslation()
  const [kind, setKind] = useState<ProjectGroupMemberInput['kind']>('existing')
  const [selected, setSelected] = useState('')
  const [harness, setHarness] = useState<HarnessId | ''>('')
  const [candidates, setCandidates] = useState<NativeSessionCandidate[]>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const harnesses = kind === 'native' ? nativeHarnesses.filter((id) => options.harnesses.includes(id)) : options.harnesses
  const chosenHarness = harnesses.includes(harness as HarnessId) ? harness as HarnessId : harnesses[0]
  const available = kind === 'existing'
    ? options.sessions.filter((row) => !members.some((member) => member.key === row.sessionId)).map((row) => ({ id: row.sessionId, title: row.title, harnessId: row.harnessId }))
    : (candidates ?? []).filter((row) => !members.some((member) => member.key === `${row.harnessId}:${row.id}`))
  const selectedOption = available.find((item) => item.id === selected)

  const discover = async () => {
    if (!chosenHarness || loading) return
    setLoading(true)
    setError('')
    setSelected('')
    try { setCandidates(await api.discover(path, chosenHarness as NativeSessionHarness)) }
    catch (cause) { setError(String(cause)) }
    finally { setLoading(false) }
  }

  const add = () => {
    if (kind === 'new' && chosenHarness) {
      const harnessName = HARNESS_CAPABILITIES[chosenHarness].displayName
      onAdd({ key: crypto.randomUUID(), defaultName: harnessName, subtitle: `${harnessName} · 新建会话`, input: { kind, harnessId: chosenHarness } })
    } else if (kind === 'existing' && selectedOption) {
      const harnessName = HARNESS_CAPABILITIES[(selectedOption as { harnessId: HarnessId }).harnessId].displayName
      onAdd({ key: selectedOption.id, defaultName: harnessName, subtitle: `${harnessName} · ${selectedOption.title}`, input: { kind, sessionId: selectedOption.id } })
    } else if (kind === 'native' && chosenHarness && selectedOption) {
      const harnessName = HARNESS_CAPABILITIES[chosenHarness].displayName
      onAdd({ key: `${chosenHarness}:${selectedOption.id}`, defaultName: harnessName, subtitle: `${harnessName} · ${selectedOption.title}`, input: { kind, harnessId: chosenHarness as NativeSessionHarness, candidateId: selectedOption.id } })
    }
    setSelected('')
  }

  return (
    <div className="grid gap-2">
      <select aria-label={t('projectGroups.memberSource')} className={selectClass} value={kind} disabled={loading}
        onChange={(event) => { setKind(event.target.value as typeof kind); setSelected(''); setCandidates(undefined); setError('') }}>
        <option value="existing">{t('projectGroups.existing')}</option>
        <option value="native">{t('projectGroups.native')}</option>
        <option value="new">{t('projectGroups.new')}</option>
      </select>
      {kind !== 'existing' && <select aria-label={t('projectGroups.harness')} className={selectClass} value={chosenHarness ?? ''} disabled={loading || !chosenHarness}
        onChange={(event) => { setHarness(event.target.value as HarnessId); setCandidates(undefined); setSelected(''); setError('') }}>
        {harnesses.map((id) => <option key={id} value={id}>{HARNESS_CAPABILITIES[id].displayName}</option>)}
      </select>}
      {kind === 'native' && <Button type="button" variant="outline" disabled={loading || !chosenHarness} onClick={() => void discover()}>
        {t(loading ? 'common.loading' : 'projectGroups.discover')}
      </Button>}
      {kind !== 'new' && <select aria-label={t('projectGroups.choose')} className={selectClass} value={selected} disabled={loading || !available.length}
        onChange={(event) => setSelected(event.target.value)}>
        <option value="">{t('projectGroups.choose')}</option>
        {available.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>}
      {kind === 'native' && candidates?.length === 0 && <p className="text-xs text-muted-foreground">{t('projectGroups.noNative')}</p>}
      {error && <p role="alert" className="break-all text-xs text-destructive">{error}</p>}
      <Button type="button" size="sm" variant="outline" disabled={kind === 'new' ? !chosenHarness : !selectedOption || loading} onClick={add}>
        {t('projectGroups.add')}
      </Button>
    </div>
  )
}
