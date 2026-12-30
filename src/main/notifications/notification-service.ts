import { unarchivedThreadSql } from '../../lib/archives'
import { delegationChainRoot } from '../../lib/delegated-attention'
import { app, BrowserWindow, Notification, shell } from 'electron'
import { createHash } from 'node:crypto'
import { trustedIpcMain as ipcMain } from '../ipc/trusted-ipc-main'
import { requireString } from '../ipc/handlers/shared'
import { NotificationInboxStore, familyOf } from './notification-inbox-store'
import { notificationIdentityVerdict } from './notification-identity'
import { APP_ID, APP_NAME, APP_SLUG } from '../../lib/brand'
import { Logger } from '../system/logger'
import { perfSpan, recordPerfOperation } from '../system/perf-trace'
import { sanitizePerfContext } from '../../lib/perf-trace'
import { sendToRenderer } from '../ipc/renderer-delivery'
import type { StorageEngine } from '../storage/storage-engine'
import type { Database } from '../database/database'
import { ProjectRepo } from '../database/repositories/project-repo'
import { ThreadRepo } from '../database/repositories/thread-repo'
import { AssignmentRepo } from '../database/repositories/assignment-repo'
import { AssistantRepo } from '../database/repositories/assistant-repo'
import {
  ASSISTANT_SPACE_ID,
  GLOBAL_BROWSER_PROJECT_ID,
  INBOX_PROJECT_ID,
  isAssistantRunThread,
  isAssistantSetupThread,
  isOrchestrationChildThread,
  isThreadAwaitingUser,
  type Thread,
  type ThreadStatus
} from '../../lib/types'
import {
  SETTLED_THREAD_STATUSES,
  THREAD_STATUSES,
  threadAwaitsIndependentAuditReview,
  threadStatusPolicy
} from '../../lib/thread-status-policy'
import {
  NOTIFICATION_SOUND_DEDUP_MS,
  notificationSoundKind,
  type AgentNotificationKind,
  type AgentNotificationPayload,
  type NotificationFamily,
  type NotificationSoundKind,
  type NotificationSource,
  type PersistedAgentNotification,
  type SystemNotificationPermissionStatus,
  type SystemNotificationTestResult,
  type ThreadClickedPayload
} from '../../lib/ipc-contract'

const NOTIFIABLE_STATUSES: ReadonlySet<ThreadStatus> = new Set(
  THREAD_STATUSES.filter((status) => threadStatusPolicy(status).notificationKind !== undefined)
)
const MAX_RETAINED_NOTIFICATIONS = 200
/**
 * How many instance-local notifications are held. These are the notices for
 * work that only exists inside this process   a temporary (side) chat   so the
 * cap is small on purpose: their side chats expire, and nothing here survives a
 * restart.
 */
const MAX_EPHEMERAL_NOTIFICATIONS = 20
const BADGE_STATE_PATH = 'state/notification-badge.json'
const PERMISSION_STATE_PATH = 'state/notification-permission.json'
/**
 * Cooldown between background permission requests: while the app believes
 * notifications are still undecided or blocked, a delivery is attempted so the
 * OS can prompt or confirm the state. Never used for a state already known to
 * be granted, because that delivery is a visible banner.
 */
const PERMISSION_VERIFY_DEDUP_MS = 15_000
/** How long a background verification delivery may take before it is dropped. */
const PERMISSION_VERIFY_TIMEOUT_MS = 4_000
interface BadgeStateRecord {
  version: 1
  threads: string[]
}

interface PermissionStateRecord {
  version: 1
  status: 'granted' | 'denied' | 'prompt'
}

type ThreadClickedHandler = (payload: ThreadClickedPayload) => void

/**
 * Detect a macOS permission refusal from the `failed` event payload. Electron
 * forwards `NSError.localizedDescription` (a string); a denied/unsigned app
 * gets `UNErrorNotAllowed`, whose description reads "Notifications are not
 * allowed for this application". Any other failure (invalid attachment, etc.)
 * is delivery noise and must not flip the permission state.
 */
/**
 * Windows rejects notification ids longer than 64 UTF-16 characters, and full
 * payload ids (`slug-projectId-threadId-status-updatedAt`) easily exceed that.
 * Keep a readable prefix and append a short deterministic hash of the full id
 * so distinct payloads never collide while the result always fits.
 */
const NOTIFICATION_ID_MAX_UTF16 = 64
function compactNotificationId(id: string): string {
  if ([...id].length <= NOTIFICATION_ID_MAX_UTF16) return id
  const hash = createHash('sha256').update(id).digest('base64url').slice(0, 12)
  const prefix = id.slice(0, NOTIFICATION_ID_MAX_UTF16 - hash.length - 1)
  return `${prefix}-${hash}`
}

function isPermissionRefusal(error: unknown): boolean {
  if (typeof error !== 'string') return false
  // macOS reports a refused delivery as UNErrorCodeNotificationsNotAllowed. Its
  // payload is either the localized description ("Notifications are not allowed
  // for this application") or, depending on Electron's version and the OS
  // locale, the bare "UNErrorDomain error 1" form. Both are that same refusal:
  // matching only the English sentence is what let the state stay 'granted'
  // while every card macOS was asked to draw came back refused.
  return /not allowed/i.test(error) || /UNErrorDomain error 1\b/i.test(error)
}

/** One operating-system notification that did not come from a chat thread (a
 *  browser extension's `chrome.notifications`, for instance). `id` is the
 *  caller's namespaced key, used to retain, update and dismiss the card. */
export interface ExternalNotificationOptions {
  id: string
  title: string
  message: string
  silent?: boolean
  onClick?: () => void
  onClose?: () => void
}

/**
 * The live notification service, when one is running. Browser extension
 * notifications do not originate in the chat pipeline, so the extension service
 * reaches the app's notifier through this accessor rather than standing up a
 * second OS notification mechanism of its own.
 */
let currentNotificationService: NotificationService | null = null

function setCurrentNotificationService(service: NotificationService | null): void {
  currentNotificationService = service
}

export function getNotificationService(): NotificationService | null {
  return currentNotificationService
}

export class NotificationService {
  private readonly storage: StorageEngine
  private readonly projectRepo: ProjectRepo
  private readonly threadRepo: ThreadRepo
  private readonly assignmentRepo: AssignmentRepo
  private readonly assistantRepo: AssistantRepo
  private readonly inbox: NotificationInboxStore
  private readonly onThreadClicked: ThreadClickedHandler
  private readonly lastObservedStatus = new Map<string, ThreadStatus>()
  private readonly activeNotifications = new Map<string, Notification>()
  private readonly abortingThreads = new Set<string>()
  private readonly badgeThreads = new Set<string>()
  private lastNotificationSoundPlayedAt = 0
  private started = false
  private unsupportedLogged = false
  /**
   * Last observed macOS notification delivery outcome, used to surface a
   * permission warning in Settings. Electron exposes no native notification
   * authorization query, so this is inferred from the OS delivery events:
   * 'show' means permission granted; 'failed' with a permission-refusal error
   * (UNErrorNotAllowed) means the OS refused delivery (permission denied or an
   * unsigned/ad-hoc build that macOS silently blocks). The state is persisted
   * and re-verified on demand when the Settings panel opens, so it can never
   * stay stuck at 'denied' after the user re-enables notifications.
   */
  private macosNotificationPermission: 'granted' | 'denied' | 'prompt' = 'prompt'
  /**
   * Set when macOS refused a delivery and this build's code-signing identity
   * turned out not to be its bundle identifier. That refusal is a packaging
   * defect, not a setting: nothing the user switches on in System Settings can
   * make the app present a card, so the panel and the toast must say so instead
   * of pointing at a toggle that does not exist.
   */
  private signingIdentityMismatch = false
  private signingIdentityMismatchLogged = false
  private permissionVerifyInFlight = false
  private lastPermissionVerifyAt = 0
  /**
   * The one durable-inbox read for this service's lifetime. Both `start` and the
   * `notification:listInbox` handler await it, and both may run in either order
   * (the renderer can boot before the deferred start does), so it is memoized
   * rather than issued twice against the same file.
   */
  private inboxLoad: Promise<void> | undefined
  /**
   * Notifications for work this instance alone owns, newest last.
   *
   * A temporary (side) chat lives and dies inside the process that opened it: it
   * has no thread row, no session anywhere else, and no way to be resumed by a
   * sibling window. Persisting its completion notice in the shared inbox file is
   * therefore a lie every other instance reads back as its own   a notice claiming
   * a response is ready in a side chat that instance cannot even open. These
   * entries are served to this process's notification panel beside the durable
   * ones and never touch the shared file.
   */
  private readonly ephemeralInbox = new Map<string, PersistedAgentNotification>()

