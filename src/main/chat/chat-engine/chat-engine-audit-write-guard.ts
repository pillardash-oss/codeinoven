import { Logger } from '../../system/logger'
import type { ProjectCheckpoint } from '../../git/change-tracking-service'
import type { ChatEngine } from '../chat-engine'

/** A project's content snapshot, captured before an audit turn ran. */
export interface AuditFingerprint {
  projectId: string
  projectPath: string
  snapshot: ProjectCheckpoint
}

/** How many changed paths an issue line names before it summarizes the rest. */
const ISSUE_PATH_LIMIT = 12

/**
 * Legacy evidence text from before audits became strictly read-only. Kept so
 * any older report that already carries this issue still reads the same way.
 */
export function auditWorktreeIssues(paths: readonly string[]): string[] {
  if (paths.length === 0) return []
  const shown = paths.slice(0, ISSUE_PATH_LIMIT)
  const more = paths.length > shown.length ? ` and ${paths.length - shown.length} more` : ''
  return [
    `The Auditor modified ${paths.length} project ${paths.length === 1 ? 'file' : 'files'} while auditing: ${shown.join(', ')}${more}. The report was written before or beside those edits, so treat its evidence as unverified.`
  ]
}

/** The hard failure an auditor gets when it wrote to the project it was only reading. */
export function auditReadOnlyViolation(paths: readonly string[]): string {
  const shown = paths.slice(0, ISSUE_PATH_LIMIT)
  const more = paths.length > shown.length ? ` and ${paths.length - shown.length} more` : ''
  return `The Auditor tried to modify ${paths.length} project ${paths.length === 1 ? 'file' : 'files'} while auditing: ${shown.join(', ')}${more}. Auditors are strictly read-only and may only write their audit report and checkpoint paths. The changes were reverted and no report was saved.`
}

/**
 * The after-the-run worktree guard that enforces the auditor's read-only task.
 *
 * The prompt forbids edits, the permission gate refuses them, and the harness
 * runs with a read-only sandbox where supported. A harness that still finds a
 * way to write through its shell must never leave the tree altered, so the
 * project is snapshotted before the run and any changed source path is restored
 * and the run aborted.
 */
export class ChatEngineAuditWriteGuard {
  constructor(private readonly host: ChatEngine) {}

  /** Capture the project's content snapshot before an audit turn runs. */
  async capture(projectId: string, projectPath: string): Promise<AuditFingerprint | null> {
    try {
      const snapshot = await this.host.checkpointManager.captureWorkspaceSnapshot(
        projectId,
        projectPath
      )
      return { projectId, projectPath, snapshot }
    } catch (error) {
      // A project without a readable worktree cannot be fingerprinted; the audit
      // still runs, because refusing here would fail work the app cannot see.
      Logger.dev('Audit worktree fingerprint failed:', error)
      return null
    }
  }

  /** Project-relative paths the auditor changed since the run started. */
  async changedPaths(captured: AuditFingerprint | null): Promise<string[]> {
    if (!captured) return []
    try {
      return await this.host.checkpointManager.changedWorkspacePathsSince(
        captured.projectId,
        captured.projectPath,
        captured.snapshot
      )
    } catch (error) {
      Logger.dev('Audit worktree verification failed:', error)
      return []
    }
  }

  /** Restore every source path the auditor touched and return those paths. */
  async revertChanges(captured: AuditFingerprint | null): Promise<string[]> {
    if (!captured) return []
    try {
      return await this.host.checkpointManager.restoreWorkspaceSnapshot(
        captured.projectId,
        captured.projectPath,
        captured.snapshot
      )
    } catch (error) {
      Logger.error('Audit worktree restore failed', {
        projectId: captured.projectId,
        projectPath: captured.projectPath,
        error: error instanceof Error ? error.message : String(error)
      })
      return []
    }
  }
}
