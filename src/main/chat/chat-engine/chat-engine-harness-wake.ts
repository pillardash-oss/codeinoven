import type { AgentEvent, AgentSessionStatus } from '../../../lib/types'

/**
 * Whether one driver event is a harness starting a turn the app never prompted.
 *
 * Opencode does this on purpose. Its shell tool promises the model that
 * background work "resumes you automatically when the command finishes", and
 * once the job does it resumes the session itself: the completion notification
 * is written into the session as a new execution, so a fresh assistant message
 * is about to stream into a thread the app already considers finished.
 *
 * The event that announces it is the `working` status the execution maps to
 * (`mapOpenCodeV2Event`, `session.execution.started`). Only a session the app
 * did *not* already consider working qualifies: a repeated status inside a live
 * turn says nothing new and must not restart that turn's clocks.
 *
 * Everything that would make the wake wrong is excluded here rather than at the
 * call site, so the rule can be read and tested on its own:
 * - a session the user stopped, or an assignment that was stopped, must stay
 *   stopped rather than resume itself;
 * - an ephemeral session belongs to disposable utility work and is forwarded
 *   through its own trace, never as a thread's turn.
 */
export function isHarnessInitiatedTurn(input: {
  event: AgentEvent
  currentStatus: AgentSessionStatus | undefined
  ephemeral: boolean
  stoppedByUser: boolean
}): boolean {
  const { event } = input
  if (event.type !== 'session.status') return false
  if (event.status.state !== 'working') return false
  if (input.ephemeral) return false
  if (input.stoppedByUser) return false
  return input.currentStatus?.state !== 'working'
}
