import {
  DEFAULT_SCOPE_BUCKET_ID,
  isManagedScopeRoot,
  scopeRootIdentity,
  type ScopeBucket,
  type Thread
} from './types'
import { isThreadBusyStatus } from './thread-status-policy'

/**
 * The app refusing to change a thread's scope in a state the user resolves by
 * acting: stopping the turn whose checkout the move would take away.
 *
 * It is an ordinary `Error` because it must cross the manager boundary like any
 * other refusal, but the IPC transport converts it to
 * `ThreadScopeMoveResult` data instead of rejecting, because Electron logs every
 * rejected `ipcMain.handle` call and this is user feedback, not an app failure.
 */
export class ScopeSwapRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ScopeSwapRefusal'
  }
}

/**
 * Who is changing the thread's scope.
 *
 * `user` is a person acting on the board: the composer, a drag, or the Change
 * Scope dialog. Such a move can be asked for at any moment, and nothing in the
 * request says the next turn is the one that should start in the new checkout,
 * so a live thread is refused.
 *
 * `agent` is the `cio:scope` tool handing the thread it is running in the
 * checkout it just built, which is the request that created the isolation in the
 * first place. It cannot arrive at an arbitrary moment   an agent only acts
 * inside a turn   and it names the scope the thread is meant to continue in, so
 * the user-facing refusal would leave every agent-created scope without its
 * thread while the very turn that asked for isolation kept writing into the
 * project directory. The running turn keeps the harness root it started with
 * either way, so the switch lands where the tool says it does: the next turn.
 */
export type ScopeSwapInitiator = 'user' | 'agent'

export interface ScopeSwapRuleInput {
  /** The thread as it is stored now, before the move. */
  thread: Pick<Thread, 'scopeBucketId' | 'status'>
  /** The scope the write would move the thread to. */
  targetBucketId: string
  /** The project's scope board buckets, or an empty list while it is unknown. */
  buckets: readonly ScopeBucket[]
  /** Who asks for the move. Missing means a person acting on the board. */
  initiator?: ScopeSwapInitiator
}

/**
 * Why a thread may not change scope right now, or `null` when the move is fine.
 *
 * A scope carries the thread's project root. While the thread works, that root is
 * the directory its run has open: a move that hands it a different checkout
 * re-derives its working directory out from under the turn. The result is a turn
 * that keeps writing into a checkout the thread no longer belongs to, plus a
 * worktree the lifecycle may then consider free while a run still lives in it.
 *
 * So the rule is about the root, not about which side of the move is a worktree:
 * a working thread may not move onto a scope that resolves anywhere else, into a
 * worktree or out of one. A move between scopes that share the project directory
 * changes no root and stays free, and every move is free once the thread settles,
 * whether it is done, interrupted, or parked on the user.
 *
 * One rule, three callers: the main-process guard that enforces it, the renderer
 * that answers a refused drag with a toast instead of a round trip, and the
 * Change Scope dialog that greys out the targets this rule refuses. The renderer
 * runs it first so the user hears about the refusal immediately, and the guard
 * runs it again because no surface may bypass it.
 */
export function scopeSwapRefusal(input: ScopeSwapRuleInput): string | null {
  const currentBucketId = input.thread.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID
  if (input.targetBucketId === currentBucketId) return null
  // The agent path is not a person acting on the board mid-run: see
  // {@link ScopeSwapInitiator}. On the board a busy thread is refused because the
  // move would strand the run in the root it already opened; an agent asking for
  // its own scope is the request that opened the checkout, and it is told the
  // switch takes effect from the next turn.
  if ((input.initiator ?? 'user') === 'agent') return null
  if (!isThreadBusyStatus(input.thread.status)) return null

  const current = input.buckets.find((bucket) => bucket.id === currentBucketId)
  const target = input.buckets.find((bucket) => bucket.id === input.targetBucketId)
  if (!current || !target) return null
  if (scopeRootIdentity(current.root) === scopeRootIdentity(target.root)) return null

  if (isManagedScopeRoot(current.root)) {
    return `Stop this thread before moving it out of "${current.name}": that scope's worktree is the project root this run is using.`
  }

  return `Stop this thread before moving it into "${target.name}": that scope's worktree would replace the project root this run is using.`
}
