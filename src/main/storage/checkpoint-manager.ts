import { snapshotChangeBreakdown } from './checkpoint/checkpoint-breakdown'
import type { ChangeBreakdown } from '../../lib/change-breakdown'
import { readFile } from 'fs/promises'
import { join, resolve, sep } from 'path'
import { APP_NAME } from '../../lib/brand'
import { generateId } from '../../lib/utils'
import type {
  FileChangeSource,
  TurnCheckpointFileDiff,
  TurnCheckpointStatus,
  TurnCheckpointStopReason,
  TurnCheckpointSummary
} from '../../lib/types'
import type { Database } from '../database/database'
import type { WorkerLane } from '../database/database-worker'
import { CrossProcessMutex } from '../system/cross-process-mutex'
import { Logger } from '../system/logger'
import { perfSpan } from '../system/perf-trace'
import {
  ChangeTrackingService,
  isBinary,
  isExcludedRelativePath,
  type CheckpointChange,
  type CheckpointFile,
  type FingerprintOptions,
  type ProjectCheckpoint,
  type ProjectFingerprint
} from '../git/change-tracking-service'
import {
  calculateLineStats,
  captureWarning,
  decodeDiffWindow,
  DIFF_WINDOW_CONTEXT_BYTES,
  MAX_DIFF_WINDOW_BYTES,
  type CheckpointLineStats
} from './checkpoint/checkpoint-diff'
import { StorageCheckpointBlobStore, isMissing } from './checkpoint/checkpoint-blob-store'
import {
  assertId,
  boundCheckpointFailure,
  MAX_CHECKPOINT_FAILURE_LENGTH
} from './checkpoint/checkpoint-errors'
import {
  backfillChangeProvenance,
  dropExcludedPathChanges,
  dropUnprovenOverlappingChanges,
  pruneUnusedBlobs,
  repairEvidenceDroppedCheckpoints,
  repairMisattributedInternalCheckpoints,
  repairTruncatedLineStats,
  trimHistoricalCheckpointMaps,
  type CheckpointMaintenanceHost
} from './checkpoint/checkpoint-maintenance'
import { repairCheckpointChanges, toTurnCheckpointSummary } from './checkpoint/checkpoint-summary'
import {
  applyJournalTurnCompletion,
  captureToolPathStates,
  recordToolCallJournalChange
} from './checkpoint/checkpoint-journal'
import { beginTurnJournal, readTurnJournalEntries } from './checkpoint/turn-journal'
import {
  TRANSCRIPT_EVIDENCE_MESSAGE_LIMIT,
  alignEvidencePaths,
  transcriptWriteEvidence,
  type TranscriptEvidenceRow
} from './checkpoint/checkpoint-transcript-evidence'

export { MAX_CHECKPOINT_FAILURE_LENGTH }

/**
 * The plain wording for a turn stopped by a deliberate app close. Kept distinct
 * from the crash text below so a card never blames the harness for an exit the
 * user asked for.
 */
const APP_CLOSED_TURN_MESSAGE = `${APP_NAME} closed before this turn finished.`
/** Wording for a turn the user deliberately stopped from the Stop control. */
const USER_STOPPED_TURN_MESSAGE = `${APP_NAME} stopped this turn at your request.`

/**
 * Newest checkpoints one thread list reads when the caller names no window.
 *
 * A turn card is drawn only for a checkpoint anchored to a message the
 * transcript holds, so a reader can only ever use the newest window: the list
 * is not a browsable archive. Reading the whole set parsed and diffed every
 * checkpoint the thread had ever written (one live thread held 427 of them and
 * 5 MB of snapshot JSON) on every open, on the single database worker every
 * interactive read queues behind.
 */
const CHECKPOINT_LIST_DEFAULT_ROWS = 200

/** Ceiling on a caller-named window, so no caller can turn the list into a whole-thread decode. */
const CHECKPOINT_LIST_MAX_ROWS = 2_000

/** Bound on the paths one completion re-reads to keep its own writes on the card. */
const MAX_EVIDENCE_RESCUES = 100

/**
 * How recently a turn must have stopped short for the next dispatch of its
 * prompt to be treated as a retry of that same turn rather than new work.
 */
const RETRY_CONTINUATION_WINDOW_MS = 30 * 60 * 1000

/** Bound for the stopped attempts read behind one prompt (a retry chain is short). */
const FOLDED_ATTEMPT_MAX_ROWS = 32

export interface TurnCheckpoint {
  id: string
  projectId: string
  threadId: string
  sourceMessageId?: string
  label: string
  status: TurnCheckpointStatus
  before: ProjectCheckpoint
  after?: ProjectCheckpoint
  breakdown?: ChangeBreakdown
  changes: CheckpointChange[]
  toolSources?: Record<string, FileChangeSource>
  changeSourceRefs?: Record<
    string,
    Pick<FileChangeSource, 'toolPartId' | 'verification' | 'window'>[]
  >
  /** Whether completion deliberately restricted the snapshot diff to reported tool paths. */
  changeFilterApplied?: boolean
  /** True when the turn's change list is recorded from the per-thread tool journal. */
  journalDriven?: boolean
  /** When a maintenance pass last read this card's transcript for provenance. */
  provenanceCheckedAt?: number
  lineStats?: Record<string, CheckpointLineStats>
  createdAt: number
  completedAt?: number
  rolledBackAt?: number
  rolledBackPaths?: string[]
  failure?: string
  /** Why an interrupted turn stopped short of a terminal answer. */
  stopReason?: TurnCheckpointStopReason
}

/**
 * Optional signals used to reconcile the turn diff against concurrent work.
 * A shell command's stat window cannot tell which process wrote a path, so a
 * path that another thread demonstrably edited during this turn is excluded
 * from this thread's card unless this thread itself has write evidence for it.
 */
export interface TurnCompletionOptions {
  changeSources?: ReadonlyMap<string, FileChangeSource[]>
  /**
   * Paths the turn's own tools demonstrably wrote, independent of the live
   * session map. The durable transcript is the one record that survives a
   * re-registered session, so completion rescues a path from it even when the
   * final snapshot diff and the live evidence map both lost the file.
   */
  evidencedPaths?: ReadonlySet<string>
  /** Paths this thread's precise file tools touched during the turn. */
  precisePaths?: ReadonlySet<string>
  /** Paths another running turn's file tools wrote, path → claimed ms. A precise
   *  claim outranks this turn's shell-window evidence. */
  foreignPrecisePaths?: ReadonlyMap<string, number>
  /** Paths another running turn's shell window merely observed changing. The
   *  observing command cannot prove it wrote them, so this turn's own write
   *  evidence outranks it. */
  foreignWindowPaths?: ReadonlyMap<string, number>
  /** Which thread claimed each foreign path, for the filtered-card log line. */
  foreignClaimants?: ReadonlyMap<string, string>
  /**
   * Thread ids owned by this turn   the thread itself plus its orchestration
   * descendants (worker sub-agents). Checkpoints completed by these threads
   * during the turn are part of THIS turn's work, never foreign.
   */
  ownThreadIds?: ReadonlySet<string>
  /** Paths the user edited themselves (in-app editor saves, user-terminal
   *  activity) while the turn ran. These are never the thread's changes. */
  excludedPaths?: ReadonlySet<string>
  /**
   * Another thread in this project had a turn in flight when this one finished,
   * in this process or another instance. The project-wide diff then cannot tell
   * that turn's writes from this turn's, so only paths this turn recorded write
   * evidence for may be claimed. Without this, a turn that touched nothing still
   * reported every file a concurrent turn was writing at the time.
   */
  contestedDiff?: boolean
}

/** One completed tool call report, validated against content before journaling. */
export interface ToolJournalReport {
  projectId: string
  threadId: string
  turnId: string
  projectPath: string
  toolPartId: string
  paths: readonly string[]
  before?: ReadonlyMap<string, CheckpointFile | null>
  source: FileChangeSource
}

/** Cap on foreign-thread checkpoints scanned while reconciling concurrent edits. */
const FOREIGN_CHECKPOINT_SCAN_LIMIT = 500

/**
 * What other threads did to paths while this turn ran.
 *
 * `claimed` paths carry the other turn's own precise file-tool evidence.
 * `window` paths only moved while another turn's shell command was running, so
 * nothing proves that command wrote them. `borrowed` paths only appeared in
 * another turn's project-wide diff while a third turn was writing them, so they
 * prove nothing either.
 */
export interface ForeignPaths {
  claimed: Map<string, number>
  window: Map<string, number>
  borrowed: Map<string, number>
}

/** Minimum age before a still-`active` checkpoint can be called abandoned, and
 *  the bounds of one settlement pass. The age is what makes the pass safe: a
 *  turn that is genuinely starting writes its `active_turns` ledger row a
 *  moment after the checkpoint row, so a young row is never declared ownerless. */
const ABANDONED_CHECKPOINT_MIN_AGE_MS = 10 * 60_000
const ABANDONED_CHECKPOINT_SCAN_LIMIT = 200

/**
 * How long a turn that never completed is still treated as having been in
 * flight. A row left behind by a dead process has no end time, so without a
 * bound it would make every later turn in the project look contested forever.
 */
const ORPHANED_TURN_GRACE_MS = 10 * 60 * 1000
const ABANDONED_CHECKPOINT_SETTLE_LIMIT = 50
const ABANDONED_CHECKPOINT_MESSAGE =
  'No process was left to finish this turn, so its checkpoint was closed without a file diff.'
/** A checkpoint younger than this may still be waiting for the turn that owns
 *  it: the row and the checkpoint are written together, but the ledger insert
 *  is a separate statement, so a just-started turn is never settled. */
const ORPHANED_CHECKPOINT_MIN_AGE_MS = 60_000
/** One settlement pass closes at most this many rows for one thread. */
const ORPHANED_CHECKPOINT_SETTLE_LIMIT = 20
const ORPHANED_CHECKPOINT_MESSAGE =
  'This turn stopped before the agent finished, so its checkpoint closed with the changes recorded at that point.'

