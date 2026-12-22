import { unarchivedEntitySql } from '../../../lib/archives'
import type { Database } from '../database'
import type { Project } from '../../../lib/types'

interface ProjectRow {
  id: string
  name: string
  path: string
  source: string
  host: string | null
  oven_id: string | null
  provider_id: string
  workflow_id: string
  thread_limit: number
  hidden: number
  pinned: number
  sort_order: number | null
  icon: string | null
  color: string | null
  icon_type: string | null
  custom_svg: string | null
  change_tracking_mode: string
  has_deployments: number
  created_at: number
  updated_at: number
}

/** Every visible project in sidebar order, shared by the synchronous and worker reads. */
const LIST_SQL = `SELECT * FROM projects WHERE ${unarchivedEntitySql('project', 'projects')} ORDER BY sort_order ASC, updated_at DESC`

function rowToProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    source: row.source as 'local' | 'ssh',
    host: row.host ?? undefined,
    ovenId: row.oven_id ?? undefined,
    providerId: row.provider_id,
    workflowId: row.workflow_id,
    threadLimit: row.thread_limit,
    hidden: row.hidden === 1 || undefined,
    pinned: row.pinned === 1 || undefined,
    sortOrder: row.sort_order ?? undefined,
    icon: row.icon ?? undefined,
    color: row.color ?? undefined,
    iconType: row.icon_type ?? undefined,
    customSvg: row.custom_svg ?? undefined,
    changeTrackingMode: row.change_tracking_mode as 'git' | 'manual',
    hasDeployments: row.has_deployments === 1 || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

export class ProjectRepo {
  constructor(private db: Database) {}

  upsert(project: Project): void {
    this.db.run(
      `INSERT INTO projects(
        id, name, path, source, host, oven_id, provider_id, workflow_id, thread_limit,
        hidden, pinned, sort_order, icon, color, icon_type, custom_svg, change_tracking_mode,
        has_deployments, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        path = excluded.path,
        source = excluded.source,
        host = excluded.host,
        oven_id = excluded.oven_id,
        provider_id = excluded.provider_id,
        workflow_id = excluded.workflow_id,
        thread_limit = excluded.thread_limit,
        hidden = excluded.hidden,
        pinned = excluded.pinned,
        sort_order = excluded.sort_order,
        icon = excluded.icon,
        color = excluded.color,
        icon_type = excluded.icon_type,
        custom_svg = excluded.custom_svg,
        change_tracking_mode = excluded.change_tracking_mode,
        has_deployments = excluded.has_deployments,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at`,
      project.id,
      project.name,
      project.path,
      project.source,
      project.host ?? null,
      project.ovenId ?? null,
      project.providerId,
      project.workflowId,
      project.threadLimit,
      project.hidden ? 1 : 0,
      project.pinned ? 1 : 0,
      project.sortOrder ?? null,
      project.icon ?? null,
      project.color ?? null,
      project.iconType ?? null,
      project.customSvg ?? null,
      project.changeTrackingMode ?? 'manual',
      project.hasDeployments ? 1 : 0,
      project.createdAt,
      project.updatedAt
    )
  }

  async get(id: string): Promise<Project | null> {
    const result = await this.db.queryViaWorker('SELECT * FROM projects WHERE id = ?', [id], 1)
    if (!result.ok) throw new Error(result.error ?? 'Project read failed')
    const row = (result.rows as unknown as ProjectRow[])[0]
    return row ? rowToProject(row) : null
  }

  /** Read one project on the database worker so interaction paths never touch SQLite on main. */
  async getViaWorker(id: string): Promise<Project | null> {
    const result = await this.db.queryViaWorker('SELECT * FROM projects WHERE id = ?', [id], 1)
    if (!result.ok) return null
    const row = (result.rows as unknown as ProjectRow[])[0]
    return row ? rowToProject(row) : null
  }

