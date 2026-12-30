import type { AgentSubagentActivity, AgentToolStatus } from '$shared/types'

/**
 * Presentation rules shared by every sub-agent surface (working-trace
 * dropdown, trace card, sub-agent session header, tab title).
 *
 * One delegated worker is described the same way everywhere: what task it was
 * given, which model runs it, whether it blocks the parent, and how long it has
 * been going. Keeping the wording here means the compact dropdown row and the
 * full session header can never disagree about the same worker.
 */

/** Only used when a harness reports no delegated task at all. */
export const SUBAGENT_FALLBACK_LABEL = 'Sub-agent'

/**
 * The name of the work, not the name of the worker.
 *
 * A harness reports two strings: the agent definition that ran the task
 * (`general-purpose` in Claude Code, `explore` in Pi) and the delegated task
 * itself. The task is what the reader is looking for, so it wins; the agent
 * definition becomes a secondary chip (see `subagentAgentType`). Pi names both
 * fields after the purpose, so its label is unchanged.
 */
export function subagentTaskLabel(activity: AgentSubagentActivity): string {
  const description = activity.description?.trim()
  if (description) return description
  const agent = activity.agent?.trim()
  if (agent) return agent
  return SUBAGENT_FALLBACK_LABEL
}

/**
 * The agent definition that ran the task, humanized, whenever it says something
 * the label does not already say. `null` when the harness repeats itself.
 */
export function subagentAgentType(activity: AgentSubagentActivity): string | null {
  const agent = activity.agent?.trim()
  if (!agent || agent === subagentTaskLabel(activity)) return null
  const words = agent.replaceAll('-', ' ').replaceAll('_', ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * The longer task text, or null when it would only repeat the label. Pi names
 * both fields after the purpose, so most rows need no second line.
 */
export function subagentTaskDetail(activity: AgentSubagentActivity): string | null {
  const description = activity.description?.trim()
  if (!description || description === subagentTaskLabel(activity)) return null
  return description
}

/**
 * Model that runs the worker. Harnesses report ids as `provider/model`; the
 * compact form drops the provider half, which the detail header shows
 * separately.
 */
export function subagentModelLabel(
  activity: AgentSubagentActivity,
  compact = false
): string | null {
  const model = activity.modelId?.trim()
  if (!model) return null
  if (!compact) return model
  const separator = model.lastIndexOf('/')
  return separator >= 0 && separator < model.length - 1 ? model.slice(separator + 1) : model
}

/** True while the delegated worker is still executing. */
export function subagentIsRunning(activity: AgentSubagentActivity): boolean {
  return activity.status === 'running'
}

/** Status wording. The icon beside it carries the same meaning visually. */
export function subagentStatusLabel(status: AgentToolStatus): string {
  switch (status) {
    case 'running':
      return 'Working'
    case 'completed':
      return 'Completed'
    case 'error':
      return 'Failed'
    case 'aborted':
      return 'Stopped'
    default:
      return 'Starting'
  }
}

/** Token color per lifecycle state, so every surface tints it identically. */
export const SUBAGENT_STATUS_TONE: Record<AgentToolStatus, string> = {
  running: 'text-info',
  completed: 'text-success',
  error: 'text-danger',
  aborted: 'text-dimmed',
  pending: 'text-dimmed'
}

/**
 * Whether a status means the worker's life is over, whatever its outcome.
 * Used to decide when a surface may freeze a duration or replace a live
 * spinner with a terminal state.
 */
export function subagentStatusIsTerminal(status: AgentToolStatus): boolean {
  return status === 'completed' || status === 'error' || status === 'aborted'
}

/**
 * Mode wording for the worker. A background worker outlives the tool call that
 * spawned it; an inline worker blocks the parent agent until it returns.
 */
export function subagentModeLabel(background: boolean): string {
  return background ? 'Background' : 'Inline'
}

/** Why the mode matters, used as the chip's tooltip. */
export function subagentModeTitle(background: boolean): string {
  return background
    ? 'Background sub-agent: it keeps running while the parent agent continues'
    : 'Inline sub-agent: the parent agent waits for it to finish'
}

/** Visible kind label for a delegated worker: a pawn thread or a nested sub-agent. */
export function workerKindLabel(activity: AgentSubagentActivity): 'Pawn' | 'Sub-agent' {
  return activity.pawn === true ? 'Pawn' : 'Sub-agent'
}

/** Tooltip for the worker kind label. */
export function workerKindTitle(activity: AgentSubagentActivity): string {
  return activity.pawn === true
    ? 'Pawn agent: an independent worker thread that opens its own thread'
    : 'Sub-agent: a nested worker confined to the turn that spawned it'
}
