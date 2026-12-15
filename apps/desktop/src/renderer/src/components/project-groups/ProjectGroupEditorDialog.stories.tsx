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
