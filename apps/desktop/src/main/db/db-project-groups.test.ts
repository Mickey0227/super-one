import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureProjectGroupsSchema, ProjectGroupStore } from './db-project-groups'

describe('project group persistence', () => {
  let db: Database.Database
  let store: ProjectGroupStore
  const group = { id: 'group', projectPath: '/project', name: 'Planning', executionMode: 'serial', turnLimit: 3 } as const
  const a = { sessionId: 'a', name: 'Codex', harnessId: 'codex' } as const
  const b = { sessionId: 'b', name: 'Codex', harnessId: 'dsh', externalDshPath: '/native/session.jsonl' } as const

  beforeEach(() => {
    db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT UNIQUE, name TEXT); INSERT INTO projects VALUES ('project', '/project', 'Current');
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, project_id TEXT); INSERT INTO sessions VALUES ('a', 'First session', 'project'), ('b', 'Second session', 'project');
      CREATE TABLE bot_rooms (id TEXT PRIMARY KEY); INSERT INTO bot_rooms VALUES ('room');
    `)
    ensureProjectGroupsSchema(db)
    ensureProjectGroupsSchema(db)
    store = new ProjectGroupStore(() => db)
  })
  afterEach(() => db.close())

  it('upgrades a legacy message table and safely reads attachment JSON', () => {
    store.save(group, () => [a])
    store.append(group.id, { kind: 'user' }, 'legacy')
    db.exec('ALTER TABLE project_group_messages DROP COLUMN attachments_json')
    ensureProjectGroupsSchema(db)
    ensureProjectGroupsSchema(db)
    const files = [{ name: 'a.pdf', mimeType: 'application/pdf', base64: 'JVBERi0=' }]
    store.append(group.id, { kind: 'user' }, '', undefined, files)
    expect(store.messages(group.id).map(message => message.attachments)).toEqual([undefined, files])
    db.exec("UPDATE project_group_messages SET attachments_json = '{'")
    expect(store.messages(group.id)[1]?.attachments).toBeUndefined()
  })

  it('reads cross-project member metadata live and tolerates sessions with no project', () => {
    db.exec(`INSERT INTO projects VALUES ('other', '/other', 'Other Project');
      UPDATE sessions SET project_id = 'other' WHERE id = 'b';`)
    store.save(group, () => [a, b])
    expect(store.members(group.id)).toEqual([
      expect.objectContaining({ sessionId: 'a', projectPath: '/project', projectName: 'Current' }),
      expect.objectContaining({ sessionId: 'b', projectPath: '/other', projectName: 'Other Project' }),
    ])
    db.exec("UPDATE projects SET name = 'Renamed' WHERE id = 'other'")
    expect(store.members(group.id)[1].projectName).toBe('Renamed')
    db.exec("UPDATE sessions SET project_id = NULL WHERE id = 'b'")
    expect(store.members(group.id)[1]).toMatchObject({ projectPath: undefined, projectName: undefined })
  })

  it('finds each affected group once across project boundaries', () => {
    db.exec(`INSERT INTO projects VALUES ('other', '/other', 'Other');
      UPDATE sessions SET project_id = 'other' WHERE id = 'b';`)
    store.save(group, () => [a, b])
    store.save({ ...group, id: 'other-group', projectPath: '/other' }, () => [b])
    expect(store.groupsAffectedByProject('/other')).toEqual([
      { id: 'group', projectPath: '/project' }, { id: 'other-group', projectPath: '/other' },
    ])
    expect(store.groupsAffectedByProject('/missing')).toEqual([])
  })

  it('keeps session rows and existing bot rooms when a group is removed', () => {
    store.save(group, () => [a, b])
    const [first, second] = store.members(group.id)
    expect([first.slug, second.slug]).toEqual(['codex', 'codex-2'])
    expect(store.externalPath('b')).toBe(b.externalDshPath)
    store.append(group.id, { kind: 'user' }, '@all hello')
    store.advance(group.id, first.id, 1)
    store.remove(group.id)
    expect(store.messages(group.id)).toEqual([])
    expect(store.members(group.id)).toEqual([])
    expect(db.prepare('SELECT id FROM sessions ORDER BY id').all()).toEqual([{ id: 'a' }, { id: 'b' }])
    expect(db.prepare('SELECT id FROM bot_rooms').all()).toEqual([{ id: 'room' }])
  })

  it('retains the member cursor across edits and preserves authors after removal', () => {
    store.save(group, () => [a, b])
    const [first, second] = store.members(group.id)
    const firstPost = store.append(group.id, { kind: 'user' }, '@all begin')
    expect(firstPost.mentions).toEqual([first.id, second.id])
    store.advance(group.id, second.id, firstPost.seq)
    store.append(group.id, { kind: 'agent', memberId: first.id }, '@all @codex-2 feedback')
    store.save({ ...group, name: 'Renamed' }, () => [b])
    expect(store.members(group.id)).toEqual([{ ...second, slug: 'codex' }])
    expect(store.cursor(group.id, second.id)).toBe(1)
    expect(store.messages(group.id, 1)).toEqual([expect.objectContaining({ senderName: 'Codex', seq: 2, mentions: [second.id] })])
    expect(store.unread(group.id, 0)).toBe(1)
    expect(store.markRead(group.id, 8)).toBe(true)
    expect(store.get(group.id)?.userReadSeq).toBe(2)
  })

  it('rolls back the member resolution when two inputs resolve to the same session', () => {
    expect(() => store.save(group, () => {
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run('new')
      return [a, a]
    })).toThrow(/only once/)
    expect(store.get(group.id)).toBeUndefined()
    expect(db.prepare("SELECT id FROM sessions WHERE id = 'new'").get()).toBeUndefined()
  })

  it('finds the groups that include a session so status changes can reach their pane', () => {
    store.save(group, () => [a, b])
    store.save({ ...group, id: 'other', name: 'Other' }, () => [b])
    expect(store.groupsForSession('a')).toEqual([{ id: 'group', projectPath: '/project' }])
    expect(store.groupsForSession('b').map(({ id }) => id).sort()).toEqual(['group', 'other'])
    expect(store.groupsForSession('missing')).toEqual([])
  })

  it('updates slugs in two phases and persists member order and session titles', () => {
    store.save(group, () => [a, b])
    const [first, second] = store.members(group.id)
    store.save(group, () => [
      { ...a, name: 'Codex-2' },
      { ...b, name: 'Codex' },
    ])
    expect(store.members(group.id).map(({ name, slug, sessionTitle }) => ({ name, slug, sessionTitle }))).toEqual([
      { name: 'Codex-2', slug: 'codex-2', sessionTitle: 'First session' },
      { name: 'Codex', slug: 'codex', sessionTitle: 'Second session' },
    ])
    expect(store.members(group.id).map(({ id }) => id)).toEqual([first.id, second.id])
  })

  it('migrates an older members table with row order', () => {
    const legacy = new Database(':memory:')
    legacy.exec(`CREATE TABLE projects (path TEXT PRIMARY KEY); CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE project_groups (id TEXT PRIMARY KEY, project_path TEXT, name TEXT, execution_mode TEXT, last_seq INTEGER DEFAULT 0, user_read_seq INTEGER DEFAULT 0, agent_turns_since_user INTEGER DEFAULT 0, turn_limit INTEGER DEFAULT 8, created_at TEXT, updated_at TEXT);
      CREATE TABLE project_group_members (id TEXT PRIMARY KEY, group_id TEXT, session_id TEXT, name TEXT, slug TEXT, harness_id TEXT, external_dsh_path TEXT, joined_at TEXT, UNIQUE(group_id, slug));`)
    ensureProjectGroupsSchema(legacy)
    expect((legacy.prepare('PRAGMA table_info(project_group_members)').all() as { name: string }[]).some(({ name }) => name === 'sort_order')).toBe(true)
    legacy.close()
  })
})
