import { mkdir, readFile, rename, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { threadTurnJournalPath } from '../../../lib/thread-storage-paths'
import { generateId } from '../../../lib/utils'
import type { FileChangeSource } from '../../../lib/types'
import type { CheckpointFile } from '../../git/change-tracking-service'

/** One successful tool call's exact change to one project-relative file. */
export interface TurnJournalEntry {
  id: string
  turnId: string
  toolPartId: string
  tool: string
  messageId: string
  callId: string
  path: string
  kind: 'created' | 'modified' | 'deleted'
  before?: CheckpointFile
  after?: CheckpointFile
  createdAt: number
  source: FileChangeSource
}

interface TurnJournalFile {
  version: 1
  projectId: string
  threadId: string
  turns: Record<string, TurnJournalEntry[]>
}

const queues = new Map<string, Promise<void>>()
let tempSequence = 0

function emptyJournal(projectId: string, threadId: string): TurnJournalFile {
  return { version: 1, projectId, threadId, turns: {} }
}

async function readJournal(
  path: string,
  projectId: string,
  threadId: string
): Promise<TurnJournalFile> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf-8')) as Partial<TurnJournalFile>
    if (parsed.version === 1 && parsed.turns && typeof parsed.turns === 'object') {
      return {
        version: 1,
        projectId,
        threadId,
        turns: parsed.turns as Record<string, TurnJournalEntry[]>
      }
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      // A corrupt or half-written journal is replaced by a clean one: the
      // tool-call detector will append the next completed call's entries.
    }
  }
  return emptyJournal(projectId, threadId)
}

async function writeJournal(path: string, journal: TurnJournalFile): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  tempSequence += 1
  const temp = join(directory, `.${process.pid}.${tempSequence}.turn-journal.tmp`)
  await writeFile(temp, JSON.stringify(journal, null, 2), 'utf-8')
  await rename(temp, path)
}

function enqueue(path: string, operation: () => Promise<void>): Promise<void> {
  const previous = queues.get(path) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(operation)
  queues.set(path, next)
  void next.finally(() => {
    if (queues.get(path) === next) queues.delete(path)
  })
  return next
}

export async function beginTurnJournal(
  projectId: string,
  threadId: string,
  turnId: string
): Promise<void> {
  const path = threadTurnJournalPath(projectId, threadId)
  return enqueue(path, async () => {
    const journal = await readJournal(path, projectId, threadId)
    if (!journal.turns[turnId]) journal.turns[turnId] = []
    await writeJournal(path, journal)
  })
}

export async function appendTurnJournalEntries(
  projectId: string,
  threadId: string,
  turnId: string,
  entries: readonly TurnJournalEntry[]
): Promise<void> {
  if (entries.length === 0) return
  const path = threadTurnJournalPath(projectId, threadId)
  return enqueue(path, async () => {
    const journal = await readJournal(path, projectId, threadId)
    const turnEntries = (journal.turns[turnId] ??= [])
    for (const entry of entries) {
      const duplicate = turnEntries.some(
        (existing) =>
          existing.toolPartId === entry.toolPartId &&
          existing.path === entry.path &&
          existing.after?.hash === entry.after?.hash
      )
      if (!duplicate) turnEntries.push(entry)
    }
    await writeJournal(path, journal)
  })
}

export async function readTurnJournalEntries(
  projectId: string,
  threadId: string,
  turnId: string
): Promise<TurnJournalEntry[]> {
  const path = threadTurnJournalPath(projectId, threadId)
  const previous = queues.get(path)
  if (previous) await previous.catch(() => undefined)
  const journal = await readJournal(path, projectId, threadId)
  return journal.turns[turnId] ?? []
}

export interface AggregatedTurnJournalChange {
  path: string
  kind: TurnJournalEntry['kind']
  before?: CheckpointFile
  after?: CheckpointFile
  sources: FileChangeSource[]
}

/** Collapse a turn's tool-call entries to its final net change per file. */
export function aggregateTurnJournalEntries(
  entries: readonly TurnJournalEntry[]
): AggregatedTurnJournalChange[] {
  const byPath = new Map<string, TurnJournalEntry[]>()
  for (const entry of entries) {
    const list = byPath.get(entry.path) ?? []
    list.push(entry)
    byPath.set(entry.path, list)
  }
  const aggregated: AggregatedTurnJournalChange[] = []
  for (const [path, list] of [...byPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const ordered = list
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => a.entry.createdAt - b.entry.createdAt || a.index - b.index)
      .map(({ entry }) => entry)
    const before = ordered[0]?.before
    const after = ordered[ordered.length - 1]?.after
    if ((before?.hash ?? null) === (after?.hash ?? null)) continue
    const kind = before ? (after ? 'modified' : 'deleted') : 'created'
    const sources = new Map<string, FileChangeSource>()
    for (const entry of ordered) {
      if (!sources.has(entry.source.toolPartId)) sources.set(entry.source.toolPartId, entry.source)
    }
    aggregated.push({
      path,
      kind,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      sources: [...sources.values()]
    })
  }
  return aggregated
}

export interface ToolJournalReportMeta {
  turnId: string
  toolPartId: string
  source: FileChangeSource
  createdAt: number
}

/** Build entries only for files whose content really changed during this call. */
export function buildToolJournalEntries(
  paths: readonly string[],
  beforeStates: ReadonlyMap<string, CheckpointFile | null>,
  afterStates: ReadonlyMap<string, CheckpointFile | null>,
  meta: ToolJournalReportMeta
): TurnJournalEntry[] {
  const entries: TurnJournalEntry[] = []
  for (const path of paths) {
    const before = beforeStates.get(path) ?? null
    const after = afterStates.get(path) ?? null
    if ((before?.hash ?? null) === (after?.hash ?? null)) continue
    const kind = before ? (after ? 'modified' : 'deleted') : 'created'
    entries.push({
      id: generateId(),
      turnId: meta.turnId,
      toolPartId: meta.toolPartId,
      tool: meta.source.tool,
      messageId: meta.source.messageId,
      callId: meta.source.callId,
      path,
      kind,
      ...(before ? { before } : {}),
      ...(after ? { after } : {}),
      createdAt: meta.createdAt,
      source: meta.source
    })
  }
  return entries
}
