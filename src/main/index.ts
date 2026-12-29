import { app, BrowserWindow, dialog, nativeTheme, shell } from 'electron'
import { join } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { is } from '@electron-toolkit/utils'
import { APP_ID, APP_NAME, WEBSITE_URL, brandUserAgent } from '../lib/brand'
import { isWindowsStorePackage, skipsOsKeyring } from '../lib/utils'
import { isLocalDevelopmentUrl } from '../lib/local-development-url'
import { hasCaptionOverlay } from '../lib/traffic-light'
import { Logger } from './system/logger'
import { perfTrace } from './system/perf-trace'
import { HEAP_SNAPSHOT_AUTO_TOTAL_BYTES, heapSnapshots } from './system/perf-heap-snapshot'
import {
  startMainLoopLagSampling,
  startPerfMemorySampling,
  stopMainLoopLagSampling,
  stopPerfMemorySampling
} from './system/perf-memory-sampler'
import { PERF_MEMORY_INTERVAL_FULL_MS, PERF_MEMORY_INTERVAL_PRODUCTION_MS } from '../lib/perf-trace'
import { installApplicationMenu } from './system/app-menu'
import { captureScreenshotForAgent } from './system/screenshot-service'
import { usageAnalytics } from './system/usage-analytics'
import { LOGS_DIRECTORY } from './system/log-paths'
import { Database } from './database/database'
import { StorageEngine } from './storage/storage-engine'
import { registerGlobalBrowserIpcHandlers } from './ipc/global-browser-ipc'
import { NativeFloatingPanelWindow } from './browser/native-floating-panel-window'
import { registerHydrationIpcHandlers } from './ipc/hydration-ipc'
import { registerFilePreviewScheme } from './editor/file-preview-protocol'
import { WindowStateService } from './system/window-state'
import { setNotificationService } from './chat/thread-events'
import { lockDownProductionWindow } from './system/production-housekeeping'
import { getTrafficLightArg, warmTrafficLightDetection } from './system/titlebar'
import { getBuildEnvironmentArg } from './system/build-environment'
import { PrivilegedIpcValidator } from './ipc/ipc-validation'
import type { ThreadClickedPayload } from '../lib/ipc-contract'
import { startupTelemetry, type StartupStep } from './system/startup-telemetry'
// `post-paint-services` is deliberately not imported here. Its graph is 87
// modules and 0.92 MB of source (browser, search, model pricing, checkpointing,
// assistant helpers), none of which the first paint touches, so it is imported
// at the three places that actually start it.
import { startupBudgetViolation } from './system/startup-budget'
import { installProcessCrashDiagnostics } from './system/lifecycle-diagnostics'
import { installAppErrorBridge } from './system/app-error-bridge'
import { ThreadCreationCoordinator } from './chat/thread-creation-coordinator'
import { ThreadDeletionCoordinator } from './chat/thread-deletion-coordinator'
import { appRendererNavigationTargets, trustedIpcMain as ipcMain } from './ipc/trusted-ipc-main'
import { registerAppControlHandlers } from './app-control/app-control-ipc'
import { spawnNewInstance } from './system/new-instance'
import { MAX_INSTANCE_SLOTS } from './system/instance-slots'
import { PACKAGED_SMOKE_OUTPUT_ENV, writePackagedSmokeProof } from './system/packaged-smoke'
import { sendToRenderer } from './ipc/renderer-delivery'
import {
  hasNativeSplashHandoff,
  signalNativeSplashReady,
  startNativeSplashHelper
} from './system/native-splash-handoff'
import { instanceRegistry } from './system/instance-registry'
import { createBootstrapState } from './bootstrap/bootstrap-state'
import { configureElectronDataRoot, logConfiguredDataRoot } from './bootstrap/data-root'
import { createSplashWindow, closeSplash, withSplashDeadline } from './bootstrap/splash-window'
import { isCloseShortcut, isNewTerminalShortcut } from './bootstrap/keyboard-shortcuts'
import {
  armQuitFailsafe,
  disarmQuitFailsafe,
  flushSessionStorage,
  requestCloseConfirmation
} from './bootstrap/quit-lifecycle'
import { flushOpenedPathsToRenderer, installOpenWithHandling } from './bootstrap/open-with'
import { isShippedBuild } from './bootstrap/app-resources'
import { runShutdownPipeline } from './bootstrap/shutdown-pipeline'
import { installPlatformAuthenticator } from './bootstrap/platform-authenticator'
import { BackgroundLifecycleService } from './system/background-lifecycle-service'
import {
  consumeWorkspaceRestartRequest,
  markWorkspaceResponsive,
  markWorkspaceUnresponsive,
  offerWorkspaceRestart,
  requestWorkspaceRestart
} from './system/workspace-restart'
import { consumeBackgroundRelaunchMarker } from './notifications/updater-relaunch'
import {
  computeAttention,
  countWorkingThreads,
  hasUpcomingWork,
  residencyReason
} from './system/background-work-state'
import { handleFatalStartup } from './bootstrap/fatal-startup'
import { startStartupUpdater } from './bootstrap/startup-updater'
import { getMainBundleDirectory } from './bootstrap/bundle-directory'
import {
  installAppFilePreviewProtocol,
  installRendererSessionGuards
} from './bootstrap/session-guards'
import { bootDataGate, closeAppfileGates } from './bootstrap/boot-gate'

declare const __CODEINOVEN_PROTOTYPE_PREVIEW_ORIGIN__: string | undefined
declare const __CODEINOVEN_APP_VERSION__: string
declare const __CODEINOVEN_MAC_TEAM_ID__: string | undefined

const mainBundleDirectory = getMainBundleDirectory(import.meta.url)

app.setName(APP_NAME)
// The name above is also the OS keyring identity: `safeStorage` keeps its key under
// `<app name> Safe Storage`, and every launch shares one config root and therefore
// one credential vault (`getConfigRoot` in `src/lib/utils.ts`). Naming a development
// launch `Electron` gave it a second key, so whichever build wrote a vault record the
// other could not decrypt it, and a credential written by the installed app read as
// signed out in `bun dev` (and the reverse). Development and packaged Chromium data
// are already kept apart by `configureElectronDataRoot`, so the name no longer has to
// differ for that; the brand name is what keeps the vault readable by every launch.
// Use a standard Chrome user agent: app/runtime product tokens cause browser
// compatibility checks to reject supported Chromium versions. Set the fallback
// before the first window exists so every web contents inherits it.
app.userAgentFallback = brandUserAgent(app.userAgentFallback, process.versions.chrome)
// Windows Hello is the platform authenticator on Windows, and Chromium reports it as
// available without the app arming anything   unlike macOS, where
// `installPlatformAuthenticator` has to ask first. A site offering "sign in with a
// passkey" is therefore taken up on Windows and nowhere else in development, and the
// ceremony is one the app cannot finish the way a real browser does: the prompt is a
// Windows security dialog raised over an embedded page, and `accounts.google.com`
// answers it with "This browser or app may not be secure" and refuses the sign-in.
//
// `WebAuthenticationUseNativeWinApi` is Chromium's own bridge to that Windows API, so
// turning it off makes the platform authenticator unavailable and leaves such a page
// with the password form it has always worked with. Hardware security keys keep
// working, because their transport is built independently of this bridge. The
// alternatives are worse: Electron delivers no PIN UI for a key that needs one, and an
// embedded page has no way to present the Windows dialog it triggered.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'WebAuthenticationUseNativeWinApi')
  Logger.info('Windows Hello passkey bridge disabled, so sign-in pages fall back to a password')
}

configureElectronDataRoot()
// A launch the build started by itself (the packaged-startup smoke) is unattended,
// so it must never wait on the macOS login keychain. Chromium keeps its own key in
// the login keychain for cookie and password encryption (OSCrypt), separate from
// Electron's `safeStorage`, and reading it from a bundle whose ad-hoc signature is
// not the one that stored the item raises a SecurityAgent password prompt. That
// prompt blocks the main thread, so no JavaScript deadline can escape it and a
// nightly gate would hang until a human typed the password. The mock keychain
// switch replaces the keychain with an in-process one, which is exactly the
// non-interactive behaviour an unshipped verification launch needs; the switch is
// appended only for those launches so a shipped app keeps the real keychain.
if (process.platform === 'darwin' && skipsOsKeyring()) {
  app.commandLine.appendSwitch('use-mock-keychain')
}
// Enforce Chromium's OS-level renderer sandbox globally before `ready`; the
// per-window preferences below remain explicit so future windows inherit the
// secure expectation even when reviewed in isolation.
app.enableSandbox()
// Custom scheme must be registered as privileged before the app is ready so
// Chromium recognizes it when the renderer frames `appfile://` previews.
registerFilePreviewScheme()
// A packaged (MSIX) build already has an Application User Model ID that Windows
// derives from its package identity, and Windows attributes toasts and taskbar
// pinning to whichever AUMID the process claims. Overriding it there would
// detach notifications from the package that owns them, so the explicit
// reverse-DNS id is only set for the traditionally installed build.
if (process.platform === 'win32' && !isWindowsStorePackage()) {
  app.setAppUserModelId(APP_ID)
}
if (isShippedBuild()) {
  process.env['NODE_ENV'] = 'production'
}

