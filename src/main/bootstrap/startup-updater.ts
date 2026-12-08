import type { BootstrapState } from './bootstrap-state'
import type { StorageEngine } from '../storage/storage-engine'
import { Logger } from '../system/logger'
import { app } from 'electron'
import os from 'node:os'
import { cleanUpdaterCache } from '../notifications/updater-cache-cleanup'
import { getAppCacheDir, resolveUpdaterCacheLocation } from '../notifications/updater-download'
import { purgeAbandonedInstallStaging } from '../notifications/updater-install-recovery'
import { isExtraInstanceLaunch } from '../system/instance-slots'
import { localAiDownloadsInFlight } from '../local-ai/local-ai-downloads'
import { getCapturingTabsReport } from '../browser/browser-capture-report'

const starting = new WeakMap<BootstrapState, Promise<void>>()

/** Updates must not depend on SQLite, renderer hydration or optional engines. */
export function startStartupUpdater(state: BootstrapState, storage: StorageEngine): Promise<void> {
  const existing = starting.get(state)
  if (existing) return existing
  const pending = (async () => {
    if (!state.updaterService) {
      const { UpdaterService } = await import('../notifications/updater-service')
      state.updaterService = new UpdaterService(storage)
      let quitWasConfirmed = false
      state.updaterService.attachUpdateQuitHooks({
        begin: () => {
          quitWasConfirmed = state.quitConfirmed
          state.quitForUpdate = true
          // A missing renderer cannot answer a close request. Healthy windows
          // still get their normal unsaved-file confirmation before shutdown.
          const window = state.mainWindow
          if (
            !window ||
            window.isDestroyed() ||
            window.webContents.isDestroyed() ||
            state.startupRecovery
          )
            state.quitConfirmed = true
        },
        end: () => {
          state.quitForUpdate = false
          if (!state.quitCleanupStarted) state.quitConfirmed = quitWasConfirmed
        }
      })
      // Downloads/checks work during initialization; installation waits until
      // activity tracking is ready, or recovery explicitly releases the gate.
      state.updaterService.addActivitySource({
        activeSessionCount: () =>
          state.featuresReady || state.startupRecovery || state.startupServicesFailed ? 0 : 1
      })
      // The browser graph is built after paint, so the source reads it through
      // the bootstrap state and reports nothing until it exists. This is what
      // keeps an unattended install from quitting through a running download.
      state.updaterService.setDownloadActivitySource({
        inFlightDownloads: () => state.browserDownloads?.inFlight() ?? []
      })
      // A Local AI row fetching its weights is the same kind of gate, read the
      // same way: the PTY service is built after paint, so the source reports
      // nothing until it exists instead of capturing a null at startup time.
      state.updaterService.setLocalAiDownloadActivitySource({
        inFlightDownloads: () =>
          state.ptyService ? localAiDownloadsInFlight(state.ptyService.runningCommands()) : []
      })
      // A browser tab in a call is the same kind of gate again: the restart ends
      // its microphone, camera or screen share, which is a meeting the user was
      // in. The browser is built after paint, so it is read through the bootstrap
      // state and reports nothing until it exists.
      state.updaterService.setCaptureActivitySource({
        capturingTabs: () => getCapturingTabsReport(state.browserService)
      })
    }
    // Sweep before checks/downloads can acquire a cache file. Newer pending
    // updates survive startup so interrupted downloads remain resumable.
    const cache = resolveUpdaterCacheLocation()
    if (cache && state.updaterService.status.canAutoUpdate) {
      await cleanUpdaterCache(cache.cacheDir, { installedVersion: app.getVersion() })
      if (process.platform === 'win32')
        await purgeAbandonedInstallStaging({
          platform: process.platform,
          tmpDir: os.tmpdir(),
          cacheHome: getAppCacheDir(process.platform, os.homedir()),
          updaterCacheDir: cache.cacheDir,
          bundleId: null,
          appName: app.getName().toLowerCase()
        })
    }
    // An extra instance (a slot opened from "New Instance") is a secondary window
    // into the same app, so it must not run its own update schedule: that would
    // double every check, and resuming a pending install there would quit a
    // window nobody asked to close. The service still exists, so an explicit
    // check from the application menu or Settings works on demand.
    if (!isExtraInstanceLaunch()) state.updaterService.start()
    // Tray integration is optional and must not hold the independent updater.
    try {
      state.backgroundLifecycle?.setUpdater({
        updateInBackground: async () => {
          await state.updaterService?.updateInBackground()
        },
        status: () => state.updaterService?.status ?? { canAutoUpdate: false, state: 'idle' },
        onStatusChange: (callback) =>
          state.updaterService?.onStatusChange(callback) ?? (() => undefined)
      })
    } catch (error: unknown) {
      Logger.error('Update tray integration failed; independent updates continue', error)
    }
    const { registerUpdaterHandlers } = await import('../ipc/handlers/updater-handlers')
    registerUpdaterHandlers({ updaterService: state.updaterService })
  })().catch((error: unknown) => {
    starting.delete(state)
    Logger.error('Independent updater startup failed; recovery can retry or open downloads', error)
    throw error
  })
  starting.set(state, pending)
  return pending
}
