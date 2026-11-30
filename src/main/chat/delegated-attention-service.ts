import { delegationChainRoot } from '../../lib/delegated-attention'
import type { DelegatedAttentionEntry } from '../../lib/delegated-attention'
import { isOrchestrationChildThread } from '../../lib/types'
import type { ChatEngine } from './chat-engine'
import { Logger } from '../system/logger'

/**
 * The attention work started from a conversation is asking for, mirrored into
 * that conversation.
 *
 * A dispatched run, a worker, an auditor and a pawn never wait to be found: the
 * dispatched run is never the user's own work, and the orchestration children
 * have no row of their own at all. Their question, secret, permission or provider
 * wait is drawn in the conversation that owns the work, as the very same card the
 * child thread shows. That is deliberate: the card is the app's own, so an answer
 * given in either place settles the one request, and no agent has to relay a
 * decision on the user's behalf.
 *
 * The mirror is a read, never a copy. Nothing is duplicated and nothing is stored:
 * the pending request stays owned by the child thread, and this only answers which
 * of those requests belong to the conversation the user has open.
 */

/**
 * The root of a delegation chain: the conversation a person actually opened.
 *
 * Reads every hop by id, because a dispatched run can point into another
 * project, so the walk itself lives in the shared module beside the rule
 * (`delegationChainRoot`).
 */
async function chainRoot(
  engine: ChatEngine,
  threadId: string
): Promise<{ projectId: string; threadId: string } | null> {
  const thread = await engine.threadManager.getThreadById(threadId)
  if (!thread) return null
  const root = await delegationChainRoot(thread, (id) => engine.threadManager.getThreadById(id))
  return { projectId: root.projectId, threadId: root.id }
}

/**
 * Every request the threads hanging off this conversation are waiting on.
 *
 * Reads the live pending maps rather than a registry, so what the card shows is
 * exactly what the driver is blocked on. A request whose thread is gone, or whose
 * chain does not lead to this conversation, is not part of the answer, and neither
 * is a request the conversation raised itself: its own card already sits in it.
 */
export async function listDelegatedAttention(
  engine: ChatEngine,
  projectId: string,
  threadId: string
): Promise<DelegatedAttentionEntry[]> {
  const entries: DelegatedAttentionEntry[] = []

  /** The blocked thread's own label, when its chain leads to this conversation. */
  const label = async (
    childProjectId: string,
    childThreadId: string
  ): Promise<{ title: string; assistantId?: string } | null> => {
    if (childProjectId === projectId && childThreadId === threadId) return null
    const root = await chainRoot(engine, childThreadId)
    if (!root || root.projectId !== projectId || root.threadId !== threadId) return null
    const thread = await engine.threadManager.getThread(childProjectId, childThreadId)
    if (!thread) return null
    // Only work that hangs off this conversation is drawn here: a dispatched run
    // (its `dispatchOrigin` names the thread that asked) or an owned worker,
    // auditor or pawn (`coordinatorThreadId` names the thread it answers to). A
    // thread the user opened on their own has no chain to this one and keeps its
    // own card.
    if (!isOrchestrationChildThread(thread) && !thread.dispatchOrigin?.initiatorThreadId) {
      return null
    }
    return {
      title: thread.title,
      ...(thread.assistantId ? { assistantId: thread.assistantId } : {})
    }
  }

  for (const pending of engine.pendingQuestions.values()) {
    const child = await label(pending.request.projectId, pending.request.threadId)
    if (!child) continue
    entries.push({
      kind: pending.request.questions.some((question) => question.secretRequest === true)
        ? 'secret'
        : 'question',
      projectId: pending.request.projectId,
      threadId: pending.request.threadId,
      threadTitle: child.title,
      ...(child.assistantId ? { assistantId: child.assistantId } : {}),
      requestId: pending.request.requestId,
      question: pending.request
    })
  }

  // A dispatched thread parked on a provider wait is reported the same way: the
  // conversation that started the work has to know it is waiting, not running.
  for (const pending of engine.state.retryScheduler?.listPending() ?? []) {
    const child = await label(pending.projectId, pending.threadId)
    if (!child) continue
    entries.push({
      kind: 'retry',
      projectId: pending.projectId,
      threadId: pending.threadId,
      threadTitle: child.title,
      ...(child.assistantId ? { assistantId: child.assistantId } : {}),
      requestId: `retry-${pending.sessionId}`,
      retry: {
        ...(pending.retryAt !== undefined ? { retryAt: pending.retryAt } : {}),
        issueKind: pending.issueKind,
        message: pending.issueMessage
      }
    })
  }

  for (const pending of engine.state.pendingPermissions.values()) {
    const child = await label(pending.session.projectId, pending.session.threadId)
    if (!child) continue
    entries.push({
      kind: 'permission',
      projectId: pending.session.projectId,
      threadId: pending.session.threadId,
      threadTitle: child.title,
      ...(child.assistantId ? { assistantId: child.assistantId } : {}),
      requestId: pending.request.id,
      permission: pending.request
    })
  }

  return entries
}

/** A mirror read that failed, logged so a missing card is never a silent mystery. */
export function logDelegatedAttentionFailure(error: unknown): void {
  Logger.dev('Delegated attention read failed:', error)
}