/** Map OS termination signals into Electron's quit lifecycle so that every
 *  exit path (Cmd+Q, Dock menu, `kill`, a closed terminal, system shutdown)
 *  converges into the same `before-quit` → disposal pipeline → `will-quit`
 *  sequence. SIGHUP matters in development: closing the terminal that runs the
 *  dev server must not look like a crash to the next launch. */
function registerSignalHandlers(): void {
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const
  for (const signal of signals) {
    process.on(signal, () => {
      Logger.info(`Received ${signal}   shutting down`)
      // OS-level signals always force the quit   no confirmation gate.
      state.quitConfirmed = true
      app.quit()
    })
  }
}
registerSignalHandlers()

// Mirror every main-process error into the Exceptions panel before the crash
// policy and the first startup work can log one. The bridge keeps a bounded
// snapshot for a renderer that is not attached yet.
installAppErrorBridge()

// Start event-loop delay tracking as early as the process allows so the
// telemetry histogram captures the whole boot window, including module
// evaluation and Electron's ready handshake.
startupTelemetry.startEventLoopMonitor()
// Packaged launches record that the dependency-free parent already painted;
// direct Electron launches intentionally begin at process entry instead.
if (hasNativeSplashHandoff()) startupTelemetry.mark('nativeSplash:active')
// Electron process entry is marked exactly once at module scope.
startupTelemetry.mark('process:entry')
// Privacy-preserving process-wide crash policy: uncaught exceptions and
// unhandled rejections are logged and never exit the process   a failed
// background operation must never kill the app on the user's behalf.
installProcessCrashDiagnostics()

const state = createBootstrapState()

installOpenWithHandling(state)

// The renderer's answer to a parked app-control call. Registered as early as the
// close-confirmation surface, because a `@cio-hey` turn can park a call the
// moment the app is usable, before the lazy feature graph is up.
registerAppControlHandlers()

ipcMain.handle('app:confirmClose', async () => {
  // The user approved the forced close while threads are working. When another
  // live instance exists it can continue those threads, so this instance just
  // walks away without SIGTERM'ing the shared harness processes. Otherwise
  // terminate every still-streaming harness connection so no agent keeps
  // working after the app exits, then proceed.
  state.quitConfirmed = true
  try {
    if (state.chatEngine && !instanceRegistry.hasOtherLiveInstance()) {
      await state.chatEngine.terminateActiveConnections()
    }
  } catch (error) {
    Logger.error('Could not terminate active harness connections on close', error)
  }
  app.quit()
})

// Park, not quit: the renderer approved closing the window while background mode
// keeps the backend alive in the menu bar.
ipcMain.handle('app:parkWindow', async () => {
  await state.backgroundLifecycle?.park()
})

// The user dismissed the close confirmation (or a save it asked for failed), so
// the app keeps working. The quit watchdog armed before the question was asked
// must be cancelled here, or it force-exits an app the user just kept open.
ipcMain.handle('app:abandonClose', () => {
  disarmQuitFailsafe(state)
  // A declined close is also a declined install when the quit it interrupted was
  // the updater's: the dispatch is undone so the update goes back to "downloaded"
  // instead of being lost with the app still running.
  state.updaterService?.handleInstallDeclined()
})

// Quit, not park: the direct-quit shortcut (Cmd/Ctrl+Shift+D) is the menu bar's
// Quit item without reaching for the menu bar, so it bypasses background mode
// entirely.
ipcMain.handle('app:quitDirect', () => quitAppDirectly())

/** This process's role against the shared backend, for renderer hydration. */
ipcMain.handle(
  'app:instanceRole',
  () =>
    state.backgroundLifecycle?.currentRole() ?? { role: 'owner' as const, ownerPid: process.pid }
)

/** A secondary asks the elected owner to bring its window forward. */
ipcMain.handle(
  'app:openInstanceOwner',
  () => state.backgroundLifecycle?.requestOwnerActivation() ?? false
)

/** A secondary takes over ownership of scheduled work from the current owner. */
ipcMain.handle(
  'app:transferInstanceControl',
  () => state.backgroundLifecycle?.takeOverControl() ?? false
)

/** Track when a terminal in the renderer holds focus (Windows shortcut routing). */
ipcMain.on('terminal:focusState', (_event, focused: unknown) => {
  state.terminalFocused = focused === true
})

/** Guard so the renderer's readiness signal is timestamped at most once. */
const featuresReadyPromise = new Promise<void>((resolve) => {
  state.resolveFeaturesReady = resolve
})

/**
 * Release a renderer waiting on the feature graph after a boot that died before
 * it could announce readiness.
 *
 * Leaving the promise pending is what made a failed boot look like an app that
 * never finished loading, with nothing to read anywhere. Releasing it is honest
 * in the other direction too: the window, the database and every hydration
 * channel are already alive, so the app stays usable and each channel that never
 * registered reports its own precise failure. The startup smoke gate stays
 * unfulfilled, so this can never pass a release check as a healthy launch.
 */
function releaseFeaturesAfterBootFailure(): void {
  // A boot that died publishes nothing more, so the preview protocol stops
  // waiting for the services it was installed without.
  closeAppfileGates('The boot that publishes it failed')
  if (state.featuresReady) return
  state.featuresReady = true
  state.resolveFeaturesReady?.()
  state.resolveFeaturesReady = null
}

/**
 * The GPU features Chromium actually enabled, attached to a paint that missed.
 *
 * Both startup paint barriers are Chromium's own first-frame work, so a boot that
 * blows them on one machine and not another is usually a compositing difference
 * rather than app code. A software-rendered VM reports
 * `gpuCompositing: 'disabled_software'` here, which is what separates "chase a
 * bundle-size regression" from "this machine has no GPU path". Without it the
 * report only says how long the frame took, which is the question, not the answer.
 */
function paintPathFeatures(): Record<string, string> {
  try {
    const status = app.getGPUFeatureStatus()
    return {
      gpuCompositing: status.gpu_compositing,
      canvas2d: status['2d_canvas'],
      multipleRasterThreads: status.multiple_raster_threads
    }
  } catch {
    // A GPU status that cannot be read must never replace the report it explains.
    return {}
  }
}

/**
 * Time one concurrent warm-up task into the boot telemetry.
 *
 * Storage, the database and the platform probe run together, so the phase delta
 * covering them is one number for three workloads. Naming each task is what
 * turns "startup took six seconds" into "the database open took six seconds".
 *
 * The task is taken as a thunk, never as an already-started promise: a step has
 * to open before the work begins, and `trackStartupStep('database:init',
 * database.init())` started the work while building the argument, so the step
 * reported 0 ms for every boot that completed it synchronously.
 */
async function trackStartupStep<T>(step: StartupStep, work: () => Promise<T>): Promise<T> {
  const finish = startupTelemetry.beginStep(step)
  try {
    return await work()
  } finally {
    finish()
  }
}

/**
 * A packaged smoke pass proves more than script execution: the document must
 * load, Electron must report a rendered visual frame, and application
 * hydration must complete. The guard makes concurrent milestone callbacks
 * converge on one atomic proof and one clean shutdown.
 */
function markWorkspaceReadyIfInteractive(): void {
  if (!state.rendererReadyReported || !state.featuresReady) return
  // A degraded boot released the renderer but never completed the feature
  // graph, so it must not satisfy the packaged smoke gate.
  if (state.startupServicesFailed) return
  startupTelemetry.mark('workspace:ready')
  // The app is interactive: boot the embedding model behind the settled
  // workspace so the first Cmd+K thread search ranks semantically instead of
  // paying the model load inside its answer. No-op unless intent search is on.
  state.searchService?.warm()
  // Nothing here touches the microphone. A settled workspace is not a gesture:
  // opening the input device at this point lit the system microphone indicator
  // on every launch, so the device opens only when the user actually asks to
  // record (a pointer over a mic, the first tap of the shortcut, or the press).
  void completeStartupIfReady()
}

