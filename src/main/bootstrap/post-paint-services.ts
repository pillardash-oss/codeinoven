/**
 * Post-paint service graph.
 *
 * Construct and register the optional services only after the primary window
 * has painted. Dynamic imports keep the heavy modules (PTY, harness services,
 * provider connection, notifications, ...) out of the module-evaluation path so
 * first paint is never blocked by their construction.
 * Hydration IPC (config/project/bounded-thread/scope reads plus `app:*`) is
 * registered before navigation, in the bootstrap. Feature IPC, chat, provider
 * catalog, file preview, and optional services are registered here after first
 * paint, in the exact order the bootstrap established.
 */

import { app, BrowserWindow } from 'electron'
import { join } from 'path'
import { appfileProjectFilesGate, scopedPathResolverGate, settleAppfileGates } from './boot-gate'
import { createThreadWorkspaceRoots } from '../editor/project-files/thread-workspace-roots'
import { appResourcesRoot, isShippedBuild } from './app-resources'
import {
  assistantPrimaryModel,
  modelSelectionFromThreadSettings,
  settingsWithAssistantModel,
  withDefaultAssistantPrimary
} from '../../lib/assistant-agents'
import { settingsWithAssistantTarget } from '../../lib/assistant-execution'
import { findBrowserSearchEngine } from '../../lib/browser-search-engines'
import { prototypeCdnPolicyFromConfig } from '../../lib/prototypes/prototype-cdn'
import { loadProjectWorkRoots } from '../design/work-roots-state'
import { installAuthoredWorkScopeRoots } from '../design/authored-work'
import { assistantRunTitle, assistantRunPrompt } from '../../lib/assistant-run'
import { recruitedAssistantKnowledge } from '../../lib/assistant-recruit'
import { createDonExecutor, delegationAuthor, DonDelegations } from '../chat/chat-engine-don'
import { answerTeammateQuestion, routeTeammateQuestion } from '../chat/don-question-router'
import { broadcastAssistantsChanged } from '../scheduler/assistant-events'
import { assistantIsBuiltin, isGroupThread } from '../../lib/types'
import { createWorkQueue } from '../../lib/bounded-work'
import type { ThreadClickedPayload } from '../../lib/ipc-contract'
import type { Database } from '../database/database'
import { StorageEngine } from '../storage/storage-engine'
import {
  backfillChangeProvenanceOnLaunch,
  convertCheckpointDataToJsonb,
  prepareCheckpointIndexes,
  prepareBackgroundCheckpointIndexes,
  runOneTimeCheckpointRepairs,
  trimHistoricalCheckpointMapsOnLaunch
} from '../storage/checkpoint/checkpoint-startup-maintenance'
import { Logger } from '../system/logger'
import { heapSnapshots } from '../system/perf-heap-snapshot'
import { resolveAutoAnswerScope } from '../system/auto-answer-scope'
import {
  broadcastThreadAuthoredWorkUpdated,
  broadcastThreadMessagesChanged,
  broadcastThreadUpdate,
  publishThreadMessagesChanged,
  subscribeThreadCorpus,
  setBackgroundTray,
  setNotificationService,
  setPowerWakeService,
  updateRetryWakeWindow
} from '../chat/thread-events'
import {
  settleAbandonedCoordinatorChildren,
  startCoordinatorChildSettleSweep
} from '../chat/coordinator-child-settle'
import { setTranscriptChangeListener } from '../../lib/engines/thread-manager-transcripts'
import { instanceEventBus } from '../system/instance-event-bus'
import { instanceRegistry } from '../system/instance-registry'
import { installScreenshotRouting } from '../system/screenshot-service'
import type { ThreadCreationCoordinator } from '../chat/thread-creation-coordinator'
import type { ThreadDeletionCoordinator } from '../chat/thread-deletion-coordinator'
import { ModelPricingService } from '../providers/model-pricing-service'
import { getActiveThreadProjects } from '../database/active-thread-report'
import { ThreadRepo } from '../database/repositories/thread-repo'
import { ProjectRepo } from '../database/repositories/project-repo'
import { trustedIpcMain as ipcMain } from '../ipc/trusted-ipc-main'
import { sendToRenderer } from '../ipc/renderer-delivery'
import { acpAgentStore } from '../drivers/acp/acp-agents-store'
import { startupTelemetry } from '../system/startup-telemetry'
import { BrowserService } from '../browser/browser-service'
import { BrowserAgentCursorAppearance } from '../browser/browser-service/browser-agent-cursor-appearance'
import { BrowserDownloadManager } from '../browser/browser-service/browser-downloads'
import type { DesignService } from '../design/design-service'
import { SearchService } from '../search/search-service'
import { registerSearchSettingsIpc } from '../ipc/search-settings-ipc'
import { getLlamaServerBinary } from '../speech/backends/llama-backend'
import { sharedLlamaRuntimeService } from '../speech/llama-runtime-service'
import { sharedLocalAiRuntimeRegistry } from '../local-ai/local-ai-runtime-registry'
import type { BootstrapState } from './bootstrap-state'

/**
 * Every durable transcript write announces its thread to sibling instances.
 *
 * Wired at module evaluation, not inside the post-paint boot: recovery resumes
 * turns before the service graph is up, and a message written then has to be
 * announced like any other. Two instances share the mirror, and neither receives
 * the other's writes, so this announcement is the only way a sibling window
 * learns to re-read a thread it is showing.
 */
setTranscriptChangeListener(publishThreadMessagesChanged)

/** Boot-scoped collaborators a per-window browser attach needs. */
interface BrowserAttachContext {
  state: BootstrapState
  storage: StorageEngine
  database: Database
  designService: DesignService
}

/**
 * Create (or recreate) the window-bound browser service and wire its two
 * collaborators. Called once for the first window and again for every window
 * opened after the previous one was destroyed, so parking to the menu bar and
 * reopening rebuilds exactly the same browser wiring instead of leaving a stale
 * service pointing at a dead window.
 */
async function attachBrowserService(
  context: BrowserAttachContext,
  window: BrowserWindow
): Promise<void> {
  const { state, storage, database, designService } = context
  const chatEngine = state.chatEngine
  if (!chatEngine) return
  // The previous window's tabs are about to lose their views, so their stacks
  // are committed first. This await is what makes the write survive: `dispose()`
  // closes the views and nothing would be left to read a stack from afterwards.
  //
  // The old service is detached and then torn down defensively. A teardown that
  // throws (a page that already destroyed its own view, a view whose contents are
  // gone) used to abort this attach entirely, leaving the dead window's service
  // installed: every later preview, browser call and design open then reached a
  // destroyed window and the app answered `Object has been destroyed`. Nothing
  // about an old window may stand between the user and a working new one.
  if (state.browserService) {
    const previous = state.browserService
    state.browserService = null
    try {
      await previous.flushTabHistory()
    } catch (error) {
      Logger.error('Browser tab history could not be committed before reattach:', error)
    }
    try {
      previous.dispose()
    } catch (error) {
      Logger.error('The previous window\u2019s browser could not be torn down:', error)
    }
  }
  // The download manager is deliberately *not* created per window. Downloads
  // belong to their project's session and keep running while no window shows
  // them, so the first attach builds it, hydrates the records an earlier run
  // left behind, and every later window reuses the same one.
  if (!state.browserDownloads) {
    state.browserDownloads = new BrowserDownloadManager({
      persistence: storage,
      window: () => (state.mainWindow?.isDestroyed() ? null : state.mainWindow)
    })
  }
  await state.browserDownloads.hydrate()
  const service = new BrowserService(
    window,
    database,
    storage,
    state.browserDownloads,
    new BrowserAgentCursorAppearance({
      getConfig: () => storage.getConfig(),
      onConfigWrite: (listener) => storage.onWrite('config.json', listener)
    })
  )
  state.browserService = service
  // Whoever destroys the window, the service stops being this app's browser for
  // it. The park path detaches first and this then finds nothing to do; a window
  // that goes away on any other route would otherwise leave a service behind, and
  // the next click that reached it would be answered with a destroyed object.
  window.once('closed', () => {
    if (state.browserService === service) state.browserService = null
  })
  // Remembered permission decisions load before the service accepts browser
  // IPC, so a site is never re-prompted for a permission the user already
  // granted in this or an earlier run.
  await service.hydratePermissionMemory()
  // The stored Back/Forward stacks load before the service accepts browser IPC.
  // A tab can be shown on the very first frame the renderer is allowed to ask,
  // and a tab restored from a hibernated row has to find its history already
  // there: there is no second chance to restore it once it has loaded.
  await service.hydrateTabHistory()
  service.register()
  // The browser's native context menu is built in main, so it needs the address
  // bar's search engine. The config is read once at attach; the renderer pushes
  // later changes.
  void storage
    .getConfig()
    .then((config) =>
      service.setSearchEngine(
        findBrowserSearchEngine(config.browserSearchEngine, config.browserCustomSearchEngines)
      )
    )
    .catch(() => {})
  chatEngine.setBrowserUtilityExecutor((operation, input, browserContext) =>
    service.executeUtility(operation, input, browserContext)
  )
  // An agent's upload is the one browser decision a person owns, so it is asked
  // through the thread's permission card. The app supplies the card because only
  // the chat engine owns the queue, the thread status and the notification; the
  // browser never opens a file chooser of its own.
  service.setUploadApprover((request) => chatEngine.requestBrowserUploadApproval(request))
  service.setTabMarkRecogniser((projectId, threadId, url) =>
    designService.observeShownFolder(projectId, threadId, url)
  )
}

/**
 * Attach every window-bound service to a newly created window.
 *
 * The core service graph boots once, headlessly if necessary, and the pieces
 * that need a window (the PTY sender, the browser, the `app:featuresReady`
 * signal) are attached here for each window. Running this on every window
 * creation is what makes reopen work: the previous window's renderer is gone,
 * so none of these can be inherited.
 */
export async function attachWindowServices(
  state: BootstrapState,
  window: BrowserWindow
): Promise<void> {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return
  if (!state.chatEngine) return
  state.ptyService?.attach(window.webContents)
  await state.attachBrowserToWindow?.(window)
  if (state.featuresReady) {
    sendToRenderer(window.webContents, 'app:featuresReady')
  }
}
import { reconcileInterruptedWork, watchForInstanceTakeOver } from './interrupted-work-recovery'
import { installProbeControl } from './probe-control'

declare const __CODEINOVEN_PROTOTYPE_PREVIEW_ORIGIN__: string | undefined

export interface PostPaintBootContext {
  state: BootstrapState
  storage: StorageEngine
  database: Database
  isProduction: boolean
  threadCreation: ThreadCreationCoordinator
  threadDeletion: ThreadDeletionCoordinator
  onThreadClicked: (payload: ThreadClickedPayload) => void
  /** Called once the feature graph is live so the bootstrap can re-check readiness. */
  onFeaturesReady: () => void
}

