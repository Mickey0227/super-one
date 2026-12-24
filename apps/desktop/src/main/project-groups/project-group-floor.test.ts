import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent, ChatMessage } from '@superone/shared/agent-types'
import { ensureProjectGroupsSchema, ProjectGroupStore } from '../db/db-project-groups'
import type { Session, SessionManager } from '../session/types'
import { ProjectGroupFloor } from './project-group-floor'
import { clearNativeDshWritebackDeferred, markNativeDshWritebackDeferred } from './native-dsh-writeback-status'

describe('project group floor', () => {
  let db: Database.Database
  let store: ProjectGroupStore
  let floor: ProjectGroupFloor
  const draft = vi.fn()
  const notifySessionList = vi.fn()
  const stream = (id: string, text: string) => {
    const messages = mocks.get(id)!.snapshot.messages
    const messageId = 'live-' + id
    const block = { type: 'text' as const, text }
    const previous = messages.at(-1)
    if (previous?.id === messageId) previous.content = [block]
    else messages.push({ id: messageId, role: 'assistant', content: [block], status: 'streaming', createdAt: '', providerId: 'test' })
    emit(id, { type: 'content_delta', messageId, delta: block, replace: true })
  }
  const active = new Map<string, () => void>()
  const sent: Array<{ sessionId: string; prompt: string; images?: unknown; display: unknown }> = []
  const responses = new Map<string, string>()
  const listeners = new Set<Parameters<SessionManager['onAny']>[0]>()
  const mocks = new Map<string, Session>()
  const emit = (id: string, event: AgentEvent) => listeners.forEach((listener) => listener(id, event, false))

  beforeEach(() => {
    draft.mockClear()
    notifySessionList.mockClear()
    active.clear(); sent.length = 0; responses.clear(); listeners.clear(); mocks.clear()
    for (const id of ['a', 'b']) clearNativeDshWritebackDeferred(id)
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT UNIQUE, name TEXT); INSERT INTO projects VALUES ('project', '/project', 'Current');
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, project_id TEXT); INSERT INTO sessions (id, project_id) VALUES ('a', 'project'), ('b', 'project');
    `)
    ensureProjectGroupsSchema(db)
    store = new ProjectGroupStore(() => db)
    for (const id of ['a', 'b']) {
      const messages: ChatMessage[] = []
      const session = {
        lease: { isExternal: false }, snapshot: { messages }, isStreaming: () => active.has(id), getPendingInteractions: () => [],
        send: async (request, options) => {
          options?.beforeInput?.()
          options?.onInputAccepted?.()
          sent.push({ sessionId: id, prompt: request.content, ...(request.images ? { images: request.images } : {}), display: request.userMessageContent })
          emit(id, { type: 'status_change', status: 'streaming' })
          active.set(id, () => {
            active.delete(id)
            const text = responses.get(id) ?? '(pass)'
            if (messages.at(-1)?.status !== 'streaming') messages.push({ id: `reply-${id}-${messages.length}`, role: 'assistant', content: [{ type: 'text', text }], status: 'complete', createdAt: '', providerId: 'test' })
            emit(id, { type: 'status_change', status: 'idle' })
          })
        },
        interrupt: async () => { active.get(id)?.(); return true },
      } satisfies Pick<Session, 'send' | 'interrupt' | 'isStreaming' | 'getPendingInteractions'> & { lease: object; snapshot: object }
      mocks.set(id, session as unknown as Session)
    }
    floor = new ProjectGroupFloor({ store, draft, changed: vi.fn(), notifySessionList, sessions: {
      getSession: () => null, resumeSession: (id) => mocks.get(id)!, onAny: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    } })
  })
  afterEach(async () => {
    for (const group of floor.list('/project')) await floor.stop(group.id)
    await vi.waitFor(() => expect(listeners.size).toBe(0))
    db.close()
  })

  const group = (executionMode?: 'serial' | 'parallel', turnLimit?: number) => floor.save({
    projectPath: '/project', name: 'Planning', executionMode, turnLimit, members: [],
  }, () => [{ sessionId: 'a', name: 'Codex', harnessId: 'codex' }, { sessionId: 'b', name: 'DeepSeek', harnessId: 'dsh' }])

  it('archives an image alone and sends incremental attachments in order with the next mention', () => {
    const { id } = group('parallel')
    const png = { name: 'a.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' }
    const pdf = { name: 'b.pdf', mimeType: 'application/pdf', base64: 'JVBERi0=' }
    expect(() => floor.post(id, '', [], [{ ...png, base64: 'invalid' }])).toThrow()
    floor.post(id, '', [], [png])
    expect(sent).toHaveLength(0)
    floor.post(id, '@all review', [], [pdf])
    expect(sent).toHaveLength(2)
    for (const request of sent) {
      expect(request.images).toEqual([png, pdf])
      expect(request.prompt).toContain('[附件: a.png]')
      expect(request.display).toMatchObject([
        { type: 'text', text: expect.stringContaining('review') },
        { type: 'image', name: png.name }, { type: 'document', name: pdf.name },
      ])
    }
    active.get('a')?.()
    active.get('b')?.()
  })

  it.each(['complete', 'error', 'stop'] as const)('refreshes both projects after a cross-project turn: %s', async (outcome) => {
    db.exec(`INSERT INTO projects VALUES ('other', '/other', 'Other');
      UPDATE sessions SET project_id = 'other' WHERE id = 'a';`)
    const { id } = group()
    floor.post(id, '@codex start')
    expect(sent.map(item => item.sessionId)).toEqual(['a'])
    expect(sent[0]?.prompt).toContain('group project "/project"')
    notifySessionList.mockClear()
    if (outcome === 'stop') await floor.stop(id)
    else {
      if (outcome === 'error') emit('a', { type: 'message_error', messageId: 'reply-a', error: 'Failed' })
      active.get('a')?.()
    }
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))
    expect(notifySessionList.mock.calls).toEqual([['/project'], ['/other']])
    expect(db.prepare('SELECT project_id FROM sessions WHERE id = ?').get('a')).toEqual({ project_id: 'other' })
  })

  it('coalesces parallel drafts and commits each reply once', async () => {
    const { id, members } = group('parallel')
    floor.post(id, '@all start')
    stream('a', 'one')
    stream('a', 'one two')
    stream('b', 'other')
    await vi.waitFor(() => expect(draft).toHaveBeenCalledTimes(2))
    expect(draft).toHaveBeenCalledWith(id, expect.objectContaining({ memberId: members[0].id, text: 'one two', revision: 1 }))
    expect(floor.get(id)?.messages).toHaveLength(1)
    active.get('a')?.()
    await vi.waitFor(() => expect(floor.get(id)?.drafts.map(item => item.text)).toEqual(['other']))
    expect(floor.get(id)?.messages.map(item => item.content)).toEqual(['@all start', 'one two'])
    stream('b', 'late')
    await floor.stop(id)
    expect(floor.get(id)?.drafts).toEqual([])
    expect(draft).toHaveBeenCalledTimes(2)
  })

  it.each(['message_error', 'message_interrupted'] as const)('discards partial output on %s', async type => {
    const { id } = group()
    floor.post(id, '@codex start')
    stream('a', 'partial')
    await vi.waitFor(() => expect(draft).toHaveBeenCalledOnce())
    emit('a', { type, messageId: 'live-a', error: 'failure' })
    active.get('a')?.()
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))
    expect(floor.get(id)?.drafts).toEqual([])
    expect(floor.get(id)?.messages).toHaveLength(1)
  })

  it('does not forward replay events or manual sync output', async () => {
    const { id, members } = group('parallel')
    floor.post(id, '@codex start')
    const synced = floor.sync(id, members[1].id)
    stream('b', 'private')
    const block = { type: 'text' as const, text: 'old' }
    mocks.get('a')!.snapshot.messages.push({ id: 'old', role: 'assistant', content: [block], status: 'complete', createdAt: '', providerId: 'test' })
    emit('a', { type: 'content_delta', messageId: 'old', delta: block, isReplay: true })
    stream('a', 'current')
    await vi.waitFor(() => expect(draft).toHaveBeenCalledOnce())
    expect(draft).toHaveBeenCalledWith(id, expect.objectContaining({ text: 'current' }))
    active.get('b')?.()
    await synced
    active.get('a')?.()
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))
    expect(floor.get(id)?.messages.map(item => item.content)).toEqual(['@codex start', 'current'])
  })

  it('defaults to serial and delivers the unread log with author boundaries', async () => {
    const { id } = group()
    responses.set('a', '@deepseek next')
    floor.post(id, 'Context')
    floor.post(id, '@all start')
    expect([...active.keys()]).toEqual(['a'])
    expect(sent[0]).toMatchObject({ display: [{ type: 'text', text: '你: Context\n你: @all start' }] })
    expect(sent[0].prompt).toContain('Only the human [你]')
    active.get('a')?.()
    await vi.waitFor(() => expect([...active.keys()]).toEqual(['b']))
    expect(sent[1].display).toEqual([{ type: 'text', text: '你: Context\n你: @all start\nCodex: @deepseek next' }])
    active.get('b')?.()
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))
    expect(floor.get(id)?.messages).toHaveLength(3)
  })

  it('starts parallel mentions together and stops owned turns without posting their replies', async () => {
    const { id } = group('parallel')
    responses.set('a', 'Should not arrive')
    floor.post(id, '@all start')
    expect([...active.keys()]).toEqual(['a', 'b'])
    await floor.stop(id)
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))
    expect(floor.get(id)?.messages).toHaveLength(1)
  })

  it.each(['serial', 'parallel'] as const)('respects %s scheduling across groups sharing a source checkout', async mode => {
    db.exec("INSERT INTO projects VALUES ('other', '/other', 'Other')")
    const first = floor.save({ projectPath: '/other', name: 'Other', executionMode: mode, members: [] },
      () => [{ sessionId: 'a', name: 'Codex', harnessId: 'codex' }])
    const second = group('parallel')
    floor.post(first.id, '@codex start')
    floor.post(second.id, '@deepseek start')
    const started = [...active.keys()]
    active.get('a')?.()
    await vi.waitFor(() => expect([...active.keys()]).toEqual(['b']))
    active.get('b')?.()
    await vi.waitFor(() => expect(floor.get(second.id)?.summary.busy).toBe(false))
    expect(started).toEqual(mode === 'serial' ? ['a'] : ['a', 'b'])
  })

  it('queues a second serial group on the same checkout until the first settles', async () => {
    const first = group()
    const second = group()
    floor.post(first.id, '@codex start')
    floor.post(second.id, '@deepseek start')
    expect([...active.keys()]).toEqual(['a'])
    expect(floor.get(second.id)?.summary.busy).toBe(true)
    active.get('a')?.()
    await vi.waitFor(() => expect([...active.keys()]).toEqual(['b']))
    active.get('b')?.()
    await vi.waitFor(() => expect(floor.get(second.id)?.summary.busy).toBe(false))
  })

  it('respects the automatic turn limit while sync delivers without posting a reply', async () => {
    const { id, members } = group('serial', 1)
    responses.set('a', '@all @deepseek review')
    responses.set('b', 'Sync acknowledgement')
    floor.post(id, '@codex start')
    active.get('a')?.()
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))
    expect(sent.map(({ sessionId }) => sessionId)).toEqual(['a'])
    const synced = floor.sync(id, members[1].id)
    expect(sent[1].prompt).toContain('manual sync')
    stream('b', 'private sync')
    expect(floor.get(id)?.drafts).toEqual([])
    active.get('b')?.()
    await synced
    expect(floor.get(id)?.messages).toHaveLength(2)
    expect(store.cursor(id, members[1].id)).toBe(2)
  })

  it('reports a member whose DSH writeback waits on an external client, and drops it when it lands', () => {
    const { id, members } = group()
    expect(floor.get(id)?.summary.deferredWriteback).toEqual([])
    markNativeDshWritebackDeferred('b')
    expect(floor.get(id)?.summary.deferredWriteback).toEqual([members[1].id])
    clearNativeDshWritebackDeferred('b')
    expect(floor.get(id)?.summary.deferredWriteback).toEqual([])
  })

  it('compacts group history into a summary anchor so new or dormant members skip earlier messages', async () => {
    const { id, members } = group()
    responses.set('a', 'Initial design done.')
    floor.post(id, '@codex design the API')
    active.get('a')?.()
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))

    const compacted = await floor.compact(id)
    expect(compacted.mode).toBe('local')
    expect(compacted.compactedCount).toBe(2)
    expect(compacted.summary.compactSeq).toBe(2)
    expect(compacted.summary.compactSummary).toContain('Initial design done.')

    responses.set('b', 'Reviewed!')
    floor.post(id, '@deepseek please check')
    active.get('b')?.()
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))

    const bPrompt = sent.at(-1)!.prompt
    expect(bPrompt).toContain('[Group Compact Summary (earlier messages)]:')
    expect(bPrompt).toContain('Initial design done.')
    expect(bPrompt).toContain('please check')
    expect(bPrompt).not.toContain('[你]: "@codex design the API"')

    // Once @deepseek advances past compactSeq, subsequent turns only send incremental messages.
    responses.set('b', 'Follow-up')
    floor.post(id, '@deepseek follow up')
    active.get('b')?.()
    await vi.waitFor(() => expect(floor.get(id)?.summary.busy).toBe(false))
    expect(sent.at(-1)!.prompt).not.toContain('[Group Compact Summary (earlier messages)]:')
    expect(members[1].id).toBeTruthy()
  })

  it('uses selected member summarizer when requested and falls back to local compact on failure', async () => {
    const summarize = vi.fn<NonNullable<ConstructorParameters<typeof ProjectGroupFloor>[0]['summarize']>>()
    const aiFloor = new ProjectGroupFloor({
      store,
      draft,
      changed: vi.fn(),
      notifySessionList: vi.fn(),
      summarize,
      sessions: {
        getSession: () => null,
        resumeSession: (id) => mocks.get(id)!,
        onAny: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      },
    })
    const { id, members } = aiFloor.save({
      projectPath: '/project', name: 'AI Compact', members: [],
    }, () => [{ sessionId: 'a', name: 'Codex', harnessId: 'codex' }, { sessionId: 'b', name: 'DeepSeek', harnessId: 'dsh' }])

    responses.set('a', 'First milestone complete.')
    aiFloor.post(id, '@codex report milestone')
    active.get('a')?.()
    await vi.waitFor(() => expect(aiFloor.get(id)?.summary.busy).toBe(false))

    summarize.mockResolvedValueOnce('### 当前目标\n已完成第一个里程碑。')
    const aiResult = await aiFloor.compact(id, { memberId: members[1].id })
    expect(aiResult.mode).toBe('agent')
    expect(aiResult.summarizerName).toBe('DeepSeek')
    expect(aiResult.compactedCount).toBe(2)
    expect(aiResult.summary.compactSummary).toBe('### 当前目标\n已完成第一个里程碑。')
    expect(summarize).toHaveBeenCalledTimes(1)

    responses.set('a', 'Second milestone complete.')
    aiFloor.post(id, '@codex report second milestone')
    active.get('a')?.()
    await vi.waitFor(() => expect(aiFloor.get(id)?.summary.busy).toBe(false))

    summarize.mockRejectedValueOnce(new Error('rate limited'))
    const fallbackResult = await aiFloor.compact(id, { memberId: members[1].id })
    expect(fallbackResult.mode).toBe('local')
    expect(fallbackResult.fallbackReason).toBe('rate limited')
    expect(fallbackResult.compactedCount).toBe(2)
    expect(fallbackResult.summary.compactSeq).toBe(4)
    expect(fallbackResult.summary.compactSummary).toContain('Second milestone complete.')
  })
})
