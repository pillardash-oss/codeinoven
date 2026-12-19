import { execFile } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { lstat, mkdir, readdir, readFile, realpath, unlink, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { APP_SLUG } from '../../lib/brand'
import { PROJECT_DATA_DIRECTORY } from '../../lib/project-artifacts'
import { toPosixPath } from '../../lib/paths'
import { buildProcessEnvironment } from '../drivers/cli-environment'
import {
  CHECKPOINT_ROOT_MISMATCH,
  diffCheckpointFiles
} from '../storage/checkpoint/checkpoint-summary'

const DEFAULT_EXCLUDED_DIRECTORIES = new Set([
  '.git',
  PROJECT_DATA_DIRECTORY,
  'node_modules',
  'out',
  'dist',
  'build',
  '.svelte-kit',
  `.${APP_SLUG}`,
  `.${APP_SLUG}-temp`,
  `${APP_SLUG}-temp`
])

/** Every directory name checkpoints refuse to track, for callers that need to
 *  look for stale ones in stored rows. */
export const EXCLUDED_DIRECTORY_NAMES: readonly string[] = [...DEFAULT_EXCLUDED_DIRECTORIES]

/**
 * True for any project-relative path that lives inside a directory checkpoints
 * never track: the app's own scratch folder, VCS and dependency trees, build
 * output. A card must never offer one of these as the turn's work, and the rule
 * is applied to the diff itself rather than only to the candidate walk, because
 * a git-mode listing or an older snapshot could still hand one over.
 */
export function isExcludedRelativePath(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => DEFAULT_EXCLUDED_DIRECTORIES.has(segment))
}

export interface CheckpointBlobStore {
  put(hash: string, content: Uint8Array): Promise<void>
  get(hash: string): Promise<Uint8Array | null>
  /** Changes whenever external maintenance may invalidate cached blob references. */
  revision?(): Promise<string>
}

export interface CheckpointLimits {
  maxFiles: number
  maxFileBytes: number
  maxTotalBytes: number
}

export interface GitCheckpointMetadata {
  repositoryRoot: string
  head: string | null
  porcelainStatus: string
}

export interface CheckpointFile {
  path: string
  hash: string
  size: number
  binary: boolean
}

export interface ProjectCheckpoint {
  id: string
  projectRoot: string
  createdAt: number
  files: Record<string, CheckpointFile>
  /** Paths skipped because they exceeded the per-file size limit. They are
   *  absent from `files` (their content is never read or stored), so rollback
   *  cannot restore them; recording them keeps the limitation visible instead
   *  of failing the whole snapshot. */
  skippedFiles?: string[]
  /** Paths whose metadata/hash was captured but whose content blob could not be persisted. */
  unavailableFiles?: string[]
  git?: GitCheckpointMetadata
}

export type CheckpointChangeKind = 'created' | 'modified' | 'deleted'

export interface CheckpointChange {
  path: string
  kind: CheckpointChangeKind
  before?: CheckpointFile
  after?: CheckpointFile
}

export class CheckpointLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CheckpointLimitError'
  }
}

export class CheckpointSafetyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CheckpointSafetyError'
  }
}

export interface ChangeTrackingOptions {
  limits?: Partial<CheckpointLimits>
  excludedDirectoryNames?: Iterable<string>
}

export interface SnapshotOptions {
  includeGitMetadata?: boolean
}

interface CachedCheckpointFile {
  signature: string
  file: CheckpointFile
}

/** What one candidate path turned out to be, before the limits are applied. */
type ObservedFile =
  | { kind: 'absent' }
  | { kind: 'oversize'; relativePath: string }
  | {
      kind: 'captured'
      relativePath: string
      size: number
      signature: string
      file: CheckpointFile
      /** False when the content could not be stored; the hash is still recorded. */
      stored: boolean
    }

/**
 * Files one snapshot examines at a time.
 *
 * The walk used to `await` a single file at a time, so a 3 000-file repository
 * paid 3 000 sequential `lstat`/`realpath`/`readFile` round trips through the
 * main process's four-thread libuv pool and held the turn's prompt for
 * seconds before the model was even asked. Bounded waves keep the pool busy
 * without pointing an unbounded number of descriptors at the disk.
 */
