import { describe, expect, it } from 'vitest'
import {
  getCapturingTabsReport,
  type CapturingTabSource
} from '../../../src/main/browser/browser-capture-report'

interface FakeTab {
  projectId: string
  title: string
  url: string
  activity: { microphoneActive: boolean; cameraActive: boolean; screenActive: boolean }
}

/** A browser shaped enough for the report: tabs, their capture, and their projects. */
function makeSource(tabs: Record<string, FakeTab>, projectNames: Record<string, string> = {}) {
  const entries = new Map(
    Object.entries(tabs).map(([tabId, tab]) => [
      tabId,
      {
        projectId: tab.projectId,
        view: {
          webContents: {
            getTitle: () => tab.title,
            getURL: () => tab.url
          }
        }
      }
    ])
  )
  const source: CapturingTabSource = {
    tabs: entries,
    capture: {
      isCapturing: (tabId) => {
        const activity = tabs[tabId]?.activity
        return activity
          ? activity.microphoneActive || activity.cameraActive || activity.screenActive
          : false
      },
      activity: (tabId) =>
        tabs[tabId]?.activity ?? {
          microphoneActive: false,
          cameraActive: false,
          screenActive: false
        }
    },
    projects: {
      get: async (projectId) => (projectNames[projectId] ? { name: projectNames[projectId] } : null)
    }
  }
  return source
}

const idle = { microphoneActive: false, cameraActive: false, screenActive: false }

describe('getCapturingTabsReport', () => {
  it('lists only the tabs holding a live capture, with their devices', async () => {
    const source = makeSource(
      {
        'tab-call': {
          projectId: 'project-1',
          title: 'Weekly sync',
          url: 'https://meet.example.test/room',
          activity: { microphoneActive: true, cameraActive: true, screenActive: false }
        },
        'tab-idle': {
          projectId: 'project-1',
          title: 'Docs',
          url: 'https://docs.example.test',
          activity: idle
        }
      },
      { 'project-1': 'In-house' }
    )

    expect(await getCapturingTabsReport(source)).toEqual([
      {
        tabId: 'tab-call',
        title: 'Weekly sync',
        projectId: 'project-1',
        projectName: 'In-house',
        microphone: true,
        camera: true,
        screen: false
      }
    ])
  })

  it('lists a screen share too, because closing ends it the same way', async () => {
    const source = makeSource({
      'tab-share': {
        projectId: 'project-1',
        title: 'Design review',
        url: 'https://meet.example.test/room',
        activity: { microphoneActive: false, cameraActive: false, screenActive: true }
      }
    })

    const [tab] = await getCapturingTabsReport(source)
    expect(tab.screen).toBe(true)
    expect(tab.microphone).toBe(false)
  })

  it('falls back to the address while a page has no title yet', async () => {
    const source = makeSource({
      'tab-call': {
        projectId: 'project-1',
        title: '',
        url: 'https://meet.example.test/room',
        activity: { microphoneActive: true, cameraActive: false, screenActive: false }
      }
    })

    expect((await getCapturingTabsReport(source))[0].title).toBe('https://meet.example.test/room')
  })

  it('names the project id when the project is gone, so the tab is never dropped', async () => {
    const source = makeSource({
      'tab-call': {
        projectId: 'deleted-project',
        title: 'Weekly sync',
        url: 'https://meet.example.test/room',
        activity: { microphoneActive: true, cameraActive: false, screenActive: false }
      }
    })

    expect((await getCapturingTabsReport(source))[0].projectName).toBe('deleted-project')
  })

  it('reports nothing before the browser exists and nothing it could not read', async () => {
    expect(await getCapturingTabsReport(null)).toEqual([])
    const broken = makeSource({})
    Object.defineProperty(broken, 'capture', {
      get() {
        throw new Error('browser is gone')
      }
    })
    expect(await getCapturingTabsReport(broken)).toEqual([])
  })
})
