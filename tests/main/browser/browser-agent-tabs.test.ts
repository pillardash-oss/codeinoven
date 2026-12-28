/**
 * The strip an agent is driving, seen from the agent's side.
 *
 * An agent that cannot see the tabs the user has open guesses at the browser:
 * it answers "you have no page of your own" while its page is one call from
 * coming back, and it never reads the tab the user is actually looking at. These
 * tests hold the two halves of the fix: every tab is listed with who owns it and
 * an id an operation can name, and a page that was put to sleep is mounted again
 * on the address the conversation last used instead of being reported as gone.
 */
import { describe, expect, it } from 'vitest'

import {
  BrowserServiceConversationPages,
  type ConversationPagesHost
} from '../../../src/main/browser/browser-service/browser-service-conversation-pages'
import { browserContextKey } from '../../../src/main/browser/browser-service/browser-validation'
import type { BrowserTab } from '../../../src/main/browser/browser-service/browser-types'

const PROJECT_ID = 'project-one'
const OTHER_PROJECT_ID = 'project-two'
const THREAD_ID = 'thread-one'
const CONTEXT_KEY = browserContextKey(PROJECT_ID, THREAD_ID)

interface FakeTabInput {
  projectId?: string
  threadId?: string
  url: string
  title?: string
  design?: boolean
}

function fakeTab(input: FakeTabInput): BrowserTab {
  return {
    projectId: input.projectId ?? PROJECT_ID,
    threadId: input.threadId ?? THREAD_ID,
    boxId: 'box-default',
    design: input.design ? { folder: '/designs/one' } : null,
    composition: null,
    view: {
      webContents: {
        isDestroyed: () => false,
        getURL: () => input.url,
        getTitle: () => input.title ?? input.url
      }
    }
  } as unknown as BrowserTab
}

function makePages(input: { tabs: Record<string, BrowserTab>; activeTabId?: string | null }) {
  const tabs = new Map(Object.entries(input.tabs))
  const loads: Array<{ tabId: string; url: string }> = []
  const parked: string[] = []
  const mounted: string[] = []
  const host = {
    activeTabId: input.activeTabId ?? null,
    agentPageTargets: new Map<string, { tabId: string; url: string }>(),
    agentTabClaimOwners: new Map(),
    agentTabIds: new Map<string, string>(),
    agentTabLastUsed: new Map<string, number>(),
    agentUserPageTabIds: new Map<string, string>(),
    assistantPageTabIds: new Map<string, string>(),
    ensureTab: (tabId: string, projectId: string, threadId: string, boxId: string | null) => {
      mounted.push(tabId)
      const tab = fakeTab({ projectId, threadId, url: '' })
      tab.boxId = boxId
      tabs.set(tabId, tab)
      return tab
    },
    load: (tabId: string, url: string) => {
      loads.push({ tabId, url })
    },
    parkTab: (tabId: string) => {
      parked.push(tabId)
    },
    tabs,
    threadBrowserPages: new Map(),
    threads: new Map(),
    validateTabNavigationUrl: (_projectId: string, _boxId: string | null, url: string) => url
  } as unknown as ConversationPagesHost
  return { pages: new BrowserServiceConversationPages(host), host, loads, parked, mounted }
}