const SNAPSHOT_CONCURRENCY = 32

/**
 * A stat-only view of the project used to attribute mutations to the window in
 * which a tool ran. It stores no content, so it is cheap enough to take around
 * every shell command instead of only at turn boundaries.
 */
export interface ProjectFingerprint {
  projectRoot: string
  capturedAt: number
  /** Project-relative path → `${mtimeMs}:${size}`. */
  files: Record<string, string>
}

const DEFAULT_LIMITS: CheckpointLimits = {
  maxFiles: 10_000,
  maxFileBytes: 16 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024
}

/**
 * Options for a fingerprint request. The defaults always take a fresh scan;
 * a caller opening a change window may opt into reusing a just-completed one.
 */
export interface FingerprintOptions {
  /**
   * Reuse a fingerprint that completed within the reuse window. Only a
   * window-open snapshot may ask for this: a stale open snapshot widens the
   * bound (over-includes paths as "possibly touched"), while a stale close
   * snapshot would silently lose changes a tool really made.
   */
  reuseRecent?: boolean
}

/** How long a completed fingerprint may be reused by a window-open request. */
const FINGERPRINT_REUSE_MS = 500

/**
 * How long a repository root answer is trusted.
 *
 * Resolving it is one `git rev-parse --show-toplevel` per scan, and a scan runs
 * around every shell command in a turn. A working tree does not move while a
 * turn runs, so the answer is cached; the TTL only bounds how long a project
 * that was `git init`ed or adopted mid-session keeps being treated as untracked.
 * Failures are never cached, so a repository created a second ago is found by
 * the next scan instead of a minute from now.
 */
const REPOSITORY_ROOT_TTL_MS = 60_000

/**
 * Captures content-addressed local-project checkpoints. It never follows symlinks
 * and restores only paths derived from the comparison supplied by the caller.
 */
export class ChangeTrackingService {
  private readonly limits: CheckpointLimits
  private readonly excludedDirectoryNames: Set<string>
  private cachedProjectRoot: string | undefined
  private cachedBlobRevision: string | undefined
  private snapshotCache = new Map<string, CachedCheckpointFile>()
  /** One in-flight fingerprint per project path, so concurrent windows share one git walk. */
  private fingerprintInFlight = new Map<string, Promise<ProjectFingerprint>>()
  /** Fingerprints that just completed, reusable only by window-open requests. */
  private fingerprintRecent = new Map<string, { at: number; value: ProjectFingerprint }>()
  /** Resolved Git root per project path, so a scan does not respawn `rev-parse`. */
  private readonly repositoryRoots = new Map<string, { root: string; at: number }>()

