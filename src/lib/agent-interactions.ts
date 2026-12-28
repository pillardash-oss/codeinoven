import type { AgentQuestion, AgentQuestionOption } from './types'
import { normalizeQuestionVisual } from './question-visual'

const TODO_TOOL_NAMES = new Set([
  'todo',
  'todos',
  'todowrite',
  'todolist',
  'writetodo',
  'writetodos',
  'updatetodo',
  'updatetodos',
  'updateplan',
  'planupdate',
  'plan',
  'tasklist',
  'tasklistupdate',
  'updatetasklist',
  'checklist',
  'settasks',
  'taskcreate',
  'taskupdate'
])

const QUESTION_TOOL_NAMES = new Set([
  'askuserquestion',
  'requestuserinput',
  'requestinput',
  'question',
  'questions',
  'elicitation',
  'askquestion'
])

const PERMISSION_TOOL_NAMES = new Set([
  'permission',
  'permissions',
  'approval',
  'approvals',
  'requestpermission',
  'requestapproval',
  'toolpermission',
  'canusetool'
])

export function normalizeInteractionName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/gu, '')
}

export function isTodoToolName(value: string): boolean {
  const normalized = normalizeInteractionName(value)
  return (
    TODO_TOOL_NAMES.has(normalized) ||
    [...TODO_TOOL_NAMES].some((name) => normalized.endsWith(name))
  )
}

export function isQuestionToolName(value: string): boolean {
  const normalized = normalizeInteractionName(value)
  return (
    QUESTION_TOOL_NAMES.has(normalized) ||
    [...QUESTION_TOOL_NAMES].some((name) => normalized.endsWith(name))
  )
}

export function isPermissionToolName(value: string): boolean {
  const normalized = normalizeInteractionName(value)
  return (
    PERMISSION_TOOL_NAMES.has(normalized) ||
    [...PERMISSION_TOOL_NAMES].some((name) => normalized.endsWith(name))
  )
}

/**
 * Tools that run model-written code (a script or a notebook cell) and can
 * orchestrate other tools from inside it. Every harness's script runner is
 * listed here so the trace renders code mode the same way for all of them
 * instead of matching one harness's name.
 *
 * `bash` is deliberately absent: running one shell command is not code mode.
 */
const CODE_MODE_TOOL_NAMES = new Set([
  'codemode',
  'runcode',
  'executecode',
  'codeinterpreter',
  'interpreter',
  'repl',
  'notebook',
  'execute',
  'exec'
])

/**
 * The app's own gateway tools, which a harness exposes as `cio_*` calls and can
 * also nest under a namespace (`utilities__cio_util_use` on a harness that
 * prefixes MCP tools). They are named by this app rather than by the harness,
 * so the trace draws them with the app's mark instead of a generic glyph.
 */
export function isCioToolName(value: string): boolean {
  return value
    .toLowerCase()
    .split(/(?:__|[./:\s])/u)
    .some((segment) => segment === 'cio' || segment.startsWith('cio_'))
}

export function isCodeModeToolName(value: string): boolean {
  // Match a namespace boundary, never arbitrary suffixes such as shell_exec.
  const name =
    value
      .toLowerCase()
      .split(/(?:__|[./:])/u)
      .at(-1) ?? value
  return CODE_MODE_TOOL_NAMES.has(normalizeInteractionName(name))
}

export function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function parseRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return recordValue(value)
  try {
    return recordValue(JSON.parse(value) as unknown)
  } catch {
    return undefined
  }
}

export function firstString(...values: unknown[]): string | undefined {
  return values
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    ?.trim()
}

function parseQuestionCandidateList(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value
  if (typeof value !== 'string') return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (Array.isArray(parsed)) return parsed
    const record = recordValue(parsed)
    return record ? [record] : undefined
  } catch {
    return undefined
  }
}

/** Convert the common question shapes emitted by agent CLIs into the shared UI model. */
export function normalizeAgentQuestions(
  value: unknown,
  fallbackPrompt = 'The agent needs your input to continue.'
): AgentQuestion[] {
  const input = parseRecord(value) ?? {}
  const candidates = ['questions', 'prompts', 'items']
    .map((key) => parseQuestionCandidateList(input[key]))
    .find((candidate): candidate is unknown[] => candidate !== undefined)
  if (candidates) {
    const questions = candidates
      .map((candidate, index) => normalizeQuestion(candidate, index))
      .filter((question): question is AgentQuestion => question !== null)
    if (questions.length > 0) return questions
  }
  const single = normalizeQuestion(input, 0)
  return single ? [single] : [{ prompt: fallbackPrompt, custom: true }]
}

