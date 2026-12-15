import { posix, win32 } from 'node:path'

/** Paths that name a Windows location, including the `/E:/x` form some agents report. */
function isWindowsPath(path: string): boolean {
  return /^(?:[a-z]:[\\/]|\\\\|\/[a-z]:[\\/])/i.test(path)
}

/** Decode `file://` or percent-encoded URI paths reported by ACP agents (`agy session/list`). */
function decodeUriPath(path: string): string {
  const withoutScheme = path.replace(/^file:\/\/(?:localhost)?(?=\/)/i, '')
  if (!withoutScheme.startsWith('/') || !/%[0-9a-f]{2}/i.test(withoutScheme)) return withoutScheme
  try {
    return decodeURIComponent(withoutScheme)
  } catch {
    return withoutScheme
  }
}

/**
 * The plain filesystem spelling Codex Desktop itself stores for a project root:
 * no `\\?\` verbatim prefix and no trailing separator. Case is preserved.
 */
export function nativeProjectRootPath(path: string): string {
  const decoded = decodeUriPath(path)
  if (isWindowsPath(decoded)) {
    // Antigravity records desktop session directories as `/E:/project`; the
    // leading slash is a URI artifact, not part of the Windows path.
    const plain = decoded
      .replace(/^\/(?=[a-z]:[\\/])/i, '')
      .replace(/^\\\\\?\\UNC\\/i, '\\\\')
      .replace(/^\\\\\?\\/, '')
    const normal = win32.normalize(plain)
    return normal === win32.parse(normal).root ? normal : normal.replace(/[\\/]+$/, '')
  }
  const normal = posix.normalize(decoded)
  return normal === '/' ? normal : normal.replace(/\/+$/, '')
}

export function normalizeNativeProjectPath(path: string): string {
  if (process.platform === 'win32' || isWindowsPath(path)) return nativeProjectRootPath(path).toLowerCase()
  return nativeProjectRootPath(path)
}
