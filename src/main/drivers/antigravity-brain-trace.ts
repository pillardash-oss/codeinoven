/**
 * Parser for Antigravity's durable "brain" transcripts.
 *
 * agy strips thought summaries from headless `stream-json` output: the
 * concatenated `text_delta` stream always equals the final `response`, even
 * when steps consumed hundreds of thinking tokens. The thinking text itself is
 * however persisted per step to
 * `~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`
 * as one JSON object per line, written incrementally as the run progresses.
 *
 * `PLANNER_RESPONSE` entries carry the model's raw `thinking` text for that
 * step; `step_index` matches the `step_index` agy streams in `step_update`
 * records, so brain entries join onto the streamed step timeline directly.
 *
 * This file describes an undocumented internal format and may change in any
 * agy release. The parser is therefore tolerant: unexpected shapes degrade to
 * "no thinking available" and callers keep the timed-only entries.
 */

import { isQuestionToolName, parseRecord } from '../../lib/agent-interactions'

/** agy release whose transcript shape this parser was verified against. */
export const VERIFIED_AGY_VERSION = '1.1.26'

/** One question tool call persisted on a brain transcript step. */
export interface BrainTraceQuestion {
  tool: string
  input: Record<string, unknown>
}

/** One joinable brain transcript entry. */
export interface BrainTraceEntry {
  /** Streamed step this entry belongs to (matches `step_update.step_index`). */
  stepIndex: number
  /** Raw model thinking text for the step. */
  thinking?: string
  /** Structured question tool call for the step, when agy persisted one. */
  question?: BrainTraceQuestion
}

function questionToolCall(entry: Record<string, unknown>): BrainTraceQuestion | undefined {
  const calls = entry['tool_calls']
  if (!Array.isArray(calls)) return undefined
  for (const rawCall of calls) {
    const call = parseRecord(rawCall)
    if (!call) continue
    const tool = typeof call['name'] === 'string' ? call['name'] : undefined
    if (!tool || !isQuestionToolName(tool)) continue
    return { tool, input: parseRecord(call['args']) ?? {} }
  }
  return undefined
}

/**
 * Parse one brain transcript JSONL line into the trace join shape. Returns
 * null for anything that is not a settled entry with both a usable step index
 * and thinking text   only what joins confidently is surfaced.
 */
export function parseBrainTraceLine(line: string): BrainTraceEntry | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.charAt(0) !== '{') return null
  let value: unknown
  try {
    value = JSON.parse(trimmed) as unknown
  } catch {
    return null
  }
  if (value === null || typeof value !== 'object') return null
  const entry = value as Record<string, unknown>
  const stepIndex = entry['step_index']
  if (typeof stepIndex !== 'number' || !Number.isSafeInteger(stepIndex) || stepIndex < 0) {
    return null
  }
  const rawThinking = entry['thinking']
  const thinking =
    typeof rawThinking === 'string' && rawThinking.length > 0 ? rawThinking : undefined
  // Headless agy answers its own `ask_question` tool call immediately, so the
  // brain transcript is the only place the question survives. Capture it on
  // the same step entry that carries the model's thinking for that step.
  const question = questionToolCall(entry)
  if (!thinking && !question) return null
  return {
    stepIndex,
    ...(thinking ? { thinking } : {}),
    ...(question ? { question } : {})
  }
}
