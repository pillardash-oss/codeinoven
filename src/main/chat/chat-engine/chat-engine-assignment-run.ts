import { createHash, randomBytes } from 'crypto'
import { createServer } from 'http'
import type { IncomingMessage, ServerResponse } from 'http'
import { Logger } from '../../system/logger'
import { AssignmentEngineError } from '../../../lib/engines/assignment-engine'
import { workerReportsToCoordinator } from '../../../lib/types'
import { validateBoundedString, validateEntityId } from '../../ipc/ipc-validation'
import type { AgentMessage, AssignmentPlan, AuditReport, ThreadSettings } from '../../../lib/types'
import { parseGeneratedAssignmentContent } from '../../../lib/assignment/assignment-validation'
import type { AssignmentApiCapability } from './chat-engine-types'
import type { ProjectEnvironmentContext } from '../../utilities/agent-secret-service'
import { AssignmentApiRequestError, rawErrorMessage } from './chat-engine-errors'
import {
  apiFollowUpTask,
  apiString,
  apiTaskReport,
  apiTaskReview,
  apiTestEvidenceContent,
  apiTestEvidenceKind,
  assignmentApiErrorStatus,
  coordinatorHandoffQueuePath,
  listenAssignmentApi,
  readAssignmentApiBody,
  writeAssignmentApiResponse
} from './chat-engine-pure'
import type { ChatEngine } from '../chat-engine'

/** ChatEngine assignment-run: one concern, moved verbatim from the composition root. */
export class ChatEngineAssignmentRun {
  constructor(private readonly host: ChatEngine) {}

  async completeCoordinatorHandoff(
    projectId: string,
    threadId: string,
    messageId: string
  ): Promise<void> {
    await this.host.units['assignment'].withCoordinatorHandoffQueueLock(
      projectId,
      threadId,
      async () => {
        const queue = await this.host.units['assignment'].readCoordinatorHandoffQueue(
          projectId,
          threadId
        )
        const items = queue.items.filter((item) => item.id !== messageId)
        if (items.length === queue.items.length) return
        const path = coordinatorHandoffQueuePath(projectId, threadId)
        if (items.length === 0) {
          await this.host.storage.remove(path)
          return
        }
        await this.host.storage.write(path, { ...queue, items })
      }
    )
  }

  /**
   * Run one delegated prompt on the model the user assigned to a named piece of
   * design work.
   *
   * This is the same disposable one-shot lane the auxiliary roles use: the
   * assigned harness, a session that carries only the assigned model as its
   * candidate, no tools, and minimal reasoning unless the user chose a level.
   * The assignment is never overridden, never upgraded to a stronger model and
   * never failed over to another provider: a design assignment is a model the
   * user picked, so a model that fails is reported as a failure rather than
   * quietly replaced.
   */
  async startAssignment(
    projectId: string,
    coordinatorThreadId: string,
    origin: 'user' | 'internal' = 'user'
  ): Promise<AssignmentPlan> {
    projectId = validateEntityId(projectId, 'Project ID')
    coordinatorThreadId = validateEntityId(coordinatorThreadId, 'Coordinator thread ID')
    this.host.units['assignment'].clearAssignmentImplementation(projectId, coordinatorThreadId)
    await this.ensureAssignmentApi()
    const coordinator = await this.host.threadManager.getThread(projectId, coordinatorThreadId)
    if (!coordinator?.settings) throw new Error('Sr. Engineer settings are missing')

    // Engineering planning deliberately restricts the harness session to
    // read-only research tools. OpenCode persists that policy on the session,
    // so omitting an allowed-tools override on the first implementation prompt
    // does not restore shell/edit access. Retire the planning session before
    // approval is persisted: every signed Assignment must start execution in a
    // fresh harness session, while the durable thread mirror carries its full
    // conversation into the replacement session.
    if (coordinator.sessionId) {
      const planningSessionId = coordinator.sessionId
      this.host.units['turns-sessions'].retireSessionState(planningSessionId)
      await this.host.threadManager.clearSessionId(projectId, coordinatorThreadId)
      Logger.info('Retired the planning session before Assignment execution', {
        projectId,
        threadId: coordinatorThreadId,
        sessionId: planningSessionId
      })
    }
    const assignment = await this.host.state.assignmentEngine.approve(
      projectId,
      coordinatorThreadId,
      this.host.state.specEngine
    )
    if (assignment.status === 'stopped') {
      throw new AssignmentEngineError('invalid_transition', 'The Assignment has been stopped')
    }
    const achievementMode = coordinator.settings.loopMode === true
    const coordinatorSettings: ThreadSettings = {
      ...coordinator.settings,
      assignmentMode: false,
      loopMode: achievementMode
    }
    await this.host.threadManager.updateSettings(
      projectId,
      coordinatorThreadId,
      coordinatorSettings
    )
    await this.host.units['assignment'].sendAssignmentCoordinatorPrompt(
      assignment,
      coordinatorSettings,
      this.host.units['assignment'].coordinatorAssignmentPrompt(assignment),
      origin === 'user' ? { action: 'Sign off & assign' } : undefined
    )
    return assignment
  }