describe('the tabs an agent is told about', async () => {
  it('lists every tab with its owner, its id, and which one is on screen', async () => {
    const { pages, host } = makePages({
      activeTabId: 'tab-user',
      tabs: {
        'tab-user': fakeTab({ url: 'https://example.com/docs', title: 'Docs' }),
        'tab-agent': fakeTab({ url: 'https://example.com/apply', title: 'Apply' }),
        'tab-assistant': fakeTab({ url: 'https://example.com/chat', title: 'Chat' }),
        'tab-design': fakeTab({ url: 'http://127.0.0.1:9/', design: true }),
        'tab-elsewhere': fakeTab({ projectId: OTHER_PROJECT_ID, url: 'https://elsewhere.test' })
      }
    })
    host.agentTabIds.set(CONTEXT_KEY, 'tab-agent')
    host.assistantPageTabIds.set('browser-conversation-one', 'tab-assistant')

    const rows = await pages.agentTabList({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY
    })

    expect(rows.map((row) => row.tabId)).toEqual([
      'tab-user',
      'tab-agent',
      'tab-assistant',
      'tab-design'
    ])
    expect(rows.find((row) => row.tabId === 'tab-user')).toMatchObject({
      owner: 'user',
      active: true,
      mounted: true
    })
    expect(rows.find((row) => row.tabId === 'tab-agent')).toMatchObject({
      owner: 'agent',
      isTarget: true
    })
    expect(rows.find((row) => row.tabId === 'tab-assistant')?.owner).toBe('assistant')
    expect(rows.find((row) => row.tabId === 'tab-design')?.owner).toBe('work')
    // Another project's tab is not this conversation's browser.
    expect(rows.some((row) => row.tabId === 'tab-elsewhere')).toBe(false)
  })

  it('names the page this conversation was given before it is mounted', async () => {
    const { pages, host } = makePages({ tabs: {} })
    host.threadBrowserPages.set(CONTEXT_KEY, {
      tabId: 'tab-assigned',
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      url: 'https://example.com/given',
      boxId: null
    })

    const rows = await pages.agentTabList({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY
    })

    expect(rows).toEqual([
      expect.objectContaining({
        tabId: 'tab-assigned',
        url: 'https://example.com/given',
        owner: 'user',
        mounted: false,
        isTarget: true
      })
    ])
  })

  it('reads the user tab a call names, and treats it as attached', async () => {
    const { pages } = makePages({
      tabs: { 'tab-user': fakeTab({ url: 'https://example.com/docs' }) }
    })

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'tab',
      tabId: 'tab-user'
    })

    expect(target?.tabId).toBe('tab-user')
    expect(target?.attached).toBe(true)
  })

  it('refuses a tab id that is not this conversation\u2019s browser', async () => {
    const { pages } = makePages({
      tabs: { 'tab-elsewhere': fakeTab({ projectId: OTHER_PROJECT_ID, url: 'https://x.test' }) }
    })

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'tab',
      tabId: 'tab-elsewhere'
    })

    expect(target).toBeNull()
  })
})

describe('the tabs whose downloads belong to one conversation', async () => {
  it('covers the page it owns, the one it was given and the ones it is reading', async () => {
    const { pages, host } = makePages({
      tabs: { 'tab-agent': fakeTab({ url: 'https://example.com/a' }) }
    })
    host.agentTabIds.set(CONTEXT_KEY, 'tab-agent')
    host.agentUserPageTabIds.set(CONTEXT_KEY, 'tab-given')
    host.agentTabClaimOwners.set('tab-read', { projectId: PROJECT_ID, threadId: THREAD_ID })
    host.agentTabClaimOwners.set('tab-sibling', { projectId: PROJECT_ID, threadId: 'thread-two' })

    const ids = await pages.conversationTabIds({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY
    })

    expect(ids).toContain('tab-agent')
    expect(ids).toContain('tab-given')
    expect(ids).toContain('tab-read')
    expect(ids).not.toContain('tab-sibling')
  })
})