export async function bootPostPaintServices(context: PostPaintBootContext): Promise<void> {
  const { state, storage, database } = context
  if (state.chatEngine || state.featuresReady) return
  // The data gate can release this boot after recovery or shutdown has already
  // begun: a launcher that gave up on a dead renderer, or a quit that started
  // while the gate was still pending. Everything below is imported, constructed
  // and queried before the graph reaches its own shutdown checks, so refuse here
  // instead of building a service graph the process is already tearing down.
  if (state.startupRecovery || state.quitCleanupStarted)
    throw new Error('Feature startup was cancelled during shutdown')
  // Windows Git preparation is deliberately NOT started at boot. Its first
  // step is a GitHub lookup, then a ~50 MB PortableGit download and extract,
  // and a fresh install with no projects needs none of it. On a low-end
  // machine that began under the first paint and competed with everything the
  // user was trying to do. The interactive paths that actually need Git start
  // it through `prepareWindowsGitRuntime` (terminal launch, harness spawn,
  // Oven SSH), so it is prepared when it is about to be used.
  const [
    { registerIpcHandlers },
    { ProjectManager },
    { ProjectFilesService },
    { ChatEngine },
    { ScopeManager },
    { ScopeRootResolver, scopeRootProvider },
    { ScopeWorktreeService },
    { HarnessManifestService },
    { ComputerUsePipService },
    { PowerWakeService },
    { RetrySchedulerService },
    { HeartbeatSchedulerService },
    { SpeechService },
    { registerSpeechIpc },
    { PrototypePreviewService },
    { DirectoryPreviewService },
    { ArtifactPreviewService },
    { ForeignRunService },
    { CrossInstanceThreadService },
    { ThreadTransferService },
    { ThreadTransferLock },
    { AssistantManager },
    { AssistantSchedulerService },
    {
      broadcastMissedRunsChanged,
      broadcastAutoAnswersChanged,
      broadcastBackgroundRunsChanged,
      broadcastSkippedRunsChanged
    },
    { SkillUpdateService },
    { SecretsService },
    { GitHubAuthService },
    { CioCleanupService },
    { broadcastCioCleanupProgress, broadcastCioCleanupState },
    { FollowUpService },
    { FollowUpStore },
    { createFollowUpExecutor },
    { broadcastFollowUpsChanged }
  ] = await Promise.all([
    import('../ipc/ipc-handlers'),
    import('../../lib/engines/project-manager'),
    import('../editor/project-files-service'),
    import('../chat/chat-engine'),
    import('../../lib/engines/scope-manager'),
    import('../workspaces/scope-root-resolver'),
    import('../git/scope-worktree-service'),
    import('../agents/harness-manifest-service'),
    import('../utilities/computer-use-pip-service'),
    import('../system/power-wake-service'),
    import('../system/retry-scheduler-service'),
    import('../system/heartbeat-scheduler-service'),
    import('../speech/speech-service'),
    import('../ipc/speech-ipc'),
    import('../prototypes/prototype-preview-service'),
    import('../preview/directory-preview-service'),
    import('../artifacts/artifact-preview-service'),
    import('../chat/foreign-run-service'),
    import('../chat/cross-instance-thread-service'),
    import('../chat/thread-transfer-service'),
    import('../system/thread-transfer-lock'),
    import('../../lib/engines/assistant-manager'),
    import('../scheduler/assistant-scheduler-service'),
    import('../scheduler/assistant-events'),
    import('../utilities/skill-updates'),
    import('../secrets/secrets-service'),
    import('../git/github-auth-service'),
    import('../cio-cleanup/cio-cleanup-service'),
    import('../cio-cleanup/cio-cleanup-events'),
    import('../follow-ups/follow-up-service'),
    import('../follow-ups/follow-up-store'),
    import('../follow-ups/follow-up-executor'),
    import('../follow-ups/follow-up-ipc')
  ])

  const projectManager = new ProjectManager(database)
  const scopeManager = new ScopeManager(database)
  const scopeWorktreeService = new ScopeWorktreeService(scopeManager, projectManager)
  const scopeRootResolver = new ScopeRootResolver(
    projectManager,
    scopeManager,
    scopeWorktreeService
  )
  // Authored work is listed from every checkout a project writes it into, so a
  // design kept in a scope's worktree is reachable from every thread instead of
  // disappearing with the scope that happened to be on screen.
  installAuthoredWorkScopeRoots(scopeRootProvider(scopeRootResolver))
  const projectFilesService = new ProjectFilesService(
    projectManager,
    scopeRootProvider(scopeRootResolver),
    // Chat file trees mount on the thread's own `chats-cwd/<threadId>`
    // directory and assistant file trees on the task's
    // `assistant-cwd/<assistantId ?? threadId>` workspace; both are created on
    // demand so an empty conversation still has a browsable root.
    createThreadWorkspaceRoots(storage, database)
  )
  state.appfileProjectFiles = projectFilesService
  // The preview protocol was installed before the window loaded and awaits this
  // publish, so a preview requested during the boot is served instead of lost.
  appfileProjectFilesGate.publish(projectFilesService)
  // CIO Cleanup resolves the same roots the app boots a session in, and reports
  // into the app-root dock exactly like the other background jobs do.
  state.cioCleanup = new CioCleanupService({
    database,
    storage,
    boards: scopeManager,
    scopeRoots: {
      resolve: async (target) => {
        const resolution = await scopeRootResolver.resolve(target)
        return resolution.ok ? { ok: true, root: resolution.root } : { ok: false }
      }
    },
    hasActiveProcesses: (projectId, scopeBucketId) =>
      state.chatEngine?.hasActiveProcessesInScope(projectId, scopeBucketId) ??
      Promise.resolve(false),
    onProgress: broadcastCioCleanupProgress,
    onStateChanged: broadcastCioCleanupState,
    onSweepComplete: async () => {
      await state.designService?.reconcileHistory()
      try {
        const config = await storage.getConfig()
        await heapSnapshots.prune(config.cioCleanupRetentionDays)
      } catch (error) {
        Logger.dev('Heap snapshot cleanup skipped:', error)
      }
    }
  })
  state.computerUsePipService = new ComputerUsePipService(storage)
  state.harnessManifestService = new HarnessManifestService(storage)
  state.modelPricingService = new ModelPricingService(storage)
  // The OpenCode install decides which transport a turn speaks, so it is
  // warmed before the chat engine builds its driver map: the probe starts here
  // (not awaited) and the driver is swapped to the detected transport when it
  // settles, so a V2-only machine never runs a turn on the V1 transport.
  // Bounded and non-fatal: a missing binary just leaves the canonical default.
  const { warmOpenCodeInstallation } = await import('../agents/opencode-installation')
  // The install decides which OpenCode transport a turn speaks, not what the
  // workspace shows, so the probe is started here but not awaited: it runs
  // behind the visible window, and the refresh below swaps the already-built
  // driver when it settles instead of holding `features:ready` on the child
  // processes.
  const openCodeInstallationReady = warmOpenCodeInstallation().catch((error) => {
    Logger.dev('opencode install detection failed (non-fatal):', error)
    return null
  })
  state.chatEngine = new ChatEngine(
    storage,
    database,
    state.computerUsePipService,
    state.harnessManifestService,
    context.threadCreation,
    join(app.getPath('userData'), 'owned-processes.json'),
    scopeRootProvider(scopeRootResolver),
    state.modelPricingService
  )
  // Swap the OpenCode driver to the detected transport the moment the probe
  // settles: the map was built against the cached install, which is still
  // empty on the first launch of a session. This is the same swap the runtime
  // install/upgrade path uses, and it defers itself while a turn is active.
  void openCodeInstallationReady.then(() => state.chatEngine?.refreshOpenCodeHarness())
  // Merge the app-managed lean opencode agents into the machine-wide global
  // config. Idempotent, additive-only and non-fatal.
  const { startStartupUpdater } = await import('./startup-updater')
  await startStartupUpdater(state, storage).catch((error: unknown) =>
    Logger.error('Updater initialization failed; optional services continue', error)
  )
  // One vault and one GitHub auth for the whole app: the skill updater reads the
  // same token the IPC layer does, so a check is authenticated exactly like an
  // install instead of running against the anonymous rate limit.
  const vault = SecretsService.for(storage)
  const githubAuthService = new GitHubAuthService(vault)
  const resolveProjectRoot = async (projectId: string): Promise<string> => {
    const project = await projectManager.getProject(projectId)
    if (!project?.path) throw new Error(`Project not found: ${projectId}`)
    return project.path
  }
  // A scoped utility is not only a registry entry: the app installs it into the
  // project's own `.cio/utilities`, or into the thread's folder under the config
  // root. One service owns those folders, because the IPC writes, the
  // marketplace installs and the sweep that removes a thread all have to agree
  // on where a scoped capability lives.
  const { UtilityScopeFootprintService } = await import('../utilities/utility-scope-footprint')
  const utilityFootprint = new UtilityScopeFootprintService(storage, {
    resolveProjectPath: async (projectId) => {
      const project = await projectManager.getProject(projectId).catch(() => null)
      return project?.path ?? null
    },
    listProjectPaths: async () =>
      // Read on the database worker: an install pass runs on a user's write and
      // over the background reconcile, and neither may hold the main thread on a
      // SQLite read.
      (await new ProjectRepo(database).listViaWorker())
        .filter((project) => project.source !== 'ssh' && project.path)
        .map((project) => ({ id: project.id, path: project.path }))
  })
  // Installed skills ride the app-update check cycle: the same startup,
  // six-hourly and explicit check that looks for a new build also keeps the
  // marketplace skills CodeInOven placed up to date, in small batches.
  const skillUpdateService = new SkillUpdateService({
    install: {
      storage,
      home: app.getPath('home'),
      resolveProjectPath: resolveProjectRoot,
      githubToken: () => githubAuthService.resolveToken(),
      // A managed copy the updater rewrites is a scoped install too, so a
      // project-scoped one refreshes the file the project shows.
      footprint: utilityFootprint
    },
    listProjectIds: async () => (await projectManager.listProjects()).map((project) => project.id)
  })
  state.skillUpdateService = skillUpdateService
  state.updaterService?.setCheckCycleHook((explicit) =>
    skillUpdateService.scheduleCheck({ explicit })
  )
  state.powerWakeService = new PowerWakeService(storage, database)
  state.retryScheduler = new RetrySchedulerService(storage)
  // Verified device connectivity. Built before the IPC handlers, because the
  // renderer's connection events are routed into it, and before the retry
  // scheduler starts, so a wait restored from disk is gated on a verdict
  // rather than on the operating system's guess.
  const { ConnectivityService } = await import('../system/connectivity-service')
  state.connectivity = new ConnectivityService()
  state.heartbeatScheduler = new HeartbeatSchedulerService(storage)
  state.chatEngine.attachHeartbeatScheduler(state.heartbeatScheduler)
  state.assistantManager = new AssistantManager(database)
  const assistantManager = state.assistantManager
  // Three durable records the schedulers and the launch recovery read. Each
  // owns its own file under the config root and none is derived from another,
  // so the modules load together and the reads run as one wait instead of
  // three. All three are still finished before any scheduler can dispatch.
  const [{ BackgroundRunLedger }, { AutoAnswerStore }, { CleanShutdownStore }] = await Promise.all([
    import('../scheduler/background-run-ledger'),
    import('../system/auto-answer-store'),
    import('../system/clean-shutdown-store')
  ])
  // Durable evidence of unattended runs, loaded before the scheduler can
  // dispatch so a run that fails at 3am is never invisible on the next launch.
  state.backgroundRunLedger = new BackgroundRunLedger(storage)
  // Durable record of gates the app resolved without the user. Written the
  // instant one settles, so the attention rail can explain what was asked,
  // offered and chosen even after a restart.
  state.autoAnswerStore = new AutoAnswerStore(storage)
  // Proof a previous process shut down on purpose, so an orphaned turn is
  // settled as a clean app-closed stop rather than a crash failure. Loaded
  // before launch recovery reads it.
  state.cleanShutdownStore = new CleanShutdownStore(storage)
  await Promise.all([
    state.backgroundRunLedger.load(),
    state.autoAnswerStore.load(),
    state.cleanShutdownStore.load()
  ])
  state.chatEngine.attachAutoAnswerRecorder((report) => {
    const store = state.autoAnswerStore
    if (!store) return
    store.record({
      id: report.id,
      kind: report.kind,
      outcome: report.outcome,
      projectId: report.projectId,
      threadId: report.threadId,
      // File the gate under the task and assistant it actually concerns, so the
      // decision keeps surfacing after this run thread is evicted.
      ...resolveAutoAnswerScope(database, report.projectId, report.threadId),
      entries: report.entries,
      at: report.at
    })
    broadcastAutoAnswersChanged(store.list())
    state.backgroundLifecycle?.refreshTrayState()
  })
  state.assistantScheduler = new AssistantSchedulerService(storage, {
    assistants: assistantManager,
    backgroundLedger: state.backgroundRunLedger,
    // A run that failed while nobody was watching becomes unread, so its
    // persisted message reaches the badge and the panel on the next open and the
    // menu bar icon can say something needs attention.
    onRunFailed: (runThreadId) => {
      try {
        new ThreadRepo(database).markUnread(runThreadId)
        state.backgroundLifecycle?.refreshTrayState()
      } catch (error) {
        Logger.error('Could not flag a failed run as unread:', error)
      }
    },
    onTaskChanged: (task) => broadcastThreadUpdate(task),
    // Every run executes on a fresh thread: a scheduled fire and a manual
    // "Run now" both create one, so a run never lands in the task's own
    // conversation. Only an assistant's Getting started thread hosts authoring.
    createRunThread: (task, assistant, automatic) => {
      const chatEngine = state.chatEngine
      if (!chatEngine) throw new Error('The chat engine is not available')
      // A scheduled run needs a bound model; a task that was never configured
      // is skipped rather than fired with guessed settings.
      if (!task.settings) throw new Error('This task has no model configured yet.')
      // The assistant's primary model wins over whatever the thread was last set
      // to, so the models the user picked for the assistant are the models its
      // runs actually use. An assistant without a model set keeps the thread's own.
      const primary = assistantPrimaryModel(assistant?.agents)
      // The assistant's execution target is the default for every run it
      // dispatches; a task that already picked an Oven of its own keeps it.
      const targeted = settingsWithAssistantTarget(task.settings, assistant?.execution)
      const runSettings = primary ? settingsWithAssistantModel(targeted, primary) : targeted
      return chatEngine.createAssistantRunThread({
        task,
        settings: runSettings,
        title: assistantRunTitle(Date.now()),
        automatic
      })
    },
    dispatch: (run, task, assistant) => {
      const chatEngine = state.chatEngine
      if (!chatEngine) {
        Logger.dev('Scheduled assistant run skipped   no chat engine', { threadId: task.id })
        return
      }
      const prompt = assistantRunPrompt(task, assistant?.name, assistant?.scheduleName)
      const runSettings = run.settings ?? task.settings
      if (!runSettings) {
        Logger.error('Assistant run has no bound settings', { taskId: task.id, runId: run.id })
        return
      }
      // The assistant's knowledge is NOT passed as prompt context: the engine composes
      // it into the run's system prompt from the assistant itself
      // (`assistantKnowledgeInstruction`), which the run thread carries through its
      // inherited `assistantId`, so it is restated every turn instead of being
      // appended to this message and kept in the harness transcript.
      return chatEngine.sendPrompt(
        run.projectId,
        run.id,
        runSettings,
        prompt,
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'internal',
        undefined,
        undefined,
        true
      )
    }
  })
  // Don, the orchestrator: the roster it chooses from, the thread a delegation
  // runs on, and the name the user asked to be called. Built here because this is
  // where the assistant directory, the chat engine and the config meet.
  {
    const chatEngine = state.chatEngine
    if (chatEngine && assistantManager) {
      const executor = createDonExecutor({
        replyInGroupChat: async (context, text) => {
          // The run thread is the caller. It belongs to the group either by
          // being the group itself or by the dispatch that started it, so the
          // initiator is the chat the message goes back to.
          const thread = await chatEngine.threadManager.getThread(
            context.projectId,
            context.threadId
          )
          if (!thread) return { posted: false, error: 'This conversation no longer exists' }
          const group = thread.groupParticipants?.length
            ? { projectId: thread.projectId, threadId: thread.id }
            : thread.dispatchOrigin?.initiatorThreadId
              ? {
                  projectId: thread.dispatchOrigin.initiatorProjectId,
                  threadId: thread.dispatchOrigin.initiatorThreadId
                }
              : null
          if (!group) {
            return { posted: false, error: 'This conversation was not started from a group chat' }
          }
          const groupThread = await chatEngine.threadManager.getThread(
            group.projectId,
            group.threadId
          )
          if (!groupThread || !isGroupThread(groupThread)) {
            return { posted: false, error: 'There is no group chat to reply in' }
          }
          const assistant = thread.assistantId
            ? await assistantManager.getAssistant(thread.assistantId)
            : null
          const author = assistant ? delegationAuthor(assistant) : thread.dispatchOrigin?.author
          if (!author) return { posted: false, error: 'This conversation has no speaker to name' }
          const speakingAuthor = {
            ...author,
            projectId: thread.projectId,
            threadId: thread.id
          }
          const id = `group-chat-reply-${thread.id}-${Date.now()}`
          const now = Date.now()
          await chatEngine.threadManager.upsertMessages(group.projectId, group.threadId, [
            {
              id,
              role: 'assistant',
              origin: 'assistant',
              visibility: 'conversation',
              author: speakingAuthor,
              parts: [{ type: 'text', id: `${id}-text`, messageID: id, text }],
              createdAt: now,
              completedAt: now
            }
          ])
          // The group may be open while this turn runs, and this write does not
          // pass through the turn lifecycle: push it like any other message.
          broadcastThreadMessagesChanged(group.projectId, group.threadId)
          // The group is where the reply landed, so the group's row is what says
          // an answer arrived; the run's own row carries no unread mark.
          const updated = await chatEngine.threadManager.markUnread(group.projectId, group.threadId)
          if (updated) broadcastThreadUpdate(updated)
          return { posted: true }
        },
        readUserName: async () => (await storage.getConfig()).userPreferredName ?? '',
        writeUserName: async (name) => {
          const config = await storage.getConfig()
          await storage.saveConfig({ ...config, userPreferredName: name })
          return name
        },
        // Hiring spans two owners: the assistant directory owns the row, the chat
        // engine owns the Getting started thread and the turn that writes it. The
        // model handed over is the one this conversation is already running on, so
        // the teammate can answer the first time it is opened.
        createAssistant: async (input, context) => {
          const requesting = await chatEngine.threadManager.getThread(
            context.projectId,
            context.threadId
          )
          // Hiring is the last resort, so the app holds the line the roster check
          // is meant to hold: a teammate the team already has is never hired
          // twice, and a model that skipped reading the roster is told where the
          // work actually goes instead of quietly growing a second one.
          const existing = (await assistantManager.listAssistants()).find(
            (candidate) =>
              !assistantIsBuiltin(candidate) &&
              candidate.name.trim().toLowerCase() === input.name.trim().toLowerCase()
          )
          if (existing) {
            throw new Error(
              `There is already an assistant called ${existing.name}. Dispatch the work to it instead of hiring a second one.`
            )
          }
          const selection = modelSelectionFromThreadSettings(requesting?.settings)
          const assistant = await assistantManager.createAssistant({
            name: input.name,
            description: input.purpose,
            // The teammate arrives complete. Don is the one that hires it, so Don
            // is the one that answers everything an interview would have asked:
            // the name, what it is for and how it works are all in the brief, and
            // the knowledge written from it is what makes the very next dispatched
            // run a real run instead of another setup pass.
            knowledge: recruitedAssistantKnowledge({
              name: input.name,
              purpose: input.purpose,
              ...(input.request ? { request: input.request } : {}),
              ...(input.instructions ? { instructions: input.instructions } : {})
            }),
            // A hire is not a schedule: the clock is agreed with the teammate
            // itself later, from its own panel.
            agents: withDefaultAssistantPrimary({ fallbacks: [] }, selection),
            scheduled: false
          })
          broadcastAssistantsChanged(await assistantManager.listAssistants())
          if (!requesting?.settings) {
            throw new Error('This conversation has no model to give the new assistant')
          }
          const thread = await chatEngine.openRecruitedAssistantConversation({
            assistant,
            purpose: input.purpose,
            ...(input.request ? { request: input.request } : {}),
            settings: requesting.settings,
            // The hire belongs to the conversation that asked for it: everything
            // the new teammate needs to say reaches Don's thread under that
            // teammate's name, and nothing interrupts the user from a thread they
            // never opened.
            initiator: { projectId: context.projectId, threadId: context.threadId }
          })
          return {
            assistantId: assistant.id,
            name: assistant.name,
            threadId: thread.id
          }
        },
        // The question a teammate's run is blocked on is settled here, in Don's
        // own turn, so the person who asked for the work is not handed a decision
        // about work they never started by hand.
        answerTeammateQuestion: (input, context) =>
          answerTeammateQuestion(chatEngine, input, context)
      })
      const delegations = new DonDelegations()
      chatEngine.attachDonRuntime({
        executor,
        delegations,
        resolveAuthor: async (assistantId) => {
          const assistant = await assistantManager.getAssistant(assistantId)
          return assistant ? delegationAuthor(assistant) : null
        }
      })
      // A question one of Don's children is blocked on wakes Don once, which is what
      // makes the orchestrator answer its team instead of turning every runtime
      // question into the user's decision.
      chatEngine.attachDelegatedQuestionHandler((pending) => {
        void routeTeammateQuestion(chatEngine, pending)
      })
      // The orchestration tools dispatch to a project or to one of these
      // assistants. Handing them the directory here is what makes an assistant
      // handoff a group reply instead of a prompt steered back into the chat.
      chatEngine.attachOrchestrationAssistantDirectory({
        list: () => assistantManager.listAssistants(),
        get: (assistantId) => assistantManager.getAssistant(assistantId),
        rememberDelegation: (delegation) => delegations.remember(delegation)
      })
    }
  }
  state.assistantScheduler.attachChangeListener(() => {
    broadcastMissedRunsChanged(state.assistantScheduler?.listMissedRuns() ?? [])
    broadcastBackgroundRunsChanged(state.assistantScheduler?.listBackgroundRuns() ?? [])
    broadcastSkippedRunsChanged(state.assistantScheduler?.listSkippedRuns() ?? [])
    state.backgroundLifecycle?.refreshTrayState()
  })
  // Background wake: the machine is held awake inside the lead window before a
  // due scheduled run, capped so a mis-scheduled task cannot pin it. The next
  // due moment is read lazily from the scheduler, so a change is never cached.
  state.powerWakeService.attachScheduledRunSource(async () => {
    const due = await state.assistantScheduler?.nextDueAt(Date.now())
    return due ?? null
  })
  try {
    const backgroundConfig = await storage.getConfig()
    state.powerWakeService.setBackgroundPolicy({
      // The lifecycle is the authority: it also knows whether this launch opted
      // out of background work, which no config value can express.
      enabled:
        state.backgroundLifecycle?.backgroundEnabled ?? backgroundConfig.backgroundMode !== 'off',
      wakeLeadMs: state.backgroundLifecycle?.wakeLeadMs ?? backgroundConfig.backgroundWakeLeadMs,
      maxHoldMs: backgroundConfig.maxBackgroundWakeHoldMs
    })
  } catch (error) {
    Logger.error('Background wake policy could not be applied', error)
  }
  // Scheduled assistant runs fall over to the assistant's next model when the
  // current one fails, instead of waiting out the failed provider's reset.
  state.chatEngine.attachAssistantAgentsResolver(async (task) =>
    state.assistantManager?.resolveTaskAgents(task)
  )
  // A settled turn on an assistant task is reported to the assistant scheduler,
  // which knows whether it dispatched a run on that task and stamps the last
  // successful run once the run's turn actually completes.
  state.chatEngine.attachAssistantRunSettledRecorder(async (threadId, status) => {
    await state.assistantScheduler?.settleRun(threadId, status)
    // A settled run's outcome now belongs in the "While you were away" list.
    broadcastBackgroundRunsChanged(state.assistantScheduler?.listBackgroundRuns() ?? [])
  })
  // Speech is an optional capability, and its resources are the first bundled
  // assets a misresolved resources root breaks. A failure here must degrade
  // dictation only: throwing past this point would abort the rest of the graph,
  // leaving every feature channel (file reads included) unregistered.
  const speechResourcesRoot = appResourcesRoot()
  const speechIsPackaged = isShippedBuild()
  const speechWorkerPath = (worker: string): string =>
    speechIsPackaged
      ? join(speechResourcesRoot, 'speech', worker)
      : join(speechResourcesRoot, 'speech/runtime/darwin-arm64', worker)
  // Speech and intent search are the two optional engines this boot warms.
  // Each reads its own catalog and its own index out of its own folder and
  // neither needs the other's result, so they initialize as one two-slot pool
  // instead of two serial waits. Two is the ceiling on purpose: a low-end
  // machine gains a whole engine's warm-up, and the pair never becomes a burst
  // of workers on the same disk. Both are already non-fatal, so a failure still
  // degrades only the capability it belongs to.
  const speechStartup = (async (): Promise<void> => {
    try {
      const speechService = new SpeechService(
        {
          catalogPath: join(speechResourcesRoot, 'speech/model-catalog.json'),
          mlxWorkerPath: speechWorkerPath('mlx-worker'),
          coremlWorkerPath: speechWorkerPath('coreml-worker'),
          nativeCaptureWorkerPath: speechWorkerPath('speech-capture-worker')
        },
        undefined,
        (input) => state.chatEngine!.cleanupSpeechTranscript(input),
        (input) => state.chatEngine!.transcribeSpeechAudio(input),
        (input) => state.chatEngine!.learnSpeechLessons(input),
        (pid, command, cwd) =>
          state.chatEngine!.trackPtyProcess(undefined, undefined, undefined, pid, command, cwd)
      )
      // The capture gate needs the audio-to-LLM setting to know whether the user
      // has a mic at all, so the recorder is never primed behind a hidden mic.
      speechService.setDictationSettingSource(async () => {
        const current = await storage.getConfig()
        return current.sound.voiceRecordingEnabled
      })
      await speechService.initialize()
      state.speechService = speechService
      state.unregisterSpeechIpc = registerSpeechIpc(
        speechService,
        () => state.mainWindow?.webContents ?? null
      )
      // Initialize the auto-evict timers from persisted sound settings. This
      // has to happen here rather than at the boot's own step: the service is
      // published later now, so reading the options outside would apply them
      // while `state.speechService` was still empty and drop them silently.
      const speechConfig = await storage.getConfig()
      speechService.updateUnloadOptions({
        asr: speechConfig.sound.asrUnload,
        cleanup: speechConfig.sound.cleanupUnload,
        tts: speechConfig.sound.ttsUnload
      })
    } catch (error) {
      state.speechService = null
      Logger.error('Speech services unavailable; dictation stays disabled', error)
    }
  })()
  // A recording still being produced, and a transcript the model has not
  // answered yet, are lost by a restart, so dictation holds an unattended
  // install back exactly like a working thread. Read from the speech service's
  // own capture and job state, which is the same state its progress events
  // report, so nothing has to be sent over for the gate to know. The closure
  // reads the service when the gate asks, so it is correct even though the
  // service is published by the pool above.
  state.updaterService?.setDictationActivitySource({
    activity: () => state.speechService?.dictationActivity() ?? { recording: 0, transcribing: 0 }
  })
  // The one idle window the local AI registry unloads every local server on.
  // This is not speech's setting, so it stays on the boot's own thread.
  try {
    const cfg = await storage.getConfig()
    sharedLocalAiRuntimeRegistry().setUnloadOption(cfg.llamaCppUnload)
  } catch {
    // defaults already applied
  }
  // Intent search draws the same discovered/downloaded binary through the local
  // AI runtime registry as speech, which owns the process, its idle window, and
  // its journal entry.
  const searchService = new SearchService(database, {
    subscribeCorpus: subscribeThreadCorpus,
    summarizeThread: (input) => state.chatEngine!.summarizeSearchThread(input),
    llamaServerPath: () => getLlamaServerBinary(),
    runtimeBuild: () => sharedLlamaRuntimeService().selectedBuild()
  })
  state.searchService = searchService
  // A runtime that will not start disables semantic search and nothing else:
  // this used to abort the whole feature boot, which left every feature channel
  // registered only because readiness was announced too early to notice. It is
  // an optional engine, so it degrades like speech does.
  const searchStartup = (async (): Promise<void> => {
    try {
      await searchService.initialize()
      state.unregisterSearchIpc = registerSearchSettingsIpc(
        searchService,
        () => state.mainWindow?.webContents ?? null
      )
    } catch (error) {
      Logger.error('Semantic search unavailable; intent ranking stays disabled', error)
    }
  })()
  // Both engines are awaited once, immediately before the IPC graph that hands
  // them to the renderer, so the design, media, video and browser wiring built
  // in between runs while they warm instead of after them.
  const enginesReady = Promise.all([speechStartup, searchStartup])
  state.prototypePreviewService = new PrototypePreviewService()
  try {
    const startupConfig = await storage.getConfig()
    state.prototypePreviewService.setCdnPolicy(prototypeCdnPolicyFromConfig(startupConfig))
  } catch {
    // The strict policy stands until the config can be read.
  }
  await loadProjectWorkRoots(database)
  state.directoryPreviewService = new DirectoryPreviewService()
  state.artifactPreviewService = new ArtifactPreviewService()
  // The in-app browser only navigates http(s), and a chat's own folder has no
  // server, so a page a chat wrote had no URL to open. The same loopback preview
  // server design and video already use now also serves a conversation's mount
  // root, which is what makes `preview` on cio:browser work in a chat.
  state.browserService?.attachWorkspacePreview({
    resolveMountRoot: (projectId, scopeBucketId, threadId) =>
      projectFilesService.resolveMountRoot(projectId, scopeBucketId, threadId),
    openPreview: (root) => state.directoryPreviewService!.open(root)
  })
  state.chatEngine.setPrototypePreviewRegistrar(
    (previewSlug, canonicalRoot) =>
      state.prototypePreviewService?.register(previewSlug, canonicalRoot) ?? Promise.resolve()
  )
  void (async () => {
    const projects = await projectManager.listProjects()
    let registered = 0
    for (const project of projects) {
      if (project.source !== 'local' || !project.path) continue
      registered += (await state.prototypePreviewService?.registerProject(project.path)) ?? 0
    }
    Logger.dev('Prototype preview registrations restored', { registered })
  })().catch((error) => Logger.error('Prototype preview registration recovery failed:', error))
  const { resolvePrototypePreviewOrigin } = await import('../prototypes/prototype-preview-origin')
  const previewOrigin = resolvePrototypePreviewOrigin(process.env, {
    development: !context.isProduction,
    bakedOrigin: __CODEINOVEN_PROTOTYPE_PREVIEW_ORIGIN__
  })
  ipcMain.removeHandler('prototypePreview:getOrigin')
  ipcMain.handle('prototypePreview:getOrigin', async () => {
    if (previewOrigin.origin || previewOrigin.source !== 'missing' || context.isProduction) {
      return previewOrigin.origin
    }
    const service = state.prototypePreviewService
    if (!service) return null
    const port = await service.start()
    return resolvePrototypePreviewOrigin(process.env, {
      development: true,
      bakedOrigin: __CODEINOVEN_PROTOTYPE_PREVIEW_ORIGIN__,
      allocatedPort: port
    }).origin
  })
  // The browser is window-bound: it owns the WebContentsViews the window's stage
  // hosts. It is created by `attachBrowserToWindow` for the current window and
  // again for every window opened after the first one was destroyed, so a
  // reopen after parking gets exactly the same wiring as the first launch.
  // Nothing to do here when there is no window (a headless background launch);
  // the design capability reads it lazily and degrades when it is absent.
  // The design capability's `preview` operation composes the two services above:
  // the loopback static host that serves a folder and the thread's browser tab
  // that shows it. Serving must keep working with no window to host a tab, so the
  // browser is read lazily and a missing one degrades to a URL in the reply.
  //
  // The design service is the durable side of the same thing: it owns what the
  // app knows about a thread's authored work (which folder, and how to get back
  // to it after a restart) and serves the coordinator's open and thumbnail
  // actions. Both capabilities record every preview through it, so the user's
  // design or composition is not lost when the window that showed it closes.
  // Ten modules build the design, media, video and display surfaces below.
  // Their construction is ordered; their module loads are not, so the loads run
  // as one batch instead of ten awaited chunk reads threaded through the
  // graph. The batch is a fixed ten, so it adds no fan-out risk.
  const [
    { DesignService },
    { ScreenBoardService },
    { createDesignPreviewExecutor },
    { createDesignMediaExecutor },
    { createVideoPreviewExecutor },
    { VideoStudioService },
    { registerDisplayIpc },
    { createVideoCaptureExecutor }
  ] = await Promise.all([
    import('../design/design-service'),
    import('../design/screen-board-service'),
    import('../preview/design-preview-executor'),
    import('../design/design-media-executor'),
    import('../video/video-preview-executor'),
    import('../video/video-studio-service'),
    import('../display/display-ipc'),
    import('../video/video-capture-executor')
  ])
  // One announcement, so a saved composition edit and a design restore reach an
  // open history pane the same way.
  const announceHistoryChanged = (projectId: string, directory: string): void => {
    for (const window of BrowserWindow.getAllWindows())
      sendToRenderer(window.webContents, 'design:historyChanged', projectId, directory)
  }
  const announceWorkGroups = (
    projectId: string,
    kind: 'design' | 'video',
    updatedAt: number
  ): void => {
    for (const window of BrowserWindow.getAllWindows())
      sendToRenderer(window.webContents, 'design:workGroupsChanged', projectId, kind, updatedAt)
  }
  // How one design's screens are grouped and ordered, plus the cards/list reading
  // every design board shares. Kept beside the design service because it is about
  // the same folders, and announced so two windows never disagree about the
  // arrangement the user made.
  const screenBoards = new ScreenBoardService({
    storage,
    onChanged: (projectId, directory, updatedAt) => {
      for (const window of BrowserWindow.getAllWindows())
        sendToRenderer(
          window.webContents,
          'design:screenBoardChanged',
          projectId,
          directory,
          updatedAt
        )
    }
  })
  const designService = new DesignService({
    database,
    onHistoryChanged: announceHistoryChanged,
    onWorkRelocated: (projectId, moves) => {
      for (const window of BrowserWindow.getAllWindows())
        sendToRenderer(window.webContents, 'design:relocated', projectId, moves)
    },
    // The grouping is a shared record rather than one window's preference, so the
    // board in every window hears about a drop, a rename or a fold as it happens.
    onWorkGroupsChanged: announceWorkGroups,
    // A deleted folder leaves every listing that named it, so the removal reaches
    // the other windows the same way a move does.
    onWorkDeleted: (projectId, kind, directory) => {
      for (const window of BrowserWindow.getAllWindows())
        sendToRenderer(window.webContents, 'design:workDeleted', projectId, kind, directory)
    },
    // The agent can open a design or video session by previewing into a work
    // root with no tag, so the row's authored-work markers have to reach the
    // renderer the same way the tag path's write does, in real time.
    onThreadKindChanged: (projectId, threadId, kind, kinds) =>
      broadcastThreadAuthoredWorkUpdated(projectId, threadId, kind, kinds),
    screenBoards,
    previews: state.directoryPreviewService,
    browser: () => state.browserService
  })
  state.designService = designService
  designService.registerIpc()
  void designService.reconcileHistory()
  ipcMain.handle('design:screenBoard', (_event, projectId, directory) =>
    screenBoards.state(projectId, directory)
  )
  ipcMain.handle('design:screenBoardView', (_event, view) => screenBoards.setView(view))
  ipcMain.handle('design:screenBoardSort', (_event, projectId, directory, order) =>
    screenBoards.setOrder(projectId, directory, order)
  )
  ipcMain.handle('design:screenBoardCreateGroup', (_event, projectId, directory, name) =>
    screenBoards.createGroup(projectId, directory, name)
  )
  ipcMain.handle('design:screenBoardRenameGroup', (_event, projectId, directory, groupId, name) =>
    screenBoards.renameGroup(projectId, directory, groupId, name)
  )
  ipcMain.handle('design:screenBoardRemoveGroup', (_event, projectId, directory, groupId) =>
    screenBoards.removeGroup(projectId, directory, groupId)
  )
  ipcMain.handle('design:screenBoardReorderGroups', (_event, projectId, directory, groupIds) =>
    screenBoards.reorderGroups(projectId, directory, groupIds)
  )
  ipcMain.handle(
    'design:screenBoardCollapseGroup',
    (_event, projectId, directory, groupId, collapsed) =>
      screenBoards.setCollapsed(projectId, directory, groupId, collapsed)
  )
  ipcMain.handle('design:screenBoardPlace', (_event, projectId, directory, groupId, entries) =>
    screenBoards.place(projectId, directory, groupId, entries)
  )
  // A tab is recognised from the page it is showing rather than from a record of who
  // opened it, so a design the agent opened itself and a tab the renderer restored
  // after a restart are designs too, and a tab that navigated away stops being one.
  // The same recognition arms a composition's playback transport, which is why it
  // answers with the folder, its kind and, for a composition, its timeline. The
  // wiring is captured once and applied to every window's browser below.
  state.attachBrowserToWindow = (window) =>
    attachBrowserService({ state, storage, database, designService }, window)
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    await state.attachBrowserToWindow(state.mainWindow)
  }
  state.chatEngine.setDesignPreviewExecutor(
    createDesignPreviewExecutor({
      previews: state.directoryPreviewService,
      database,
      checkpoint: (projectId, threadId, input) =>
        designService.checkpoint(projectId, threadId, input, 'design'),
      history: (projectId, threadId, input) =>
        designService.historyCapability(projectId, threadId, input),
      restore: (projectId, threadId, input) =>
        designService.restoreCapability(projectId, threadId, input),
      browser: () => state.browserService,
      record: (input) => designService.recordPreview(input),
      announceWorkGroups
    })
  )
  // Generation services answer with a link and those links expire, so the design
  // capability can bring a generated image, video or sound file into the project
  // as a file the design references by relative path.
  state.chatEngine.setDesignMediaExecutor(createDesignMediaExecutor({ database }))
  // The video capability composes the same two services: the loopback static
  // host that serves a composition folder and the thread's browser tab that
  // shows it. `capture` adds the frame render and the screenshot on top of the
  // same serve-and-show path, so the two operations cannot drift.
  const videoStudio = new VideoStudioService({
    database,
    previews: state.directoryPreviewService,
    speech: () => state.speechService,
    config: () => storage.getConfig(),
    onChanged: announceHistoryChanged,
    resolveImportPath: async (path) => {
      if (!state.appfileScopedPathResolver) throw new Error('File selection is not ready')
      return state.appfileScopedPathResolver(path)
    },
    captureHistory: async (projectId, threadId, directory, cause) => {
      await designService.historyState(projectId, threadId, directory, cause)
    }
  })
  videoStudio.registerIpc()
  // The display panel is not part of a launch: its rail item appears only after an
  // agent starts or attaches to a display target, and its capture modules load on
  // the first frame someone asks for. What is registered here is the thin IPC
  // boundary plus the presence watch that decides when the panel exists at all.
  registerDisplayIpc({ window: () => state.mainWindow })
  state.chatEngine.setVideoPreviewExecutor(
    createVideoPreviewExecutor({
      studio: videoStudio.execute,
      previews: state.directoryPreviewService,
      database,
      checkpoint: (projectId, threadId, input) =>
        designService.checkpoint(projectId, threadId, input, 'video'),
      history: (projectId, threadId, input) =>
        designService.historyCapability(projectId, threadId, input),
      restore: (projectId, threadId, input) =>
        designService.restoreCapability(projectId, threadId, input),
      browser: () => state.browserService,
      record: (input) => designService.recordPreview(input)
    })
  )
  state.chatEngine.setVideoCaptureExecutor(
    createVideoCaptureExecutor({
      previews: state.directoryPreviewService,
      database,
      browser: () => state.browserService
    })
  )
  // A previewed folder refreshes itself: the preview server reports a batched
  // change for the directory it serves, and the tab showing that origin reloads.
  // The browser is read lazily because it exists only while the app has a window,
  // and a missing one simply means there is no tab to refresh.
  state.directoryPreviewService.setChangeListener(({ url }) =>
    state.browserService?.reloadPreviewOrigin(url)
  )
  // Keep the device awake while a scheduled auto-retry is due within the wake
  // window, so a usage-limit reset fires even when the user is away.
  state.powerWakeService.attachRetryScheduler(state.retryScheduler)
  state.retryScheduler.attachChangeListener(() => {
    state.powerWakeService?.onRetryScheduleChanged()
    // A tracked provider issue (and the retry that clears it) is the durable
    // half of the thread's error card, which the icon mirrors.
    state.backgroundLifecycle?.requestTrayRefresh()
  })
  // The engine counts the working sessions but cannot name them; the shared
  // report is what the close gate lists too, so an install prompt and a quit
  // prompt describe the same work the same way.
  state.updaterService?.setChatEngine(state.chatEngine, () =>
    getActiveThreadProjects(database, () => state.chatEngine?.threadsWithBackgroundWork() ?? [])
  )
  // Reap any harness processes orphaned by an unclean previous run before the
  // first session can spawn fresh servers, so leftover dev servers/ports are
  // reclaimed without ever touching a harness the user runs outside the app.
  try {
    const reaped = await state.chatEngine.reapOrphanProcesses()
    if (reaped.killed.length > 0 || reaped.skipped.length > 0) {
      Logger.info('Reaped orphaned harness processes from an unclean shutdown', {
        killed: reaped.killed,
        skipped: reaped.skipped
      })
    }
  } catch (error) {
    Logger.error('Orphaned harness process reaping failed at startup:', error)
  }
  // Both engines have settled by now (each swallows its own failure), so this
  // cannot throw and cannot delay the IPC graph beyond its slowest engine.
  await enginesReady
  registerIpcHandlers(storage, database, state.updaterService ?? undefined, state.chatEngine, {
    searchService: state.searchService ?? undefined,
    projectManager,
    projectFilesService,
    browser: () => state.browserService,
    designService: () => state.designService,
    vault,
    githubAuthService,
    skillUpdates: skillUpdateService,
    directoryPreviewService: state.directoryPreviewService,
    artifactPreviewService: state.artifactPreviewService ?? undefined,
    prototypePreviewService: state.prototypePreviewService ?? undefined,
    powerWakeService: state.powerWakeService,
    backgroundLifecycle: state.backgroundLifecycle ?? undefined,
    retryScheduler: state.retryScheduler,
    connectivity: state.connectivity ?? undefined,
    heartbeatScheduler: state.heartbeatScheduler,
    assistantManager: state.assistantManager ?? undefined,
    assistantScheduler: state.assistantScheduler ?? undefined,
    cancelThreadFollowUps: (threadId) => {
      state.followUpService?.cancelForThread(threadId)
    },
    cioCleanup: state.cioCleanup ?? undefined,
    autoAnswerStore: state.autoAnswerStore ?? undefined,
    harnessManifestService: state.harnessManifestService,
    worktreeService: scopeWorktreeService,
    threadCreation: context.threadCreation,
    threadDeletion: context.threadDeletion,
    hydrationHandlersRegistered: true,
    speechService: state.speechService ?? undefined,
    utilityFootprint,
    onScopedPathResolver: (resolve) => {
      // Published here so the `appfile://` preview protocol authorizes a path
      // exactly the way privileged IPC does, against the same grants, and the
      // gate releases any preview that was waiting on it.
      state.appfileScopedPathResolver = resolve
      scopedPathResolverGate.publish(resolve)
    }
  })
  state.chatEngine.register()
  state.harnessManifestService.register()
  state.chatEngine.attachRetryScheduler(state.retryScheduler)
  // A connection wait resumes the moment connectivity is verified back, not
  // when the renderer happens to announce a link. Registering the source here
  // is what turns a reconnection into the batch of resumes the parked threads
  // were promised.
  if (state.connectivity) state.chatEngine.attachConnectivity(state.connectivity)
  // Registered before `featuresReady`: a window hydrates the cross-instance turn
  // notice as soon as it mounts, and its invoke must not race the handler.
  state.foreignRuns = new ForeignRunService(database)
  state.foreignRuns.registerIpc()
  state.foreignRuns.start()
  // The cross-instance stream bus: it serves this process and dials its live
  // peers so a sibling window renders the same run this one renders. It arms its
  // listener only while the registry proves another instance is running.
  instanceEventBus.start()
  // The region-screenshot chord is claimed system-wide, so this process may hold
  // it while the user is working in a sibling. Routing makes the capture follow
  // the window the user is in, and answering a sibling's request is the other
  // half of that: it is installed with the bus that carries the requests.
  installScreenshotRouting()
  // Shared rows and transcripts a sibling writes into: the writer announces the
  // threads it touched, and this instance re-reads and pushes them.
  state.crossInstanceThreads = new CrossInstanceThreadService(database)
  state.crossInstanceThreads.start()
  state.threadTransfer = new ThreadTransferService(state.chatEngine, {
    // One mutex, shared through the config root database, so two instances cannot
    // both claim the same thread's transfer.
    locks: new ThreadTransferLock(database)
  })
  state.threadTransfer.registerIpc()
  state.threadTransfer.start()
  // A probe launched with CODEINOVEN_PROBE_CONTROL can start and move a turn
  // from here, because the composer cannot be driven by synthetic input and the
  // hand-off is exactly the thing that has to be exercised across two instances.
  // A normal launch never arms it.
  if (state.threadTransfer) {
    installProbeControl({ chatEngine: state.chatEngine, threadTransfer: state.threadTransfer })
  }
  // Custom vendor artwork is read by every `VendorIcon` the first frame mounts,
  // and the renderer only invokes feature channels once `app:featuresReady` has
  // fired. Register it ahead of that signal so the gate is truthful: registering
  // it from the deferred provider block below announced readiness too early and
  // the renderer reported `No handler registered for 'customVendors:listIcons'`.
  {
    const { registerCustomVendorIpc } = await import('../providers/custom-vendor-ipc')
    registerCustomVendorIpc(storage)
  }
  // The armed set of thread wakes, readable before the scheduler that owns it is
  // built: a row badge asks once, then follows `followUps:changed`.
  {
    const { registerFollowUpHandlers } = await import('../follow-ups/follow-up-ipc')
    registerFollowUpHandlers(() => state.followUpService)
  }
  await (async () => {
    const [
      { ProviderConnectionService },
      { OpenCodeV2Service },
      { HarnessUpdateService },
      { HarnessInstallService },
      { HarnessAutoUpdateService },
      { NotificationService }
    ] = await Promise.all([
      import('../providers/provider-connection'),
      import('../opencode-v2/opencode-v2-service'),
      import('../agents/harness-update-service'),
      import('../agents/harness-install-service'),
      import('../agents/harness-auto-update-service'),
      import('../notifications/notification-service')
    ])

    // Project-owned ENV secrets: the manifests, the nearest-wins resolver, and the
    // IPC the Secrets page edits them through. Built before the terminal service,
    // because every process the app starts for a project resolves its environment
    // here, and a terminal must open whether or not the vault can answer.
    const [
      { ProjectEnvStore },
      { ProjectEnvService },
      { registerProjectEnvIpc },
      { registerAgentSecretsIpc },
      { projectEnvTerminalHook },
      { resolveCommandEnvironment }
    ] = await Promise.all([
      import('../secrets/project-env-store'),
      import('../secrets/project-env-service'),
      import('../secrets/project-env-ipc'),
      import('../secrets/agent-secrets-ipc'),
      import('../secrets/project-env-terminal-hook'),
      import('../secrets/project-env-command')
    ])
    const projectEnvService = new ProjectEnvService({
      store: new ProjectEnvStore(storage),
      secrets: vault,
      resolveProjectPath: async (projectId) => {
        const project = await projectManager.getProject(projectId)
        return project?.source === 'local' && project.path ? project.path : null
      }
    })
    registerProjectEnvIpc(projectEnvService)
    // Secrets a thread collected through a `cio_ask_secret` card live in the same
    // vault as project env values, but their refs sit in a per-thread registry.
    // This boundary lists them for the Secrets page and lets their owner roll or
    // remove one; capability-bound ones are managed under Utilities.
    const agentSecretThreads = new ThreadRepo(database)
    const agentSecretProjects = new ProjectRepo(database)
    registerAgentSecretsIpc(() => state.chatEngine?.state.agentSecrets ?? null, {
      describeThread: async (threadId) => {
        const thread = await agentSecretThreads.getViaWorker(threadId).catch(() => null)
        if (!thread) return null
        const project = await agentSecretProjects.getViaWorker(thread.projectId).catch(() => null)
        return {
          ...(thread.title ? { threadTitle: thread.title } : {}),
          projectId: thread.projectId,
          ...(project?.name ? { projectName: project.name } : {})
        }
      }
    })
    // An agent's shell starts at the project root and moves into packages the way
    // an action script does, so it sees the root env and then every group's env,
    // deeper groups last so the nearest value wins.
    state.chatEngine?.state.agentSecrets.setProjectEnvironmentSource(
      async ({ projectId, threadId, projectPath, cwd, command, withholdRuled }) => {
        // A command the agent is about to run is described before it starts, so it
        // gets the same directory-aware, rule-aware values a terminal line or an
        // action script gets. The turn-start environment has no command yet and
        // lives in a process the agent can read for the whole turn, so it carries
        // only files no rule limits: a ruled value never sits in a session.
        if (command) {
          // No `directory` here: the command's own cwd is the directory it runs
          // in, so a shell that is already inside a package resolves that
          // package's env file even when the command spells no `cd`.
          return resolveCommandEnvironment(projectEnvService, {
            projectId,
            threadId,
            cwd: cwd ?? projectPath,
            command,
            ...(withholdRuled ? { withholdRuled } : {})
          })
        }
        const groups = [
          ...new Set((await projectEnvService.listProjectEnv(projectId)).map((file) => file.group))
        ].sort((left, right) => left.split('/').length - right.split('/').length)
        let environment: Record<string, string> = {}
        for (const directory of ['', ...groups.filter((group) => group !== '')]) {
          const resolved = await projectEnvService.agentSessionEnvironment({
            projectId,
            threadId,
            cwd: projectPath,
            directory
          })
          environment = { ...environment, ...resolved.environment }
        }
        return environment
      }
    )

    // `node-pty` is the only compiled native module in this graph, and it is
    // built on whichever machine packages the app. A build whose binary will not
    // load (a glibc floor newer than the user's distribution, a missing arch, an
    // ABI mismatch) used to abort this entire block, so terminals took
    // providers, utilities, notifications and every other feature down with
    // them. Importing it on its own keeps that failure where it belongs.
    // The parser bytes a packaged renderer cannot fetch for itself: registered
    // either way, because a terminal that cannot reach it is a terminal that
    // cannot start.
    const { registerTerminalWasmIpc } = await import('../system/terminal-wasm')
    registerTerminalWasmIpc()
    let ptyModule: typeof import('../system/pty-service') | null = null
    try {
      ptyModule = await import('../system/pty-service')
    } catch (error) {
      const { registerUnavailablePtyHandlers } = await import('../system/pty-unavailable')
      registerUnavailablePtyHandlers(error instanceof Error ? error.message : String(error))
      Logger.error(
        'Terminal support could not start; every other feature continues',
        error instanceof Error ? (error.stack ?? error.message) : String(error)
      )
    }

    const { ovenTerminalLaunch, ovenShellLaunch } = await import('../ovens/oven-terminal')
    if (state.quitCleanupStarted) throw new Error('Feature startup was cancelled during shutdown')
    state.ptyService = ptyModule
      ? new ptyModule.PtyService(
          storage,
          database,
          scopeRootResolver,
          (process) => {
            state.chatEngine?.trackPtyProcess(
              process.scopeId,
              process.projectId,
              process.threadId,
              process.pid,
              process.command,
              process.cwd
            )
          },
          (projectId, projectPath) => {
            // User typed in a project terminal   open a user-activity window so
            // their shell-driven edits are excluded from concurrent agent turns.
            state.chatEngine?.recordUserTerminalInput(projectId, projectPath)
          },
          ovenTerminalLaunch(storage, vault, database, context.threadCreation),
          ovenShellLaunch(storage, vault),
          async ({ projectId, threadId, cwd, directory, script }) => {
            // An action is one launch whose command is known before it runs, so it
            // gets the same directory-aware, rule-aware values the agent's own
            // commands get.
            if (script) {
              // An explicit directory still wins, but an action that starts where
              // its shell already is must resolve that directory instead of
              // falling back to the project root.
              return resolveCommandEnvironment(projectEnvService, {
                projectId,
                threadId,
                cwd,
                ...(directory ? { directory } : {}),
                command: script,
                ruleMatch: 'any'
              })
            }
            const resolved = await projectEnvService.environmentForLaunch({
              projectId,
              threadId,
              cwd,
              directory
            })
            return resolved.environment
          },
          projectEnvTerminalHook({
            service: projectEnvService,
            resolveProjectPath: async (projectId) => {
              const project = await projectManager.getProject(projectId)
              return project?.source === 'local' && project.path ? project.path : null
            }
          })
        )
      : null
    // A probe that changes a harness's install state (new install, version
    // bump) invalidates cached provider catalogs so the model picker reflects
    // it, and rebuilds the `opencode` driver when the detected line changed.
    state.providerConnection = new ProviderConnectionService(() => {
      void state.chatEngine?.invalidateProviderCatalogs()
      state.chatEngine?.refreshOpenCodeHarness()
    })
    // ACP agents are the user's own records: their list has to be in memory
    // before the first harness probe and before the model picker asks for a
    // catalog, because neither reads the harness registry for them. The drivers
    // are then built from that list, once it has actually loaded: the chat
    // engine is wired earlier in startup, when the store is still empty, so a
    // boot with existing agents would otherwise have no ACP driver at all and
    // publish no models for them.
    void acpAgentStore(storage)
      .list()
      .then(() => state.chatEngine?.refreshAcpHarnesses())
      .catch(() => undefined)
    state.openCodeV2Service = new OpenCodeV2Service()
    state.harnessUpdateService = new HarnessUpdateService(state.providerConnection)
    state.harnessAutoUpdateService = new HarnessAutoUpdateService(storage)
    state.harnessInstallService = new HarnessInstallService(state.providerConnection)
    state.notificationService = new NotificationService(storage, database, context.onThreadClicked)

    // A live terminal no longer gates the update install: only working threads
    // and running browser downloads may hold it back, so a shell the user left
    // open never postpones an update. The shutdown pipeline still destroys the
    // pty sessions on quit.
    //
    // A pid the task manager ends can be a terminal's own shell. The PTY
    // service announces that stop so the renderer does not respawn it as a
    // crash, which is the difference between a kill that holds and a shell that
    // is back a moment later.
    state.chatEngine?.setPtyStopAnnouncer(
      (pid) => state.ptyService?.announceStopForPid(pid) ?? false
    )
    state.ptyService?.register()
    state.providerConnection.register()
    state.openCodeV2Service.register()
    state.harnessUpdateService.register()
    state.harnessAutoUpdateService.register()
    state.harnessInstallService.register()

    // One TypeSafe (Jev) capability for the whole app. The key is discovered
    // from however the user already configured it (this device's Settings, the
    // launch environment, a utility credential, or a secret set inside a
    // thread), and every caller goes through one service, so an exhausted
    // balance or a revoked key can only ever cost a fallback.
    const [
      { TypesafeDecisionService },
      { TypesafeKeyResolver },
      { TypesafeAuditLog },
      { UtilityRegistryService },
      { AgentSecretService }
    ] = await Promise.all([
      import('../typesafe/typesafe-decision-service'),
      import('../typesafe/typesafe-key-resolver'),
      import('../typesafe/typesafe-audit'),
      import('../utilities/utility-registry-service'),
      import('../utilities/agent-secret-service')
    ])
    const typesafeRegistry = new UtilityRegistryService(storage)
    const typesafe = new TypesafeDecisionService(
      new TypesafeKeyResolver(
        vault,
        typesafeRegistry,
        new AgentSecretService(vault, typesafeRegistry, storage)
      ),
      new TypesafeAuditLog(storage)
    )
    // The same instance the Settings card talks to is the one the engine asks for
    // judgements, so a key stored, cleared or checked there applies to the
    // auxiliary decisions already in flight without anything being restarted.
    state.chatEngine?.attachTypesafeDecisionService(typesafe)

    // Seven registration modules, one batch: they are all loaded here and
    // called just below, and none of them depends on another having been
    // imported first.
    const [
      { registerProviderAccountIpc },
      { registerBaseUrlProviderIpc },
      { registerLocalAiIpc },
      { registerUtilityIpc },
      { registerTypesafeIpc },
      { registerAcpAgentIpc }
    ] = await Promise.all([
      import('../ipc/provider-account-ipc'),
      import('../providers/base-url-provider-ipc'),
      import('../local-ai/local-ai-ipc'),
      import('../ipc/utility-ipc'),
      import('../ipc/typesafe-ipc'),
      import('../providers/acp-agent-ipc')
    ])
    registerProviderAccountIpc(
      storage,
      undefined,
      (accountId) => state.chatEngine!.removeHarnessAccount(accountId),
      // A provider that was just connected (or hidden, switched out or removed)
      // changed the harness's catalog. It is invalidated here, at the moment the
      // save lands, so the provider and its models are already in the cache the
      // next time any model picker opens.
      () => state.chatEngine?.invalidateProviderCatalogs()
    )
    registerAcpAgentIpc(storage, {
      onAgentsChanged: async () => {
        // Only the cheap derivations are awaited: the drivers have to exist
        // before the answer returns so the picker and the next turn see the
        // agent. A probe pass spawns one process per harness and used to hold
        // the save response for seconds, which is what made Save look stuck.
        await state.chatEngine?.refreshAcpHarnesses()
        await state.chatEngine?.invalidateProviderCatalogs()
        void state.providerConnection?.checkAll(true).catch(() => undefined)
      },
      onAgentSignedIn: async (harnessId) => {
        // The agent process that served catalogs and turns predates the new
        // credentials, so it has to be replaced before anything is re-probed.
        await state.chatEngine?.restartAcpAgent(harnessId)
      },
      ensureDrivers: async () => {
        await state.chatEngine?.refreshAcpHarnesses()
      }
    })
    // A saved custom provider is part of its harness's catalog immediately, so
    // the catalog cache is invalidated at that write rather than at the next
    // model-picker open.
    registerBaseUrlProviderIpc(storage, undefined, undefined, () =>
      state.chatEngine?.invalidateProviderCatalogs()
    )
    // Local servers never touch the provider registry: a custom base-URL
    // provider is the user's to create, and starting or stopping a server here
    // must leave it exactly as it was.
    registerLocalAiIpc({
      hasPtySession: (terminalId) => state.ptyService?.hasSession(terminalId) ?? false
    })
    registerTypesafeIpc(typesafe)
    registerUtilityIpc(
      storage,
      undefined,
      undefined,
      undefined,
      state.computerUsePipService ?? undefined,
      // A capability the user switches off must stop being callable in the turns
      // that are already running, without the user restarting anything.
      (utilityId) => state.chatEngine?.applyUtilityRegistryChange(utilityId) ?? Promise.resolve(),
      utilityFootprint,
      // The same OAuth service the gateway resolves tokens from, so authorizing
      // a server in Utilities is what a turn then connects with.
      state.chatEngine?.mcpOAuth
    )

    // Wire PTY to the window now that it exists.
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.ptyService?.attach(state.mainWindow.webContents)
    }

    if (state.quitCleanupStarted) throw new Error('Feature startup was cancelled during shutdown')
    state.featuresReady = true
    // Anything the boot did not publish will never be published, so a preview
    // waiting for it is answered now instead of waiting for nothing.
    settleAppfileGates()
    startupTelemetry.mark('features:ready')
    // The lean-agent merge is maintenance, not first interaction: it shells out
    // for the installed version and rewrites the machine-wide opencode config, so
    // it is deferred past `features:ready` instead of holding the feature boot.
    setTimeout(() => {
      void import('../opencode/opencode-agent-service')
        .then(({ syncOpenCodeLeanAgents }) => syncOpenCodeLeanAgents())
        .catch((error) => Logger.dev('opencode lean-agent sync failed (non-fatal):', error))
    }, 0)
    // Every scoped utility gets its install folder back once the app is up, so a
    // registry entry written before this pass existed, or one whose project moved
    // while the app was closed, never stays an entry with nothing on disk.
    void (async () => {
      const { UtilityRegistryService } = await import('../utilities/utility-registry-service')
      await utilityFootprint.reconcile(await new UtilityRegistryService(storage).list())
    })().catch((error) => Logger.dev('Utility install folders could not be reconciled:', error))
    context.onFeaturesReady()
    state.resolveFeaturesReady?.()
    state.resolveFeaturesReady = null
    if (
      state.mainWindow &&
      !state.mainWindow.isDestroyed() &&
      !state.mainWindow.webContents.isDestroyed()
    ) {
      sendToRenderer(state.mainWindow.webContents, 'app:featuresReady')
    }
    // Every persisted thread update now re-evaluates the menu bar icon, so a
    // thread that breaks while the window is closed flips it and a thread that
    // recovers flips it back   including the figure, which rises and falls with
    // the threads that are actually running.
    if (state.backgroundLifecycle) setBackgroundTray(state.backgroundLifecycle)

    // The children of an orchestration exist only to serve it: the rail folds
    // them into the coordinator's row and never lists them. The moment that
    // coordinator settles they are unreachable, so they are closed out here
    // instead of being left parked in `working-paused` (with a retry still armed
    // on a session nobody is waiting for) or `awaiting_approval` forever. The
    // same corpus that feeds the icon triggers the sweep, so a settle closes its
    // children whether the window is open or the app is parked.
    const coordinatorChildSettleHost =
      state.chatEngine === null
        ? null
        : {
            database,
            threadManager: state.chatEngine.threadManager,
            clearRetry: (sessionId: string): void => {
              state.retryScheduler?.clear(sessionId)
              updateRetryWakeWindow(sessionId, null)
            }
          }
    state.stopCoordinatorChildSettleSweep = coordinatorChildSettleHost
      ? startCoordinatorChildSettleSweep(coordinatorChildSettleHost)
      : null

    // Everything below is independent background work: services starting plus
    // one bounded database repair sequence. None of it reads another task's
    // result, and every task already reports its own failure as non-fatal, so
    // it runs through one two-slot queue instead of the serial chain it used to
    // be. Two is the ceiling on purpose: a service start and the repair
    // sequence overlap, and the repair passes stay sequential inside their own
    // task because they are five passes over one SQLite file. The window and
    // `features:ready` are already up, so this changes when the tail finishes,
    // never when the user can act.
    const backgroundStartup = createWorkQueue(2)
    const backgroundTasks: Array<() => Promise<void>> = [
      async () => {
        try {
          await state.powerWakeService?.start()
          if (state.powerWakeService) setPowerWakeService(state.powerWakeService)
        } catch (error) {
          Logger.error('Power wake startup failed (non-fatal):', error)
        }
      },
      async () => {
        try {
          await state.retryScheduler?.start()
          // Connectivity first, so the scheduler's immediate launch tick already
          // has a verdict: a wait restored from the last session fires as soon as
          // the device is verified online instead of sitting through a probe
          // window it cannot see.
          state.connectivity?.start()
          await state.chatEngine?.repairPendingRetryThreadStatuses()
        } catch (error) {
          Logger.error('Retry scheduler startup failed (non-fatal):', error)
        }
      },
      async () => {
        try {
          await state.heartbeatScheduler?.start()
        } catch (error) {
          Logger.error('Heartbeat scheduler startup failed (non-fatal):', error)
        }
      },
      async () => {
        try {
          await state.assistantScheduler?.start()
          // A slot the app was closed (or asleep) through is dispatched on return
          // when the user allows it, bounded per pass and idempotent across relaunch.
          if (state.backgroundLifecycle?.autoRunMissedRuns) {
            void state.assistantScheduler
              ?.runPendingMisses()
              .catch((error) => Logger.error('Auto-run of missed assistant runs failed:', error))
          }
        } catch (error) {
          Logger.error('Assistant scheduler startup failed (non-fatal):', error)
        }
      },
      async () => {
        try {
          // Agent-scheduled wakes: one clock for the whole app, armed only while a
          // wake is pending, resuming the thread it was scheduled on.
          const followUps = new FollowUpService({
            store: new FollowUpStore(storage),
            // Exactly one live instance wakes a thread, the same rule the assistant
            // scheduler follows. Without it two open windows fired one wake twice.
            isOwner: () => instanceRegistry.isIncumbentInstance(),
            findThread: async (threadId) => {
              const thread = await new ThreadRepo(database).get(threadId)
              if (!thread) return null
              return {
                projectId: thread.projectId,
                status: thread.status,
                settings: thread.settings,
                title: thread.title
              }
            },
            sendPrompt: async ({ projectId, threadId, settings, text, visible }) => {
              if (!state.chatEngine) throw new Error('The chat engine is not available')
              await state.chatEngine.sendPrompt(
                projectId,
                threadId,
                settings,
                text,
                [],
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                'internal',
                undefined,
                undefined,
                visible
              )
            }
          })
          state.followUpService = followUps
          state.chatEngine?.setFollowUpExecutor(createFollowUpExecutor(followUps))
          // The row badge reads the armed set, so every change to it is pushed
          // instead of polled, and a window opened later reads the same set once.
          followUps.attachChangeListener(() => broadcastFollowUpsChanged(followUps))
          await followUps.start()
          // The schedule moves with the user, not with the process: when another
          // instance becomes the main instance this clock stands down, and when this
          // one takes it back the wakes it was holding come due here.
          state.stopFollowUpOwnershipListener = instanceRegistry.onOwnershipChanged(() => {
            if (instanceRegistry.isIncumbentInstance()) {
              void followUps
                .takeOver()
                .catch((error) => Logger.error('Follow-up take-over failed:', error))
            } else {
              followUps.standDown()
            }
            broadcastFollowUpsChanged(followUps)
          })
          broadcastFollowUpsChanged(followUps)
        } catch (error) {
          Logger.error('Follow-up scheduler startup failed (non-fatal):', error)
        }
      },
      async () => {
        try {
          // Daily, silent, and bounded per pass: a stale scratch backlog is reclaimed
          // in the background instead of hammering the disk in one go.
          await state.cioCleanup?.start()
        } catch (error) {
          Logger.error('CIO Cleanup startup failed (non-fatal):', error)
        }
      },
      async () => {
        // A machine that slept through a slot catches up when it wakes or unlocks.
        try {
          if (!state.powerMonitorService) {
            const { PowerMonitorService } = await import('../system/power-monitor-service')
            state.powerMonitorService = new PowerMonitorService({
              onResume: () => {
                // A machine that just woke cannot know what its link does now: the
                // wake is the signal that re-verifies it and, when the device came
                // back connected, resumes every thread parked on the connection.
                state.connectivity?.signal('device wake')
                void state.assistantScheduler?.evaluate()
                if (state.backgroundLifecycle?.autoRunMissedRuns) {
                  void state.assistantScheduler
                    ?.runPendingMisses()
                    .catch((error) => Logger.error('Resume catch-up failed:', error))
                }
              }
            })
          }
          state.powerMonitorService.start()
        } catch (error) {
          Logger.error('Power monitor startup failed (non-fatal):', error)
        }
      },
      async () => {
        try {
          state.modelPricingService?.start()
        } catch (error) {
          Logger.error('Model pricing startup failed (non-fatal):', error)
        }
      },
      async () => {
        try {
          // The watcher keeps the same pass available for the moment the last
          // sibling exits, so arm it before the launch pass can fail.
          state.stopInstanceTakeOverListener = watchForInstanceTakeOver(state, database)
          // The recovery lookup reads through this index; building it first keeps
          // that lookup from parsing every checkpoint on the worker.
          await prepareCheckpointIndexes(database)
          // Settles and resumes work left in flight by a process that stopped, while
          // leaving every turn a sibling instance is still running alone.
          await reconcileInterruptedWork(state, database, 'launch')
          // Recovery above is one of the ways a coordinator settles, and a launch
          // that never ran a sweep leaves the children of every orchestration
          // that finished while the app was closed still parked. One indexed read
          // finds them, and the write is a bookkeeping settle that keeps its own
          // activity stamp so no finished orchestration resurfaces in a list.
          if (coordinatorChildSettleHost) {
            await settleAbandonedCoordinatorChildren(coordinatorChildSettleHost)
          }
        } catch (error) {
          Logger.error('Restart recovery failed (non-fatal):', error)
        }

        // Convert legacy text checkpoints to stored JSONB in the background so
        // JSON queries traverse them in place instead of allocating a JSONB
        // copy of every multi-megabyte row on every turn completion.
        scheduleCheckpointJsonbConversion(database)

        // Legacy checkpoint repairs, in order on the database worker. A pass that
        // has already finished is skipped instead of rescanning every checkpoint.
        await runOneTimeCheckpointRepairs(database)
        // A turn's tool calls are often mirrored after its checkpoint settled,
        // so its card read `Detected` on every file. These bounded passes fill in
        // the sources its own transcript proves, and the interval below keeps
        // doing it for turns that finish while the app stays open.
        await backfillChangeProvenanceOnLaunch(database).catch((error: unknown) => {
          Logger.dev('Change provenance backfill failed (non-fatal):', error)
          return 0
        })
        // The trim's candidate index is built here, as background work: it holds
        // the worker for seconds on a large install, so it waits for a quiet
        // queue and then runs behind everything a person is waiting on. The trim
        // below reads through it.
        await prepareBackgroundCheckpointIndexes(database)
        // Six workers writing checkpoints made this table hundreds of megabytes
        // of project-wide file maps that no reader needs once a turn is old,
        // which is what slowed every database read until the app stalled. It is
        // bounded per launch and yields between batches.
        await trimHistoricalCheckpointMapsOnLaunch(database)
        // A session that stays open for days finishes turns the launch pass could
        // not trim yet (a checkpoint keeps its maps for the retry window), so the
        // same bounded pass runs again while the app keeps running instead of
        // letting the table grow back until the next launch.
        scheduleCheckpointTrim(database)
      },
      async () => {
        try {
          // Read through the state rather than a captured local: this runs in a
          // closure, so the assignment earlier in the boot is not narrowed here.
          state.notificationService?.start()
          if (state.notificationService) setNotificationService(state.notificationService)
          state.updaterService?.start()
        } catch (error) {
          Logger.error('Update/notification startup failed (non-fatal):', error)
        }
      }
    ]
    // Every task swallows its own failure, so one lane failing cannot cancel
    // the other. `allSettled` keeps that true even if a future task forgets to.
    await Promise.allSettled(backgroundTasks.map((task) => backgroundStartup(task)))

    // Reclaim directory trees whose database row is gone. Delayed past the
    // interactive path and bounded per run, so a large backlog costs a
    // background task instead of a slower launch.
    setTimeout(() => {
      void import('../storage/orphan-artifact-sweep')
        .then(({ sweepOrphanProjectArtifacts }) => sweepOrphanProjectArtifacts(storage, database))
        .catch((error: unknown) => Logger.dev('Orphan artifact sweep failed:', error))
    }, 20_000)

    // Reclaim the Chromium profiles no live project owns, the same way the sweep
    // above reclaims directory trees under the config root: a deleted project's
    // browser survives as a profile directory that can hold gigabytes. Delayed and
    // bounded for the same reason, and it declines to run at all while a sibling
    // instance is alive, because a sibling's live browser is not this one's to take
    // away.
    setTimeout(() => {
      void import('../browser/browser-service/browser-profile-store')
        .then(({ sweepUnclaimedBrowserProfiles }) => sweepUnclaimedBrowserProfiles(database))
        .catch((error: unknown) => Logger.dev('Browser profile sweep failed:', error))
    }, 25_000)
  })()
}