  assignmentApiInstructions(role: 'coordinator' | 'worker' = 'coordinator'): string {
    const shared = [
      `API base URL: ${this.host.state.assignmentApiBaseUrl}`,
      'Authorization header: Bearer $CIO_ASSIGNMENT_API_TOKEN',
      "The app injects CIO_ASSIGNMENT_API_URL and CIO_ASSIGNMENT_API_TOKEN into this thread's shell environment on every turn. Use those variables directly in commands, never print or paste their values, and never ask the user for this internal token.",
      'Allowed POST JSON endpoints:'
    ]
    const workerEndpoints = [
      '- /v1/assignments/submit-test-evidence   { "assignmentId": "...", "taskId": "...", "workerThreadId": "...", "operationId": "unique-id", "kind": "baseline|check", "content": "complete focused test output" }. Worker capabilities submit for their own task; the coordinator submits for a running senior-owned task using the coordinator thread ID.',
      '- /v1/assignments/report-task   { "assignmentId": "...", "taskId": "...", "workerThreadId": "...", "operationId": "unique-id", "report": { "status": "ready_for_audit|blocked|failed", "summary": "...", "evidence": ["..."], "commitHash": "..." } }'
    ]
    const coordinatorEndpoints = [
      '- /v1/assignments/get   { "assignmentId": "..." }',
      '- /v1/assignments/assign-task   { "assignmentId": "...", "taskId": "...", "operationId": "unique-id" }. Assigns ready/rework/failed tasks and retries stopped attention tasks that have no report. Re-dispatching reuses the original worker thread and its context whenever that thread still exists, and creates a fresh worker only if it was evicted.',
      ...workerEndpoints,
      '- /v1/assignments/review-task   { "assignmentId": "...", "taskId": "...", "coordinatorThreadId": "...", "operationId": "unique-id", "review": { "decision": "pass|rework|fail", "checklistResults": [{ "item": "...", "passed": true, "evidence": "..." }], "notes": "..." } }. A rework decision automatically reassigns the approved task and sends these findings to its worker; do not call assign-task or propose-rework-assignment afterward.',
      '- /v1/assignments/reopen-task   { "assignmentId": "...", "taskId": "..." }. Reopens a completed task as rework for assign-task; its existing worker thread is reused.',
      '- /v1/assignments/add-followup-task   { "assignmentId": "...", "task": { "id": "...", "phaseId": "...", "title": "...", "description": "...", "prompt": "...", "owner": "senior|worker", "dependsOn": [], "expectedFiles": [], "auditChecklist": [] } }. Appends a new task to this Assignment without a new sign-off; works while the Assignment is approved, running, in attention, or completed. A task whose dependencies are all complete becomes ready immediately and one with unmet dependencies is blocked until they complete. Use this for every new user-requested task, then call assign-task for every ready task immediately.',
      '- /v1/assignments/propose-rework-assignment (coordinator only)   { "assignmentId": "...", "assignment": { "title": "...", "summary": "...", "phases": [], "tasks": [] } }. Reserved for proposing a revised Assignment version for user review during audit rework or scope repair. Never use it for new user-requested tasks (append them with add-followup-task), task corrections, review findings, or audit rework findings.',
      '- /v1/assignments/request-reaudit (coordinator only, after direct Sr. Engineer corrections are checked)   { "assignmentId": "..." }',
      '- /v1/assignments/steer-worker   { "assignmentId": "...", "workerThreadId": "...", "instruction": "1-20000 characters of user instruction" }. Reopens the worker task and Assignment when they had completed, then forwards the update to that same worker thread.',
      '- /v1/assignments/stop-worker   { "assignmentId": "...", "workerThreadId": "..." }. Reassign the resulting attention task with assign-task to retry it in the same worker thread while that thread still exists.'
    ]
    return [
      ...shared,
      ...(role === 'worker' ? workerEndpoints : coordinatorEndpoints),
      'Use Content-Type: application/json. Reusing an operationId safely returns the original result.'
    ].join('\n')
  }

