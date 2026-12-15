import { lazy, Suspense } from 'react'
import { navigateToSession, watchSessionNavigation } from '@/lib/session-navigation'
import { BotPanelSessionLinkProvider } from '@/lib/session-links'
import { useDesktopProjectGroupsApi } from '@/lib/project-groups/use-project-groups'
import { useAppStore } from '@/stores/app'
import { CopyableMarkdown } from '../chat/markdown/CopyableMarkdown'
import { fileLinkComponents } from '../chat/markdown/chat-markdown-components'

const ProjectGroupView = lazy(() => import('./ProjectGroupView').then((module) => ({ default: module.ProjectGroupView })))
const renderMarkdown = (text: string) => <CopyableMarkdown text={text} isStreaming={false} components={fileLinkComponents} />
const projectName = (path: string) => useAppStore.getState().recentFolders.find((folder) => folder.path === path)?.name ?? path.split(/[\\/]/).filter(Boolean).at(-1) ?? path

async function openMember(projectPath: string, sessionId: string) {
  const navigation = watchSessionNavigation()
  try {
    const environmentId = await window.environment.sessionSource(projectPath)
    if (!environmentId) throw new Error('Session environment is unavailable')
    if (!navigation.stale()) await navigateToSession({ environmentId, sessionId }, { navigation })
  } finally { navigation.dispose() }
}

export function ProjectGroupPane({ id, markRead = true }: { id: string; markRead?: boolean }) {
  const api = useDesktopProjectGroupsApi()
  if (!api) return null
  const onRemoved = () => {
    const state = useAppStore.getState()
    if (state.openProjectGroupId === id) state.setOpenProjectGroupId(null)
  }
  return (
    <BotPanelSessionLinkProvider>
      <Suspense fallback={null}>
        <ProjectGroupView key={id} id={id} api={api} projectName={projectName} markRead={markRead}
          renderMarkdown={renderMarkdown} onOpenMember={openMember} onRemoved={onRemoved} />
      </Suspense>
    </BotPanelSessionLinkProvider>
  )
}