/** How often an open session re-checks the checkpoint table it keeps growing. */
const CHECKPOINT_TRIM_INTERVAL_MS = 30 * 60 * 1000

/**
 * Re-run the bounded checkpoint trim while the app stays open.
 *
 * The launch pass cannot trim a turn that finished minutes ago (a checkpoint
 * keeps its whole-project maps through the retry window), so a long session that
 * never restarts would hold every map it ever wrote. This timer repeats the same
 * bounded pass, which reads and writes only the database worker's connection.
 * Unreferenced, so it never keeps the process alive, and re-armed from `finally`
 * so one failure does not end the schedule.
 */
const CHECKPOINT_JSONB_RETRY_MS = 2_000

/** Keep converting legacy checkpoint rows in short background slices until none remain. */
function scheduleCheckpointJsonbConversion(database: Database): void {
  void convertCheckpointDataToJsonb(database)
    .then((converted) => {
      if (converted === 0) return
      const timer = setTimeout(
        () => scheduleCheckpointJsonbConversion(database),
        CHECKPOINT_JSONB_RETRY_MS
      )
      timer.unref?.()
    })
    .catch((error: unknown) => {
      Logger.dev('Checkpoint JSONB conversion failed (non-fatal):', error)
    })
}

function scheduleCheckpointTrim(database: Database): void {
  const timer = setTimeout(() => {
    void trimHistoricalCheckpointMapsOnLaunch(database)
      .catch((error: unknown) => {
        Logger.dev('Checkpoint trim failed (non-fatal):', error)
        return 0
      })
      .then(() =>
        // The same tick reads the provenance of the turns that finished since the
        // last one: their tool calls are mirrored after the checkpoint settles,
        // which is why their cards read `Detected` on every file.
        backfillChangeProvenanceOnLaunch(database).catch((error: unknown) => {
          Logger.dev('Change provenance backfill failed (non-fatal):', error)
          return 0
        })
      )
      .finally(() => scheduleCheckpointTrim(database))
  }, CHECKPOINT_TRIM_INTERVAL_MS)
  timer.unref?.()
}
