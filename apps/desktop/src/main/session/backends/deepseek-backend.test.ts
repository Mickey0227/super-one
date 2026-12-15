import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentEvent } from '@superone/shared/agent-types'
import type { BackendStartOptions } from '../types'

const { createAgentMock, approvalRouters } = vi.hoisted(() => ({
  createAgentMock: vi.fn(),
  approvalRouters: new Map<string, (request: unknown) => Promise<string>>(),
}))

const listModelsMock = vi.fn(async () => [] as Array<{ id: string; reasoningEfforts: string[] }>)
const resolveModelEffortsMock = vi.fn(async (_provider: string, _model: string): Promise<string[] | null> => null)
const setPermissionPresetMock = vi.fn()
const flushSessionMock = vi.fn(async (_sessionId: string) => {})
const mirrorWriteBack = vi.fn()
const nativeMirrorPaths: string[] = []
const userSkillsMock = vi.fn(async () => [] as unknown[])
const skillChangeListeners = new Set<() => void>()
const onSkillsChange = (listener: () => void) => {
  skillChangeListeners.add(listener)
  return () => skillChangeListeners.delete(listener)
}


vi.mock('../../logger', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}))

vi.mock('../../deepseek/deepseek-runtime-host', () => ({
  DEEPSEEK_DEFAULT_PROVIDER: 'deepseek-official',
  DEEPSEEK_DEFAULT_MODEL: 'deepseek-v4-pro',
  deepseekSessionsRoot: () => '/isolated',
  getDeepseekRuntime: async () => ({ createAgent: createAgentMock, listModels: listModelsMock, resolveModelEfforts: resolveModelEffortsMock, setPermissionPreset: setPermissionPresetMock, setPlanMode: vi.fn(), stopBackgroundWork: vi.fn(), userSkills: userSkillsMock, onSkillsChange, flushSession: flushSessionMock }),
  registerApprovalRouter: (sessionId: string, router: (request: unknown) => Promise<string>) => {
    approvalRouters.set(sessionId, router)
    return () => approvalRouters.delete(sessionId)
  },
}))

vi.mock('../../project-groups/native-dsh-sessions', () => ({
  NativeDshMirror: class {
    private pending = Promise.resolve()
    constructor(_root: string, _cwd: string, _providerId: string, path: string) { nativeMirrorPaths.push(path) }
    async refresh() {}
    settled() { return this.pending }
    writeBack(flush: () => Promise<void>) {
      mirrorWriteBack()
      this.pending = this.pending.then(flush)
      return this.pending
    }
  },
}))

const mockGateTerminalTabsCall = vi.fn()
vi.mock('../../mcp/terminal-tabs-harness-gate', () => ({
  isTerminalTabsTool: (name: string) => name === 'mcp__superone__terminal_tabs',
  gateTerminalTabsCall: (...args: unknown[]) => mockGateTerminalTabsCall(...args),
}))
const mockGateAutomationCall = vi.fn()
vi.mock('../../mcp/automation-harness-gate', () => ({
  isAutomationTool: (name: string) =>
    name === 'mcp__superone__automation_apply' || name === 'mcp__superone__automation_delete',
  gateAutomationCall: (...args: unknown[]) => mockGateAutomationCall(...args),
}))

import { DeepseekBackend } from './deepseek-backend'
import { registerNativeDshPathResolver } from '../../project-groups/native-dsh-link'

function makeOpts(overrides: Partial<BackendStartOptions> = {}): BackendStartOptions {
  return {
    sessionId: 's1',
    projectPath: '/tmp/p',
    cwd: '/tmp/p',
    config: {},
    permissionMode: 'default',
    abortController: new AbortController(),
    ...overrides,
  }
}

interface FakeAgent {
  sent: string[]
  routes: Array<Record<string, string>>
  cancelled: number
  disposed: number
}

function installFakeAgent(): FakeAgent {
  const state: FakeAgent = { sent: [], routes: [], cancelled: 0, disposed: 0 }
  createAgentMock.mockImplementation(async (options: { sessionId: string; onEvent: (event: AgentEvent) => void }) => ({
    sessionId: options.sessionId,
    sendText: (text: string) => state.sent.push(text),
    setRoute: (route: Record<string, string>) => state.routes.push(route),
    cancel: () => { state.cancelled += 1 },
    whenIdle: async () => {},
    status: () => 'idle' as const,
    dispose: async () => { state.disposed += 1 },
  }))
  return state
}