describe('the page a conversation resolved stays its page when the strip moves', async () => {
  /**
   * The user opening the browser and switching to another tab in the shared
   * project strip must not redirect a conversation's next operation onto that
   * tab: `page "user"` stays on the tab it resolved while that tab lives, and
   * `page "strip"` is the explicit way to follow the strip's current tab.
   */
  it('keeps the resolved page while the strip switches, until page "strip" is asked for', async () => {
    const { pages, host } = makePages({
      tabs: {
        'tab-resolved': fakeTab({ url: 'https://example.com/a', title: 'A' }),
        'tab-other': fakeTab({ url: 'https://example.com/b', title: 'B' })
      }
    })
    host.threadBrowserPages.set(CONTEXT_KEY, {
      tabId: 'tab-resolved',
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      url: 'https://example.com/a',
      boxId: 'box-default'
    })

    const first = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: null
    })
    expect(first?.tabId).toBe('tab-resolved')

    // The user opens the browser and switches to another tab in the same strip.
    host.threadBrowserPages.set(CONTEXT_KEY, {
      tabId: 'tab-other',
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      url: 'https://example.com/b',
      boxId: 'box-default'
    })

    const defaultNext = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: null
    })
    expect(defaultNext?.tabId).toBe('tab-resolved')

    const explicitUser = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'user'
    })
    expect(explicitUser?.tabId).toBe('tab-resolved')

    const listed = await pages.agentTabList({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY
    })
    expect(listed.find((row) => row.isTarget)?.tabId).toBe('tab-resolved')

    const strip = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'strip'
    })
    expect(strip?.tabId).toBe('tab-other')

    // Asking for the strip is how the agent deliberately moves its own page.
    const afterStrip = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: null
    })
    expect(afterStrip?.tabId).toBe('tab-other')
  })

  it('re-resolves to the strip page once the pinned tab is closed', async () => {
    const { pages, host } = makePages({
      tabs: {
        'tab-resolved': fakeTab({ url: 'https://example.com/a' }),
        'tab-other': fakeTab({ url: 'https://example.com/b' })
      }
    })
    host.threadBrowserPages.set(CONTEXT_KEY, {
      tabId: 'tab-resolved',
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      url: 'https://example.com/a',
      boxId: 'box-default'
    })
    await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'user'
    })

    host.tabs.delete('tab-resolved')
    host.threadBrowserPages.set(CONTEXT_KEY, {
      tabId: 'tab-other',
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      url: 'https://example.com/b',
      boxId: 'box-default'
    })

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'user'
    })
    expect(target?.tabId).toBe('tab-other')
  })
})

/** A "browser tab" project thread keeps its downloads to itself. */
describe('the page an agent owns after it was put to sleep', async () => {
  it('is mounted again on the address the conversation last used', async () => {
    const { pages, host, loads, mounted } = makePages({ tabs: {} })
    host.agentTabIds.set(CONTEXT_KEY, 'tab-agent')
    // Last call this conversation made on the page, recorded by `utilityTarget`.
    host.agentPageTargets.set(CONTEXT_KEY, { tabId: 'tab-agent', url: 'https://example.com/a' })

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'agent'
    })

    expect(target?.tabId).toBe('tab-agent')
    expect(target?.attached).toBe(false)
    expect(mounted).toEqual(['tab-agent'])
    expect(loads).toEqual([{ tabId: 'tab-agent', url: 'https://example.com/a' }])
  })

  it('restores the page a call with no page asks for, instead of reporting none', async () => {
    const { pages, host, loads } = makePages({ tabs: {} })
    host.agentTabIds.set(CONTEXT_KEY, 'tab-agent')
    host.agentPageTargets.set(CONTEXT_KEY, { tabId: 'tab-agent', url: 'https://example.com/b' })

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: null
    })

    expect(target?.tabId).toBe('tab-agent')
    expect(loads).toEqual([{ tabId: 'tab-agent', url: 'https://example.com/b' }])
  })

  it('reports nothing to restore when the page has no address', async () => {
    const { pages, host, mounted } = makePages({ tabs: {} })
    host.agentTabIds.set(CONTEXT_KEY, 'tab-agent')

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      contextKey: CONTEXT_KEY,
      page: 'agent'
    })

    expect(target).toBeNull()
    expect(mounted).toEqual([])
  })
})

