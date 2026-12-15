import type { ProjectGroupMemberModels, ProjectGroupMessage, ProjectGroupSummary, ProjectGroupsAPI } from '@superone/shared/project-groups'

export const projectGroupFixture: ProjectGroupSummary = {
  id: 'group', projectPath: '/project', name: 'Release Planning', executionMode: 'serial',
  turnLimit: 8, agentTurnsSinceUser: 1, lastSeq: 2, unread: 0, busy: false, activeMemberIds: [], errors: [], deferredWriteback: [],
  members: [
    { id: 'member-a', sessionId: 'session-a', name: 'Codex', slug: 'codex', harnessId: 'codex' },
    { id: 'member-b', sessionId: 'session-b', name: 'DeepSeek', slug: 'deepseek', harnessId: 'dsh' },
  ],
}

export const projectGroupMessages: ProjectGroupMessage[] = [
  { id: 'message-1', groupId: 'group', seq: 1, sender: { kind: 'user' }, mentions: ['member-a'], content: '@codex Review the release checklist', createdAt: '2026-11-28T09:00:00.000Z' },
  { id: 'message-2', groupId: 'group', seq: 2, sender: { kind: 'agent', memberId: 'member-a' }, senderName: 'Codex', mentions: [], content: 'The release checklist is ready for review.', createdAt: '2026-11-28T09:01:00.000Z' },
]

export const projectGroupMemberModels: ProjectGroupMemberModels[] = [
  {
    memberId: 'member-a', harnessId: 'codex', model: null, effort: null,
    models: [
      { id: 'gpt-5.1-codex', label: 'GPT-5.1-Codex', efforts: ['low', 'medium', 'high'] },
      { id: 'gpt-5.1-codex-mini', label: 'GPT-5.1-Codex-Mini', efforts: [] },
    ],
  },
  { memberId: 'member-b', harnessId: 'dsh', model: 'deepseek-v4', effort: 'high', models: [{ id: 'deepseek-v4', label: 'DeepSeek V4', efforts: ['low', 'high'] }] },
]

export function projectGroupsApiFixture(overrides: Partial<ProjectGroupsAPI> = {}): ProjectGroupsAPI {
  return {
    list: async () => [projectGroupFixture],
    get: async () => ({ summary: projectGroupFixture, messages: projectGroupMessages }),
    save: async () => projectGroupFixture,
    remove: async () => {}, post: async () => {}, stop: async () => {}, sync: async () => {}, compact: async () => ({ summary: projectGroupFixture, mode: 'local', compactedCount: 2 }), markRead: async () => {},
    options: async () => ({ sessions: [{ sessionId: 'session-a', title: 'Release Checklist', harnessId: 'codex' }], harnesses: ['codex', 'acp-antigravity', 'dsh'] }),
    discover: async () => [{ id: 'native', title: 'Native Development Session', cwd: '/project', harnessId: 'codex' }],
    memberModels: async () => projectGroupMemberModels,
    selectMemberModel: async (_id, memberId, patch) => ({ ...projectGroupMemberModels.find((entry) => entry.memberId === memberId)!, model: patch.model, effort: patch.effort ?? null }),
    onDraft: () => () => {},
    onChanged: () => () => {},
    ...overrides,
  }
}
