import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ANTIGRAVITY_ACP_DATA_DIR,
  ANTIGRAVITY_CLI_DATA_DIR,
  ANTIGRAVITY_DESKTOP_DATA_DIR,
  antigravityDataDirArg,
  antigravityDesktopIsRunning,
  antigravityDesktopRoot,
  antigravitySharesDesktopSessions,
  sharedDesktopSessionWarning,
  withSharedSessionDirectory,
} from './antigravity-session-dir'

const homes: string[] = []

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'antigravity-session-dir-'))
  homes.push(home)
  return home
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('antigravity session directory', () => {
  it('finds the app data directory in every flag spelling agy accepts', () => {
    expect(antigravityDataDirArg(['acp', '--app-data-dir', 'antigravity'])).toBe('antigravity')
    expect(antigravityDataDirArg(['acp', '--app_data_dir', 'antigravity-cli'])).toBe(
      'antigravity-cli',
    )
    expect(antigravityDataDirArg(['acp', '--app-data-dir=antigravity'])).toBe('antigravity')
    expect(antigravityDataDirArg(['acp', '--app-data-dir'])).toBe('')
    expect(antigravityDataDirArg(['acp'])).toBeNull()
    expect(antigravityDataDirArg(undefined)).toBeNull()
  })

  it('shares the desktop directory only when the flag names it exactly', () => {
    expect(antigravitySharesDesktopSessions(['acp', '--app-data-dir', 'antigravity'])).toBe(true)
    expect(antigravitySharesDesktopSessions(['acp', '--app-data-dir=antigravity'])).toBe(true)
    expect(
      antigravitySharesDesktopSessions(['acp', '--app-data-dir', ANTIGRAVITY_CLI_DATA_DIR]),
    ).toBe(false)
    expect(antigravitySharesDesktopSessions(['acp', '--app-data-dir', ANTIGRAVITY_ACP_DATA_DIR])).toBe(
      false,
    )
    expect(antigravitySharesDesktopSessions(['acp'])).toBe(false)
    expect(antigravitySharesDesktopSessions(undefined)).toBe(false)
  })

  it('points the default CLI account at the desktop directory once', () => {
    expect(withSharedSessionDirectory(['acp'], null)).toEqual([
      'acp',
      '--app-data-dir',
      'antigravity',
    ])
    expect(withSharedSessionDirectory(['acp', '--app-data-dir', 'antigravity'], null)).toEqual([
      'acp',
      '--app-data-dir',
      'antigravity',
    ])
    expect(withSharedSessionDirectory(['acp', '--app-data-dir', 'antigravity-cli'], null)).toEqual([
      'acp',
      '--app-data-dir',
      'antigravity-cli',
    ])
  })

  it('keeps managed accounts inside their own profile', () => {
    expect(withSharedSessionDirectory(['acp'], 'C:\\profiles\\work')).toEqual(['acp'])
  })

  it('resolves the desktop root under the user home', () => {
    expect(antigravityDesktopRoot('C:\\Users\\someone')).toBe(
      join('C:\\Users\\someone', '.gemini', ANTIGRAVITY_DESKTOP_DATA_DIR),
    )
  })

  it('treats a live backend hub pid as a running desktop app', () => {
    const home = fakeHome()
    const daemon = join(antigravityDesktopRoot(home), 'daemon')
    mkdirSync(daemon, { recursive: true })
    writeFileSync(join(daemon, `hub_${process.pid}.json`), '{}')

    expect(antigravityDesktopIsRunning(home)).toBe(true)
    expect(sharedDesktopSessionWarning(home)).toMatch(/can be dropped without an error/)
  })

  it('ignores a stale hub file whose pid is gone', () => {
    const home = fakeHome()
    const daemon = join(antigravityDesktopRoot(home), 'daemon')
    mkdirSync(daemon, { recursive: true })
    writeFileSync(join(daemon, 'hub_999999.json'), '{}')

    expect(antigravityDesktopIsRunning(home)).toBe(false)
    expect(sharedDesktopSessionWarning(home)).toBeNull()
  })

  it('reports nothing when the desktop never ran', () => {
    const home = fakeHome()

    expect(antigravityDesktopIsRunning(home)).toBe(false)
    expect(sharedDesktopSessionWarning(home)).toBeNull()
  })
})
