/**
 * Ordered disposal executed once the quit lifecycle begins.
 *
 * 1. Renderer notification + 500ms grace period
 * 2. PTY sessions destroyed
 * 3. Notification service stopped
 * 4. Chat engine / driver processes disposed
 * 5. Log buffer flushed
 * 6. app.quit()   re-enters before-quit, but the guard skips cleanup
 *    and Electron proceeds to close windows → will-quit → exit.
 */

import { flushBrowserSessionCookies } from '../browser/browser-service/browser-session-cookies'
import { app } from 'electron'
import type { Database } from '../database/database'
import { flushDraftWrites } from '../chat/draft-commit-gate'
import {
  setBackgroundTray,
  setNotificationService,
  setPowerWakeService
} from '../chat/thread-events'
import { instanceRegistry } from '../system/instance-registry'
import { instanceEventBus } from '../system/instance-event-bus'
import { Logger } from '../system/logger'
import type { WindowStateService } from '../system/window-state'
import { trustedIpcMain as ipcMain } from '../ipc/trusted-ipc-main'
import type { BootstrapState } from './bootstrap-state'
import { armTeardownWatchdog, flushSessionStorage, TEARDOWN_GRACE_MS } from './quit-lifecycle'
import { sharedLocalAiRuntimeRegistry } from '../local-ai/local-ai-runtime-registry'
import { terminateQuitWorkers } from '../system/quit-worker-sweep'

export interface ShutdownContext {
  state: BootstrapState
  windowStateService: WindowStateService
  database: Database
}