/**
 * Strip list-marker/typographic artifacts models leak into option labels  
 * most commonly the defining key's colon duplicated into the first array
 * element ("options": [": Option one", ...]), plus stray markdown bullet
 * markers. Returns an empty string when nothing remains.
 */
function cleanOptionLabel(value: string): string {
  let label = value.trim()
  // Bullet markers: only strip when followed by whitespace so negative
  // values like "-5" survive untouched.
  label = label.replace(/^(?:[-*•·>]+\s+)+/u, '')
  // Stray colon prefix (the reported artifact).
  label = label.replace(/^:+\s*/u, '')
  return label.trim()
}

function normalizeQuestion(value: unknown, index: number): AgentQuestion | null {
  const input = recordValue(value)
  if (!input) {
    const prompt = firstString(value)
    return prompt ? { prompt: cleanOptionLabel(prompt), custom: true } : null
  }
  const prompt = firstString(
    input['question'],
    input['prompt'],
    input['text'],
    input['message'],
    input['description'],
    input['title']
  )
  if (!prompt) return null
  const optionValues = input['options'] ?? input['choices'] ?? input['values']
  const options = Array.isArray(optionValues)
    ? optionValues
        .map((option) =>
          firstString(option, recordValue(option)?.['label'], recordValue(option)?.['name'])
        )
        .map((option) => (option === undefined ? '' : cleanOptionLabel(option)))
        .filter((option): option is string => option.length > 0)
    : []
  const richOptions = Array.isArray(optionValues)
    ? optionValues
        .map((option): AgentQuestionOption | null => {
          const entry = recordValue(option)
          if (!entry) {
            const label = firstString(option)
            return label ? { label: cleanOptionLabel(label) } : null
          }
          const label = firstString(entry['label'], entry['name'], entry['value'])
          if (!label) return null
          const cleanedLabel = cleanOptionLabel(label)
          if (!cleanedLabel) return null
          const description = firstString(entry['description'], entry['detail'], entry['help'])
          const instruction = firstString(entry['instruction'], entry['instructions'])
          const visual = normalizeQuestionVisual(
            entry['visual'] ?? entry['preview'] ?? entry['mockup'] ?? entry['diagram']
          )
          return {
            label: cleanedLabel,
            ...(description ? { description } : {}),
            ...(instruction ? { instruction } : {}),
            ...(visual ? { visual } : {}),
            ...(entry['recommended'] === true || /\(recommended\)/iu.test(cleanedLabel)
              ? { recommended: true }
              : {})
          }
        })
        .filter((option): option is AgentQuestionOption => option !== null)
    : []
  const header = firstString(input['header'], input['label'])
  const description = firstString(input['description'], input['help'])
  return {
    prompt,
    ...(header ? { header } : {}),
    ...(description && description !== prompt ? { description } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(richOptions.length > 0 ? { richOptions } : {}),
    ...(input['multiple'] === true ||
    input['multiSelect'] === true ||
    input['multi_select'] === true ||
    input['is_multi_select'] === true
      ? { multiple: true }
      : {}),
    ...(input['fileRequest'] === true ? { fileRequest: true } : {}),
    ...(input['secretRequest'] === true
      ? {
          secretRequest: true,
          ...(firstString(input['secretId']) ? { secretId: firstString(input['secretId']) } : {}),
          ...(firstString(input['secretEnvironmentVariable'])
            ? { secretEnvironmentVariable: firstString(input['secretEnvironmentVariable']) }
            : {}),
          ...(firstString(input['secretUtilityId'])
            ? { secretUtilityId: firstString(input['secretUtilityId']) }
            : {})
        }
      : {}),
    ...(input['custom'] === false || input['allowCustom'] === false ? { custom: false } : {}),
    rawInput: JSON.stringify({ index, ...input })
  }
}

export function permissionPatterns(input: Record<string, unknown>): string[] {
  const patterns = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) patterns.add(value.trim())
    if (Array.isArray(value)) value.forEach(add)
  }
  for (const key of [
    'command',
    'cwd',
    'path',
    'filePath',
    'file_path',
    'paths',
    'pattern',
    'blocked_path',
    'blockedPath'
  ])
    add(input[key])
  return [...patterns]
}
