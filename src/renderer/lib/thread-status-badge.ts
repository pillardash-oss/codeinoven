import CioClock from '@pdslng/cio-icon/CioClock.svelte'
import CioSubagent from '@pdslng/cio-icon/CioSubagent.svelte'
import {
  isGroupDispatchedRun,
  isThreadAwaitingUser,
  isThreadRetryPaused,
  isThreadWorking,
  type Thread
} from '$shared/types'
import { threadStatusPolicy } from '$shared/thread-status-policy'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import { foreignRuns } from '$lib/stores/foreign-runs.svelte'
import { threadMessages } from '$lib/stores/thread-messages.svelte'
import type { ActionStatusBadge } from '$lib/actions/types'

/**
 * Whether a thread is doing live work right now.
 *
 * A thread parked on the user (a permission, question, or secret card, or a
 * reviewable artifact waiting on them) is never working: no work is being
 * produced, and its harness session stays bound and reports `waiting` for as
 * long as the card is open, so the live run flag cannot answer this question on
 * its own. The parked status is the authority until the user answers, which is
 * the change that leaves the state   reading or opening the thread never
 * clears it.
 *
 * A thread paused on a scheduled retry (`working-paused`, a rate limit or
 * provider wait) is never working either, for the same reason: its session
 * stays bound and reports `waiting` while it parks, so the live run flag would
 * otherwise paint an amber retry as an active blue run on every surface. The
 * paused status is the authority until the retry fires or the user resumes it.
 *
 * Otherwise, once the run state has been settled by a live session (a mounted
 * ThreadView or streamed activity) that flag is authoritative   a stale
 * persisted `planning`/`executing` status must not keep the spinner alive after
 * the turn actually finished. Before anything settles (a fresh app start), the
 * persisted status is the only signal and stands in for genuinely in-flight
 * work. Every status surface reads this one rule so a thread never looks
 * working on one surface and idle on another.
 *
 * A turn another instance owns is the exception, and it is the one case this
 * window cannot settle from its own run state: it never sees that process's
 * harness, so the entry it holds is only a projection of the shared stream. That
 * stream stops when the owner ends the turn or the owner dies, and an earlier
 * local run leaves an entry behind too, so outvoting the shared row with it kept
 * a rail badge counting a finished foreign turn as working and hid a live one as
 * idle. The shared row is the one source both instances write, so for a foreign
 * turn it decides, and the stream only refines what that window renders.
 */
export function isThreadLiveWorking(thread: Thread): boolean {
  if (isThreadAwaitingUser(thread) || isThreadRetryPaused(thread)) return false
  const rowWorking = Boolean(thread.sessionId) && isThreadWorking(thread)
  if (foreignRuns.isForeign(thread.projectId, thread.id)) return rowWorking
  return agentRuns.hasSettled(thread.projectId, thread.id)
    ? agentRuns.isVisiblyBusy(thread.projectId, thread.id)
    : rowWorking
}

/**
 * Canonical mapping from a thread's resolved state to a command-palette status
 * badge. Mirrors the StatusBadge selectors used by ThreadRow so every thread
 * surface stays colour-consistent. `isWorking` should already reflect any
 * live-settled run state, and it is `isThreadLiveWorking` that decides it, so a
 * thread parked on the user shows its attention dot instead of a spinner.
 */
export function statusBadgeForThread(
  thread: Thread,
  isWorking: boolean,
  queued = false
): ActionStatusBadge {
  // A live turn that is blocked on a worker produces nothing of its own, so its
  // badge is the robot rather than a spinner: still, in the working colour, so
  // the state still reads as live work on every surface. Queued work rides
  // along in the label, because a message waiting behind the turn is still the
  // second fact and not the state.
  if (isWorking && threadMessages.waitsOnSubagents(thread.projectId, thread.id)) {
    return {
      label: queued ? 'Waiting on sub-agents · Queued' : 'Waiting on sub-agents',
      tone: 'working',
      variant: 'icon',
      icon: CioSubagent
    }
  }

  if (queued && !['failed', 'awaiting_approval', 'spec'].includes(thread.status)) {
    return {
      label: isWorking
        ? 'Working · Queued'
        : thread.status === 'working-paused'
          ? 'Waiting to retry · Queued'
          : 'Queued',
      tone: 'working',
      variant: 'icon',
      icon: CioClock
    }
  }

  if (isWorking) {
    return {
      label: thread.status === 'planning' ? 'Working · Planning' : 'Working',
      tone: 'working',
      variant: 'spinner'
    }
  }

  switch (thread.status) {
    case 'working-paused':
      return { label: 'Waiting to retry', tone: 'working-paused', variant: 'spinner' }
    case 'awaiting_approval':
      return { label: threadStatusPolicy(thread.status).label, kind: 'attention' }
    case 'spec':
      return { label: 'Spec ready', stage: 'spec' }
    case 'failed':
      // A failure needs the user whether or not they have opened it: unread is
      // reserved for a completed run nobody has opened (`canMarkThreadUnread`),
      // so the error badge is the state rather than the read mark.
      return { label: 'Needs attention · error', kind: 'error' }
    case 'interrupted':
      return { label: 'Needs attention · interrupted', tone: 'done' }
    case 'completed':
      // A run a group conversation dispatched reports its answer into that
      // group, so its own row is not where the reader meets the result: it never
      // claims the unread mark, because the group is the row that carries it.
      return thread.read || isGroupDispatchedRun(thread)
        ? { label: 'Done', stage: 'done' }
        : { label: 'Unread', stage: 'unread' }
    case 'created':
      return { label: 'New', stage: 'todo' }
    default: {
      // Planning/executing that the live flag has already settled as idle, plus
      // any future status: carry the policy tone so the dot keeps its colour
      // instead of falling back to the neutral one.
      const policy = threadStatusPolicy(thread.status)
      return { label: policy.label, tone: policy.tone }
    }
  }
}
