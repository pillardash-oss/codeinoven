import type { AgentMessage, AgentPart } from '../../../lib/types'
import type { CliLineParseContext } from '../persistent-cli-driver'
import { tokenUsage } from './claude-usage'
import { record, string, summaryText } from './claude-values'

/** Claude Code tool, sub-agent, reasoning, and assistant part construction. */

/**
 * Marker the Claude Code CLI returns as an Agent tool_result when the call was
 * queued as a background task instead of running synchronously. The tool call
 * "completes" instantly, but the CLI keeps the turn process alive and later
 * injects the agent's <task-notification> as a new prompt in the SAME process,
 * so that process still needs a live stdin for can_use_tool control responses
 * (AskUserQuestion and permission prompts) after the first result arrives.
 */
export const CLAUDE_ASYNC_AGENT_LAUNCH_MARKER = 'Async agent launched successfully'

/**
 * How a Bash call's result says the command stopped being work the turn waits
 * on.
 *
 * Two shapes are both real: the model asked for a background run, or the CLI
 * moved a slow foreground command to the background itself once it passed its
 * own timeout. Either way the CLI keeps this process alive, wakes it when the
 * command ends, and every tool approval in that wake travels back on this same
 * stdin. A turn that ended its input at the next result could not answer the
 * wake: the commit it tried next came back as "Tool permission stream closed
 * before response received", which reads as `AbortError: Stream closed`.
 */
const CLAUDE_BACKGROUNDED_COMMAND = [
  /moved to the background \([^)]*ID:\s*([A-Za-z0-9_-]+)\)/u,
  /Command running in background with ID:\s*([A-Za-z0-9_-]+)/u
]

/** The CLI's id for a command this tool call handed to the background. */
export function claudeBackgroundedCommandId(output: string | undefined): string | undefined {
  if (!output) return undefined
  for (const pattern of CLAUDE_BACKGROUNDED_COMMAND) {
    const found = pattern.exec(output)?.[1]
    if (found) return found
  }
  return undefined
}

/**
 * The text of a `user` record, whichever shape the transport used.
 *
 * The CLI resumes a finished turn by injecting a user message of its own (a
 * background command or agent reporting back), and the stream sends it either
 * as a bare string or wrapped in text blocks. Reading both is what lets the
 * driver tell a self-wake from the tool results it answers inside a turn.
 */
export function claudeUserRecordText(entry: Record<string, unknown> | undefined): string {
  const message = record(entry?.['message'])
  const content = message?.['content']
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => string(record(block)?.['text']) ?? '')
    .filter((text) => text.length > 0)
    .join('\n')
}

export function toolPart(
  messageId: string,
  callId: string,
  name: string,
  input: Record<string, unknown>,
  status: 'pending' | 'completed' | 'error',
  output?: string
): AgentPart {
  return {
    type: 'tool',
    id: `claude-tool-${callId}`,
    messageID: messageId,
    callID: callId,
    tool: name,
    state: { status, input, output }
  }
}

export function isClaudeSubagentTool(name: string): boolean {
  return name === 'Agent' || name === 'Task'
}

export function claudeSubagentPart(
  messageId: string,
  callId: string,
  name: string,
  input: Record<string, unknown>,
  status: 'pending' | 'running' | 'completed' | 'error',
  output?: string
): AgentPart {
  const description =
    string(input['description']) ?? string(input['name']) ?? string(input['subagent_type']) ?? name
  return {
    type: 'subagent',
    id: `claude-subagent-${callId}`,
    messageID: messageId,
    callID: callId,
    activity: {
      status,
      agent: string(input['subagent_type']) ?? string(input['agent']) ?? name,
      description,
      prompt: string(input['prompt']),
      harnessId: 'claude-code',
      providerTaskId: callId,
      modelId: string(input['model']),
      background: input['run_in_background'] === true || input['background'] === true,
      ...(output ? { output } : {}),
      ...(status === 'error' ? { error: output ?? 'Claude sub-agent task failed' } : {})
    }
  }
}

/**
 * The forwarded text of a sub-agent's newest message.
 *
 * `--forward-subagent-text` delivers every sub-agent assistant message on the
 * parent stream, but the part keeps only the message it just reported: the
 * transcript is accumulated by the panel while it is open, because a run nobody
 * is watching must cost one bounded record, never a growing one.
 */
