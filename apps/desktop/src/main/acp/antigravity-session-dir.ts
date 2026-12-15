import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * `agy acp --app-data-dir` names the subdirectory of `--gemini-dir` that holds
 * the ACP session index and trajectory files. The directory name is what makes
 * sessions visible to a product: `session/list` only reports the ones whose
 * payload lives in that directory, so two products that pick different names
 * never see each other's conversations.
 */

/** Sessions the Antigravity CLI owns; `agy acp` uses it when no flag is given. */
export const ANTIGRAVITY_CLI_DATA_DIR = 'antigravity-cli'

/** Sessions the Antigravity desktop app owns. */
export const ANTIGRAVITY_DESKTOP_DATA_DIR = 'antigravity'

/** Sessions SuperOne's managed Antigravity accounts own inside their profile. */
export const ANTIGRAVITY_ACP_DATA_DIR = 'antigravity-acp'

export function antigravityDesktopRoot(home: string = homedir()): string {
  return join(home, '.gemini', ANTIGRAVITY_DESKTOP_DATA_DIR)
}

/** The `--app-data-dir` value a launch was configured with, if any. */
export function antigravityDataDirArg(args: readonly string[] | undefined): string | null {
  if (!args) return null
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--app-data-dir' || arg === '--app_data_dir') {
      return args[index + 1] ?? ''
    }
    if (arg.startsWith('--app-data-dir=') || arg.startsWith('--app_data_dir=')) {
      return arg.slice(arg.indexOf('=') + 1)
    }
  }
  return null
}

/**
 * True when the configured launch points Antigravity at the desktop app's
 * session directory. The same harness args drive chat launches and native
 * session discovery, so this one setting decides both.
 */
export function antigravitySharesDesktopSessions(
  args: readonly string[] | undefined,
  desktopDataDir: string = ANTIGRAVITY_DESKTOP_DATA_DIR,
): boolean {
  const configured = antigravityDataDirArg(args)
  return configured !== null && configured.trim() === desktopDataDir
}

/**
 * The default CLI account shares the Antigravity desktop session directory, so
 * a session started in SuperOne shows up in the desktop app and the desktop's
 * own sessions can be resumed here. Managed accounts keep their profile
 * directory: they may be signed in as a different account, whose sessions do
 * not belong in the desktop's index. An explicit flag always wins.
 */
export function withSharedSessionDirectory(
  args: string[],
  profileGeminiDir: string | null,
): string[] {
  if (profileGeminiDir || antigravityDataDirArg(args) !== null) return args
  return [...args, '--app-data-dir', ANTIGRAVITY_DESKTOP_DATA_DIR]
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * True when the Antigravity desktop app holds a live backend for `home`. The
 * desktop writes `daemon/hub_<pid>.json` while its language server runs, so a
 * live pid is the strongest signal available without touching its databases.
 */
export function antigravityDesktopIsRunning(home: string = homedir()): boolean {
  const daemonDir = join(antigravityDesktopRoot(home), 'daemon')
  if (!existsSync(daemonDir)) return false
  let entries: string[]
  try {
    entries = readdirSync(daemonDir)
  } catch {
    return false
  }
  for (const entry of entries) {
    const match = /^hub_(\d+)\.json$/.exec(entry)
    if (match && isProcessAlive(Number(match[1]))) return true
  }
  return false
}

/**
 * Why sharing the desktop session directory needs care: both products write the
 * same SQLite index, and a rejected write is not reported — the session can end
 * up on disk without an index row, so the desktop never shows it.
 */
export function sharedDesktopSessionWarning(home: string = homedir()): string | null {
  if (!antigravityDesktopIsRunning(home)) return null
  return `Antigravity desktop is running and shares the session directory at ${antigravityDesktopRoot(home)}; concurrent writes to its session index can be dropped without an error. Close the desktop app to sync reliably.`
}