  constructor(
    private readonly blobs: CheckpointBlobStore,
    options: ChangeTrackingOptions = {}
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits }
    this.validateLimits(this.limits)
    this.excludedDirectoryNames = new Set(DEFAULT_EXCLUDED_DIRECTORIES)
    for (const directory of options.excludedDirectoryNames ?? []) {
      this.excludedDirectoryNames.add(directory)
    }
  }

  async snapshot(projectPath: string, options: SnapshotOptions = {}): Promise<ProjectCheckpoint> {
    const projectRoot = await this.resolveProjectRoot(projectPath)
    if (this.cachedProjectRoot !== projectRoot) {
      this.cachedProjectRoot = projectRoot
      this.snapshotCache.clear()
    }
    const blobRevision = await this.blobs.revision?.()
    if (
      blobRevision !== undefined &&
      this.cachedBlobRevision !== undefined &&
      blobRevision !== this.cachedBlobRevision
    ) {
      this.snapshotCache.clear()
    }
    this.cachedBlobRevision = blobRevision
    const git = options.includeGitMetadata ? await this.readGitMetadata(projectRoot) : undefined
    const gitPaths = git
      ? await this.readGitCheckpointPaths(projectRoot, git.repositoryRoot).catch(() => undefined)
      : undefined
    const files: Record<string, CheckpointFile> = {}
    const skippedFiles: string[] = []
    const unavailableFiles: string[] = []
    const nextCache = new Map<string, CachedCheckpointFile>()
    const resolvedDirectories = new Map<string, string>()
    let fileCount = 0
    let totalBytes = 0

    const observed = await mapBounded(
      await this.listCandidateFiles(projectRoot, gitPaths),
      SNAPSHOT_CONCURRENCY,
      (absolutePath) => this.observeFile(projectRoot, absolutePath, resolvedDirectories)
    )

    // The limits are applied in candidate order, after the reads, so which file
    // trips a limit and how the skipped list is ordered never depends on the
    // order the disk answered in.
    for (const entry of observed) {
      if (entry.kind === 'absent') continue
      if (entry.kind === 'oversize') {
        // A single oversized file must never disable rollback for the whole
        // project: skip its content (never read/hash/store it) and keep
        // snapshotting everything else. The skipped path is recorded so the
        // limitation stays visible instead of failing the entire snapshot.
        skippedFiles.push(entry.relativePath)
        continue
      }
      if (fileCount >= this.limits.maxFiles) {
        throw new CheckpointLimitError(
          `Checkpoint file limit exceeded: maximum ${this.limits.maxFiles} files`
        )
      }
      totalBytes += entry.size
      if (totalBytes > this.limits.maxTotalBytes) {
        throw new CheckpointLimitError(
          `Checkpoint total size limit exceeded: ${totalBytes} bytes (maximum ${this.limits.maxTotalBytes})`
        )
      }
      // Path attribution must survive a full/unavailable checkpoint store. The
      // hash still identifies the observed state, while completion records a
      // visible warning that diff/rollback content is incomplete.
      if (!entry.stored) unavailableFiles.push(entry.relativePath)
      files[entry.relativePath] = entry.file
      nextCache.set(entry.relativePath, { signature: entry.signature, file: entry.file })
      fileCount += 1
    }
    this.snapshotCache = nextCache
    return {
      id: randomUUID(),
      projectRoot,
      createdAt: Date.now(),
      files,
      ...(skippedFiles.length > 0 ? { skippedFiles } : {}),
      ...(unavailableFiles.length > 0 ? { unavailableFiles } : {}),
      ...(git ? { git } : {})
    }
  }

  /**
   * Read one candidate path, reusing the cached hash when its stat signature is
   * unchanged so a warm snapshot never touches the file's content again.
   *
   * The containment check resolves the containing directory, not the file: a
   * final symlink is already refused by the non-following stat above, so the one
   * way a candidate can point outside the project is a symlinked parent   and
   * that is per directory, not per file. Memoizing it per snapshot keeps the
   * safety check without paying a `realpath` for every file in the repository.
   */
  private async observeFile(
    projectRoot: string,
    absolutePath: string,
    resolvedDirectories: Map<string, string>
  ): Promise<ObservedFile> {
    let metadata
    try {
      metadata = await lstat(absolutePath)
    } catch (error) {
      if (isMissing(error)) return { kind: 'absent' }
      throw error
    }
    if (!metadata.isFile()) return { kind: 'absent' }
    const parent = dirname(absolutePath)
    let resolvedParent = resolvedDirectories.get(parent)
    if (resolvedParent === undefined) {
      resolvedParent = await realpath(parent)
      this.assertWithinRoot(projectRoot, resolvedParent)
      resolvedDirectories.set(parent, resolvedParent)
    }
    const relativePath = this.relativePath(
      projectRoot,
      join(resolvedParent, basename(absolutePath))
    )
    const size = metadata.size
    if (size > this.limits.maxFileBytes) return { kind: 'oversize', relativePath }

    const signature = `${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}:${metadata.ctimeMs}`
    const cached = this.snapshotCache.get(relativePath)
    if (cached?.signature === signature) {
      return { kind: 'captured', relativePath, size, signature, file: cached.file, stored: true }
    }

    const content = await readFile(absolutePath)
    const hash = createHash('sha256').update(content).digest('hex')
    let stored = true
    try {
      await this.blobs.put(hash, content)
    } catch {
      stored = false
    }
    return {
      kind: 'captured',
      relativePath,
      size,
      signature,
      file: { path: relativePath, hash, size, binary: isBinary(content) },
      stored
    }
  }

  /**
   * Records path, size, and modification time for every tracked file without
   * reading or storing content. Used to bound an unbounded tool (a shell
   * command) to the files it touched while it was running.
   *
   * Concurrent requests for the same working tree share one scan: several
   * threads in one checkout each opening a change window used to each spawn
   * their own `git status` / `git ls-files` pair and walk the tree four times
   * over. The key is the session's resolved path, which the scope resolver
   * answers per checkout: a scope with its own worktree gets its own key, a
   * project thread gets the project checkout, and the assistant, inbox and
   * browser spaces get their own per-thread directories, so a shared scan
   * always means a literally shared tree and never crosses a worktree. A
   * `reuseRecent` request may answer from the most recent completed
   * fingerprint inside {@link FINGERPRINT_REUSE_MS} instead of scanning again,
   * which only a window-open snapshot may do.
   */
  async fingerprint(
    projectPath: string,
    options: FingerprintOptions = {}
  ): Promise<ProjectFingerprint> {
    const inFlight = this.fingerprintInFlight.get(projectPath)
    if (inFlight) return inFlight
    if (options.reuseRecent === true) {
      const recent = this.fingerprintRecent.get(projectPath)
      if (recent && Date.now() - recent.at <= FINGERPRINT_REUSE_MS) return recent.value
    }
    const scan = this.scanFingerprint(projectPath).finally(() => {
      this.fingerprintInFlight.delete(projectPath)
    })
    this.fingerprintInFlight.set(projectPath, scan)
    void scan.then(
      (value) => {
        this.fingerprintRecent.set(projectPath, { at: Date.now(), value })
        for (const [path, entry] of this.fingerprintRecent) {
          if (Date.now() - entry.at > FINGERPRINT_REUSE_MS) this.fingerprintRecent.delete(path)
        }
      },
      () => undefined
    )
    return scan
  }

  private async scanFingerprint(projectPath: string): Promise<ProjectFingerprint> {
    const projectRoot = await this.resolveProjectRoot(projectPath)
    // A fingerprint answers "which files changed", which needs the repository
    // root to list tracked paths and nothing else. It used to come through the
    // full checkpoint metadata read, so every tool window paid for `rev-parse
    // HEAD` and a whole `git status --porcelain` walk that the fingerprint then
    // threw away.
    const repositoryRoot = await this.readRepositoryRoot(projectRoot)
    const gitPaths = repositoryRoot
      ? await this.readGitCheckpointPaths(projectRoot, repositoryRoot).catch(() => undefined)
      : undefined
    const candidates = await this.listCandidateFiles(projectRoot, gitPaths)
    // The same bounded waves a snapshot uses. One `lstat` at a time spent 124 ms
    // of a 4 000-file checkout per fingerprint (measured on this repository);
    // 32 at a time measured 38 ms, and a fingerprint runs around every tool.
    const observed = await mapBounded(candidates, SNAPSHOT_CONCURRENCY, (absolutePath) =>
      this.describeFingerprintFile(projectRoot, absolutePath)
    )
    const files: Record<string, string> = {}
    for (const entry of observed) {
      if (entry) files[entry.path] = entry.stamp
    }
    return { projectRoot, capturedAt: Date.now(), files }
  }

  /** One stat line for a fingerprint, or null when the path is gone or is no
   *  longer a file. `dev`/`ino` are kept so a replaced file that matches on size
   *  and timestamp is still a change. */
  private async describeFingerprintFile(
    projectRoot: string,
    absolutePath: string
  ): Promise<{ path: string; stamp: string } | null> {
    let metadata
    try {
      metadata = await lstat(absolutePath)
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
    if (!metadata.isFile()) return null
    const relativePath = relative(projectRoot, absolutePath)
    if (!relativePath || relativePath.startsWith(`..${sep}`)) return null
    return {
      path: toPosixPath(relativePath),
      stamp: `${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}:${metadata.ctimeMs}`
    }
  }

  /**
   * Capture one project-relative path as it is on disk right now.
   *
   * Completion normally compares two whole-project snapshots, but a file a tool
   * provably just wrote can be missing from that diff while another turn keeps
   * the project contested. Re-reading the single path the turn has evidence for
   * is what keeps its real change on the card, and the same containment, size
   * and blob rules apply as in a full snapshot.
   */
  async capturePath(projectPath: string, relativePath: string): Promise<CheckpointFile | null> {
    if (isExcludedRelativePath(relativePath)) return null
    const projectRoot = await this.resolveProjectRoot(projectPath)
    const candidate = this.resolveTrackedPath(projectRoot, relativePath)
    const observed = await this.observeFile(projectRoot, candidate, new Map())
    return observed.kind === 'captured' ? observed.file : null
  }

  /** Project-relative paths created, modified, or deleted between two fingerprints. */
  diffFingerprints(before: ProjectFingerprint, after: ProjectFingerprint): string[] {
    if (before.projectRoot !== after.projectRoot) {
      throw new CheckpointSafetyError('Cannot compare fingerprints from different project roots')
    }
    const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)])
    return [...paths].filter((path) => before.files[path] !== after.files[path]).sort()
  }

  private async listCandidateFiles(
    projectRoot: string,
    gitPaths: string[] | undefined
  ): Promise<string[]> {
    if (gitPaths) {
      return gitPaths
        .filter((path) => !isExcludedRelativePath(path))
        .map((path) => this.resolveTrackedPath(projectRoot, path))
    }
    const paths: string[] = []
    const visit = async (directory: string): Promise<void> => {
      const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
        // A private subtree (e.g. a database volume) must not block the whole checkpoint.
        if (directory !== projectRoot && error instanceof Error && 'code' in error) {
          if (error.code === 'EACCES' || error.code === 'EPERM') return []
        }
        throw error
      })
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (!this.excludedDirectoryNames.has(entry.name)) {
            await visit(join(directory, entry.name))
          }
          continue
        }
        if (!entry.isFile()) continue
        paths.push(join(directory, entry.name))
      }
    }
    await visit(projectRoot)
    return paths
  }

  calculateChanges(before: ProjectCheckpoint, after: ProjectCheckpoint): CheckpointChange[] {
    try {
      return diffCheckpointFiles(before, after)
    } catch (error) {
      // The diff is shared with the database worker, which cannot depend on this
      // module's error types, so the safety error is re-raised here.
      if (error instanceof Error && error.message === CHECKPOINT_ROOT_MISMATCH) {
        throw new CheckpointSafetyError(error.message)
      }
      throw error
    }
  }

  async readBlob(hash: string): Promise<Uint8Array | null> {
    if (!/^[a-f0-9]{64}$/u.test(hash)) {
      throw new CheckpointSafetyError('Invalid checkpoint blob hash')
    }
    return this.blobs.get(hash)
  }

  async restoreBefore(
    before: ProjectCheckpoint,
    after: ProjectCheckpoint,
    selectedPaths?: ReadonlySet<string>
  ): Promise<CheckpointChange[]> {
    const restored = await this.sameProjectRoot(before, after)
    const projectRoot = restored.projectRoot
    const changes = this.calculateChanges(restored.before, restored.after).filter(
      (change) => !selectedPaths || selectedPaths.has(change.path)
    )
    for (const change of changes) {
      const target = this.resolveTrackedPath(projectRoot, change.path)
      if (change.kind === 'created') {
        await this.removeCreatedFile(target)
        continue
      }
      const source = change.before
      if (!source) throw new CheckpointSafetyError(`Missing before-state for ${change.path}`)
      const content = await this.blobs.get(source.hash)
      if (!content) throw new Error(`Checkpoint blob is unavailable: ${source.hash}`)
      await this.writeRestoredFile(projectRoot, target, content)
    }
    return changes
  }

  /** Re-applies the captured `after`-state (inverse of `restoreBefore`) for
   *  the selected paths, so an undone turn can be redone from its snapshot. */
  async restoreAfter(
    before: ProjectCheckpoint,
    after: ProjectCheckpoint,
    selectedPaths?: ReadonlySet<string>
  ): Promise<CheckpointChange[]> {
    const restored = await this.sameProjectRoot(before, after)
    const projectRoot = restored.projectRoot
    const changes = this.calculateChanges(restored.before, restored.after).filter(
      (change) => !selectedPaths || selectedPaths.has(change.path)
    )
    for (const change of changes) {
      const target = this.resolveTrackedPath(projectRoot, change.path)
      if (change.kind === 'deleted') {
        await this.removeCreatedFile(target)
        continue
      }
      const source = change.after
      if (!source) throw new CheckpointSafetyError(`Missing after-state for ${change.path}`)
      const content = await this.blobs.get(source.hash)
      if (!content) throw new Error(`Checkpoint blob is unavailable: ${source.hash}`)
      await this.writeRestoredFile(projectRoot, target, content)
    }
    return changes
  }

  /**
   * Both checkpoints as one project on disk, or a refusal.
   *
   * A captured checkpoint holds the canonical root the tracker resolved, while a
   * checkpoint synthesized from a stored revision holds the root its caller held.
   * The same folder can be spelled more than one way: Windows reports the on-disk
   * case, which can differ from the case a project was saved with. Resolving both
   * roots before comparing them is what keeps a restore of the very same project
   * from being refused, and the shared root is what the diff is handed so it
   * compares one project's paths.
   */
  private async sameProjectRoot(
    before: ProjectCheckpoint,
    after: ProjectCheckpoint
  ): Promise<{ projectRoot: string; before: ProjectCheckpoint; after: ProjectCheckpoint }> {
    const projectRoot = await this.resolveProjectRoot(before.projectRoot)
    const currentRoot = await this.resolveProjectRoot(after.projectRoot)
    if (projectRoot !== currentRoot) {
      throw new CheckpointSafetyError(
        'Checkpoint project root does not match the current project root'
      )
    }
    if (before.projectRoot === projectRoot && after.projectRoot === projectRoot)
      return { projectRoot, before, after }
    return {
      projectRoot,
      before: { ...before, projectRoot },
      after: { ...after, projectRoot }
    }
  }

  private async resolveProjectRoot(projectPath: string): Promise<string> {
    if (!projectPath.trim()) throw new CheckpointSafetyError('Project path is required')
    const absolutePath = resolve(projectPath)
    const metadata = await lstat(absolutePath)
    if (!metadata.isDirectory())
      throw new CheckpointSafetyError(`Project path is not a directory: ${absolutePath}`)
    return realpath(absolutePath)
  }

  private resolveTrackedPath(projectRoot: string, trackedPath: string): string {
    if (!trackedPath || isAbsolute(trackedPath) || trackedPath.split(/[\\/]/).includes('..')) {
      throw new CheckpointSafetyError(`Unsafe checkpoint path: ${trackedPath}`)
    }
    const target = resolve(projectRoot, trackedPath)
    this.assertWithinRoot(projectRoot, target)
    return target
  }

  private async removeCreatedFile(target: string): Promise<void> {
    try {
      const metadata = await lstat(target)
      if (metadata.isDirectory())
        throw new CheckpointSafetyError(`Refusing to remove directory: ${target}`)
      await unlink(target)
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
  }

  private async writeRestoredFile(
    projectRoot: string,
    target: string,
    content: Uint8Array
  ): Promise<void> {
    const parent = dirname(target)
    await mkdir(parent, { recursive: true })
    const realParent = await realpath(parent)
    this.assertWithinRoot(projectRoot, realParent)
    try {
      const metadata = await lstat(target)
      if (metadata.isDirectory())
        throw new CheckpointSafetyError(`Refusing to overwrite directory: ${target}`)
      if (metadata.isSymbolicLink()) await unlink(target)
    } catch (error) {
      if (!isMissing(error)) throw error
    }
    await writeFile(target, content)
  }

  /**
   * A checkpoint key is always POSIX-separated, never the platform separator.
   *
   * Every consumer of these keys compares them against a POSIX relative path:
   * tool write evidence (`projectRelativePath`), the excluded-path rules, the
   * change breakdown and the file-changes card all speak `/`. Emitting native
   * separators here made a Windows snapshot key `apps\\app\\src\\x.ts` while
   * the evidence for that same file was `apps/app/src/x.ts`, so no path ever
   * matched its proof, a contested diff dropped every real change, and a card
   * that could have been repaired from its snapshots stayed empty.
   */
  private relativePath(projectRoot: string, target: string): string {
    const relativePath = relative(projectRoot, target)
    if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
      throw new CheckpointSafetyError(`Path escapes project root: ${target}`)
    }
    return toPosixPath(relativePath)
  }

  private assertWithinRoot(projectRoot: string, target: string): void {
    const relativePath = relative(projectRoot, target)
    if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      throw new CheckpointSafetyError(`Path escapes project root: ${target}`)
    }
  }

  private validateLimits(limits: CheckpointLimits): void {
    for (const value of Object.values(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new CheckpointLimitError('Checkpoint limits must be positive safe integers')
      }
    }
  }

  private readGitMetadata(projectRoot: string): Promise<GitCheckpointMetadata | undefined> {
    return this.readRepositoryRoot(projectRoot).then(async (repositoryRoot) => {
      if (!repositoryRoot) return undefined
      const [head, porcelainStatus] = await Promise.all([
        runGit(['-C', projectRoot, 'rev-parse', 'HEAD']).catch(() => ''),
        runGit(['-C', projectRoot, 'status', '--porcelain=v1']).catch(() => '')
      ])
      return { repositoryRoot, head: head.trim() || null, porcelainStatus }
    })
  }

  /**
   * The working tree's Git root, or undefined when the project is not a
   * repository.
   *
   * This is the one field every Git-backed path needs, so it is resolved and
   * cached on its own: `rev-parse HEAD` and `git status` belong to a checkpoint
   * that records commits, and a fingerprint must not pay for either.
   */
  private async readRepositoryRoot(projectRoot: string): Promise<string | undefined> {
    const cached = this.repositoryRoots.get(projectRoot)
    if (cached && Date.now() - cached.at <= REPOSITORY_ROOT_TTL_MS) return cached.root
    const resolved = await runGit(['-C', projectRoot, 'rev-parse', '--show-toplevel'])
      .then((output) => output.trim())
      .catch(() => '')
    if (!resolved) return undefined
    this.repositoryRoots.set(projectRoot, { root: resolved, at: Date.now() })
    return resolved
  }

  private async readGitCheckpointPaths(
    projectRoot: string,
    repositoryRoot: string
  ): Promise<string[]> {
    const repositoryRelativeRoot = toPosixPath(relative(repositoryRoot, projectRoot))
    if (
      repositoryRelativeRoot === '..' ||
      repositoryRelativeRoot.startsWith('../') ||
      isAbsolute(repositoryRelativeRoot)
    ) {
      throw new CheckpointSafetyError('Git repository root does not contain the project root')
    }
    const scope = repositoryRelativeRoot || '.'
    const output = await runGit([
      '-C',
      repositoryRoot,
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      scope
    ])
    const prefix = repositoryRelativeRoot ? `${repositoryRelativeRoot}/` : ''
    return output
      .split('\0')
      .filter(Boolean)
      .map((path) => {
        if (!prefix) return path
        if (!path.startsWith(prefix)) {
          throw new CheckpointSafetyError(`Git returned a path outside the project root: ${path}`)
        }
        return path.slice(prefix.length)
      })
      .filter(
        (path) => !path.split('/').some((segment) => this.excludedDirectoryNames.has(segment))
      )
  }
}

/** Heuristic binary detection: a NUL byte in the first 8 KB marks binary content. */
export function isBinary(content: Uint8Array): boolean {
  const sampleSize = Math.min(content.length, 8_192)
  for (let index = 0; index < sampleSize; index += 1) {
    if (content[index] === 0) return true
  }
  return false
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** Run one async operation per item with bounded concurrency, keeping the
 *  results in input order so callers stay deterministic. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = nextIndex
      nextIndex += 1
      const item = items[index]
      if (item === undefined) return
      results[index] = await run(item)
    }
  })
  await Promise.all(workers)
  return results
}

function runGit(args: string[]): Promise<string> {
  return new Promise((resolveCommand, rejectCommand) => {
    execFile(
      'git',
      args,
      { encoding: 'utf8', windowsHide: true, env: buildProcessEnvironment() },
      (error, stdout, stderr) => {
        if (error) {
          rejectCommand(new Error(stderr || error.message))
          return
        }
        resolveCommand(stdout)
      }
    )
  })
}
