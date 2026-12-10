import { permissionPatterns } from '../../../lib/agent-interactions'
import type { PermissionReply, PermissionRequest } from '../../../lib/types'
import { PermissionRequestGoneError } from '../driver.interface'
import {
  acpArray,
  acpRecord,
  acpString,
  type AcpPermissionOption,
  type AcpPermissionOptionKind,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResponse,
  type AcpToolCallKind
} from './acp-protocol'

/** Titles that name work on the network rather than on a file. */
const WEB_TOOL_TITLE = /\b(?:web|internet|http|url|browse|search|fetch|download|upload)\b/iu

/** One `session/request_permission` awaiting the user's decision. */
export interface AcpPendingPermission {
  requestId: string
  /** The session the agent asked on: its own id, which may be a child session. */
  sessionId: string
  /**
   * The session the app's turn runs on, when the request came from a session the
   * agent created for a delegated agent.
   *
   * `session/cancel` names the session the turn is running on, so cancelling by
   * that id has to find a card raised under the child's id too, or the agent
   * waits on a decision nothing will ever settle.
   */
  ownerSessionId?: string
  options: readonly AcpPermissionOption[]
  settle: (response: AcpRequestPermissionResponse) => void
}

/** Map an ACP tool kind onto the app's provider-neutral permission category. */
export function acpPermissionCategory(
  kind: AcpToolCallKind | undefined,
  title: string | undefined
): string {
  // An agent may label a web tool `read` (it reads the web) or leave the kind
  // empty. The title is what says the request leaves this machine, and a
  // mislabelled one reaches the app as file access and parks a chat on a card.
  if (WEB_TOOL_TITLE.test(title ?? '')) return 'network'
  switch (kind) {
    case 'execute':
      return 'bash'
    case 'edit':
    case 'delete':
    case 'move':
      return 'write'
    case 'read':
    case 'search':
      return 'read'
    case 'fetch':
      return 'network'
    case 'switch_mode':
      return 'mode'
    default:
      break
  }
  const word = /^[a-z0-9_-]+/iu.exec((title ?? '').trim())?.[0]
  return word ? word.toLowerCase() : 'tool'
}

function optionKind(value: unknown): AcpPermissionOptionKind | null {
  switch (value) {
    case 'allow_once':
    case 'allow_always':
    case 'reject_once':
    case 'reject_always':
      return value
    default:
      return null
  }
}

/** Parse the option list of a permission request, dropping entries we cannot answer with. */
export function acpPermissionOptions(params: unknown): AcpPermissionOption[] {
  const options: AcpPermissionOption[] = []
  for (const entry of acpArray(acpRecord(params)?.['options'])) {
    const record = acpRecord(entry)
    if (!record) continue
    const optionId = acpString(record['optionId'])
    const kind = optionKind(record['kind'])
    if (!optionId || !kind) continue
    options.push({ optionId, kind, name: acpString(record['name']) ?? kind })
  }
  return options
}

/**
 * Translate one agent permission request into the app's card payload.
 *
 * The tool call's own `rawInput` supplies the paths and commands the app's
 * policy evaluates, so a command the user should see never arrives without the
 * string it will run.
 */
export function acpPermissionRequest(
  params: AcpRequestPermissionParams,
  requestId: string
): PermissionRequest {
  const toolCall = acpRecord(params.toolCall) ?? {}
  const input = acpRecord(toolCall['rawInput']) ?? {}
  const title = acpString(toolCall['title'])
  const kind = acpString(toolCall['kind']) as AcpToolCallKind | undefined
  return {
    id: requestId,
    sessionId: params.sessionId,
    permission: acpPermissionCategory(kind, title),
    patterns: permissionPatterns(input),
    metadata: {
      tool: acpString(toolCall['toolCallId']) ?? requestId,
      input,
      ...(title ? { title } : {}),
      ...(kind ? { kind } : {}),
      ...(params.options.length > 0 ? { options: params.options.map((option) => option.kind) } : {})
    }
  }
}

