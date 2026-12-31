import { validateModelRuntimeSettings } from '../model-runtime-settings'
import type {
  AssignmentModelSelection,
  AssignmentPhase,
  AssignmentPlanContent,
  AssignmentTask,
  AssignmentValidationIssue,
  AssignmentValidationResult
} from '../types'
import { isAbsoluteishPath, toPosixPath } from '../paths'

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Generated assignment ${label} is missing`)
  }
  return value.trim()
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`Generated assignment ${label} must be a string array`)
  }
  return value.map((item) => item.trim()).filter(Boolean)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A worker scope names exactly one of the three modes, and only the `scope` mode
 * carries a bucket ID. Agent-generated content never sets this field, so the
 * check exists to reject a corrupted persisted plan before it is activated.
 */
function isValidWorkerScope(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.mode === 'inherit' || value.mode === 'dedicated') return true
  return (
    value.mode === 'scope' && typeof value.bucketId === 'string' && value.bucketId.trim() !== ''
  )
}

function generatedModel(value: unknown): AssignmentModelSelection | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error('Generated assignment model is invalid')
  const thinkingLevel = requiredString(value.thinkingLevel, 'model thinking level')
  if (!['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(thinkingLevel)) {
    throw new Error('Generated assignment model thinking level is invalid')
  }
  return {
    ...validateModelRuntimeSettings(value),
    harnessId: requiredString(value.harnessId, 'model harness'),
    providerId: requiredString(value.providerId, 'model provider'),
    modelId: requiredString(value.modelId, 'model'),
    thinkingLevel: thinkingLevel as AssignmentModelSelection['thinkingLevel']
  }
}

function mapGeneratedAssignmentContent(value: unknown): AssignmentPlanContent {
  // Some models wrap the graph in a schemaVersion/content envelope even though
  // the prompt asks for the graph itself. Accept that wrapper so a complete,
  // valid graph is not thrown away for its envelope alone.
  const unwrapped =
    isRecord(value) &&
    !Array.isArray(value.phases) &&
    !Array.isArray(value.tasks) &&
    isRecord(value.content)
      ? value.content
      : value
  if (!isRecord(unwrapped)) throw new Error('Generated assignment is invalid')
  const rawPhases = unwrapped.phases
  const rawTasks = unwrapped.tasks
  if (!Array.isArray(rawPhases) || !Array.isArray(rawTasks)) {
    throw new Error('Generated assignment is invalid')
  }
  const phases: AssignmentPhase[] = rawPhases.map((phase) => {
    if (!isRecord(phase)) throw new Error('Generated assignment phase is invalid')
    return {
      id: requiredString(phase.id, 'phase ID'),
      title: requiredString(phase.title, 'phase title'),
      description: requiredString(phase.description, 'phase description'),
      ...(typeof phase.info === 'string' && phase.info.trim() ? { info: phase.info.trim() } : {}),
      ...(phase.defaultModel === undefined
        ? {}
        : { defaultModel: generatedModel(phase.defaultModel) })
    }
  })
  const tasks: AssignmentTask[] = rawTasks.map((task) => {
    if (!isRecord(task)) throw new Error('Generated assignment task is invalid')
    const owner = requiredString(task.owner, 'task owner')
    if (owner !== 'senior' && owner !== 'worker') {
      throw new Error('Generated assignment task owner is invalid')
    }
    return {
      id: requiredString(task.id, 'task ID'),
      phaseId: requiredString(task.phaseId, 'task phase ID'),
      title: requiredString(task.title, 'task title'),
      description: requiredString(task.description, 'task description'),
      ...(typeof task.info === 'string' && task.info.trim() ? { info: task.info.trim() } : {}),
      prompt: requiredString(task.prompt, 'task prompt'),
      owner,
      dependsOn: stringArray(task.dependsOn, 'task dependencies'),
      expectedFiles: stringArray(task.expectedFiles, 'task expected files'),
      auditChecklist: stringArray(task.auditChecklist, 'task audit checklist'),
      ...(task.model === undefined ? {} : { model: generatedModel(task.model) }),
      status: 'planned'
    }
  })
  return {
    title: requiredString(unwrapped.title, 'title'),
    summary: requiredString(unwrapped.summary, 'summary'),
    phases,
    tasks
  }
}

/** Validate and return a complete submitted graph. */
export function parseGeneratedAssignmentContent(value: unknown): AssignmentPlanContent {
  return requireValidAssignment(mapGeneratedAssignmentContent(value))
}

/**
 * Parse one progressive part of a draft without judging it on its own: a part may
 * add only tasks to phases the draft already holds, so the merged graph is what
 * gets validated.
 */
export function parseAssignmentPlanPart(value: unknown): AssignmentPlanContent {
  return mapGeneratedAssignmentContent(value)
}

/** Validate a whole graph, refusing it with every issue the validator found. */
export function requireValidAssignment(content: AssignmentPlanContent): AssignmentPlanContent {
  const validation = validateAssignment(content)
  if (!validation.valid) {
    throw new Error(validation.issues.map((issue) => issue.message).join('; '))
  }
  return content
}

/**
 * Extend a draft with a further validated part.
 *
 * Identity decides the outcome: a phase or task whose id the draft already holds
 * keeps the draft's copy, so re-sending the same part is idempotent and a part can
 * only add what the draft does not have yet. Title, summary and worker scope come
 * from the part when it sets them, which is how a progressive author renames the
 * plan it is building.
 */
export function mergeAssignmentPlanContent(
  base: AssignmentPlanContent,
  part: AssignmentPlanContent
): AssignmentPlanContent {
  const phases = new Map(base.phases.map((phase) => [phase.id, phase]))
  for (const phase of part.phases) if (!phases.has(phase.id)) phases.set(phase.id, phase)
  const tasks = new Map(base.tasks.map((task) => [task.id, task]))
  for (const task of part.tasks) if (!tasks.has(task.id)) tasks.set(task.id, task)
  const workerScope = part.workerScope ?? base.workerScope
  return {
    title: part.title.trim() ? part.title : base.title,
    summary: part.summary.trim() ? part.summary : base.summary,
    phases: [...phases.values()],
    tasks: [...tasks.values()],
    ...(workerScope ? { workerScope } : {})
  }
}

function pathsOverlap(left: string, right: string): boolean {
  const normalizedLeft = left.replace(/\/+$/u, '')
  const normalizedRight = right.replace(/\/+$/u, '')
  return (
    normalizedLeft === normalizedRight ||
    normalizedLeft.startsWith(`${normalizedRight}/`) ||
    normalizedRight.startsWith(`${normalizedLeft}/`)
  )
}

function dependsTransitively(
  taskId: string,
  dependencyId: string,
  tasks: ReadonlyMap<string, AssignmentTask>,
  visited = new Set<string>()
): boolean {
  if (visited.has(taskId)) return false
  visited.add(taskId)
  const task = tasks.get(taskId)
  if (!task) return false
  if (task.dependsOn.includes(dependencyId)) return true
  return task.dependsOn.some((id) => dependsTransitively(id, dependencyId, tasks, visited))
}

export function validateAssignment(content: AssignmentPlanContent): AssignmentValidationResult {
  const issues: AssignmentValidationIssue[] = []
  const phases = new Set<string>()
  const tasks = new Map<string, AssignmentTask>()

  if (!content.title.trim()) {
    issues.push({ code: 'required', path: 'title', message: 'Assignment title is required' })
  }
  if (content.phases.length === 0) {
    issues.push({ code: 'required', path: 'phases', message: 'At least one phase is required' })
  }
  if (content.tasks.length === 0) {
    issues.push({ code: 'required', path: 'tasks', message: 'At least one task is required' })
  }
  if (content.workerScope !== undefined && !isValidWorkerScope(content.workerScope)) {
    issues.push({
      code: 'invalid_scope',
      path: 'workerScope',
      message: 'The Assignment worker scope is invalid'
    })
  }

  for (const [index, phase] of content.phases.entries()) {
    if (!phase.id.trim() || !phase.title.trim()) {
      issues.push({
        code: 'required',
        path: `phases.${index}`,
        message: 'Every phase requires an ID and title'
      })
    }
    if (phases.has(phase.id)) {
      issues.push({
        code: 'duplicate_id',
        path: `phases.${index}.id`,
        message: `Duplicate phase ID: ${phase.id}`
      })
    }
    if (phase.workerScope !== undefined && !isValidWorkerScope(phase.workerScope)) {
      issues.push({
        code: 'invalid_scope',
        path: `phases.${index}.workerScope`,
        message: `Phase ${phase.id} has an invalid worker scope`
      })
    }
    phases.add(phase.id)
  }

  for (const [index, task] of content.tasks.entries()) {
    if (!task.id.trim() || !task.title.trim() || !task.prompt.trim()) {
      issues.push({
        code: 'required',
        path: `tasks.${index}`,
        message: 'Every task requires an ID, title, and prompt'
      })
    }
    if (tasks.has(task.id)) {
      issues.push({
        code: 'duplicate_id',
        path: `tasks.${index}.id`,
        message: `Duplicate task ID: ${task.id}`
      })
    }
    if (!phases.has(task.phaseId)) {
      issues.push({
        code: 'missing_reference',
        path: `tasks.${index}.phaseId`,
        message: `Unknown phase: ${task.phaseId}`
      })
    }
    if (task.workerScope !== undefined && !isValidWorkerScope(task.workerScope)) {
      issues.push({
        code: 'invalid_scope',
        path: `tasks.${index}.workerScope`,
        message: `Task ${task.id} has an invalid worker scope`
      })
    }
    tasks.set(task.id, task)
  }

  for (const [index, task] of content.tasks.entries()) {
    for (const dependency of task.dependsOn) {
      if (!tasks.has(dependency)) {
        issues.push({
          code: 'missing_reference',
          path: `tasks.${index}.dependsOn`,
          message: `Task ${task.id} depends on unknown task ${dependency}`
        })
      } else if (dependency === task.id || dependsTransitively(dependency, task.id, tasks)) {
        issues.push({
          code: 'cycle',
          path: `tasks.${index}.dependsOn`,
          message: `Task dependency cycle includes ${task.id} and ${dependency}`
        })
      }
    }
    for (const [pathIndex, path] of task.expectedFiles.entries()) {
      const segments = toPosixPath(path).split('/')
      if (isAbsoluteishPath(path) || segments.includes('..')) {
        issues.push({
          code: 'invalid_path',
          path: `tasks.${index}.expectedFiles.${pathIndex}`,
          message: `Expected file must be project-relative: ${path}`
        })
      }
    }
  }

  for (let leftIndex = 0; leftIndex < content.tasks.length; leftIndex += 1) {
    const left = content.tasks[leftIndex]
    for (let rightIndex = leftIndex + 1; rightIndex < content.tasks.length; rightIndex += 1) {
      const right = content.tasks[rightIndex]
      // Completed work already ran, so a task that starts now is sequential to it:
      // only tasks that can actually run in parallel must wait for each other.
      if (left.status === 'completed' || right.status === 'completed') continue
      const ordered =
        dependsTransitively(left.id, right.id, tasks) ||
        dependsTransitively(right.id, left.id, tasks)
      if (ordered) continue
      const overlap = left.expectedFiles.find((leftPath) =>
        right.expectedFiles.some((rightPath) => pathsOverlap(leftPath, rightPath))
      )
      if (overlap) {
        issues.push({
          code: 'parallel_file_overlap',
          path: `tasks.${leftIndex}.expectedFiles`,
          message: `Parallel tasks ${left.id} and ${right.id} overlap at ${overlap}`
        })
      }
    }
  }

  return { valid: issues.length === 0, issues }
}
