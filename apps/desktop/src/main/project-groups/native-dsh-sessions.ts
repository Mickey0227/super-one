import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { encodeSegment, generationLogFilename, generationLogPath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { SessionWriteLease } from '@deepseek-ai/dsh-session-persistence-jsonl/src/lease.ts'
import { compressZstdFrame, scanZstdFrames } from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'
import type { NativeSessionCandidate } from '@superone/shared/project-groups'
import log from '../logger'
import { writeNativeAtomic as writeAtomic } from './native-atomic-file'
import { dshHomeOfSession, nativeDshHome } from './native-dsh-workspace'
import { normalizeNativeProjectPath } from './native-session-path'

const LOG_SUFFIX = /\.jsonl(?:\.zst[d]?)?$/i
const COMPRESSED = /\.zst[d]?$/i
const HEADER_MAX = 64 * 1024
const LOG_MAX = 256 * 1024 * 1024
const CACHE_MAX = 512 * 1024
const TITLE_LOG_MAX = 64 * 1024 * 1024
const TITLE_MAX_BYTES = 160
const TITLE_FALLBACK_MAX_WORDS = 12
const TITLE_FALLBACK_MAX_BYTES = 96
const TITLE_CONTROL_RE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)|(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]|\u001B[@-_]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

function cleanTitleText(input: string): string {
  return input.replace(TITLE_CONTROL_RE, '').replace(/\s+/gu, ' ').trim()
}

function truncateTitleUtf8(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let used = 0
  let output = ''
  for (const ch of input) {
    const bytes = Buffer.byteLength(ch, 'utf8')
    if (used + bytes > maxBytes) break
    output += ch
    used += bytes
  }
  return output
}

function normalizeSessionTitle(input: string, maxBytes: number): string {
  return truncateTitleUtf8(cleanTitleText(input), maxBytes).trimEnd()
}

function fallbackSessionTitle(input: string, maxWords: number, maxBytes: number): string {
  const words = cleanTitleText(input).split(' ').filter(Boolean).slice(0, maxWords)
  return truncateTitleUtf8(words.join(' '), maxBytes).trimEnd()
}

interface Header { id: string; cwd: string; version: number; createdAt?: number }
export interface DshCandidate { candidate: NativeSessionCandidate; path: string; header: Header }

function hash(data: Buffer | string): string { return createHash('sha256').update(data).digest('hex') }

function decodeHeader(bytes: Buffer, compressed: boolean): Header {
  if (compressed) {
    const first = scanZstdFrames(bytes, 1).frames[0]
    if (!first) throw new Error('Missing DSH header frame')
    bytes = zstdDecompressSync(bytes.subarray(first.start, first.end), { maxOutputLength: HEADER_MAX })
  }
  const newline = bytes.indexOf(10)
  if (newline < 0 || newline > HEADER_MAX) throw new Error('Missing DSH header line')
  const header = JSON.parse(bytes.subarray(0, newline).toString('utf8').replace(/^\uFEFF/, ''))
  if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id || typeof header.cwd !== 'string'
    || !Number.isSafeInteger(header.version) || header.version < 0 || header.version > SESSION_FORMAT_VERSION) {
    throw new Error('Unsupported DSH session header')
  }
  return header as Header
}

async function headerAt(path: string): Promise<Header> {
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(HEADER_MAX)
    const { bytesRead } = await file.read(bytes)
    return decodeHeader(bytes.subarray(0, bytesRead), COMPRESSED.test(path))
  } finally { await file.close() }
}

export function nativeDshExportPath(cwd: string, providerId: string): string {
  return generationLogPath(join(nativeDshHome(), 'sessions'), cwd, SessionId(providerId), SESSION_FORMAT_VERSION, 'zstd')
}

export async function nativeDshSessionIdAt(path: string, cwd: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return undefined
    const header = await headerAt(path)
    if (normalizeNativeProjectPath(header.cwd) === normalizeNativeProjectPath(cwd)) return header.id
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('[project-groups] DSH workspace membership deferred: %s', String(error))
    }
  }
}

