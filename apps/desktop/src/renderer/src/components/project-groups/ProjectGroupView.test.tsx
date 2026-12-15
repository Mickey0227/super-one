/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ProjectGroupView } from './ProjectGroupView'
import { ProjectGroupEditorDialog } from './ProjectGroupEditorDialog'
import { projectGroupFixture, projectGroupMemberModels, projectGroupMessages, projectGroupsApiFixture } from './project-group.fixtures'

describe('project group interactions', () => {
  it('streams only the current turn and replaces it with one committed bubble', async () => {
    const draft = { turnId: 'turn', memberId: 'member-a', text: '', revision: 0 }
    let push!: (id: string, value: typeof draft) => void
    let reload!: (path: string, id: string) => void
    let done = false
    const api = projectGroupsApiFixture({
      get: async () => done ? { summary: projectGroupFixture, messages: projectGroupMessages } : {
        summary: { ...projectGroupFixture, busy: true, activeMemberIds: ['member-a'] },
        messages: projectGroupMessages.slice(0, 1), drafts: [draft],
      },
      onDraft: (_id, listener) => { push = listener; return () => {} },
      onChanged: listener => { reload = listener; return () => {} },
    })
    const { container } = render(<ProjectGroupView id="group" api={api}
      projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    await screen.findByRole('region', { name: 'Release Planning' })
    expect(container.querySelector('[data-room-draft]')).toBeNull()
    act(() => push('group', { ...draft, text: 'The release', revision: 1 }))
    expect(screen.getByText('The release')).toBeVisible()
    const text = projectGroupMessages[1]!.content
    act(() => {
      push('group', { ...draft, text, revision: 2 })
      push('group', { ...draft, text: 'stale', revision: 1 })
      push('group', { ...draft, turnId: 'other', text: 'wrong', revision: 3 })
    })
    expect(screen.getByText(text)).toBeVisible()
    done = true
    await act(async () => reload('/project', 'group'))
    act(() => push('group', { ...draft, text: 'late', revision: 4 }))
    expect(container.querySelector('[data-room-draft]')).toBeNull()
    expect(screen.getAllByText(text)).toHaveLength(1)
  })

  it('follows growth after async load until the reader scrolls up', async () => {
    const observers = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(element: Element) { observers.set(element, this.callback) }
      unobserve(element: Element) { observers.delete(element) }
      disconnect() {}
    })
    try {
      const { container } = render(<ProjectGroupView id="group" api={projectGroupsApiFixture()}
        projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
      await screen.findByRole('region', { name: 'Release Planning' })
      const viewport = container.querySelector<HTMLElement>('[data-room-log]')!.closest<HTMLElement>('.overflow-y-auto')!
      Object.defineProperties(viewport, { scrollHeight: { value: 600 }, clientHeight: { value: 200 } })
      const grow = observers.get(viewport)!
      act(grow)
      expect(viewport.scrollTop).toBe(600)
      viewport.scrollTop = 100
      fireEvent.scroll(viewport)
      act(grow)
      expect(viewport.scrollTop).toBe(100)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('opens a real member session and sends member sync to its own command', async () => {
    const onOpenMember = vi.fn(async () => {})
    const sync = vi.fn(async () => {})
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({ sync })}
      projectName={() => 'SuperOne'} onOpenMember={onOpenMember} onRemoved={() => {}} />)
    const group = await screen.findByRole('region', { name: 'Release Planning' })
    fireEvent.click(within(group).getByRole('button', { name: 'Codex' }))
    fireEvent.click(within(group).getByRole('button', { name: /Sync Codex|同步 Codex/ }))
    expect(onOpenMember).toHaveBeenCalledWith('/project', 'session-a')
    expect(sync).toHaveBeenCalledWith('group', 'member-a')
    expect(await screen.findByText('The release checklist is ready for review.')).toBeVisible()
  })

  it('confirms deletion before removing the group', async () => {
    const remove = vi.fn(async () => {})
    const onRemoved = vi.fn()
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({ remove })}
      projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={onRemoved} />)
    fireEvent.click(await screen.findByRole('button', { name: /Delete Group|删除群聊/ }))
    expect(remove).not.toHaveBeenCalled()
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /Delete Group|删除群聊/ }))
    expect(remove).toHaveBeenCalledWith('group')
    await vi.waitFor(() => expect(onRemoved).toHaveBeenCalledOnce())
  })

  it('creates a serial group with an existing visible project session', async () => {
    const save = vi.fn(async () => projectGroupFixture)
    const onSaved = vi.fn()
    const project = { path: '/project', name: 'SuperOne' }
    render(<ProjectGroupEditorDialog api={projectGroupsApiFixture({ save })} project={project} projects={[]}
      onClose={() => {}} onSaved={onSaved} />)
    fireEvent.change(screen.getByRole('textbox', { name: /Group Name|群聊名称/ }), { target: { value: 'Design' } })
    fireEvent.click(await screen.findByRole('checkbox', { name: /Release Checklist/ }))
    fireEvent.click(screen.getByRole('button', { name: /^Save$|^保存$/ }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ name: 'Design', projectPath: '/project', executionMode: 'serial',
      members: [{ kind: 'existing', sessionId: 'session-a' }] }))
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledWith(projectGroupFixture))
  })

  it('keeps selections across searches and native discovery without starting agents on open', async () => {
    const save = vi.fn(async () => projectGroupFixture)
    const discover = vi.fn(projectGroupsApiFixture().discover).mockRejectedValueOnce(new Error('Offline'))
    render(<ProjectGroupEditorDialog api={projectGroupsApiFixture({ save, discover })}
      project={{ path: '/project', name: 'Demo' }} projects={[]} onClose={() => {}} onSaved={() => {}} />)
    fireEvent.change(screen.getByRole('textbox', { name: /Group Name|群聊名称/ }), { target: { value: 'Team' } })
    fireEvent.click(await screen.findByRole('checkbox', { name: /Release Checklist/ }))
    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'native' } })
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(discover).not.toHaveBeenCalled()
    const codex = screen.getByRole('button', { name: /^Codex$/ })
    fireEvent.click(codex)
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline')
    fireEvent.click(screen.getByRole('button', { name: /Retry|重试/ }))
    fireEvent.click(await screen.findByRole('checkbox', { name: /Native Development/ }))
    fireEvent.click(screen.getByRole('button', { name: /Existing|已有会话/ }))
    fireEvent.change(search, { target: { value: '' } })
    expect(screen.getByRole('checkbox', { name: /Release Checklist/ })).toBeChecked()
    fireEvent.click(codex)
    expect(discover).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('checkbox', { name: /Native Development/ })).toBeChecked()
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /^Save$|^保存$/ }))
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ members: [
      { kind: 'existing', sessionId: 'session-a' },
      { kind: 'native', harnessId: 'codex', candidateId: 'native' },
    ] }))
  })

  it('allows repeated new agents and keeps deselection available at the member limit', async () => {
    render(<ProjectGroupEditorDialog api={projectGroupsApiFixture()} project={{ path: '/project', name: 'Demo' }}
      projects={[]} onClose={() => {}} onSaved={() => {}} />)
    const checkbox = await screen.findByRole('checkbox', { name: /Release Checklist/ })
    fireEvent.click(checkbox)
    const add = screen.getByRole('button', { name: /New Codex Session|新建 Codex 会话/ })
    for (let i = 0; i < 15; i++) fireEvent.click(add)
    expect(add).toBeDisabled()
    expect(checkbox).toBeEnabled()
    fireEvent.click(checkbox)
    expect(add).toBeEnabled()
  })

  it('switches a member model and its reasoning effort on that member session', async () => {
    const selectMemberModel = vi.fn(async (_id: string, memberId: string, patch: { model: string | null; effort?: string | null }) => ({
      ...projectGroupMemberModels.find((entry) => entry.memberId === memberId)!, model: patch.model, effort: patch.effort ?? null,
    }))
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({ selectMemberModel })}
      projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    const group = await screen.findByRole('region', { name: 'Release Planning' })
    fireEvent.change(await within(group).findByRole('combobox', { name: /Codex Model|Codex 的模型/ }), { target: { value: 'gpt-5.1-codex' } })
    await vi.waitFor(() => expect(selectMemberModel).toHaveBeenCalledWith('group', 'member-a', { model: 'gpt-5.1-codex', effort: null }))
    fireEvent.change(await within(group).findByRole('combobox', { name: /Codex Reasoning Effort|Codex 的推理强度/ }), { target: { value: 'high' } })
    await vi.waitFor(() => expect(selectMemberModel).toHaveBeenLastCalledWith('group', 'member-a', { model: 'gpt-5.1-codex', effort: 'high' }))
  })

  it('keeps member model pickers disabled while a group turn runs', async () => {
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({
      get: async () => ({ summary: { ...projectGroupFixture, busy: true, activeMemberIds: ['member-a'] }, messages: projectGroupMessages }),
      stop: async () => {},
    })} projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    const group = await screen.findByRole('region', { name: 'Release Planning' })
    expect(await within(group).findByRole('combobox', { name: /Codex Model|Codex 的模型/ })).toBeDisabled()
  })

  it('renders Stop while busy and forwards Stop clicks to api.stop', async () => {
    const stop = vi.fn(async () => {})
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({
      get: async () => ({ summary: { ...projectGroupFixture, busy: true, activeMemberIds: ['member-a'] }, messages: projectGroupMessages }),
      stop,
    })} projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    const group = await screen.findByRole('region', { name: 'Release Planning' })
    fireEvent.click(within(group).getByRole('button', { name: /Stop|停止|rooms\.stop/ }))
    expect(stop).toHaveBeenCalledWith('group')
  })

  it('shows a deferred DSH writeback as a status line rather than an error', async () => {
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({
      get: async () => ({ summary: { ...projectGroupFixture, deferredWriteback: ['member-b'] }, messages: projectGroupMessages }),
    })} projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    const notice = await screen.findByText(/holding DeepSeek open|正在打开 DeepSeek 的会话/)
    expect(notice).toHaveAttribute('role', 'status')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('leaves the deferred status line out when every member is caught up', async () => {
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture()}
      projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    await screen.findByRole('region', { name: 'Release Planning' })
    expect(screen.queryByText(/holding .* open|正在打开/)).toBeNull()
  })

  it('shows compacted status, header view-summary button, and summary preview dialog', async () => {
    const compact = vi.fn(async () => ({
      summary: { ...projectGroupFixture, compactSeq: 2, compactSummary: 'Summary of first 2 messages' },
      mode: 'agent' as const,
      summarizerName: 'DeepSeek',
      compactedCount: 2,
    }))
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({
      get: async () => ({
        summary: { ...projectGroupFixture, compactSeq: 2, compactSummary: 'Summary of first 2 messages' },
        messages: projectGroupMessages,
      }),
      compact,
    })} projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    const group = await screen.findByRole('region', { name: 'Release Planning' })
    expect(within(group).getByText(/Compacted first 2 messages|已将前 2 条消息压缩/)).toBeInTheDocument()
    const compactButton = within(group).getByRole('button', { name: /Compact Context|压缩群聊上下文/ })
    expect(compactButton).toBeDisabled()
    expect(compactButton).toHaveTextContent(/Compacted|已压缩/)
    // Header button below compact opens the summary preview dialog.
    const viewButtons = within(group).getAllByRole('button', { name: /View summary|查看摘要/ })
    expect(viewButtons.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(viewButtons[0])
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Summary of first 2 messages')).toBeInTheDocument()
  })

  it('opens member picker on compact and shows completion banner after AI compaction', async () => {
    const compact = vi.fn(async () => ({
      summary: { ...projectGroupFixture, compactSeq: 2, compactSummary: '### Summary\nReady.' },
      mode: 'agent' as const,
      summarizerName: 'DeepSeek',
      compactedCount: 2,
    }))
    render(<ProjectGroupView id="group" api={projectGroupsApiFixture({ compact })}
      projectName={() => 'SuperOne'} onOpenMember={async () => {}} onRemoved={() => {}} />)
    const group = await screen.findByRole('region', { name: 'Release Planning' })
    fireEvent.click(within(group).getByRole('button', { name: /Compact Context|压缩群聊上下文/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /DeepSeek/ }))
    await vi.waitFor(() => expect(compact).toHaveBeenCalledWith('group', { memberId: 'member-b' }))
    const status = await within(group).findByRole('status')
    expect(status).toHaveTextContent(/DeepSeek/)
    expect(status).toHaveTextContent(/2/)
  })
})
