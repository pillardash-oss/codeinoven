import type { AssignmentPlan, AssignmentTask } from './assignment'
import type { ProviderCatalog, ThreadSettings } from './agent'
import type { AuthoredWorkKind } from '../ipc/design'
import type { Thread } from './thread'

/** Props for the Assignment coordinator board. */
export interface AssignmentCoordinatorPanelProps {
  assignment: AssignmentPlan
  threads: Thread[]
  auditThread?: Thread
  auditState?: Thread['auditState'] | 'failed' | 'partial'
  finalComplete?: boolean
  reportAvailable?: boolean
  selectedThreadId: string
  auditorSettings: ThreadSettings
  coordinatorWorking: boolean
  onOpenAssignment: () => void
  onOpenAuditWork?: () => void
  onViewReport?: () => void
  onOpenThread: (thread: Thread) => void
  onOpenTask: (task: AssignmentTask) => void
  onResume: () => void
  onStop: () => Promise<void>
  onResumeAssignment: () => Promise<void>
  /** Persist the edited auditor prompt for the next audit on this coordinator. */
  onPromptChange?: (prompt: string | undefined) => void
  /** Present only when the open thread is a worker/auditor child: returns to
   *  the Sr. Engineer that owns this Assignment. */
  onBackToCoordinator?: () => void
  /** Present only while the open thread is a not-reporting worker: switches its
   *  reporting back on and asks it to hand its finished work to the Sr. Engineer. */
  onReportToCoordinator?: () => Promise<void>
}

/** Props for the Achievement / durable-Audit coordinator board. */
export interface AchievementCoordinatorPanelProps {
  mode?: 'achievement' | 'audit'
  specTitle: string
  specSummary: string
  auditThread?: Thread
  auditState?: Thread['auditState']
  reportAvailable?: boolean
  /** The achievement loop verified the goal and closed itself; no further work remains. */
  achievementReached?: boolean
  /** When this run first started working (spec approval, or the auditor thread
   *  of a plain implementation audit). Absent hides the run timer. */
  runStartedAt?: number
  selectedThreadId: string
  auditorSettings: ThreadSettings
  providers: ProviderCatalog[]
  projectId?: string | null
  favoriteModels?: string[]
  recentModels?: string[]
  coordinatorWorking: boolean
  onOpenAudit?: () => void
  onViewReport?: () => void
  onOpenThread: (thread: Thread) => void
  onResume?: () => void
  onModelChange: (settings: ThreadSettings) => void
  /** Persist the edited auditor prompt for the next audit on this coordinator. */
  onPromptChange?: (prompt: string | undefined) => void
  onToggleFavorite?: (providerId: string, modelId: string, harnessId: string) => void
  /** Removes one model from the recently-used history; shows the "x" on recent rows. */
  onRemoveRecent?: (modelKey: string) => void
  onReorderFavorite?: (draggedKey: string, targetKey: string, position: 'before' | 'after') => void
  /** Present only when the open thread is an auditor child: returns to the
   *  thread that owns this coordination. */
  onBackToCoordinator?: () => void
}

/** Props for the Independent (spec-less) Audit coordinator board. */
export interface IndependentAuditCoordinatorPanelProps {
  /** True while an independent audit run is in flight. */
  running?: boolean
  auditThread?: Thread
  reportAvailable?: boolean
  /** True when the latest report was generated but its verification evidence
   *  could not be fully validated against the auditor transcript. */
  partialReport?: boolean
  selectedThreadId: string
  auditorSettings: ThreadSettings
  providers: ProviderCatalog[]
  projectId?: string | null
  favoriteModels?: string[]
  recentModels?: string[]
  onOpenAudit?: () => void
  /** Stop the independent audit that is running; no report is saved. */
  onStopAudit?: () => void | Promise<void>
  onViewReport?: () => void
  /** Save the auditor's edited prompt without starting an audit. */
  onPromptChange?: (prompt: string | undefined) => void
  /** Delete the current auditor thread and start a fresh audit session, optionally with an edited prompt. */
  onNewAudit?: (prompt?: string) => void | Promise<void>
  /** Remove the auditor thread from its row menu, without starting an audit. */
  onDeleteThread?: (thread: Thread) => Promise<void>
  onOpenThread: (thread: Thread) => void
  onModelChange: (settings: ThreadSettings) => void
  onToggleFavorite?: (providerId: string, modelId: string, harnessId: string) => void
  /** Removes one model from the recently-used history; shows the "x" on recent rows. */
  onRemoveRecent?: (modelKey: string) => void
  onReorderFavorite?: (draggedKey: string, targetKey: string, position: 'before' | 'after') => void
  /** Present only when the open thread is an auditor child: returns to the
   *  thread that owns this audit. */
  onBackToCoordinator?: () => void
}

/**
 * Props for the design coordinator board.
 *
 * Deliberately just the ids: the panel loads its own state from the design
 * service and owns its thumbnail, so nothing has to thread a design's data
 * through the workspace. What the thread's live turn knows is irrelevant here,
 * which is the point   a design session stays usable after the turn that made
 * it is long over, and after a restart.
 */
export interface DesignCoordinatorPanelProps {
  projectId: string
  threadId: string
  /**
   * The kind this board shows, when the project's rail opened it rather than a
   * session.
   *
   * A session board derives its kind from the thread. The rail's entry offers the
   * project's designs or videos on whatever thread the user happens to be, so it
   * sets the kind here; the board then lists that kind from the project and does
   * not record the viewing thread as being in it.
   */
  kind?: AuthoredWorkKind
  /**
   * Whether the project's rail opened this board to browse the project's work.
   *
   * A session's board leads with nothing until the thread writes work of its own, so
   * a design another thread made is never put in front of a session that has none.
   * The rail's board browses, so it puts the newest one in front instead.
   */
  projectBoard?: boolean
}