async function completeStartupIfReady(): Promise<void> {
  const output = isShippedBuild() ? process.env[PACKAGED_SMOKE_OUTPUT_ENV] : undefined
  if (
    !startupTelemetry.hasMarked('workspace:ready') ||
    !startupTelemetry.hasMarked('renderer:documentLoaded') ||
    !startupTelemetry.hasMarked('window:visualReady')
  ) {
    return
  }

  if (!state.startupTelemetryReported) {
    state.startupTelemetryReported = true
    startupTelemetry.stopEventLoopMonitor()
    startupTelemetry.report()
    // The first paint has its own budget, so a startup regression is visible in
    // the durable log on every launch instead of only being caught by a release
    // smoke. It is recorded, never fatal: a slow machine, a cold cache and a
    // concurrently-running agent build all legitimately boot slowly, and the
    // app must still open. The hard failure lives in the packaged smoke gate.
    const startupSnapshot = startupTelemetry.snapshot()
    const violation = startupBudgetViolation(startupSnapshot)
    if (violation) {
      Logger.error('Startup exceeded the first-paint budget', {
        phase: violation.phase,
        atMs: Math.round(violation.atMs),
        overByMs: Math.round(violation.overByMs),
        budgetMs: violation.budgetMs,
        ...paintPathFeatures(),
        // The error a slow machine writes has to name the work that owned the
        // time. Without this line the next reader re-derives the culprit by
        // hand from a phase delta that several concurrent tasks share.
        slowestSteps: [...startupSnapshot.steps]
          .sort((left, right) => right.durationMs - left.durationMs)
          .slice(0, 3)
          .map((record) => ({
            step: record.step,
            startedAtMs: Math.round(record.startedAtMs),
            durationMs: Math.round(record.durationMs)
          }))
      })
    }
  }

  if (!output || state.packagedSmokeProofStarted) return
  state.packagedSmokeProofStarted = true
  try {
    await writePackagedSmokeProof(output, startupTelemetry.snapshot())
    // A smoke pass must really exit; it is not the user closing a window, so it
    // bypasses the background park path.
    setImmediate(() => {
      state.quitConfirmed = true
      app.quit()
    })
  } catch (error) {
    Logger.error('Could not write packaged startup proof', error)
    app.exit(1)
  }
}

/** Sticky readiness query: unlike an event subscription, callers that mount
 * after post-paint registration still observe feature availability. */
ipcMain.handle('app:waitForFeatures', () =>
  state.featuresReady ? undefined : featuresReadyPromise
)

ipcMain.handle('app:setWindowControls', (event, symbolColor: unknown, headerHeight: unknown) => {
  if (!hasCaptionOverlay(process.platform)) return
  const window = state.mainWindow
  if (!window || window.isDestroyed() || window.webContents !== event.sender) return
  if (typeof symbolColor !== 'string' || !/^#[\da-f]{6}$/i.test(symbolColor)) return
  if (
    typeof headerHeight !== 'number' ||
    !Number.isFinite(headerHeight) ||
    headerHeight < 24 ||
    headerHeight > 160
  )
    return
  window.setTitleBarOverlay({
    color: '#00000000',
    symbolColor,
    height: Math.ceil(headerHeight * window.webContents.getZoomFactor())
  })
})

/**
 * The renderer reports when its initial hydration is done (visible projects,
 * selected project, recent active threads). Timestamps the final startup
 * phases so the boot telemetry spans the whole chain from process entry to an
 * interactive workspace. Idempotent: repeated signals (e.g. renderer reload)
 * never re-record phases or re-emit the report.
 */
/**
 * The renderer reports that the conversation it restored has painted.
 *
 * This is a real milestone, not a timer: the splash is held for exactly as long
 * as the work takes, and it drops the moment this lands. A launch with no
 * conversation to restore reports it as soon as the empty state is decided.
 */
let resolveConversationReady: (() => void) | null = null
let conversationReadyReported = false

ipcMain.handle('app:conversationReady', (_event, readyMessages: unknown) => {
  if (conversationReadyReported) return
  conversationReadyReported = true
  startupTelemetry.mark('conversation:ready')
  Logger.dev('Conversation ready for reveal', {
    mountedMessages: typeof readyMessages === 'number' ? readyMessages : null
  })
  const resolve = resolveConversationReady
  resolveConversationReady = null
  resolve?.()
})

ipcMain.handle('app:rendererReady', async () => {
  if (state.rendererReadyReported) return
  state.rendererReadyReported = true
  startupTelemetry.mark('renderer:hydrated')
  markWorkspaceReadyIfInteractive()
  await completeStartupIfReady()
})

const isProduction = isShippedBuild() || process.env['NODE_ENV'] === 'production'

/**
 * Window/session boundary validator. It guards external window creation,
 * navigation, permission requests, and downloads against unsafe schemes and
 * foreign documents; file-path scoping lives in `ipc-handlers.ts`.
 */

const windowBoundaryValidator = new PrivilegedIpcValidator({
  navigationTargets: appRendererNavigationTargets(),
  allowDevelopmentHttp: !isProduction
})

const storage = new StorageEngine()
const windowStateService = new WindowStateService(storage)
const database = new Database()
// The daily whole-file integrity check reads every page of the database. Off the
// click path is not the same as free, so the database layer is told when a person
// is actually working and holds the probe back until nobody is: a window on
// screen that holds focus, or any database traffic, keeps it waiting.
database.setActivitySignal({
  isUserActive: () =>
    BrowserWindow.getAllWindows().some(
      (window) =>
        !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused()
    )
})

const threadCreation = new ThreadCreationCoordinator()
const threadDeletion = new ThreadDeletionCoordinator()

/** Resolve the app icon   static dir in dev, bundled renderer assets in production. */
function getAppIconPath(): string {
  return !isProduction && is.dev
    ? join(app.getAppPath(), 'src/renderer/static/icon.png')
    : join(mainBundleDirectory, '../renderer/icon.png')
}

/**
 * Menu bar template art. macOS derives the tint from the alpha channel of a
 * `...Template.png` file, so the attention variant is a second asset rather
 * than a second colour.
 */
function getTrayIconPath(attention: boolean, darkTaskbar = false): string {
  if (process.platform === 'win32') {
    const name = `tray${attention ? 'Attention' : ''}-${darkTaskbar ? 'dark' : 'light'}.ico`
    return !isProduction && is.dev
      ? join(app.getAppPath(), 'src/renderer/static/windows', name)
      : join(mainBundleDirectory, '../renderer/windows', name)
  }
  const name = attention ? 'trayAttentionTemplate.png' : 'trayTemplate.png'
  return !isProduction && is.dev
    ? join(app.getAppPath(), 'src/renderer/static/macos', name)
    : join(mainBundleDirectory, '../renderer/macos', name)
}

/**
 * The menu bar working-figure strip: the plain resolution and its Retina pair.
 *
 * One file per resolution holds every figure as a cell (see
 * `src/lib/tray-count-art.ts`), which is what keeps the repository from
 * carrying a template per count. Only macOS reads it.
 */
function getTrayCountStripPaths(): { base: string; retina: string } {
  const directory =
    !isProduction && is.dev
      ? join(app.getAppPath(), 'src/renderer/static/macos')
      : join(mainBundleDirectory, '../renderer/macos')
  return {
    base: join(directory, 'trayCountTemplate.png'),
    retina: join(directory, 'trayCountTemplate@2x.png')
  }
}

/**
 * Whether this launch came from the OS login item. A login launch starts
 * windowless in background mode: the whole point is a backend that keeps the
 * schedule without a renderer.
 */
function wasOpenedAtLogin(): boolean {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return false
  try {
    return app.getLoginItemSettings().wasOpenedAtLogin === true
  } catch {
    return false
  }
}

/**
 * Background lifecycle: the stay-alive decision, the menu bar icon, window
 * attach/teardown, the instance role, and headless boot. Its callbacks close
 * over the window helpers below, which is why it is constructed here in the
 * composition root rather than inside the boot module.
 */
const backgroundLifecycle = new BackgroundLifecycleService({
  state,
  storage,
  openWindow: () => openMainWindow(),
  openSettings: () => revealWindowAndSend('window:openSettings'),
  newInstance: openNewInstance,
  restartWorkspace: () => restartWorkspace(),
  destroyWindow: () => {
    const window = state.mainWindow
    if (window && !window.isDestroyed()) window.destroy()
  },
  quitApp: quitAppDirectly,
  persistWindowState: () => windowStateService.persistNow(state.mainWindow),
  releaseWindowServices: () => {
    // The renderer is about to die with the window; tear down everything in
    // main that would otherwise keep running page content or a shell with no
    // visible window.
    // Detach before tearing down. A teardown that throws part way through must
    // not leave this window's service installed: the next window would then read
    // a destroyed page through it, which is exactly how a click on a design came
    // back as `Object has been destroyed` after the app was parked and reopened.
    const browser = state.browserService
    state.browserService = null
    try {
      // Commit every open tab's Back/Forward stack before the views are closed
      // with the window. The app keeps running here rather than quitting, so the
      // write is started and left to finish on its own.
      void browser?.flushTabHistory().catch((error: unknown) => {
        Logger.error('Browser tab history could not be committed while parking', error)
      })
      browser?.dispose()
    } catch (error) {
      Logger.error('Browser teardown while parking failed', error)
    }
    try {
      state.ptyService?.detach()
    } catch (error) {
      Logger.error('PTY detach while parking failed', error)
    }
  },
  hasUpcomingWork: () => hasUpcomingWork(state, database),
  // The other half of the park decision: a windowless process only keeps its
  // menu bar icon, its SQLite handle and its schedule alive for as long as this
  // returns a reason (see `BackgroundLifecycleService.evaluateResidency`).
  residencyReason: () => residencyReason(state, database),
  computeAttention: () => computeAttention(database),
  countWorkingThreads: () => countWorkingThreads(database),
  onBecameOwner: () => {
    // A survivor that inherited the schedule picks up the slots missed while
    // nobody owned the scheduler.
    void state.assistantScheduler
      ?.runPendingMisses()
      .catch((error) => Logger.error('Take-over catch-up failed:', error))
  },
  resolveTrayIcon: (attention, darkTaskbar) => getTrayIconPath(attention, darkTaskbar),
  resolveTrayCountStrip: () => getTrayCountStripPaths()
})
state.backgroundLifecycle = backgroundLifecycle

/**
 * The real quit, with no park and no confirmation gate: what the menu bar's
 * Quit item and the direct-quit shortcut both run. `quitConfirmed` is what makes
 * the close gate and `before-quit` skip parking and go straight to the shutdown
 * pipeline, which records the clean-shutdown marker before the harness dies.
 */
function quitAppDirectly(): void {
  state.quitConfirmed = true
  app.quit()
}

/**
 * How many times one window silently rebuilds its renderer before the stop is
 * treated as unrecoverable.
 *
 * A single stop is a recoverable accident (a `kill`, a scripted stop of a process
 * tree, the OS ending a helper): the workspace comes back from its durable stores
 * in a second or two. A renderer that keeps dying is a real failure, and that is
 * what the recovery dialog exists for.
 */
const RENDERER_RECOVERY_LIMIT = 2
/** The window these rebuilds are counted in; a stop long after the last one is a new accident. */
const RENDERER_RECOVERY_WINDOW_MS = 60_000

/** Replace the workspace renderer and leave the main process and its work alone. */
function restartWorkspace(): void {
  if (state.quitCleanupStarted) {
    Logger.info('Restart workspace ignored: the app is quitting')
    return
  }
  void requestWorkspaceRestart({ window: () => state.mainWindow, openWindow: openMainWindow })
}

/** Create the window, or bring the existing one forward. */
function openMainWindow(): void {
  const existing = state.mainWindow
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    if (!existing.isVisible()) existing.show()
    existing.focus()
    return
  }
  createWindow()
}