describe('DeepseekBackend', () => {
  beforeEach(() => {
    createAgentMock.mockReset()
    approvalRouters.clear()
  })

  it('drains idle writeback before disposing the agent and ignores idle after a link is removed', async () => {
    const fake = installFakeAgent()
    const backend = new DeepseekBackend()
    let path: string | undefined = '/native/first'
    registerNativeDshPathResolver(() => path)
    nativeMirrorPaths.length = 0
    mirrorWriteBack.mockClear()
    let finishFlush!: () => void
    const flush = new Promise<void>((resolve) => { finishFlush = resolve })
    flushSessionMock.mockImplementationOnce(() => flush)
    const options = makeOpts({ providerSessionId: 'native-id' })
    try {
      await backend.start(options)
      const first = createAgentMock.mock.lastCall![0]
      first.onEvent({ type: 'status_change', status: 'idle' })
      const releasing = backend.releaseRuntime('idle')
      await vi.waitFor(() => expect(flushSessionMock).toHaveBeenCalledWith('native-id'))
      expect(fake.disposed).toBe(0)
      finishFlush()
      await releasing
      expect(fake.disposed).toBe(1)

      path = '/native/second'
      await backend.send({ content: 'second turn' })
      expect(nativeMirrorPaths).toEqual(['/native/first', '/native/second'])
      const second = createAgentMock.mock.lastCall![0]
      first.onEvent({ type: 'status_change', status: 'idle' })
      path = undefined
      second.onEvent({ type: 'status_change', status: 'idle' })
      expect(mirrorWriteBack).toHaveBeenCalledTimes(1)
    } finally {
      finishFlush()
      registerNativeDshPathResolver(undefined)
      await backend.close()
    }
  })

  it('publishes the session skill catalog at start and on every change', async () => {
    installFakeAgent()
    const skill = { name: 'deploy', description: 'Ship it', argumentHint: '', isSkill: true }
    userSkillsMock.mockResolvedValueOnce([skill]).mockResolvedValueOnce([])
    const backend = new DeepseekBackend()
    const events: AgentEvent[] = []
    backend.onEvent((event) => events.push(event))

    await backend.start(makeOpts())
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'session_commands', commands: [skill], scope: 'session' }))

    for (const listener of skillChangeListeners) listener()
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ type: 'session_commands', commands: [], scope: 'session' }))

    await backend.close()
    expect(skillChangeListeners.size).toBe(0)
  })

  it('uses the canonical dsh harness id', () => {
    expect(new DeepseekBackend().kind).toBe('dsh')
  })

  it('reports the minted provider session id so cold resume can find the dsh log', async () => {
    installFakeAgent()
    const backend = new DeepseekBackend()
    const events: AgentEvent[] = []
    const ids: string[] = []
    backend.onEvent((event) => events.push(event))
    backend.onProviderSessionId((id) => ids.push(id))

    await backend.start(makeOpts())

    const reported = events.find((event) => event.type === 'provider_session_id')
    expect(reported).toBeDefined()
    expect(ids).toHaveLength(1)
    expect(ids[0]).toBe(reported?.type === 'provider_session_id' ? reported.providerSessionId : null)
  })

  it('resumes the persisted dsh session when a provider session id is supplied', async () => {
    installFakeAgent()
    const backend = new DeepseekBackend()

    await backend.start(makeOpts({ providerSessionId: 'existing-dsh-id' }))

    expect(createAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'existing-dsh-id', resume: true }),
    )
  })

  it('parks a dsh approval question until the user answers the permission popover', async () => {
    installFakeAgent()
    const backend = new DeepseekBackend()
    const events: AgentEvent[] = []
    backend.onEvent((event) => events.push(event))
    await backend.start(makeOpts())

    const router = [...approvalRouters.values()][0]
    expect(router).toBeDefined()
    let settled: string | undefined
    void router!({ toolName: 'bash', callId: 'call-1', reason: 'wants shell' })
      .then((decision) => { settled = decision })

    await Promise.resolve()
    const prompt = events.find((event) => event.type === 'permission_request')
    // Canonical name, so the popover matches the tool row rendered above it.
    expect(prompt?.type === 'permission_request' && prompt.request.toolName).toBe('Bash')
    expect(settled).toBeUndefined()

    const requestId = prompt?.type === 'permission_request' ? prompt.request.requestId : ''
    expect(backend.getPendingInteractions()).toHaveLength(1)
    expect(backend.respondToPermission(requestId, true)).toBe(true)
    await Promise.resolve()

    expect(settled).toBe('allowed-once')
    expect(backend.getPendingInteractions()).toHaveLength(0)
  })

  it('answers a terminal_tabs call from the host terminal gate instead of the popover', async () => {
    mockGateTerminalTabsCall.mockReset()
    installFakeAgent()
    const backend = new DeepseekBackend()
    const events: AgentEvent[] = []
    backend.onEvent((event) => events.push(event))
    await backend.start(makeOpts())
    const router = [...approvalRouters.values()][0]!
    const input = { action: 'run', command: 'bun run dev' }

    mockGateTerminalTabsCall.mockResolvedValueOnce({ status: 'allowed' })
    await expect(router({ toolName: 'mcp__superone__terminal_tabs', input, callId: 'call-t' })).resolves.toBe('allowed-once')
    expect(mockGateTerminalTabsCall).toHaveBeenCalledWith('s1', input, { signal: undefined })
    expect(events.some((event) => event.type === 'permission_request')).toBe(false)

    mockGateTerminalTabsCall.mockResolvedValueOnce({ status: 'rejected', reason: 'no' })
    await expect(router({ toolName: 'mcp__superone__terminal_tabs', input })).resolves.toBe('rejected')
    mockGateTerminalTabsCall.mockResolvedValueOnce({ status: 'cancelled', reason: 'aborted' })
    await expect(router({ toolName: 'mcp__superone__terminal_tabs', input })).resolves.toBe('cancelled')
  })

  it('answers automation_apply and automation_delete calls from the host automation gate', async () => {
    mockGateAutomationCall.mockReset()
    installFakeAgent()
    const backend = new DeepseekBackend()
    const events: AgentEvent[] = []
    backend.onEvent((event) => events.push(event))
    await backend.start(makeOpts())
    const router = [...approvalRouters.values()][0]!
    const input = { action: 'update', id: 'a1', enabled: false }

    mockGateAutomationCall.mockResolvedValueOnce({ status: 'allowed' })
    await expect(router({ toolName: 'mcp__superone__automation_apply', input, callId: 'call-a' })).resolves.toBe('allowed-once')
    expect(mockGateAutomationCall).toHaveBeenCalledWith('s1', 'mcp__superone__automation_apply', input, { signal: undefined })
    expect(events.some((event) => event.type === 'permission_request')).toBe(false)

    mockGateAutomationCall.mockResolvedValueOnce({ status: 'rejected', reason: 'no' })
    await expect(router({ toolName: 'mcp__superone__automation_delete', input: { ids: ['a1'] } })).resolves.toBe('rejected')
  })

  it('denies the tool when the user rejects, and auto-allows under bypass mode', async () => {
    installFakeAgent()
    const backend = new DeepseekBackend()
    const events: AgentEvent[] = []
    backend.onEvent((event) => events.push(event))
    await backend.start(makeOpts())
    const router = [...approvalRouters.values()][0]!

    let denied: string | undefined
    void router({ toolName: 'bash' }).then((decision) => { denied = decision })
    await Promise.resolve()
    const prompt = events.find((event) => event.type === 'permission_request')
    const requestId = prompt?.type === 'permission_request' ? prompt.request.requestId : ''
    backend.respondToPermission(requestId, false)
    await Promise.resolve()
    expect(denied).toBe('rejected')

    await backend.setPermissionMode('bypassPermissions')
    await expect(router({ toolName: 'bash' })).resolves.toBe('allowed-once')
  })

  /**
   * The shared mode is only the carrier. What the user actually selected is a
   * dsh preset, and a preset that never reaches the tree leaves the sandbox on
   * whatever the session was created with.
   */
  it('translates the shared permission mode into a dsh preset', async () => {
    installFakeAgent()
    const backend = new DeepseekBackend()
    await backend.start(makeOpts())
    setPermissionPresetMock.mockClear()

    await backend.setPermissionMode('plan')
    await backend.setPermissionMode('bypassPermissions')

    expect(setPermissionPresetMock.mock.calls.map((call) => call[1]))
      .toEqual(['read-only', 'danger-full-access'])
  })

  it('routes a model change in place instead of rebuilding the agent', async () => {
    const agent = installFakeAgent()
    const backend = new DeepseekBackend()
    await backend.start(makeOpts())

    await backend.setModel('deepseek-v4-flash')

    expect(agent.routes).toEqual([{ model: 'deepseek-v4-flash' }])
    expect(createAgentMock).toHaveBeenCalledTimes(1)
    expect(agent.disposed).toBe(0)
  })

  it('routes an effort DeepSeek implements and drops one it does not', async () => {
    const agent = installFakeAgent()
    const backend = new DeepseekBackend()
    await backend.start(makeOpts())

    await backend.send({ sessionId: 's1', content: 'a', effort: 'max' } as never)
    // `xhigh` only reaches here from a pref carried over from another harness.
    // Forwarding it would fail the whole turn with UNSUPPORTED_REASONING_EFFORT
    // before any provider I/O, so the route is left on the adapter's default.
    await backend.send({ sessionId: 's1', content: 'b', effort: 'xhigh' } as never)

    expect(agent.routes).toEqual([{ reasoningEffort: 'max' }])
    expect(agent.sent).toEqual(['a', 'b'])
  })

  it('cancels the live agent on interrupt and drops pending approvals on close', async () => {
    const agent = installFakeAgent()
    const backend = new DeepseekBackend()
    await backend.start(makeOpts())
    const router = [...approvalRouters.values()][0]!

    let outcome: string | undefined
    void router({ toolName: 'bash' }).then((decision) => { outcome = decision })
    await Promise.resolve()

    await backend.interrupt()
    expect(agent.cancelled).toBe(1)

    await backend.close()
    await Promise.resolve()
    expect(outcome).toBe('rejected')
    expect(agent.disposed).toBe(1)
    expect(backend.hasActiveRuntime()).toBe(false)
  })
})

