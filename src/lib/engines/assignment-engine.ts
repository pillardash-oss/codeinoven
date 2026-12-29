import { createHash, randomInt } from 'crypto'
import type { Database } from '../../main/database/database'
import { AssignmentRepo } from '../../main/database/repositories/assignment-repo'
import type { AssignmentApiCapabilityRow } from '../../main/database/repositories/assignment-repo'
import { threadUpsertStatement } from '../../main/database/repositories/thread-repo'
import type { StorageEngine } from '../../main/storage/storage-engine'
import type {
  AssignmentPlan,
  AssignmentPlanContent,
  AssignmentProvenance,
  AssignmentModelSelection,
  AssignmentFollowUpTaskInput,
  AssignmentTask,
  AssignmentTaskReport,
  AssignmentTaskReview,
  AssignmentToolResult,
  ScopeChoice,
  Thread,
  ThreadSettings
} from '../types'
import { DEFAULT_SCOPE_BUCKET_ID, workerReportsToCoordinator } from '../types'
import { generateId } from '../utils'
import { validateAssignment } from '../assignment/assignment-validation'
import { ThreadManager } from './thread-manager'
import { markThreadEngineeringEngaged } from './engineering-engagement'
import type { SpecEngine } from './spec-engine'
import { AssignmentEngineError } from './assignment-engine-error'
import {
  AssignmentAnnotations,
  type AddAssignmentAnnotationInput
} from './assignment-engine-annotations'
import { AssignmentArtifactWriter } from './assignment-engine-artifacts'
import { AssignmentAuditCycleBook } from './assignment-engine-audit-cycle'
import {
  requireActivePlan,
  requirePlanById,
  requireTaskInPlan
} from './assignment-engine-plan-lookup'
import { buildCoordinatorSnapshotJson } from './assignment-engine-snapshot'
import {
  allTasksCompleted,
  anyTaskFailed,
  buildActivationTaskGraph,
  buildFollowUpTask,
  buildReopenedTask,
  buildResumedTasks,
  buildReworkAmendedContent,
  buildReworkDraftTasks,
  buildReviewedTask,
  buildSteeredTasks,
  buildStoppedTasks,
  completedTaskIds,
  dependencyStatus,
  deriveReworkCycle,
  deriveResumedStatus,
  planStatusAfterSteer,
  restoreStoppedAuditCycle,
  settleAuditOffer,
  unblockDependentTasks
} from './assignment-engine-tasks'
import { AssignmentWorkerSelection, buildWorkerPrompt } from './assignment-engine-workers'
import {
  inheritOnlyWorkerScopes,
  type AssignmentWorkerScopeProvisioner,
  type WorkerScopeRequest
} from './assignment-worker-scope'

export { AssignmentEngineError } from './assignment-engine-error'
export type { AddAssignmentAnnotationInput } from './assignment-engine-annotations'
export { ASSIGNMENT_WORKER_INSTRUCTION } from './assignment-engine-workers'

type NewAssignmentProvenance = Omit<AssignmentProvenance, 'createdAt' | 'parentVersion'>

export interface CreateAssignmentInput {
  projectId: string
  coordinatorThreadId: string
  /** Approved specification this Assignment implements. Omit both fields when the
   *  Assignment was decomposed from the thread conversation instead. */
  specId?: string
  specVersion?: number
  content: AssignmentPlanContent
  provenance: NewAssignmentProvenance
}

export class AssignmentEngine {
  private readonly repo: AssignmentRepo
  private readonly threads: ThreadManager
  private readonly artifacts: AssignmentArtifactWriter
  private readonly workers: AssignmentWorkerSelection
  private readonly annotations: AssignmentAnnotations
  private readonly auditCycle: AssignmentAuditCycleBook
  /**
   * Installed by the app once its scope services exist. Until then every worker
   * inherits the Assignment's scope.
   */
  private workerScopes: AssignmentWorkerScopeProvisioner = inheritOnlyWorkerScopes
  /**
   * Installed by the app so a replaced worker can be retired for real: stopped
   * and unscheduled. Unlinking alone left it parked on a quota retry with
   * nothing left to report to, and it resumed days later on its own.
   */
  private retireWorker: ((projectId: string, threadId: string) => Promise<void>) | null = null

  constructor(
    private readonly storage: StorageEngine,
    private readonly db: Database,
    private readonly now: () => number = Date.now,
    private readonly idFactory: () => string = generateId,
    private readonly randomIndex: (upperBound: number) => number = randomInt
  ) {
    this.repo = new AssignmentRepo(db)
    this.threads = new ThreadManager(db)
    this.artifacts = new AssignmentArtifactWriter(storage, db)
    this.workers = new AssignmentWorkerSelection(this.repo, this.threads, storage, randomIndex)
    this.annotations = new AssignmentAnnotations(this.repo, this.artifacts, now, idFactory)
    this.auditCycle = new AssignmentAuditCycleBook(this.repo, this.artifacts, now)
  }

  /**
   * Install the app's scope provisioner so a worker task can be given a managed
   * worktree of its own. Late-bound because the engine is constructed before the
   * scope worktree service exists, and app-wide because there is one engine.
   * Passing null restores the inherit-only behaviour.
   */
  setWorkerScopeProvisioner(provisioner: AssignmentWorkerScopeProvisioner | null): void {
    this.workerScopes = provisioner ?? inheritOnlyWorkerScopes
  }

  /**
   * Install the app's retirement handler for a worker the Assignment replaced.
   * Only the app owns sessions, so stopping the thread and clearing its pending
   * retry cannot happen here. Late-bound for the same reason as the provisioner.
   */
  setWorkerRetirementHandler(
    handler: ((projectId: string, threadId: string) => Promise<void>) | null
  ): void {
    this.retireWorker = handler
  }

  /** Housekeeping only: a failed retirement must never block the reassignment. */
  private async retireReplacedWorker(projectId: string, threadId: string): Promise<void> {
    if (!this.retireWorker) return
    try {
      await this.retireWorker(projectId, threadId)
    } catch {
      // The abandoned thread keeps its old state, which is what happened before.
    }
  }

  /**
   * Install a listener for every persisted audit-cycle transition. The app uses
   * it to push the new cycle status to every mounted view of the Assignment, so
   * the Sr. Engineer's card and the auditor's card can never disagree.
   */
  setAuditCycleListener(listener: ((plan: AssignmentPlan) => void) | null): void {
    this.auditCycle.setChangedListener(listener)
  }