/**
 * Resolve the preload script path. electron-vite's output extension varies
 * across versions (.js / .mjs / .cjs depending on module settings), so probe
 * for whichever file was actually emitted instead of hardcoding one.
 */
function getPreloadPath(): string {
  const dir = join(mainBundleDirectory, '../preload')
  for (const name of ['index.mjs', 'index.js', 'index.cjs']) {
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return join(dir, 'index.js')
}

/**
 * First-paint colour for the main window, matched to the renderer's resolved
 * theme (mirrors `--color-app` from app.css). Without it the window can flash
 * the default white body while the bundle boots on a slow machine.
 */
function getStartupBackground(): string {
  return nativeTheme.shouldUseDarkColors ? '#0b0b0d' : '#f7f6f2'
}

function createWindow(): BrowserWindow {
  // Windows and Linux both hide the native title bar and hand the whole top row
  // to the renderer, which draws the app header there; the OS caption buttons
  // come back as a Window Controls Overlay on the header's right edge. On Linux
  // that is the only way to avoid a second, title-only GTK row above the header.
  const captionOverlay = hasCaptionOverlay(process.platform)
  const window = new BrowserWindow({
    ...windowStateService.getWindowOptions(),
    minWidth: 1024,
    minHeight: 700,
    show: false,
    backgroundColor: getStartupBackground(),
    title: APP_NAME,
    icon: getAppIconPath(),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    // With the title bar gone, an application menu would claim a row of its own
    // above the header on Linux. Alt still reveals it, which is the platform's
    // own convention for a hidden menu bar.
    ...(process.platform === 'linux' ? { autoHideMenuBar: true } : {}),
    ...(captionOverlay
      ? {
          titleBarOverlay: {
            color: '#00000000',
            symbolColor: nativeTheme.shouldUseDarkColors ? '#f5f4f0' : '#081825',
            height: 48
          }
        }
      : {}),
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 16, y: 16 } } : {}),
    webPreferences: {
      autoplayPolicy: 'no-user-gesture-required',
      // Chromium throttles a hidden or occluded window by default, and that is
      // left on deliberately: this window is occluded whenever the user works
      // in another app, which is most of a long agent run, and an unthrottled
      // renderer spends that whole time at full timer rate for nothing. The one
      // behaviour that flag used to buy (the off-app notification alert playing
      // promptly) is preserved at its own call site instead, which lifts
      // throttling for the moment the alert is dispatched
      // (see NotificationService.dispatchNotificationSound).
      preload: getPreloadPath(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The shipped app offers no inspector for its own renderer. The embedded
      // browser keeps DevTools for the pages it shows (those are separate
      // WebContents with their own preference), because inspecting a page is a
      // feature the user asked for, while inspecting the app shell is not.
      devTools: !isProduction,
      // The preload resolves the platform traffic-light layout from this flag
      // so the renderer never flashes a wrong inset on first paint.
      additionalArguments: [getTrafficLightArg(), getBuildEnvironmentArg()],
      // Built-in Chromium PDF plugin (PDFium-backed viewer, annotations,
      // forms, search)   available in Electron 29+.
      plugins: true
    }
  })
  state.mainWindow = window
  // Main is the only process that can tell "the app lost the keyboard to another
  // application" from "an embedded view inside the app has it": the renderer's
  // `document.hasFocus()` answers false for both. Every window carries this one
  // verdict so a selected thread settles read while the user is in the app's own
  // browser, and not while the user is in another application.
  const broadcastAppFocus = (): void => {
    const focused = BrowserWindow.getAllWindows().some(
      (candidate) => !candidate.isDestroyed() && candidate.isFocused()
    )
    for (const candidate of BrowserWindow.getAllWindows()) {
      if (!candidate.isDestroyed() && !candidate.webContents.isDestroyed()) {
        sendToRenderer(candidate.webContents, 'app:focusChanged', focused)
      }
    }
  }
  window.on('focus', () => setTimeout(broadcastAppFocus, 0))
  window.on('blur', () => setTimeout(broadcastAppFocus, 0))
  window.webContents.on('did-finish-load', () => setTimeout(broadcastAppFocus, 0))
  window.webContents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
    if (mainFrame && code !== -3) {
      void handleFatalStartup(new Error(`Workspace document could not load: ${description}`), {
        state,
        database,
        storage
      })
    }
  })
  // A renderer that dies while this window is meant to be on screen used to leave
  // the window standing over an empty page: `killed` with the SIGTERM exit code
  // was read as "somebody ended it politely", so nothing rebuilt it and the
  // workspace stayed blank until the app was restarted. The polite-stop judgment
  // is about WHO ended it, and that is not the same question as whether the
  // window still needs a renderer. The stamp records how often this window has
  // rebuilt itself, so a renderer that keeps dying reaches the recovery dialog
  // instead of reloading forever.
  const rendererRecoveries: number[] = []
  const reloadRenderer = (): void => {
    setTimeout(() => {
      if (state.quitCleanupStarted || window.isDestroyed()) return
      if (window.webContents.isDestroyed()) return
      window.webContents.reload()
    }, 0)
  }
  window.webContents.on('render-process-gone', (_event, details) => {
    if (state.quitCleanupStarted) return
    // The user asked for this stop from the menu to free a frozen page. It is
    // neither a crash nor an accident, so it skips the recovery count and the
    // recovery dialog and goes straight to a fresh renderer.
    if (consumeWorkspaceRestartRequest(window.webContents)) {
      reloadRenderer()
      return
    }
    // A renderer that left on its own, or one that was asked to stop, did not
    // fail to start. `clean-exit` is the renderer walking away (a window
    // teardown, a navigation that swapped processes), and `killed` with the
    // SIGTERM exit code is somebody ending it politely: the OS taking the tree
    // down, a scripted stop, `kill`. Neither is a crash   a real renderer
    // failure reports `crashed`, `oom`, or an abnormal exit. Judging a stop as a
    // startup failure painted "The workspace could not open" over a workspace
    // that had been open for hours, on every stop of `scripts/probe.ts`, and the
    // dialog then held the dying process until something killed it.
    const stopped =
      details.reason === 'clean-exit' || (details.reason === 'killed' && details.exitCode === 15)
    if (!stopped) {
      void handleFatalStartup(new Error(`Workspace renderer stopped: ${details.reason}`), {
        state,
        database,
        storage
      })
      return
    }
    // A window that is on its way out has no page to rebuild: parking tears the
    // window down, and a quit or an update install is already taking the app
    // with it. Those stops are exactly the ones the polite-stop judgment was
    // written for.
    const windowGone =
      state.quitConfirmed ||
      state.quitForUpdate ||
      state.parkingForBackground ||
      window.isDestroyed() ||
      window.webContents.isDestroyed()
    if (windowGone) {
      Logger.dev('Workspace renderer was stopped; the app is not asking for recovery', {
        reason: details.reason,
        exitCode: details.exitCode
      })
      return
    }
    const now = Date.now()
    while (
      rendererRecoveries.length > 0 &&
      now - (rendererRecoveries[0] ?? 0) > RENDERER_RECOVERY_WINDOW_MS
    ) {
      rendererRecoveries.shift()
    }
    rendererRecoveries.push(now)
    if (rendererRecoveries.length > RENDERER_RECOVERY_LIMIT) {
      void handleFatalStartup(new Error(`Workspace renderer stopped: ${details.reason}`), {
        state,
        database,
        storage
      })
      return
    }
    // The page is gone but the window is not, so the workspace is rebuilt in
    // place: the same window, a fresh renderer, and every piece of state that
    // matters comes back from the app's durable stores. Reloading on the next
    // tick leaves Chromium's own teardown of the dead renderer to finish first.
    Logger.info('Rebuilding the workspace renderer after an unrequested stop', {
      reason: details.reason,
      exitCode: details.exitCode,
      attempt: rendererRecoveries.length
    })
    reloadRenderer()
  })
  const floatingPanels = new NativeFloatingPanelWindow(window)

  if (isProduction) {
    lockDownProductionWindow(window)
  }

  window.once('ready-to-show', () => {
    // Restore the maximized state before revealing the first rendered frame so
    // the window never flashes at its restored size while the splash closes.
    if (windowStateService.shouldRestoreMaximized() && !window.isMaximized()) {
      window.maximize()
    }
    window.show()
  })

  window.on('close', (event) => {
    // Background mode parks instead of quitting: the window and its renderer are
    // destroyed, the backend keeps running in the menu bar. Everything else
    // closes the app. Either way the renderer still owns the unsaved-file gate,
    // so the same confirmation round-trip runs   marked as a park when it is one,
    // and never a park while an update install is driving the quit.
    if (state.quitConfirmed || state.quitCleanupStarted) return
    event.preventDefault()
    void (async () => {
      const park =
        !state.quitForUpdate && ((await state.backgroundLifecycle?.shouldPark()) ?? false)
      // Worth a line: a close that does not park is a quit, and the reason is the
      // whole decision. Without it, "why did it quit" and "why is it still in the
      // menu bar" are both unanswerable from outside the process.
      Logger.dev('Close requested', {
        park,
        reason: (await state.backgroundLifecycle?.residencyReason()) ?? null
      })
      await requestCloseConfirmation({
        state,
        database,
        window: state.mainWindow,
        park,
        browser: state.browserService,
        backgroundWorkThreads: () => state.chatEngine?.threadsWithBackgroundWork() ?? []
      })
    })().catch((error: unknown) => {
      Logger.error('Close handling failed', error)
    })
  })

  window.on('closed', () => {
    if (state.mainWindow === window) state.mainWindow = null
    state.parkingForBackground = false
    state.backgroundLifecycle?.onWindowClosed()
  })

  if (state.ptyService) {
    state.ptyService.attach(window.webContents)
  }
  windowStateService.attach(window)

  // Restore the persisted UI zoom level before the first paint of the page so
  // the app never flashes at 100% for users with a custom zoom setting.
  void storage
    .getConfig()
    .then((cfg) => {
      if (!window.isDestroyed() && cfg.zoomLevel !== 1) {
        window.webContents.setZoomFactor(cfg.zoomLevel)
      }
    })
    .catch(() => {
      // defaults already applied
    })

  window.webContents.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown') usageAnalytics.activity()
  })
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') usageAnalytics.activity()
    // A key pressed while a browser toolbar holds focus arrives here, not on the
    // native page view. Claim the browser's own chords first, so a page-scoped
    // key acts on the page instead of on the app around it (Cmd/Ctrl+R would
    // otherwise reload the whole app, and Cmd/Ctrl+W would close its window).
    if (state.browserService?.consumeChromeShortcut(event, input)) return
    // Cmd/Ctrl+W is handled by the renderer ("close the active surface": modal,
    // settings page, or thread). Prevent the default here so the macOS
    // application menu's "Close Window" accelerator never closes the window
    // before the renderer can decide what should actually close.
    //
    // On non-mac platforms, when a terminal is focused, Ctrl+W is the shell's
    // delete-word binding   leave it alone so it reaches the shell.
    if (isCloseShortcut(input) && !(state.terminalFocused && process.platform !== 'darwin')) {
      event.preventDefault()
      sendToRenderer(window.webContents, 'window:closeShortcut')
    }
    // Cmd/Ctrl+T while a terminal is focused opens a new terminal tab in the
    // renderer. Intercept here so ghostty-web never swallows the key and feeds
    // its WASM-encoded sequence to the shell.
    if (isNewTerminalShortcut(input) && state.terminalFocused) {
      event.preventDefault()
      sendToRenderer(window.webContents, 'window:newTerminalShortcut')
    }
  })

  // External links leave the app through the default browser only when they
  // are safe web URLs. Every popup is denied regardless   the renderer never
  // spawns a second window. A link is routed into the in-app browser when the
  // matching preference is on: local development links keep their own
  // preference, every other link follows the general one. The renderer falls
  // back to the system browser when no project thread can own the tab, so
  // sending the request is never a dead end.
  window.webContents.setWindowOpenHandler((details) => {
    const floatingPanel = floatingPanels.handleWindowOpen(details)
    if (floatingPanel) return floatingPanel
    try {
      const safeUrl = windowBoundaryValidator.validateExternalUrl(details.url)
      const local = isLocalDevelopmentUrl(safeUrl)
      void storage
        .getConfig()
        .then((config) => {
          if (window.isDestroyed() || window.webContents.isDestroyed()) return
          const openInCioBrowser =
            (local && config.openLocalhostInCioBrowser) ||
            (!local && config.openAllLinksInCioBrowser)
          if (openInCioBrowser) {
            sendToRenderer(window.webContents, 'browser:openRequested', safeUrl)
          } else {
            void shell.openExternal(safeUrl)
          }
        })
        .catch((error: unknown) => Logger.error('External link routing failed:', error))
    } catch (error) {
      Logger.error('Window open rejected unsafe URL:', error)
    }
    return { action: 'deny' }
  })

  // The renderer is a single-page application: never let the main frame
  // navigate away from the app's own renderer URL (exact match in production,
  // same-origin to the dev server in development).
  window.webContents.on('will-navigate', (event, url) => {
    if (!windowBoundaryValidator.isTrustedNavigation(url)) {
      event.preventDefault()
    }
  })

  /**
   * Walk history for a gesture the window received, on the surface the user is
   * focused on.
   *
   * A browser page, or the browser's own toolbar, owns the gesture while it holds
   * focus: it walks its own history and takes the input even at a history end.
   * Only when no browser surface claims it does the app's own location history
   * move, which is what keeps a swipe over a fullscreen browser page from
   * navigating the app around it.
   */
  const navigateWindowHistory = (direction: 'back' | 'forward'): void => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    if (state.browserService?.navigateFocusedHistory(direction)) return
    sendToRenderer(
      window.webContents,
      direction === 'back' ? 'window:historyBack' : 'window:historyForward'
    )
  }

  // Mouse side buttons (back/forward). Windows and Linux deliver them as app
  // commands; the renderer walks its own in-app navigation history because the
  // single-page window has no native browser history to navigate. On macOS no
  // app-command is emitted   the renderer handles the raw buttons directly.
  window.on('app-command', (_event, command) => {
    if (command === 'browser-backward') navigateWindowHistory('back')
    else if (command === 'browser-forward') navigateWindowHistory('forward')
  })

  // On macOS, Logitech Options can map the mouse's side buttons to native
  // swipe gestures instead of renderer mouse events, and a trackpad swipe over a
  // browser page arrives here rather than as wheel events the page can measure.
  // Electron exposes those gestures on the window; a left swipe goes back and a
  // right swipe goes forward.
  window.on('swipe', (_event, direction) => {
    if (direction === 'left') navigateWindowHistory('back')
    else if (direction === 'right') navigateWindowHistory('forward')
  })

  // Renderer freeze/crash diagnostics. On a slow machine (e.g. M1) the renderer
  // can seize up or be torn down in ways that never surface as a JS exception
  // the OS shows "not responding" while nothing lands in the log. These
  // webContents lifecycle events record the freeze/crash deterministically even
  // though the renderer's own JS can no longer run to log it.
  window.webContents.on('unresponsive', () => {
    Logger.error('Renderer became unresponsive (UI frozen; check renderer main-thread work)')
    if (state.quitCleanupStarted) return
    markWorkspaceUnresponsive(window.webContents)
    void offerWorkspaceRestart({ window: () => state.mainWindow, openWindow: openMainWindow })
  })
  window.webContents.on('responsive', () => {
    Logger.info('Renderer recovered after being unresponsive')
    markWorkspaceResponsive(window.webContents)
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    markWorkspaceResponsive(window.webContents)
    Logger.error('Renderer process terminated', {
      reason: details.reason,
      exitCode: details.exitCode
    })
  })
  window.webContents.on('preload-error', (_event, preloadPath, error) => {
    Logger.error('Renderer preload script failed', {
      preloadPath,
      error: error instanceof Error ? error.message : String(error)
    })
  })

  if (!isProduction && is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void window.loadURL(process.env['ELECTRON_RENDERER_URL']).catch(() => {})
  } else {
    void window.loadFile(join(mainBundleDirectory, '../renderer/index.html')).catch(() => {})
  }

  // A window exists again: restore the Dock icon and let the menu bar reflect
  // the current state. On a reopen after parking this also rebuilds the
  // window-bound services (browser, PTY) the previous window owned.
  state.backgroundLifecycle?.onWindowOpened(window)
  void import('./bootstrap/post-paint-services')
    .then(({ attachWindowServices }) => attachWindowServices(state, window))
    .catch((error: unknown) => Logger.error('Window service attach failed', error))

  return window
}

