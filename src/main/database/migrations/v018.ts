import type { Database as DatabaseType } from 'better-sqlite3'
import type { DatabaseMigration } from './migration'
import { addColumn, tableColumns } from './migration-helpers'

/**
 * Schema version 18: a run thread records that the scheduler dispatched it
 * automatically.
 *
 * Assistant model fallbacks must only move the work a scheduled fire or catch-up
 * started. A manual run, a task conversation, or any thread the user opened
 * keeps the model and harness they chose, so the flag is stored on the run row
 * when the scheduler creates it and is absent everywhere else.
 */
export const versionEighteenMigration: DatabaseMigration = {
  version: 18,
  summary: 'record whether an assistant run thread was dispatched automatically',
  apply(connection: DatabaseType): void {
    addColumn(
      connection,
      tableColumns(connection, 'threads'),
      'threads',
      'assistant_scheduled_run',
      'INTEGER NOT NULL DEFAULT 0'
    )
  }
}