describe('dsh agent preset selection', () => {
  it("passes the session's own pick through to the runtime", async () => {
    installFakeAgent()

    await new DeepseekBackend().start(makeOpts({ config: { agentPreset: 'minimal' } }))

    expect(createAgentMock).toHaveBeenCalledWith(expect.objectContaining({ agentPreset: 'minimal' }))
  })

  it('takes the roster default when the session named none', async () => {
    installFakeAgent()

    await new DeepseekBackend().start(makeOpts())

    expect(createAgentMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ agentPreset: expect.anything() }),
    )
  })
})

describe('dsh system prompt append', () => {
  it('hands the session append (profile instructions + collaboration protocol) to the agent', async () => {
    installFakeAgent()

    await new DeepseekBackend().start(makeOpts({ systemPromptAppend: 'Review only.\n\nCollaboration protocol' }))

    expect(createAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ systemPromptAppend: 'Review only.\n\nCollaboration protocol' }),
    )
  })
})

describe('dsh reasoning effort fallback on group turns', () => {
  it('applies opts.effort on send when request.effort is omitted and supported by the model', async () => {
    const agent = installFakeAgent()
    listModelsMock.mockResolvedValueOnce([{ id: 'deepseek-v4-pro', reasoningEfforts: ['off', 'low', 'high', 'max'] }])

    const backend = new DeepseekBackend()
    await backend.start(makeOpts({ effort: 'high' }))
    agent.routes.length = 0

    await backend.send({ content: 'hello from group' })

    expect(agent.routes).toContainEqual({ reasoningEffort: 'high' })
  })

  it('skips stale unsupported opts.effort when the model does not advertise it', async () => {
    const agent = installFakeAgent()
    listModelsMock.mockResolvedValueOnce([{ id: 'deepseek-v4-pro', reasoningEfforts: ['off', 'low', 'high', 'max'] }])

    const backend = new DeepseekBackend()
    await backend.start(makeOpts({ effort: 'medium' }))
    agent.routes.length = 0

    await backend.send({ content: 'hello from group' })

    expect(agent.routes).not.toContainEqual({ reasoningEffort: 'medium' })
  })

  it('uses resolveModelEfforts when listModels is empty to reject stale medium on both opts and request', async () => {
    const agent = installFakeAgent()
    listModelsMock.mockResolvedValueOnce([])
    resolveModelEffortsMock.mockResolvedValue(['off', 'low', 'high', 'max'])

    const backend = new DeepseekBackend()
    await backend.start(makeOpts({ effort: 'medium' }))
    agent.routes.length = 0

    await backend.send({ content: 'hello', effort: 'medium' })

    expect(agent.routes).not.toContainEqual({ reasoningEffort: 'medium' })
    resolveModelEffortsMock.mockReset().mockResolvedValue(null)
  })

  it('heals a resumed session whose durable log already holds an unsupported reasoningEffort', async () => {
    const state: FakeAgent = { sent: [], routes: [], cancelled: 0, disposed: 0 }
    createAgentMock.mockImplementationOnce(async (options: { sessionId: string }) => ({
      sessionId: options.sessionId,
      sendText: (text: string) => state.sent.push(text),
      currentRoute: () => ({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'medium' }),
      setRoute: (route: Record<string, string | null>) => state.routes.push(route as Record<string, string>),
      cancel: () => { state.cancelled += 1 },
      whenIdle: async () => {},
      status: () => 'idle' as const,
      dispose: async () => { state.disposed += 1 },
    }))
    listModelsMock.mockResolvedValueOnce([])
    resolveModelEffortsMock.mockResolvedValue(['off', 'low', 'high', 'max'])

    const backend = new DeepseekBackend()
    await backend.start(makeOpts({ providerSessionId: 'existing-id', effort: 'medium' }))

    expect(state.routes).toContainEqual({ reasoningEffort: null })
    resolveModelEffortsMock.mockReset().mockResolvedValue(null)
  })
})
