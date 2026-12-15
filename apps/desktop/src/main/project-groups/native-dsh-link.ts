import { basename, dirname } from 'node:path'

let resolvePath: ((sessionId: string) => string | undefined) | undefined

export function registerNativeDshPathResolver(resolver: typeof resolvePath): void {
  resolvePath = resolver
}

export function nativeDshPathForSession(sessionId: string): string | undefined {
  return resolvePath?.(sessionId)
}

export function newNativeDshSessionId(sessionId: string): string {
  return `session-${sessionId}`
}

export function reservedNativeDshSessionId(sessionId: string, path?: string): string | undefined {
  const id = newNativeDshSessionId(sessionId)
  return path && basename(dirname(path)) === id ? id : undefined
}
