import {
  DEFAULT_SCOPE_BUCKET_ID,
  type GitBranchInfo,
  type GitSyncPeer,
  type GitSyncPeerOption,
  type GitSyncPeerTarget,
  type ScopeBucket
} from '../../lib/types'
import { worktreePathKey } from './git/git-service-status'
import { scopeWorktreeUnavailableMessage } from '../../lib/scope-worktree-health'
import type { ScopeResolution } from '../workspaces/scope-root-resolver'

/** Git reads the peer service needs, satisfied by the shared `GitService`. */
export interface SyncPeerGit {
  listBranches(projectPath: string): Promise<GitBranchInfo[]>
  /** The branch a checkout has checked out, or null when its HEAD is detached. */
  statusBranch(projectPath: string): Promise<string | null>
}

/** Adapter narrowing the shared `GitService` to the reads the peer service needs. */
export function syncPeerGit(git: {
  listBranches(projectPath: string): Promise<GitBranchInfo[]>
  getStatus(projectPath: string): Promise<{ branch: string | null }>
}): SyncPeerGit {
  return {
    listBranches: (projectPath) => git.listBranches(projectPath),
    statusBranch: async (projectPath) => (await git.getStatus(projectPath)).branch
  }
}

export interface SyncPeerServiceDeps {
  /** Scope board lookup, so every managed checkout is offered under its own name. */
  scopes: { getBoard(projectId: string): Promise<{ buckets: SyncPeerScopeBucket[] }> }
  allowMissingProjectRoot?: boolean
  /**
   * Resolve one scope's checkout, failing closed with its health. The scope root
   * resolver is the only authority for that, so it is injected rather than
   * re-derived here.
   */
  resolveRoot: (
    projectId: string,
    scopeBucketId: string
  ) => Promise<{ ok: true; root: string } | Extract<ScopeResolution, { ok: false }>>
  git: SyncPeerGit
}

/**
 * One scope bucket as the remote board reports it.
 *
 * The Oven has no local worktree registry or health to read, so the board is
 * reduced to identity and shape: which scopes exist and whether each one owns
 * its own checkout.
 */
export type SyncPeerScopeBucket = Pick<ScopeBucket, 'id' | 'name' | 'archivedAt'> & {
  root: { kind: 'project' | 'worktree' }
}

/** One end of a sync, resolved into everything the git core and the UI need. */
export interface ResolvedSyncPeer {
  /** Keys the checkout and branch the git core acts on. */
  target: GitSyncPeerTarget
  /** The same end as the picker lists it, so the two names can never diverge. */
  option: GitSyncPeerOption
}

/**
 * The single authority for what a sync's other end is.
 *
 * The renderer never resolves a peer itself: it asks for the options, renders
 * them, and hands the chosen `peer` back verbatim. Both calls go through this
 * service, so the name the picker showed is the name every error and toast uses.
 */
export class SyncPeerService {
  constructor(private readonly deps: SyncPeerServiceDeps) {}

  /**
   * Every end this project can sync with, from the running checkout's point of
   * view: the project root, one entry per scope that owns a checkout, and every
   * local branch no checkout holds. A branch a checkout does hold is offered as
   * that checkout instead, so one end never appears twice under two names.
   */
  async options(input: {
    projectId: string
    /** Checkout the operation runs in, so one option can be marked as itself. */
    runningPath: string
  }): Promise<GitSyncPeerOption[]> {
    const { projectId, runningPath } = input
    const [rootPath, branches] = await Promise.all([
      this.projectRootOption(projectId),
      this.deps.git.listBranches(runningPath).catch((): GitBranchInfo[] => [])
    ])
    const branchByCheckout = branchByCheckoutPath(branches, worktreePathKey(runningPath))
    const runningKey = worktreePathKey(runningPath)

    const rootOption: GitSyncPeerOption = {
      peer: { kind: 'root' },
      label: 'Project root',
      branch: rootPath === null ? null : (branchByCheckout.get(worktreePathKey(rootPath)) ?? null),
      checkout: true,
      self: rootPath !== null && worktreePathKey(rootPath) === runningKey,
      path: rootPath,
      ...(rootPath === null
        ? { unavailable: 'Open the Default scope on this Oven to prepare its checkout.' }
        : {})
    }

    const worktreeOptions: GitSyncPeerOption[] = []
    for (const bucket of (await this.deps.scopes.getBoard(projectId)).buckets) {
      if (bucket.id === DEFAULT_SCOPE_BUCKET_ID) continue
      if (bucket.root.kind !== 'worktree') continue
      if (bucket.archivedAt !== undefined) continue
      worktreeOptions.push(
        await this.worktreeOption(projectId, bucket, branchByCheckout, runningKey)
      )
    }
    worktreeOptions.sort((left, right) => left.label.localeCompare(right.label))

    return [rootOption, ...worktreeOptions, ...branchOptions(branches)]
  }

