import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, within } from 'storybook/test'
import { ProjectGroupView } from './ProjectGroupView'
import { projectGroupFixture, projectGroupMemberModels, projectGroupMessages, projectGroupsApiFixture } from './project-group.fixtures'

const meta = {
  title: 'Chat/Project Groups/ProjectGroupView', component: ProjectGroupView,
  parameters: { layout: 'fullscreen' },
  args: { id: 'group', api: projectGroupsApiFixture(), projectName: () => 'SuperOne', onOpenMember: async () => {}, onRemoved: () => {} },
  render: (args) => <div className="flex h-[520px] w-full border border-border"><ProjectGroupView {...args} /></div>,
} satisfies Meta<typeof ProjectGroupView>
export default meta
type Story = StoryObj<typeof meta>

const draft = { memberId: 'member-a', turnId: 'preview', revision: 0, text: '' }
export const Attachments: Story = {
  args: { api: projectGroupsApiFixture({ get: async () => ({
    summary: projectGroupFixture,
    messages: projectGroupMessages.map(message => message.sender.kind === 'user' ? {
      ...message, content: '', attachments: [
        { name: 'preview.png', mimeType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' },
        { name: 'release-checklist.pdf', mimeType: 'application/pdf', base64: 'JVBERi0=' },
      ],
    } : message),
  }) }) },
}

export const Streaming: Story = {
  args: { api: projectGroupsApiFixture({
    get: async () => ({
      summary: { ...projectGroupFixture, busy: true, activeMemberIds: [draft.memberId] },
      messages: projectGroupMessages.slice(0, 1), drafts: [draft],
    }),
    onDraft: (_id, listener) => {
      let revision = 0
      const reply = projectGroupMessages[1]!.content
      const timer = setInterval(() => {
        revision++
        listener('group', { ...draft, revision, text: reply.slice(0, revision) })
        if (revision >= reply.length) clearInterval(timer)
      }, 80)
      return () => clearInterval(timer)
    },
  }) },
}
export const Conversation: Story = {}
export const CrossProjectMembers: Story = {
  args: { api: projectGroupsApiFixture({ get: async () => ({
    summary: { ...projectGroupFixture, members: projectGroupFixture.members.map((member) => ({
      ...member, projectPath: '/backend', projectName: 'Backend Services With a Long Project Name', sessionTitle: 'API Design and Migration Review',
    })) }, messages: projectGroupMessages,
  }) }) },
}
export const Empty: Story = {
  args: { api: projectGroupsApiFixture({ get: async () => ({ summary: { ...projectGroupFixture, members: [], lastSeq: 0 }, messages: [] }) }) },
}
export const Loading: Story = { args: { api: projectGroupsApiFixture({ get: () => new Promise(() => {}) }) } }
export const Unavailable: Story = { args: { api: projectGroupsApiFixture({ get: async () => null }) } }
export const LoadError: Story = {
  args: { api: projectGroupsApiFixture({ get: async () => { throw new Error('Database unavailable') } }) },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    await expect(await canvas.findByRole('alert')).toBeVisible()
    await userEvent.click(canvas.getByRole('button', { name: /retry|重试/i }))
  },
}
export const ModelCatalogUnavailable: Story = {
  args: { api: projectGroupsApiFixture({
    memberModels: async () => [
      { ...projectGroupMemberModels[0]!, models: [], error: 'Codex CLI is signed out' },
      projectGroupMemberModels[1]!,
    ],
  }) },
}
export const NarrowAndRunning: Story = {
  args: { api: projectGroupsApiFixture({ get: async () => ({
    summary: { ...projectGroupFixture, name: 'Release Planning and Cross-platform Verification', busy: true, activeMemberIds: ['member-a'] },
    messages: projectGroupMessages,
  }) }) },
  decorators: [(Story) => <div className="w-[340px]"><Story /></div>],
}