describe('a hibernation keeps the page a conversation owns', async () => {
  /**
   * Just enough of the browser service for one destroy.
   *
   * `closeTab` tidies a great many registries; the two that these assertions read
   * are the maps this test supplies, and everything else only has to exist.
   */
  function destroyHarness() {
    const agentTabIds = new Map([[CONTEXT_KEY, 'tab-agent']])
    const threadBrowserPages = new Map([
      [
        CONTEXT_KEY,
        {
          tabId: 'tab-agent',
          projectId: PROJECT_ID,
          threadId: THREAD_ID,
          url: 'https://example.com/a',
          boxId: null
        }
      ]
    ])
    const assistantPageTabIds = new Map([['browser-conversation', 'tab-assistant']])
    const tabs = new Map<string, BrowserTab>()
    const tab = {
      projectId: PROJECT_ID,
      threadId: THREAD_ID,
      boxId: null,
      design: null,
      composition: null,
      consoleEntries: [],
      view: {
        webContents: {
          id: 7,
          isDestroyed: () => false,
          close: () => undefined,
          getURL: () => 'https://example.com/a',
          getTitle: () => 'A'
        }
      }
    } as unknown as BrowserTab
    const noop = (): void => undefined
    const host = {
      activeTabId: null,
      activeTabBounds: null,
      displayedTab: null,
      targetUrlTabId: null,
      focusedChromeTabId: null,
      keyboardOwnerTabId: null,
      restorePageFocusTabId: null,
      pendingShow: null,
      agentReveals: new Map(),
      agentTabClaimOwners: new Map([['tab-agent', { projectId: PROJECT_ID, threadId: THREAD_ID }]]),
      agentTabIds,
      agentTabLastUsed: new Map([['tab-agent', 1]]),
      assistantPageTabIds,
      capture: { forget: noop },
      captureTabHistory: noop,
      childTabOpeners: new Map(),
      dismissStatusOverlay: noop,
      dropPendingPark: noop,
      extensionNavigationUrls: new Map(),
      extensions: { onJarEmptied: async () => undefined },
      findSessions: { take: noop },
      forgetParked: noop,
      injectedDialogLabels: new Map(),
      inspector: { forget: noop },
      jarHasLivePage: () => true,
      lastScreenshot: new Map(),
      linkPeek: { release: noop },
      notifyExtensionTab: noop,
      pageKeys: { release: noop },
      peekTabs: new Map(),
      pendingPermissions: new Map(),
      playheads: new Map(),
      popupWindows: { closeForTab: noop },
      requestPanelShortcut: noop,
      resolvePermission: noop,
      scrollbarStyles: new Map(),
      sidePanels: { closeForTab: noop },
      stage: { release: noop },
      stashClosedTabHistory: noop,
      tabHistory: { forget: noop, recordFor: () => null },
      tabs,
      threadBrowserPages
    }
    return { host, tabs, tab, agentTabIds, threadBrowserPages, assistantPageTabIds }
  }

  it('keeps its own page and the assistant binding on a sleep', async () => {
    const { BrowserServiceTabs } =
      await import('../../../src/main/browser/browser-service/browser-service-tabs')
    const { host, tabs, tab, agentTabIds, threadBrowserPages, assistantPageTabIds } =
      destroyHarness()
    const service = new BrowserServiceTabs(host as never)
    tabs.set('tab-agent', tab)
    tabs.set('tab-assistant', { ...tab, view: tab.view })

    service.destroy('tab-agent', 'hibernated')

    expect(agentTabIds.has(CONTEXT_KEY)).toBe(true)
    expect(threadBrowserPages.has(CONTEXT_KEY)).toBe(true)
    expect(assistantPageTabIds.has('browser-conversation')).toBe(true)
  })

  it('forgets both when the tab is really closed', async () => {
    const { BrowserServiceTabs } =
      await import('../../../src/main/browser/browser-service/browser-service-tabs')
    const { host, tabs, tab, agentTabIds, threadBrowserPages } = destroyHarness()
    const service = new BrowserServiceTabs(host as never)
    tabs.set('tab-agent', tab)

    service.destroy('tab-agent', 'closed')

    expect(agentTabIds.has(CONTEXT_KEY)).toBe(false)
    expect(threadBrowserPages.has(CONTEXT_KEY)).toBe(false)
  })
})