  /**
   * The volatile half of the Assignment API contract.
   *
   * A continuation turn used to rely on the contract already in the thread, which
   * is true for the endpoints and false for the address and access key: the app
   * restarts, the port or the capability is reissued, and the agent keeps sending
   * the pair it was briefed with until every call answers `Unauthorized`. Every
   * later turn therefore states the pair that is live right now, and says it
   * replaces any earlier one.
   */
  assignmentApiReconnectInstructions(): string {
    return [
      'Assignment API reconnect for this app run (the address and access key change when the app restarts; this pair replaces any earlier one, and the endpoints and the rest of the contract are already in this thread):',
      `API base URL: ${this.host.state.assignmentApiBaseUrl}`,
      'Authorization header: Bearer $CIO_ASSIGNMENT_API_TOKEN',
      "The app injects the live URL and token into this thread's shell environment as CIO_ASSIGNMENT_API_URL and CIO_ASSIGNMENT_API_TOKEN. Use those variables directly, never print or paste their values, and never ask the user for this internal token."
    ].join('\n')
  }

  /**
   * The environment every agent turn runs with: project and collected secrets
   * plus the internal Assignment API channel for this thread. The capability is
   * delivered through the shell environment rather than prompt text, so a
   * harness that compacts or re-reads its thread can still authenticate without
   * ever asking the user for an app-internal key.
   */
  async turnEnvironment(context: ProjectEnvironmentContext): Promise<Record<string, string>> {
    const environment = await this.host.state.agentSecrets.turnEnvironment(context)
    try {
      return { ...environment, ...(await this.assignmentEnvironment(context)) }
    } catch (error) {
      Logger.dev('Assignment API environment could not be resolved:', error)
      return environment
    }
  }

  private async assignmentEnvironment(
    context: ProjectEnvironmentContext
  ): Promise<Record<string, string>> {
    const thread = await this.host.threadManager.getThread(context.projectId, context.threadId)
    if (!thread?.assignmentId || !thread.assignmentRole) return {}
    if (thread.assignmentRole === 'worker' && !workerReportsToCoordinator(thread.settings)) {
      return {}
    }
    const assignment = (
      await this.host.state.assignmentEngine.listVersions(thread.assignmentId)
    ).at(-1)
    if (!assignment || assignment.status === 'stopped') return {}
    let capability: AssignmentApiCapability
    if (thread.assignmentRole === 'worker') {
      if (!thread.assignmentTaskId) return {}
      const task = assignment.content.tasks.find(
        (candidate) => candidate.id === thread.assignmentTaskId && candidate.threadId === thread.id
      )
      if (!task) return {}
      capability = {
        role: 'worker',
        assignmentId: assignment.id,
        threadId: thread.id,
        taskId: task.id
      }
    } else {
      if (assignment.coordinatorThreadId !== thread.id) return {}
      capability = { role: 'coordinator', assignmentId: assignment.id, threadId: thread.id }
    }
    await this.ensureAssignmentApi()
    const baseUrl = this.host.state.assignmentApiBaseUrl
    if (!baseUrl) return {}
    const token = this.assignmentApiCapability(capability)
    return { CIO_ASSIGNMENT_API_URL: baseUrl, CIO_ASSIGNMENT_API_TOKEN: token }
  }

