import type { PendingAgentQuestionRequest, PermissionRequest, Thread } from './types'

/** The links that make one thread answerable to another: its owner, or the
 *  conversation that dispatched it. */
export type DelegationChainLink = Pick<Thread, 'id' | 'coordinatorThreadId' | 'dispatchOrigin'>

/** How far a delegation chain is walked, so a loop can never hang a read. */
const MAX_DELEGATION_CHAIN_HOPS = 5

/**
 * The conversation a delegation chain hangs from: the one a person opened.
 *
 * Two shapes hang work off a thread. A dispatched run records the thread that
 * asked for it in `dispatchOrigin`, usually in another project. A worker, an
 * auditor or a pawn carries its owner in `coordinatorThreadId` and lives in that
 * owner's own project. Either can itself hang from another thread, so the walk
 * follows whichever link each step has and stops at a thread that has neither.
 *
 * That root is where a pending card is drawn and where a notice must land, no
 * matter how deep the chain goes. The walk is bounded, and a repeated id ends it,
 * so a chain that loops can never spin.
 */
export async function delegationChainRoot<T extends DelegationChainLink>(
  thread: T,
  lookup: (threadId: string) => T | null | undefined | Promise<T | null | undefined>
): Promise<T> {
  let current = thread
  const seen = new Set<string>([thread.id])
  for (let hop = 0; hop < MAX_DELEGATION_CHAIN_HOPS; hop++) {
    const parentId = current.coordinatorThreadId ?? current.dispatchOrigin?.initiatorThreadId
    if (parentId === undefined || seen.has(parentId)) return current
    seen.add(parentId)
    const parent = await lookup(parentId)
    if (!parent) return current
    current = parent
  }
  return current
}

/**
 * The attention work started from a conversation is asking for, as that
 * conversation sees it.
 *
 * A worker, an auditor, a pawn and a dispatched run have no row the user is
 * expected to find: an orchestration child never appears in a list at all, and a
 * dispatched run is not the user's own work. Their question, secret or permission
 * is drawn in the conversation at the head of their delegation chain, as the same
 * card the child thread shows. The card is the app's own, so an answer given in
 * either place settles the one request, and no agent has to relay a decision on
 * the user's behalf.
 *
 * The mirror is a read, never a copy: `projectId` and `threadId` are the blocked
 * thread's, and every card submits against them, which is what makes the two
 * surfaces one request instead of two.
 */
export interface DelegatedAttentionEntry {
  kind: 'question' | 'secret' | 'permission' | 'retry'
  /** The blocked thread that owns the request. Answers go to these ids. */
  projectId: string
  threadId: string
  /** The blocked thread's title, which is the label the card wears. */
  threadTitle: string
  /** Who the blocked thread works as, so the label can wear its mark. */
  assistantId?: string
  requestId: string
  /** Set for `question` and `secret`: the question card's own payload, untouched. */
  question?: PendingAgentQuestionRequest
  /** Set for `permission`: the permission card's own payload, untouched. */
  permission?: PermissionRequest
  /**
   * Set for `retry`: a thread parked on a provider wait. It is not a question
   * anyone has to answer, so it carries the moment the thread resumes by itself
   * and why, which is what the conversation has to know to stop assuming the work
   * is running.
   */
  retry?: {
    /** When the wait is admitted again. Absent for a wait only a person ends. */
    retryAt?: number
    /** Provider-neutral failure kind, for the notice's wording. */
    issueKind: string
    /** The provider's own message, already trimmed for display. */
    message: string
  }
}
