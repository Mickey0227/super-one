/** Include the working project's name only when a session comes from elsewhere. */
export function projectGroupSessionTitle(
  session: { projectPath?: string; projectName?: string },
  currentPath: string,
  title = '',
): string {
  const project = session.projectPath && session.projectPath !== currentPath
    ? session.projectName || session.projectPath.split(/[\\/]/).filter(Boolean).at(-1) || session.projectPath
    : undefined
  return [project ? `[${project}]` : '', title.trim()].filter(Boolean).join(' ')
}
