import type { Meta, StoryObj } from '@storybook/react-vite'
import { ProjectGroupEditorDialog } from './ProjectGroupEditorDialog'
import { projectGroupFixture, projectGroupsApiFixture } from './project-group.fixtures'

const project = { path: '/project', name: 'SuperOne' }
const meta = {
  title: 'Chat/Project Groups/ProjectGroupEditorDialog', component: ProjectGroupEditorDialog,
  args: { project, projects: [project, { path: '/second', name: 'Second Local Project' }], api: projectGroupsApiFixture(), onClose: () => {}, onSaved: () => {} },
} satisfies Meta<typeof ProjectGroupEditorDialog>
export default meta
type Story = StoryObj<typeof meta>

export const Create: Story = {}
export const Edit: Story = { args: { group: projectGroupFixture } }

export const ManySessions: Story = {
  args: { api: projectGroupsApiFixture({
    options: async () => ({
      harnesses: ['codex', 'acp-antigravity', 'dsh'],
      sessions: Array.from({ length: 24 }, (_, i) => ({
        sessionId: String(i), harnessId: i % 2 ? 'codex' : 'dsh',
        title: 'Project ' + i + ' – Review the desktop session picker and restore long conversation titles',
      })),
    }),
  }) },
}
export const Empty: Story = { args: { api: projectGroupsApiFixture({
  options: async () => ({ sessions: [], harnesses: ['codex'] }), discover: async () => [],
}) } }
export const Loading: Story = { args: { api: projectGroupsApiFixture({ options: () => new Promise(() => {}) }) } }
export const DiscoveryError: Story = { args: { api: projectGroupsApiFixture({
  discover: async () => { throw new Error('Session service unavailable') },
}) } }
export const Narrow: Story = { ...ManySessions, globals: { viewport: { value: 'mobile1' } } }