  async createDraft(input: CreateAssignmentInput): Promise<AssignmentPlan> {
    const coordinator = await this.threads.getThread(input.projectId, input.coordinatorThreadId)
    if (!coordinator || coordinator.projectId !== input.projectId) {
      throw new AssignmentEngineError(
        'unauthorized',
        'Coordinator thread does not belong to the project'
      )
    }
    if (input.specId !== undefined) {
      if (input.specVersion === undefined) {
        throw new AssignmentEngineError(
          'validation_failed',
          'A linked specification requires its version'
        )
      }
      const result = await this.db.queryViaWorker(
        'SELECT project_id, thread_id FROM spec_versions WHERE spec_id=? AND version=?',
        [input.specId, input.specVersion],
        1
      )
      if (!result.ok) throw new Error(result.error ?? 'Could not read the linked specification')
      const rawSpec = result.rows[0]
      const spec = rawSpec as { project_id?: unknown; thread_id?: unknown } | undefined
      if (
        !spec ||
        spec.project_id !== input.projectId ||
        spec.thread_id !== input.coordinatorThreadId
      ) {
        throw new AssignmentEngineError(
          'unauthorized',
          'Linked specification does not belong to the coordinator'
        )
      }
    }
    const validation = validateAssignment(input.content)
    if (!validation.valid) {
      throw new AssignmentEngineError(
        'validation_failed',
        validation.issues.map((issue) => issue.message).join('; ')
      )
    }
    const now = this.now()
    const assignment: AssignmentPlan = {
      schemaVersion: 1,
      id: this.idFactory(),
      projectId: input.projectId,
      coordinatorThreadId: input.coordinatorThreadId,
      ...(input.specId !== undefined
        ? { specId: input.specId, specVersion: input.specVersion }
        : {}),
      version: 1,
      status: 'draft',
      content: structuredClone(input.content),
      annotations: [],
      provenance: { ...input.provenance, createdAt: now },
      createdAt: now,
      updatedAt: now
    }
    await this.persist(assignment)
    return assignment
  }
  async getActive(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan | null> {
    return this.repo.getActive(projectId, coordinatorThreadId)
  }

  async listVersions(assignmentId: string): Promise<AssignmentPlan[]> {
    return this.repo.listVersions(assignmentId)
  }

  async addAnnotation(
    projectId: string,
    coordinatorThreadId: string,
    assignmentId: string,
    version: number,
    input: AddAssignmentAnnotationInput
  ): Promise<AssignmentPlan> {
    return this.annotations.add(projectId, coordinatorThreadId, assignmentId, version, input)
  }

  async updateAnnotation(
    projectId: string,
    coordinatorThreadId: string,
    assignmentId: string,
    version: number,
    annotationId: string,
    body: string
  ): Promise<AssignmentPlan> {
    return this.annotations.update(
      projectId,
      coordinatorThreadId,
      assignmentId,
      version,
      annotationId,
      body
    )
  }

  async resolveAnnotation(
    projectId: string,
    coordinatorThreadId: string,
    assignmentId: string,
    version: number,
    annotationId: string
  ): Promise<AssignmentPlan> {
    return this.annotations.resolve(
      projectId,
      coordinatorThreadId,
      assignmentId,
      version,
      annotationId
    )
  }

  /** Atomically claim the current durable coordinator state for one automatic prompt. */
  async claimCoordinatorSnapshot(assignmentId: string): Promise<string | null> {
    const plan = await this.requireById(assignmentId)
    if (plan.status === 'stopped') return null
    const snapshotJson = buildCoordinatorSnapshotJson(
      plan,
      await this.threads.listThreads(plan.projectId)
    )
    const snapshotHash = createHash('sha256').update(snapshotJson).digest('hex')
    return this.repo.claimCoordinatorSnapshot(plan.id, snapshotHash, snapshotJson)
      ? snapshotHash
      : null
  }

  releaseCoordinatorSnapshot(assignmentId: string, snapshotHash: string): void {
    this.repo.releaseCoordinatorSnapshot(assignmentId, snapshotHash)
  }

  /** Mark the state reached by a completed coordinator turn as already observed. */
  async rememberCoordinatorSnapshot(assignmentId: string): Promise<void> {
    await this.claimCoordinatorSnapshot(assignmentId)
  }

  /** Durable loopback port for the Assignment API (survives app restarts). */
  saveApiPort(port: number): void {
    this.repo.saveApiPort(port)
  }

  async loadApiPort(): Promise<number | null> {
    return this.repo.loadApiPort()
  }

  /** Persist a capability token so in-flight harness sessions survive restarts. */
  saveApiCapability(token: string, capability: AssignmentApiCapabilityRow): void {
    this.repo.saveApiCapability(token, capability)
  }

  /** Restore every persisted capability token after a restart. */
  async loadApiCapabilities(): Promise<Map<string, AssignmentApiCapabilityRow>> {
    return this.repo.loadApiCapabilities()
  }

  /** Drop every capability token when an Assignment is explicitly stopped. */
  removeApiCapabilitiesForAssignment(assignmentId: string): void {
    this.repo.removeApiCapabilitiesForAssignment(assignmentId)
  }

  /** Revoke completed workers while the coordinator continues into independent audit. */
  removeWorkerApiCapabilitiesForAssignment(assignmentId: string): void {
    this.repo.removeWorkerApiCapabilitiesForAssignment(assignmentId)
  }

  /** Revoke the durable capability of a worker that is no longer assigned. */
  removeApiCapabilitiesForThread(assignmentId: string, threadId: string): void {
    this.repo.removeApiCapabilitiesForThread(assignmentId, threadId)
  }

  /** Revoke one stale durable capability discovered during request validation. */
  removeApiCapability(token: string): void {
    this.repo.removeApiCapability(token)
  }

  async markdownPath(projectId: string, coordinatorThreadId: string): Promise<string> {
    return this.artifacts.markdownPath(projectId, coordinatorThreadId)
  }

  async saveDraft(
    projectId: string,
    coordinatorThreadId: string,
    content: AssignmentPlanContent,
    provenance: NewAssignmentProvenance
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.status !== 'draft') {
      throw new AssignmentEngineError('immutable', 'Approved assignments cannot be edited')
    }
    const validation = validateAssignment(content)
    if (!validation.valid) {
      throw new AssignmentEngineError(
        'validation_failed',
        validation.issues.map((issue) => issue.message).join('; ')
      )
    }
    const now = this.now()
    const next: AssignmentPlan = {
      ...active,
      version: active.version + 1,
      content: structuredClone(content),
      provenance: {
        ...provenance,
        parentVersion: active.version,
        createdAt: now
      },
      updatedAt: now
    }
    await this.persist(next)
    return next
  }