  async list(): Promise<Project[]> {
    const result = await this.db.queryViaWorker(LIST_SQL, [], 0)
    if (!result.ok) throw new Error(result.error ?? 'Project list failed')
    return (result.rows as unknown as ProjectRow[]).map(rowToProject)
  }

  /**
   * Every registered project, read on the database worker.
   *
   * For a background service that must not touch SQLite on the main thread
   * (see `docs/APP-BIBLE.md`): the same rows as `list()`, read where a page
   * fault or a WAL wait cannot stall a frame.
   */
  async listViaWorker(): Promise<Project[]> {
    return (await this.readProjectsViaWorker()) ?? []
  }

  /**
   * The same rows as {@link listViaWorker}, but `null` instead of an empty list
   * when the read could not be answered at all.
   *
   * `queryViaWorker` already falls back to the primary connection, so a failed
   * result means the database itself refused the statement (it is closed, or
   * mid-init). A caller on an interaction path cannot treat that as "no
   * projects": it falls back to {@link list} and lets the real failure surface.
   */
  async listViaWorkerOrNull(): Promise<Project[] | null> {
    return this.readProjectsViaWorker()
  }

  private async readProjectsViaWorker(): Promise<Project[] | null> {
    const result = await this.db.queryViaWorker(LIST_SQL, [], 0)
    if (!result.ok) return null
    return (result.rows as unknown as ProjectRow[]).map(rowToProject)
  }

  /**
   * Every registered project id, read on the database worker.
   *
   * For a caller that compares the rows against what is on disk and must not
   * touch SQLite on the main thread (see `docs/APP-BIBLE.md`).
   */
  async listIdsViaWorker(): Promise<string[]> {
    const result = await this.db.queryViaWorker('SELECT id FROM projects', [], 0)
    if (!result.ok) return []
    return result.rows.map((row) => String(row['id']))
  }

  delete(id: string): void {
    this.db.run('DELETE FROM projects WHERE id = ?', id)
  }

  async search(query: string, limit = 20): Promise<Project[]> {
    const result = await this.db.queryViaWorker(
      `SELECT p.* FROM projects p
       JOIN project_fts fts ON p.rowid = fts.rowid
       WHERE project_fts MATCH ? AND ${unarchivedEntitySql('project', 'p')}
       ORDER BY rank
       LIMIT ?`,
      [query, limit],
      limit
    )
    if (!result.ok) throw new Error(result.error ?? 'Project search failed')
    return (result.rows as unknown as ProjectRow[]).map(rowToProject)
  }

  async findByPath(path: string): Promise<Project | null> {
    const result = await this.db.queryViaWorker('SELECT * FROM projects WHERE path = ?', [path], 1)
    if (!result.ok) throw new Error(result.error ?? 'Project lookup failed')
    const row = (result.rows as unknown as ProjectRow[])[0]
    return row ? rowToProject(row) : null
  }

  /**
   * One project for a directory on a specific remote host, if it exists.
   *
   * Read on the database worker: this runs on the project-creation interaction
   * path, where a synchronous read would hold the main thread.
   */
  async findByHostPath(host: string, path: string): Promise<Project | null> {
    const result = await this.db.queryViaWorker(
      'SELECT * FROM projects WHERE host = ? AND path = ?',
      [host, path],
      1
    )
    if (!result.ok) return null
    const row = (result.rows as unknown as ProjectRow[])[0]
    return row ? rowToProject(row) : null
  }

  setPinned(id: string, pinned: boolean): void {
    this.db.run(
      'UPDATE projects SET pinned = ?, updated_at = ? WHERE id = ?',
      pinned ? 1 : 0,
      Date.now(),
      id
    )
  }

  setSortOrder(id: string, sortOrder: number): void {
    this.db.run(
      'UPDATE projects SET sort_order = ?, updated_at = ? WHERE id = ?',
      sortOrder,
      Date.now(),
      id
    )
  }
}