async function* logsAt(dir: string, depth = 0): AsyncGenerator<string> {
  if (depth > 8) return
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && !entry.name.startsWith('.')) yield* logsAt(path, depth + 1)
    else if (entry.isFile() && LOG_SUFFIX.test(entry.name)) yield path
  }
}

async function cachedDshTitle(path: string, header: Header): Promise<string | undefined> {
  const home = dshHomeOfSession(path)
  if (!home) return undefined
  const encoded = encodeSegment(header.id)
  const names = encoded === header.id ? [`${header.id}.json`] : [`${encoded}.json`, `${header.id}.json`]
  for (const name of names) {
    const file = join(home, 'storages', 'session_projcache', 'sessions', name)
    try {
      const stat = await lstat(file)
      if (!stat.isFile() || stat.size > CACHE_MAX) continue
      const parsed = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')) as {
        identity?: { createdAt?: unknown; cwd?: unknown }
        rows?: { title?: { val?: unknown } }
      }
      const identity = parsed?.identity
      if (identity && typeof identity === 'object') {
        if (typeof identity.createdAt === 'number' && typeof header.createdAt === 'number' && identity.createdAt !== header.createdAt) continue
        if (typeof identity.cwd === 'string' && normalizeNativeProjectPath(identity.cwd) !== normalizeNativeProjectPath(header.cwd)) continue
      }
      const val = parsed?.rows?.title?.val
      const raw = typeof val === 'string'
        ? val
        : val && typeof val === 'object' && typeof (val as { title?: unknown }).title === 'string'
          ? (val as { title: string }).title
          : undefined
      if (!raw) continue
      const normalized = normalizeSessionTitle(raw, TITLE_MAX_BYTES)
      if (normalized) return normalized
    } catch { /* Missing or unreadable cache falls back to log scan. */ }
  }
  return undefined
}

function scanDshTitleText(text: string, state: { latestTitle?: string; firstUserText?: string }): void {
  for (const line of text.split('\n')) {
    if (!line) continue
    const hasTitle = line.includes('"session/title"')
    const hasUser = !state.firstUserText && line.includes('"user/message"')
    if (!hasTitle && !hasUser) continue
    try {
      const event = JSON.parse(line) as {
        type?: unknown
        data?: { title?: unknown; source?: { kind?: unknown }; content?: unknown }
      }
      if (event?.type === 'session/title' && typeof event.data?.title === 'string') {
        const normalized = normalizeSessionTitle(event.data.title, TITLE_MAX_BYTES)
        if (normalized) state.latestTitle = normalized
      } else if (!state.firstUserText && event?.type === 'user/message' && event.data?.source?.kind === 'user' && Array.isArray(event.data.content)) {
        const textBlocks = event.data.content
          .filter((block): block is { type: 'text'; text: string } => Boolean(block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'))
          .map((block) => block.text)
          .join('\n')
        const fallback = fallbackSessionTitle(textBlocks, TITLE_FALLBACK_MAX_WORDS, TITLE_FALLBACK_MAX_BYTES)
        if (fallback) state.firstUserText = fallback
      }
    } catch { /* Skip malformed or partial line. */ }
  }
}

async function logDshTitle(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > TITLE_LOG_MAX) return undefined
    const bytes = await readFile(path)
    const state: { latestTitle?: string; firstUserText?: string } = {}
    if (COMPRESSED.test(path)) {
      const { frames } = scanZstdFrames(bytes)
      let remaining = TITLE_LOG_MAX
      for (const frame of frames) {
        if (remaining <= 0) break
        try {
          const decoded = zstdDecompressSync(bytes.subarray(frame.start, frame.end), { maxOutputLength: remaining })
          remaining -= decoded.length
          scanDshTitleText(decoded.toString('utf8'), state)
        } catch { break }
      }
    } else {
      scanDshTitleText(bytes.toString('utf8'), state)
    }
    return state.latestTitle || state.firstUserText
  } catch {
    return undefined
  }
}