function openThreadFromNotification(payload: ThreadClickedPayload): void {
  // A quit is already in progress   never spawn a window mid-shutdown.
  if (state.quitCleanupStarted) return
  const window =
    state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainWindow : createWindow()

  const revealAndSend = (): void => {
    if (window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    if (!window.isVisible()) window.show()
    window.focus()
    sendToRenderer(window.webContents, 'notification:threadClicked', payload)
  }

  if (window.webContents.isLoading()) {
    window.webContents.once('did-finish-load', revealAndSend)
    return
  }
  revealAndSend()
}

/**
 * Reveal the app window and send it one event, creating the window when the app
 * is parked in the menu bar. Menu actions share this: a native menu item must
 * work whether or not a window happens to be open.
 */
function revealWindowAndSend(event: 'window:openSettings'): void {
  // A quit is already in progress   never spawn a window mid-shutdown.
  if (state.quitCleanupStarted) return
  const window =
    state.mainWindow && !state.mainWindow.isDestroyed() ? state.mainWindow : createWindow()

  const reveal = (): void => {
    if (window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    if (!window.isVisible()) window.show()
    window.focus()
    sendToRenderer(window.webContents, event)
  }

  if (window.webContents.isLoading()) {
    window.webContents.once('did-finish-load', reveal)
    return
  }
  reveal()
}

/**
 * "Check for Updates" from the application menu.
 *
 * The menu bar icon already owns the whole check-download-install cycle, so the
 * menu routes through it instead of running a second one. A build that cannot
 * update itself (development, or a platform outside the packaged feed) says so
 * rather than leaving a click with no visible outcome.
 */
function checkForUpdatesFromMenu(): void {
  const updater = state.updaterService
  if (!updater) return
  if (!updater.status.canAutoUpdate) {
    void explainUpdatesUnavailable()
    return
  }
  const lifecycle = state.backgroundLifecycle
  if (lifecycle) {
    lifecycle.requestUpdateCheck()
    return
  }
  void updater.updateInBackground().catch((error: unknown) => {
    Logger.error('Update check from the application menu failed', error)
  })
}

/** Tell the user this build updates by hand, and offer the download page. */
async function explainUpdatesUnavailable(): Promise<void> {
  try {
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'Check for Updates',
      message: `${APP_NAME} does not update itself in this build`,
      detail: 'Download the latest release from the website to update this copy.',
      buttons: ['OK', 'Open download page'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (response === 1) await shell.openExternal(`${WEBSITE_URL}/downloads`)
  } catch (error: unknown) {
    Logger.error('Could not explain the update state', error)
  }
}

/** Open a second instance beside this one, sharing the same data. */
function openNewInstance(): void {
  const outcome = spawnNewInstance()
  if (outcome.ok) return
  const detail =
    outcome.reason === 'limit'
      ? `The maximum of ${MAX_INSTANCE_SLOTS} extra instances is already running. Close one and try again.`
      : (outcome.detail ?? 'The new instance could not be started.')
  void dialog
    .showMessageBox({
      type: 'warning',
      title: 'New Instance',
      message: `A second ${APP_NAME} could not be opened`,
      detail,
      buttons: ['OK'],
      noLink: true
    })
    .catch((error: unknown) => {
      Logger.error('Could not report the failed new instance', error)
    })
}

let startupRecoveryTimer: ReturnType<typeof setTimeout> | null = null

void app
  .whenReady()
  .then(async () => {
    // A packaged app carries the branded icon in its own bundle; a development
    // launch runs Electron's stock bundle, so without this the Dock and app
    // switcher show the Electron logo. Set the application icon at runtime
    // instead of rebranding the Electron bundle, which would make a dev launch
    // report itself as packaged.
    if (process.platform === 'darwin' && app.dock && !app.isPackaged) {
      app.dock.setIcon(getAppIconPath())
    }
    // Do not await checks or the optional graph before making updates available.
    void startStartupUpdater(state, storage).catch(() => {})
    // A hung asynchronous initializer must leave a usable update surface too.
    startupRecoveryTimer = setTimeout(() => {
      bootDataGate.close('Workspace initialization did not finish')
      void handleFatalStartup(new Error('Workspace initialization did not finish.'), {
        state,
        database,
        storage
      })
    }, 60_000)
    startupTelemetry.mark('electron:ready')
    // Register this process in the instance registry before any window exists so
    // the close gate can later tell whether other live instances can keep a
    // project's threads running.
    instanceRegistry.start()
    // A login launch in background mode starts windowless: no splash, no window,
    // no renderer process. Everything below still runs   the whole point is a
    // backend that keeps the schedule without a UI. A relaunch that followed a
    // menu bar update is the same: the update must not pop a window at the user.
    // The marker is consumed either way, so a stale one can never hide a later
    // launch. A probe is never hidden: it is a window someone opened to look at
    // behaviour, so it shows itself.
    const relaunchRequested = consumeBackgroundRelaunchMarker()
    const startHidden =
      !backgroundLifecycle.backgroundOptOut && (wasOpenedAtLogin() || relaunchRequested)
    // This is the first post-ready action. Construct and show the native splash
    // immediately, then yield the main event loop until Chromium presents its
    // first frame. Synchronous SQLite/schema work cannot begin before this
    // barrier, so low-end devices always get visual feedback first.
    let splashOutcome = 'skipped'
    if (!startHidden) {
      // macOS starts this process as the bundle's main executable, so the native
      // placeholder has to be spawned from here rather than wrapping the launch.
      startNativeSplashHelper()
      // The supervisor records this phase from the environment it hands over at
      // process entry. macOS only knows once the helper is spawned, and a check
      // taken before that spawn can never be true, so the phase is recorded here
      // too; `mark` keeps it to a single record either way.
      if (hasNativeSplashHandoff()) startupTelemetry.mark('nativeSplash:active')
      const { visualReady: splashVisualReady } = createSplashWindow(
        mainBundleDirectory,
        isProduction
      )
      startupTelemetry.mark('splash:created')
      // The barrier is bounded: the splash shows its background the instant the
      // window exists, so the boot waits only briefly for the logo before it
      // starts storage. The wait is still its own step, because a barrier that
      // publishes minutes of dead time into the phase deltas would hide the very
      // cost this instrumentation exists to expose.
      void splashVisualReady.then((outcome) => {
        // The frame can arrive after the deadline. Record it when it does: the
        // phase reports what painted, not what the boot was willing to wait for.
        if (outcome === 'ready') startupTelemetry.mark('splash:visualReady')
        // The dependency-free placeholder exists to cover the gap until this
        // app's own splash is on screen, so the frame that replaces it is the
        // frame that releases it. Releasing on the boot barrier instead dropped
        // it the instant the helper reported readiness (the helper initialises
        // AppKit well after the 250 ms barrier expires), which blinked the
        // placeholder on screen for a few milliseconds and exposed whatever the
        // window server held for it mid-composite. The teardown stays bounded
        // inside `waitForSplashVisual`: a splash that never paints, or a window
        // closed by the reveal, settles this promise too.
        signalNativeSplashReady()
      })
      splashOutcome = await trackStartupStep('splash:barrier', () =>
        withSplashDeadline(splashVisualReady)
      )
      if (splashOutcome === 'ready') {
        startupTelemetry.mark('splash:visualReady')
      }
    } else {
      // A headless launch paints no splash, so nothing needs covering: release
      // the supervisor's placeholder immediately. A visible launch releases it
      // from the splash's own frame above, never before.
      signalNativeSplashReady()
    }

    // Only after the splash is visibly rendered, wire the durable log sink
    // before any fallible startup work. The error
    // dialog tells the user to "export diagnostics after the app opens", which
    // only works if startup failures are actually persisted   so the log path
    // must be known before `database.init()` can abort the startup chain. The
    // logger owns the per-day folder under it and creates it on first write.
    mkdirSync(storage.resolve(LOGS_DIRECTORY), { recursive: true })
    Logger.initialize(storage.resolve(LOGS_DIRECTORY), {
      appVersion: __CODEINOVEN_APP_VERSION__,
      platform: process.platform,
      platformVersion: process.getSystemVersion(),
      architecture: process.arch,
      electronVersion: process.versions.electron
    })
    // The performance trace writes beside the durable log, through the same
    // storage engine, and starts sampling memory immediately: the boot itself is
    // the first thing worth measuring, and a sampler started after the window
    // appears has already missed the most expensive minute of the session.
    perfTrace.initialize(storage)
    // Snapshots write into the same day folder, so they are pointed at the same
    // storage root the trace uses.
    heapSnapshots.initialize(storage)
    // A shipped build keeps the trace to operations that were actually slow, on a
    // one-minute memory cadence. A checkout or probe launch records everything:
    // that is where a regression has to become visible before it ships.
    const fullTrace = !isShippedBuild()
    perfTrace.setFullTrace(fullTrace)
    startPerfMemorySampling(
      fullTrace ? PERF_MEMORY_INTERVAL_FULL_MS : PERF_MEMORY_INTERVAL_PRODUCTION_MS,
      // Only a build being investigated snapshots itself when it has grown: the
      // capture pauses every window for as long as V8 needs to write the file.
      fullTrace ? HEAP_SNAPSHOT_AUTO_TOTAL_BYTES : undefined
    )
    startMainLoopLagSampling()
    logConfiguredDataRoot()
    if (!startHidden && splashOutcome !== 'ready' && splashOutcome !== 'deadline') {
      Logger.error('Splash did not reach visual readiness before startup continued', {
        outcome: splashOutcome,
        ...paintPathFeatures()
      })
    }

    installApplicationMenu({
      appName: APP_NAME,
      production: isProduction,
      quitApp: quitAppDirectly,
      checkForUpdates: checkForUpdatesFromMenu,
      openSettings: () => revealWindowAndSend('window:openSettings'),
      captureRegion: () => void captureScreenshotForAgent(),
      newInstance: openNewInstance,
      restartWorkspace
    })

    // The window's persisted geometry is a plain file read that needs the config
    // root and nothing else, which makes it the one pre-window step that still
    // has to finish before the window exists. Everything heavier now opens
    // behind it: `createWindow()` runs before storage and SQLite, so the
    // renderer's own multi-second boot overlaps them instead of queueing behind
    // them.
    await trackStartupStep('windowState:load', () => windowStateService.load())

    // The renderer invokes its first config/project/scope/thread reads while its
    // document evaluates, and the window now exists before the data stores are
    // open, so this surface is registered before navigation and every handler
    // waits on the boot-data gate instead of reading a database that is not
    // there yet.
    registerHydrationIpcHandlers(storage, database, bootDataGate.read())
    // The global browser's tab list is durable app state, not browser runtime:
    // the renderer hydrates it while its document evaluates, so it is registered
    // here with the other pre-navigation handlers.
    registerGlobalBrowserIpcHandlers()

    // Storage and database warm-up are independent   run them concurrently.
    //
    // Each branch records its own phase the moment its own work lands, which is
    // the only way the report can attribute the gap: marking both after the
    // pool made `database:ready` a 0 ms delta that folded the whole SQLite open
    // into `storage:ready`. The two launch shapes below share this one step, so
    // a headless launch opens the stores the same way a visible one does.
    const openDataStores = async (): Promise<boolean> => {
      const storageReady = storage.initialize().then(() => startupTelemetry.mark('storage:ready'))
      const databaseReady = trackStartupStep('database:init', () => database.init()).then(() =>
        startupTelemetry.mark('database:ready')
      )
      // Windows/macOS resolve instantly; Linux reads GTK settings. Starting it
      // here guarantees the flag is ready before the renderer asks for it
      // without serializing behind the heavier startup work.
      const trafficLightReady = trackStartupStep('trafficLight:warm', () =>
        warmTrafficLightDetection()
      )
      await Promise.all([storageReady, databaseReady, trafficLightReady])
      // Released for every waiter at once: the hydration reads a renderer issued
      // during its own boot, and the post-paint feature graph, both proceed here.
      bootDataGate.publish(true)
      if (state.startupRecovery) return false
      // Analytics never delays window creation and never runs in a probe.
      usageAnalytics.start(storage, __CODEINOVEN_APP_VERSION__)
      // Load the background preferences, apply the login item, and publish the
      // instance role. This one waits for the database rather than running
      // beside it: its attention pass reads thread state, so arriving before
      // SQLite is open would compute the icon from a database that is not there
      // yet.
      await trackStartupStep('backgroundLifecycle:start', () => backgroundLifecycle.start())
      if (state.startupRecovery) return false
      Logger.info(`${APP_NAME} main process initialized`)
      // The updater is deliberately not awaited here. It was already started
      // unawaited right after `whenReady`, and awaiting it put its cache sweep (a
      // recursive delete of the updater cache and any abandoned install staging)
      // in front of the window creation. The feature boot awaits it before
      // `features:ready`, so no channel is registered late; it simply stops
      // competing with the first paint.
      return true
    }

    // The trusted top-level renderer may capture microphone audio for local
    // dictation. Camera, subframes, foreign documents, and every unrelated
    // permission remain denied, and renderer downloads are denied outright.
    installRendererSessionGuards({
      validator: windowBoundaryValidator,
      getMainWindow: () => state.mainWindow
    })

    // Arm the platform authenticator before any browser tab can issue a passkey
    // request. macOS only, and only in a build that can carry the entitlement.
    installPlatformAuthenticator()

    // Install the `appfile://` preview protocol before the renderer loads: the
    // packaged renderer requests preview images as soon as it hydrates, and if
    // the handler is not yet registered Chromium rejects those early requests
    // with `net::ERR_UNKNOWN_URL_SCHEME`, leaving file-tree images permanently
    // broken. The file service is resolved lazily from bootPostPaintServices.
    // The services it serves from are published by the post-paint boot, which
    // starts after the first paint, so the protocol awaits the boot's gate
    // instead of reading a slot that may still be empty.
    installAppFilePreviewProtocol()

    const bootContext = {
      state,
      storage,
      database,
      isProduction,
      threadCreation,
      threadDeletion,
      onThreadClicked: openThreadFromNotification,
      onFeaturesReady: markWorkspaceReadyIfInteractive
    }

    if (startHidden) {
      // Headless launch: no splash, no window, no renderer. The core service
      // graph boots directly so the scheduler, chat engine, and notifications
      // are live. Window-bound services (browser, PTY) attach the first time a
      // window is opened, from the menu bar or a notification click.
      if (!(await openDataStores())) return
      void import('./bootstrap/post-paint-services')
        .then(({ bootPostPaintServices }) => bootPostPaintServices(bootContext))
        .catch((error: unknown) => {
          state.startupServicesFailed = true
          releaseFeaturesAfterBootFailure()
          Logger.error('Headless service boot failed; background work is degraded', error)
        })
      app.on('activate', () => {
        if (state.quitCleanupStarted) return
        if (BrowserWindow.getAllWindows().length === 0) openMainWindow()
      })
      return
    }

    // Each window waits on its own conversation paint.
    conversationReadyReported = false
    resolveConversationReady = null
    const window = createWindow()
    startupTelemetry.mark('window:created')

    // Failsafe: never let the splash outlive the app even if the renderer
    // never paints (e.g. a script error)   dismiss it after the bounded budget.
    // The budget is generous (60s) because on a low-end machine the renderer
    // legitimately takes a long time to boot; closing early would drop the
    // user onto a bare window while it still loads.
    let documentLoaded = false
    let visualReady = false
    let postVisualServicesStarted = false

    const startPostVisualServices = (force = false): void => {
      if (postVisualServicesStarted || (!force && (!documentLoaded || !visualReady))) return
      // A process that already declared the workspace dead, or began quitting,
      // has nothing left for this graph to serve. Building it anyway imported
      // and constructed every repository and IPC channel inside a process that
      // was tearing down, then reached its own `quitCleanupStarted` check a
      // thousand lines later, after the work had already been done.
      if (state.startupRecovery || state.quitCleanupStarted) return
      postVisualServicesStarted = true
      // All feature service graphs are imported and constructed only after
      // the primary window has both loaded and rendered. This includes the IPC
      // graph, so optional engines never compete with the visible workspace.
      // A failure here degrades the app instead of killing it: the window and
      // already-registered services stay alive, and the failure is fully
      // logged for diagnosis. A background feature failing must never exit
      // the whole app on the user's behalf.
      //
      // The gate is what makes the earlier window safe: the renderer can now
      // paint and announce itself while storage and SQLite are still opening,
      // so the graph waits for the same gate hydration reads wait on instead of
      // constructing every repo against an unopened database.
      void bootDataGate
        .read()
        .then(() => import('./bootstrap/post-paint-services'))
        .then(({ bootPostPaintServices }) => bootPostPaintServices(bootContext))
        .catch((error: unknown) => {
          state.startupServicesFailed = true
          releaseFeaturesAfterBootFailure()
          Logger.error(
            'Post-paint service boot failed; app continues with degraded features',
            error
          )
        })
    }

    const splashFailsafe = setTimeout(() => {
      closeSplash()
      if (!window.isDestroyed() && !window.isVisible()) window.show()
      // These two branches are ordered, not interchangeable. A renderer that
      // never painted is a dead boot: it enters recovery and offers updates.
      // Starting the optional services first built the whole feature graph in
      // that dying process, and its boot then raced the database close of the
      // quit it had just triggered.
      if (!visualReady) {
        void handleFatalStartup(new Error('Workspace renderer did not become ready.'), {
          state,
          database,
          storage
        })
        return
      }
      if (!postVisualServicesStarted) {
        Logger.error(
          'Visual startup milestone timed out; starting optional services in fallback mode'
        )
        startPostVisualServices(true)
      }
    }, 60_000)
    window.webContents.once('did-finish-load', () => {
      documentLoaded = true
      startupTelemetry.mark('renderer:documentLoaded')
      // A hand-off that landed while the renderer was still loading could not
      // be pushed (its listeners did not exist yet) and was not drained either
      // (its mount-time drain had already run). Deliver it now.
      flushOpenedPathsToRenderer(state)
      void completeStartupIfReady()
    })
    // The splash covers the renderer's restore, not an artificial pause: it is
    // dismissed the instant the restored conversation has painted, and every
    // optional surface (the feature graph, the context panel, provider
    // discovery) starts only after that reveal. A renderer that never reports
    // would otherwise strand the user on the splash, so the wait is bounded.
    const CONVERSATION_SPLASH_BUDGET_MS = 4_000
    let conversationFailsafe: ReturnType<typeof setTimeout> | undefined
    let splashRevealed = false
    const revealWorkspace = (): void => {
      if (splashRevealed) return
      splashRevealed = true
      // The moment the user actually sees the app: the splash comes down on a
      // restored conversation. `window:visualReady` is only the first frame of
      // the window, which the splash still covers, so this is the phase the
      // first-paint budget is measured on.
      startupTelemetry.mark('window:revealed')
      if (conversationFailsafe !== undefined) {
        clearTimeout(conversationFailsafe)
        conversationFailsafe = undefined
      }
      closeSplash()
      // Forced: the window is on screen now, so the feature graph must start
      // regardless of which of the two events arrived first. It used to be gated
      // on `documentLoaded && visualReady`, and `did-finish-load` no longer
      // retries the start, so a reveal that beat that event left the whole
      // post-paint graph unstarted: no `registerIpcHandlers`, which silently cost
      // every channel it owns, including `checkpoint:list` and with it the file
      // changes card in every conversation.
      startPostVisualServices(true)
    }
    window.once('ready-to-show', () => {
      visualReady = true
      startupTelemetry.mark('window:visualReady')
      clearTimeout(splashFailsafe)
      if (conversationReadyReported) {
        revealWorkspace()
      } else {
        conversationFailsafe = setTimeout(() => {
          Logger.dev('Conversation restore did not report within the splash budget; revealing')
          revealWorkspace()
        }, CONVERSATION_SPLASH_BUDGET_MS)
        void new Promise<void>((resolve) => {
          resolveConversationReady = resolve
        }).then(() => revealWorkspace())
      }
      void completeStartupIfReady()
    })
    window.once('closed', () => {
      clearTimeout(splashFailsafe)
      if (conversationFailsafe !== undefined) clearTimeout(conversationFailsafe)
      resolveConversationReady = null
      closeSplash()
    })

    app.on('activate', () => {
      // A dock click opens the window when none is open   in background mode that
      // is the normal way back from the menu bar.
      if (state.quitCleanupStarted) return
      if (BrowserWindow.getAllWindows().length === 0) {
        openMainWindow()
      }
    })

    // The window and every listener above exist now, so the data stores open
    // behind a renderer that is already booting. This is the one await the
    // earlier window buys time for: hydration reads and the post-paint graph
    // are parked on the gate until it returns.
    if (!(await openDataStores())) return
  })
  .catch(async (error: unknown) => {
    if (startupRecoveryTimer) clearTimeout(startupRecoveryTimer)
    startupRecoveryTimer = null
    // Nothing will publish the gate after a failed boot, so every hydration
    // read and the parked feature graph are released with the reason instead of
    // waiting for a publish that cannot happen.
    bootDataGate.close('The boot failed before the data stores opened')
    // Keep the updater and a renderer-independent recovery surface alive.
    await handleFatalStartup(error, { state, database, storage })
  })
  .finally(() => {
    if (startupRecoveryTimer) clearTimeout(startupRecoveryTimer)
    startupRecoveryTimer = null
  })

app.on('window-all-closed', () => {
  if (state.startupRecovery) return
  // Background mode keeps the backend alive in the menu bar; a real quit is the
  // menu bar's Quit item, the direct-quit shortcut, or an OS logout. Everything
  // else quits as before. An update install is a real quit too: parking on it
  // would leave the downloaded update unapplied.
  void (async () => {
    if (!state.quitForUpdate && (await state.backgroundLifecycle?.shouldPark())) return
    // Closing the last window (traffic-light close button) fully quits the app.
    // Cmd+Q follows the same path through before-quit → shutdown pipeline →
    // will-quit.
    app.quit()
  })()
})

app.on('before-quit', (event) => {
  if (state.quitCleanupStarted) return
  event.preventDefault()
  // Recovery's native Quit/Restart action is explicit consent; it cannot wait
  // on a renderer confirmation or a database-backed working-thread query.
  if (state.startupRecovery) state.quitConfirmed = true

  // An update install is a real quit, and background mode must not park on it.
  // The flag is read once and cleared here so a restart the user declines leaves
  // the app parkable again on the next close.
  const quitForUpdate = state.quitForUpdate
  state.quitForUpdate = false

  void (async () => {
    // Cmd+Q parks in background mode instead of quitting. Only the menu bar's
    // Quit item (or OS logout) sets `quitConfirmed` and reaches the real shutdown.
    // An update install is the exception: it must restart the app to apply, so it
    // never parks.
    if (!state.quitConfirmed && !quitForUpdate && (await state.backgroundLifecycle?.shouldPark())) {
      const window = state.mainWindow
      if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
        // The renderer still owns the unsaved-file gate, so the same confirmation
        // round-trip runs   marked as a park, and answered with `app:parkWindow`.
        await requestCloseConfirmation({
          state,
          database,
          window,
          park: true,
          browser: state.browserService,
          backgroundWorkThreads: () => state.chatEngine?.threadsWithBackgroundWork() ?? []
        })
      }
      return
    }

    // Hard failsafe: a wedged renderer must never hold quit hostage. Arm it on
    // every before-quit so the process is guaranteed to converge on exit even
    // when the confirmation round-trip never completes.
    armQuitFailsafe(state)

    // If the user hasn't explicitly approved a force close, gate the quit on the
    // close-confirmation flow (which proceeds immediately when nothing is working).
    if (!state.quitConfirmed) {
      // The install this quit belongs to must stop counting down while the user is
      // being asked: the prompt is progress, not a wedged installer.
      state.updaterService?.pauseInstallQuitWatchdog()
      await requestCloseConfirmation({
        state,
        database,
        window: state.mainWindow,
        install: quitForUpdate,
        browser: state.browserService,
        backgroundWorkThreads: () => state.chatEngine?.threadsWithBackgroundWork() ?? []
      })
      return
    }
    state.quitCleanupStarted = true
    usageAnalytics.stop()

    // Notify every window that the application is shutting down so the
    // renderer can unsubscribe from IPC events and release resources.
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        sendToRenderer(win.webContents, 'window:beforeQuit')
      }
    }

    // Nothing disarms the timer on this path, on purpose. A pipeline that
    // completes re-arms it as the teardown watchdog, which only the process
    // exiting clears; a pipeline that throws never reached that handover, so the
    // deadline armed before it stays the one that converges on exit. Clearing it
    // here is what used to leave a stalled exit with no deadline at all.
    void runShutdownPipeline({ state, windowStateService, database }).catch((error: unknown) => {
      Logger.error('Shutdown pipeline failed', error)
    })
  })().catch((error: unknown) => {
    Logger.error('Quit handling failed', error)
  })
})

app.on('will-quit', () => {
  // Final synchronous cleanup   the app has committed to terminating. Commit
  // any pending renderer storage here as the last line of defense against a
  // force-exit losing the session's localStorage writes.
  flushSessionStorage()
  setNotificationService(null)
  // The trace is queued, not immediate: without this the last two hundred
  // milliseconds of a session   the part where the app was being quit because
  // it had become unusable   is the part that never reaches disk.
  stopPerfMemorySampling()
  stopMainLoopLagSampling()
  void perfTrace.flush()
})
