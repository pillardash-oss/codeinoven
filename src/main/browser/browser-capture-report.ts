/**
 * The one answer to "which browser tabs are still in a call".
 *
 * Two surfaces ask that question and must not be able to disagree: the
 * close/quit gate warns about a meeting it is about to end, and the update gate
 * lists the calls a restart would take down with it. Both read this, so the tabs
 * a user is shown before closing are the tabs they are shown before updating.
 *
 * The capture observer already tracks a live microphone, camera or screen share
 * per tab for the strip indicator. This turns that bookkeeping into the report
 * the prompts render, adding the title and project a reader needs to recognise
 * the tab.
 */

import type { CloseConfirmationTab } from '../../lib/ipc-contract'
import { Logger } from '../system/logger'

/** The browser members this report reads; `BrowserService` satisfies it. */
export interface CapturingTabSource {
  readonly tabs: ReadonlyMap<
    string,
    {
      readonly projectId: string
      readonly view: {
        readonly webContents: {
          getTitle(): string
          getURL(): string
        }
      }
    }
  >
  readonly capture: {
    isCapturing(tabId: string): boolean
    activity(tabId: string): {
      microphoneActive: boolean
      cameraActive: boolean
      screenActive: boolean
    }
  }
  readonly projects: {
    get(projectId: string): Promise<{ name: string } | null>
  }
}

/**
 * Every tab still holding a capture, in tab order.
 *
 * A source that is absent (the browser graph is built after paint) or that fails
 * reports nothing: the gate must never be held open by its own bookkeeping, and
 * the close prompt must never be blocked by a report it could not read.
 */
export async function getCapturingTabsReport(
  source: CapturingTabSource | null | undefined
): Promise<CloseConfirmationTab[]> {
  if (!source) return []
  try {
    const tabs: CloseConfirmationTab[] = []
    for (const [tabId, tab] of source.tabs) {
      if (!source.capture.isCapturing(tabId)) continue
      const activity = source.capture.activity(tabId)
      if (!activity.microphoneActive && !activity.cameraActive && !activity.screenActive) continue
      const contents = tab.view.webContents
      let title = ''
      let url = ''
      try {
        title = contents.getTitle()
        url = contents.getURL()
      } catch {
        // A page whose view is already gone still holds its record for a
        // moment. Its capture is going with it, so the tab is named by project.
      }
      const project = await source.projects.get(tab.projectId)
      tabs.push({
        tabId,
        title: title || url || 'Untitled tab',
        projectId: tab.projectId,
        projectName: project?.name ?? tab.projectId,
        microphone: activity.microphoneActive,
        camera: activity.cameraActive,
        screen: activity.screenActive
      })
    }
    return tabs
  } catch (error) {
    Logger.error('Could not query browser tabs holding a capture', error)
    return []
  }
}
