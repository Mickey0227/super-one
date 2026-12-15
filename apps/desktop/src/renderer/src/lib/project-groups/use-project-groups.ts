import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ProjectGroupDraft, ProjectGroupsAPI } from '@superone/shared/project-groups'

type Result<T> = { data?: T; error?: string }

const subscribeDesktopApi = () => () => {}
const desktopApiSnapshot = () => {
  const api = typeof window === 'undefined' ? undefined : window.app?.projectGroups
  return typeof api?.list === 'function' ? api : undefined
}
const serverApiSnapshot = () => undefined

export function useDesktopProjectGroupsApi(): ProjectGroupsAPI | undefined {
  return useSyncExternalStore(subscribeDesktopApi, desktopApiSnapshot, serverApiSnapshot)
}

function useGroupResource<T>(load: () => Promise<T> | undefined, subscribe: (reload: () => void) => (() => void) | undefined) {
  const [result, setResult] = useState<{ load: typeof load; value: Result<T> }>()
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision((current) => current + 1), [])
  useEffect(() => subscribe(reload), [subscribe, reload])
  useEffect(() => {
    let active = true
    void Promise.resolve().then(load).then((data) => {
      if (active) setResult({ load, value: { data } })
    }, (error: unknown) => {
      if (active) setResult({ load, value: { error: error instanceof Error ? error.message : String(error) } })
    })
    return () => { active = false }
  }, [load, revision])
  return { ...(result?.load === load ? result.value : undefined), reload }
}

export function useProjectGroups(path: string, api?: ProjectGroupsAPI) {
  const load = useCallback(() => api?.list(path), [api, path])
  const subscribe = useCallback((reload: () => void) => api?.onChanged((projectPath) => {
    if (projectPath === path) reload()
  }), [api, path])
  return useGroupResource(load, subscribe)
}

export function useProjectGroup(id: string, api: ProjectGroupsAPI) {
  // Subscribe before loading. A push can arrive while get() is in flight.
  const [updates, setUpdates] = useState(() => new Map<string, ProjectGroupDraft>())
  useEffect(() => api.onDraft(id, (groupId, draft) => {
    if (groupId !== id) return
    setUpdates(previous => {
      const current = previous.get(draft.turnId)
      if (current && current.revision >= draft.revision) return previous
      return new Map(previous).set(draft.turnId, draft)
    })
  }), [api, id])
  const load = useCallback(() => api.get(id), [api, id])
  const subscribe = useCallback((reload: () => void) => api.onChanged((_path, groupId) => {
    if (groupId === id) reload()
  }), [api, id])
  const result = useGroupResource(load, subscribe)
  const drafts = result.data?.drafts
  useEffect(() => {
    setUpdates(previous => {
      const next = new Map(previous)
      for (const key of previous.keys()) {
        if (!drafts?.some(draft => draft.turnId === key)) next.delete(key)
      }
      return next.size === previous.size ? previous : next
    })
  }, [drafts])
  // Only the authoritative snapshot can start or end a turn. Late pushes
  // cannot resurrect a committed reply or overwrite the next turn.
  const streamingReplies = new Map<string, string>()
  for (const draft of drafts ?? []) {
    const update = updates.get(draft.turnId)
    streamingReplies.set(draft.memberId, update && update.revision > draft.revision ? update.text : draft.text)
  }
  return { ...result, streamingReplies }
}
