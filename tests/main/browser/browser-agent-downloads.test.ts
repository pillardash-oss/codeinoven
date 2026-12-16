/**
 * A download an agent starts must not put a save dialog on the user's screen.
 *
 * The save dialog asks the user a question in the middle of work the agent is
 * doing, for a file the agent asked for, on a page the agent is driving   so the
 * user closes it, and the download never lands. A download from a page an agent
 * is working on is saved silently into that conversation's scratch pad instead;
 * the user's own tabs keep the dialog that asks where to put the file.
 */
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const downloadsFolder = join(process.cwd(), '.cio', 'tmp', 'downloads-folder')

vi.mock('electron', () => ({
  app: { getPath: () => downloadsFolder },
  Menu: { buildFromTemplate: () => ({ popup: () => undefined }) },
  MenuItem: class {},
  clipboard: { writeText: () => undefined },
  session: { fromPartition: () => ({}) },
  shell: { openPath: () => Promise.resolve('') }
}))

const { agentDownloadPath, AGENT_DOWNLOAD_FOLDER } =
  await import('../../../src/main/browser/browser-service/browser-download-destination')
const { BrowserDownloadManager } =
  await import('../../../src/main/browser/browser-service/browser-downloads')
import { removeTempRoot } from '../../helpers/temp-root'

interface FakeDownloadItem extends EventEmitter {
  savePath: string
  dialogOptions: Record<string, unknown> | null
  setSavePath: (path: string) => void
}

/** A download item with the facts the manager reads, and the two things it writes. */
function fakeItem(input: { filename: string; url?: string }): FakeDownloadItem {
  const item = new EventEmitter() as FakeDownloadItem
  item.savePath = ''
  item.dialogOptions = null
  item.setSavePath = (path: string) => {
    item.savePath = path
  }
  const withMethods = item as unknown as Record<string, unknown>
  withMethods['setSaveDialogOptions'] = (options: Record<string, unknown>) => {
    item.dialogOptions = options
  }
  withMethods['getURL'] = () => input.url ?? 'https://example.com/files/report.pdf'
  withMethods['getSavePath'] = () => item.savePath
  withMethods['getFilename'] = () => input.filename
  withMethods['getMimeType'] = () => 'application/pdf'
  withMethods['getReceivedBytes'] = () => 10
  withMethods['getTotalBytes'] = () => 100
  withMethods['getPercentComplete'] = () => 10
  withMethods['getURLChain'] = () => [input.url ?? 'https://example.com/files/report.pdf']
  withMethods['getLastModifiedTime'] = () => ''
  withMethods['getETag'] = () => ''
  withMethods['getState'] = () => 'progressing'
  withMethods['isPaused'] = () => false
  withMethods['cancel'] = () => undefined
  withMethods['pause'] = () => undefined
  withMethods['resume'] = () => undefined
  withMethods['getCurrentSpeed'] = () => 0
  return item
}

const managers: Array<{ dispose: () => void }> = []
const scratchRoots: string[] = []

afterEach(async () => {
  for (const manager of managers.splice(0)) manager.dispose()
  for (const root of scratchRoots.splice(0)) await removeTempRoot(root)
})

/** A manager wired to a fake page owner, and a session to emit its download on. */
function harness(agentTabId: string | null) {
  const manager = new BrowserDownloadManager({
    persistence: {
      read: async () => null,
      write: async () => undefined
    },
    window: () => null
  })
  managers.push(manager)
  const pages = new EventEmitter()
  const ownerOf = new Map<
    number,
    { projectId: string; boxId: string | null; agentDownloadDirectory: string | null }
  >()
  manager.setOwnerResolver((contentsId) => ownerOf.get(contentsId) ?? null)
  manager.watchSession('project', pages as never, 'persist:project')
  return { manager, pages, ownerOf, agentTabId }
}

describe('where an agent download is saved', () => {
  it('goes into the scratch downloads folder with no dialog', async () => {
    const scratch = await mkdtemp(join(process.cwd(), '.cio', 'tmp', 'dl-agent-'))
    scratchRoots.push(scratch)
    const { manager, pages, ownerOf } = harness('tab-agent')
    ownerOf.set(7, { projectId: 'project', boxId: null, agentDownloadDirectory: scratch })
    const item = fakeItem({ filename: 'report.pdf' })

    pages.emit('will-download', {}, item, { id: 7 })

    expect(item.savePath).toBe(join(scratch, AGENT_DOWNLOAD_FOLDER, 'report.pdf'))
    expect(item.dialogOptions).toBeNull()
    const listed = manager.list('project')
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      fileName: 'report.pdf',
      savePath: join(scratch, AGENT_DOWNLOAD_FOLDER, 'report.pdf'),
      state: 'progressing'
    })
  })

  it('numbers a second download of the same name instead of overwriting the first', async () => {
    const scratch = await mkdtemp(join(process.cwd(), '.cio', 'tmp', 'dl-agent-'))
    scratchRoots.push(scratch)
    await mkdir(join(scratch, AGENT_DOWNLOAD_FOLDER), { recursive: true })
    await writeFile(join(scratch, AGENT_DOWNLOAD_FOLDER, 'report.pdf'), 'first', 'utf8')

    const path = agentDownloadPath(scratch, 'report.pdf')

    expect(path).toBe(join(scratch, AGENT_DOWNLOAD_FOLDER, 'report (2).pdf'))
  })

  it('keeps the dialog for a download from the user\u2019s own tab', async () => {
    const { pages, ownerOf } = harness(null)
    ownerOf.set(9, { projectId: 'project', boxId: null, agentDownloadDirectory: null })
    const item = fakeItem({ filename: 'holiday.pdf' })

    pages.emit('will-download', {}, item, { id: 9 })

    expect(item.savePath).toBe('')
    expect(item.dialogOptions).toEqual(
      expect.objectContaining({
        title: 'Save downloaded file',
        defaultPath: join(downloadsFolder, 'holiday.pdf')
      })
    )
  })
})

describe('the path a silent download is written to', () => {
  it('never lets a suggested filename escape the downloads folder', () => {
    const scratch = join(process.cwd(), '.cio', 'tmp', 'dl-pure')
    const written = agentDownloadPath(scratch, '../../secrets/report.pdf', () => false)

    // The name is reduced to something with no separator in it, so the file can
    // only ever land directly inside the downloads folder.
    expect(written.startsWith(join(scratch, AGENT_DOWNLOAD_FOLDER))).toBe(true)
    expect(basename(written)).not.toContain('/')
    expect(basename(written).endsWith('report.pdf')).toBe(true)
  })

  it('numbers copies without a suffix and leaves an extension in place', () => {
    const scratch = join(process.cwd(), '.cio', 'tmp', 'dl-pure')
    const taken = new Set([join(scratch, AGENT_DOWNLOAD_FOLDER, 'archive')])

    expect(agentDownloadPath(scratch, 'archive', (path) => taken.has(path))).toBe(
      join(scratch, AGENT_DOWNLOAD_FOLDER, 'archive (2)')
    )
  })
})

afterEach(async () => {
  await rm(downloadsFolder, { recursive: true, force: true })
})