  async syncDraftToSpec(
    projectId: string,
    coordinatorThreadId: string,
    specId: string,
    specVersion: number,
    content: AssignmentPlanContent,
    provenance: NewAssignmentProvenance
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.status !== 'draft') {
      throw new AssignmentEngineError('immutable', 'Approved assignments cannot be edited')
    }
    const result = await this.db.queryViaWorker(
      'SELECT project_id, thread_id FROM spec_versions WHERE spec_id=? AND version=?',
      [specId, specVersion],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read the linked specification')
    const rawSpec = result.rows[0]
    const spec = rawSpec as { project_id?: unknown; thread_id?: unknown } | undefined
    if (!spec || spec.project_id !== projectId || spec.thread_id !== coordinatorThreadId) {
      throw new AssignmentEngineError(
        'unauthorized',
        'Linked specification does not belong to the coordinator'
      )
    }
    const validation = validateAssignment(content)
    if (!validation.valid) {
      throw new AssignmentEngineError(
        'validation_failed',
        validation.issues.map((issue) => issue.message).join('; ')
      )
    }
    const now = this.now()
    const next: AssignmentPlan = {
      ...active,
      specId,
      specVersion,
      version: active.version + 1,
      content: structuredClone(content),
      provenance: {
        ...provenance,
        parentVersion: active.version,
        createdAt: now
      },
      updatedAt: now
    }
    await this.persist(next)
    return next
  }

  async activate(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.status !== 'draft') return active
    const validation = validateAssignment(active.content)
    if (!validation.valid) {
      throw new AssignmentEngineError('validation_failed', 'Assignment graph is invalid')
    }

    const now = this.now()
    const coordinator = await this.threads.getThread(projectId, coordinatorThreadId)
    if (!coordinator) throw new AssignmentEngineError('not_found', 'Coordinator not found')
    // Orchestration stays inside whatever workspace scope the coordinator
    // already uses (project root or a managed worktree); workers and the
    // auditor inherit it through `scopeBucketId`. No dedicated bucket is
    // created and the coordinator is never moved between scopes.
    const scopeBucketId = coordinator.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID
    const tasks = buildActivationTaskGraph(active)
    const approved: AssignmentPlan = {
      ...active,
      status: 'approved',
      scopeBucketId,
      content: { ...active.content, tasks },
      ...(active.auditCycle?.status === 'awaiting_rework_approval'
        ? {
            auditCycle: {
              ...active.auditCycle,
              status: 'reworking' as const,
              reworkStartedAt: active.auditCycle.reworkStartedAt ?? now
            }
          }
        : {}),
      approvedAt: now,
      updatedAt: now
    }