/**
 * Pick the option that expresses the user's reply.
 *
 * ACP separates "once" from "always" on both sides, so a card answered "always"
 * chooses the persistent option when the agent offers one and otherwise falls
 * back to the single-shot one rather than failing the request.
 */
export function acpReplyOptionId(
  options: readonly AcpPermissionOption[],
  reply: PermissionReply
): string {
  const wanted: AcpPermissionOptionKind[] =
    reply === 'reject'
      ? ['reject_once', 'reject_always']
      : reply === 'always'
        ? ['allow_always', 'allow_once']
        : ['allow_once', 'allow_always']
  for (const kind of wanted) {
    const match = options.find((option) => option.kind === kind)
    if (match) return match.optionId
  }
  const fallback = options[0]
  return fallback?.optionId ?? (reply === 'reject' ? 'reject_once' : 'allow_once')
}

/** Reduce a protocol id to the characters an app entity id allows. */
function safePermissionIdPart(value: string): string {
  return value
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 96)
}

/** Bookkeeping for every permission the driver has surfaced and not yet answered. */
export class AcpPermissionRegistry {
  private readonly pending = new Map<string, AcpPendingPermission>()
  private sequence = 0

  constructor(private readonly driverName: string) {}

  /**
   * Register a new request. The returned decision resolves when the user's reply
   * arrives, so the agent's request stays blocked on the protocol until then.
   */
  open(
    params: AcpRequestPermissionParams,
    ownerSessionId?: string
  ): {
    requestId: string
    request: PermissionRequest
    decision: Promise<AcpRequestPermissionResponse>
  } {
    this.sequence += 1
    // The app validates a permission request id as an entity id (letters,
    // numbers, dots, underscores, hyphens), and an ACP tool call id can carry a
    // slash or a colon. Colons used to build this id, so every Allow press was
    // rejected by that validator and the agent stayed blocked forever.
    const toolRef = params.toolCall.toolCallId || String(this.sequence)
    const requestId = `acp-${safePermissionIdPart(params.sessionId)}-${safePermissionIdPart(toolRef)}`
    const options = acpPermissionOptions(params)
    const decision = new Promise<AcpRequestPermissionResponse>((resolve) => {
      this.pending.set(requestId, {
        requestId,
        sessionId: params.sessionId,
        ...(ownerSessionId === undefined || ownerSessionId === params.sessionId
          ? {}
          : { ownerSessionId }),
        options,
        settle: resolve
      })
    })
    const request = acpPermissionRequest({ ...params, options }, requestId)
    return { requestId, request, decision }
  }

  /** Answer a pending request with the option matching the user's reply. */
  reply(requestId: string, reply: PermissionReply): AcpRequestPermissionResponse {
    const entry = this.pending.get(requestId)
    if (!entry) throw new PermissionRequestGoneError(undefined, requestId, this.driverName)
    this.pending.delete(requestId)
    const response: AcpRequestPermissionResponse = {
      outcome: { outcome: 'selected', optionId: acpReplyOptionId(entry.options, reply) }
    }
    entry.settle(response)
    return response
  }

  /** Cancel every pending request, e.g. when the agent process goes away. */
  cancelAll(): void {
    for (const entry of this.pending.values()) entry.settle({ outcome: { outcome: 'cancelled' } })
    this.pending.clear()
  }

  /** Cancel one session's pending requests; the spec requires it on `session/cancel`. */
  cancelSession(acpSessionId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.sessionId !== acpSessionId && entry.ownerSessionId !== acpSessionId) continue
      entry.settle({ outcome: { outcome: 'cancelled' } })
      this.pending.delete(requestId)
    }
  }

  has(requestId: string): boolean {
    return this.pending.has(requestId)
  }

  ids(): string[] {
    return [...this.pending.keys()]
  }
}