  constructor(
    storage: StorageEngine,
    private readonly db: Database,
    onThreadClicked: ThreadClickedHandler
  ) {
    this.storage = storage
    this.projectRepo = new ProjectRepo(db)
    this.threadRepo = new ThreadRepo(db)
    this.assignmentRepo = new AssignmentRepo(db)
    this.assistantRepo = new AssistantRepo(db)
    this.inbox = new NotificationInboxStore(storage)
    this.onThreadClicked = onThreadClicked

    // Register IPC handlers eagerly: the renderer's settings panel can query
    // the permission status on mount before start() runs (start is deferred
    // until after first paint, but the renderer may boot faster).
    ipcMain.handle('notification:test', () => this.sendTestNotification())
    ipcMain.handle('notification:getPermissionStatus', () => this.getVerifiedPermissionStatus())
    ipcMain.handle('notification:openSettings', () => this.openSettings())
    // The inbox channels sit beside the permission ones because they are the
    // same subject from the renderer's side: what the notification surfaces
    // still owe it. They are registered here, not under a handler registrar,
    // because the store is owned by this service rather than by the database.
    ipcMain.handle('notification:listInbox', async () => {
      // A window can be created before the restore lands (the renderer may boot
      // faster than the deferred start), so await it rather than answering from
      // an empty store and leaving the panel blank for the rest of the session.
      await this.inboxReady()
      const notifications = [...this.inbox.list(), ...this.ephemeralInbox.values()].sort(
        (left, right) => left.timestamp - right.timestamp
      )
      const visibleIds = new Set<string>()
      for (let offset = 0; offset < notifications.length; offset += 128) {
        const ids = notifications.slice(offset, offset + 128).map((entry) => entry.threadId)
        const result = await this.db.queryViaWorker(
          `SELECT id FROM threads WHERE id IN (${ids.map(() => '?').join(',')}) AND ${unarchivedThreadSql()}`,
          ids,
          ids.length,
          { allowPrimaryFallback: false }
        )
        if (!result.ok) throw new Error('Could not load notification archive visibility')
        for (const row of result.rows) visibleIds.add(String(row.id))
      }
      return {
        notifications: notifications.filter((entry) => visibleIds.has(entry.threadId)),
        dismissed: this.inbox.dismissedIds()
      }
    })
    // Every mutating channel awaits the restore first. `load` clears what it
    // holds before reading the file, so a dismissal that landed ahead of it
    // would be wiped and the entry handed straight back to the next window.
    ipcMain.handle('notification:dismissInbox', async (_, id: unknown) => {
      const notificationId = requireString(id, 'Notification ID').slice(0, 300)
      await this.inboxReady()
      if (this.ephemeralInbox.delete(notificationId)) return
      this.inbox.dismiss(notificationId)
    })
    ipcMain.handle(
      'notification:dismissInboxForThread',
      async (_, projectId: unknown, threadId: unknown) => {
        const project = requireString(projectId, 'Project ID').slice(0, 200)
        const thread = requireString(threadId, 'Thread ID').slice(0, 200)
        await this.inboxReady()
        this.dropEphemeralForThread(project, thread)
        this.inbox.dismissForThread(project, thread)
      }
    )
    ipcMain.handle('notification:clearInbox', async (_, family: unknown) => {
      if (
        family !== undefined &&
        family !== null &&
        family !== 'project' &&
        family !== 'chat' &&
        family !== 'assistant' &&
        family !== 'browser'
      ) {
        throw new TypeError('Notification family is invalid')
      }
      await this.inboxReady()
      this.clearEphemeral(family === undefined || family === null ? undefined : family)
      if (family === undefined || family === null) this.inbox.clear()
      else this.inbox.clear(family)
    })
  }

  /**
   * Record the notice for work only this instance owns.
   *
   * Kept apart from the durable inbox on purpose (see `ephemeralInbox`): a
   * sibling instance must never learn about a side chat it cannot have. Bounded
   * by arrival time so a long session cannot grow the list without end.
   */
  private addEphemeral(notification: PersistedAgentNotification): void {
    this.ephemeralInbox.delete(notification.id)
    this.ephemeralInbox.set(notification.id, notification)
    while (this.ephemeralInbox.size > MAX_EPHEMERAL_NOTIFICATIONS) {
      const oldest = this.ephemeralInbox.keys().next().value
      if (oldest === undefined) break
      this.ephemeralInbox.delete(oldest)
    }
  }

  private dropEphemeralForThread(projectId: string, threadId: string): void {
    for (const [id, entry] of this.ephemeralInbox) {
      if (entry.projectId === projectId && entry.threadId === threadId) {
        this.ephemeralInbox.delete(id)
      }
    }
  }

  private clearEphemeral(family: NotificationFamily | undefined): void {
    for (const [id, entry] of this.ephemeralInbox) {
      if (family !== undefined && familyOf(entry) !== family) continue
      this.ephemeralInbox.delete(id)
    }
  }

  /** Resolves once the durable inbox has been read, at most once per service. */
  private inboxReady(): Promise<void> {
    this.inboxLoad ??= this.loadInbox()
    return this.inboxLoad
  }

  /**
   * Read the durable inbox, then heal the assistant entries written before the
   * payload carried an assistant. The run thread is the only place left that knows
   * which assistant those entries belong to, so the store reads it back from
   * there; the pass is a no-op once the file has been rewritten.
   */
  private async loadInbox(): Promise<void> {
    await this.inbox.load()
    await this.inbox.resolveMissingAssistantIds(async (threadId) => {
      const thread = await this.threadRepo.getViaWorker(threadId)
      return thread?.assistantId ?? null
    })
  }

  start(): void {
    if (this.started) return
    this.started = true
    setCurrentNotificationService(this)
    void this.inboxReady()
    void this.hydrateBadge()
    void this.hydratePermissionStatus().then(() => {
      // Ask the OS for authorization only while its answer is still unknown or
      // known to be blocked. A delivery attempt is the only request macOS
      // offers, and macOS presents every accepted request as a real banner: a
      // probe we already know will succeed draws a "CodeInOven notifications"
      // card on every launch for no reason. A stale 'granted' stays honest
      // anyway, because the first refused real delivery flips the state to
      // 'denied' and surfaces the block to the user.
      if (process.platform !== 'darwin') return
      if (this.macosNotificationPermission === 'granted') return
      this.requestPermissionDelivery()
    })
  }

