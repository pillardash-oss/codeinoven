import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { listProjectWorkFolders, readWorkFolder } from '../../../src/main/design/design-listing'

const roots: string[] = []
/** A time ahead of the folders a test creates, so a file stamp is the newest one. */
const LATER = Math.floor(Date.now() / 1000) + 60_000

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function scratchProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'codeinoven-design-listing-'))
  roots.push(root)
  return root
}

/** Write a file and give it an explicit time, so a test never races the clock. */
async function writeAt(path: string, seconds: number, body = '<html></html>'): Promise<void> {
  await writeFile(path, body)
  await utimes(path, seconds, seconds)
}

describe('project work listing', () => {
  it('lists the folder whose newest nested file is newer first', async () => {
    const project = await scratchProject()
    const nested = join(project, '.cio', 'designs', 'nested-newer', 'screens')
    const flat = join(project, '.cio', 'designs', 'flat-older')
    await mkdir(nested, { recursive: true })
    await mkdir(flat, { recursive: true })
    await writeAt(join(flat, 'index.html'), LATER)
    await writeAt(join(project, '.cio', 'designs', 'nested-newer', 'index.html'), LATER)
    // The only newer write is one folder down, which is exactly what a design's
    // newest screen looks like: the folder's own stamp never moves for it.
    await writeAt(join(nested, 'dashboard.html'), LATER + 60)

    const entries = await listProjectWorkFolders(project, '.cio/designs', 'design')

    expect(entries.map((entry) => entry.name)).toEqual(['nested-newer', 'flat-older'])
    expect(entries[0]?.updatedAt).toBe((LATER + 60) * 1000)
  })

  it('finds the newest file in a folder that holds more files than it scans first', async () => {
    const project = await scratchProject()
    const busy = join(project, '.cio', 'designs', 'busy')
    const older = join(project, '.cio', 'designs', 'older')
    await mkdir(busy, { recursive: true })
    await mkdir(older, { recursive: true })
    // Read order is the filesystem's, not the test's, so the newest file must be
    // found wherever it happens to sit in the folder rather than among the first
    // entries enumerated.
    for (let index = 0; index < 60; index += 1)
      await writeAt(join(busy, `screen-${index}.html`), LATER + index)
    await writeAt(join(older, 'index.html'), LATER)

    const entries = await listProjectWorkFolders(project, '.cio/designs', 'design')

    expect(entries.map((entry) => entry.name)).toEqual(['busy', 'older'])
    expect(entries[0]?.updatedAt).toBe((LATER + 59) * 1000)
  })

  it('stamps one folder it reads exactly like the folder behind a listing', async () => {
    const project = await scratchProject()
    const assets = join(project, '.cio', 'designs', 'artifacts', 'assets')
    await mkdir(assets, { recursive: true })
    await writeAt(join(project, '.cio', 'designs', 'artifacts', 'index.html'), LATER)
    await writeAt(join(assets, 'mark.svg'), LATER + 60)

    const [listed] = await listProjectWorkFolders(project, '.cio/designs', 'design')
    const read = await readWorkFolder(project, '.cio/designs/artifacts')

    expect(read?.updatedAt).toBe(listed?.updatedAt)
    expect(read?.updatedAt).toBe((LATER + 60) * 1000)
  })
})