    await this.artifacts.writeMarkdown(approved)
    const coordinatorThread = {
      ...coordinator,
      assignmentId: active.id,
      assignmentRole: 'coordinator' as const,
      // Normalized to the default only when unset; an existing custom or
      // managed-worktree scope is preserved untouched.
      scopeBucketId: coordinator.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID,
      userInputLocked: false,
      // Pinning is the user's call alone: a coordinator parked for review is
      // already protected from automatic eviction by its `spec` status, so
      // engaging Assignment never pins the thread behind their back.
      updatedAt: now
    }
    await this.repo.save(approved, approved.version, [threadUpsertStatement(coordinatorThread)])
    return approved
  }

  /** Permanently stop orchestration without deleting its reviewable history. */
  async stop(
    projectId: string,
    coordinatorThreadId: string,
    loopModeBeforeStop = false
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.status === 'stopped') return active
    if (active.status === 'draft') {
      throw new AssignmentEngineError(
        'invalid_transition',
        'A draft Assignment has not started and cannot be stopped'
      )
    }
    if (active.status === 'completed' && active.auditCycle?.status === 'completed') {
      throw new AssignmentEngineError('invalid_transition', 'The Assignment is already complete')
    }

    const now = this.now()
    const stopped: AssignmentPlan = {
      ...active,
      status: 'stopped',
      statusBeforeStop: active.status,
      loopModeBeforeStop,
      content: {
        ...active.content,
        tasks: buildStoppedTasks(active.content.tasks)
      },
      ...(active.auditCycle && active.auditCycle.status !== 'completed'
        ? {
            auditCycle: {
              ...active.auditCycle,
              status: 'stopped' as const,
              statusBeforeStop:
                active.auditCycle.status === 'stopped'
                  ? (active.auditCycle.statusBeforeStop ?? 'available')
                  : active.auditCycle.status
            }
          }
        : {}),
      completedAt: undefined,
      stoppedAt: now,
      updatedAt: now
    }
    await this.repo.save(stopped, active.version)
    this.removeApiCapabilitiesForAssignment(stopped.id)
    await this.artifacts.writeMarkdown(stopped)
    return stopped
  }

  /** Restore a stopped Assignment to a safe, explicitly user-requested continuation state. */
  async resume(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.status !== 'stopped') {
      throw new AssignmentEngineError('invalid_transition', 'The Assignment is not stopped')
    }

    const tasks = buildResumedTasks(active.content.tasks)
    const resumedStatus = deriveResumedStatus(active, tasks)
    const auditCycle = restoreStoppedAuditCycle(active.auditCycle)
    const resumed: AssignmentPlan = {
      ...active,
      status: resumedStatus,
      statusBeforeStop: undefined,
      content: { ...active.content, tasks },
      auditCycle,
      stoppedAt: undefined,
      updatedAt: this.now()
    }
    return this.persistPlan(resumed, active.version)
  }

  /**
   * Sign off the active Assignment. A spec-backed Assignment approves its linked
   * specification first; a spec-less Assignment (decomposed from the
   * conversation) has nothing to approve and activates directly.
   */
  async approve(
    projectId: string,
    coordinatorThreadId: string,
    specEngine: SpecEngine
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.specId !== undefined && active.specVersion !== undefined) {
      const spec = await specEngine.getVersion(
        projectId,
        coordinatorThreadId,
        active.specId,
        active.specVersion
      )
      if (!spec) throw new AssignmentEngineError('not_found', 'Linked specification not found')
      if (spec.status === 'draft') {
        await specEngine.setReview(projectId, coordinatorThreadId, spec.id, spec.version)
      }
      if (spec.status !== 'approved') {
        await specEngine.approve(projectId, coordinatorThreadId, spec.id, spec.version)
      }
    }
    return this.activate(projectId, coordinatorThreadId)
  }

  /**
   * Update the selected model for a signed-off worker task before it has a
   * durable worker thread. Once assigned, the thread owns its own settings.
   */
  async updateUnlinkedWorkerModel(
    projectId: string,
    coordinatorThreadId: string,
    taskId: string,
    model: AssignmentModelSelection
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (!['approved', 'running', 'attention', 'stopped', 'failed'].includes(active.status)) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'Worker models can only be updated on an active signed-off Assignment'
      )
    }
    const task = this.requireTask(active, taskId)
    if (task.owner !== 'worker') {
      throw new AssignmentEngineError('invalid_transition', 'Only worker tasks have worker models')
    }
    if (task.threadId) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'The worker has already been assigned; update its thread settings instead'
      )
    }

    return this.replaceTask(active, { ...task, model: structuredClone(model) }, active.status)
  }

  /**
   * Update the model every worker in a signed-off phase will run on.
   *
   * A phase is only editable while none of its workers has started: the moment
   * one task has a thread (or has finished), the phase has been reached and its
   * remaining tasks keep their own per-task controls instead. A stopped or
   * failed Assignment still accepts this for phases it never got to, so
   * retargeting a blocked phase does not require resuming it first.
   */
  async updateUnlinkedPhaseModel(
    projectId: string,
    coordinatorThreadId: string,
    phaseId: string,
    model: AssignmentModelSelection
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (!['approved', 'running', 'attention', 'stopped', 'failed'].includes(active.status)) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'Phase models can only be updated on an active signed-off Assignment'
      )
    }
    const phase = active.content.phases.find((candidate) => candidate.id === phaseId)
    if (!phase) {
      throw new AssignmentEngineError('not_found', 'Assignment phase not found')
    }
    const reached = active.content.tasks.some(
      (task) =>
        task.phaseId === phaseId && (task.threadId !== undefined || task.status === 'completed')
    )
    if (reached) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'This phase has already started; change the model on its worker threads instead'
      )
    }
    const updated: AssignmentPlan = {
      ...active,
      content: {
        ...active.content,
        phases: active.content.phases.map((candidate) =>
          candidate.id === phaseId
            ? { ...candidate, defaultModel: structuredClone(model) }
            : candidate
        )
      },
      updatedAt: this.now()
    }
    return this.persistPlan(updated, active.version)
  }

  /**
   * Choose the Git scope a signed-off worker task's thread will run in, before
   * that worker has a durable thread of its own. The choice is a request: a
   * dedicated worktree is created only when the task is dispatched, so signing
   * off an Assignment with many such tasks stays instant.
   */
  async updateUnlinkedWorkerScope(
    projectId: string,
    coordinatorThreadId: string,
    taskId: string,
    scope: ScopeChoice
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (!['approved', 'running', 'attention'].includes(active.status)) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'Worker scopes can only be updated on an active signed-off Assignment'
      )
    }
    const task = this.requireTask(active, taskId)
    if (task.owner !== 'worker') {
      throw new AssignmentEngineError(
        'invalid_transition',
        'Only worker tasks have a scope of their own'
      )
    }
    if (task.threadId) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'The worker has already been assigned; its thread owns its scope now'
      )
    }
    const next: AssignmentTask = { ...task, workerScope: structuredClone(scope) }
    // The recorded scope belongs to the previous choice, so it is dropped
    // rather than left behind describing a checkout this task no longer uses.
    delete next.workerScopeBucketId
    return this.replaceTask(active, next, active.status)
  }

  /**
   * Choose the Git scope a signed-off Assignment's not-yet-dispatched workers will
   * run in. It is the level above the phase and the task, so it moves every worker
   * that has no choice of its own, and it is a request: a dedicated worktree is
   * created when a task is dispatched, never here.
   */
  async updateWorkerScope(
    projectId: string,
    coordinatorThreadId: string,
    scope: ScopeChoice
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (!['approved', 'running', 'attention'].includes(active.status)) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'The Assignment worker scope can only be updated on an active signed-off Assignment'
      )
    }
    const updated: AssignmentPlan = {
      ...active,
      content: { ...active.content, workerScope: structuredClone(scope) },
      updatedAt: this.now()
    }
    return this.persistPlan(updated, active.version)
  }

  /** Create or reuse the durable auditor assigned to a completed Assignment. */
  async ensureAuditorThread(
    projectId: string,
    coordinatorThreadId: string,
    settings: ThreadSettings
  ): Promise<Thread> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.status !== 'completed') {
      throw new AssignmentEngineError(
        'invalid_transition',
        'An Assignment auditor is available only after the Assignment completes'
      )
    }
    if (active.auditorThreadId) {
      const existing = await this.threads.getThread(projectId, active.auditorThreadId)
      if (
        existing &&
        existing.assignmentId === active.id &&
        existing.coordinatorThreadId === coordinatorThreadId &&
        existing.assignmentRole === undefined
      ) {
        return existing
      }
    }

    const coordinator = await this.threads.getThread(projectId, coordinatorThreadId)
    if (!coordinator) throw new AssignmentEngineError('not_found', 'Coordinator not found')
    const auditorName = await this.workers.auditorName(active)
    const auditorSettings: ThreadSettings = {
      ...settings,
      permissionLevel: 'auto_review',
      assignmentMode: false,
      loopMode: false,
      loopAuditor: undefined
    }
    const auditor = await this.threads.createThread({
      projectId,
      providerId: auditorSettings.providerId,
      title: `${auditorName}: ${active.content.title}`,
      titleSource: 'manual',
      settings: auditorSettings,
      featureSlug: coordinator.featureSlug,
      scopeBucketId: active.scopeBucketId,
      workingDirectory: coordinator.workingDirectory,
      assignmentId: active.id,
      coordinatorThreadId,
      userInputLocked: true
    })
    const updated: AssignmentPlan = {
      ...active,
      auditorThreadId: auditor.id,
      updatedAt: this.now()
    }
    await this.repo.save(updated, active.version)
    await this.artifacts.writeMarkdown(updated)
    return auditor
  }

  async beginAuditCycle(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan> {
    return this.auditCycle.begin(projectId, coordinatorThreadId)
  }

  async failAuditCycle(
    projectId: string,
    coordinatorThreadId: string,
    failure: string
  ): Promise<AssignmentPlan> {
    return this.auditCycle.fail(projectId, coordinatorThreadId, failure)
  }

  async reportAuditCycle(
    projectId: string,
    coordinatorThreadId: string,
    reportId: string,
    reportVersion: number
  ): Promise<AssignmentPlan> {
    return this.auditCycle.report(projectId, coordinatorThreadId, reportId, reportVersion)
  }

  async beginAuditRework(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan> {
    return this.auditCycle.beginRework(projectId, coordinatorThreadId)
  }

  async proposeAuditReworkDraft(
    projectId: string,
    coordinatorThreadId: string,
    content: AssignmentPlanContent,
    provenance: NewAssignmentProvenance
  ): Promise<AssignmentPlan> {
    const active = await this.requireActive(projectId, coordinatorThreadId)
    if (active.status === 'draft' && active.auditCycle?.status === 'awaiting_rework_approval') {
      return active
    }
    const auditRework =
      active.status === 'completed' && active.auditCycle?.status === 'planning_rework'
    const scopeRepair =
      ['approved', 'running', 'attention'].includes(active.status) &&
      active.content.tasks.some((task) => task.status === 'rework')
    if (!auditRework && !scopeRepair) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'The Sr. Engineer can propose rework only for an active rework task or after audit feedback is submitted'
      )
    }
    if (
      scopeRepair &&
      active.content.tasks.some((task) => ['running', 'reported', 'auditing'].includes(task.status))
    ) {
      throw new AssignmentEngineError(
        'invalid_transition',
        'Stop or review active tasks before proposing a scope repair'
      )
    }
    const validation = validateAssignment(content)
    if (!validation.valid) {
      throw new AssignmentEngineError(
        'validation_failed',
        validation.issues.map((issue) => issue.message).join('; ')
      )
    }
    const now = this.now()
    const nextVersion = active.version + 1
    const reworkCycle = deriveReworkCycle(auditRework, active.auditCycle?.reworkCycle)
    if (scopeRepair) {
      const proposedTaskIds = new Set(content.tasks.map((task) => task.id))
      const missingTask = active.content.tasks.find((task) => !proposedTaskIds.has(task.id))
      if (missingTask) {
        throw new AssignmentEngineError(
          'validation_failed',
          `Scope repair must preserve existing task ${missingTask.id}`
        )
      }
    }
    const amendedContent = buildReworkAmendedContent(active.content, content, scopeRepair)
    const amendedValidation = validateAssignment(amendedContent)
    if (!amendedValidation.valid) {
      throw new AssignmentEngineError(
        'validation_failed',
        amendedValidation.issues.map((issue) => issue.message).join('; ')
      )
    }
    const draft: AssignmentPlan = {
      ...active,
      version: nextVersion,
      status: 'draft',
      content: {
        ...amendedContent,
        tasks: buildReworkDraftTasks(amendedContent, scopeRepair, reworkCycle, nextVersion)
      },
      auditCycle: {
        ...(active.auditCycle ?? {}),
        status: 'awaiting_rework_approval',
        scopeRepair,
        reworkStartedAt: active.auditCycle?.reworkStartedAt ?? now,
        reworkCycle,
        reworkAssignmentVersion: nextVersion
      },
      provenance: {
        ...provenance,
        parentVersion: active.version,
        createdAt: now
      },
      approvedAt: undefined,
      completedAt: undefined,
      updatedAt: now
    }
    await this.persist(draft)
    return draft
  }

  async completeAuditCycle(
    projectId: string,
    coordinatorThreadId: string
  ): Promise<AssignmentPlan> {
    return this.auditCycle.complete(projectId, coordinatorThreadId)
  }

  /** Undo an accepted audit, returning the report to review. */
  async retractAuditCycle(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan> {
    return this.auditCycle.retract(projectId, coordinatorThreadId)
  }

  async makeAuditAvailable(
    projectId: string,
    coordinatorThreadId: string
  ): Promise<AssignmentPlan> {
    return this.auditCycle.makeAvailable(projectId, coordinatorThreadId)
  }

  /** Hide the offered audit prompt without giving the audit up. */
  async dismissAuditOffer(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan> {
    return this.auditCycle.dismissOffer(projectId, coordinatorThreadId)
  }

  /** Bring a dismissed audit offer back to the composer. */
  async restoreAuditOffer(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan> {
    return this.auditCycle.restoreOffer(projectId, coordinatorThreadId)
  }

  async reopenCompletedTask(
    projectId: string,
    coordinatorThreadId: string,
    taskId: string
  ): Promise<AssignmentPlan> {
    const active = await this.requireReopenable(
      await this.requireActive(projectId, coordinatorThreadId)
    )
    const task = this.requireTask(active, taskId)
    if (task.status !== 'completed') {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Task ${taskId} is ${task.status}, not completed`
      )
    }
    const updatedTask = buildReopenedTask(task, active.auditCycle?.reworkCycle ?? 1, active.version)
    const updated: AssignmentPlan = {
      ...active,
      status: 'running',
      completedAt: undefined,
      content: {
        ...active.content,
        tasks: active.content.tasks.map((candidate) =>
          candidate.id === task.id ? updatedTask : candidate
        )
      },
      updatedAt: this.now()
    }
    return this.persistPlan(updated, active.version)
  }

  /**
   * Add a task to the signed Assignment without a new sign-off. An Assignment is
   * a batch of work over a large surface area, and the user can add new work at
   * any point while it is active or finished. The graph decides what waits: a
   * task whose dependencies are already complete becomes ready, otherwise it is
   * blocked until they complete, and independent tasks run in parallel.
   */
  async appendFollowUpTask(
    projectId: string,
    coordinatorThreadId: string,
    input: AssignmentFollowUpTaskInput
  ): Promise<AssignmentPlan> {
    let active = await this.requireActive(projectId, coordinatorThreadId)
    const auditRework =
      active.auditCycle?.status === 'planning_rework' || active.auditCycle?.status === 'reworking'
    if (auditRework) {
      active = await this.requireAuditRework(active)
    } else if (!['approved', 'running', 'attention', 'completed'].includes(active.status)) {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Tasks cannot be added to a ${active.status} Assignment`
      )
    }
    const reworkCycle = auditRework ? (active.auditCycle?.reworkCycle ?? 1) : undefined
    const task = buildFollowUpTask(input, active.version, reworkCycle)
    const validation = validateAssignment({
      ...active.content,
      tasks: [...active.content.tasks, task]
    })
    if (!validation.valid) {
      throw new AssignmentEngineError(
        'validation_failed',
        validation.issues.map((issue) => issue.message).join('; ')
      )
    }
    const status = dependencyStatus(task.dependsOn, completedTaskIds(active.content.tasks))
    const updated: AssignmentPlan = {
      ...active,
      status: active.status === 'attention' ? 'attention' : 'running',
      completedAt: undefined,
      content: { ...active.content, tasks: [...active.content.tasks, { ...task, status }] },
      updatedAt: this.now()
    }
    return this.persistPlan(updated, active.version)
  }

  async assignTask(
    assignmentId: string,
    taskId: string,
    operationId: string
  ): Promise<AssignmentToolResult> {
    const existingOperation = await this.repo.getOperation(operationId, assignmentId, 'assign_task')
    if (existingOperation) return { ...existingOperation, idempotent: true }

    const active = await this.requireById(assignmentId)
    const task = this.requireTask(active, taskId)
    const retryingStoppedTask = task.status === 'attention' && task.report === undefined
    if (!['ready', 'rework', 'failed'].includes(task.status) && !retryingStoppedTask) {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Task ${taskId} is ${task.status}, not ready or retryable for assignment`
      )
    }

    const coordinator = await this.threads.getThread(active.projectId, active.coordinatorThreadId)
    if (!coordinator?.settings) {
      throw new AssignmentEngineError('invalid_transition', 'Coordinator settings are missing')
    }
    if (!this.repo.claimOperation(operationId, assignmentId, 'assign_task')) {
      throw new AssignmentEngineError('invalid_transition', 'Assignment operation is in progress')
    }

    // A failed or stopped task is re-dispatchable. Keep the original durable
    // worker thread and its full context whenever it still exists, even if the
    // work finished long ago: only an evicted/missing thread (or one no longer
    // linked to this task) is dropped and replaced with a fresh worker. A late
    // harness error on a thread that really is gone must not report as this
    // task's current worker.
    const retryingWorker = task.status === 'failed' || retryingStoppedTask
    let staleThreadId: string | undefined
    let dispatchBase: AssignmentTask
    if (retryingWorker || task.status === 'rework') {
      const existingThread = task.threadId
        ? await this.threads.getThread(active.projectId, task.threadId)
        : null
      const reusableThread =
        existingThread !== null &&
        existingThread.assignmentId === active.id &&
        existingThread.assignmentRole === 'worker' &&
        existingThread.coordinatorThreadId === active.coordinatorThreadId
      if (reusableThread) {
        dispatchBase = { ...task, report: undefined, review: undefined }
      } else {
        staleThreadId = task.threadId
        dispatchBase = {
          ...task,
          report: undefined,
          review: undefined,
          workerName: undefined,
          threadId: undefined
        }
      }
    } else {
      dispatchBase = task
    }
    if (staleThreadId && staleThreadId !== active.coordinatorThreadId) {
      this.removeApiCapabilitiesForThread(active.id, staleThreadId)
      // The thread may already be evicted; only unlink and retire what exists.
      if (await this.threads.getThread(active.projectId, staleThreadId)) {
        await this.threads.unlinkAssignmentThread(active.projectId, staleThreadId)
        await this.retireReplacedWorker(active.projectId, staleThreadId)
      }
    }

    let assignedTask: AssignmentTask
    let thread: Thread | null = coordinator
    if (dispatchBase.owner === 'senior') {
      assignedTask = {
        ...dispatchBase,
        threadId: active.coordinatorThreadId,
        status: 'running',
        startedAt: this.now()
      }
    } else if (dispatchBase.threadId) {
      assignedTask = { ...dispatchBase, status: 'running', startedAt: this.now() }
      thread = await this.threads.getThread(active.projectId, dispatchBase.threadId)
    } else {
      const workerName = await this.workers.workerName(active)
      const settings = await this.workers.workerSettings(active, task, coordinator.settings)
      // The scope may be a worktree created right here, so it is resolved before
      // the thread exists: a worker must never start its first turn in the wrong
      // checkout because its scope arrived late.
      const scopeBucketId = await this.resolveWorkerScope(active, task, workerName)
      thread = await this.threads.createThread({
        projectId: active.projectId,
        providerId: settings.providerId,
        title: `${workerName}: ${task.title}`,
        titleSource: 'manual',
        settings,
        featureSlug: coordinator.featureSlug,
        scopeBucketId,
        workingDirectory: coordinator.workingDirectory,
        assignmentId: active.id,
        assignmentRole: 'worker',
        assignmentTaskId: task.id,
        coordinatorThreadId: active.coordinatorThreadId
      })
      assignedTask = {
        ...dispatchBase,
        workerName,
        threadId: thread.id,
        workerScopeBucketId: scopeBucketId,
        status: 'running',
        startedAt: this.now()
      }
      await this.artifacts.writeAuditChecklist(active, assignedTask)
    }

    const updated = await this.replaceTask(active, assignedTask, 'running')
    const result: AssignmentToolResult = {
      assignment: updated,
      task: assignedTask,
      thread: thread ?? undefined,
      idempotent: false
    }
    this.repo.completeOperation(operationId, assignmentId, 'assign_task', result)
    return result
  }

  async reportTask(
    assignmentId: string,
    taskId: string,
    workerThreadId: string,
    report: AssignmentTaskReport,
    operationId: string
  ): Promise<AssignmentToolResult> {
    const active = await this.requireById(assignmentId)
    const task = this.requireTask(active, taskId)
    const operationKey = this.operationKey(operationId, task)
    const existingOperation = await this.repo.getOperation(
      operationKey,
      assignmentId,
      'report_task'
    )
    if (existingOperation) return { ...existingOperation, idempotent: true }
    if (task.threadId !== workerThreadId) {
      throw new AssignmentEngineError('unauthorized', 'Worker thread does not own this task')
    }
    if (task.status !== 'running') {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Task ${taskId} is ${task.status}, not running`
      )
    }
    const worker = await this.threads.getThread(active.projectId, workerThreadId)
    const validOwner =
      task.owner === 'senior'
        ? workerThreadId === active.coordinatorThreadId && worker?.assignmentRole === 'coordinator'
        : worker?.assignmentId === assignmentId &&
          worker.assignmentTaskId === taskId &&
          worker.coordinatorThreadId === active.coordinatorThreadId
    if (!validOwner) {
      throw new AssignmentEngineError('unauthorized', 'Task thread metadata does not match')
    }
    // Reporting is the only path that advances a worker task to `reported` and
    // prompts the coordinator's audit. A worker thread whose reporting the user
    // switched off is a private iteration loop, so its report is refused here
    // rather than silently ignored   the task must not move and the coordinator
    // must never be woken.
    if (task.owner === 'worker' && !workerReportsToCoordinator(worker?.settings)) {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Reporting to the Sr. Engineer is switched off for worker thread ${workerThreadId}. Do not call report-task; finish the work in the conversation and explain the outcome and your verification in your reply.`
      )
    }
    if (report.status === 'ready_for_audit') {
      await this.artifacts.requireWorkerTestEvidence(active, task)
    }
    if (!this.repo.claimOperation(operationKey, assignmentId, 'report_task')) {
      throw new AssignmentEngineError('invalid_transition', 'Assignment operation is in progress')
    }
    const status = report.status === 'ready_for_audit' ? 'reported' : 'attention'
    const reportedTask: AssignmentTask = { ...task, report, status }
    const updated = await this.replaceTask(
      active,
      reportedTask,
      report.status === 'ready_for_audit' ? 'running' : 'attention'
    )
    const result: AssignmentToolResult = {
      assignment: updated,
      task: reportedTask,
      idempotent: false
    }
    this.repo.completeOperation(operationKey, assignmentId, 'report_task', result)
    return result
  }

  async submitTaskTestEvidence(
    assignmentId: string,
    taskId: string,
    workerThreadId: string,
    kind: 'baseline' | 'check',
    content: string,
    operationId: string
  ): Promise<AssignmentToolResult> {
    const active = await this.requireById(assignmentId)
    const task = this.requireTask(active, taskId)
    const operationKey = this.operationKey(operationId, task)
    const existingOperation = await this.repo.getOperation(
      operationKey,
      assignmentId,
      'submit_test_evidence'
    )
    if (existingOperation) return { ...existingOperation, idempotent: true }
    if (task.threadId !== workerThreadId) {
      throw new AssignmentEngineError('unauthorized', 'Worker thread does not own this task')
    }
    if (task.status !== 'running') {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Task ${taskId} is ${task.status}, not running`
      )
    }
    const worker = await this.threads.getThread(active.projectId, workerThreadId)
    const validOwner =
      task.owner === 'senior'
        ? workerThreadId === active.coordinatorThreadId && worker?.assignmentRole === 'coordinator'
        : worker?.assignmentId === assignmentId &&
          worker.assignmentTaskId === taskId &&
          worker.coordinatorThreadId === active.coordinatorThreadId
    if (!validOwner) {
      throw new AssignmentEngineError('unauthorized', 'Task thread metadata does not match')
    }
    if (!content.trim() || content.length > 750_000) {
      throw new AssignmentEngineError(
        'validation_failed',
        'Test evidence must contain between 1 and 750000 characters'
      )
    }
    if (!this.repo.claimOperation(operationKey, assignmentId, 'submit_test_evidence')) {
      throw new AssignmentEngineError('invalid_transition', 'Evidence submission is in progress')
    }

    try {
      await this.artifacts.writeTaskEvidence(active, workerThreadId, kind, content)
      const result: AssignmentToolResult = {
        assignment: active,
        task,
        idempotent: false
      }
      this.repo.completeOperation(operationKey, assignmentId, 'submit_test_evidence', result)
      return result
    } catch (error) {
      this.repo.releaseOperation(operationKey, assignmentId, 'submit_test_evidence')
      throw error
    }
  }

  async reviewTask(
    assignmentId: string,
    taskId: string,
    coordinatorThreadId: string,
    review: AssignmentTaskReview,
    operationId: string
  ): Promise<AssignmentToolResult> {
    const active = await this.requireById(assignmentId)
    if (active.coordinatorThreadId !== coordinatorThreadId) {
      throw new AssignmentEngineError('unauthorized', 'Only the Sr. Engineer can review tasks')
    }
    const task = this.requireTask(active, taskId)
    const operationKey = this.operationKey(operationId, task)
    const existingOperation = await this.repo.getOperation(
      operationKey,
      assignmentId,
      'review_task'
    )
    if (existingOperation) return { ...existingOperation, idempotent: true }
    if (!['reported', 'attention', 'failed'].includes(task.status)) {
      throw new AssignmentEngineError('invalid_transition', `Task ${taskId} has not reported`)
    }
    if (!this.repo.claimOperation(operationKey, assignmentId, 'review_task')) {
      throw new AssignmentEngineError('invalid_transition', 'Assignment operation is in progress')
    }
    const activeReworkCycle =
      active.auditCycle?.status === 'reworking' ? (active.auditCycle.reworkCycle ?? 1) : undefined
    const reviewedTask = buildReviewedTask(
      task,
      review,
      activeReworkCycle,
      active.version,
      this.now()
    )
    const tasks = active.content.tasks.map((candidate) =>
      candidate.id === taskId ? reviewedTask : candidate
    )
    const unblocked = unblockDependentTasks(tasks)
    const allComplete = allTasksCompleted(unblocked)
    const hasFailed = anyTaskFailed(unblocked)
    const now = this.now()
    const updated: AssignmentPlan = {
      ...active,
      status: allComplete ? 'completed' : hasFailed ? 'attention' : 'running',
      content: { ...active.content, tasks: unblocked },
      ...(allComplete
        ? {
            auditCycle: {
              ...active.auditCycle,
              ...(activeReworkCycle ? { reworkCycle: activeReworkCycle } : {}),
              status: 'available',
              availableAt: now,
              startedAt: undefined,
              reportedAt: undefined,
              completedAt: undefined
            }
          }
        : {}),
      updatedAt: now,
      completedAt: allComplete ? now : undefined
    }
    const saved = await this.persistPlan(updated, active.version)
    if (allComplete) {
      this.removeWorkerApiCapabilitiesForAssignment(active.id)
    }
    const result: AssignmentToolResult = {
      assignment: saved,
      task: reviewedTask,
      idempotent: false
    }
    this.repo.completeOperation(operationKey, assignmentId, 'review_task', result)
    return result
  }

  /**
   * Settle a worker task whose thread has already finished as completed.
   *
   * A worker with reporting switched off finishes its turn without submitting a
   * report, so its task stays `running` in the Assignment lifecycle. When the
   * user switches reporting back on for that already-finished worker there is
   * no report to wait for: leaving the task `running` makes the coordinator
   * panel wait on a thread that will never produce another report. Settle the
   * task and any now-unblocked dependents here instead.
   */
  async completeFinishedWorkerTask(
    assignmentId: string,
    workerThreadId: string
  ): Promise<AssignmentPlan> {
    const active = await this.requireById(assignmentId)
    if (active.status === 'stopped') return active
    const task = active.content.tasks.find(
      (candidate) => candidate.owner === 'worker' && candidate.threadId === workerThreadId
    )
    if (!task || task.status !== 'running') return active
    if (task.report && (!task.startedAt || task.report.reportedAt >= task.startedAt)) {
      return active
    }
    const now = this.now()
    const report: AssignmentTaskReport = {
      status: 'ready_for_audit',
      summary: 'The worker finished its turn while reporting to the Sr. Engineer was switched off.',
      evidence: [],
      reportedAt: now
    }
    const reviewedTask: AssignmentTask = {
      ...task,
      status: 'completed',
      report,
      review: {
        decision: 'pass',
        checklistResults: [],
        notes: 'Settled as completed when reporting was switched back on for the finished worker.',
        reviewedAt: now
      },
      completedAt: now
    }
    const tasks = active.content.tasks.map((candidate) =>
      candidate.id === task.id ? reviewedTask : candidate
    )
    const unblocked = unblockDependentTasks(tasks)
    const allComplete = allTasksCompleted(unblocked)
    const hasFailed = anyTaskFailed(unblocked)
    const activeReworkCycle =
      active.auditCycle?.status === 'reworking' ? (active.auditCycle.reworkCycle ?? 1) : undefined
    const updated: AssignmentPlan = {
      ...active,
      status: allComplete ? 'completed' : hasFailed ? 'attention' : 'running',
      content: { ...active.content, tasks: unblocked },
      ...(allComplete
        ? {
            auditCycle: {
              ...active.auditCycle,
              ...(activeReworkCycle ? { reworkCycle: activeReworkCycle } : {}),
              status: 'available',
              availableAt: now,
              startedAt: undefined,
              reportedAt: undefined,
              completedAt: undefined
            }
          }
        : {}),
      updatedAt: now,
      completedAt: allComplete ? now : undefined
    }
    const saved = await this.persistPlan(updated, active.version)
    if (allComplete) this.removeWorkerApiCapabilitiesForAssignment(active.id)
    return saved
  }

  async stopWorker(assignmentId: string, workerThreadId: string): Promise<AssignmentPlan> {
    const active = await this.requireById(assignmentId)
    const task = active.content.tasks.find(
      (candidate) => candidate.owner === 'worker' && candidate.threadId === workerThreadId
    )
    if (!task) throw new AssignmentEngineError('not_found', 'Assignment worker task not found')
    if (!['running', 'reported', 'auditing', 'rework'].includes(task.status)) {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Task ${task.id} is ${task.status}, not active`
      )
    }
    const updated: AssignmentPlan = {
      ...active,
      status: 'attention',
      content: {
        ...active.content,
        tasks: active.content.tasks.map((candidate) =>
          candidate.id === task.id ? { ...candidate, status: 'attention' } : candidate
        )
      },
      updatedAt: this.now()
    }
    return this.persistPlan(updated, active.version)
  }

  async markWorkerSteered(assignmentId: string, workerThreadId: string): Promise<AssignmentPlan> {
    const active = await this.requireById(assignmentId)
    const task = active.content.tasks.find(
      (candidate) => candidate.owner === 'worker' && candidate.threadId === workerThreadId
    )
    if (!task) throw new AssignmentEngineError('not_found', 'Assignment worker task not found')
    // A worker whose reporting the user switched off is a private iteration loop:
    // its turns never hand back, so they must never move the Assignment lifecycle
    // either. Without this the task flips to `running` on every turn and stays
    // there, since no report will ever arrive to settle it. The coordinator panel
    // shows the worker thread's own live status instead.
    const worker = await this.threads.getThread(active.projectId, workerThreadId)
    if (!workerReportsToCoordinator(worker?.settings)) return active
    if (
      task.status === 'running' &&
      active.status === 'running' &&
      task.report === undefined &&
      task.review === undefined
    ) {
      return active
    }
    const tasks = buildSteeredTasks(active.content.tasks, task.id, this.now())
    const status = planStatusAfterSteer(tasks)
    const updated: AssignmentPlan = {
      ...active,
      status,
      completedAt: undefined,
      content: { ...active.content, tasks },
      updatedAt: this.now()
    }
    return this.persistPlan(updated, active.version)
  }

  workerPrompt(plan: AssignmentPlan, task: AssignmentTask, featureSlug: string): string {
    return buildWorkerPrompt(plan, task, featureSlug)
  }

  /**
   * The scope bucket a worker's thread is created in.
   *
   * The cascade has three levels and the narrowest explicit choice wins: the
   * task, then its phase, then the Assignment's own worker scope. `inherit` is not
   * a choice of its own, it defers to the level above, which is exactly what its
   * picker row shows, so only a level with no choice at all falls back to the
   * Assignment's own scope, which is the Sr. Engineer's, frozen at sign-off.
   * `workerScopeBucketId` is never consulted here: a task whose scope the user
   * changed back to `inherit` must run where `inherit` points now, not in the
   * checkout an earlier choice created.
   * Every non-inherit choice goes to the app, which validates a named scope and
   * may create a worktree.
   */
  private async resolveWorkerScope(
    active: AssignmentPlan,
    task: AssignmentTask,
    workerName: string
  ): Promise<string> {
    const assignmentScopeBucketId = active.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID
    const phase = active.content.phases.find((candidate) => candidate.id === task.phaseId)
    const choice = [task.workerScope, phase?.workerScope, active.content.workerScope].find(
      (candidate): candidate is ScopeChoice =>
        candidate !== undefined && candidate.mode !== 'inherit'
    )
    if (choice === undefined) return assignmentScopeBucketId
    const request: WorkerScopeRequest = {
      projectId: active.projectId,
      assignmentId: active.id,
      taskId: task.id,
      taskTitle: task.title,
      workerName,
      assignmentScopeBucketId,
      choice,
      ...(task.workerScopeBucketId === undefined
        ? {}
        : { existingBucketId: task.workerScopeBucketId })
    }
    return this.workerScopes.provisionWorkerScope(request)
  }

  /**
   * Operation keys are scoped to the task run they belong to.
   *
   * A retried request inside one worker run must replay its stored result, but a
   * task that was steered or re-dispatched starts a new run: `startedAt` moves
   * and its report, review and evidence are cleared. Replaying the previous
   * run's report or evidence for that new run reused stale test evidence and left
   * the task `running` with no report, so the task identity and start belong in
   * the key.
   */
  private operationKey(operationId: string, task: AssignmentTask): string {
    return `${operationId}#${task.id}@${task.startedAt ?? 0}`
  }

  private async requireActive(
    projectId: string,
    coordinatorThreadId: string
  ): Promise<AssignmentPlan> {
    return requireActivePlan(this.repo, projectId, coordinatorThreadId)
  }

  private async requireById(assignmentId: string): Promise<AssignmentPlan> {
    return requirePlanById(this.repo, assignmentId)
  }

  private requireTask(plan: AssignmentPlan, taskId: string): AssignmentTask {
    return requireTaskInPlan(plan, taskId)
  }

  private async requireAuditRework(plan: AssignmentPlan): Promise<AssignmentPlan> {
    return this.auditCycle.requireRework(plan)
  }

  /**
   * Completed work can be reopened during audit rework or from a plain
   * coordinator follow-up. The latter keeps the same signed Assignment and
   * its existing worker threads instead of forcing a replacement Assignment.
   */
  private async requireReopenable(plan: AssignmentPlan): Promise<AssignmentPlan> {
    if (plan.auditCycle?.status === 'planning_rework' || plan.auditCycle?.status === 'reworking') {
      return this.requireAuditRework(plan)
    }
    if (plan.status !== 'completed' && plan.status !== 'running') {
      throw new AssignmentEngineError(
        'invalid_transition',
        `Task work cannot be reopened on a ${plan.status} Assignment`
      )
    }
    return plan
  }

  private async replaceTask(
    active: AssignmentPlan,
    task: AssignmentTask,
    status: AssignmentPlan['status']
  ): Promise<AssignmentPlan> {
    const updated: AssignmentPlan = {
      ...active,
      status,
      content: {
        ...active.content,
        tasks: active.content.tasks.map((candidate) =>
          candidate.id === task.id ? task : candidate
        )
      },
      updatedAt: this.now()
    }
    return this.persistPlan(updated, active.version)
  }

  /**
   * Save a plan after settling its audit offer against its own task graph, then
   * rewrite the reviewable markdown. Every writer that can reopen finished work
   * goes through here, so an offered audit and the plan it belongs to can never
   * disagree about whether the implementation is finished.
   */
  private async persistPlan(
    plan: AssignmentPlan,
    approvedVersion?: number
  ): Promise<AssignmentPlan> {
    const settled = settleAuditOffer(plan)
    await this.repo.save(settled, approvedVersion)
    // The plan now exists, so the coordinator thread owns an Assignment and the
    // view must read it: the marker is what lets the Assignment card and the
    // header's Studio control appear for an Assignment an agent created from a
    // plain conversation, on this mount and every later one.
    markThreadEngineeringEngaged(this.db, settled.projectId, settled.coordinatorThreadId)
    await this.artifacts.writeMarkdown(settled)
    return settled
  }

  private async persist(plan: AssignmentPlan): Promise<void> {
    await this.persistPlan(plan)
  }
}
