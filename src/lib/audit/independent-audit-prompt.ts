/**
 * The user-editable instructions the auditor receives when an independent
 * (spec-less) audit starts. The thread transcript and rework context are
 * appended by the platform, so this text stays focused on what to judge and
 * how to report it.
 */
export const DEFAULT_INDEPENDENT_AUDIT_PROMPT = [
  'Independently audit the current work of this thread.',
  'No specification exists: the transcript below contains the user’s requests and the agent’s final outputs. Treat it as the contract, and verify the delivered work against the repository with read-only tools before reporting.'
].join('\n')

/** The editable starter shown for Engineering, Assignment and Achievement audits. */
export const DEFAULT_ENGINEERING_AUDIT_PROMPT =
  'Independently audit the current project implementation against the approved specification, completed Assignment, or Achievement goal, and verify the delivered work against the repository with read-only tools before reporting.'

export interface IndependentAuditPromptInput {
  /** The user's edited instructions; empty or missing uses the default. */
  instructions?: string
  transcript: string
  previousReport?: {
    version: number
    path: string
  }
}

/** Resolve the instructions shown in the editor and sent to the auditor. */
export function resolveIndependentAuditPrompt(instructions?: string): string {
  return resolveAuditorInstructions(instructions, DEFAULT_INDEPENDENT_AUDIT_PROMPT)
}

/** Use the user's edited instructions, or the audit kind's built-in fallback. */
export function resolveAuditorInstructions(
  instructions: string | undefined,
  fallback: string
): string {
  const trimmed = instructions?.trim()
  return trimmed ? trimmed : fallback
}

/** Build the complete prompt handed to the auditor for one independent run. */
export function buildIndependentAuditPrompt(input: IndependentAuditPromptInput): string {
  const instructions = resolveIndependentAuditPrompt(input.instructions)
  return [
    instructions,
    ...(input.previousReport
      ? [
          '',
          `This is a rework-verification pass. A previous audit report (v${input.previousReport.version}) exists at ${input.previousReport.path}; read it first. The transcript below also contains the rework instructions and the agent’s latest response that acted on that report.`,
          'Judge this run against the previous report: keep every previous finding that is still unresolved (same id, updated evidence), omit findings the rework resolved, report new findings the rework introduced, and state the resolution outcome of every previous finding in the executive summary. Re-run the applicable verification checks against the reworked files.'
        ]
      : []),
    '',
    'Thread transcript:',
    '',
    input.transcript
  ].join('\n')
}
