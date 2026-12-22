import { describe, expect, it } from 'vitest'

import {
  BrowserServiceConversationPages,
  type ConversationPagesHost
} from '../../../src/main/browser/browser-service/browser-service-conversation-pages'
import { browserContextKey } from '../../../src/main/browser/browser-service/browser-validation'
import { GLOBAL_BROWSER_PROJECT_ID } from '../../../src/lib/ipc-contract'
import type { BrowserTab } from '../../../src/main/browser/browser-service/browser-types'

const BROWSER_CONVERSATION = 'browser-14a291e1-6109-4462-930f-87a3e39fd4dd'
const PROJECT_ID = GLOBAL_BROWSER_PROJECT_ID
const CONTEXT_KEY = browserContextKey(PROJECT_ID, BROWSER_CONVERSATION)

/** A tab page shaped enough for the page resolution: its address and its title. */
function fakeTab(input: { projectId: string; threadId: string; url: string }): BrowserTab {
  return {
    projectId: input.projectId,
    threadId: input.threadId,
    boxId: 'box-default',
    view: {
      webContents: {
        isDestroyed: () => false,
        getURL: () => input.url,
        getTitle: () => input.url
      }
    }
  } as unknown as BrowserTab
}

function makePages(input: { tabs: Record<string, BrowserTab> }) {
  const tabs = new Map(Object.entries(input.tabs))
  const host = {
    activeTabId: null,
    agentPageTargets: new Map(),
    agentTabClaimOwners: new Map(),
    agentTabIds: new Map<string, string>(),
    agentTabLastUsed: new Map<string, number>(),
    agentUserPageTabIds: new Map<string, string>(),
    assistantPageTabIds: new Map<string, string>(),
    assistantPageTabIdsForTest: undefined,
    ensureTab: () => {
      throw new Error('a resolution test never mounts a tab')
    },
    load: () => {
      throw new Error('a resolution test never loads a page')
    },
    parkTab: () => {
      throw new Error('a resolution test never parks a tab')
    },
    tabs,
    tabHistoryUrlFor: () => null,
    threadBrowserPages: new Map(),
    threads: new Map(),
    validateTabNavigationUrl: () => {
      throw new Error('a resolution test never mounts a tab')
    }
  } as unknown as ConversationPagesHost
  return { pages: new BrowserServiceConversationPages(host), host }
}

describe('the page a browser conversation is given', async () => {
  /**
   * A browser conversation's page arrives through `browser:bindAssistantPage`, not
   * through a thread-browser assignment. Reading only the assignment told the agent
   * the conversation had no page at all while the user was looking at one, and the
   * agent opened a second tab beside the page it had been asked to navigate.
   */
  it('answers page "user" with the page the conversation is bound to', async () => {
    const tab = fakeTab({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      url: 'https://example.com/a'
    })
    const { pages, host } = makePages({ tabs: { 'tab-conversation': tab } })
    host.assistantPageTabIds.set(BROWSER_CONVERSATION, 'tab-conversation')

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      contextKey: CONTEXT_KEY,
      page: 'user'
    })

    expect(target?.tabId).toBe('tab-conversation')
    expect(target?.tab).toBe(tab)
    expect(target?.attached).toBe(true)
  })

  it('answers page "strip" with the same bound page', async () => {
    const tab = fakeTab({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      url: 'https://example.com/a'
    })
    const { pages, host } = makePages({ tabs: { 'tab-conversation': tab } })
    host.assistantPageTabIds.set(BROWSER_CONVERSATION, 'tab-conversation')

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      contextKey: CONTEXT_KEY,
      page: 'strip'
    })

    expect(target?.tabId).toBe('tab-conversation')
  })

  it('keeps a page the conversation was assigned above the bound one', async () => {
    const bound = fakeTab({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      url: 'https://example.com/b'
    })
    const assigned = fakeTab({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      url: 'https://example.com/a'
    })
    const { pages, host } = makePages({ tabs: { 'tab-bound': bound, 'tab-assigned': assigned } })
    host.assistantPageTabIds.set(BROWSER_CONVERSATION, 'tab-bound')
    host.threadBrowserPages.set(`browser-conversation:${BROWSER_CONVERSATION}`, {
      tabId: 'tab-assigned',
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      boxId: 'box-default',
      url: 'https://example.com/a'
    })

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      contextKey: CONTEXT_KEY,
      page: 'user'
    })

    expect(target?.tabId).toBe('tab-assigned')
  })

  it('still answers page "agent" with the page the agent opened', async () => {
    const own = fakeTab({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      url: 'https://example.com/own'
    })
    const bound = fakeTab({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      url: 'https://example.com/a'
    })
    const { host, pages } = makePages({ tabs: { 'tab-own': own, 'tab-bound': bound } })
    host.agentTabIds.set(CONTEXT_KEY, 'tab-own')
    host.assistantPageTabIds.set(BROWSER_CONVERSATION, 'tab-bound')

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      contextKey: CONTEXT_KEY,
      page: 'agent'
    })

    expect(target?.tabId).toBe('tab-own')
  })

  it('reports no page when the bound tab is gone', async () => {
    const { pages, host } = makePages({ tabs: {} })
    host.assistantPageTabIds.set(BROWSER_CONVERSATION, 'tab-closed')

    const target = await pages.utilityTarget({
      projectId: PROJECT_ID,
      threadId: BROWSER_CONVERSATION,
      contextKey: CONTEXT_KEY,
      page: 'user'
    })

    expect(target).toBeNull()
  })
})
