import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { generationLogPath } from '@deepseek-ai/dsh-session-persistence-jsonl/src/format.ts'
import { SessionWriteLease } from '@deepseek-ai/dsh-session-persistence-jsonl/src/lease.ts'
import { compressZstdFrame } from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts'
import { discoverDshSessions, NativeDshMirror } from './native-dsh-sessions'
import { codexHistory, listNativeRpcSessions } from './native-sessions'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('native project sessions', () => {
  it('paginates Codex and filters cwd with Windows path normalization', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({ data: [{ id: 'outside', cwd: 'C:\\Other' }], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ data: [{ id: 'inside', name: 'Repo planning', cwd: 'd:/Example/Repo/' }] })
    await expect(listNativeRpcSessions(rpc, 'D:\\example\\repo', 'codex')).resolves.toEqual([
      expect.objectContaining({ id: 'inside', title: 'Repo planning', harnessId: 'codex' }),
    ])
    expect(rpc).toHaveBeenNthCalledWith(2, 'thread/list', { limit: 100, cursor: 'page-2' })
  })

  it('reads Antigravity session/list results and ignores other projects', async () => {
    const rpc = vi.fn().mockResolvedValue({ sessions: [
      { sessionId: 'agy-native', cwd: 'D:/example/repo', title: 'Antigravity' },
      { sessionId: 'agy-other', cwd: 'D:/example/other' },
    ] })
    await expect(listNativeRpcSessions(rpc, 'D:\\example\\repo', 'acp-antigravity')).resolves.toEqual([
      expect.objectContaining({ id: 'agy-native', harnessId: 'acp-antigravity' }),
    ])
    expect(rpc).toHaveBeenCalledWith('session/list', {})

    const encodedRpc = vi.fn().mockResolvedValue({ sessions: [
      { sessionId: 'f0a7680b', cwd: '/e%3A/1test-%E5%A4%9Aagent', title: 'Reply To Message Binding' },
      { sessionId: 'other', cwd: '/e%3A/other' },
    ] })
    await expect(listNativeRpcSessions(encodedRpc, 'E:\\1test-多agent', 'acp-antigravity')).resolves.toEqual([
      expect.objectContaining({ id: 'f0a7680b', title: 'Reply To Message Binding', harnessId: 'acp-antigravity' }),
    ])
  })

  it('hydrates Codex user and assistant text in transcript order', () => {
    const history = codexHistory({ createdAt: 1_764_000_000, turns: [{ items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'Hello' }, { type: 'image' }] },
      { type: 'agentMessage', text: 'Hi' },
    ] }] }, 'local-session')
    expect(history.map((message) => [message.role, message.content])).toEqual([
      ['user', [{ type: 'text', text: 'Hello' }]], ['assistant', [{ type: 'text', text: 'Hi' }]],
    ])
  })

  it('discovers plaintext and zstd headers, mirrors the log, and preserves native writes on conflict', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-project-groups-'))
    roots.push(root)
    const project = join(root, 'Project')
    const externalDir = join(root, '.dsh', 'profiles', 'default', 'sessions')
    const localRoot = join(root, 'superone', 'deepseek-sessions')
    await mkdir(externalDir, { recursive: true })
    const header = (id: string, cwd = project) => `${JSON.stringify({ type: 'session', id, cwd, version: 4, createdAt: Date.now(), isSeeded: false, delegationDepth: 0 })}\n`
    const native = join(externalDir, 'plain.jsonl')
    const compressed = join(externalDir, 'compressed.jsonl.zst')
    await Promise.all([
      writeFile(native, header('plain-id')),
      writeFile(compressed, await compressZstdFrame(header('compressed-id'))),
      writeFile(join(externalDir, 'wrong.jsonl'), header('wrong-id', join(root, 'other'))),
    ])
    const found = await discoverDshSessions(project, root)
    expect(found.map((item) => item.header.id).sort()).toEqual(['compressed-id', 'plain-id'])
    const mirror = new NativeDshMirror(localRoot, project, 'plain-id', native)
    await mirror.refresh()
    const local = generationLogPath(localRoot, project, SessionId('plain-id'), 4, 'zstd')
    const original = await readFile(local)
    const superoneEvent = '{"type":"superone-event"}\n'
    await writeFile(local, Buffer.concat([original, await compressZstdFrame(superoneEvent)]))
    await mirror.writeBack()
    expect(await readFile(native, 'utf8')).toContain(superoneEvent)

    const nativeEvent = '{"type":"native-event"}\n'
    const fromNative = `${await readFile(native, 'utf8')}${nativeEvent}`
    await writeFile(native, fromNative)
    const held = await SessionWriteLease.acquire(dirname(local), SessionId('plain-id'))
    const beforeRefresh = await readFile(local)
    try {
      await expect(mirror.refresh()).rejects.toThrow()
      expect(await readFile(local)).toEqual(beforeRefresh)
    } finally { await held.release() }
    const release = vi.fn(async () => {})
    await mirror.refresh(release)
    expect(release).toHaveBeenCalledOnce()
    const refreshed = await readFile(local)
    await writeFile(local, Buffer.concat([refreshed, await compressZstdFrame(superoneEvent)]))
    await writeFile(native, `${fromNative}${nativeEvent}`)
    await mirror.writeBack()
    expect(await readFile(native, 'utf8')).toBe(`${fromNative}${nativeEvent}`)
    await expect(mirror.refresh()).rejects.toThrow(/Both copies/)
  })

  it('publishes the migrated canonical generation beside an older native log', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-project-groups-'))
    roots.push(root)
    const project = join(root, 'Project')
    const localRoot = join(root, 'desktop')
    const id = SessionId('native-session')
    const oldLog = generationLogPath(join(root, 'native'), project, id, 3, 'none')
    const newLog = generationLogPath(join(root, 'native'), project, id, 4, 'none')
    const local = generationLogPath(localRoot, project, id, 4, 'zstd')
    const header = (version: number) => `${JSON.stringify({ type: 'session', id, cwd: project, version })}\n`
    await mkdir(dirname(oldLog), { recursive: true })
    await writeFile(oldLog, header(3))
    const mirror = new NativeDshMirror(localRoot, project, id, oldLog)
    await mirror.refresh()
    await writeFile(local, await compressZstdFrame(header(4)))
    await mirror.writeBack()
    expect(await readFile(oldLog, 'utf8')).toBe(header(3))
    expect(await readFile(newLog, 'utf8')).toBe(header(4))
    await expect(new NativeDshMirror(localRoot, project, id, oldLog).refresh()).resolves.toBeUndefined()
  })

  it('preserves a conflicting local generation above the last synchronized one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-project-groups-'))
    roots.push(root)
    const project = join(root, 'Project')
    const localRoot = join(root, 'desktop')
    const id = SessionId('native-session')
    const native = join(root, 'flat.jsonl')
    const newerLocal = generationLogPath(localRoot, project, id, 3, 'zstd')
    const header = (version: number) => `${JSON.stringify({ type: 'session', id, cwd: project, version })}\n`
    await writeFile(native, header(2))
    const mirror = new NativeDshMirror(localRoot, project, id, native)
    await mirror.refresh()
    const advanced = Buffer.concat([await compressZstdFrame(header(3)), await compressZstdFrame('{"type":"local-write"}\n')])
    await writeFile(newerLocal, advanced)
    await writeFile(native, `${header(2)}{"type":"native-write"}\n`)
    await expect(mirror.refresh()).rejects.toThrow(/Both copies/)
    expect(await readFile(newerLocal)).toEqual(advanced)
  })

  it('mirrors referenced image attachment objects in both directions and self-heals on refresh', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-dsh-attach-'))
    roots.push(root)
    const project = join(root, 'Project')
    const externalHome = join(root, '.dsh')
    const externalSessions = join(externalHome, 'sessions')
    const localRoot = join(root, 'superone', 'deepseek-sessions')
    const localAttachmentHome = join(root, 'superone', 'deepseek-attachments')
    const id = SessionId('attach-session')
    const native = generationLogPath(externalSessions, project, id, 4, 'zstd')
    const local = generationLogPath(localRoot, project, id, 4, 'zstd')
    const hexA = 'a'.repeat(64)
    const hexB = 'b'.repeat(64)
    const extObjA = join(externalHome, 'attachments', 'v1', 'objects', 'aa', hexA)
    const locObjA = join(localAttachmentHome, 'attachments', 'v1', 'objects', 'aa', hexA)
    const locObjB = join(localAttachmentHome, 'attachments', 'v1', 'objects', 'bb', hexB)
    const extObjB = join(externalHome, 'attachments', 'v1', 'objects', 'bb', hexB)

    const header = `${JSON.stringify({ type: 'session', id, cwd: project, version: 4, createdAt: Date.now() })}\n`
    const eventWithA = `${JSON.stringify({ type: 'tool/result', content: [{ type: 'image', attachment: { attachmentId: `sha256:${hexA}` } }] })}\n`
    await mkdir(dirname(native), { recursive: true })
    await writeFile(native, Buffer.concat([await compressZstdFrame(header), await compressZstdFrame(eventWithA)]))
    await mkdir(dirname(extObjA), { recursive: true })
    await writeFile(extObjA, 'image-a-bytes')

    // First refresh omits localAttachmentHome to simulate an already-imported session missing its attachment.
    await new NativeDshMirror(localRoot, project, id, native).refresh()
    await expect(readFile(locObjA, 'utf8')).rejects.toThrow()

    // Second refresh with baseline already matching must still self-heal missing attachments.
    const mirror = new NativeDshMirror(localRoot, project, id, native, { localAttachmentHome })
    await mirror.refresh()
    expect(await readFile(locObjA, 'utf8')).toBe('image-a-bytes')

    // Writing back a new local turn referencing hexB copies it back to externalHome.
    const eventWithB = `${JSON.stringify({ type: 'user/message', content: [{ type: 'image', attachment: { attachmentId: `sha256:${hexB}` } }] })}\n`
    await mkdir(dirname(locObjB), { recursive: true })
    await writeFile(locObjB, 'image-b-bytes')
    const existingLocal = await readFile(local)
    await writeFile(local, Buffer.concat([existingLocal, await compressZstdFrame(eventWithB)]))
    await mirror.writeBack()
    expect(await readFile(extObjB, 'utf8')).toBe('image-b-bytes')
  })

  it('resolves DSH session titles from projection cache, session/title events, user/message fallback, and short id', async () => {
    const root = await mkdtemp(join(tmpdir(), 'superone-dsh-titles-'))
    roots.push(root)
    const project = join(root, 'Project')
    const dshHome = join(root, '.dsh', 'profiles', 'desktop')
    const sessionsDir = join(dshHome, 'sessions')
    const cacheDir = join(dshHome, 'storages', 'session_projcache', 'sessions')
    await mkdir(cacheDir, { recursive: true })

    const makeHeader = (id: string, createdAt: number) => `${JSON.stringify({
      type: 'session', id, cwd: project, version: 4, createdAt, isSeeded: false, delegationDepth: 0,
    })}\n`

    // 1. Title from projection cache (matching identity)
    const cachedId = SessionId('cached-session-1')
    const cachedPath = generationLogPath(sessionsDir, project, cachedId, 4, 'zstd')
    await mkdir(dirname(cachedPath), { recursive: true })
    await writeFile(cachedPath, await compressZstdFrame(makeHeader(cachedId, 1001)))
    await writeFile(join(cacheDir, `${cachedId}.json`), JSON.stringify({
      identity: { formatVersion: 4, createdAt: 1001, cwd: project },
      rows: { title: { ver: 1, seq: 5, val: '缓存里的低空经济计划' } },
    }))

    // 2. Stale cache (mismatched createdAt) ignored; falls back to latest session/title in zstd log
    const loggedId = SessionId('logged-session-2')
    const loggedPath = generationLogPath(sessionsDir, project, loggedId, 4, 'zstd')
    await mkdir(dirname(loggedPath), { recursive: true })
    await writeFile(loggedPath, Buffer.concat([
      await compressZstdFrame(makeHeader(loggedId, 2002)),
      await compressZstdFrame(`${JSON.stringify({ type: 'session/title', seq: 2, time: 2010, data: { title: '旧标题', messageSeqs: [1], source: { kind: 'fallback' } } })}\n`),
      await compressZstdFrame(`${JSON.stringify({ type: 'session/title', seq: 5, time: 2020, data: { title: 'v0.3 低空经济计划', messageSeqs: [1], source: { kind: 'provider' } } })}\n`),
    ]))
    await writeFile(join(cacheDir, `${loggedId}.json`), JSON.stringify({
      identity: { formatVersion: 4, createdAt: 9999, cwd: project },
      rows: { title: { ver: 1, seq: 5, val: '过期缓存标题' } },
    }))

    // 3. No session/title: falls back to first human user/message (skipping system reminders)
    const userMsgId = SessionId('usermsg-session-3')
    const userMsgPath = generationLogPath(sessionsDir, project, userMsgId, 4, 'none')
    await mkdir(dirname(userMsgPath), { recursive: true })
    await writeFile(userMsgPath, [
      makeHeader(userMsgId, 3003),
      `${JSON.stringify({ type: 'user/message', seq: 1, time: 3010, data: { source: { kind: 'system' }, content: [{ type: 'text', text: '<system-reminder>ignore me</system-reminder>' }] } })}\n`,
      `${JSON.stringify({ type: 'user/message', seq: 2, time: 3020, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我整理校园跑腿项目架构文档' }] } })}\n`,
    ].join(''))

    // 4. Empty canonical session falls back to short id (without duplicate "DeepSeek ·" prefix)
    const emptyId = SessionId('abcdef12-3456-7890')
    const emptyPath = generationLogPath(sessionsDir, project, emptyId, 4, 'zstd')
    await mkdir(dirname(emptyPath), { recursive: true })
    await writeFile(emptyPath, await compressZstdFrame(makeHeader(emptyId, 4004)))

    const found = await discoverDshSessions(project, root)
    const titles = new Map(found.map((item) => [item.header.id, item.candidate.title]))
    expect(titles.get(cachedId)).toBe('缓存里的低空经济计划')
    expect(titles.get(loggedId)).toBe('v0.3 低空经济计划')
    expect(titles.get(userMsgId)).toBe('帮我整理校园跑腿项目架构文档')
    expect(titles.get(emptyId)).toBe('abcdef12')
  })
})
