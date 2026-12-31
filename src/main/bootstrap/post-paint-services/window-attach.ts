/**
 * Window-bound service attachment.
 *
 * The browser, PTY and feature readiness attach to each window as it is
 * created, including a window reopened after the app was parked to the menu bar.
 */

import { BrowserWindow } from 'electron'
import { findBrowserSearchEngine } from '../../../lib/browser-search-engines'
import { sendToRenderer } from '../../ipc/renderer-delivery'
import { BrowserService } from '../../browser/browser-service'
import { BrowserAgentCursorAppearance } from '../../browser/browser-service/browser-agent-cursor-appearance'
import { BrowserDownloadManager } from '../../browser/browser-service/browser-downloads'
import type { DesignService } from '../../design/design-service'
import { Logger } from '../../system/logger'
import type { Database } from '../../database/database'
import type { StorageEngine } from '../../storage/storage-engine'
import type { BootstrapState } from '../bootstrap-state'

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
export async function attachBrowserService(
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