export function partFromBlock(
  messageId: string,
  block: Record<string, unknown>,
  index: number
): AgentPart | null {
  const type = string(block['type'])
  if (type === 'text') {
    return {
      type: 'text',
      id: `claude-text-${messageId}-${index}`,
      messageID: messageId,
      text: string(block['text']) ?? ''
    }
  }
  if (type === 'thinking') {
    const summary = summaryText(block['summary'])
    return {
      type: 'reasoning',
      id: `claude-thinking-${messageId}-${index}`,
      messageID: messageId,
      text: string(block['thinking']) ?? '',
      ...(summary ? { summary } : {})
    }
  }
  if (type === 'tool_use') {
    const callId = string(block['id']) ?? `claude-call-${messageId}-${index}`
    const name = string(block['name']) ?? 'unknown'
    const input = record(block['input']) ?? {}
    // AskUserQuestion is handled exclusively through the native can_use_tool
    // control request. Promoting it here too would race that control event
    // and register a second, differently-keyed question.asked, showing the
    // same question set twice.
    if (name === 'AskUserQuestion') return null
    if (isClaudeSubagentTool(name)) {
      return claudeSubagentPart(messageId, callId, name, input, 'pending')
    }
    return toolPart(messageId, callId, name, input, 'pending')
  }
  return null
}

export function findToolPart(
  context: CliLineParseContext,
  callId: string
): Extract<AgentPart, { type: 'tool' }> | undefined {
  for (const message of [...context.session.messages].reverse()) {
    const part = message.parts.find(
      (candidate): candidate is Extract<AgentPart, { type: 'tool' }> =>
        candidate.type === 'tool' && candidate.callID === callId
    )
    if (part) return part
  }
  return undefined
}

export function findSubagentPart(
  context: CliLineParseContext,
  callId: string
): Extract<AgentPart, { type: 'subagent' }> | undefined {
  for (const message of [...context.session.messages].reverse()) {
    const part = message.parts.find(
      (candidate): candidate is Extract<AgentPart, { type: 'subagent' }> =>
        candidate.type === 'subagent' && candidate.callID === callId
    )
    if (part) return part
  }
  return undefined
}

export function activeClaudeSubagentParts(
  context: CliLineParseContext,
  background: boolean
): Extract<AgentPart, { type: 'subagent' }>[] {
  return context.session.messages.flatMap((message) =>
    message.parts.filter(
      (part): part is Extract<AgentPart, { type: 'subagent' }> =>
        part.type === 'subagent' &&
        part.activity.background === background &&
        (part.activity.status === 'pending' || part.activity.status === 'running')
    )
  )
}

export function messageFromAssistant(message: Record<string, unknown>): AgentMessage {
  const messageId = string(message['id']) ?? `claude-assistant-${Date.now()}`
  const content = Array.isArray(message['content']) ? message['content'] : []
  const parts: AgentPart[] = []
  const now = Date.now()
  // Block indexes are counted per type, never by position in the content array.
  // Claude Code re-emits the same assistant message with a *different* block
  // layout: a record that arrives while a thinking block is still streaming
  // holds only `[text]`, and the settled record holds `[thinking, text, ...]`.
  // A positional index put the same text at 0 in the first record and at 1 in
  // the second, so merging the two records by id kept both and the trace drew
  // the identical paragraph twice. Counting per type anchors the id to the
  // block's own content, so the later record overwrites the earlier one.
  const blockCounts = new Map<string, number>()
  for (const blockValue of content) {
    const block = record(blockValue)
    if (!block) continue
    const type = string(block['type']) ?? ''
    const index = blockCounts.get(type) ?? 0
    blockCounts.set(type, index + 1)
    const part = partFromBlock(messageId, block, index)
    if (part) parts.push(part)
  }
  const tokens = tokenUsage(message['usage'])
  // Claude Code reports the model that actually answered on every assistant
  // record. Keep it beside the selected id: the conversation may run `default`
  // or an alias, and only this id can be priced.
  const reportedModel = string(message['model'])
  return {
    id: messageId,
    role: 'assistant',
    parts,
    createdAt: now,
    ...(tokens ? { tokens } : {}),
    ...(reportedModel ? { pricingModelId: reportedModel } : {})
  }
}

export function latestAssistant(context: CliLineParseContext): AgentMessage | undefined {
  return [...context.session.messages].reverse().find((message) => message.role === 'assistant')
}

export function mergeAssistantRecord(existing: AgentMessage, incoming: AgentMessage): AgentMessage {
  const parts = new Map(existing.parts.map((part) => [part.id, part]))
  for (const part of incoming.parts) parts.set(part.id, part)
  return {
    ...existing,
    ...incoming,
    createdAt: existing.createdAt,
    parts: [...parts.values()]
  }
}
