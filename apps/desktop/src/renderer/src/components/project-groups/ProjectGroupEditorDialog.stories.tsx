import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect, userEvent, within } from 'storybook/test'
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

export const NativeCodexFolders: Story = {
  args: { api: projectGroupsApiFixture({ discover: async () => [
    { id: 'thread', title: 'Lighting', harnessId: 'codex', cwd: '/blender test' },
  ] }) },
  play: async () => {
    const dialog = within(document.body)
    await userEvent.click(await dialog.findByRole('button', { name: /^Codex$/ }))
    await userEvent.click(dialog.getByRole('button', { name: /All Projects|全部项目/ }))
    await expect(await dialog.findByRole('checkbox', { name: /blender test/ })).toBeVisible()
  },
}

export const CrossProjectSessions: Story = {
  args: { api: projectGroupsApiFixture({ options: async () => ({
    harnesses: ['codex', 'acp-antigravity', 'dsh'], sessions: [
      { sessionId: 'local', title: 'Release Checklist', harnessId: 'codex', projectPath: '/project', projectName: 'SuperOne' },
      { sessionId: 'foreign', title: 'Review the shared API and database migration plan', harnessId: 'dsh',
        projectPath: '/second', projectName: 'Second Local Project With a Long Name' },
    ],
  }) }) },
  play: async () => {
    const dialog = within(document.body)
    await userEvent.click(await dialog.findByRole('button', { name: /All Projects|全部项目/ }))
    const session = dialog.getByRole('checkbox', { name: /Second Local Project With a Long Name/ })
    await userEvent.click(session)
    await expect(session).toBeChecked()
    await userEvent.click(dialog.getByRole('button', { name: /Current Project Only|仅当前项目/ }))
    await expect(dialog.queryByRole('checkbox', { name: /Second Local Project/ })).toBeNull()
    await expect(dialog.getByText(/\[Second Local Project With a Long Name\]/)).toBeVisible()
  },
}
export const CrossProjectNarrow: Story = { ...CrossProjectSessions, globals: { viewport: { value: 'mobile1' } } }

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
