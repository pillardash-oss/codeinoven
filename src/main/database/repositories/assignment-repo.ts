import type { Database } from '../database'
import type { AssignmentPlan, AssignmentStatus, AssignmentToolResult } from '../../../lib/types'

interface AssignmentWorkflowRow {
  assignment_id: string
  active_version: number
  approved_version: number | null
  status: AssignmentStatus
}

export interface AssignmentApiCapabilityRow {
  role: 'coordinator' | 'worker'
  assignmentId: string
  threadId: string
  taskId?: string
}

export class AssignmentRepo {
  constructor(private readonly db: Database) {}

  async getVersion(assignmentId: string, version: number): Promise<AssignmentPlan | null> {
    const result = await this.db.queryViaWorker(
      'SELECT data FROM assignment_versions WHERE assignment_id=? AND version=?',
      [assignmentId, version],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Assignment version read failed')
    const row = result.rows[0] as { data: string } | undefined
    return row ? (JSON.parse(row.data) as AssignmentPlan) : null
  }

  async getActive(projectId: string, coordinatorThreadId: string): Promise<AssignmentPlan | null> {
    const result = await this.db.queryViaWorker(
      'SELECT assignment_id, active_version, approved_version, status FROM assignment_workflow WHERE project_id=? AND coordinator_thread_id=?',
      [projectId, coordinatorThreadId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Assignment workflow read failed')
    const workflow = result.rows[0] as unknown as AssignmentWorkflowRow | undefined
    return workflow ? this.getVersion(workflow.assignment_id, workflow.active_version) : null
  }

  async listVersions(assignmentId: string): Promise<AssignmentPlan[]> {
    const result = await this.db.queryViaWorker(
      'SELECT data FROM assignment_versions WHERE assignment_id=? ORDER BY version',
      [assignmentId],
      0
    )
    if (!result.ok) throw new Error(result.error ?? 'Assignment versions read failed')
    return (result.rows as Array<{ data: string }>).map(
      (row) => JSON.parse(row.data) as AssignmentPlan
    )
  }

  async save(
    plan: AssignmentPlan,
    approvedVersion?: number,
    extraStatements: Array<{ sql: string; params: unknown[] }> = []
  ): Promise<void> {
    const existingResult = await this.db.queryViaWorker(
      'SELECT approved_version FROM assignment_workflow WHERE project_id=? AND coordinator_thread_id=?',
      [plan.projectId, plan.coordinatorThreadId],
      1
    )
    if (!existingResult.ok) {
      throw new Error(existingResult.error ?? 'Assignment workflow read failed')
    }
    const existingWorkflow = existingResult.rows[0] as
      { approved_version: number | null } | undefined
    const result = await this.db.transactionViaWorker([
      {
        sql: `INSERT INTO assignment_versions(
          assignment_id, version, project_id, coordinator_thread_id,
          spec_id, spec_version, status, data, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(assignment_id, version) DO UPDATE SET
          status=excluded.status,
          data=excluded.data,
          updated_at=excluded.updated_at`,
        params: [
          plan.id,
          plan.version,
          plan.projectId,
          plan.coordinatorThreadId,
          plan.specId ?? null,
          plan.specVersion ?? null,
          plan.status,
          JSON.stringify(plan),
          plan.createdAt,
          plan.updatedAt
        ]
      },
      {
        sql: `INSERT INTO assignment_workflow(
          project_id, coordinator_thread_id, assignment_id, active_version,
          approved_version, status, updated_at
        ) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(project_id, coordinator_thread_id) DO UPDATE SET
          assignment_id=excluded.assignment_id,
          active_version=excluded.active_version,
          approved_version=excluded.approved_version,
          status=excluded.status,
          updated_at=excluded.updated_at`,
        params: [
          plan.projectId,
          plan.coordinatorThreadId,
          plan.id,
          plan.version,
          approvedVersion ?? existingWorkflow?.approved_version ?? null,
          plan.status,
          plan.updatedAt
        ]
      },
      ...extraStatements
    ])
    if (!result.ok) throw new Error(result.error ?? 'Assignment save failed')
  }

  async getOperation(
    operationId: string,
    assignmentId: string,
    toolName: string
  ): Promise<AssignmentToolResult | null> {
    const result = await this.db.queryViaWorker(
      'SELECT result FROM assignment_operations WHERE operation_id=? AND assignment_id=? AND tool_name=?',
      [operationId, assignmentId, toolName],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Assignment operation read failed')
    const row = result.rows[0] as { result: string } | undefined
    if (!row || row.result === 'null') return null
    return JSON.parse(row.result) as AssignmentToolResult
  }

  claimOperation(operationId: string, assignmentId: string, toolName: string): boolean {
    const result = this.db
      .prepare(
        'INSERT OR IGNORE INTO assignment_operations(operation_id, assignment_id, tool_name, result, created_at) VALUES(?,?,?,?,?)'
      )
      .run(operationId, assignmentId, toolName, 'null', Date.now())
    return result.changes === 1
  }

  completeOperation(
    operationId: string,
    assignmentId: string,
    toolName: string,
    result: AssignmentToolResult
  ): void {
    this.db.run(
      'UPDATE assignment_operations SET result=? WHERE operation_id=? AND assignment_id=? AND tool_name=?',
      JSON.stringify(result),
      operationId,
      assignmentId,
      toolName
    )
  }

  releaseOperation(operationId: string, assignmentId: string, toolName: string): void {
    this.db.run(
      'DELETE FROM assignment_operations WHERE operation_id=? AND assignment_id=? AND tool_name=? AND result=?',
      operationId,
      assignmentId,
      toolName,
      'null'
    )
  }

  claimCoordinatorSnapshot(
    assignmentId: string,
    snapshotHash: string,
    snapshotJson: string
  ): boolean {
    const result = this.db
      .prepare(
        'INSERT OR IGNORE INTO assignment_coordinator_snapshots(assignment_id, snapshot_hash, snapshot_json, claimed_at) VALUES(?,?,?,?)'
      )
      .run(assignmentId, snapshotHash, snapshotJson, Date.now())
    return result.changes === 1
  }

  releaseCoordinatorSnapshot(assignmentId: string, snapshotHash: string): void {
    this.db.run(
      'DELETE FROM assignment_coordinator_snapshots WHERE assignment_id=? AND snapshot_hash=?',
      assignmentId,
      snapshotHash
    )
  }

  // ─── Assignment API durability ────────────────────────────────────────────

  /** Persist the loopback port so a restart can rebind the same Assignment API. */
  saveApiPort(port: number): void {
    this.db.run(
      'INSERT INTO db_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      'assignment_api_port',
      String(port)
    )
  }

  async loadApiPort(): Promise<number | null> {
    const result = await this.db.queryViaWorker(
      "SELECT value FROM db_meta WHERE key = 'assignment_api_port'",
      [],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Assignment API port read failed')
    const row = result.rows[0] as { value: string } | undefined
    const port = Number(row?.value)
    return Number.isSafeInteger(port) && port > 0 ? port : null
  }

  /** Persist a capability token so in-flight sessions survive app restarts. */
  saveApiCapability(token: string, capability: AssignmentApiCapabilityRow): void {
    this.db.run(
      `INSERT INTO assignment_api_capabilities(
        token, role, assignment_id, thread_id, task_id, created_at
      ) VALUES(?,?,?,?,?,?)
      ON CONFLICT(token) DO UPDATE SET
        role=excluded.role,
        assignment_id=excluded.assignment_id,
        thread_id=excluded.thread_id,
        task_id=excluded.task_id`,
      token,
      capability.role,
      capability.assignmentId,
      capability.threadId,
      capability.taskId ?? null,
      Date.now()
    )
  }

  /** Load every persisted capability token, keyed by token. */
  async loadApiCapabilities(): Promise<Map<string, AssignmentApiCapabilityRow>> {
    const result = await this.db.queryViaWorker(
      'SELECT token, role, assignment_id, thread_id, task_id FROM assignment_api_capabilities',
      [],
      0
    )
    if (!result.ok) throw new Error(result.error ?? 'Assignment API capabilities read failed')
    const rows = result.rows as Array<{
      token: string
      role: 'coordinator' | 'worker'
      assignment_id: string
      thread_id: string
      task_id: string | null
    }>
    const capabilities = new Map<string, AssignmentApiCapabilityRow>()
    for (const row of rows) {
      capabilities.set(row.token, {
        role: row.role,
        assignmentId: row.assignment_id,
        threadId: row.thread_id,
        ...(row.task_id ? { taskId: row.task_id } : {})
      })
    }
    return capabilities
  }

  /** Drop every capability token when an Assignment is explicitly stopped. */
  removeApiCapabilitiesForAssignment(assignmentId: string): void {
    this.db.run('DELETE FROM assignment_api_capabilities WHERE assignment_id=?', assignmentId)
  }

  /** Drop completed workers while preserving the coordinator through the audit lifecycle. */
  removeWorkerApiCapabilitiesForAssignment(assignmentId: string): void {
    this.db.run(
      "DELETE FROM assignment_api_capabilities WHERE assignment_id=? AND role='worker'",
      assignmentId
    )
  }

  /** Drop every capability issued to one worker thread after it is replaced. */
  removeApiCapabilitiesForThread(assignmentId: string, threadId: string): void {
    this.db.run(
      'DELETE FROM assignment_api_capabilities WHERE assignment_id=? AND thread_id=?',
      assignmentId,
      threadId
    )
  }

  /** Drop one capability that no longer matches the persisted Assignment graph. */
  removeApiCapability(token: string): void {
    this.db.run('DELETE FROM assignment_api_capabilities WHERE token=?', token)
  }
}