export async function discoverDshSessions(projectPath: string, home: string, configuredHome?: string): Promise<DshCandidate[]> {
  const defaultHome = join(home, '.dsh')
  const homes = new Set([defaultHome, ...(configuredHome?.trim() ? [resolve(configuredHome)] : [])])
  const roots = new Set<string>(configuredHome?.trim() ? [resolve(configuredHome)] : [])
  for (const dshHome of homes) {
    roots.add(join(dshHome, 'sessions'))
    const profiles = join(dshHome, 'profiles')
    for (const profile of await readdir(profiles, { withFileTypes: true }).catch(() => [])) {
      if (profile.isDirectory()) roots.add(join(profiles, profile.name, 'sessions'))
    }
  }
  const cwd = normalizeNativeProjectPath(projectPath)
  const found = new Map<string, DshCandidate>()
  const seen = new Set<string>()
  for (const root of roots) {
    for await (const path of logsAt(root)) {
      if (seen.has(path)) continue
      seen.add(path)
      try {
        const header = await headerAt(path)
        if (normalizeNativeProjectPath(header.cwd) !== cwd) continue
        const stat = await lstat(path)
        const previous = found.get(header.id)
        const updatedAt = stat.mtime.toISOString()
        if (previous && (previous.header.version > header.version || (previous.header.version === header.version && previous.candidate.updatedAt! >= updatedAt))) continue
        const fileName = basename(path).replace(LOG_SUFFIX, '')
        found.set(header.id, { path, header, candidate: {
          id: hash(path), harnessId: 'dsh', cwd: header.cwd, updatedAt,
          title: /^session(?:\.v\d+)?$/.test(fileName) ? header.id.slice(0, 8) : fileName,
        } })
      } catch { /* One stale or unreadable artifact does not hide other sessions. */ }
    }
  }
  const candidates = [...found.values()]
  await Promise.all(candidates.map(async (item) => {
    const resolved = await cachedDshTitle(item.path, item.header) || await logDshTitle(item.path)
    if (resolved) item.candidate.title = resolved
  }))
  return candidates.sort((a, b) => b.candidate.updatedAt!.localeCompare(a.candidate.updatedAt!))
}

async function readStable(path: string): Promise<Buffer> {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.size > LOG_MAX) throw new Error('DSH session log is unavailable or too large')
  const data = await readFile(path)
  const after = await lstat(path, { bigint: true })
  if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new Error('DSH session log changed while reading')
  }
  return data
}

async function localEncoding(bytes: Buffer, compressed: boolean): Promise<Buffer> {
  if (compressed) {
    const scan = scanZstdFrames(bytes)
    if (scan.frames.at(-1)?.end !== bytes.length) throw new Error('DSH log has an incomplete frame')
    return bytes
  }
  const chunks: Buffer[] = []
  let start = 0
  while (start < bytes.length) {
    // The header is its own frame, and body frame boundaries fall on complete JSONL records.
    const target = start === 0 ? 0 : Math.min(start + HEADER_MAX, bytes.length - 1)
    let newline = start === 0 ? bytes.indexOf(10) : bytes.lastIndexOf(10, target)
    if (newline < start) newline = bytes.indexOf(10, target)
    if (newline === -1) throw new Error('DSH log has an incomplete record')
    chunks.push(await compressZstdFrame(bytes.subarray(start, newline + 1)))
    start = newline + 1
  }
  return Buffer.concat(chunks)
}

function externalEncoding(bytes: Buffer, compressed: boolean): Buffer {
  const { frames } = scanZstdFrames(bytes)
  if (frames.at(-1)?.end !== bytes.length) throw new Error('Local DSH log has an incomplete frame')
  if (compressed) return bytes
  let remaining = LOG_MAX
  return Buffer.concat(frames.map((frame) => {
    const decoded = zstdDecompressSync(bytes.subarray(frame.start, frame.end), { maxOutputLength: Math.max(1, remaining) })
    remaining -= decoded.length
    if (remaining < 0) throw new Error('DSH session log is too large to synchronize')
    return decoded
  }))
}

const IMAGE_DIGEST_RE = /"sha256:([a-f0-9]{64})"/g
const FILE_DIGEST_RE = /"file[-:]sha256:([a-f0-9]{64})"/g