  stop(): void {
    if (!this.started) return
    this.started = false
    if (getNotificationService() === this) setCurrentNotificationService(null)
    this.lastObservedStatus.clear()
    this.activeNotifications.clear()
    this.badgeThreads.clear()
    this.updateBadge()
    // Drain the durable inbox before the process goes away: a dismissal the user
    // just made must not come back on the next launch, and the write chain is
    // asynchronous, so this is the last point at which it can be awaited.
    void this.inbox.flush()
    ipcMain.removeHandler('notification:test')
    ipcMain.removeHandler('notification:getPermissionStatus')
    ipcMain.removeHandler('notification:openSettings')
    ipcMain.removeHandler('notification:listInbox')
    ipcMain.removeHandler('notification:dismissInbox')
    ipcMain.removeHandler('notification:dismissInboxForThread')
    ipcMain.removeHandler('notification:clearInbox')
  }

  /**
   * Record the outcome of a native notification delivery. Electron has no
   * notification-permission query API on macOS, so the OS delivery events are
   * the authoritative signal: a shown notification implies permission, a
   * refused one implies the app is blocked (permission denied or unsigned).
   * Only a refusal error (`UNErrorNotAllowed`   "not allowed") marks the state
   * as denied: other failures are logged but never flip the state, so a
   * transient error can never permanently lock the app into "blocked".
   */
  private recordNotificationOutcome(outcome: 'shown' | 'failed', error?: unknown): void {
    if (process.platform !== 'darwin') return
    if (outcome === 'shown') {
      // A card that reached the screen is proof the identity is fine, whatever a
      // static probe said earlier.
      this.signingIdentityMismatch = false
      if (this.macosNotificationPermission === 'granted') return
      this.macosNotificationPermission = 'granted'
      this.persistPermissionStatus()
      this.pushPermissionStatus()
      return
    }
    if (!isPermissionRefusal(error)) return
    void this.applyDeliveryRefusal()
  }

  /**
   * Turn an authoritative refusal into a status the UI can act on.
   *
   * The refusal is settled only after this build's notification identity has
   * been checked, so the first status the panel and the toast see already says
   * whether the user can fix it (a Settings toggle) or whether the build itself
   * cannot deliver (an update).
   */
  private async applyDeliveryRefusal(): Promise<void> {
    const previous = this.macosNotificationPermission
    const hadMismatch = this.signingIdentityMismatch
    this.macosNotificationPermission = 'denied'
    const verdict = await notificationIdentityVerdict()
    this.signingIdentityMismatch = verdict.kind === 'mismatched'
    if (verdict.kind === 'mismatched' && !this.signingIdentityMismatchLogged) {
      this.signingIdentityMismatchLogged = true
      Logger.error(
        `System notifications cannot be delivered by this build: it is signed as "${verdict.signatureIdentifier}" but its bundle identifier is "${verdict.bundleIdentifier}", and macOS refuses every notification request whose signing identity differs from the requested bundle identifier.`
      )
    }
    if (this.macosNotificationPermission !== previous) {
      this.persistPermissionStatus()
    }
    if (
      this.macosNotificationPermission !== previous ||
      this.signingIdentityMismatch !== hadMismatch
    ) {
      this.pushPermissionStatus()
    }
  }

  private async hydratePermissionStatus(): Promise<void> {
    try {
      const state = await this.storage.read<PermissionStateRecord>(PERMISSION_STATE_PATH)
      if (
        state &&
        (state.status === 'granted' || state.status === 'denied' || state.status === 'prompt')
      ) {
        this.macosNotificationPermission = state.status
      }
    } catch (error) {
      Logger.dev('Notification permission state restore failed:', error)
    }
  }

  private persistPermissionStatus(): void {
    void (async (): Promise<void> => {
      try {
        await this.storage.write(PERMISSION_STATE_PATH, {
          version: 1,
          status: this.macosNotificationPermission
        } satisfies PermissionStateRecord)
      } catch (error) {
        Logger.dev('Notification permission state persist failed:', error)
      }
    })()
  }

