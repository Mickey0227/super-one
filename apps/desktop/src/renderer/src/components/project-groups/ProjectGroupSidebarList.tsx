import { MessageSquareMore } from 'lucide-react'
import { cn } from '@superone/ui/lib/utils'
import type { ProjectGroupsAPI } from '@superone/shared/project-groups'
import { useAppStore } from '@/stores/app'
import { useProjectGroups } from '@/lib/project-groups/use-project-groups'

export function ProjectGroupSidebarList({ path, api }: { path: string; api: ProjectGroupsAPI }) {
  const { data } = useProjectGroups(path, api)
  const openId = useAppStore((state) => state.openProjectGroupId)
  const setOpen = useAppStore((state) => state.setOpenProjectGroupId)
  if (!data?.length) return null
  return <div className="grid gap-0.5 pl-2">
    {data.map((group) => <button key={group.id} type="button" title={group.name} aria-current={openId === group.id ? 'true' : undefined}
      className={cn('flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-sidebar-hover', openId === group.id && 'bg-sidebar-hover')}
      onClick={() => setOpen(group.id)}>
      <MessageSquareMore className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{group.name}</span>
      {group.unread > 0 && <span className="text-sidebar-foreground/70">{group.unread}</span>}
    </button>)}
  </div>
}