  async ensureAssignmentApi(): Promise<void> {
    if (this.host.state.assignmentApiServer && this.host.state.assignmentApiBaseUrl) return
    const server = createServer((request, response) => {
      void this.handleAssignmentApiRequest(request, response)
    })
    const persistedPort = await this.host.state.assignmentEngine.loadApiPort()
    let boundPort: number | null = null
    if (persistedPort !== null) {
      try {
        boundPort = await listenAssignmentApi(server, persistedPort)
      } catch {
        Logger.info('Assignment API port is unavailable; binding a fresh port', {
          persistedPort
        })
      }
    }
    boundPort ??= await listenAssignmentApi(server, 0)
    this.host.state.assignmentApiServer = server
    this.host.state.assignmentApiBaseUrl = `http://127.0.0.1:${boundPort}`
    this.host.state.assignmentEngine.saveApiPort(boundPort)
    for (const [
      token,
      capability
    ] of await this.host.state.assignmentEngine.loadApiCapabilities()) {
      if (
        capability.role === 'worker' &&
        !(await this.host.units['assignment-workers'].assignmentWorkerCapabilityIsCurrent(
          capability
        ))
      ) {
        this.host.state.assignmentEngine.removeApiCapability(token)
        void this.host.units['assignment-workers']
          .retireOrphanedAssignmentWorker(capability)
          .catch((error: unknown) => {
            Logger.info('Stale Assignment worker cleanup was incomplete', {
              assignmentId: capability.assignmentId,
              threadId: capability.threadId,
              error: error instanceof Error ? error.message : String(error)
            })
          })
        continue
      }
      this.host.state.assignmentApiCapabilities.set(token, capability)
    }
    Logger.info('Assignment API listening', { baseUrl: this.host.state.assignmentApiBaseUrl })
  }