  /**
   * Resolve the peer the renderer chose. A root or worktree peer is a checkout,
   * so it is both the directory Git mutates and the branch it holds; a branch
   * peer is only a ref, and the git core refuses to send commits to it.
   */
  async resolve(input: { projectId: string; peer: GitSyncPeer }): Promise<ResolvedSyncPeer> {
    const { projectId, peer } = input
    if (peer.kind === 'branch') {
      return {
        target: { branch: peer.branch, label: `the branch “${peer.branch}”` },
        option: {
          peer,
          label: peer.branch,
          branch: peer.branch,
          checkout: false,
          self: false,
          path: null
        }
      }
    }

    const checkout =
      peer.kind === 'root'
        ? { scopeBucketId: DEFAULT_SCOPE_BUCKET_ID, path: await this.projectRootOption(projectId) }
        : {
            scopeBucketId: peer.scopeBucketId,
            path: await this.requireRoot(projectId, peer.scopeBucketId)
          }
    const named =
      checkout.scopeBucketId === DEFAULT_SCOPE_BUCKET_ID
        ? null
        : await this.bucket(projectId, checkout.scopeBucketId)
    if (checkout.path === null)
      throw new Error(
        'The Default scope has no checkout on this Oven yet. Open it once, then sync again.'
      )
    const path = checkout.path
    const branch = await this.deps.git.statusBranch(path).catch(() => null)
    return {
      target: { path, ...(branch ? { branch } : {}), label: sentenceLabel(named) },
      option: {
        peer,
        label: named?.name ?? 'Project root',
        branch,
        checkout: true,
        self: false,
        path
      }
    }
  }

  /** One managed scope as a peer, or the reason it cannot be used right now. */
  private async worktreeOption(
    projectId: string,
    bucket: SyncPeerScopeBucket,
    branchByCheckout: Map<string, string>,
    runningKey: string
  ): Promise<GitSyncPeerOption> {
    const base = {
      peer: { kind: 'worktree', scopeBucketId: bucket.id } as const,
      label: bucket.name,
      checkout: true
    }
    const resolution = await this.deps.resolveRoot(projectId, bucket.id)
    if (!resolution.ok) {
      return {
        ...base,
        branch: null,
        self: false,
        path: null,
        unavailable: scopeWorktreeUnavailableMessage(resolution.health)
      }
    }
    const path = resolution.root
    return {
      ...base,
      branch: branchByCheckout.get(worktreePathKey(path)) ?? null,
      self: worktreePathKey(path) === runningKey,
      path
    }
  }

  /** The project directory, which is the end every "sync with main" means. */
  private async projectRoot(projectId: string): Promise<string> {
    return await this.requireRoot(projectId, DEFAULT_SCOPE_BUCKET_ID)
  }

  /**
   * The root checkout, or null when this end has no root to offer.
   *
   * Only remote boards opt into the null answer (`allowMissingProjectRoot`): on
   * a desktop a missing project root is a real failure the caller must see.
   */
  private async projectRootOption(projectId: string): Promise<string | null> {
    if (!this.deps.allowMissingProjectRoot) return await this.projectRoot(projectId)
    return await this.projectRoot(projectId).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  }

  /** A scope's checkout, or the reason it cannot be resolved right now. */
  private async requireRoot(projectId: string, scopeBucketId: string): Promise<string> {
    const resolution = await this.deps.resolveRoot(projectId, scopeBucketId)
    if (!resolution.ok) throw new Error(scopeWorktreeUnavailableMessage(resolution.health))
    return resolution.root
  }

  private async bucket(
    projectId: string,
    scopeBucketId: string
  ): Promise<SyncPeerScopeBucket | null> {
    return (
      (await this.deps.scopes.getBoard(projectId)).buckets.find(
        (candidate) => candidate.id === scopeBucketId
      ) ?? null
    )
  }
}

/** Sentence name of a checkout peer, for errors and result toasts. */
function sentenceLabel(bucket: Pick<ScopeBucket, 'name'> | null): string {
  return bucket ? `the scope “${bucket.name}”` : 'the project root'
}

/**
 * Every local branch as a peer, minus the branches a checkout holds: those are
 * offered by that checkout instead.
 */
function branchOptions(branches: GitBranchInfo[]): GitSyncPeerOption[] {
  return branches
    .filter(
      (branch) =>
        branch.kind === 'local' &&
        !branch.current &&
        (branch.worktreePath === null || branch.worktreePath.length === 0)
    )
    .map((branch) => ({
      peer: { kind: 'branch', branch: branch.name } as const,
      label: branch.name,
      branch: branch.name,
      checkout: false,
      self: false,
      path: null
    }))
    .sort((left, right) => left.label.localeCompare(right.label))
}

/**
 * Branch name of every checkout Git reports, keyed by that checkout's path.
 * `git branch` marks only the directory it ran in as current, so every other
 * linked worktree - the project root included - is recovered from the worktree
 * path Git attached to its branch.
 */
function branchByCheckoutPath(branches: GitBranchInfo[], runningKey: string): Map<string, string> {
  const byPath = new Map<string, string>()
  for (const branch of branches) {
    if (branch.kind !== 'local') continue
    if (branch.current) {
      byPath.set(runningKey, branch.name)
      continue
    }
    if (branch.worktreePath && branch.worktreePath.length > 0) {
      byPath.set(worktreePathKey(branch.worktreePath), branch.name)
    }
  }
  return byPath
}
