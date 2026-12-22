import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HEAP_SNAPSHOT_COOLDOWN_MS,
  HEAP_SNAPSHOT_MAX_FILES_PER_DAY,
  HEAP_SNAPSHOT_MAX_PER_SESSION,
  mayCaptureHeapSnapshot,
  pruneOldHeapSnapshots
} from '../../src/main/system/perf-heap-snapshot'

describe('heap snapshot budget', () => {
  it('allows the first capture', () => {
    expect(mayCaptureHeapSnapshot({ captures: 0, lastCaptureAt: null, now: 1_000 })).toBe(true)
  })

  it('refuses another capture inside the cooldown', () => {
    expect(
      mayCaptureHeapSnapshot({
        captures: 1,
        lastCaptureAt: 1_000,
        now: 1_000 + HEAP_SNAPSHOT_COOLDOWN_MS - 1
      })
    ).toBe(false)
  })

  it('allows another capture once the cooldown has passed', () => {
    expect(
      mayCaptureHeapSnapshot({
        captures: 1,
        lastCaptureAt: 1_000,
        now: 1_000 + HEAP_SNAPSHOT_COOLDOWN_MS
      })
    ).toBe(true)
  })

  it('stops for the session once the cap is reached, whatever the clock says', () => {
    expect(
      mayCaptureHeapSnapshot({
        captures: HEAP_SNAPSHOT_MAX_PER_SESSION,
        lastCaptureAt: 0,
        now: Number.MAX_SAFE_INTEGER
      })
    ).toBe(false)
  })
})

describe('heap snapshot pruning', () => {
  const roots: string[] = []

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  async function rootStorage(): Promise<{
    root: string
    storage: { resolve: (relativePath: string) => string }
  }> {
    const root = await mkdtemp(join(tmpdir(), 'codeinoven-heap-'))
    roots.push(root)
    return { root, storage: { resolve: (relativePath) => join(root, relativePath) } }
  }

  async function snapshot(path: string, at: number): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'snapshot')
    const stamp = new Date(at)
    await utimes(path, stamp, stamp)
  }

  it('removes day folders older than the default 30-day retention and keeps recent ones', async () => {
    const { root, storage } = await rootStorage()
    const oldFile = join(root, 'logs', '2026-01-01', 'heap', 'old.heapsnapshot')
    const keptFile = join(root, 'logs', '2026-01-20', 'heap', 'kept.heapsnapshot')
    await snapshot(oldFile, 1_000)
    await snapshot(keptFile, 2_000)

    const result = await pruneOldHeapSnapshots(storage, new Date(2026, 1, 15, 12))

    expect(result.removedDays).toBe(1)
    expect(result.freedBytes).toBe('snapshot'.length)
    await expect(readdir(join(root, 'logs', '2026-01-01', 'heap'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(await readdir(join(root, 'logs', '2026-01-20', 'heap'))).toEqual(['kept.heapsnapshot'])
  })

  it('uses the configured retention instead of the default', async () => {
    const { root, storage } = await rootStorage()
    const oldFile = join(root, 'logs', '2026-01-01', 'heap', 'old.heapsnapshot')
    await snapshot(oldFile, 1_000)
    const now = new Date(2026, 1, 15, 12)

    const kept = await pruneOldHeapSnapshots(storage, now, 60)
    expect(kept.removedDays).toBe(0)
    expect(await readdir(join(root, 'logs', '2026-01-01', 'heap'))).toEqual(['old.heapsnapshot'])

    const removed = await pruneOldHeapSnapshots(storage, now, 7)
    expect(removed.removedDays).toBe(1)
    await expect(readdir(join(root, 'logs', '2026-01-01', 'heap'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })

  it('keeps only the newest snapshots in a busy day', async () => {
    const { root, storage } = await rootStorage()
    const heap = join(root, 'logs', '2026-01-10', 'heap')
    for (let index = 0; index < HEAP_SNAPSHOT_MAX_FILES_PER_DAY + 2; index += 1) {
      await snapshot(join(heap, `shot-${index}.heapsnapshot`), 1_000 + index)
    }

    const result = await pruneOldHeapSnapshots(storage, new Date(2026, 0, 10, 12))

    expect(result.removedFiles).toBe(2)
    expect((await readdir(heap)).sort()).toEqual(
      Array.from(
        { length: HEAP_SNAPSHOT_MAX_FILES_PER_DAY },
        (_, index) => `shot-${index + 2}.heapsnapshot`
      ).sort()
    )
  })
})