/** How recent a completed checkpoint must be for a late file-tool claim to
 *  reopen it. Bounds the risk of resurrecting an old turn for an unrelated
 *  straggler claim; a genuinely still-running model emits its late edits
 *  within seconds of the premature settle. */
export const LATE_CLAIM_REOPEN_WINDOW_MS = 15 * 60_000

/**
 * Persists pre/post-turn checkpoints and exposes selective, snapshot-backed rollback.
 * It never uses git reset or rewrites paths that are absent from the recorded diff.
 */
/**
 * How long one project's blob prune is trusted.
 *
 * The scan behind it reads every checkpoint of the project, and thread cleanup
 * arrives in bursts, so without this the same full scan was requested again for
 * every thread trimmed out of the same project.
 */
const BLOB_PRUNE_COALESCE_MS = 60_000

export class CheckpointManager {
  private readonly trackers = new Map<string, ChangeTrackingService>()
  private readonly blobLocks = new Map<string, CrossProcessMutex>()
  /** Blob prunes in flight, and when each project last finished one. */
  private readonly blobPruneRuns = new Map<string, Promise<number>>()
  private readonly blobPrunedAt = new Map<string, number>()

  constructor(private readonly db: Database) {}

  private tracker(projectId: string): ChangeTrackingService {
    const existing = this.trackers.get(projectId)
    if (existing) return existing
    const tracker = new ChangeTrackingService(new StorageCheckpointBlobStore(projectId))
    this.trackers.set(projectId, tracker)
    return tracker
  }

  private blobLock(projectId: string): CrossProcessMutex {
    const existing = this.blobLocks.get(projectId)
    if (existing) return existing
    const lock = new CrossProcessMutex(`checkpoint-blobs-${projectId}`)
    this.blobLocks.set(projectId, lock)
    return lock
  }