/** Collect unique content-addressed attachment digests referenced by a DSH session log. */
export function extractDshAttachmentDigests(logText: string): { imageDigests: string[]; fileDigests: string[] } {
  const images = new Set<string>()
  const files = new Set<string>()
  for (const match of logText.matchAll(IMAGE_DIGEST_RE)) images.add(match[1]!)
  for (const match of logText.matchAll(FILE_DIGEST_RE)) files.add(match[1]!)
  return { imageDigests: [...images], fileDigests: [...files] }
}

async function copyImmutableFile(src: string, dst: string): Promise<void> {
  if (await lstat(dst).catch(() => null)) return
  const srcStat = await lstat(src).catch(() => null)
  if (!srcStat?.isFile()) return
  await mkdir(dirname(dst), { recursive: true })
  try {
    await copyFile(src, dst, constants.COPYFILE_EXCL)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/**
 * Mirror immutable content-addressed attachments (`attachments/v1/objects/...`,
 * `file-objects/...`, `files/...`) referenced by `logBytes` between an external
 * DSH home and SuperOne's `attachmentHome`.
 */
async function syncDshAttachmentObjects(fromHome: string, toHome: string, logBytes: Buffer, compressed: boolean): Promise<void> {
  if (!fromHome || !toHome || normalizeNativeProjectPath(fromHome) === normalizeNativeProjectPath(toHome)) return
  let text: string
  try {
    text = (compressed ? externalEncoding(logBytes, false) : logBytes).toString('utf8')
  } catch {
    return
  }
  const { imageDigests, fileDigests } = extractDshAttachmentDigests(text)
  if (imageDigests.length === 0 && fileDigests.length === 0) return
  const fromRoot = join(fromHome, 'attachments', 'v1')
  const toRoot = join(toHome, 'attachments', 'v1')
  for (const hex of imageDigests) {
    const prefix = hex.slice(0, 2)
    try { await copyImmutableFile(join(fromRoot, 'objects', prefix, hex), join(toRoot, 'objects', prefix, hex)) }
    catch (error) { log.debug('[project-groups] DSH image attachment sync skipped for %s: %s', hex, String(error)) }
  }
  for (const hex of fileDigests) {
    const prefix = hex.slice(0, 2)
    try {
      await copyImmutableFile(join(fromRoot, 'file-objects', prefix, hex), join(toRoot, 'file-objects', prefix, hex))
      const srcDir = join(fromRoot, 'files', prefix, hex)
      for (const entry of await readdir(srcDir, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile()) await copyImmutableFile(join(srcDir, entry.name), join(toRoot, 'files', prefix, hex, entry.name))
      }
    } catch (error) { log.debug('[project-groups] DSH file attachment sync skipped for %s: %s', hex, String(error)) }
  }
}

interface Baseline { external: string; local: string; sourcePath: string; path: string; version: number }

/**
 * Whether the write lease is held elsewhere. The lease module raises its own
 * error class, but the harness bundles a copy per runtime, so the name is the
 * portable identity. Contention is the one outcome the mirror must not treat as
 * a failure: both copies stay intact and the next turn retries.
 */
function isWriteLeaseHeld(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'SessionAlreadyOwnedError'
}

/** The mirror follows DSH's canonical layout and shares the native writer's kernel lease. */
export class NativeDshMirror {
  private pending: Promise<void> = Promise.resolve()

  constructor(
    private readonly root: string,
    private readonly cwd: string,
    private readonly providerId: string,
    private readonly externalPath: string,
    private readonly options?: {
      publishNew?: boolean
      localAttachmentHome?: string
      externalAttachmentHome?: string
      onSynced?: (path: string) => Promise<unknown>
      /** Another client holds the write lease; the turn stays queued for a retry. */
      onWritebackDeferred?: () => void
      /** A writeback landed, so an earlier deferral is settled. */
      onWritebackSettled?: () => void
    },
  ) {}

  private get attachmentHomes(): { localHome?: string; externalHome?: string } {
    return {
      localHome: this.options?.localAttachmentHome,
      externalHome: this.options?.externalAttachmentHome ?? dshHomeOfSession(this.externalPath),
    }
  }

  private local(version = SESSION_FORMAT_VERSION) {
    return generationLogPath(this.root, this.cwd, SessionId(this.providerId), version, 'zstd')
  }

  private get baselinePath() { return join(dirname(this.local()), '.superone-native-sync.json') }

  private async baseline(): Promise<Baseline | undefined> {
    try { return JSON.parse(await readFile(this.baselinePath, 'utf8')) as Baseline }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  private async readLocal(): Promise<{ path: string; data: Buffer } | undefined> {
    for (let version = SESSION_FORMAT_VERSION; version >= 0; version--) {
      const path = this.local(version)
      try { return { path, data: await readStable(path) } }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }

  private assertHeader(bytes: Buffer, path: string): Header {
    const header = decodeHeader(bytes, COMPRESSED.test(path))
    if (header.id !== this.providerId || normalizeNativeProjectPath(header.cwd) !== normalizeNativeProjectPath(this.cwd)) {
      throw new Error('DSH session identity changed')
    }
    return header
  }

  private sourceFor(baseline?: Baseline): string {
    if (!baseline || (baseline.sourcePath !== this.externalPath && baseline.path !== this.externalPath)) return this.externalPath
    if (dirname(baseline.path) !== dirname(this.externalPath)) throw new Error('DSH mirror baseline moved outside its session directory')
    return baseline.path
  }

  private saveBaseline(path: string, version: number, external: Buffer, local: Buffer, previous?: Baseline): Promise<void> {
    const sourcePath = previous && previous.path === this.sourceFor(previous) ? previous.sourcePath : this.externalPath
    const value: Baseline = { external: hash(external), local: hash(local), sourcePath, path, version }
    return writeAtomic(this.baselinePath, Buffer.from(JSON.stringify(value)))
  }

  async refresh(releaseLocal?: () => Promise<void>): Promise<void> {
    await this.pending
    const baseline = await this.baseline()
    const path = this.sourceFor(baseline)
    const external = await readStable(path).catch((error) => {
      if (this.options?.publishNew && !baseline && error.code === 'ENOENT') return undefined
      throw error
    })
    if (!external) return
    const header = this.assertHeader(external, path)
    const { localHome, externalHome } = this.attachmentHomes
    if (localHome && externalHome) {
      await syncDshAttachmentObjects(externalHome, localHome, external, COMPRESSED.test(path))
    }
    const externalHash = hash(external)
    if (baseline?.path === path && baseline.external === externalHash) {
      const local = await lstat(this.local(baseline.version)).catch(() => null)
      if (local?.isFile()) return
    }
    const prior = await this.readLocal()
    const converted = await localEncoding(external, COMPRESSED.test(path))
    if (prior?.data.equals(converted)) {
      await this.saveBaseline(path, header.version, external, prior.data, baseline)
      return
    }
    if (prior && (!baseline || baseline.path !== path || hash(prior.data) !== baseline.local || header.version < baseline.version)) {
      throw new Error('Both copies of the DSH session changed')
    }
    await releaseLocal?.()
    const destination = this.local(header.version)
    const lease = await SessionWriteLease.acquire(dirname(destination), SessionId(this.providerId))
    try {
      await writeAtomic(destination, converted, 0o600, async () => {
        const [current, native] = await Promise.all([this.readLocal(), readStable(path)])
        if (current?.path !== prior?.path || (current && prior && !current.data.equals(prior.data))) {
          throw new Error('The local DSH session changed while copying')
        }
        if (hash(native) !== externalHash) throw new Error('DSH session changed while copying')
      })
      await this.saveBaseline(path, header.version, external, converted, baseline)
    } finally { await lease.release() }
  }

  settled(): Promise<void> { return this.pending }

  private async publishFirstLog(): Promise<boolean> {
    const path = this.externalPath
    const sessionDir = dirname(path)
    const projectDir = dirname(sessionDir)
    const sessionsDir = dirname(projectDir)
    const home = dirname(sessionsDir)
    const id = SessionId(this.providerId)
    const local = await this.readLocal()
    if (!local) return false
    const header = this.assertHeader(local.data, local.path)
    const expected = generationLogPath(sessionsDir, this.cwd, id, header.version, 'zstd')
    if (basename(sessionsDir).toLowerCase() !== 'sessions' || normalizeNativeProjectPath(path) !== normalizeNativeProjectPath(expected)) {
      throw new Error('DSH export path is outside the canonical session layout')
    }
    if (!(await lstat(home)).isDirectory()) throw new Error('DSH home is not a directory')
    for (const dir of [sessionsDir, projectDir, sessionDir]) {
      const info = await lstat(dir).catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      if (info && !info.isDirectory()) throw new Error('DSH export directory is not a regular directory')
    }
    const lease = await SessionWriteLease.acquire(sessionDir, id)
    try {
      const output = externalEncoding(local.data, true)
      try {
        await writeAtomic(path, output, 0o600, undefined, true)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await readStable(path)).equals(output)) throw error
      }
      await this.saveBaseline(path, header.version, output, local.data)
      const { localHome, externalHome } = this.attachmentHomes
      if (localHome && externalHome) await syncDshAttachmentObjects(localHome, externalHome, local.data, true)
      return true
    } finally { await lease.release() }
  }

  writeBack(flushLocal?: () => Promise<void>): Promise<void> {
    this.pending = this.pending.then(async () => {
      await flushLocal?.()
      const baseline = await this.baseline()
      if (!baseline) {
        if (this.options?.publishNew && await this.publishFirstLog()) await this.options.onSynced?.(this.externalPath)
        return
      }
      if (baseline.sourcePath !== this.externalPath && baseline.path !== this.externalPath) return
      const path = this.sourceFor(baseline)
      // An absent native log may have been deleted by the client. Do not recreate its directories.
      await lstat(path)
      const lease = await SessionWriteLease.acquire(dirname(path), SessionId(this.providerId))
      let destination = path
      let writtenLocal: Buffer | undefined
      try {
        const external = await readStable(path)
        if (hash(external) !== baseline.external) throw new Error('The native DSH session changed during the SuperOne turn')
        const header = this.assertHeader(external, path)
        const localEntry = await this.readLocal()
        if (!localEntry) return
        const local = localEntry.data
        const localHeader = this.assertHeader(local, localEntry.path)
        if (localHeader.version < header.version || localHeader.version < baseline.version) {
          throw new Error('Local DSH generation predates the synchronized session')
        }
        if (hash(local) !== baseline.local) {
          const compressed = COMPRESSED.test(path)
          const compression = compressed ? 'zstd' : 'none'
          if (header.version !== localHeader.version) {
            const sourceName = generationLogFilename(header.version, compression)
            if (basename(dirname(path)) !== encodeSegment(this.providerId) || basename(path).replace(/\.zst$/i, '.zstd') !== sourceName) {
              throw new Error('Upgrade the legacy flat-layout DSH session before writeback')
            }
            // Publish the newer generation alongside the old one so older readers retain their log.
            destination = join(dirname(path), generationLogFilename(localHeader.version, compression))
          }
          const output = externalEncoding(local, compressed)
          const { mode } = await lstat(path)
          await writeAtomic(destination, output, mode & 0o777, async () => {
            if (hash(await readStable(path)) !== baseline.external) throw new Error('The native DSH session changed before writeback')
          }, destination !== path)
          await this.saveBaseline(destination, localHeader.version, output, local, baseline)
          writtenLocal = local
        }
      } finally { await lease.release() }
      if (writtenLocal) {
        const { localHome, externalHome } = this.attachmentHomes
        if (localHome && externalHome) await syncDshAttachmentObjects(localHome, externalHome, writtenLocal, true)
      }
      await this.options?.onSynced?.(destination)
      this.options?.onWritebackSettled?.()
    }).catch((error: unknown) => {
      if (isWriteLeaseHeld(error)) {
        // Not a failure: another DSH client owns the session right now, so keep
        // this turn local-only and let the next writeback carry it across.
        log.debug('[project-groups] DSH writeback queued behind an external client for %s', this.providerId)
        this.options?.onWritebackDeferred?.()
        return
      }
      log.warn('[project-groups] DSH writeback deferred for %s: %s', this.providerId, String(error))
    })
    return this.pending
  }
}