  /** Push the current permission status to every live renderer. */
  private pushPermissionStatus(): void {
    const status = this.getPermissionStatus()
    if (status.platform !== 'darwin') return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        sendToRenderer(window.webContents, 'notification:permissionStatus', status)
      }
    }
  }

  /**
   * Ask the OS for notification authorization and read its answer, by
   * delivering one silent notification.
   *
   * Electron exposes no authorization query and no separate request on macOS:
   * the only thing that makes macOS present its one prompt is a delivery
   * attempt. So this is both the first-run request (state 'prompt': nothing has
   * been decided yet, and the user gets the OS prompt at launch) and the
   * re-verification of an observed `denied` state (a successful delivery means
   * the user re-enabled notifications in System Settings). Deduped so repeated
   * calls only ask every few seconds.
   */
  private requestPermissionDelivery(): void {
    if (this.permissionVerifyInFlight) return
    const now = Date.now()
    if (now - this.lastPermissionVerifyAt < PERMISSION_VERIFY_DEDUP_MS) return
    this.lastPermissionVerifyAt = now
    if (!Notification.isSupported()) return

    const notification = new Notification({
      id: `${APP_SLUG}-permission-verify`,
      groupId: APP_ID,
      title: `${APP_NAME} notifications`,
      body: 'You will be notified when an agent finishes, has a specification ready, needs attention, or encounters an error.',
      silent: true
    })
    this.permissionVerifyInFlight = true
    let settled = false
    const settle = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      this.permissionVerifyInFlight = false
    }
    const timeout = setTimeout(settle, PERMISSION_VERIFY_TIMEOUT_MS)
    notification.once('show', () => {
      this.recordNotificationOutcome('shown')
      settle()
    })
    notification.once('failed', (_event, error) => {
      this.recordNotificationOutcome('failed', error)
      Logger.dev('Permission verification delivery was refused:', error)
      settle()
    })
    this.retainNotification('system-verify', notification)
    try {
      notification.show()
    } catch (error) {
      Logger.dev('Permission verification could not be shown:', error)
      settle()
    }
  }

  /**
   * macOS notification authorization, inferred from OS delivery outcomes.
   * 'prompt' means the OS has not delivered nor refused yet   the first
   * notification (or the Settings test) will decide it. Exposed so the UI can
   * warn when notifications are blocked and deep-link into System Settings.
   * While 'denied', every query re-verifies against the OS so the warning
   * clears as soon as the user re-enables notifications   it can never stay
   * stale across Settings visits.
   */
  getPermissionStatus(): SystemNotificationPermissionStatus {
    if (process.platform !== 'darwin') {
      return { platform: 'other' }
    }
    if (this.macosNotificationPermission === 'denied') {
      return {
        platform: 'darwin',
        status: 'denied',
        reason: this.signingIdentityMismatch ? 'signing-identity-mismatch' : 'macos-denied'
      }
    }
    return { platform: 'darwin', status: this.macosNotificationPermission }
  }

  /**
   * The permission status used by the Settings panel: returns the current
   * state and, while that state is still unknown or blocked, asks the OS to
   * confirm it with one delivery so the panel cannot claim notifications work.
   *
   * A permission query never probes a state the app already believes is
   * 'granted': the probe is itself a delivered notification, so macOS draws it
   * as a banner, and probing on every Settings visit and window focus put a
   * stray "CodeInOven notifications" card on screen over and over. A stale
   * 'granted' is still corrected by the refusal path on the next real delivery.
   * Deduped, and the answer arrives over the `notification:permissionStatus`
   * event.
   */
  async getVerifiedPermissionStatus(): Promise<SystemNotificationPermissionStatus> {
    const status = this.getPermissionStatus()
    if (status.platform === 'darwin' && status.status !== 'granted') {
      this.requestPermissionDelivery()
    }
    return status
  }

  /**
   * Open the OS notification-settings pane so the user can re-enable
   * notifications. The deep-link URL is a hard-coded, platform-specific
   * constant (never renderer-supplied), so it bypasses the web-only external
   * URL validator. Returns false on platforms with no such deep link.
   */
  async openSettings(): Promise<boolean> {
    const url = this.notificationSettingsUrl()
    if (url === null) return false
    try {
      await shell.openExternal(url)
      return true
    } catch (error) {
      Logger.error('Could not open notification settings:', error)
      return false
    }
  }

  private notificationSettingsUrl(): string | null {
    switch (process.platform) {
      case 'darwin':
        return 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
      case 'win32':
        return 'ms-settings:notifications'
      default:
        return null
    }
  }

  markAborting(projectId: string, threadId: string): void {
    this.abortingThreads.add(`${projectId}:${threadId}`)
  }

  clearAborting(projectId: string, threadId: string): void {
    this.abortingThreads.delete(`${projectId}:${threadId}`)
  }

  /**
   * The Sr. Engineer (coordinator) thread is the one that owns an Achievement
   * or Assignment workflow and is the only orchestration thread that may
   * notify the user.
   */
  private isCoordinatorThread(thread: Thread): boolean {
    return thread.achievementRole === 'coordinator' || thread.assignmentRole === 'coordinator'
  }

  /**
   * Worker and auditor threads are orchestration internals: their progress and
   * outcomes are surfaced through the coordinator instead, so they never
   * notify on their own.
   */
  private isSuppressedOrchestration(thread: Thread): boolean {
    return isOrchestrationChildThread(thread)
  }

  /**
   * The coordinator notifies on `completed` only when the whole process is
   * over. While its Achievement loop is still enabled or its Assignment is
   * still running, a `completed` turn is an intermediate step (dispatch,
   * review) that must not notify.
   */
  private async isPrematureCoordinatorCompletion(thread: Thread): Promise<boolean> {
    if (thread.status !== 'completed' || !this.isCoordinatorThread(thread)) return false
    if (thread.settings?.loopMode === true) return true
    if (thread.assignmentId) {
      try {
        const assignment = await this.assignmentRepo.getActive(thread.projectId, thread.id)
        if (assignment && ['approved', 'running', 'attention'].includes(assignment.status)) {
          return true
        }
      } catch (error) {
        Logger.dev('Assignment state lookup failed for notification suppression:', error)
      }
    }
    return false
  }

  /**
   * Whether any app window currently has OS focus. While the app is in the
   * background the renderer can still mark a thread read (e.g. the thread that
   * happens to be selected auto-marks itself read when a live update arrives),
   * which would otherwise close an OS notification the user has not even seen
   * yet   leaving only the alert sound with no card.
   */
  private appFocused(): boolean {
    return BrowserWindow.getAllWindows().some((window) => window.isFocused())
  }

  /**
   * Dismiss every delivered notification for a thread   closes its OS
   * notifications (including side-chat notifications piped through it) and
   * drops the thread from the app-icon badge. Called whenever the thread is
   * marked read or deleted so the OS notification center stays in sync with
   * in-app state.
   *
   * Closing the OS notification cards is skipped while the app is unfocused:
   * a background auto-mark-read must never retract a notification the user
   * has not seen. The badge, however, always updates regardless of focus:
   * it is a count of unread threads and must stay in sync with the DB even
   * when the read/delete happens in the background, otherwise the badge
   * stays stale until the next restart.
   */
  dismissForThread(projectId: string, threadId: string): void {
    const threadKey = `${projectId}:${threadId}`

    if (this.badgeThreads.delete(threadKey)) {
      this.updateBadge()
    }

    // The durable inbox drops the thread's entries here too, and unconditionally.
    // This hook is how a thread reports that it was read or deleted, which is
    // the same acknowledgement the panel itself reconciles on; a store that kept
    // the entry would hand it back to the next window that asked, undoing the
    // dismissal the user just made by reading the thread.
    void this.inboxReady().then(() => this.inbox.dismissForThread(projectId, threadId))

    if (!this.appFocused()) return
    for (const [key, notification] of this.activeNotifications) {
      if (key === threadKey || key.startsWith(`${threadKey}:temp:`)) {
        this.activeNotifications.delete(key)
        try {
          notification.close()
        } catch (error) {
          Logger.dev('OS notification close failed:', error)
        }
      }
    }
  }

  /**
   * Restore the badge after a restart. The durable record is restored first
   * (belt-and-suspenders), then reconciled against the authoritative DB state:
   * every unread thread in a notifiable status counts, stale restored keys are
   * pruned, and the reconciled set is persisted back.
   */
  private async hydrateBadge(): Promise<void> {
    this.badgeThreads.clear()
    await this.restoreBadgeState()

    try {
      const threads = await this.threadRepo.listAllViaWorker()
      const ownerById = new Map(threads.map((thread) => [thread.id, thread]))
      const validKeys = new Set<string>()
      for (const thread of threads) {
        // A failure is durable evidence of an unattended run: badge it so the
        // app icon counts a run that failed while no window was open. `failed`
        // already carries the `error` notification kind (so it is in
        // NOTIFIABLE_STATUSES); naming it here keeps the durable-failure
        // guarantee from silently regressing if that map changes.
        const isDurableFailure = thread.status === 'failed'
        if (
          (isDurableFailure || NOTIFIABLE_STATUSES.has(thread.status)) &&
          !thread.read &&
          !this.isSuppressedOrchestration(thread) &&
          !(await this.isPrematureCoordinatorCompletion(thread))
        ) {
          validKeys.add(`${thread.projectId}:${thread.id}`)
        }
        // A hidden child parked on the user counts against the row that owns it,
        // exactly as its notice and its attention mark do. Without this, a
        // restart dropped a gate the user had not answered from the badge.
        if (!thread.read && isThreadAwaitingUser(thread)) {
          const root = await delegationChainRoot(thread, (parentId) => ownerById.get(parentId))
          if (root.id !== thread.id && !SETTLED_THREAD_STATUSES.includes(root.status)) {
            validKeys.add(`${root.projectId}:${root.id}`)
          }
        }
      }
      for (const key of [...this.badgeThreads]) {
        if (!validKeys.has(key)) this.badgeThreads.delete(key)
      }
      for (const key of validKeys) {
        this.badgeThreads.add(key)
      }
    } catch (error) {
      Logger.dev('Notification badge hydration failed:', error)
    }

    this.updateBadge()
  }

  private async restoreBadgeState(): Promise<void> {
    try {
      const state = await this.storage.read<BadgeStateRecord>(BADGE_STATE_PATH)
      if (!state || !Array.isArray(state.threads)) return
      for (const key of state.threads) {
        if (typeof key === 'string') this.badgeThreads.add(key)
      }
    } catch (error) {
      Logger.dev('Notification badge state restore failed:', error)
    }
  }

  private async persistBadgeState(): Promise<void> {
    try {
      await this.storage.write(BADGE_STATE_PATH, {
        version: 1,
        threads: [...this.badgeThreads]
      } satisfies BadgeStateRecord)
    } catch (error) {
      Logger.dev('Notification badge state persist failed:', error)
    }
  }

  private markThreadNotified(threadKey: string): void {
    if (this.badgeThreads.has(threadKey)) return
    this.badgeThreads.add(threadKey)
    this.updateBadge()
  }

  /** Push the unread-notification count onto the app icon (dock/taskbar). */
  private updateBadge(): void {
    try {
      app.setBadgeCount(this.badgeThreads.size)
    } catch (error) {
      Logger.dev('App icon badge update failed:', error)
    }
    void this.persistBadgeState()
  }

  async notify(thread: Thread): Promise<void> {
    if (!this.started) return

    const threadKey = `${thread.projectId}:${thread.id}`
    if (this.abortingThreads.has(threadKey)) return
    // A browser tab's assistant conversation is a real thread of the hidden
    // browser project, so it notifies exactly like any other thread: a finished
    // turn, a parked question and a failure all earn a card. The answer itself
    // is still delivered beside the page it is about, but the card is what
    // reaches the user when they are looking somewhere else.
    // In Achievement/Assignment mode only the Sr. Engineer (coordinator) thread
    // notifies, and only when the whole process is over or human intervention
    // is needed. Worker/auditor threads never notify, and the coordinator's
    // intermediate turn completions do not.
    if (this.isSuppressedOrchestration(thread)) {
      // One thing a hidden child can say to the user directly: it is parked on a
      // permission, question or secret, and no agent can open that gate. Its
      // owner keeps its own row, so the notice is keyed there and opens it.
      await this.notifyParkedDelegate(thread)
      return
    }
    // Work this app dispatched is never the user's to be interrupted by: its
    // outcomes are reported into the conversation that asked for it, and the one
    // thing a report cannot carry   a question, a secret or a permission   is
    // reported there too, so the user is asked in the conversation they opened.
    // Notifying here as well would put the same moment in front of them twice,
    // once from work they never started by hand.
    if (thread.dispatchOrigin?.initiatorThreadId) return
    if (await this.isPrematureCoordinatorCompletion(thread)) return
    // A ready independent-audit report parks its thread on `spec` and is announced
    // by the audit card, which names the auditor's finding; the generic "spec is
    // ready" card for the same write would report one moment twice.
    if (threadAwaitsIndependentAuditReview(thread)) return
    const previous = this.lastObservedStatus.get(threadKey)
    this.lastObservedStatus.set(threadKey, thread.status)

    if (!NOTIFIABLE_STATUSES.has(thread.status)) return
    if (previous === thread.status) return
    if (thread.read) return
    // A thread that transitions straight from `failed` to `completed`   without
    // an intervening working status   is reporting a stale/wrong success: the
    // turn never actually re-ran (a fresh run would pass through executing or
    // planning). Emitting a "done" notification right after an error one is
    // exactly the misleading double-notify users have reported, so suppress it.
    if (thread.status === 'completed' && previous === 'failed') return

    let projectName = ''
    let projectColor: string | undefined
    try {
      const project = await this.projectRepo.getViaWorker(thread.projectId)
      projectName = project?.name ?? ''
      projectColor = project?.color
    } catch (error) {
      Logger.dev('Notification project name resolution failed:', error)
    }

    if (this.lastObservedStatus.get(threadKey) !== thread.status) return

    const payload = await this.notificationPayload(
      thread,
      projectName || APP_NAME,
      projectColor,
      this.notificationSource(thread)
    )
    await this.deliverNotification(payload, {
      retainKey: threadKey,
      badgeThreadKey: threadKey,
      clickPayload: { projectId: thread.projectId, threadId: thread.id },
      logLabel: 'Thread'
    })
  }

  /**
   * Announce a hidden child that parked on the user.
   *
   * A worker, auditor or pawn is never a row the user opens, so its permission,
   * question or secret card had no surface at all: the run stood still, the owner
   * row kept pulsing, and nothing told the user the work was waiting on them. The
   * notice is keyed to the conversation that draws the card (the root of the
   * child's ownership chain, see `attentionRootOf`) so a click lands where the
   * answer goes, and the badge counts that one row rather than a thread nobody
   * can reach.
   *
   * Only the parked state qualifies. A child's completion and its failure are
   * reported to the agent that spawned it, which decides what to do with them.
   */
  private async notifyParkedDelegate(thread: Thread): Promise<void> {
    if (!isThreadAwaitingUser(thread)) return
    // Work this app dispatched mirrors into the conversation that asked for it,
    // which is also where the user must answer (`notify` above). A second card
    // for the same gate would report one moment twice.
    if (thread.dispatchOrigin?.initiatorThreadId) return
    const ownerId = thread.coordinatorThreadId
    if (ownerId === undefined) return
    const threadKey = `${thread.projectId}:${thread.id}`
    const previous = this.lastObservedStatus.get(threadKey)
    this.lastObservedStatus.set(threadKey, thread.status)
    if (previous === thread.status) return
    if (thread.read) return
    let owner: Thread | null
    try {
      owner = await this.threadRepo.getViaWorker(ownerId)
    } catch (error) {
      Logger.dev('Delegated thread owner lookup failed:', error)
      return
    }
    // An owner that has settled no longer lists the child, and the settle sweep
    // closes such a child out: a notice there would point at nothing.
    if (!owner || SETTLED_THREAD_STATUSES.includes(owner.status)) return
    const root = await this.attentionRootOf(owner)

    let projectName = ''
    let projectColor: string | undefined
    try {
      const project = await this.projectRepo.getViaWorker(root.projectId)
      projectName = project?.name ?? ''
      projectColor = project?.color
    } catch (error) {
      Logger.dev('Notification project name resolution failed:', error)
    }

    const rootKey = `${root.projectId}:${root.id}`
    const source = this.notificationSource(root)
    const assistantName =
      source === 'assistant' ? await this.assistantSubjectName(root, 'attention') : ''
    const payload = this.delegatedAttentionPayload(
      thread,
      root,
      projectName || APP_NAME,
      projectColor,
      source,
      assistantName
    )
    await this.deliverNotification(payload, {
      retainKey: rootKey,
      badgeThreadKey: rootKey,
      clickPayload: { projectId: root.projectId, threadId: root.id },
      logLabel: 'Delegated thread'
    })
  }

  /**
   * The conversation that owns a child's chain.
   *
   * A worker's owner is its Sr. Engineer, and a pawn's is the thread that spawned
   * it, but either of those can itself be a run dispatched from another project.
   * The card is drawn in the conversation at the head of that chain (see
   * `listDelegatedAttention`), so that is where a notice must land, not on a run
   * row the user cannot answer in. The walk itself is shared with that read.
   */
  private attentionRootOf(thread: Thread): Promise<Thread> {
    return delegationChainRoot(thread, (id) => this.threadRepo.getViaWorker(id))
  }

  /**
   * The payload for a child parked on the user, named after the child and
   * delivered against the row that owns it.
   *
   * The title keeps the project/chat/assistant wording every parked notice uses,
   * so the panel reads the same whichever thread raised the gate. The body names
   * the child, because "waiting for your input" without saying who is waiting is
   * exactly the mystery this notice exists to end.
   */
  private delegatedAttentionPayload(
    child: Thread,
    row: Thread,
    projectName: string,
    projectColor: string | undefined,
    source: NotificationSource,
    assistantName: string
  ): AgentNotificationPayload {
    const isAssistant = source === 'assistant'
    const isBrowser = source === 'browser'
    const displayName =
      source === 'chat' ? 'Chat' : isAssistant ? 'Assistant' : isBrowser ? 'Browser' : projectName
    const subjectName = assistantName || displayName
    const childTitle = child.title.trim() || 'A delegated thread'
    return {
      id: `${APP_SLUG}-${row.projectId}-${row.id}-delegate-${child.id}-${child.status}-${child.updatedAt}`,
      kind: 'attention',
      title: `${subjectName} needs attention`,
      body: isAssistant
        ? `${childTitle} is waiting for your input.`
        : `${childTitle} is waiting for your input in ${projectName}.`,
      projectId: row.projectId,
      threadId: row.id,
      ...(row.assistantId ? { assistantId: row.assistantId } : {}),
      source,
      projectName,
      projectColor
    }
  }

  /**
   * One shared delivery path for every notification kind: record it durably,
   * broadcast the payload (with this delivery's focus verdict) to all renderers,
   * then show the OS notification when the app is not focused.
   *
   * The durable write comes first and is deliberately not awaited: it is the
   * record of what the panel owes the user across a restart, and it must not be
   * able to stall the toast and the OS card that are the surfaces the user is
   * looking at right now.
   */
  private async deliverNotification(
    payload: AgentNotificationPayload,
    options: {
      retainKey: string
      /** Set when the notification should badge the app icon (regular thread notifications only). */
      badgeThreadKey?: string
      clickPayload: ThreadClickedPayload
      logLabel: string
      /**
       * Whether the notice also belongs in the shared durable inbox. False for
       * work that exists only in this process (a temporary chat): a sibling
       * instance reads the same file, and it must never receive a notice for a
       * side chat it cannot open, resume, or even see.
       */
      durable?: boolean
    }
  ): Promise<void> {
    const entry = { ...payload, timestamp: Date.now() } satisfies PersistedAgentNotification
    if (options.durable === false) {
      this.addEphemeral(entry)
    } else {
      void this.inboxReady().then(() => this.inbox.add(entry))
    }
    // The one focus verdict for this notification, taken once here and carried
    // to the renderer with the card. The renderer must never decide focus for
    // itself: its `document.hasFocus()` is false while an embedded browser view
    // or an auxiliary window holds the keyboard, even though the app is very
    // much in front, and that disagreement is what made a notification arrive
    // silently. Focus is one status, and this is where it is read.
    const focused = this.appFocused()
    const windows = BrowserWindow.getAllWindows()
    for (const window of windows) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        sendToRenderer(window.webContents, 'notification:show', payload, focused)
      }
    }
    if (options.badgeThreadKey) this.markThreadNotified(options.badgeThreadKey)

    // The alert announces the notification on whichever surface actually reaches
    // the user. While the app is in the background that is the OS card, and the
    // full-volume alert is dispatched from here. While the app is in front the
    // card is suppressed and the renderer plays the quieter in-app alert itself,
    // at the moment it shows the toast, so a suppressed toast stays silent.
    if (focused) return

    this.dispatchNotificationSound(notificationSoundKind(payload.kind, payload.projectId), windows)

    this.showNativeNotification({
      id: payload.id,
      title: payload.title,
      // No OS subtitle. The card's body is the full sentence that already names
      // the thread and its project, so setting the project name as a third line
      // repeated it   "milogs Done" / "milogs" / "milogs finished in milogs."
      body: payload.body,
      urgency: payload.kind === 'error' ? 'critical' : 'normal',
      silent: this.appManagesSound(windows),
      retainKey: options.retainKey,
      logLabel: options.logLabel,
      logContext: { kind: payload.kind, projectId: payload.projectId, threadId: payload.threadId },
      onClick: (): void => this.onThreadClicked(options.clickPayload)
    })
  }

  /**
   * Create, show and retain one native OS notification, recording the delivery
   * outcome into the macOS permission state. Shared by the thread path and the
   * external (browser extension) path, so neither re-implements the permission
   * bookkeeping, the id compaction or the retention.
   */
  private showNativeNotification(options: {
    id: string
    title: string
    body: string
    urgency: 'normal' | 'critical'
    silent: boolean
    retainKey: string
    logLabel: string
    logContext?: Record<string, unknown>
    onClick?: () => void
    onClose?: () => void
  }): void {
    if (!Notification.isSupported()) {
      if (!this.unsupportedLogged) {
        this.unsupportedLogged = true
        Logger.error('System notifications are not supported on this device.')
      }
      return
    }

    try {
      // Creating and showing an OS notification is a cross-process handoff to the
      // platform's own service, so it can stall for reasons nothing in this app
      // controls — and when it does, the turn behind it looks late. Measured
      // from the request to the platform confirming the card is on screen.
      const span = perfSpan('notification.show', {
        ...sanitizePerfContext(options.logContext),
        ...(options.logLabel ? { label: options.logLabel } : {}),
        retain: options.retainKey !== undefined
      })
      const notification = new Notification({
        id: compactNotificationId(options.id),
        // A unique group per notification prevents Notification Center from stacking alerts.
        groupId: APP_ID,
        title: options.title,
        body: options.body,
        urgency: options.urgency,
        silent: options.silent
      })

      if (options.onClick) notification.on('click', options.onClick)
      if (options.onClose) notification.on('close', options.onClose)
      notification.on('show', (): void => {
        span.end('ok')
        this.recordNotificationOutcome('shown')
        Logger.info(`${options.logLabel} system notification shown`, options.logContext ?? {})
      })
      notification.on('failed', (_event, error): void => {
        span.fail(error)
        this.recordNotificationOutcome('failed', error)
        Logger.error(`${options.logLabel} system notification failed:`, error)
      })

      this.retainNotification(options.retainKey, notification)
      notification.show()
    } catch (error) {
      recordPerfOperation({
        kind: 'span',
        name: 'notification.show',
        startedAt: Date.now(),
        durationMs: 0,
        outcome: 'error',
        error: error instanceof Error ? error.message : String(error)
      })
      Logger.error(`${options.logLabel} notification could not be shown:`, error)
    }
  }

  /**
   * Show one operating-system notification for a message that did not come from
   * a chat thread, such as a browser extension's `chrome.notifications.create`.
   *
   * There is no in-app toast surface for such a message, so unlike the thread
   * path this always reaches the OS card (focus is not a reason to drop it), and
   * only the caller's own `silent` flag keeps it quiet. Everything else is the
   * shared native delivery: the same permission bookkeeping, retention and id
   * compaction.
   */
  notifyExternal(options: ExternalNotificationOptions): void {
    if (!this.started) return
    this.showNativeNotification({
      id: options.id,
      title: options.title,
      body: options.message,
      urgency: 'normal',
      silent: options.silent === true,
      retainKey: options.id,
      logLabel: 'External',
      onClick: options.onClick,
      onClose: options.onClose
    })
  }

  /**
   * Close one external OS notification by its namespaced id. Listeners are
   * detached first, so an extension clearing its own notification never reports
   * the close back to itself as a user action.
   */
  dismissExternal(id: string): void {
    const notification = this.activeNotifications.get(id)
    if (!notification) return
    this.activeNotifications.delete(id)
    notification.removeAllListeners('close')
    notification.removeAllListeners('click')
    try {
      notification.close()
    } catch (error) {
      Logger.dev('External OS notification close failed:', error)
    }
  }

  /**
   * Notify that a temporary chat (side chat) finished responding, piped through
   * the parent thread's notification channel. The parent thread's own status
   * never changes when a temporary chat completes, so this mirrors the regular
   * notification path with a payload that still references the parent thread.
   */
  async notifyTemporaryChat(
    thread: Thread,
    temporaryChatId: string,
    kind: Extract<AgentNotificationKind, 'completed' | 'error'>,
    errorDetail?: string
  ): Promise<void> {
    if (!this.started) return

    const threadKey = `${thread.projectId}:${thread.id}`
    if (this.abortingThreads.has(threadKey)) return
    // Side chats piped through a worker or auditor parent thread stay quiet in
    // Achievement/Assignment mode; only the Sr. Engineer thread notifies.
    if (this.isSuppressedOrchestration(thread)) return

    let projectName = ''
    let projectColor: string | undefined
    try {
      const project = await this.projectRepo.getViaWorker(thread.projectId)
      projectName = project?.name ?? ''
      projectColor = project?.color
    } catch (error) {
      Logger.dev('Notification project name resolution failed:', error)
    }

    const payload = this.temporaryChatPayload(
      thread,
      temporaryChatId,
      kind,
      projectName || APP_NAME,
      projectColor,
      errorDetail
    )
    await this.deliverNotification(payload, {
      retainKey: `${threadKey}:temp:${temporaryChatId}`,
      clickPayload: { projectId: thread.projectId, threadId: thread.id, temporaryChatId },
      logLabel: 'Temporary chat',
      // A side chat is this instance's own: announcing it anywhere else would
      // claim work the sibling cannot see.
      durable: false
    })
  }

  /**
   * Notify that an independent (spec-less) audit finished, piped through the
   * coordinator thread's notification channel. The coordinator's own status
   * never changes when its auditor finishes (the auditor is a suppressed
   * orchestration child), so this mirrors the temporary-chat path with a
   * payload that still references the coordinator thread.
   */
  async notifyIndependentAudit(
    thread: Thread,
    kind: Extract<AgentNotificationKind, 'completed' | 'error'>,
    errorDetail?: string
  ): Promise<void> {
    if (!this.started) return

    const threadKey = `${thread.projectId}:${thread.id}`
    if (this.abortingThreads.has(threadKey)) return
    // Audits piped through a worker or auditor parent thread stay quiet in
    // Achievement/Assignment mode; only the Sr. Engineer thread notifies.
    if (this.isSuppressedOrchestration(thread)) return

    let projectName = ''
    let projectColor: string | undefined
    try {
      const project = await this.projectRepo.getViaWorker(thread.projectId)
      projectName = project?.name ?? ''
      projectColor = project?.color
    } catch (error) {
      Logger.dev('Notification project name resolution failed:', error)
    }

    const payload = this.independentAuditPayload(
      thread,
      kind,
      projectName || APP_NAME,
      projectColor,
      errorDetail
    )
    await this.deliverNotification(payload, {
      retainKey: `${threadKey}:independent-audit`,
      clickPayload: { projectId: thread.projectId, threadId: thread.id },
      logLabel: 'Independent audit'
    })
  }

  /**
   * What to tell the user when macOS refused a delivery.
   *
   * A refusal from a build whose signing identity is not its bundle identifier
   * is not a permission problem at all: there is no System Settings row that
   * would make it work, so saying "allow notifications" would send the user on
   * an errand that cannot succeed.
   */
  private async describeDeliveryRefusal(): Promise<string> {
    const verdict = await notificationIdentityVerdict()
    if (verdict.kind === 'mismatched') {
      return `This build cannot deliver system notifications: it is signed as "${verdict.signatureIdentifier}" instead of its bundle identifier "${verdict.bundleIdentifier}", so macOS refuses every request. Update ${APP_NAME} to a build with the corrected packaging.`
    }
    return 'macOS blocked the test notification.'
  }

  async sendTestNotification(): Promise<SystemNotificationTestResult> {
    // The test exercises the OS card path, so it always uses the full-volume
    // off-app alert regardless of which window is focused.
    this.dispatchNotificationSound()
    const silent = this.appManagesSound()
    if (!Notification.isSupported()) {
      return {
        status: 'unsupported',
        message: 'System notifications are not supported on this device.'
      }
    }

    return new Promise((resolve) => {
      const notification = new Notification({
        id: `${APP_SLUG}-notification-test`,
        groupId: APP_ID,
        title: `${APP_NAME} notifications`,
        body: 'You will be notified when an agent finishes, needs attention, or encounters an error.',
        silent
      })
      let settled = false
      const finish = (result: SystemNotificationTestResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        resolve(result)
      }
      // No state change on timeout: the OS neither confirmed nor refused the
      // delivery (the first-time permission prompt may still be on screen),
      // so a slow test must never poison the persisted permission state.
      const timeout = setTimeout(() => {
        finish({
          status: 'failed',
          message: 'macOS did not confirm the test notification.'
        })
      }, 8_000)

      notification.once('show', () => {
        this.recordNotificationOutcome('shown')
        finish({
          status: 'shown',
          message: 'Test notification sent. System notifications are ready.'
        })
      })
      notification.once('failed', (_event, error) => {
        this.recordNotificationOutcome('failed', error)
        Logger.error('System notification test failed:', error)
        void this.describeDeliveryRefusal().then((message) => finish({ status: 'failed', message }))
      })

      this.retainNotification('system-test', notification)
      try {
        notification.show()
      } catch (error) {
        Logger.error('System notification test could not be shown:', error)
        finish({
          status: 'failed',
          message: error instanceof Error ? error.message : String(error)
        })
      }
    })
  }

  /** The source a thread's notification is routed under: the inbox is a chat,
   *  the assistant space is its own tab, the hidden browser container is a
   *  browser conversation, and everything else is a project. */
  private notificationSource(thread: Thread): NotificationSource {
    if (thread.projectId === INBOX_PROJECT_ID) return 'chat'
    if (thread.projectId === ASSISTANT_SPACE_ID) return 'assistant'
    if (thread.projectId === GLOBAL_BROWSER_PROJECT_ID) return 'browser'
    return 'project'
  }

  /**
   * Resolve the user-facing assistant task or assistant title without holding the
   * main thread on synchronous SQLite reads.
   *
   * A run names the task it runs; a task names itself; an assistant's Getting
   * started host is an authoring thread, not a job, so it names its assistant
   * instead of its fixed title. A completed authoring turn returns an empty
   * string   it is not a finished run   but a failure or a parked card there
   * still names its assistant, because "Assistant hit an error" says nothing about
   * what actually failed.
   */
  private async assistantSubjectName(thread: Thread, kind: AgentNotificationKind): Promise<string> {
    if (isAssistantSetupThread(thread) && kind === 'completed') return ''
    try {
      if (isAssistantRunThread(thread) && thread.assistantTaskId) {
        const task = await this.threadRepo.getViaWorker(thread.assistantTaskId)
        if (task && !isAssistantSetupThread(task) && task.title.trim()) return task.title.trim()
      }
      if (thread.assistantId) {
        const assistantName = (
          await this.assistantRepo.getViaWorker(thread.assistantId)
        )?.name.trim()
        if (assistantName) return assistantName
      }
      return isAssistantSetupThread(thread) ? '' : thread.title.trim()
    } catch (error) {
      Logger.dev('Notification assistant task name resolution failed:', error)
      return isAssistantSetupThread(thread) && kind === 'completed' ? '' : thread.title.trim()
    }
  }

  private async notificationPayload(
    thread: Thread,
    projectName: string,
    projectColor: string | undefined,
    source: NotificationSource
  ): Promise<AgentNotificationPayload> {
    const kind: AgentNotificationKind =
      threadStatusPolicy(thread.status).notificationKind ?? 'error'
    const isAssistant = source === 'assistant'
    const isBrowser = source === 'browser'
    const displayName =
      source === 'chat' ? 'Chat' : isAssistant ? 'Assistant' : isBrowser ? 'Browser' : projectName
    // Name every assistant notice after the task or assistant the user
    // recognizes, so a failure reads "Slack digest hit an error" instead of the
    // generic "Assistant hit an error" that made the panel's assistants tab
    // impossible to scan. A non-assistant notice keeps its project/chat name.
    const assistantName = isAssistant ? await this.assistantSubjectName(thread, kind) : ''
    const subjectName = assistantName || displayName
    const title =
      kind === 'completed'
        ? assistantName
          ? assistantName
          : `${displayName} Done`
        : kind === 'attention'
          ? `${subjectName} needs attention`
          : kind === 'spec'
            ? `${subjectName} spec is ready`
            : `${subjectName} hit an error`
    // Error notifications carry the real failure: the engine records the
    // diagnostic text on the thread when it marks it `failed`, so the panel can
    // show what went wrong instead of a generic label. Only the first line is
    // user-facing prose; the full text (including any stack/raw detail) rides
    // on `errorDetail` for display and copy actions.
    const lastError = kind === 'error' ? thread.lastError?.trim() || undefined : undefined
    const errorHeadline = lastError?.split('\n', 1)[0]?.trim() || undefined
    const errorBody =
      errorHeadline === undefined
        ? undefined
        : errorHeadline.length > 240
          ? `${errorHeadline.slice(0, 240).trimEnd()}…`
          : errorHeadline
    // A thread is usually named after its own project, and naming it again in
    // the sentence ("milogs finished in milogs.") reads as a mistake. Only a
    // thread title that adds something is said; otherwise the project alone is.
    const threadTitle = thread.title.trim()
    const threadSubject = threadTitle && threadTitle !== projectName ? threadTitle : ''
    // An assistant run names its own thread: naming the hidden assistant space as
    // the project it "finished in" would read as a project thread, and the title
    // is already the assistant or task name, so the body carries the thread the
    // run produced.
    const body =
      kind === 'completed'
        ? isAssistant
          ? threadTitle
          : threadSubject
            ? `${threadSubject} finished in ${projectName}.`
            : `Finished in ${projectName}.`
        : kind === 'attention'
          ? isAssistant
            ? `${threadTitle} is waiting for your input.`
            : threadSubject
              ? `${threadSubject} is waiting for your input in ${projectName}.`
              : `Waiting for your input in ${projectName}.`
          : kind === 'spec'
            ? isAssistant
              ? `${threadTitle} has a reviewable engineering artifact ready.`
              : threadSubject
                ? `${threadSubject} has a reviewable engineering artifact ready in ${projectName}.`
                : `A reviewable engineering artifact is ready in ${projectName}.`
            : (errorBody ??
              (isAssistant
                ? `${assistantName || threadTitle} stopped with an error.`
                : threadSubject
                  ? `${threadSubject} stopped with an error in ${projectName}.`
                  : `Stopped with an error in ${projectName}.`))

    return {
      id: `${APP_SLUG}-${thread.projectId}-${thread.id}-${thread.status}-${thread.updatedAt}`,
      kind,
      title,
      body,
      ...(lastError ? { errorDetail: lastError } : {}),
      projectId: thread.projectId,
      threadId: thread.id,
      // The owning assistant rides on the payload so the panel's assistants/tasks
      // filter is authoritative without re-reading the thread it names.
      ...(thread.assistantId ? { assistantId: thread.assistantId } : {}),
      source,
      projectName,
      projectColor
    }
  }

  private temporaryChatPayload(
    thread: Thread,
    temporaryChatId: string,
    kind: Extract<AgentNotificationKind, 'completed' | 'error'>,
    projectName: string,
    projectColor: string | undefined,
    errorDetail?: string
  ): AgentNotificationPayload {
    const notificationKind: AgentNotificationKind =
      kind === 'completed' ? 'chat-completed' : 'error'
    const title = kind === 'completed' ? 'Chat response available' : 'Chat response failed'
    const trimmedDetail = errorDetail?.trim() || undefined
    const headline = trimmedDetail?.split('\n', 1)[0]?.trim() || undefined
    const body =
      kind === 'completed'
        ? `${thread.title}   your chat response is ready in ${projectName}.`
        : (headline ??
          `${thread.title}   your chat response stopped with an error in ${projectName}.`)
    return {
      id: `${APP_SLUG}-${thread.projectId}-${thread.id}-temp-${temporaryChatId}-${Date.now()}`,
      kind: notificationKind,
      title,
      body,
      ...(kind === 'error' && trimmedDetail ? { errorDetail: trimmedDetail } : {}),
      projectId: thread.projectId,
      threadId: thread.id,
      temporaryChatId,
      source: 'temporary-chat',
      projectName,
      projectColor
    }
  }

  /** Payload for an independent audit completion piped through the coordinator thread. */
  private independentAuditPayload(
    thread: Thread,
    kind: Extract<AgentNotificationKind, 'completed' | 'error'>,
    projectName: string,
    projectColor: string | undefined,
    errorDetail?: string
  ): AgentNotificationPayload {
    const title = kind === 'completed' ? 'Independent audit ready' : 'Independent audit failed'
    const trimmedDetail = errorDetail?.trim() || undefined
    const headline = trimmedDetail?.split('\n', 1)[0]?.trim() || undefined
    const body =
      kind === 'completed'
        ? `${thread.title}: the audit report is ready in ${projectName}.`
        : (headline ?? `${thread.title}: the audit stopped with an error in ${projectName}.`)
    return {
      id: `${APP_SLUG}-${thread.projectId}-${thread.id}-independent-audit-${Date.now()}`,
      kind,
      title,
      body,
      ...(kind === 'error' && trimmedDetail ? { errorDetail: trimmedDetail } : {}),
      projectId: thread.projectId,
      threadId: thread.id,
      source: 'project',
      projectName,
      projectColor
    }
  }

  /**
   * The app plays its own audible alert (`alert.wav`) from the renderer, so the
   * OS notification must never add its default sound: as long as a renderer is
   * alive the app owns audio and the OS notification is shown silent. Without a
   * live renderer the OS notification falls back to its own sound.
   */
  private appManagesSound(windows = BrowserWindow.getAllWindows()): boolean {
    return windows.some((window) => !window.isDestroyed() && !window.webContents.isDestroyed())
  }

  /**
   * Dispatch the off-app audible alert for a notification. Only the first alert
   * of a burst plays: notifications arriving within the dedup window after the
   * last played sound still show their OS card but stay quiet. The gate lives
   * here in the main process, not the throttled renderer, so the decision is
   * deterministic and the first sound is dispatched the moment its notification
   * arrives, instead of seconds after the OS card appears.
   *
   * This covers the background surface only. While the app is in front the
   * renderer plays its own in-app alert from the toast path, under the same
   * dedup window and the user's mute preference.
   */
  private dispatchNotificationSound(
    kind: NotificationSoundKind = 'default',
    windows = BrowserWindow.getAllWindows()
  ): boolean {
    const soundWindows = windows.filter(
      (window) => !window.isDestroyed() && !window.webContents.isDestroyed()
    )
    if (soundWindows.length === 0) return false

    const now = Date.now()
    if (now - this.lastNotificationSoundPlayedAt < NOTIFICATION_SOUND_DEDUP_MS) return false
    this.lastNotificationSoundPlayedAt = now

    // Dispatch to every live renderer rather than one picked arbitrarily. Only
    // the app document subscribes to `notification:playSound`; auxiliary windows
    // (the browser overlay, the permission prompt) have no listener, so choosing
    // one at random could hand the alert to a window that drops it, losing the
    // sound and consuming the dedup window with it. Addressed to all, exactly the
    // window that owns the app plays it.
    let delivered = false
    for (const window of soundWindows) {
      // The window is throttled while it is occluded, which is the normal state
      // whenever the user is in another app, and this alert exists exactly for
      // that case. Lift throttling for the dispatch so the alert lands with the
      // OS card instead of after Chromium's next throttled turn, then let the
      // window fall back to throttled once the alert has had time to play.
      try {
        window.webContents.setBackgroundThrottling(false)
        const restore = setTimeout(() => {
          if (window.isDestroyed() || window.webContents.isDestroyed()) return
          window.webContents.setBackgroundThrottling(true)
        }, NOTIFICATION_SOUND_DEDUP_MS)
        restore.unref()
      } catch (error) {
        // Throttling control is best effort; the alert still dispatches.
        Logger.dev('Could not lift background throttling for the notification alert:', error)
      }
      if (sendToRenderer(window.webContents, 'notification:playSound', kind)) delivered = true
    }
    return delivered
  }

  private retainNotification(key: string, notification: Notification): void {
    this.activeNotifications.set(key, notification)
    const release = (): void => {
      if (this.activeNotifications.get(key) === notification) {
        this.activeNotifications.delete(key)
      }
    }
    notification.once('close', release)
    notification.once('failed', release)

    while (this.activeNotifications.size > MAX_RETAINED_NOTIFICATIONS) {
      const oldestKey = this.activeNotifications.keys().next().value
      if (typeof oldestKey !== 'string') break
      this.activeNotifications.delete(oldestKey)
    }
  }
}