export async function runShutdownPipeline(context: ShutdownContext): Promise<void> {
  const { state, database } = context
  // This is the single deliberate-shutdown funnel (tray Quit, a confirmed force
  // close, Cmd+Q with background mode off). Record that the exit is on purpose
  // before the harness is killed, so the next launch settles any turn left in
  // flight as a clean app-closed stop instead of a crash failure. A crash or a
  // power loss never reaches here, so its orphans keep the crash wording.
  try {
    await state.cleanShutdownStore?.record()
  } catch (error) {
    Logger.error('Clean-shutdown marker write failed during shutdown:', error)
  }
  // Give the renderer a moment to process window:beforeQuit.
  await new Promise<void>((resolve) => setTimeout(resolve, 500))

  try {
    state.updaterService?.stop()
  } catch (error) {
    Logger.error('Updater service cleanup failed during shutdown:', error)
  }

  try {
    state.skillUpdateService?.stop()
  } catch (error) {
    Logger.error('Skill update service cleanup failed during shutdown:', error)
  }

  try {
    // Awaited so the quit does not race the hangup: a server that is only signalled
    // as the process exits keeps its port after the app is gone.
    await state.ptyService?.destroyAll()
  } catch (error) {
    Logger.error('PTY cleanup failed during shutdown:', error)
  }

  try {
    state.notificationService?.stop()
  } catch (error) {
    Logger.error('Notification service cleanup failed during shutdown:', error)
  }
  setNotificationService(null)
  setPowerWakeService(null)
  setBackgroundTray(null)
  try {
    state.powerWakeService?.stop()
  } catch (error) {
    Logger.error('Power-wake cleanup failed during shutdown:', error)
  }

  try {
    state.retryScheduler?.dispose()
  } catch (error) {
    Logger.error('Retry scheduler cleanup failed during shutdown:', error)
  }

  try {
    state.connectivity?.stop()
    state.connectivity = null
  } catch (error) {
    Logger.error('Connectivity cleanup failed during shutdown:', error)
  }

  try {
    state.heartbeatScheduler?.dispose()
  } catch (error) {
    Logger.error('Heartbeat scheduler cleanup failed during shutdown:', error)
  }

  try {
    state.assistantScheduler?.dispose()
  } catch (error) {
    Logger.error('Assistant scheduler cleanup failed during shutdown:', error)
  }

  try {
    state.stopFollowUpOwnershipListener?.()
    state.stopFollowUpOwnershipListener = null
    state.followUpService?.dispose()
    // A wake armed moments before the quit must reach the file, or the next
    // launch has no idea the user was promised one.
    await state.followUpService?.flush()
  } catch (error) {
    Logger.error('Follow-up scheduler cleanup failed during shutdown:', error)
  }

  try {
    state.cioCleanup?.stop()
  } catch (error) {
    Logger.error('CIO Cleanup cleanup failed during shutdown:', error)
  }

  try {
    state.powerMonitorService?.stop()
    state.powerMonitorService = null
  } catch (error) {
    Logger.error('Power monitor cleanup failed during shutdown:', error)
  }

  try {
    state.backgroundLifecycle?.stop()
    state.backgroundLifecycle = null
  } catch (error) {
    Logger.error('Background lifecycle cleanup failed during shutdown:', error)
  }

  try {
    await state.backgroundRunLedger?.flush()
    state.backgroundRunLedger = null
    await state.autoAnswerStore?.flush()
    state.autoAnswerStore = null
  } catch (error) {
    Logger.error('Background-run ledger flush failed during shutdown:', error)
  }

  try {
    state.modelPricingService?.stop()
  } catch (error) {
    Logger.error('Model pricing cleanup failed during shutdown:', error)
  }

  try {
    // Before the browser's sessions are torn down, keep every running download:
    // Chromium deletes a running download's file as its session goes away, so its
    // bytes are paused and moved aside here, and the records that point at them
    // are written. The next launch offers to resume them.
    await state.browserDownloads?.prepareForQuit()
  } catch (error) {
    Logger.error('Browser downloads could not be kept for a later resume:', error)
  }

  try {
    // Commit every open tab's Back/Forward stack before the views are closed.
    // `dispose()` closes them, which takes each stack with it, so this is the
    // one write that has to be awaited rather than merely started: the process
    // is about to stop giving the coalescing clock any time at all.
    await state.browserService?.flushTabHistory()
  } catch (error) {
    Logger.error('Browser tab history could not be committed during shutdown:', error)
  }

  try {
    await flushBrowserSessionCookies()
  } catch (error: unknown) {
    Logger.error('Browser cookie flush failed during shutdown:', error)
  }

  try {
    state.browserService?.dispose()
  } catch (error) {
    Logger.error('Browser service cleanup failed during shutdown:', error)
  } finally {
    // Detached even when the teardown threw, so no other part of the shutdown
    // path can reach a destroyed window through a half-torn-down service.
    state.browserService = null
  }

  try {
    state.browserDownloads?.dispose()
    state.browserDownloads = null
  } catch (error) {
    Logger.error('Browser download cleanup failed during shutdown:', error)
  }

  try {
    await state.computerUsePipService?.dispose()
  } catch (error) {
    Logger.error('Computer-use PiP service cleanup failed during shutdown:', error)
  }

  try {
    const { disposeDisplayRuntime } = await import('../display/display-runtime')
    await disposeDisplayRuntime()
  } catch (error) {
    Logger.error('Display preview cleanup failed during shutdown:', error)
  }

  try {
    ipcMain.removeHandler('prototypePreview:getOrigin')
    state.chatEngine?.setPrototypePreviewRegistrar(null)
    await state.prototypePreviewService?.dispose()
    state.prototypePreviewService = null
  } catch (error) {
    Logger.error('Prototype preview service cleanup failed during shutdown:', error)
  }

  try {
    await state.directoryPreviewService?.dispose()
    state.directoryPreviewService = null
  } catch (error) {
    Logger.error('Directory preview service cleanup failed during shutdown:', error)
  }

  try {
    await state.artifactPreviewService?.dispose()
    state.artifactPreviewService = null
  } catch (error) {
    Logger.error('Artifact preview service cleanup failed during shutdown:', error)
  }

  try {
    state.unregisterSpeechIpc?.()
    state.unregisterSpeechIpc = null
    await state.speechService?.dispose()
    state.speechService = null
  } catch (error) {
    Logger.error('Speech service cleanup failed during shutdown:', error)
  }

  try {
    state.unregisterSearchIpc?.()
    state.unregisterSearchIpc = null
    await state.searchService?.dispose()
    state.searchService = null
  } catch (error) {
    Logger.error('Search service cleanup failed during shutdown:', error)
  }

  try {
    // Every local inference server the app spawned is journaled, and this is
    // where the journal is drained: the registry ends each process it still owns
    // instead of leaving it to a kill on the next launch.
    await sharedLocalAiRuntimeRegistry().dispose()
  } catch (error) {
    Logger.error('Local AI runtime cleanup failed during shutdown:', error)
  }

  // A take-over pass must never start while the process is shutting down.
  state.stopInstanceTakeOverListener?.()
  state.stopInstanceTakeOverListener = null

  // The sweep watches the thread corpus, so it must stop before the rows it
  // would read are closed out from under it.
  state.stopCoordinatorChildSettleSweep?.()
  state.stopCoordinatorChildSettleSweep = null

  state.foreignRuns?.dispose()
  state.foreignRuns = null
  state.crossInstanceThreads?.dispose()
  state.crossInstanceThreads = null

  state.threadTransfer?.dispose()
  state.threadTransfer = null

  // Close the cross-instance stream sockets and retire this process's endpoint
  // before the registry entry disappears, so a sibling drops a peer it can no
  // longer reach instead of writing into a closed socket.
  instanceEventBus.stop()

  // Persist the final window geometry so the next launch restores size, position,
  // and maximized state exactly as the user left them.
  try {
    await context.windowStateService.persistNow(state.mainWindow)
  } catch (error) {
    Logger.error('Window state flush failed during shutdown:', error)
  }

  // When another live instance can continue the project's threads, this
  // instance exits without disposing the chat engine   disposal kills every
  // agent-owned harness process, which would destroy threads the surviving
  // instance is still working on. The threads' durable state lives in the
  // shared DB, so the other instance resumes them seamlessly.
  if (!instanceRegistry.hasOtherLiveInstance()) {
    try {
      await state.chatEngine?.dispose()
    } catch (error) {
      Logger.error('Chat engine disposal failed during shutdown:', error)
    }
  }

  try {
    await Logger.flush()
  } catch {
    // Logger may already be flushed; nothing more can be written.
  }

  try {
    // Flush any in-flight thread draft commits BEFORE the database closes so a
    // debounced draft write delivered during the quit grace period can never
    // land on an already-closed database.
    await flushDraftWrites()
    // Await the graceful database close (typed worker shutdown acknowledged +
    // primary connection closed) so app.quit() never races the storage teardown.
    await database.close()
  } catch (error) {
    Logger.error('Database close failed during shutdown:', error)
  }

  instanceRegistry.stop()

  // A clean quit must commit the renderer's pending localStorage writes too, so
  // the flush runs after the beforeQuit grace period gave the renderer a last
  // chance to write. The will-quit handler flushes again as a final guard.
  flushSessionStorage()

  // A job worker still running is a referenced handle: it keeps this process's
  // event loop alive, so Node's exit waits for it, and one left behind here is a
  // teardown that cannot finish. Bounded and best-effort; whatever still refuses
  // to stop is covered by the teardown watchdog armed below.
  try {
    await terminateQuitWorkers()
  } catch (error) {
    Logger.error('Quit-time worker sweep failed:', error)
  }

  // A packaged smoke run has already proven what it came for (a real window, a
  // rendered frame, hydration, the feature graph, and this disposal pipeline),
  // so it ends here instead of handing the last step to Electron. Electron's
  // teardown after `will-quit` can stall on a bundle that is ad-hoc signed,
  // which is exactly what `ci:local` packages on macOS, and no JavaScript runs
  // once `will-quit` has been emitted   so an in-process
  // watchdog cannot recover from a stalled teardown and the gate waited out its
  // whole timeout instead of reporting a pass. Nothing here belongs to a user
  // profile: the smoke runs against a throwaway config root it deletes.
  if (state.packagedSmokeProofStarted) {
    app.exit(0)
    return
  }

  // Everything this process owned has been disposed by the lines above. What is
  // left is Electron's own exit: window and renderer destruction, session
  // flushes, and finally Node's `Environment::RunCleanup`. No code in this file
  // runs again, so the log gets its last line and the process gets its last
  // deadline before the handover.
  //
  // That deadline is the point: a handle that never closes inside the teardown
  // parks the main thread with no CPU use and no JavaScript left to recover,
  // which is exactly what a hang report captured after this pipeline completed.
  Logger.info('Shutdown pipeline complete   entering process teardown', {
    graceMs: TEARDOWN_GRACE_MS
  })
  await Logger.flush()
  armTeardownWatchdog(state)
  app.quit()
}
