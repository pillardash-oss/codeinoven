import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Guards the rule that reads on interaction paths never run SQLite on the
 * Electron main thread.
 *
 * A synchronous read there holds the whole main process for as long as the OS
 * takes to serve it. The same statement that measures 0.04 ms against the real
 * database was measured at 20-890 ms on the main thread, where a page fault into
 * the mmap'd file, a WAL lock wait, or a scheduling gap lands inside the call and
 * stalls a frame. So reads on interaction paths go through
 * `Database.queryViaWorker` (or a repository's `...ViaWorker` method), and the
 * synchronous `get`/`all` API is reserved for startup, migrations, write
 * transactions, and the primary-connection fallback a worker-backed read takes
 * when no worker exists.
 *
 * The table below is that reservation written down: a file plus how many
 * synchronous reads it currently owns. Adding one anywhere, including to a file
 * that already has budget, fails this test. That failure is the point: it asks
 * "does this read belong on the worker?" while the code is being written, instead
 * of surfacing as a slow-operation storm in the user's log weeks later.
 *
 * Passing again means either reading through the worker, or raising the count and
 * saying why in the commit. Lowering a count when a read is converted keeps the
 * table honest. `run`, `prepare` and `transaction` are deliberately out of scope:
 * a write is bounded by its own statement and is normally the tail of an
 * interaction that must be atomic, while a read's cost follows the size of the
 * data it walks.
 */

interface SyncReadAllowance {
  file: string
  /** Synchronous `db.get` / `db.all` call sites the file is allowed to own. */
  maxSites: number
  reason: string
}

const SYNC_READ_ALLOWANCES: readonly SyncReadAllowance[] = [
  {
    file: 'src/main/database/database/database-sql-fallbacks.ts',
    maxSites: 1,
    reason:
      'the primary-connection fallback a worker-backed read takes when no worker exists (in-memory tests and a stopped worker); every other read goes through the database worker'
  }
]

/** A synchronous read of the main connection: `db.get` / `db.all` with a type
 *  argument or a call, and nothing else `db.*`. */
const SYNC_READ_CALL = /\bdb\s*\.\s*(get|all)\s*[<(]/gu

function sourceFiles(root: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) found.push(...sourceFiles(path))
    else if (entry.name.endsWith('.ts')) found.push(path)
  }
  return found
}

describe('main-thread SQLite reads', () => {
  it('keeps every synchronous read inside a declared allowance', () => {
    const projectRoot = process.cwd()
    const counts = new Map<string, number>()
    for (const path of sourceFiles(join(projectRoot, 'src'))) {
      const sites = readFileSync(path, 'utf-8').match(SYNC_READ_CALL)?.length ?? 0
      if (sites > 0) counts.set(relative(projectRoot, path).split(sep).join('/'), sites)
    }

    const allowed = new Map(SYNC_READ_ALLOWANCES.map((entry) => [entry.file, entry]))
    const undeclared = [...counts].filter(([file]) => !allowed.has(file))
    const overBudget = [...counts]
      .filter(([file, sites]) => (allowed.get(file)?.maxSites ?? 0) < sites)
      .map(
        ([file, sites]) =>
          `${file}: ${sites} synchronous reads (allowance ${allowed.get(file)?.maxSites})`
      )
    const missingFiles = SYNC_READ_ALLOWANCES.filter(
      (entry) => !existsSync(join(projectRoot, entry.file))
    ).map((entry) => entry.file)

    const report = [
      undeclared.length > 0
        ? `Undeclared synchronous reads (read through Database.queryViaWorker or a ...ViaWorker repo method, or add an allowance with a reason):\n  ${undeclared
            .map(([file, sites]) => `${file}: ${sites}`)
            .join('\n  ')}`
        : '',
      overBudget.length > 0 ? `A file gained synchronous reads:\n  ${overBudget.join('\n  ')}` : '',
      missingFiles.length > 0
        ? `Allowances for files that no longer exist:\n  ${missingFiles.join('\n  ')}`
        : ''
    ]
      .filter((part) => part.length > 0)
      .join('\n\n')

    expect(report).toBe('')
  })

  it('declares each file once, with a reason', () => {
    const files = SYNC_READ_ALLOWANCES.map((entry) => entry.file)
    expect(new Set(files).size).toBe(files.length)
    for (const entry of SYNC_READ_ALLOWANCES) {
      expect(entry.maxSites).toBeGreaterThan(0)
      expect(entry.reason.length).toBeGreaterThan(0)
    }
  })
})
