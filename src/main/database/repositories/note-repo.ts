import type { Database } from '../database'
import type {
  StickyNote,
  StickyNoteAppearance,
  StickyNoteSummary,
  ThreadNote
} from '../../../lib/types'

interface ThreadNoteRow {
  thread_id: string
  body: string
  created_at: number
  updated_at: number
}

function rowToNote(row: ThreadNoteRow): ThreadNote {
  return {
    threadId: row.thread_id,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

interface BrowserTabNoteRow {
  tab_id: string
  body: string
  created_at: number
  updated_at: number
}

/**
 * A note attached to one global browser tab. It is the same scratch space a
 * thread note is; only the subject id differs.
 */
export interface BrowserTabNote {
  tabId: string
  body: string
  createdAt: number
  updatedAt: number
}

function rowToBrowserTabNote(row: BrowserTabNoteRow): BrowserTabNote {
  return {
    tabId: row.tab_id,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

interface StickyNoteRow {
  id: string
  title: string
  icon_type: string | null
  custom_svg: string | null
  image_path: string | null
  color: string
  body: string
  created_at: number
  updated_at: number
}

type StickyNoteSummaryRow = Omit<StickyNoteRow, 'body'>

function rowToStickyNoteSummary(row: StickyNoteSummaryRow): StickyNoteSummary {
  return {
    id: row.id,
    title: row.title,
    iconType: row.icon_type,
    customSvg: row.custom_svg,
    imagePath: row.image_path,
    color: row.color,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function rowToStickyNote(row: StickyNoteRow): StickyNote {
  return { ...rowToStickyNoteSummary(row), body: row.body }
}

/**
 * Private, user-only notes. A thread's note lives in `thread_notes` and
 * cascade-deletes with its thread; a global browser tab is not a thread, so its
 * note lives in the sibling `browser_tab_notes` table keyed by the same id the
 * tab carries in the browser strip. Both subjects are served by the one Notes
 * panel and the one `note:*` IPC surface. Notes are never read by the chat
 * engine or any harness.
 */
export class NoteRepo {
  constructor(private db: Database) {}

  async getViaWorker(threadId: string): Promise<ThreadNote | null> {
    const result = await this.db.queryViaWorker(
      'SELECT * FROM thread_notes WHERE thread_id = ?',
      [threadId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read thread note')
    const row = result.rows[0]
    return row ? rowToNote(row as unknown as ThreadNoteRow) : null
  }

  /** Insert or replace the note for a thread. */
  upsert(note: ThreadNote): void {
    this.db.run(
      `INSERT INTO thread_notes(thread_id, body, created_at, updated_at)
       VALUES(?,?,?,?)
       ON CONFLICT(thread_id) DO UPDATE SET
         body=excluded.body,
         updated_at=excluded.updated_at`,
      note.threadId,
      note.body,
      note.createdAt,
      note.updatedAt
    )
  }

  delete(threadId: string): void {
    this.db.run('DELETE FROM thread_notes WHERE thread_id = ?', threadId)
  }

  /** Thread ids that currently have a note (renderer presence sync). */
  async listThreadIdsViaWorker(): Promise<string[]> {
    const result = await this.db.queryViaWorker(
      'SELECT thread_id FROM thread_notes ORDER BY updated_at DESC',
      [],
      0
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not list thread notes')
    return result.rows.map((row) => String(row['thread_id']))
  }

  // ─── Global browser tab notes ────────────────────────────────────────────

  async getForBrowserTabViaWorker(tabId: string): Promise<BrowserTabNote | null> {
    const result = await this.db.queryViaWorker(
      'SELECT * FROM browser_tab_notes WHERE tab_id = ?',
      [tabId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read browser tab note')
    const row = result.rows[0]
    return row ? rowToBrowserTabNote(row as unknown as BrowserTabNoteRow) : null
  }

  /** Insert or replace the note for a browser tab. */
  upsertForBrowserTab(note: BrowserTabNote): void {
    this.db.run(
      `INSERT INTO browser_tab_notes(tab_id, body, created_at, updated_at)
       VALUES(?,?,?,?)
       ON CONFLICT(tab_id) DO UPDATE SET
         body=excluded.body,
         updated_at=excluded.updated_at`,
      note.tabId,
      note.body,
      note.createdAt,
      note.updatedAt
    )
  }

  deleteForBrowserTab(tabId: string): void {
    this.db.run('DELETE FROM browser_tab_notes WHERE tab_id = ?', tabId)
  }

  /** Browser tab ids that currently have a note (renderer presence sync). */
  async listBrowserTabIdsViaWorker(): Promise<string[]> {
    const result = await this.db.queryViaWorker(
      'SELECT tab_id FROM browser_tab_notes ORDER BY updated_at DESC',
      [],
      0
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not list browser tab notes')
    return result.rows.map((row) => String(row['tab_id']))
  }

  /** Load the small tab strip records on the database worker. */
  async listStickyNotesViaWorker(): Promise<StickyNoteSummary[]> {
    const result = await this.db.queryViaWorker(
      `SELECT id, title, icon_type, custom_svg, image_path, color, created_at, updated_at
       FROM sticky_notes ORDER BY sort_order ASC, created_at ASC`,
      [],
      0
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not load sticky notes')
    return result.rows.map((row) => rowToStickyNoteSummary(row as unknown as StickyNoteSummaryRow))
  }

  /** Read one note body away from the main process interaction path. */
  async getStickyNoteViaWorker(id: string): Promise<StickyNote | null> {
    const result = await this.db.queryViaWorker('SELECT * FROM sticky_notes WHERE id = ?', [id], 1)
    if (!result.ok) throw new Error(result.error ?? 'Could not load sticky note')
    const row = result.rows[0]
    return row ? rowToStickyNote(row as unknown as StickyNoteRow) : null
  }

  async createStickyNote(note: StickyNote): Promise<void> {
    const result = await this.db.executeViaWorker(
      `INSERT INTO sticky_notes(id, title, icon_type, custom_svg, image_path, color, body, sort_order, created_at, updated_at)
       SELECT ?,?,?,?,?,?,?,COALESCE(MAX(sort_order), -1) + 1,?,? FROM sticky_notes`,
      [
        note.id,
        note.title,
        note.iconType,
        note.customSvg,
        note.imagePath,
        note.color,
        note.body,
        note.createdAt,
        note.updatedAt
      ],
      { allowPrimaryFallback: false }
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not create sticky note')
  }

  updateStickyNoteAppearance(
    id: string,
    appearance: StickyNoteAppearance,
    updatedAt: number
  ): void {
    this.db.run(
      `UPDATE sticky_notes SET title = ?, icon_type = ?, custom_svg = ?, image_path = ?, color = ?, updated_at = ?
       WHERE id = ?`,
      appearance.title,
      appearance.iconType,
      appearance.customSvg,
      appearance.imagePath,
      appearance.color,
      updatedAt,
      id
    )
  }

  saveStickyNoteBody(id: string, body: string, updatedAt: number): void {
    this.db.run(
      'UPDATE sticky_notes SET body = ?, updated_at = ? WHERE id = ?',
      body,
      updatedAt,
      id
    )
  }

  deleteStickyNote(id: string): void {
    this.db.run('DELETE FROM sticky_notes WHERE id = ?', id)
  }

  /**
   * Persist a tab strip's order. The ids are the full visible order the user
   * dragged into place, so each one's position is its index in the list; ids the
   * caller does not know about keep their previous order after the known set.
   */
  reorderStickyNotes(ids: readonly string[]): void {
    this.db.transaction(() => {
      ids.forEach((id, index) => {
        this.db.run('UPDATE sticky_notes SET sort_order = ? WHERE id = ?', index, id)
      })
    })
  }
}
