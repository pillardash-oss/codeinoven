/**
 * Mutable process state for the main-process bootstrap.
 *
 * `src/main/index.ts` stays the composition root: it creates one
 * `BootstrapState` and hands it to the bootstrap modules, so window handles,
 * quit flags and the optional service graph live in one explicitly-passed
 * object instead of module-level bindings that moved code cannot reach.
 */

import type { BrowserWindow } from 'electron'
import type { DesignService } from '../design/design-service'
import type { BrowserService } from '../browser/browser-service'
import type { BrowserDownloadManager } from '../browser/browser-service/browser-downloads'
import type { ChatEngine } from '../chat/chat-engine'
import type { CrossInstanceThreadService } from '../chat/cross-instance-thread-service'
import type { ForeignRunService } from '../chat/foreign-run-service'
import type { ThreadTransferService } from '../chat/thread-transfer-service'
import type { HarnessManifestService } from '../agents/harness-manifest-service'
import type { ComputerUsePipService } from '../utilities/computer-use-pip-service'
import type { UpdaterService } from '../notifications/updater-service'
import type { SkillUpdateService } from '../utilities/skill-updates'
import type { PowerWakeService } from '../system/power-wake-service'
import type { RetrySchedulerService } from '../system/retry-scheduler-service'
import type { ConnectivityService } from '../system/connectivity-service'
import type { HeartbeatSchedulerService } from '../system/heartbeat-scheduler-service'
import type { CioCleanupService } from '../cio-cleanup/cio-cleanup-service'
import type { AssistantSchedulerService } from '../scheduler/assistant-scheduler-service'
import type { FollowUpService } from '../follow-ups/follow-up-service'
import type { BackgroundRunLedger } from '../scheduler/background-run-ledger'
import type { AutoAnswerStore } from '../system/auto-answer-store'
import type { CleanShutdownStore } from '../system/clean-shutdown-store'
import type { AssistantManager } from '../../lib/engines/assistant-manager'
import type { PtyService } from '../system/pty-service'
import type { ProviderConnectionService } from '../providers/provider-connection'
import type { OpenCodeV2Service } from '../opencode-v2/opencode-v2-service'
import type { HarnessUpdateService } from '../agents/harness-update-service'
import type { HarnessAutoUpdateService } from '../agents/harness-auto-update-service'
import type { HarnessInstallService } from '../agents/harness-install-service'
import type { NotificationService } from '../notifications/notification-service'
import type { ModelPricingService } from '../providers/model-pricing-service'
import type { SpeechService } from '../speech/speech-service'
import type { SearchService } from '../search/search-service'
import type { ProjectFilesService } from '../editor/project-files-service'
import type { PrototypePreviewService } from '../prototypes/prototype-preview-service'
import type { DirectoryPreviewService } from '../preview/directory-preview-service'
import type { ArtifactPreviewService } from '../artifacts/artifact-preview-service'
import type { BackgroundLifecycleService } from '../system/background-lifecycle-service'
import type { PowerMonitorService } from '../system/power-monitor-service'

export interface BootstrapState {
  /** Primary window; null before creation and after it closes. */
  mainWindow: BrowserWindow | null
  browserService: BrowserService | null
  /**
   * Every browser download this process knows about, and the durable records
   * they come from. One instance for the whole process, because a download keeps
   * running while the window that started it is parked or rebuilt, and because
   * the records outlive both. Null until the post-paint graph builds it.
   */
  browserDownloads: BrowserDownloadManager | null

  // Quit lifecycle flags shared by the close gate, the signal handlers and the
  // shutdown pipeline.
  quitCleanupStarted: boolean
  quitConfirmed: boolean
  /**
   * A quit an update install drove, not the user. The park gate honours it so
   * `autoUpdater.quitAndInstall()` can restart the app to apply an update
   * instead of being swallowed by background mode's close-to-menu-bar path.
   */
  quitForUpdate: boolean
  /** Workspace startup failed; the independent recovery/update surface owns quit. */
  startupRecovery: boolean
  startupServicesFailed: boolean
  /**
   * The shutdown pipeline handed the process to Electron's teardown, so the
   * watchdog covering that phase now owns the exit and nothing may disarm it.
   */
  quitTeardownStarted: boolean
  shutdownFailsafe: ReturnType<typeof setTimeout> | null

  // Renderer readiness and startup milestones.
  rendererReadyReported: boolean
  packagedSmokeProofStarted: boolean
  startupTelemetryReported: boolean
  featuresReady: boolean
  resolveFeaturesReady: (() => void) | null
  /** Whether a terminal in the renderer currently holds focus. */
  terminalFocused: boolean

