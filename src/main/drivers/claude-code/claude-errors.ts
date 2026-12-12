import type {
  AgentProviderIssue,
  AgentProviderIssueKind,
  AgentRateLimitWindow
} from '../../../lib/types'
import {
  classifyProviderIssue,
  isWindowLimitPhrase,
  parseClockResetAt,
  parseUsageResetAt,
  presentProviderError
} from '../../../lib/provider-issue'

/** Claude Code limit notices, result failures, and API retry classification. */

/**
 * The reset time a Claude Code limit notice states, e.g. "resets 6am
 * (Africa/Lagos)". The shared parser owns the wording and the zone: Claude omits
 * the minutes and names the clock's zone, and both used to be lost here.
 */
export function claudeSessionLimitResetAt(message: string, now = Date.now()): number | undefined {
  return parseClockResetAt(message, now)
}

export function claudeSessionLimitIssue(
  error: string | undefined,
  rateLimits: AgentRateLimitWindow[]
): AgentProviderIssue | undefined {
  if (!error) return undefined
  // Claude Code words the same refused turn two ways: "You've hit your session
  // limit" for the five-hour window and "You've hit your weekly limit" for the
  // seven-day one. Only the first phrasing was recognised here, so a weekly cap
  // reached its `result` record with no issue at all and the turn fell through
  // to the generic process-exit failure.
  const reachedSessionLimit =
    /(?:you(?:'|’)ve|you have) hit your session limit|session limit reached/iu.test(error)
  if (!reachedSessionLimit && !isWindowLimitPhrase(error)) return undefined
  const retryAt =
    rateLimits.find((limit) => limit.resetsAt !== undefined)?.resetsAt ??
    claudeSessionLimitResetAt(error)
  return {
    kind: 'quota',
    message: presentProviderError(error).message,
    rawError: error,
    harnessId: 'claude-code',
    retryable: retryAt !== undefined,
    ...(retryAt === undefined ? {} : { retryAt })
  }
}

/**
 * `result`-type turn failures that aren't a session-limit notice (e.g. "Fable
 * 5 requires usage credits. Run /usage-credits to continue or switch models
 * with /model.") otherwise reach the UI as a bare string with no `issue`,
 * which renders as a generic "Agent output error" instead of the billing
 * card that lets the user switch models. Classify them the same way every
 * other driver does.
 */
/**
 * Human-readable text for a `result` record that carried no `result` field.
 *
 * Claude Code ends a turn it could not run with a machine subtype and no
 * message (an interrupted query while the session was still starting reports
 * `error_during_execution` with an empty `result`). The stream fold used to
 * fall back to the bare subtype, so the thread showed the literal token
 * "error_during_execution" with no cause and no next step. A subtype is never
 * user copy: known ones get a real sentence, unknown ones get a generic one.
 */
export function claudeResultFailure(
  subtype: string | undefined,
  result: string | undefined
): string | undefined {
  const message = result?.trim()
  if (message) return message
  if (!subtype || subtype === 'success') return undefined
  switch (subtype) {
    case 'error_during_execution':
      return 'Claude Code ended the turn with an execution error before it produced a reply. Retry the message.'
    case 'error_max_turns':
      return 'Claude Code stopped after reaching its maximum number of turns for this prompt.'
    case 'error_max_budget_usd':
      return 'Claude Code stopped after reaching its spending limit for this prompt.'
    case 'error_max_structured_output_retries':
      return 'Claude Code could not produce the requested structured output for this prompt.'
    default:
      return 'Claude Code ended the turn without reporting a result. Retry the message.'
  }
}

export function claudeResultIssue(error: string | undefined): AgentProviderIssue | undefined {
  if (!error) return undefined
  const kind = classifyProviderIssue(error)
  if (kind === 'unknown') return undefined
  const message = presentProviderError(error).message
  const retryAt = kind === 'quota' || kind === 'rate_limit' ? parseUsageResetAt(message) : undefined
  return {
    kind,
    message,
    rawError: error,
    harnessId: 'claude-code',
    retryable: retryAt !== undefined,
    ...(retryAt === undefined ? {} : { retryAt })
  }
}

/**
 * Classify a Claude Code `system`/`api_retry` stream event. The SDK emits this
 * for ANY retryable provider failure   connection errors (no HTTP status),
 * overloaded servers (529), 5xx responses, and 429 rate limiting   so the issue
 * kind must come from the event's `error`/`error_status` rather than treating
 * every retry as an exhausted usage limit.
 */
export function claudeApiRetryKind(
  error: string | undefined,
  statusCode: number | undefined
): AgentProviderIssueKind {
  switch (error) {
    case 'rate_limit':
      return 'rate_limit'
    case 'overloaded':
    case 'server_error':
      return 'provider_unavailable'
    case 'billing_error':
      return 'billing'
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
      return 'authentication'
    default:
      break
  }
  if (statusCode === undefined) return 'network'
  if (statusCode === 429) return 'rate_limit'
  if (statusCode >= 500) return 'provider_unavailable'
  return classifyProviderIssue('', statusCode)
}

/**
 * The CLI's own report that it could not deliver a tool interaction.
 *
 * Every permission reply, question answer and tool result travels to Claude
 * Code on the turn's stdin. When that pipe is already closed the CLI cannot
 * even ask, so it fails the call it was about to make with
 * `Tool permission request failed: AbortError: Tool permission stream closed
 * before response received` and nothing reaches the app first: no card, no
 * event, only this string inside a tool result. Recognizing it is the only way
 * to tell that failure apart from a command that legitimately failed, and to
 * stop treating a dead channel as a fact about the command.
 */
export function claudePermissionStreamClosed(output: string | undefined): boolean {
  if (!output) return false
  return (
    output.includes('Tool permission stream closed before response received') ||
    output.includes('Tool permission request failed: AbortError') ||
    /(?:^|\s)Stream closed(?:\s|$)/u.test(output)
  )
}
