import { randomUUID } from 'node:crypto'
import type { ImageAttachment } from '@superone/shared/agent-types'
import type Database from 'better-sqlite3'
import { parseProjectGroupMentions, slugifyGroupMemberName, type ProjectGroupExecutionMode, type ProjectGroupMember, type ProjectGroupMessage, type ProjectGroupSender, type ProjectGroupSummary } from '@superone/shared/project-groups'

function readAttachments(json: string | null): ProjectGroupMessage['attachments'] {
  if (!json) return undefined
  try {
    const files: unknown = JSON.parse(json)
    if (Array.isArray(files) && files.length && files.every(file =>
      typeof file?.name === 'string' && typeof file.mimeType === 'string' && typeof file.base64 === 'string'
    )) return files
  } catch {
    // A corrupt attachment must not hide the rest of the group history.
  }
  return undefined
}

export function ensureProjectGroupsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_groups (
      id TEXT PRIMARY KEY, project_path TEXT NOT NULL REFERENCES projects(path) ON DELETE CASCADE ON UPDATE CASCADE, name TEXT NOT NULL,
      execution_mode TEXT NOT NULL DEFAULT 'serial' CHECK (execution_mode IN ('serial', 'parallel')),
      last_seq INTEGER NOT NULL DEFAULT 0, user_read_seq INTEGER NOT NULL DEFAULT 0,
      compact_seq INTEGER NOT NULL DEFAULT 0, compact_summary TEXT,
      agent_turns_since_user INTEGER NOT NULL DEFAULT 0, turn_limit INTEGER NOT NULL DEFAULT 8,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_project_groups_path ON project_groups(project_path, updated_at);
    CREATE TABLE IF NOT EXISTS project_group_members (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      name TEXT NOT NULL, slug TEXT NOT NULL, harness_id TEXT NOT NULL, external_dsh_path TEXT,
      joined_at TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, UNIQUE(group_id, session_id), UNIQUE(group_id, slug)
    );
    CREATE INDEX IF NOT EXISTS idx_project_group_members_session ON project_group_members(session_id);
    CREATE TABLE IF NOT EXISTS project_group_messages (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, sender_kind TEXT NOT NULL, sender_member_id TEXT, sender_name TEXT,
      content TEXT NOT NULL, mentions_json TEXT NOT NULL, attachments_json TEXT, created_at TEXT NOT NULL,
      UNIQUE(group_id, seq)
    );
    CREATE TABLE IF NOT EXISTS project_group_cursors (
      group_id TEXT NOT NULL REFERENCES project_groups(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL REFERENCES project_group_members(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL, PRIMARY KEY(group_id, member_id)
    );
  `)
  const messageColumns = db.prepare('PRAGMA table_info(project_group_messages)').all() as { name: string }[]
  if (!messageColumns.some(column => column.name === 'attachments_json')) {
    db.exec('ALTER TABLE project_group_messages ADD COLUMN attachments_json TEXT')
  }
  const groupColumns = db.prepare('PRAGMA table_info(project_groups)').all() as { name: string }[]
  if (!groupColumns.some((column) => column.name === 'compact_seq')) {
    db.exec('ALTER TABLE project_groups ADD COLUMN compact_seq INTEGER NOT NULL DEFAULT 0')
  }
  if (!groupColumns.some((column) => column.name === 'compact_summary')) {
    db.exec('ALTER TABLE project_groups ADD COLUMN compact_summary TEXT')
  }
  const columns = db.prepare('PRAGMA table_info(project_group_members)').all() as { name: string }[]
  if (!columns.some((column) => column.name === 'sort_order')) {
    db.exec('ALTER TABLE project_group_members ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0')
    db.exec('UPDATE project_group_members SET sort_order = rowid - 1')
  }
}

type GroupRow = Omit<ProjectGroupSummary, 'unread' | 'members' | 'busy' | 'activeMemberIds' | 'errors' | 'deferredWriteback'> & { userReadSeq: number }
type RawGroupRow = Omit<GroupRow, 'compactSummary'> & { compactSummary: string | null }
type NewMember = Pick<ProjectGroupMember, 'sessionId' | 'name' | 'harnessId'> & { externalDshPath?: string | null }
const groupFields = `id, project_path AS projectPath, name, execution_mode AS executionMode, last_seq AS lastSeq,
  compact_seq AS compactSeq, compact_summary AS compactSummary,
  user_read_seq AS userReadSeq, agent_turns_since_user AS agentTurnsSinceUser, turn_limit AS turnLimit`
const normalizeGroupRow = (row: RawGroupRow | undefined): GroupRow | undefined => row ? {
  ...row,
  compactSeq: row.compactSeq ?? 0,
  compactSummary: row.compactSummary || undefined,
} : undefined
const memberFields = `m.id, m.session_id AS sessionId, m.name, m.slug, m.harness_id AS harnessId,
  s.title AS sessionTitle, p.path AS projectPath, p.name AS projectName`

export class ProjectGroupStore {
  constructor(private readonly getDb: () => Database.Database) {}

  private get db() { return this.getDb() }

  members(id: string): ProjectGroupMember[] {
    const rows = this.db.prepare(`SELECT ${memberFields} FROM project_group_members m LEFT JOIN sessions s ON s.id = m.session_id
      LEFT JOIN projects p ON p.id = s.project_id
      WHERE m.group_id = ? ORDER BY m.sort_order ASC, m.rowid ASC`).all(id) as (Omit<ProjectGroupMember, 'projectPath' | 'projectName'> & { projectPath: string | null; projectName: string | null })[]
    return rows.map((row) => ({ ...row, projectPath: row.projectPath ?? undefined, projectName: row.projectName ?? undefined }))
  }

  /** Refresh a project's own groups and groups borrowing its sessions, once each. */
  groupsAffectedByProject(path: string): { id: string; projectPath: string }[] {
    return this.db.prepare(`SELECT g.id, g.project_path AS projectPath FROM project_groups g
      WHERE g.project_path = ? OR EXISTS (
        SELECT 1 FROM project_group_members m JOIN sessions s ON s.id = m.session_id
        JOIN projects p ON p.id = s.project_id WHERE m.group_id = g.id AND p.path = ?
      )`).all(path, path) as { id: string; projectPath: string }[]
  }

  externalPath(sessionId: string): string | undefined {
    const row = this.db.prepare(`SELECT external_dsh_path AS path FROM project_group_members WHERE session_id = ? AND external_dsh_path IS NOT NULL LIMIT 1`).get(sessionId) as { path: string } | undefined
    return row?.path
  }

  /** Groups whose members include this session, for status broadcasts. */
  groupsForSession(sessionId: string): { id: string; projectPath: string }[] {
    return this.db.prepare(`SELECT DISTINCT g.id AS id, g.project_path AS projectPath
      FROM project_group_members m JOIN project_groups g ON g.id = m.group_id
      WHERE m.session_id = ?`).all(sessionId) as { id: string; projectPath: string }[]
  }

  codexProjectName(sessionId: string, path: string): string | undefined {
    const row = this.db.prepare(`SELECT p.name FROM project_group_members m
      JOIN project_groups g ON g.id = m.group_id JOIN projects p ON p.path = g.project_path
      WHERE m.session_id = ? AND m.harness_id = 'codex' AND g.project_path = ? LIMIT 1`)
      .get(sessionId, path) as { name: string } | undefined
    return row?.name
  }

  get(id: string): GroupRow | undefined {
    return normalizeGroupRow(this.db.prepare(`SELECT ${groupFields} FROM project_groups WHERE id = ?`).get(id) as RawGroupRow | undefined)
  }

  list(path: string): GroupRow[] {
    return (this.db.prepare(`SELECT ${groupFields} FROM project_groups WHERE project_path = ? ORDER BY updated_at DESC, id`).all(path) as RawGroupRow[])
      .map((row) => normalizeGroupRow(row)!)
  }

  save(input: { id: string; projectPath: string; name: string; executionMode: ProjectGroupExecutionMode; turnLimit: number }, resolve: () => NewMember[]): void {
    this.db.transaction(() => {
      const members = resolve()
      const wanted = new Set(members.map((member) => member.sessionId))
      if (wanted.size !== members.length) throw new Error('A session can join a group only once')
      const now = new Date().toISOString()
      this.db.prepare(`INSERT INTO project_groups (id, project_path, name, execution_mode, turn_limit, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name,
        execution_mode = excluded.execution_mode, turn_limit = excluded.turn_limit, updated_at = excluded.updated_at`)
        .run(input.id, input.projectPath, input.name, input.executionMode, input.turnLimit, now, now)
      const current = this.members(input.id)
      for (const member of current) {
        if (!wanted.has(member.sessionId)) this.db.prepare('DELETE FROM project_group_members WHERE id = ?').run(member.id)
      }
      const existing = new Map(current.map((member) => [member.sessionId, member]))
      const finalSlugs: string[] = []
      const used = new Set<string>()
      for (const member of members) {
        const base = slugifyGroupMemberName(member.name)
        let slug = base
        for (let i = 2; used.has(slug); i++) slug = `${base}-${i}`
        used.add(slug)
        finalSlugs.push(slug)
      }
      const temporary = this.db.prepare('UPDATE project_group_members SET slug = ? WHERE id = ?')
      for (const member of current) if (wanted.has(member.sessionId)) temporary.run(`__updating_${randomUUID()}`, member.id)
      for (const [index, member] of members.entries()) {
        const before = existing.get(member.sessionId)
        if (before) {
          this.db.prepare('UPDATE project_group_members SET name = ?, slug = ?, sort_order = ?, external_dsh_path = COALESCE(?, external_dsh_path) WHERE id = ?')
            .run(member.name, finalSlugs[index], index, member.externalDshPath ?? null, before.id)
          continue
        }
        this.db.prepare(`INSERT INTO project_group_members (id, group_id, session_id, name, slug, harness_id, external_dsh_path, joined_at, sort_order)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), input.id, member.sessionId, member.name, finalSlugs[index], member.harnessId, member.externalDshPath ?? null, now, index)
      }
    })()
  }

  append(id: string, sender: ProjectGroupSender, content: string, structured?: Parameters<typeof parseProjectGroupMentions>[3], files?: readonly ImageAttachment[]): ProjectGroupMessage {
    return this.db.transaction(() => {
      const members = this.members(id)
      const senderName = sender.kind === 'agent' ? members.find((member) => member.id === sender.memberId)?.name : undefined
      if (sender.kind === 'agent' && !senderName) throw new Error('Group member no longer exists')
      const createdAt = new Date().toISOString()
      const { seq } = this.db.prepare(`UPDATE project_groups SET last_seq = last_seq + 1, updated_at = ?,
        agent_turns_since_user = CASE WHEN ? = 'user' THEN 0 ELSE agent_turns_since_user END
        WHERE id = ? RETURNING last_seq AS seq`).get(createdAt, sender.kind, id) as { seq: number }
      const mentions = parseProjectGroupMentions(content, members, sender, structured)
      const attachments = files?.length ? [...files] : undefined
      const message = { attachments, id: randomUUID(), groupId: id, seq, sender, senderName, content, mentions, createdAt }
      this.db.prepare(`INSERT INTO project_group_messages (id, group_id, seq, sender_kind, sender_member_id, sender_name, content, mentions_json, attachments_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(message.id, id, seq, sender.kind, sender.kind === 'agent' ? sender.memberId : null, senderName ?? null, content, JSON.stringify(mentions), attachments ? JSON.stringify(attachments) : null, createdAt)
      if (sender.kind === 'agent') this.advance(id, sender.memberId, seq, false)
      return message
    })()
  }

  messages(id: string, after = 0): ProjectGroupMessage[] {
    type Row = Omit<ProjectGroupMessage, 'sender' | 'mentions'> & { senderKind: ProjectGroupSender['kind']; memberId: string; mentionsJson: string; attachmentsJson: string | null }
    const rows = this.db.prepare(`SELECT id, group_id AS groupId, seq, sender_kind AS senderKind, sender_member_id AS memberId,
      sender_name AS senderName, content, mentions_json AS mentionsJson, attachments_json AS attachmentsJson, created_at AS createdAt FROM project_group_messages
      WHERE group_id = ? AND seq > ? ORDER BY seq`).all(id, after) as Row[]
    return rows.map(({ senderKind, memberId, mentionsJson, attachmentsJson, senderName, ...row }) => ({
      attachments: readAttachments(attachmentsJson),
      ...row, senderName: senderName || undefined,
      sender: senderKind === 'user' ? { kind: 'user' } : { kind: 'agent', memberId }, mentions: JSON.parse(mentionsJson),
    }))
  }

  incrementTurns(id: string): void {
    this.db.prepare('UPDATE project_groups SET agent_turns_since_user = agent_turns_since_user + 1 WHERE id = ?').run(id)
  }

  compact(id: string, compactSeq: number, compactSummary: string): void {
    this.db.prepare('UPDATE project_groups SET compact_seq = ?, compact_summary = ?, updated_at = ? WHERE id = ?')
      .run(compactSeq, compactSummary, new Date().toISOString(), id)
  }

  cursor(id: string, memberId: string): number {
    const row = this.db.prepare('SELECT seq FROM project_group_cursors WHERE group_id = ? AND member_id = ?').get(id, memberId) as { seq: number } | undefined
    return row?.seq ?? 0
  }

  advance(id: string, memberId: string, seq: number, includeIntervening = true): void {
    // A parallel reply can be inserted after messages the author has yet to read.
    if (!includeIntervening && this.cursor(id, memberId) !== seq - 1) return
    this.db.prepare(`INSERT INTO project_group_cursors (group_id, member_id, seq) VALUES (?, ?, ?)
      ON CONFLICT(group_id, member_id) DO UPDATE SET seq = MAX(seq, excluded.seq)`).run(id, memberId, seq)
  }

  markRead(id: string, seq: number): boolean {
    return this.db.prepare(`UPDATE project_groups SET user_read_seq = MIN(last_seq, ?) WHERE id = ? AND user_read_seq < MIN(last_seq, ?)`)
      .run(seq, id, seq).changes > 0
  }

  unread(id: string, after: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS count FROM project_group_messages WHERE group_id = ? AND seq > ? AND sender_kind = 'agent'`).get(id, after) as { count: number }).count
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM project_groups WHERE id = ?').run(id)
  }
}