  /**
   * Optional services constructed after the primary window paints. Module
   * evaluation only declares the bindings so the heavy service graph (chat
   * engine, PTY, harness, ...) never blocks the splash or the first window.
   * Every consumer guards for `null`.
   */
  chatEngine: ChatEngine | null
  ptyService: PtyService | null
  providerConnection: ProviderConnectionService | null
  openCodeV2Service: OpenCodeV2Service | null
  harnessUpdateService: HarnessUpdateService | null
  harnessAutoUpdateService: HarnessAutoUpdateService | null
  harnessInstallService: HarnessInstallService | null
  harnessManifestService: HarnessManifestService | null
  computerUsePipService: ComputerUsePipService | null
  notificationService: NotificationService | null
  updaterService: UpdaterService | null
  skillUpdateService: SkillUpdateService | null
  powerWakeService: PowerWakeService | null
  retryScheduler: RetrySchedulerService | null
  /** Verified device connectivity, the gate every connection wait resumes on. */
  connectivity: ConnectivityService | null
  heartbeatScheduler: HeartbeatSchedulerService | null
  /** Daily sweep of stale `.cio` scratch folders, plus its manual run. */
  cioCleanup: CioCleanupService | null
  /** Authored-work service, so a sweep can reconcile the histories it orphaned. */
  designService: DesignService | null
  assistantManager: AssistantManager | null
  assistantScheduler: AssistantSchedulerService | null
  /**
   * The agent-scheduled wakes of individual threads: one clock, armed only while
   * a wake is pending, that resumes the same thread at the time the user agreed.
   */
  followUpService: FollowUpService | null
  /** Unsubscribes the follow-up clock from cross-instance ownership changes. */
  stopFollowUpOwnershipListener: (() => void) | null
  /** Durable record of unattended (background) runs for the "while you were away" list. */
  backgroundRunLedger: BackgroundRunLedger | null
  /** Durable record of gates the app resolved without the user (attention rail). */
  autoAnswerStore: AutoAnswerStore | null
  /**
   * Proof the previous process exited on purpose, so a turn left in flight is
   * settled as a clean app-closed stop rather than a crash failure.
   */
  cleanShutdownStore: CleanShutdownStore | null

  /** Stops the instance take-over watcher registered after launch recovery. */
  stopInstanceTakeOverListener: (() => void) | null
  /** Stops the sweep that closes out the children of a settled orchestration. */
  stopCoordinatorChildSettleSweep: (() => void) | null
  /** Cross-instance turn-ownership notices pushed to every window. */
  foreignRuns: ForeignRunService | null
  /** Shared thread rows and transcripts a sibling instance changed. */
  crossInstanceThreads: CrossInstanceThreadService | null
  /** Cross-instance thread transfer: releases and adopts running threads. */
  threadTransfer: ThreadTransferService | null
  modelPricingService: ModelPricingService | null
  speechService: SpeechService | null
  unregisterSpeechIpc: (() => void) | null
  /** Intent (semantic) search: model catalog, downloads, and the thread index. */
  searchService: SearchService | null
  unregisterSearchIpc: (() => void) | null
  prototypePreviewService: PrototypePreviewService | null
  /** Loopback static servers behind the file tree's "Open in browser" action. */
  directoryPreviewService: DirectoryPreviewService | null
  /** Loopback origin holding inline artifacts opened in the thread browser. */
  artifactPreviewService: ArtifactPreviewService | null
  /**
   * Background mode: stay-alive decision, menu bar icon, window attach/teardown,
   * instance role, and headless boot. Constructed in the bootstrap, not here.
   */
  backgroundLifecycle: BackgroundLifecycleService | null
  /** Resume/unlock hook that catches up slots missed to sleep. */
  powerMonitorService: PowerMonitorService | null
  /** True while the window is being torn down to keep running in the menu bar. */
  parkingForBackground: boolean
  /**
   * Window-bound browser wiring, captured by the boot once the design service
   * exists. `attachWindowServices` calls it for the first window and for every
   * window opened after the previous one was destroyed.
   */
  attachBrowserToWindow: ((window: BrowserWindow) => Promise<void>) | null
  /**
   * Resolved lazily so the `appfile://` preview protocol can be installed before
   * the main window loads (its renderer requests previews as soon as it hydrates).
   * Populated in {@link bootPostPaintServices} once the file service exists.
   */
  appfileProjectFiles: ProjectFilesService | null
  /**
   * Privileged scoped-path resolver, handed over by the IPC layer once the
   * post-paint service graph exists. The `appfile://` protocol needs it to serve
   * standalone (OS-opened) file previews with the same authorization privileged
   * IPC uses; project-relative previews keep resolving through the file service.
   */
  appfileScopedPathResolver: ((value: unknown) => Promise<string>) | null
}

export function createBootstrapState(): BootstrapState {
  return {
    mainWindow: null,
    browserService: null,
    browserDownloads: null,
    quitCleanupStarted: false,
    quitConfirmed: false,
    quitForUpdate: false,
    startupRecovery: false,
    startupServicesFailed: false,
    quitTeardownStarted: false,
    shutdownFailsafe: null,
    rendererReadyReported: false,
    packagedSmokeProofStarted: false,
    startupTelemetryReported: false,
    featuresReady: false,
    resolveFeaturesReady: null,
    terminalFocused: false,
    chatEngine: null,
    ptyService: null,
    providerConnection: null,
    openCodeV2Service: null,
    harnessUpdateService: null,
    harnessAutoUpdateService: null,
    harnessInstallService: null,
    harnessManifestService: null,
    computerUsePipService: null,
    notificationService: null,
    updaterService: null,
    skillUpdateService: null,
    powerWakeService: null,
    retryScheduler: null,
    connectivity: null,
    heartbeatScheduler: null,
    cioCleanup: null,
    designService: null,
    assistantManager: null,
    assistantScheduler: null,
    followUpService: null,
    stopFollowUpOwnershipListener: null,
    backgroundRunLedger: null,
    autoAnswerStore: null,
    cleanShutdownStore: null,
    stopInstanceTakeOverListener: null,
    stopCoordinatorChildSettleSweep: null,
    foreignRuns: null,
    crossInstanceThreads: null,
    threadTransfer: null,
    modelPricingService: null,
    speechService: null,
    unregisterSpeechIpc: null,
    searchService: null,
    unregisterSearchIpc: null,
    prototypePreviewService: null,
    directoryPreviewService: null,
    artifactPreviewService: null,
    backgroundLifecycle: null,
    powerMonitorService: null,
    parkingForBackground: false,
    attachBrowserToWindow: null,
    appfileProjectFiles: null,
    appfileScopedPathResolver: null
  }
}
