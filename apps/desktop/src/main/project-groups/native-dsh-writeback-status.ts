/**
 * Which DSH sessions SuperOne still owes a writeback because another DSH client
 * holds the session's kernel write lease. The mirror keeps both copies and
 * retries on the next turn, so this is a wait rather than a failure: the
 * project-group pane shows it as a status line instead of an error.
 *
 * Keyed by the SuperOne session id, the identity the group members and the
 * composer already use.
 */

import log from '../logger'

type Listener = (sessionId: string, deferred: boolean) => void

const deferred = new Set<string>()
const listeners = new Set<Listener>()

/** One listener must never be able to hide the status from the others. */
function notify(sessionId: string, waiting: boolean): void {
  for (const listener of listeners) {
    try {
      listener(sessionId, waiting)
    } catch (error) {
      log.warn('[project-groups] DSH writeback watcher failed: %s', String(error))
    }
  }
}

export function isNativeDshWritebackDeferred(sessionId: string): boolean {
  return deferred.has(sessionId)
}

/** Record that the native write lease was taken; repeated marks stay one entry. */
export function markNativeDshWritebackDeferred(sessionId: string): void {
  if (deferred.has(sessionId)) return
  deferred.add(sessionId)
  notify(sessionId, true)
}

/** The pending turn reached the native session, or the session went away. */
export function clearNativeDshWritebackDeferred(sessionId: string): void {
  if (!deferred.delete(sessionId)) return
  notify(sessionId, false)
}

/** Watch for sessions starting or finishing a deferred writeback. */
export function watchNativeDshWritebackStatus(listener: Listener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