  private async withBlobLock<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const release = await this.blobLock(projectId).acquire()
    try {
      return await operation()
    } finally {
      release()
    }
  }

  async beginTurn(
    projectId: string,
    threadId: string,
    projectPath: string,
    label: string,
    includeGitMetadata: boolean,
    sourceMessageId?: string,
    journalDriven = false
  ): Promise<TurnCheckpoint> {
    assertId(projectId)
    assertId(threadId)
    return this.withBlobLock(projectId, async () => {
      const tracker = this.tracker(projectId)
      // A retry of a prompt whose attempt failed or was interrupted continues
      // that turn rather than starting a new one. A fresh baseline here is what
      // made a retried turn's card wrong: the files the failed attempt had
      // already written were part of the new baseline, so the finished card
      // reported only what the retry itself touched. Reusing the row keeps the
      // turn's original `before` snapshot and the changes it already recorded,
      // and `completeTurn` folds them into the diff it computes at the end.
      const resumed = sourceMessageId
        ? await this.resumableTurn(projectId, threadId, sourceMessageId)
        : null
      const checkpoint: TurnCheckpoint = resumed
        ? {
            ...resumed,
            label,
            status: 'active',
            after: undefined,
            lineStats: undefined,
            breakdown: undefined,
            completedAt: undefined,
            stopReason: undefined,
            failure: undefined,
            rolledBackAt: undefined,
            rolledBackPaths: undefined,
            ...(journalDriven || resumed.journalDriven ? { journalDriven: true } : {})
          }
        : {
            id: generateId(),
            projectId,
            threadId,
            ...(sourceMessageId ? { sourceMessageId } : {}),
            label,
            status: 'active',
            before: await tracker.snapshot(projectPath, { includeGitMetadata }),
            changes: [],
            createdAt: Date.now(),
            ...(journalDriven ? { journalDriven: true } : {})
          }
      if (checkpoint.journalDriven) await beginTurnJournal(projectId, threadId, checkpoint.id)
      await this.save(checkpoint)
      await this.writeRow(
        'INSERT OR REPLACE INTO active_turns(project_id, thread_id, turn_id, owner_pid) VALUES(?, ?, ?, ?)',
        [projectId, threadId, checkpoint.id, process.pid]
      )
      return checkpoint
    })
  }

  /**
   * The prompt's own attempt that stopped short, if one is recent enough to be
   * the attempt this dispatch retries.
   *
   * Only a turn that failed or was interrupted is continued: a completed turn
   * that the reader re-runs is new work on top of a finished card, and a turn
   * still running owns its own row. The window keeps an old row from being
   * revived long after the user moved on.
   */
  private async resumableTurn(
    projectId: string,
    threadId: string,
    sourceMessageId: string
  ): Promise<TurnCheckpoint | null> {
    const rows = await this.queryRows(
      `SELECT data FROM turn_checkpoints
        WHERE project_id = ? AND thread_id = ?
          AND json_extract(data, '$.sourceMessageId') = ?
          AND json_extract(data, '$.status') IN ('failed', 'interrupted')
          AND json_extract(data, '$.completedAt') >= ?
        ORDER BY created_at DESC LIMIT 1`,
      [projectId, threadId, sourceMessageId, Date.now() - RETRY_CONTINUATION_WINDOW_MS],
      1
    )
    const row = rows[0]
    if (!row) return null
    try {
      return JSON.parse(String(row['data'])) as TurnCheckpoint
    } catch {
      return null
    }
  }

  /** Paths whose current content differs from a checkpoint's before-snapshot.
   *  Used to attribute shell-command mutations that arrived as a late claim
   *  after their turn already settled   the workspace baseline is the turn's
   *  own before-snapshot, so only this turn's real mutations are returned. */
  /**
   * Capture a content-backed snapshot for a read-only run (an audit).
   *
   * The audit write guard compares against this snapshot and restores any
   * source file the Auditor touched, so an auditor can never leave edits behind
   * even when a harness shell bypasses its read-only sandbox.
   */
  async captureWorkspaceSnapshot(
    projectId: string,
    projectPath: string
  ): Promise<ProjectCheckpoint> {
    assertId(projectId)
    return this.tracker(projectId).snapshot(projectPath, { includeGitMetadata: false })
  }

  /** Project-relative paths that differ from a captured workspace snapshot. */
  async changedWorkspacePathsSince(
    projectId: string,
    projectPath: string,
    before: ProjectCheckpoint
  ): Promise<string[]> {
    return this.changedPathsSince(projectId, projectPath, before)
  }

  /** Restore every non-excluded path changed since a workspace snapshot. */
  async restoreWorkspaceSnapshot(
    projectId: string,
    projectPath: string,
    before: ProjectCheckpoint
  ): Promise<string[]> {
    assertId(projectId)
    const tracker = this.tracker(projectId)
    const after = await tracker.snapshot(projectPath, { includeGitMetadata: false })
    const changes = tracker
      .calculateChanges(before, after)
      .filter((change) => !isExcludedRelativePath(change.path))
    const selected = new Set(changes.map((change) => change.path))
    if (selected.size > 0) await tracker.restoreBefore(before, after, selected)
    return [...selected].sort()
  }

  async changedPathsSince(
    projectId: string,
    projectPath: string,
    before: ProjectCheckpoint
  ): Promise<string[]> {
    assertId(projectId)
    const tracker = this.tracker(projectId)
    const after = await tracker.snapshot(projectPath, {
      includeGitMetadata: before.git !== undefined
    })
    return tracker
      .calculateChanges(before, after)
      .map((change) => change.path)
      .filter((path) => !isExcludedRelativePath(path))
  }

  /**
   * Write evidence the durable transcript proves for the turn in flight.
   *
   * The mirror is the one transcript every driver shares, so provenance no
   * longer depends on a driver publishing live part events or on its in-memory
   * transcript surviving a resume. Only settled mutating tool calls count, and
   * only from this turn's own window.
   */
  async transcriptWriteEvidence(
    projectId: string,
    threadId: string,
    projectPath: string
  ): Promise<Map<string, FileChangeSource[]>> {
    assertId(projectId)
    assertId(threadId)
    const checkpoint = await this.getActive(projectId, threadId)
    if (!checkpoint) return new Map()
    const rows = await this.queryRows<TranscriptEvidenceRow>(
      `SELECT parts FROM agent_messages
       WHERE thread_id = ? AND role = 'assistant' AND created_at >= ?
       ORDER BY created_at DESC, id DESC`,
      [threadId, checkpoint.before.createdAt],
      TRANSCRIPT_EVIDENCE_MESSAGE_LIMIT
    )
    return transcriptWriteEvidence(projectPath, rows)
  }

  /**
   * Stat-only project scan used to attribute shell-command mutations to their run window.
   * A window-open caller passes `reuseRecent` so several threads opening windows
   * around the same moment share one walk; a window-close caller never does.
   */
  fingerprint(
    projectId: string,
    projectPath: string,
    options: FingerprintOptions = {}
  ): Promise<ProjectFingerprint> {
    assertId(projectId)
    return this.tracker(projectId).fingerprint(projectPath, options)
  }

  /** Project-relative paths that changed between two fingerprints. */
  diffFingerprints(
    projectId: string,
    before: ProjectFingerprint,
    after: ProjectFingerprint
  ): string[] {
    assertId(projectId)
    return this.tracker(projectId).diffFingerprints(before, after)
  }

  /** Capture current checkpoint file states for tool-call journal candidates. */
  async captureToolPathStates(
    projectId: string,
    projectPath: string,
    paths: readonly string[]
  ): Promise<Map<string, CheckpointFile | null>> {
    assertId(projectId)
    return captureToolPathStates(this.tracker(projectId), projectPath, paths)
  }

  /**
   * Record one successful tool call's real file changes in the thread's turn
   * journal. This is the checkpoint tool's sole journal write path: the content
   * diff is measured around the call, and a no-op call records nothing.
   */
  async recordToolCallJournalChange(report: ToolJournalReport): Promise<string[]> {
    assertId(report.projectId)
    assertId(report.threadId)
    assertId(report.turnId)
    return recordToolCallJournalChange({
      tracker: this.tracker(report.projectId),
      active: await this.getActive(report.projectId, report.threadId),
      report
    })
  }

  /** Read this turn's journal entries, used by the settled checkpoint build. */
  async readTurnJournal(projectId: string, threadId: string, turnId: string) {
    assertId(projectId)
    assertId(threadId)
    assertId(turnId)
    return readTurnJournalEntries(projectId, threadId, turnId)
  }

  async completeTurn(
    projectId: string,
    threadId: string,
    turnId: string,
    projectPath: string,
    status: Extract<TurnCheckpointStatus, 'completed' | 'failed' | 'interrupted'>,
    failure?: string,
    changedPaths?: ReadonlySet<string>,
    options: TurnCompletionOptions = {},
    stopReason?: TurnCheckpointStopReason
  ): Promise<TurnCheckpoint> {
    return this.withBlobLock(projectId, async () => {
      const checkpoint = await this.get(projectId, threadId, turnId)
      if (!checkpoint) throw new Error(`Turn checkpoint not found: ${turnId}`)
      if (checkpoint.status !== 'active' && checkpoint.status !== 'interrupted') return checkpoint

      const tracker = this.tracker(projectId)
      const after = await tracker.snapshot(projectPath, {
        includeGitMetadata: checkpoint.before.git !== undefined
      })
      if (checkpoint.journalDriven) {
        const entries = await readTurnJournalEntries(projectId, threadId, turnId)
        const updated = await applyJournalTurnCompletion({
          checkpoint,
          after,
          entries,
          status,
          failure,
          stopReason,
          tracker
        })
        await this.save(updated)
        await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
          projectId,
          threadId
        ])
        return updated
      }
      const allChanges = tracker.calculateChanges(checkpoint.before, after)
      // Write evidence is parsed from a command that starts at the project root,
      // while a long-lived harness shell sits wherever its last `cd` left it. A
      // target that is not a change path is therefore mapped onto the single
      // change path it ends, which is what keeps a contested diff from dropping
      // the very files the turn wrote.
      const alignedEvidence = alignEvidencePaths(
        [
          ...(options.changeSources?.keys() ?? []),
          ...(options.evidencedPaths ?? []),
          ...(options.precisePaths ?? [])
        ],
        new Set(allChanges.map((change) => change.path))
      )
      const remappedEvidencePaths = (paths: ReadonlySet<string> | undefined): Set<string> =>
        new Set([...(paths ?? [])].flatMap((path) => alignedEvidence.get(path) ?? []))
      const changeSources = options.changeSources
        ? new Map(
            [...options.changeSources].flatMap(([path, sources]) => {
              const target = alignedEvidence.get(path)
              return target ? [[target, sources] as const] : []
            })
          )
        : undefined
      const foreign =
        allChanges.length > 0 ? await this.foreignClaimedPaths(checkpoint, options) : undefined
      // A turn another thread had in flight during this window makes the diff
      // ambiguous whether or not its process is still alive. The live
      // `active_turns` row is removed when a session dies without finishing,
      // and the files it wrote stay in the working tree: a read-only turn then
      // reported them as its own. The stored checkpoints keep the window, so
      // they are the durable record of who else was working here.
      const overlapping =
        options.contestedDiff || allChanges.length === 0
          ? undefined
          : await this.overlappingForeignThreadIds(
              projectId,
              threadId,
              checkpoint.before.createdAt,
              after.createdAt,
              options.ownThreadIds
            )
      const contestedDiff = options.contestedDiff === true || (overlapping?.length ?? 0) > 0
      const precisePaths = remappedEvidencePaths(options.precisePaths)
      const alignedEvidencedPaths = remappedEvidencePaths(options.evidencedPaths)
      const excludedPaths = options.excludedPaths
      // A path this turn recorded write evidence for. Window evidence counts: a
      // shell command that measured the file changing is this turn's own work.
      const claimedByThisTurn = (path: string): boolean =>
        (changeSources?.get(path)?.length ?? 0) > 0
      // Strongest first: another turn's file tool beats everything but this
      // turn's own precise claim. Then a foreign shell window, which only ever
      // proves the file moved while that command ran: it never outranks this
      // turn's own content evidence, because the write it saw may well be this
      // turn's. A borrowed path (neither turn proved it) needs this turn's
      // evidence to stay.
      const keepChange = (path: string): boolean => {
        if (excludedPaths?.has(path) ?? false) return false
        // A concurrent turn elsewhere in this project poisons the project-wide
        // diff: a path it wrote looks exactly like a path this turn wrote. Only
        // this turn's own evidence may claim a path in that state.
        if (contestedDiff && !claimedByThisTurn(path)) return false
        if (foreign === undefined) return true
        const precise = precisePaths.has(path)
        if (foreign.claimed.has(path) && !precise) return false
        if (foreign.window.has(path) && !precise && !claimedByThisTurn(path)) return false
        if (foreign.borrowed.has(path) && !claimedByThisTurn(path)) return false
        return true
      }
      // `undefined` preserves the project-wide snapshot behavior used by
      // recovery and direct checkpoint callers. A supplied empty set means the
      // owning turn reported no mutations and must record no workspace diff.
      const changes = changedPaths
        ? allChanges.filter((change) => changedPaths.has(change.path) && keepChange(change.path))
        : allChanges.filter((change) => keepChange(change.path))
      // A continued turn arrives holding what its stopped attempt already
      // recorded. Those files are this turn's work whether or not the diff can
      // still see them (a trimmed baseline, a concurrent turn contesting the
      // project, a completion that only accepts claimed paths), so they are
      // folded back in unless this completion explicitly excludes them.
      for (const inherited of checkpoint.changes) {
        if (changes.some((change) => change.path === inherited.path)) continue
        if (changedPaths && !changedPaths.has(inherited.path)) continue
        if (excludedPaths?.has(inherited.path) ?? false) continue
        changes.push(inherited)
      }
      // A path this turn's own tools wrote is this turn's work even when the
      // final snapshot diff does not list it. The whole-project diff comes from
      // two cached walks, and a file a tool just wrote can be missing from it
      // while another turn keeps the project contested; the turn then lost its
      // only real change and the card recorded nothing at all. Re-read each such
      // path and keep the change only when its content really differs from the
      // turn's own baseline, so a no-op write is never invented as a change.
      const rescued = new Set(changes.map((change) => change.path))
      // Only a recorded source is this turn's evidence. A path that sits in the
      // source map with no source at all is a bare shell window: the file moved
      // while the command ran, which is exactly what another turn writing here
      // looks like. Counting the bare key as proof let a contested diff rescue a
      // room full of another thread's files back onto a read-only turn's card.
      const evidencedPaths = alignedEvidencedPaths
      for (const [path, sources] of changeSources ?? new Map<string, FileChangeSource[]>()) {
        if (sources.length > 0) evidencedPaths.add(path)
      }
      if (Object.keys(checkpoint.before.files).length > 0) {
        let rescueCount = 0
        for (const path of evidencedPaths) {
          if (rescueCount >= MAX_EVIDENCE_RESCUES) break
          if (rescued.has(path)) continue
          if (excludedPaths?.has(path) ?? false) continue
          if (changedPaths && !changedPaths.has(path)) continue
          const beforeFile = checkpoint.before.files[path]
          const current = await tracker.capturePath(projectPath, path).catch(() => null)
          if (!current) continue
          if (beforeFile) {
            if (beforeFile.hash === current.hash) continue
            changes.push({ path, kind: 'modified', before: beforeFile, after: current })
          } else {
            changes.push({ path, kind: 'created', after: current })
          }
          rescued.add(path)
          rescueCount += 1
        }
      }
      // Scratch and build output are never the turn's work, however they reached
      // the diff: a file-change card that offers `.cio/tmp/report.txt` as a
      // change is noise the user has to clear by hand.
      for (let index = changes.length - 1; index >= 0; index -= 1) {
        const change = changes[index]
        if (change && isExcludedRelativePath(change.path)) changes.splice(index, 1)
      }
      // A turn whose real diff was entirely filtered away is the one case where
      // the file-changes card silently shows nothing. Record why, bounded, so a
      // missing card can be explained from the log instead of a reproduction.
      if (changes.length === 0 && allChanges.length > 0) {
        let claimedElsewhere = 0
        let windowedElsewhere = 0
        let borrowedElsewhere = 0
        let userOwned = 0
        let evidenced = 0
        const claimants = new Set<string>()
        for (const change of allChanges) {
          const path = change.path
          if (claimedByThisTurn(path)) evidenced += 1
          if (excludedPaths?.has(path) ?? false) userOwned += 1
          else if (foreign?.claimed.has(path) ?? false) claimedElsewhere += 1
          else if (foreign?.window.has(path) ?? false) windowedElsewhere += 1
          else if (foreign?.borrowed.has(path) ?? false) borrowedElsewhere += 1
          const claimant = options.foreignClaimants?.get(path)
          if (claimant) claimants.add(claimant)
        }
        Logger.info('Turn diff was filtered out of the file-changes card', {
          projectId,
          threadId,
          turnId: checkpoint.id,
          changed: allChanges.length,
          foreigned: claimedElsewhere,
          windowed: windowedElsewhere,
          borrowed: borrowedElsewhere,
          userOwned,
          contested: contestedDiff,
          overlapping: overlapping?.slice(0, 3),
          claimFiltered: changedPaths !== undefined,
          // A contested diff is claimable only through this turn's own write
          // evidence, so this count is the first thing to read when a real
          // change goes missing.
          evidenced,
          claimants: [...claimants].slice(0, 3),
          sample: allChanges.slice(0, 3).map((change) => change.path),
          // The paths the turn proved it wrote. Non-empty here with `evidenced`
          // at zero means completion was looking at the wrong diff.
          evidencedPaths: [...evidencedPaths].slice(0, 5)
        })
      }
      const lineStats = await calculateLineStats(tracker, changes)
      const contentUnavailable = new Set([
        ...(checkpoint.before.unavailableFiles ?? []),
        ...(after.unavailableFiles ?? []),
        ...lineStats.unavailablePaths
      ])
      const captureNotice = captureWarning(
        changes.filter((change) => contentUnavailable.has(change.path)).map((change) => change.path)
      )
      const joinedFailure = [failure, captureNotice].filter(Boolean).join(' ')
      const completionFailure = joinedFailure ? boundCheckpointFailure(joinedFailure) : ''
      const updated: TurnCheckpoint = {
        ...checkpoint,
        status,
        after,
        changes,
        ...(changeSources
          ? {
              // Store each command once, even when it changed thousands of files.
              toolSources: Object.fromEntries(
                changes.flatMap((change) =>
                  (changeSources.get(change.path) ?? []).map((source) => [
                    source.toolPartId,
                    source
                  ])
                )
              ),
              changeSourceRefs: Object.fromEntries(
                changes.map((change) => [
                  change.path,
                  (changeSources.get(change.path) ?? []).map((source) => ({
                    toolPartId: source.toolPartId,
                    verification: source.verification,
                    window: source.window
                  }))
                ])
              )
            }
          : {}),
        changeFilterApplied: changedPaths !== undefined || changes.length !== allChanges.length,
        lineStats: lineStats.stats,
        // The area grouping weighs each file's changed lines, so the same pass
        // that already measured them hands them to the worker.
        breakdown: await snapshotChangeBreakdown(
          changes.map((change) => ({
            path: change.path,
            additions: lineStats.stats[change.path]?.additions,
            deletions: lineStats.stats[change.path]?.deletions
          }))
        ),
        completedAt: Date.now(),
        ...(stopReason ? { stopReason } : {}),
        ...(completionFailure ? { failure: completionFailure } : {})
      }
      // A turn that filtered its whole project-wide diff away keeps both
      // snapshot maps. Trimming them to an empty change list is what left one
      // real two-file turn with nothing to explain or heal.
      await this.save(updated, changes.length === 0 && allChanges.length > 0)
      await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
        projectId,
        threadId
      ])
      return updated
    })
  }

  /**
   * Paths other threads touched while this turn ran, split by how well they can
   * be attributed. `claimed` holds paths another turn wrote with precise file-tool
   * evidence, `window` holds paths another turn's shell command only observed
   * changing, and `borrowed` holds paths another turn only swept into its
   * project-wide diff while a different turn was actually writing them.
   */
  async foreignClaimedPathsForLive(
    checkpoint: TurnCheckpoint,
    // A live claim can only be precise or windowed: another running turn's file
    // tool or its shell window. A borrowed path is a finished checkpoint's
    // project-wide diff, which only the durable scan below can find, so a live
    // caller is never asked for one.
    foreignLive: Pick<ForeignPaths, 'claimed' | 'window'>,
    ownThreadIds?: ReadonlySet<string>
  ): Promise<ForeignPaths> {
    const opts: TurnCompletionOptions = {
      foreignPrecisePaths: foreignLive.claimed,
      foreignWindowPaths: foreignLive.window,
      ownThreadIds
    }
    return this.foreignClaimedPaths(checkpoint, opts)
  }

  private async foreignClaimedPaths(
    checkpoint: TurnCheckpoint,
    options: TurnCompletionOptions
  ): Promise<ForeignPaths> {
    const claimed = new Map<string, number>()
    const window = new Map<string, number>()
    const borrowed = new Map<string, number>()
    const turnStart = checkpoint.before.createdAt
    // A live claim comes from a turn that is still running, so its presence is
    // the evidence and its first-claim time is not. Two long turns overlap: the
    // older one claimed a file before this turn started and rewrote it again
    // afterwards (a formatter run over that file), so no fresh claim timestamp
    // existed for the write that landed inside this window. Dropping the claim
    // for being older than turnStart credited that write to whichever turn
    // finished first, and a read-only answer card reported four files it never
    // touched. This turn's own precise claim still exempts its path in
    // completeTurn, so a shared edit stays on the card of the turn that made it.
    for (const [path, claimedAt] of options.foreignPrecisePaths ?? []) {
      claimed.set(path, claimedAt)
    }
    for (const [path, observedAt] of options.foreignWindowPaths ?? []) {
      window.set(path, observedAt)
    }
    // Extract only the fields the decision needs in SQL. Shipping full checkpoint
    // JSON blobs across the worker port just to read two fields crashed the
    // process on large projects and spiked memory on every turn completion.
    //
    // Read `changeSourceRefs`, never `changes`. A checkpoint's change list is a
    // project-wide diff, so it also carries files another turn was editing while
    // it ran: that turn recorded no evidence for those paths, it only swept them
    // in. Treating the list as a claim turned that mistake into a revocation,
    // because the turn that actually owned the files finished second and lost
    // every path to the first turn's borrow.
    const rows = await this.queryRows(
      `SELECT json_extract(tc.data, '$.threadId') AS tid,
              json_extract(tc.data, '$.completedAt') AS completed_at,
              je.key AS path,
              json_array_length(je.value) AS refs
       FROM turn_checkpoints tc, json_each(json_extract(tc.data, '$.changeSourceRefs')) je
       WHERE tc.project_id = ? AND tc.thread_id != ?
         AND json_extract(tc.data, '$.status') IN ('completed', 'failed', 'interrupted')
         AND json_extract(tc.data, '$.completedAt') >= ?`,
      [checkpoint.projectId, checkpoint.threadId, turnStart],
      FOREIGN_CHECKPOINT_SCAN_LIMIT
    )
    // Checkpoints written before per-path evidence existed only carry the diff.
    // Their paths are unattributable, so they count as borrowed rather than as
    // proof that the other thread wrote the file. A failed or interrupted turn
    // still wrote its files: its writes stay in the working tree, so its claims
    // must count exactly like a completed turn's.
    const legacyRows = await this.queryRows(
      `SELECT json_extract(tc.data, '$.threadId') AS tid,
              json_extract(tc.data, '$.completedAt') AS completed_at,
              json_extract(je.value, '$.path') AS path
       FROM turn_checkpoints tc, json_each(tc.data, '$.changes') je
       WHERE tc.project_id = ? AND tc.thread_id != ?
         AND json_extract(tc.data, '$.status') IN ('completed', 'failed', 'interrupted')
         AND json_extract(tc.data, '$.completedAt') >= ?
         AND json_type(tc.data, '$.changeSourceRefs') IS NULL`,
      [checkpoint.projectId, checkpoint.threadId, turnStart],
      FOREIGN_CHECKPOINT_SCAN_LIMIT
    )
    const own = options.ownThreadIds
    const record = (row: Record<string, unknown>, evidence: boolean): void => {
      const path = row['path']
      if (typeof path !== 'string') return
      // Worker sub-agent threads owned by this turn are part of this work:
      // their completions must not mark paths as foreign.
      if (own?.has(typeof row['tid'] === 'string' ? row['tid'] : '')) return
      const at = Number(row['completed_at'] ?? turnStart)
      if (evidence) {
        claimed.set(path, at)
        return
      }
      if (!claimed.has(path)) borrowed.set(path, at)
    }
    for (const row of rows) record(row, Number(row['refs'] ?? 0) > 0)
    for (const row of legacyRows) record(row, false)
    return { claimed, window, borrowed }
  }

  /**
   * Re-bind the active turn's source message to the latest user expression (a
   * steer). A steer extends the same native turn, so the single checkpoint's
   * diff still spans both the original prompt and every follow-up; pointing its
   * `sourceMessageId` at the steer lets renderers attach the file card to the
   * turn that actually produced the changes. No-op when no active turn exists.
   */
  async rebindActiveSource(
    projectId: string,
    threadId: string,
    sourceMessageId: string
  ): Promise<void> {
    assertId(projectId)
    assertId(threadId)
    assertId(sourceMessageId)
    const active = this.db.get<{ turn_id: string | null }>(
      'SELECT turn_id FROM active_turns WHERE project_id = ? AND thread_id = ?',
      projectId,
      threadId
    )
    if (!active?.turn_id) return
    const checkpoint = await this.get(projectId, threadId, active.turn_id)
    if (!checkpoint || checkpoint.status !== 'active') return
    if (checkpoint.sourceMessageId === sourceMessageId) return
    await this.save({ ...checkpoint, sourceMessageId })
  }

  /**
   * Threads in this project with a turn in flight, whoever owns it. A session
   * object can outlive its turn (another instance settled the checkpoint, or the
   * turn ended on a path that skipped the session cleanup), and a stale session
   * keeps claiming the paths of work that finished long ago. The durable
   * `active_turns` rows are the only trustworthy answer to "is this still
   * running", so callers reconcile live claims against them.
   */
  async activeTurnThreadIds(projectId: string): Promise<Set<string>> {
    assertId(projectId)
    // Callers reconcile live claims on the turn path (the live change summary
    // runs on every scanner tick), so this read stays on the maintenance worker
    // like the foreign-checkpoint scan beside it.
    const rows = await this.queryRows(
      'SELECT thread_id FROM active_turns WHERE project_id = ?',
      [projectId],
      ABANDONED_CHECKPOINT_SCAN_LIMIT
    )
    return new Set(
      rows.map((row) => row['thread_id']).filter((id): id is string => typeof id === 'string')
    )
  }

  /**
   * Other threads whose turn window overlapped this one, from the durable
   * checkpoints rather than the live table.
   *
   * `active_turns` only knows about processes that are still alive: a session
   * that died mid-turn leaves its files in the working tree and no live row,
   * so the next turn in the project swept them up as its own work. Only the
   * turns that never completed count here, and only while they are recent: a
   * turn that finished inside the window already claims its paths through the
   * foreign-checkpoint scan, and an abandoned row older than the window has
   * left its work in this turn's baseline rather than its diff.
   */
  private async overlappingForeignThreadIds(
    projectId: string,
    threadId: string,
    turnStart: number,
    turnEnd: number,
    ownThreadIds?: ReadonlySet<string>
  ): Promise<string[]> {
    const rows = await this.queryRows(
      `SELECT json_extract(data, '$.threadId') AS thread_id
         FROM turn_checkpoints
        WHERE project_id = ? AND thread_id != ?
          AND json_extract(data, '$.createdAt') <= ?
          AND json_extract(data, '$.completedAt') IS NULL
          AND json_extract(data, '$.createdAt') >= ?
        LIMIT ?`,
      [
        projectId,
        threadId,
        turnEnd,
        turnStart - ORPHANED_TURN_GRACE_MS,
        ABANDONED_CHECKPOINT_SCAN_LIMIT
      ],
      ABANDONED_CHECKPOINT_SCAN_LIMIT
    )
    const ids = new Set<string>()
    for (const row of rows) {
      const id = row['thread_id']
      if (typeof id !== 'string' || ownThreadIds?.has(id)) continue
      ids.add(id)
    }
    return [...ids]
  }

  /**
   * The process that recorded the thread's in-flight turn, or `null` when no
   * turn is in flight. `null` also covers a row written before `owner_pid`
   * existed, which no instance can claim as its own.
   */
  async activeTurnOwnerPid(projectId: string, threadId: string): Promise<number | null> {
    assertId(projectId)
    assertId(threadId)
    const active = this.db.get<{ owner_pid: number | null }>(
      'SELECT owner_pid FROM active_turns WHERE project_id = ? AND thread_id = ?',
      projectId,
      threadId
    )
    if (!active) return null
    const owner = Number(active.owner_pid)
    return Number.isInteger(owner) && owner > 0 ? owner : null
  }

  /**
   * Take ownership of an in-flight turn another process recorded, atomically.
   *
   * Restart recovery and a take-over pass can reconcile the same orphaned turn in
   * two instances at the same moment, and both would then resume one harness
   * session   spawning a second concurrent run that interleaves output and strips
   * the original run of its tools. The claim is a conditional write on the shared
   * ledger, so exactly one process can take a given orphaned turn: whoever's
   * expected owner still matches wins, and every other claimant is told `false`
   * and must leave the turn alone. Claiming a turn this process already owns is a
   * no-op that reports `true`.
   */
  async claimActiveTurnOwner(
    projectId: string,
    threadId: string,
    expectedOwnerPid: number
  ): Promise<boolean> {
    assertId(projectId)
    assertId(threadId)
    const outcome = this.db
      .prepare(
        'UPDATE active_turns SET owner_pid = ? WHERE project_id = ? AND thread_id = ? AND owner_pid = ?'
      )
      .run(process.pid, projectId, threadId, expectedOwnerPid)
    return outcome.changes === 1
  }

  async markActiveInterrupted(projectId: string, threadId: string): Promise<TurnCheckpoint | null> {
    const active = this.db.get<{ turn_id: string | null }>(
      'SELECT turn_id FROM active_turns WHERE project_id = ? AND thread_id = ?',
      projectId,
      threadId
    )
    if (!active?.turn_id) return null
    const checkpoint = await this.get(projectId, threadId, active.turn_id)
    if (!checkpoint || checkpoint.status !== 'active') return checkpoint
    const interruption = `${APP_NAME} stopped before the harness reported completion.`
    try {
      return await this.completeTurn(
        projectId,
        threadId,
        checkpoint.id,
        checkpoint.before.projectRoot,
        'interrupted',
        interruption,
        undefined,
        {},
        'crash'
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const updated: TurnCheckpoint = {
        ...checkpoint,
        status: 'interrupted',
        stopReason: 'crash',
        failure: boundCheckpointFailure(`${interruption} Change capture failed: ${detail}`)
      }
      await this.save(updated)
      await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
        projectId,
        threadId
      ])
      return updated
    }
  }

  /**
   * Finalize the active turn as a deliberate user stop.
   *
   * A Stop is exactly the case where the harness may never report a terminal
   * settle: the abort tears the session down, and a turn this process adopted
   * from a departed instance has no harness here at all. Without this the
   * `active_turns` ledger row and its `active` checkpoint outlive the stop, and
   * every surface that reads the ledger keeps claiming work that no process is
   * doing   the thread says working while the thread, its workers and its
   * Assignment are all stopped. Distinct from `markActiveInterrupted`, which
   * words a crash: this one is expected, so the file-changes card stays neutral.
   */
  async markActiveUserStopped(projectId: string, threadId: string): Promise<TurnCheckpoint | null> {
    // A Stop is an interaction path, so the ledger probe reads on the
    // maintenance worker like every other read this file makes on the turn path.
    const rows = await this.queryRows<{ turn_id: string | null }>(
      'SELECT turn_id FROM active_turns WHERE project_id = ? AND thread_id = ?',
      [projectId, threadId],
      1
    )
    const active = rows[0]
    if (!active?.turn_id) return null
    const checkpoint = await this.get(projectId, threadId, active.turn_id)
    if (!checkpoint || checkpoint.status !== 'active') {
      // The turn already settled but its ledger row survived; a stop still has
      // to release the row, because the row is what other surfaces read.
      if (checkpoint) {
        await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
          projectId,
          threadId
        ])
      }
      return checkpoint
    }
    try {
      return await this.completeTurn(
        projectId,
        threadId,
        checkpoint.id,
        checkpoint.before.projectRoot,
        'interrupted',
        USER_STOPPED_TURN_MESSAGE,
        undefined,
        {},
        'user-stop'
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const updated: TurnCheckpoint = {
        ...checkpoint,
        status: 'interrupted',
        stopReason: 'user-stop',
        failure: boundCheckpointFailure(
          `${USER_STOPPED_TURN_MESSAGE} Change capture failed: ${detail}`
        )
      }
      await this.save(updated)
      await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
        projectId,
        threadId
      ])
      return updated
    }
  }

  /**
   * Finalize the active turn as a clean stop after a deliberate app close.
   *
   * The harness was still working when the user quit, so the turn has no
   * terminal answer. Distinct from `markActiveInterrupted`: the same on-disk
   * diff is kept, but the wording is plain and `stopReason` is `app-closed`, so a
   * file-changes card reports an expected stop rather than a crash the user
   * never had.
   */
  async markActiveStopped(projectId: string, threadId: string): Promise<TurnCheckpoint | null> {
    const active = this.db.get<{ turn_id: string | null }>(
      'SELECT turn_id FROM active_turns WHERE project_id = ? AND thread_id = ?',
      projectId,
      threadId
    )
    if (!active?.turn_id) return null
    const checkpoint = await this.get(projectId, threadId, active.turn_id)
    if (!checkpoint || checkpoint.status !== 'active') return checkpoint
    try {
      return await this.completeTurn(
        projectId,
        threadId,
        checkpoint.id,
        checkpoint.before.projectRoot,
        'interrupted',
        APP_CLOSED_TURN_MESSAGE,
        undefined,
        {},
        'app-closed'
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const updated: TurnCheckpoint = {
        ...checkpoint,
        status: 'interrupted',
        stopReason: 'app-closed',
        failure: boundCheckpointFailure(
          `${APP_CLOSED_TURN_MESSAGE} Change capture failed: ${detail}`
        )
      }
      await this.save(updated)
      await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
        projectId,
        threadId
      ])
      return updated
    }
  }

  /**
   * Settle checkpoints that no process can ever finalize: still marked
   * `active`, old enough that no in-flight turn is starting, and recorded by a
   * process that is gone (`active_turns` has no row, or its owner pid is absent
   * or no longer a live instance). Every other finalization path walks the
   * ledger or a recoverable thread status, so such a row used to stay `active`
   * forever: the renderer treats it as in flight and never draws its
   * file-changes card, restart recovery cannot see it, and nothing else can
   * finish it.
   *
   * The row is settled as an interrupted turn holding the state it already
   * recorded. Nothing is snapshotted now, because the workspace has moved on and
   * a diff taken today would attribute other turns' work to this turn, and
   * `completedAt` stays at the turn's own start so the settled row can never
   * claim an assistant message's card window.
   */
  async settleAbandonedActiveCheckpoints(
    options: {
      /** Whether a process with this pid is a live instance that may still own the turn. */
      isOwnerAlive?: (pid: number) => boolean
      minAgeMs?: number
      maxRows?: number
    } = {}
  ): Promise<number> {
    const cutoff = Date.now() - (options.minAgeMs ?? ABANDONED_CHECKPOINT_MIN_AGE_MS)
    const maxRows = options.maxRows ?? ABANDONED_CHECKPOINT_SETTLE_LIMIT
    const rows = await this.queryRows(
      `SELECT tc.turn_id AS turn_id, at.owner_pid AS owner_pid
         FROM turn_checkpoints tc
         LEFT JOIN active_turns at ON at.turn_id = tc.turn_id
        WHERE json_extract(tc.data, '$.status') = 'active'
          AND json_extract(tc.data, '$.createdAt') <= ?
        ORDER BY json_extract(tc.data, '$.createdAt') ASC
        LIMIT ?`,
      [cutoff, ABANDONED_CHECKPOINT_SCAN_LIMIT],
      ABANDONED_CHECKPOINT_SCAN_LIMIT
    )
    let settled = 0
    for (const row of rows) {
      if (settled >= maxRows) break
      const turnId = row['turn_id']
      if (typeof turnId !== 'string') continue
      const ownerPid = Number(row['owner_pid'])
      if (Number.isInteger(ownerPid) && ownerPid > 0) {
        if (ownerPid === process.pid) continue
        if (options.isOwnerAlive?.(ownerPid) === true) continue
      }
      try {
        await this.writeRow(
          `UPDATE turn_checkpoints
              SET data = json_set(data,
                    '$.status', 'interrupted',
                    '$.completedAt', json_extract(data, '$.createdAt'),
                    '$.stopReason', 'crash',
                    '$.failure', json_quote(?))
            WHERE turn_id = ? AND json_extract(data, '$.status') = 'active'`,
          [ABANDONED_CHECKPOINT_MESSAGE, turnId]
        )
        settled += 1
      } catch (error) {
        Logger.error('Abandoned checkpoint settlement failed (non-fatal):', error)
        continue
      }
      // A settled row rewrites its stored snapshots, so a long backlog must
      // never hold the main process: yield between rows.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return settled
  }

  /**
   * Finalize the active turn as completed when restart recovery finds that the
   * harness demonstrably produced a terminal answer before the app stopped.
   * Distinct from `markActiveInterrupted`: no interruption failure text and no
   * premature partial snapshot   the full `before` → current disk diff is kept.
   */
  async markActiveCompleted(projectId: string, threadId: string): Promise<TurnCheckpoint | null> {
    const active = this.db.get<{ turn_id: string | null }>(
      'SELECT turn_id FROM active_turns WHERE project_id = ? AND thread_id = ?',
      projectId,
      threadId
    )
    if (!active?.turn_id) return null
    const checkpoint = await this.get(projectId, threadId, active.turn_id)
    if (!checkpoint || checkpoint.status !== 'active') return checkpoint
    try {
      return await this.completeTurn(
        projectId,
        threadId,
        checkpoint.id,
        checkpoint.before.projectRoot,
        'completed'
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const updated: TurnCheckpoint = {
        ...checkpoint,
        status: 'completed',
        failure: boundCheckpointFailure(
          `Change capture failed while finalizing a completed turn: ${detail}`
        )
      }
      await this.save(updated)
      await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
        projectId,
        threadId
      ])
      return updated
    }
  }

  /** Downgrade a captured checkpoint when post-turn contract validation fails. */
  async markFailed(
    projectId: string,
    threadId: string,
    turnId: string,
    failure: string
  ): Promise<TurnCheckpoint> {
    const checkpoint = await this.get(projectId, threadId, turnId)
    if (!checkpoint) throw new Error(`Turn checkpoint not found: ${turnId}`)
    const updated: TurnCheckpoint = {
      ...checkpoint,
      status: 'failed',
      failure: boundCheckpointFailure(failure),
      completedAt: checkpoint.completedAt ?? Date.now()
    }
    await this.save(updated)
    await this.writeRow('DELETE FROM active_turns WHERE project_id = ? AND thread_id = ?', [
      projectId,
      threadId
    ])
    return updated
  }

  async list(projectId: string, threadId: string): Promise<TurnCheckpoint[]> {
    assertId(projectId)
    assertId(threadId)
    const rows = await this.queryRows(
      'SELECT data FROM turn_checkpoints WHERE project_id = ? AND thread_id = ? ORDER BY created_at DESC',
      [projectId, threadId],
      10_000
    )
    return rows.map((row) =>
      repairCheckpointChanges(JSON.parse(String(row['data'])) as TurnCheckpoint)
    )
  }

  /** Host bridge for the one-time maintenance passes. */
  private maintenanceHost(): CheckpointMaintenanceHost {
    return {
      get: (projectId, threadId, turnId) => this.get(projectId, threadId, turnId),
      save: (checkpoint) => this.save(checkpoint),
      saveTrimmed: (checkpoint) => this.writeCheckpoint(checkpoint),
      tracker: (projectId) => this.tracker(projectId),
      queryRows: (sql, params, maxRows) =>
        this.queryRows(sql, params, maxRows, { lane: 'background' }),
      queryRowsStrict: async (sql, params, maxRows) => {
        const result = await this.db.queryViaWorker(sql, params, maxRows, {
          allowPrimaryFallback: false,
          // A maintenance pass scans the whole project and nobody is waiting on
          // it, so it must never sit in the queue ahead of a click's read.
          lane: 'background'
        })
        if (!result.ok) throw new Error(result.error ?? 'checkpoint read failed')
        return (result.rows ?? []) as Record<string, unknown>[]
      },
      withBlobLock: (projectId, operation) => this.withBlobLock(projectId, operation)
    }
  }

  async repairTruncatedLineStats(): Promise<number> {
    return repairTruncatedLineStats(this.maintenanceHost())
  }

  /**
   * Drop whole-project file maps from a thread's older checkpoints, which is what
   * keeps the checkpoint table from bloating the database into unresponsiveness.
   */
  async trimHistoricalCheckpointMaps(): Promise<number> {
    return trimHistoricalCheckpointMaps(this.maintenanceHost())
  }

  async repairMisattributedInternalCheckpoints(): Promise<number> {
    return repairMisattributedInternalCheckpoints(this.maintenanceHost())
  }

  /** Clear cards that only hold another turn's abandoned work. */
  async dropUnprovenOverlappingChanges(): Promise<number> {
    return dropUnprovenOverlappingChanges(this.maintenanceHost())
  }

  /** Drop scratch and build-output paths a card should never have listed. */
  async dropExcludedPathChanges(): Promise<number> {
    return dropExcludedPathChanges(this.maintenanceHost())
  }

  /** Restore the real files of turns whose contested diff was filtered away
   *  while their write evidence was mis-parsed, so an empty card becomes true. */
  async repairEvidenceDroppedCheckpoints(): Promise<number> {
    return repairEvidenceDroppedCheckpoints(this.maintenanceHost())
  }

  /** Fill in the tool sources of cards whose transcript landed after the turn. */
  async backfillChangeProvenance(): Promise<number> {
    return backfillChangeProvenance(this.maintenanceHost())
  }

  /** Re-open a recently completed checkpoint so late tool claims   edits that
   *  landed after the engine settled the turn (e.g. a harness reported a
   *  usage-reset settle while the model was still working)   are captured in
   *  the same turn's card instead of falling outside every checkpoint. The
   *  reopened turn resumes with its recorded changes and is re-completed by
   *  the next idle finalization. Returns null when no terminal checkpoint is
   *  recent enough to be safely reopened. */
  async reopenTurn(
    projectId: string,
    threadId: string,
    maxAgeMs: number
  ): Promise<TurnCheckpoint | null> {
    assertId(projectId)
    assertId(threadId)
    return this.withBlobLock(projectId, async () => {
      const rows = await this.queryRows(
        `SELECT turn_id, data FROM turn_checkpoints
         WHERE project_id = ? AND thread_id = ?
           AND json_extract(data, '$.status') IN ('completed', 'failed')
           AND json_extract(data, '$.completedAt') >= ?
         ORDER BY json_extract(data, '$.completedAt') DESC`,
        [projectId, threadId, Date.now() - maxAgeMs],
        1
      )
      const row = rows[0]
      if (!row) return null
      const turnId = String(row['turn_id'])
      const checkpoint = JSON.parse(String(row['data'])) as TurnCheckpoint
      const reopened: TurnCheckpoint = { ...checkpoint, status: 'active' }
      delete reopened.completedAt
      await this.save(reopened)
      await this.writeRow(
        'INSERT OR REPLACE INTO active_turns(project_id, thread_id, turn_id, owner_pid) VALUES(?, ?, ?, ?)',
        [projectId, threadId, turnId, process.pid]
      )
      return reopened
    })
  }

  /**
   * Remove project checkpoint blobs that no remaining thread references.
   *
   * Coalesced, because the scan behind it reads every checkpoint of the project
   * (measuring 3-4.5 s on a busy project) and it is triggered by thread cleanup,
   * which arrives in bursts: nine working threads settling and being trimmed
   * asked for the same full scan again and again, and every click's own read
   * queued behind it on the single database worker. A prune already running is
   * joined, and a project pruned within the last minute is left alone — a blob
   * that no thread references stays unreferenced for the next sweep, so nothing
   * is lost by waiting.
   */
  async pruneUnusedBlobs(projectId: string): Promise<number> {
    const running = this.blobPruneRuns.get(projectId)
    if (running) return running
    const lastRun = this.blobPrunedAt.get(projectId)
    if (lastRun !== undefined && Date.now() - lastRun < BLOB_PRUNE_COALESCE_MS) return 0
    const run = pruneUnusedBlobs(this.maintenanceHost(), projectId)
      .then((deleted) => {
        this.blobPrunedAt.set(projectId, Date.now())
        return deleted
      })
      .finally(() => {
        this.blobPruneRuns.delete(projectId)
      })
    this.blobPruneRuns.set(projectId, run)
    return run
  }

  /**
   * Summaries of a thread's newest turn checkpoints, newest first.
   *
   * `limit` is the newest window to decode, not a page: the rows embed two
   * whole-project snapshots each, so decoding them and recomputing the diff of a
   * turn that stored none is the expensive half of this read. The caller names
   * the window it can actually use (the transcript holds N messages, so at most
   * N turns are on screen); the worker decodes exactly that many and hands back
   * only the summaries. The default is wide enough that a caller which does not
   * know still gets every checkpoint its transcript can show.
   */
  async listSummaries(
    projectId: string,
    threadId: string,
    limit?: number
  ): Promise<TurnCheckpointSummary[]> {
    assertId(projectId)
    assertId(threadId)
    // This read runs once per thread open and it is the most expensive read an
    // open performs: each row carries the checkpoint's whole `data` blob, which
    // is a project-wide diff. Measuring it here names that cost instead of
    // leaving it inside `ipc:checkpoint:list` with nothing to attribute it to.
    const span = perfSpan('checkpoint.list', { projectId, threadId })
    const requested =
      typeof limit === 'number' && Number.isFinite(limit) ? limit : CHECKPOINT_LIST_DEFAULT_ROWS
    const rows = Math.min(CHECKPOINT_LIST_MAX_ROWS, Math.max(1, Math.floor(requested)))
    // The maintenance worker does the decode and the diff; the local path below
    // is for a database without a worker (in-memory tests) or one that just
    // failed.
    const viaWorker = await this.db
      .queryCheckpointSummariesViaWorker(
        'SELECT data FROM turn_checkpoints WHERE project_id = ? AND thread_id = ? ORDER BY created_at DESC',
        [projectId, threadId],
        rows
      )
      .catch(() => null)
    if (viaWorker?.ok) {
      if (viaWorker.failed.length > 0) {
        Logger.error('Turn checkpoints that could not be decoded were left out of the list', {
          projectId,
          threadId,
          turnIds: viaWorker.failed
        })
      }
      span.end('ok', { rows: rows, returned: viaWorker.summaries.length, via: 'worker' })
      return viaWorker.summaries
    }
    const fallback = (await this.list(projectId, threadId)).slice(0, rows)
    span.end('ok', { rows: rows, returned: fallback.length, via: 'primary' })
    return fallback.map((checkpoint) => toTurnCheckpointSummary(checkpoint))
  }

  /**
   * Close the active checkpoints of one thread that no turn owns any more.
   *
   * A checkpoint and its `active_turns` row are written together at turn start,
   * so a checkpoint still marked `active` while no row names its turn is a run
   * nothing can ever finalize: the next turn took the ledger slot, a stale
   * driver registration swallowed the terminal idle, or a late-claim reopen
   * never saw another claim. Until it is settled the renderer hides the turn's
   * file card (a card is only honest once the turn is over) and a sibling
   * instance keeps reading the thread as work in progress.
   *
   * The diff is deliberately not recomputed: the working tree has moved on since
   * that turn ran, so a fresh `before` → now comparison would charge later turns'
   * edits to it. The changes recorded live during the run are kept as they are,
   * and the stop is reported as `app-closed` because the app simply stopped
   * tracking the turn rather than the provider failing it.
   */
  async settleOrphanedThreadCheckpoints(projectId: string, threadId: string): Promise<number> {
    assertId(projectId)
    assertId(threadId)
    const cutoff = Date.now() - ORPHANED_CHECKPOINT_MIN_AGE_MS
    const rows = await this.queryRows(
      `SELECT tc.turn_id AS turn_id
         FROM turn_checkpoints tc
        WHERE tc.project_id = ? AND tc.thread_id = ?
          AND json_extract(tc.data, '$.status') = 'active'
          AND json_extract(tc.data, '$.createdAt') <= ?
          AND NOT EXISTS (SELECT 1 FROM active_turns at WHERE at.turn_id = tc.turn_id)
        ORDER BY json_extract(tc.data, '$.createdAt') ASC`,
      [projectId, threadId, cutoff],
      ORPHANED_CHECKPOINT_SETTLE_LIMIT
    )
    let settled = 0
    for (const row of rows) {
      const turnId = row['turn_id']
      if (typeof turnId !== 'string') continue
      try {
        await this.writeRow(
          `UPDATE turn_checkpoints
              SET data = json_set(data,
                    '$.status', 'interrupted',
                    '$.completedAt', json_extract(data, '$.createdAt'),
                    '$.stopReason', 'app-closed',
                    '$.failure', json_quote(?))
            WHERE turn_id = ? AND json_extract(data, '$.status') = 'active'`,
          [ORPHANED_CHECKPOINT_MESSAGE, turnId]
        )
        settled += 1
      } catch (error) {
        Logger.error('Orphaned checkpoint settlement failed (non-fatal):', error)
        continue
      }
      // A settled row rewrites its stored snapshots, so one pass must never
      // hold the main process: yield between rows.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    return settled
  }

  /**
   * The newest finished turn's summary, or null.
   *
   * A single-row read for readers that only need to know what the last turn
   * changed (the Changes rail indicator), so they never pay for the whole
   * per-thread history the Changes panel itself reads.
   */
  async latestSummary(projectId: string, threadId: string): Promise<TurnCheckpointSummary | null> {
    assertId(projectId)
    assertId(threadId)
    const latestSql = `SELECT data FROM turn_checkpoints
       WHERE project_id = ? AND thread_id = ?
         AND json_extract(data, '$.status') != 'active'
       ORDER BY created_at DESC LIMIT 1`
    const viaWorker = await this.db
      .queryCheckpointSummariesViaWorker(latestSql, [projectId, threadId], 1)
      .catch(() => null)
    if (viaWorker?.ok) {
      const newest = viaWorker.summaries[0] ?? null
      if (!newest) return null
      return (await this.foldStoppedAttempts(projectId, threadId, [newest]))[0] ?? newest
    }
    const rows = await this.queryRows(latestSql, [projectId, threadId], 1)
    const row = rows[0]
    if (!row) return null
    return toTurnCheckpointSummary(
      repairCheckpointChanges(JSON.parse(String(row['data'])) as TurnCheckpoint)
    )
  }

  /**
   * Hand a retried turn's stopped attempts to the attempt that finished it, so
   * the Changes rail counts the same files the turn's card lists.
   *
   * A single-row read cannot see the attempt that failed before it, so this
   * only when the newest turn has a prompt to look up  reads that prompt's
   * stopped attempts and lets `summarizeCheckpointRows` fold them. One extra
   * bounded worker read, on the same rows the list itself reads.
   */
  private async foldStoppedAttempts(
    projectId: string,
    threadId: string,
    summaries: TurnCheckpointSummary[]
  ): Promise<TurnCheckpointSummary[]> {
    const prompts = summaries
      .filter((summary) => summary.status === 'completed' && summary.sourceMessageId)
      .map((summary) => summary.sourceMessageId)
    if (prompts.length === 0) return summaries
    const rows = await this.db
      .queryCheckpointSummariesViaWorker(
        `SELECT data FROM turn_checkpoints
          WHERE project_id = ? AND thread_id = ?
            AND json_extract(data, '$.sourceMessageId') = ?
            AND json_extract(data, '$.status') IN ('failed', 'interrupted', 'completed')
          ORDER BY created_at DESC`,
        [projectId, threadId, prompts[0]],
        FOLDED_ATTEMPT_MAX_ROWS
      )
      .catch(() => null)
    if (!rows?.ok) return summaries
    const folded = rows.summaries.find((summary) => summary.id === summaries[0]?.id)
    return folded ? [folded, ...summaries.slice(1)] : summaries
  }

  async getFileDiff(
    projectId: string,
    threadId: string,
    turnId: string,
    path: string
  ): Promise<TurnCheckpointFileDiff> {
    const checkpoint = await this.get(projectId, threadId, turnId)
    if (!checkpoint) throw new Error(`Turn checkpoint not found: ${turnId}`)
    const change = checkpoint.changes.find((candidate) => candidate.path === path)
    if (!change) {
      // Stale renderer state (or a change filtered out at completion) can
      // request a path this checkpoint never recorded. Serve the live diff
      // for it instead of throwing so a hover popover degrades gracefully.
      return this.getLiveFileDiff(projectId, threadId, turnId, path)
    }
    const binary = change.before?.binary ?? change.after?.binary ?? false
    if (binary) {
      return { path, kind: change.kind, binary: true, truncated: false }
    }
    const tracker = this.tracker(projectId)
    const before = change.before ? await tracker.readBlob(change.before.hash) : null
    const after = change.after ? await tracker.readBlob(change.after.hash) : null
    // A recorded change whose content blob is gone can never be shown as a diff.
    // Reporting the path and kind without fabricating the missing side keeps the
    // reader honest and the hover popover working instead of failing the read.
    if ((change.before && !before) || (change.after && !after)) {
      return { path, kind: change.kind, binary: false, truncated: false, contentUnavailable: true }
    }
    const window = decodeDiffWindow(before, after, MAX_DIFF_WINDOW_BYTES, DIFF_WINDOW_CONTEXT_BYTES)
    return {
      path,
      kind: change.kind,
      binary: false,
      ...window
    }
  }

  async get(projectId: string, threadId: string, turnId: string): Promise<TurnCheckpoint | null> {
    assertId(projectId)
    assertId(threadId)
    assertId(turnId)
    const rows = await this.queryRows(
      'SELECT data FROM turn_checkpoints WHERE turn_id = ?',
      [turnId],
      2
    )
    const row = rows[0]
    return row ? repairCheckpointChanges(JSON.parse(String(row['data'])) as TurnCheckpoint) : null
  }

  /** The thread's most recently completed checkpoint, if any. Internal
   *  continuation prompts (search nudges, mermaid repairs, incomplete-turn
   *  retries) start a new turn after the previous one completed; they inherit
   *  this checkpoint's attribution so the resulting file-changes card reports
   *  against the user's original message instead of the hidden prompt text. */
  async getLatestCompleted(projectId: string, threadId: string): Promise<TurnCheckpoint | null> {
    assertId(projectId)
    assertId(threadId)
    const rows = await this.queryRows(
      `SELECT data FROM turn_checkpoints
       WHERE project_id = ? AND thread_id = ? AND json_extract(data, '$.status') != 'active'
       ORDER BY json_extract(data, '$.createdAt') DESC`,
      [projectId, threadId],
      1
    )
    const row = rows[0]
    return row ? repairCheckpointChanges(JSON.parse(String(row['data'])) as TurnCheckpoint) : null
  }

  /** The thread's in-flight checkpoint, if a turn is currently running. */
  async getActive(projectId: string, threadId: string): Promise<TurnCheckpoint | null> {
    assertId(projectId)
    assertId(threadId)
    const active = this.db.get<{ turn_id: string | null }>(
      'SELECT turn_id FROM active_turns WHERE project_id = ? AND thread_id = ?',
      projectId,
      threadId
    )
    if (!active?.turn_id) return null
    const checkpoint = await this.get(projectId, threadId, active.turn_id)
    return checkpoint && checkpoint.status === 'active' ? checkpoint : null
  }

  /**
   * Diff one file of the in-flight turn: `before` comes from the checkpoint's
   * opening snapshot blob, `after` is read straight from disk. Nothing is
   * persisted mid-turn, so this complements `getFileDiff`, which only serves
   * changes recorded at completion.
   */
  async getLiveFileDiff(
    projectId: string,
    threadId: string,
    turnId: string,
    path: string
  ): Promise<TurnCheckpointFileDiff> {
    const checkpoint = await this.get(projectId, threadId, turnId)
    if (!checkpoint) throw new Error(`Turn checkpoint not found: ${turnId}`)
    if (checkpoint.status !== 'active') {
      throw new Error(`Turn checkpoint is no longer active: ${turnId}`)
    }
    // Unlike persisted diffs (which only serve recorded change paths), a live
    // turn legitimately creates files absent from its opening snapshot   so
    // membership is enforced as containment within the project root instead.
    const root = resolve(checkpoint.before.projectRoot)
    const absolutePath = resolve(join(root, path))
    if (absolutePath !== root && !absolutePath.startsWith(root + sep)) {
      throw new Error(`Path is outside this checkpoint's project: ${path}`)
    }
    const beforeFile = checkpoint.before.files[path]
    const tracker = this.tracker(projectId)
    const before = beforeFile ? await tracker.readBlob(beforeFile.hash) : null
    let after: Uint8Array | null = null
    try {
      after = await readFile(absolutePath)
    } catch (error) {
      if (!isMissing(error)) throw error
    }
    // Same honest degradation as the persisted diff: report the path and kind
    // when the baseline content is gone instead of failing the whole read.
    if (beforeFile && !before) {
      return {
        path,
        kind: after ? 'modified' : 'deleted',
        binary: false,
        truncated: false,
        contentUnavailable: true
      }
    }
    if (after !== null && isBinary(after)) {
      return { path, kind: beforeFile ? 'modified' : 'created', binary: true, truncated: false }
    }
    const window = decodeDiffWindow(before, after, MAX_DIFF_WINDOW_BYTES, DIFF_WINDOW_CONTEXT_BYTES)
    return {
      path,
      kind: beforeFile ? (after ? 'modified' : 'deleted') : 'created',
      binary: false,
      ...window
    }
  }

  async rollback(projectId: string, threadId: string, turnId: string): Promise<TurnCheckpoint> {
    const checkpoint = await this.get(projectId, threadId, turnId)
    if (!checkpoint) throw new Error(`Turn checkpoint not found: ${turnId}`)
    if (checkpoint.status === 'rolled_back') return checkpoint
    if (checkpoint.changes.length === 0) return checkpoint
    return this.rollbackPaths(
      projectId,
      threadId,
      turnId,
      checkpoint.changes.map((change) => change.path)
    )
  }

  async rollbackPaths(
    projectId: string,
    threadId: string,
    turnId: string,
    paths: string[]
  ): Promise<TurnCheckpoint> {
    const checkpoint = await this.get(projectId, threadId, turnId)
    if (!checkpoint) throw new Error(`Turn checkpoint not found: ${turnId}`)
    if (!checkpoint.after) throw new Error('Checkpoint has no completed after-state')
    const selected = new Set(paths)
    if (selected.size === 0) throw new Error('Select at least one checkpoint path to restore')
    const recordedPaths = new Set(checkpoint.changes.map((change) => change.path))
    for (const path of selected) {
      if (!recordedPaths.has(path)) throw new Error(`Path is not part of this checkpoint: ${path}`)
    }

    const tracker = this.tracker(projectId)
    const current = await tracker.snapshot(checkpoint.before.projectRoot, {
      includeGitMetadata: checkpoint.before.git !== undefined
    })
    for (const path of selected) {
      const expected = checkpoint.after.files[path]
      const actual = current.files[path]
      if (expected?.hash !== actual?.hash) {
        throw new Error(
          `Refusing to restore ${path}: it changed after this checkpoint was captured`
        )
      }
    }
    await tracker.restoreBefore(checkpoint.before, current, selected)
    const rolledBackPaths = [
      ...new Set([...(checkpoint.rolledBackPaths ?? []), ...selected])
    ].sort()
    const fullyRolledBack = checkpoint.changes.every((change) =>
      rolledBackPaths.includes(change.path)
    )
    const updated: TurnCheckpoint = {
      ...checkpoint,
      status: fullyRolledBack ? 'rolled_back' : checkpoint.status,
      rolledBackAt: Date.now(),
      rolledBackPaths
    }
    await this.save(updated)
    return updated
  }

  /** Re-applies the captured `after`-state for previously undone paths, so a
   *  rolled-back turn (or selection) can be redone from its snapshot. Only
   *  paths recorded in `rolledBackPaths` may be redone, and only when the
   *  working tree still matches the checkpoint's `before`-state for them. */
  async redoPaths(
    projectId: string,
    threadId: string,
    turnId: string,
    paths: string[]
  ): Promise<TurnCheckpoint> {
    const checkpoint = await this.get(projectId, threadId, turnId)
    if (!checkpoint) throw new Error(`Turn checkpoint not found: ${turnId}`)
    if (!checkpoint.after) throw new Error('Checkpoint has no completed after-state')
    const selected = new Set(paths)
    if (selected.size === 0) throw new Error('Select at least one checkpoint path to redo')
    const recordedPaths = new Set(checkpoint.changes.map((change) => change.path))
    const rolledBackPaths = new Set(checkpoint.rolledBackPaths ?? [])
    for (const path of selected) {
      if (!recordedPaths.has(path)) throw new Error(`Path is not part of this checkpoint: ${path}`)
      if (!rolledBackPaths.has(path)) throw new Error(`Path has not been undone: ${path}`)
    }

    const tracker = this.tracker(projectId)
    const current = await tracker.snapshot(checkpoint.before.projectRoot, {
      includeGitMetadata: checkpoint.before.git !== undefined
    })
    for (const path of selected) {
      const expected = checkpoint.before.files[path]
      const actual = current.files[path]
      if (expected?.hash !== actual?.hash) {
        throw new Error(`Refusing to redo ${path}: it changed after it was undone`)
      }
    }
    await tracker.restoreAfter(checkpoint.before, checkpoint.after, selected)
    const remainingRolledBack = [...rolledBackPaths].filter((path) => !selected.has(path))
    const updated: TurnCheckpoint = {
      ...checkpoint,
      status: remainingRolledBack.length === 0 ? 'completed' : 'rolled_back',
      rolledBackPaths: remainingRolledBack
    }
    await this.save(updated)
    return updated
  }

  private async save(checkpoint: TurnCheckpoint, keepProjectMaps = false): Promise<void> {
    await this.writeCheckpoint(this.compactCheckpoint(checkpoint, keepProjectMaps))
  }

  /** Write one checkpoint row exactly as given. The caller owns compaction. */
  private async writeCheckpoint(stored: TurnCheckpoint): Promise<void> {
    await this.writeRow(
      'INSERT OR REPLACE INTO turn_checkpoints(turn_id, project_id, thread_id, data, created_at) VALUES(?, ?, ?, ?, ?)',
      [stored.id, stored.projectId, stored.threadId, JSON.stringify(stored), stored.createdAt]
    )
  }

  /**
   * Prune the project-wide `before`/`after` file maps down to the changed
   * paths. The full maps duplicate the per-change snapshots and dominate the
   * row size (each entry is a tracked repo file), so a finished checkpoint only
   * retains what rollback, summaries, diffs, and blob pruning actually need.
   * Unfiltered empty checkpoints keep their maps for legacy recovery. A
   * filtered empty checkpoint normally drops them, because retaining two full
   * project maps on every read-only turn would waste storage, but a turn whose
   * whole project-wide diff was filtered away passes `keepProjectMaps`: that is
   * the one state where the maps are the only evidence of what went missing.
   */
  private compactCheckpoint(checkpoint: TurnCheckpoint, keepProjectMaps = false): TurnCheckpoint {
    if (keepProjectMaps) return checkpoint
    if (checkpoint.changes.length === 0 && checkpoint.changeFilterApplied !== true) {
      return checkpoint
    }
    const paths = new Set(checkpoint.changes.map((change) => change.path))
    const trimFiles = (snapshot: ProjectCheckpoint): ProjectCheckpoint => {
      const files: Record<string, CheckpointFile> = {}
      for (const path of paths) {
        const file = snapshot.files[path]
        if (file) files[path] = file
      }
      return { ...snapshot, files }
    }
    // A change rescued from this turn's own write evidence (a path the
    // project-wide snapshot never listed, such as a file inside an excluded
    // directory) carries a file entry the snapshot maps do not. Blob pruning
    // and rollback both read the maps, so every change-referenced entry has to
    // be written back into them or the content is collected while the change
    // still claims it.
    const withChangeFiles = (
      snapshot: ProjectCheckpoint,
      side: 'before' | 'after'
    ): ProjectCheckpoint => {
      const files = { ...snapshot.files }
      let added = false
      for (const change of checkpoint.changes) {
        const file = change[side]
        if (!file || files[change.path]) continue
        files[change.path] = file
        added = true
      }
      return added ? { ...snapshot, files } : snapshot
    }
    return {
      ...checkpoint,
      before: withChangeFiles(trimFiles(checkpoint.before), 'before'),
      ...(checkpoint.after ? { after: withChangeFiles(trimFiles(checkpoint.after), 'after') } : {})
    }
  }

  /**
   * Bounded read on the maintenance worker's connection so disk I/O and SQLite
   * iteration never block the Electron main process. A byte-truncated result is
   * returned as-is   re-running the query unbounded on the primary connection
   * would move exactly the oversized payload this boundary exists to avoid back
   * onto the main thread. The primary connection is only consulted when the
   * worker is unavailable (e.g. in-memory test databases).
   */
  private async queryRows<Row = Record<string, unknown>>(
    sql: string,
    params: unknown[],
    maxRows: number,
    options: { lane?: WorkerLane } = {}
  ): Promise<Row[]> {
    // `allowPrimaryFallback: false` because `queryViaWorker` otherwise answers a
    // failed worker read from the primary connection itself, and the retry below
    // would then run the identical statement on the main thread a second time.
    const result = await this.db.queryViaWorker(sql, params, maxRows, {
      allowPrimaryFallback: false,
      ...(options.lane ? { lane: options.lane } : {})
    })
    if (!result.ok) {
      return this.db.all<Row>(sql, ...params)
    }
    return (result.rows ?? []) as Row[]
  }

  /** Single write statement on the maintenance worker's connection (primary fallback). */
  private async writeRow(sql: string, params: unknown[]): Promise<void> {
    const result = await this.db.executeViaWorker(sql, params)
    if (!result.ok) {
      throw new Error(result.error ?? 'checkpoint write failed')
    }
  }
}