  async handleAssignmentApiRequest(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    try {
      const token = request.headers.authorization?.replace(/^Bearer\s+/u, '') ?? ''
      const capability = this.host.state.assignmentApiCapabilities.get(token)
      if (!capability) {
        writeAssignmentApiResponse(response, 401, { error: 'Unauthorized' })
        return
      }
      if (request.method !== 'POST') {
        writeAssignmentApiResponse(response, 405, { error: 'Method not allowed' })
        return
      }
      const body = await readAssignmentApiBody(request)
      const path = new URL(request.url ?? '/', this.host.state.assignmentApiBaseUrl).pathname
      await this.assertAssignmentApiCapability(token, capability, path, body)
      const requestAssignmentId = apiString(body.assignmentId, 'assignmentId')
      await this.withAssignmentApiLock(requestAssignmentId, async () => {
        if (path === '/v1/assignments/get') {
          const assignmentId = apiString(body.assignmentId, 'assignmentId')
          const assignment = (await this.host.state.assignmentEngine.listVersions(assignmentId)).at(
            -1
          )
          let auditReport: AuditReport | null = null
          if (
            assignment?.auditCycle?.reportId &&
            assignment.auditCycle.reportVersion !== undefined
          ) {
            try {
              auditReport =
                (await this.host.state.auditEngine.getVersion(
                  assignment.projectId,
                  assignment.coordinatorThreadId,
                  assignment.auditCycle.reportId,
                  assignment.auditCycle.reportVersion
                )) ?? null
            } catch {
              auditReport = null
            }
          }
          writeAssignmentApiResponse(response, assignment ? 200 : 404, {
            assignment: assignment ?? null,
            auditReport
          })
          return
        }
        if (path === '/v1/assignments/assign-task') {
          const previousTask = (
            await this.host.state.assignmentEngine.listVersions(requestAssignmentId)
          )
            .at(-1)
            ?.content.tasks.find((task) => task.id === body.taskId)
          const result = await this.host.state.assignmentEngine.assignTask(
            requestAssignmentId,
            apiString(body.taskId, 'taskId'),
            apiString(body.operationId, 'operationId')
          )
          if (previousTask?.threadId && previousTask.threadId !== result.task?.threadId) {
            this.host.units['assignment-workers'].revokeAssignmentWorkerCapabilities(
              requestAssignmentId,
              previousTask.threadId
            )
          }
          writeAssignmentApiResponse(response, 200, result)
          void this.host.units['assignment-workers']
            .dispatchAssignmentWorker(result)
            .catch((error: unknown) => {
              Logger.error('Assignment worker dispatch failed', {
                assignmentId: result.assignment.id,
                taskId: result.task?.id,
                threadId: result.thread?.id,
                error: error instanceof Error ? error.message : String(error)
              })
            })
          return
        }
        if (path === '/v1/assignments/report-task') {
          const report = apiTaskReport(body.report)
          const result = await this.host.state.assignmentEngine.reportTask(
            apiString(body.assignmentId, 'assignmentId'),
            apiString(body.taskId, 'taskId'),
            apiString(body.workerThreadId, 'workerThreadId'),
            report,
            apiString(body.operationId, 'operationId')
          )
          if (
            result.task?.owner === 'worker' &&
            (result.task.status === 'reported' || result.task.status === 'attention')
          ) {
            // The report is already durable, so waking the coordinator is best
            // effort: a coordinator that is mid-turn must never turn a worker's
            // accepted report into a failed request. The wake is attempted on a
            // repeated report too, because the coordinator-snapshot claim is what
            // prevents a second prompt, not the operation id: a wake that could
            // not be delivered once still has to reach the coordinator on the
            // worker's retry.
            await this.host.units['audit']
              .promptCoordinatorForAudit(result.assignment, result.task.id, report)
              .catch((error: unknown) => {
                Logger.error('Assignment coordinator wake after a worker report failed', {
                  assignmentId: result.assignment.id,
                  taskId: result.task?.id,
                  error: error instanceof Error ? error.message : String(error)
                })
              })
          }
          writeAssignmentApiResponse(response, 200, result)
          return
        }
        if (path === '/v1/assignments/submit-test-evidence') {
          const kind = apiTestEvidenceKind(body.kind)
          const content = apiTestEvidenceContent(body.content)
          const result = await this.host.state.assignmentEngine.submitTaskTestEvidence(
            apiString(body.assignmentId, 'assignmentId'),
            apiString(body.taskId, 'taskId'),
            apiString(body.workerThreadId, 'workerThreadId'),
            kind,
            content,
            apiString(body.operationId, 'operationId')
          )
          writeAssignmentApiResponse(response, 200, {
            status: 'stored',
            kind,
            bytes: Buffer.byteLength(content),
            ...result
          })
          return
        }
        if (path === '/v1/assignments/review-task') {
          const review = apiTaskReview(body.review)
          const operationId = apiString(body.operationId, 'operationId')
          let result = await this.host.state.assignmentEngine.reviewTask(
            apiString(body.assignmentId, 'assignmentId'),
            apiString(body.taskId, 'taskId'),
            apiString(body.coordinatorThreadId, 'coordinatorThreadId'),
            review,
            operationId
          )
          let automaticReworkDispatch = false
          if (!result.idempotent && review.decision === 'rework' && result.task) {
            result = await this.host.state.assignmentEngine.assignTask(
              result.assignment.id,
              result.task.id,
              `review-rework-${createHash('sha256').update(operationId).digest('hex').slice(0, 24)}`
            )
            automaticReworkDispatch = true
            if (result.task?.owner === 'worker') {
              void this.host.units['assignment-workers']
                .dispatchAssignmentWorker(result, review)
                .catch((error: unknown) => {
                  Logger.error('Assignment task rework dispatch failed', {
                    assignmentId: result.assignment.id,
                    taskId: result.task?.id,
                    threadId: result.thread?.id,
                    error: error instanceof Error ? error.message : String(error)
                  })
                })
            }
          }
          let automaticReaudit = false
          if (
            result.assignment.status === 'completed' &&
            result.assignment.auditCycle?.status === 'available'
          ) {
            const coordinator = await this.host.threadManager.getThread(
              result.assignment.projectId,
              result.assignment.coordinatorThreadId
            )
            await this.host.threadManager.setAuditState(
              result.assignment.projectId,
              result.assignment.coordinatorThreadId,
              'offered'
            )
            await this.host.threadManager.setStatus(
              result.assignment.projectId,
              result.assignment.coordinatorThreadId,
              'spec',
              { read: false }
            )
            automaticReaudit = Boolean(result.assignment.auditCycle.reworkCycle)
            if (coordinator?.settings?.loopMode === true) {
              void this.host.units['misc'].continueLoop(
                result.assignment.projectId,
                result.assignment.coordinatorThreadId
              )
            } else if (result.assignment.auditCycle.reworkCycle) {
              void this.host.units['audit']
                .startAssignmentReaudit(result.assignment, coordinator?.settings)
                .catch((error) => {
                  Logger.error('Automatic Assignment reaudit failed', {
                    assignmentId: result.assignment.id,
                    reworkCycle: result.assignment.auditCycle?.reworkCycle,
                    error: rawErrorMessage(error)
                  })
                })
            }
            this.host.units['assignment-workers'].revokeAllAssignmentWorkerCapabilities(
              result.assignment.id
            )
          }
          writeAssignmentApiResponse(response, 200, {
            ...result,
            ...(automaticReworkDispatch
              ? {
                  nextAction: {
                    status:
                      result.task?.owner === 'worker' ? 'rework_dispatched' : 'senior_rework_ready',
                    message:
                      result.task?.owner === 'worker'
                        ? 'The approved task and review findings were returned directly to its worker. No user sign-off is required.'
                        : 'The approved task was returned directly to the Sr. Engineer. Continue the correction without requesting user sign-off.'
                  }
                }
              : {}),
            ...(automaticReaudit
              ? {
                  nextAction: {
                    status: 'reaudit_started_automatically',
                    message:
                      'All rework tasks passed. The independent re-audit started automatically; do not call request-reaudit.'
                  }
                }
              : {})
          })
          return
        }
        if (path === '/v1/assignments/reopen-task') {
          const current = (
            await this.host.state.assignmentEngine.listVersions(
              apiString(body.assignmentId, 'assignmentId')
            )
          ).at(-1)
          if (!current) throw new AssignmentApiRequestError(404, 'Assignment not found')
          const assignment = await this.host.state.assignmentEngine.reopenCompletedTask(
            current.projectId,
            capability.threadId,
            apiString(body.taskId, 'taskId')
          )
          writeAssignmentApiResponse(response, 200, { assignment })
          return
        }
        if (path === '/v1/assignments/add-followup-task') {
          const current = (
            await this.host.state.assignmentEngine.listVersions(
              apiString(body.assignmentId, 'assignmentId')
            )
          ).at(-1)
          if (!current) throw new AssignmentApiRequestError(404, 'Assignment not found')
          const assignment = await this.host.state.assignmentEngine.appendFollowUpTask(
            current.projectId,
            capability.threadId,
            apiFollowUpTask(body.task)
          )
          writeAssignmentApiResponse(response, 200, { assignment })
          return
        }
        if (path === '/v1/assignments/propose-rework-assignment') {
          const current = (
            await this.host.state.assignmentEngine.listVersions(
              apiString(body.assignmentId, 'assignmentId')
            )
          ).at(-1)
          if (!current) throw new AssignmentApiRequestError(404, 'Assignment not found')
          const coordinator = await this.host.threadManager.getThread(
            current.projectId,
            capability.threadId
          )
          if (!coordinator?.settings) {
            throw new AssignmentApiRequestError(409, 'Sr. Engineer settings are missing')
          }
          const assignment = await this.host.state.assignmentEngine.proposeAuditReworkDraft(
            current.projectId,
            capability.threadId,
            parseGeneratedAssignmentContent(body.assignment),
            {
              source: 'agent',
              actor: 'Sr. Engineer',
              harnessId: coordinator.settings.harnessId,
              providerId: coordinator.settings.providerId,
              modelId: coordinator.settings.modelId
            }
          )
          await this.host.threadManager.setStatus(current.projectId, capability.threadId, 'spec', {
            read: false
          })
          writeAssignmentApiResponse(response, 200, {
            assignment,
            status: 'awaiting_user_review'
          })
          return
        }
        if (path === '/v1/assignments/request-reaudit') {
          const current = (
            await this.host.state.assignmentEngine.listVersions(
              apiString(body.assignmentId, 'assignmentId')
            )
          ).at(-1)
          if (!current) throw new AssignmentApiRequestError(404, 'Assignment not found')
          if (
            current.auditCycle?.status === 'running' ||
            current.auditCycle?.status === 'report_ready'
          ) {
            writeAssignmentApiResponse(response, 200, {
              assignment: current,
              status:
                current.auditCycle.status === 'running' ? 'audit_running' : 'audit_report_ready',
              message:
                current.auditCycle.status === 'running'
                  ? 'The independent re-audit is already running.'
                  : 'The independent re-audit is complete and its report is ready for rework decisions.'
            })
            return
          }
          const assignment =
            current.auditCycle?.status === 'available'
              ? current
              : await this.host.state.assignmentEngine.makeAuditAvailable(
                  current.projectId,
                  capability.threadId
                )
          await this.host.threadManager.setAuditState(
            current.projectId,
            capability.threadId,
            'offered'
          )
          await this.host.threadManager.setStatus(current.projectId, capability.threadId, 'spec', {
            read: false
          })
          writeAssignmentApiResponse(response, 200, { assignment, status: 'audit_available' })
          void this.host.units['audit'].startAssignmentReaudit(assignment).catch((error) => {
            Logger.error('Requested Assignment reaudit failed', {
              assignmentId: assignment.id,
              reworkCycle: assignment.auditCycle?.reworkCycle,
              error: rawErrorMessage(error)
            })
          })
          return
        }
        if (path === '/v1/assignments/steer-worker') {
          const { assignment, task, worker } = await this.host.units[
            'assignment-workers'
          ].requireAssignmentWorker(
            apiString(body.assignmentId, 'assignmentId'),
            apiString(body.workerThreadId, 'workerThreadId')
          )
          const updatedAssignment = await this.host.units[
            'assignment-workers'
          ].steerAssignmentWorker(
            { assignment, task, worker },
            validateBoundedString(body.instruction, 'instruction', 1, 20_000)
          )
          writeAssignmentApiResponse(response, 200, {
            status: 'steered',
            assignmentId: assignment.id,
            taskId: task.id,
            taskTitle: task.title,
            workerName: task.workerName ?? worker.title,
            workerThreadId: worker.id,
            workerThreadTitle: worker.title,
            assignment: updatedAssignment
          })
          return
        }
        if (path === '/v1/assignments/stop-worker') {
          const { worker } = await this.host.units['assignment-workers'].requireAssignmentWorker(
            apiString(body.assignmentId, 'assignmentId'),
            apiString(body.workerThreadId, 'workerThreadId')
          )
          await this.host.abort(worker.projectId, worker.id)
          const assignment = await this.host.state.assignmentEngine.stopWorker(
            apiString(body.assignmentId, 'assignmentId'),
            worker.id
          )
          writeAssignmentApiResponse(response, 200, {
            status: 'stopped',
            workerThreadId: worker.id,
            assignment
          })
          return
        }
        writeAssignmentApiResponse(response, 404, { error: 'Endpoint not found' })
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Assignment API request failed'
      const statusCode = assignmentApiErrorStatus(error)
      if (statusCode >= 500) {
        Logger.error('Assignment API request failed', { error: message })
      } else {
        Logger.info('Assignment API request rejected', { statusCode, error: message })
      }
      writeAssignmentApiResponse(response, statusCode, { error: message })
    }
  }

  async withAssignmentApiLock<T>(assignmentId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.host.state.assignmentApiQueues.get(assignmentId) ?? Promise.resolve()
    let release = (): void => undefined
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    const tail = previous.catch(() => undefined).then(() => gate)
    this.host.state.assignmentApiQueues.set(assignmentId, tail)
    await previous.catch(() => undefined)
    try {
      return await operation()
    } finally {
      release()
      if (this.host.state.assignmentApiQueues.get(assignmentId) === tail) {
        this.host.state.assignmentApiQueues.delete(assignmentId)
      }
    }
  }

  assignmentApiCapability(capability: AssignmentApiCapability): string {
    const existing = [...this.host.state.assignmentApiCapabilities.entries()].find(
      ([, candidate]) =>
        candidate.role === capability.role &&
        candidate.assignmentId === capability.assignmentId &&
        candidate.threadId === capability.threadId &&
        candidate.taskId === capability.taskId
    )
    if (existing) return existing[0]
    const token = randomBytes(32).toString('hex')
    this.host.state.assignmentApiCapabilities.set(token, capability)
    this.host.state.assignmentEngine.saveApiCapability(token, capability)
    return token
  }

  async assertAssignmentApiCapability(
    token: string,
    capability: AssignmentApiCapability,
    path: string,
    body: Record<string, unknown>
  ): Promise<void> {
    const assignmentId = apiString(body.assignmentId, 'assignmentId')
    if (assignmentId !== capability.assignmentId) {
      throw new AssignmentApiRequestError(
        403,
        'Capability does not grant access to this Assignment'
      )
    }
    if (capability.role === 'worker') {
      if (
        !(await this.host.units['assignment-workers'].assignmentWorkerCapabilityIsCurrent(
          capability
        ))
      ) {
        this.host.state.assignmentApiCapabilities.delete(token)
        this.host.state.assignmentEngine.removeApiCapability(token)
        throw new AssignmentApiRequestError(401, 'Worker capability has expired')
      }
      if (
        (path !== '/v1/assignments/report-task' &&
          path !== '/v1/assignments/submit-test-evidence') ||
        body.taskId !== capability.taskId ||
        body.workerThreadId !== capability.threadId
      ) {
        throw new AssignmentApiRequestError(
          403,
          'Worker capability permits only its own task report'
        )
      }
      return
    }
    if (
      path !== '/v1/assignments/get' &&
      path !== '/v1/assignments/assign-task' &&
      path !== '/v1/assignments/submit-test-evidence' &&
      path !== '/v1/assignments/report-task' &&
      path !== '/v1/assignments/review-task' &&
      path !== '/v1/assignments/reopen-task' &&
      path !== '/v1/assignments/add-followup-task' &&
      path !== '/v1/assignments/propose-rework-assignment' &&
      path !== '/v1/assignments/request-reaudit' &&
      path !== '/v1/assignments/steer-worker' &&
      path !== '/v1/assignments/stop-worker'
    ) {
      throw new AssignmentApiRequestError(403, 'Coordinator capability cannot call this endpoint')
    }
    if (
      (path === '/v1/assignments/review-task' ||
        path === '/v1/assignments/report-task' ||
        path === '/v1/assignments/submit-test-evidence') &&
      (path === '/v1/assignments/review-task' ? body.coordinatorThreadId : body.workerThreadId) !==
        capability.threadId
    ) {
      throw new AssignmentApiRequestError(403, 'Coordinator capability does not match the thread')
    }
  }

  runPendingAssignmentTurn(
    sessionId: string,
    messages?: AgentMessage[],
    scope?: { projectId: string; threadId: string }
  ): Promise<AssignmentPlan | null> {
    const existing = this.host.state.assignmentTurnTasks.get(sessionId)
    if (existing) return existing
    const task = this.host.units['assignment'].persistPendingAssignmentTurn(
      sessionId,
      messages,
      scope
    )
    this.host.state.assignmentTurnTasks.set(sessionId, task)
    void task.then(
      () => {
        if (this.host.state.assignmentTurnTasks.get(sessionId) === task) {
          this.host.state.assignmentTurnTasks.delete(sessionId)
        }
      },
      () => {
        if (this.host.state.assignmentTurnTasks.get(sessionId) === task) {
          this.host.state.assignmentTurnTasks.delete(sessionId)
        }
      }
    )
    return task
  }
}
