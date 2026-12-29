import { conversationScopeId, ASSISTANT_SPACE_ID } from '../../../lib/types'
import type { BrowserAgentTabClaim, BrowserThreadBrowserPage } from '../../../lib/ipc-contract'
import { GLOBAL_BROWSER_PROJECT_ID } from '../../../lib/ipc-contract'
import { Logger } from '../../system/logger'
import { type BrowserTab } from './browser-types'
import { browserContextKey, type BrowserUtilityPage } from './browser-validation'
import type { BrowserService } from '../browser-service'

/**
 * One row of the strip, as an agent is told about it.
 *
 * `owner` says whose page it is in the words the model can act on, and `mounted`
 * separates a tab with a live view from a page this conversation was given that
 * would be restored on its address the moment an operation reaches it.
 */
export interface BrowserAgentTabInfo {
  tabId: string
  url: string
  title: string
  owner: 'agent' | 'assistant' | 'user' | 'work'
  projectId: string
  threadId: string
  active: boolean
  mounted: boolean
  boxId: string | null
  /** Whether this is the page the call that produced the list already targets. */
  isTarget: boolean
}

/**
 * Which browser page a conversation is about.
 *
 * A thread browser is shared by a conversation and its agent, so the app reports the
 * page in use and this unit answers where that page is   for a conversation's own
 * assistant chat, for a thread's browser, and for the agent that asks about it.
 */

/**
 * What `browser-service-conversation-pages` reads off the browser service.
 *
 * Each member is the service's own declaration, so this unit and the composition
 * root cannot drift apart: a changed signature is a compile error here.
 */
export interface ConversationPagesHost {
  readonly activeTabId: BrowserService['activeTabId']
  readonly agentPageTargets: BrowserService['agentPageTargets']
  readonly agentTabClaimOwners: BrowserService['agentTabClaimOwners']
  readonly agentTabIds: BrowserService['agentTabIds']
  readonly agentTabLastUsed: BrowserService['agentTabLastUsed']
  readonly agentUserPageTabIds: BrowserService['agentUserPageTabIds']
  readonly assistantPageTabIds: BrowserService['assistantPageTabIds']
  readonly ensureTab: BrowserService['ensureTab']
  readonly load: BrowserService['load']
  readonly parkTab: BrowserService['parkTab']
  readonly tabs: BrowserService['tabs']
  readonly tabHistoryUrlFor: BrowserService['tabHistoryUrlFor']
  readonly threadBrowserPages: BrowserService['threadBrowserPages']
  readonly threads: BrowserService['threads']
  readonly validateTabNavigationUrl: BrowserService['validateTabNavigationUrl']
}

export class BrowserServiceConversationPages {
  constructor(private readonly host: ConversationPagesHost) {}

  /**
   * Every tab this browser has open, as an agent is told about them.
   *
   * An agent that cannot see the strip guesses at it, opens a second copy of a page
   * the user is already on, or answers "no page of your own" while the page it needs
   * is one tab away. So the whole strip is reported, each row labelled with who it
   * belongs to, and the id the `page: "tab"` form accepts comes back with it. The
   * rows are the tabs this process has mounted for this conversation's project, plus
   * any page this conversation was given that is not mounted yet, which is the one
   * case worth naming without opening it.
   */
  async agentTabList(input: {
    projectId: string
    threadId: string
    contextKey: string
  }): Promise<BrowserAgentTabInfo[]> {
    const ownedTabId = this.host.agentTabIds.get(input.contextKey) ?? null
    const assistantTabIds = new Set(this.host.assistantPageTabIds.values())
    // What a call with no `page` would answer, so the list shows the model which
    // row it is already on. Resolved without mounting anything: listing the strip
    // must never cost a process.
    const defaultTargetId =
      ownedTabId ??
      this.host.agentUserPageTabIds.get(input.contextKey) ??
      (await this.liveConversationPage(input.projectId, input.threadId))?.tabId ??
      (await this.threadBrowserPage(input.projectId, input.threadId))?.tabId ??
      this.host.assistantPageTabIds.get(input.threadId) ??
      null
    const rows: BrowserAgentTabInfo[] = []
    for (const [tabId, tab] of this.host.tabs) {
      if (tab.projectId !== input.projectId && tabId !== ownedTabId && !assistantTabIds.has(tabId))
        continue
      const contents = tab.view.webContents
      const live = !contents.isDestroyed()
      rows.push({
        tabId,
        url: live ? contents.getURL() : '',
        title: live ? contents.getTitle() : '',
        owner: this.tabOwner(tabId, ownedTabId, assistantTabIds, tab),
        projectId: tab.projectId,
        threadId: tab.threadId,
        active: tabId === this.host.activeTabId,
        mounted: true,
        boxId: tab.boxId,
        isTarget: tabId === defaultTargetId
      })
    }
    // A page this conversation was given that has no view yet is still real: it is
    // restored on its own address the moment something reads it, and the agent
    // should know it exists before it opens a second copy of that site.
    const assigned = await this.threadBrowserPage(input.projectId, input.threadId)
    if (assigned && !this.host.tabs.get(assigned.tabId)) {
      rows.push({
        tabId: assigned.tabId,
        url: assigned.url,
        title: '',
        owner: 'user',
        projectId: assigned.projectId,
        threadId: assigned.threadId,
        active: false,
        mounted: false,
        boxId: assigned.boxId,
        isTarget: assigned.tabId === defaultTargetId
      })
    }
    return rows
  }

  /** Who one tab belongs to, in the words the answer uses. */
  private tabOwner(
    tabId: string,
    ownedTabId: string | null,
    assistantTabIds: ReadonlySet<string>,
    tab: BrowserTab
  ): BrowserAgentTabInfo['owner'] {
    if (tabId === ownedTabId) return 'agent'
    if (assistantTabIds.has(tabId)) return 'assistant'
    if (tab.design || tab.composition) return 'work'
    return 'user'
  }

  /**
   * The tab a `page: "tab"` call names, when it is a tab of this conversation's own
   * browser.
   *
   * A tab id is opaque, so it is checked against what this browser holds rather
   * than trusted: a page from another project, or one this process never mounted, is
   * not a target. A tab the user has open but this process has no view for is mounted
   * exactly as an assigned page is, so "read the tab I am looking at" answers even
   * right after a restart.
   */
  async namedTab(
    input: { projectId: string; threadId: string; contextKey: string },
    tabId: string
  ): Promise<{ tabId: string; tab: BrowserTab; attached: boolean } | null> {
    const ownedTabId = this.host.agentTabIds.get(input.contextKey) ?? null
    const live = this.host.tabs.get(tabId)
    if (live) {
      const assistantBound = [...this.host.assistantPageTabIds.values()].includes(tabId)
      if (live.projectId !== input.projectId && !assistantBound) return null
      return { tabId, tab: live, attached: tabId !== ownedTabId }
    }
    const assigned = await this.threadBrowserPage(input.projectId, input.threadId)
    if (!assigned || assigned.tabId !== tabId) return null
    const restored = await this.conversationPageTab(input.projectId, input.threadId)
    return restored ? { ...restored, attached: true } : null
  }

  /**
   * The page tab a browser assistant conversation answers about, when the tab is
   * live.
   *
   * A binding whose tab is gone (closed or never created in this process) reads
   * as no binding rather than as an error, so an operation reports that it has no
   * page to read instead of failing a turn over a tab the user closed.
   */
  attachedPageTab(threadId: string): BrowserTab | null {
    return this.boundConversationPage(threadId)?.tab ?? null
  }

  /**
   * The live page a browser tab's own assistant conversation is bound to.
   *
   * A browser conversation is opened about a tab, so the app binds the two in
   * `assistantPageTabIds` instead of filing a thread-browser assignment: there is
   * no strip assignment to file, because the conversation *is* that tab's page.
   * A binding whose tab was put to sleep is restored on the address its stack kept,
   * because the page the user's conversation is about is not something a sweep gets
   * to take away: without this a hibernated assistant tab read as "the page the user
   * is on is not loaded right now" for the rest of the conversation.
   */
  private boundConversationPage(threadId: string): { tabId: string; tab: BrowserTab } | null {
    const tabId = this.host.assistantPageTabIds.get(threadId)
    if (!tabId) return null
    const tab = this.host.tabs.get(tabId)
    if (tab) return { tabId, tab }
    return this.restoreBoundPage(threadId, tabId)
  }

  /** Mount a browser conversation's page again, on the address it was left on. */
  private restoreBoundPage(
    threadId: string,
    tabId: string
  ): { tabId: string; tab: BrowserTab } | null {
    const url = this.host.tabHistoryUrlFor(tabId)
    if (!url) return null
    try {
      const validated = this.host.validateTabNavigationUrl(GLOBAL_BROWSER_PROJECT_ID, null, url)
      const tab = this.host.ensureTab(tabId, GLOBAL_BROWSER_PROJECT_ID, threadId, null)
      tab.initialNavigationStarted = true
      this.host.parkTab(tabId)
      this.host.load(tabId, validated)
      return { tabId, tab }
    } catch (error: unknown) {
      Logger.dev(
        'A browser conversation page could not be restored after it was put to sleep:',
        error
      )
      return null
    }
  }

  /**
   * The tab one browser utility call works on.
   *
   * Three kinds of page answer here, and `attached` is what tells the caller them
   * apart, because they are not interchangeable (see
   * {@link ATTACHED_PAGE_READ_OPERATIONS}):
   *
   *   - the page the agent opened and owns (`open`), which it edits freely;
   *   - the page assigned to this conversation by its thread browser, which is the
   *     page the user gave it and is therefore attached;
   *   - the page a browser tab's assistant conversation is bound to, which is the
   *     same rule for the global browser's strips.
   *
   * `page` picks between the first and the second, and it is honoured exactly: an
   * agent that asks for its own page is not handed the user's. The assigned page is
   * the default when the agent owns none, and `"user"` asks for it explicitly, so an
   * agent that opened a page of its own can still reach the one that holds the
   * user's session.
   *
   * `"user"` stays on the tab this conversation first resolved while that tab
   * lives: the strip it belongs to is shared by the project's threads and moves
   * whenever the user opens or switches to another tab, and that must never
   * redirect an agent that is mid-flow onto the user's current tab. `"strip"` is
   * the explicit way to follow what the strip is showing right now, and it moves
   * the pin onto that tab.
   */
  async utilityTarget(input: {
    projectId: string
    threadId: string
    contextKey: string
    page: BrowserUtilityPage | null
    tabId?: string | null
  }): Promise<{ tabId: string; tab: BrowserTab; attached: boolean } | null> {
    const target = await this.resolveTarget(input)
    if (target) {
      const contents = target.tab.view.webContents
      this.host.agentPageTargets.set(input.contextKey, {
        tabId: target.tabId,
        url: contents.isDestroyed() ? '' : contents.getURL()
      })
      // Remember what this conversation was given, so the page survives the app
      // dropping the binding (a panel closing, a turn where no strip is on screen)
      // while the tab itself lives on. Only a tab the user closed is forgotten.
      // Reading a named tab is a one-off visit and does not move the conversation's
      // own page, and an explicitly chosen strip tab does move it.
      if (
        input.page !== 'agent' &&
        input.page !== 'tab' &&
        this.host.agentTabIds.get(input.contextKey) !== target.tabId
      ) {
        this.host.agentUserPageTabIds.set(input.contextKey, target.tabId)
      }
      // The tab says which conversation is on it, not which one opened it: a
      // project's threads share one strip, so the page one thread opened is
      // regularly the page another thread's agent was handed.
      this.host.agentTabClaimOwners.set(target.tabId, {
        projectId: input.projectId,
        threadId: input.threadId
      })
    }
    return target
  }

  /** What the previous call for this context worked on, if any. */
  previousPageTarget(contextKey: string): { tabId: string; url: string } | null {
    return this.host.agentPageTargets.get(contextKey) ?? null
  }

  /**
   * The tabs whose downloads belong to this conversation's own browser work.
   *
   * Used to scope the download list an agent reads: a project's threads share one
   * strip, so the project's whole download list would show a sibling thread's
   * files, and the conversation only needs the ones from pages it owns, was given,
   * or is reading.
   */
  async conversationTabIds(input: {
    projectId: string
    threadId: string
    contextKey: string
  }): Promise<string[]> {
    const ids = new Set<string>()
    const owned = this.host.agentTabIds.get(input.contextKey)
    if (owned) ids.add(owned)
    const pinned = this.host.agentUserPageTabIds.get(input.contextKey)
    if (pinned) ids.add(pinned)
    const assigned = await this.liveConversationPage(input.projectId, input.threadId)
    if (assigned) ids.add(assigned.tabId)
    const bound = this.host.assistantPageTabIds.get(input.threadId)
    if (bound) ids.add(bound)
    for (const [tabId, owner] of this.host.agentTabClaimOwners) {
      if (owner.projectId === input.projectId && owner.threadId === input.threadId) ids.add(tabId)
    }
    return [...ids]
  }

  /** The tab one browser utility call resolves to, before the ledger is updated. */
  private async resolveTarget(input: {
    projectId: string
    threadId: string
    contextKey: string
    page: BrowserUtilityPage | null
    tabId?: string | null
  }): Promise<{ tabId: string; tab: BrowserTab; attached: boolean } | null> {
    const ownedTabId = this.host.agentTabIds.get(input.contextKey)
    const owned = ownedTabId ? this.host.tabs.get(ownedTabId) : undefined
    const ownedTarget =
      owned && ownedTabId ? { tabId: ownedTabId, tab: owned, attached: false } : null
    if (input.page === 'tab') {
      return input.tabId ? await this.namedTab(input, input.tabId) : null
    }
    if (input.page === 'agent') return ownedTarget ?? (await this.reviveOwnedPage(input))
    if (input.page === 'strip') {
      const strip = await this.stripPage(input.projectId, input.threadId, input.contextKey)
      return strip ? { ...strip, attached: strip.tabId !== ownedTabId } : null
    }
    if (input.page === 'user') {
      const user = await this.userPage(input.projectId, input.threadId, input.contextKey)
      return user ? { ...user, attached: user.tabId !== ownedTabId } : null
    }
    if (ownedTarget) return ownedTarget
    const revived = await this.reviveOwnedPage(input)
    if (revived) return revived
    const user = await this.userPage(input.projectId, input.threadId, input.contextKey)
    if (user) return { ...user, attached: user.tabId !== ownedTabId }
    return null
  }

  /**
   * Put this conversation's own page back after it was put to sleep or evicted.
   *
   * A page the agent is mid-flow on is not a tab the user asked to close, so losing
   * its view must not lose the conversation's page: the id it owns survives the
   * hibernation, and this restores it on the address the conversation last used, the
   * same way an assigned page is restored. Only a page with neither a live view nor
   * a last address is genuinely gone, and only then does a call answer that the
   * conversation has no page of its own.
   */
  private async reviveOwnedPage(input: {
    projectId: string
    threadId: string
    contextKey: string
  }): Promise<{ tabId: string; tab: BrowserTab; attached: boolean } | null> {
    const tabId = this.host.agentTabIds.get(input.contextKey)
    if (!tabId) return null
    const last = this.host.agentPageTargets.get(input.contextKey)
    const url = last && last.tabId === tabId ? last.url : ''
    if (url === '') return null
    try {
      const boxId = await this.conversationBoxFor(input.projectId, input.threadId)
      const validated = this.host.validateTabNavigationUrl(input.projectId, boxId, url)
      const tab = this.host.ensureTab(tabId, input.projectId, input.threadId, boxId)
      tab.initialNavigationStarted = true
      this.host.parkTab(tabId)
      this.host.load(tabId, validated)
      return { tabId, tab, attached: false }
    } catch (error: unknown) {
      Logger.dev('An agent page could not be restored after it was put to sleep:', error)
      return null
    }
  }

  /**
   * The page `"user"` addresses: the tab this conversation first resolved, pinned
   * while it lives, else the page the strip is on now (or the browser
   * conversation's bound page).
   *
   * The pin comes first so the user opening the browser and switching to another
   * tab cannot silently redirect the conversation's next operation onto that tab.
   */
  private async userPage(
    projectId: string,
    threadId: string,
    contextKey: string
  ): Promise<{ tabId: string; tab: BrowserTab } | null> {
    return (
      this.pinnedConversationPage(contextKey) ??
      (await this.conversationPageTab(projectId, threadId)) ??
      this.boundConversationPage(threadId)
    )
  }

  /**
   * The page `"strip"` addresses: whatever this conversation's thread browser is
   * showing right now, or the page a browser conversation is bound to.
   *
   * The binding comes first so an explicit strip call follows the user's tab
   * switches, and the pin is only a fallback when the strip has no page to name.
   */
  private async stripPage(
    projectId: string,
    threadId: string,
    contextKey: string
  ): Promise<{ tabId: string; tab: BrowserTab } | null> {
    return (
      (await this.conversationPageTab(projectId, threadId)) ??
      this.pinnedConversationPage(contextKey) ??
      this.boundConversationPage(threadId)
    )
  }

  /**
   * The page this conversation last worked on, while that tab is live.
   *
   * A tab the user closed is not an error and not a stale answer: the pin is
   * dropped here, and that close is the one case that earns a new tab. Nothing here
   * ever keeps naming a page that is gone.
   */
  private pinnedConversationPage(contextKey: string): { tabId: string; tab: BrowserTab } | null {
    const tabId = this.host.agentUserPageTabIds.get(contextKey)
    if (!tabId) return null
    const tab = this.host.tabs.get(tabId)
    if (tab) return { tabId, tab }
    this.host.agentUserPageTabIds.delete(contextKey)
    return null
  }

  /**
   * The box (cookie jar) one conversation's browser is using, when it has a page.
   *
   * A tab's jar is fixed when it is created, so this is what a page the agent opens
   * has to use: the user may have moved this conversation onto the personal box to
   * bring a signed-in session into it, and a page opened into the conversation's own
   * empty jar would see none of that session.
   */
  async conversationBoxFor(projectId: string, threadId: string): Promise<string | null> {
    return (await this.threadBrowserPage(projectId, threadId))?.boxId ?? null
  }

  /**
   * File the page one conversation's thread browser is on.
   *
   * The app reports this, never an agent operation: it is the user pointing a
   * conversation at a tab, and it is per conversation so that browsing in one
   * thread can never reassign another thread's page.
   */
  async bindConversationPage(
    projectId: string,
    threadId: string,
    page: BrowserThreadBrowserPage
  ): Promise<void> {
    this.host.threadBrowserPages.set(await this.conversationPageKey(projectId, threadId), page)
  }

  /** Drop that binding, for a conversation whose thread browser holds no page. */
  async unbindConversationPage(projectId: string, threadId: string): Promise<void> {
    this.host.threadBrowserPages.delete(await this.conversationPageKey(projectId, threadId))
  }

  /**
   * Every tab an agent is working on, and the conversation that took it.
   *
   * Both kinds of claim are here: the tab an agent opened for itself and the page a
   * conversation was assigned. A tab the user opened and handed to a thread's agent
   * is claimed the moment that agent works on it, which is what the strip's badge
   * reports. The owner ledger says which conversation that was, because a project's
   * threads share one strip and the tab's own thread is only the one that opened it.
   * A closed tab drops out because its entry is gone.
   *
   * Each claim carries when the agent last used the tab, which is the agent half of
   * the strip's own idle clock: a page an agent is mid-flow on must not be put to
   * sleep behind its next step.
   */
  agentTabClaims(): BrowserAgentTabClaim[] {
    const claims: BrowserAgentTabClaim[] = []
    const claimFor = (tabId: string, projectId: string, threadId: string): void => {
      claims.push({
        tabId,
        projectId,
        threadId,
        lastUsedAt: this.host.agentTabLastUsed.get(tabId) ?? 0
      })
    }
    for (const [tabId, owner] of this.host.agentTabClaimOwners) {
      if (!this.host.tabs.has(tabId)) {
        this.host.agentTabClaimOwners.delete(tabId)
        continue
      }
      claimFor(tabId, owner.projectId, owner.threadId)
    }
    const claimed = new Set(claims.map((claim) => claim.tabId))
    for (const tabId of [
      ...this.host.agentTabIds.values(),
      ...this.host.agentUserPageTabIds.values()
    ]) {
      // The owner ledger above is the live answer. These two hold what a
      // conversation may reach, which survives a tab that no operation of this
      // process has touched yet, so they only fill in what it does not know.
      if (claimed.has(tabId)) continue
      const tab = this.host.tabs.get(tabId)
      if (!tab) continue
      claimed.add(tabId)
      claimFor(tabId, tab.projectId, tab.threadId)
    }
    return claims
  }

  /**
   * The page one conversation's thread browser is assigned, when it is live.
   *
   * Used for what an answer advertises rather than for what it does, so it never
   * mounts anything: telling an agent about a page must not cost a process.
   */
  async liveConversationPage(
    projectId: string,
    threadId: string
  ): Promise<{ tabId: string; tab: BrowserTab } | null> {
    const binding = await this.threadBrowserPage(projectId, threadId)
    if (!binding) return null
    const tab = this.host.tabs.get(binding.tabId)
    return tab ? { tabId: binding.tabId, tab } : null
  }

  /**
   * The page one conversation's thread browser is on, mounted when this process
   * holds no view for its tab.
   *
   * A tab the user left in the thread browser across a restart has no page until
   * something shows it. It is mounted offscreen and put back on its address,
   * exactly as an agent's own `open` mounts its page, so the agent can read it
   * without the user's view changing and without taking the tab over.
   */
  async conversationPageTab(
    projectId: string,
    threadId: string
  ): Promise<{ tabId: string; tab: BrowserTab } | null> {
    const binding = await this.threadBrowserPage(projectId, threadId)
    if (!binding) return null
    const live = this.host.tabs.get(binding.tabId)
    if (live) return { tabId: binding.tabId, tab: live }
    // A blank tab has no address to restore, so it has nothing to read either.
    if (binding.url === '') return null
    try {
      const url = this.host.validateTabNavigationUrl(binding.projectId, binding.boxId, binding.url)
      const tab = this.host.ensureTab(
        binding.tabId,
        binding.projectId,
        binding.threadId,
        binding.boxId
      )
      tab.initialNavigationStarted = true
      this.host.parkTab(binding.tabId)
      this.host.load(binding.tabId, url)
      return { tabId: binding.tabId, tab }
    } catch (error: unknown) {
      Logger.dev('A thread browser page could not be mounted for the agent:', error)
      return null
    }
  }

  /**
   * What one conversation's agent is told about the page the thread browser is on
   * when that is not the page that answered.
   *
   * An agent that opened a page of its own would otherwise never learn that the
   * user has one, which is exactly how a signed-in page stayed invisible to it. The
   * hint names the page and the argument that reaches it, and it is empty when the
   * page that answered already is that page.
   */
  async threadBrowserHint(
    projectId: string,
    threadId: string,
    answeredTabId: string | null,
    contextKey: string
  ): Promise<{
    threadBrowser?: {
      tabId: string
      url: string
      title: string
      boxId: string | null
      detail: string
    }
    /** The tab `page "user"` answers, present when the answer came from another. */
    userPage?: { tabId: string; url: string; title: string }
  }> {
    const page = await this.liveConversationPage(projectId, threadId)
    const pinned = this.pinnedConversationPage(contextKey)
    const answered = answeredTabId
    const hint: {
      threadBrowser?: {
        tabId: string
        url: string
        title: string
        boxId: string | null
        detail: string
      }
      userPage?: { tabId: string; url: string; title: string }
    } = {}
    if (pinned && pinned.tabId !== answered) hint.userPage = this.describePage(pinned)
    if (page && page.tabId !== answered) {
      const strip = this.describePage(page)
      hint.threadBrowser = {
        ...strip,
        boxId: page.tab.boxId,
        detail:
          'This conversation\u2019s thread browser is showing this page now. Pass page "strip" to read or act on it, or page "agent" for a page you opened.'
      }
    }
    return hint
  }

  /** What one live tab is showing, as the agent is told about it. */
  private describePage(page: { tabId: string; tab: BrowserTab }): {
    tabId: string
    url: string
    title: string
  } {
    const contents = page.tab.view.webContents
    const url = contents.isDestroyed() ? '' : contents.getURL()
    return {
      tabId: page.tabId,
      url,
      title: contents.isDestroyed() ? url : contents.getTitle()
    }
  }

  /**
   * The binding one conversation's thread browser filed, when the page it names is
   * still one of that conversation's pages.
   *
   * A binding is a reference, not an authority: a page answers only while it
   * belongs to the same browser, so a record that outlived the tab it was filed for
   * can never hand a conversation a page from another project or another hidden
   * container.
   */
  async threadBrowserPage(
    projectId: string,
    threadId: string
  ): Promise<BrowserThreadBrowserPage | null> {
    const page = this.host.threadBrowserPages.get(
      await this.conversationPageKey(projectId, threadId)
    )
    if (!page) return null
    const scope = await this.conversationScope(projectId, threadId)
    return (await this.conversationScope(page.projectId, page.threadId)) === scope ? page : null
  }

  /**
   * The key one conversation's assigned page is filed under.
   *
   * Every thread of a project keeps its own assignment, so the key is the
   * conversation. A hidden container that already groups its conversations into one
   * browser (an assistant's tasks) keeps that grouping, because those threads share
   * one strip and one page by design.
   */
  private async conversationPageKey(projectId: string, threadId: string): Promise<string> {
    const scope = await this.conversationScope(projectId, threadId)
    const grouped = scope !== projectId && scope !== threadId
    return grouped ? scope : browserContextKey(projectId, threadId)
  }

  /**
   * The scope a thread's browsers belong to, as the strip groups its tabs by.
   *
   * A project's threads share one thread browser, an inbox chat owns its own, and
   * an assistant's tasks share the assistant (see `conversationScopeId`). The
   * global browser's own project holds every browser conversation's tabs, so it is
   * never addressed by scope: those pages arrive through
   * `browser:bindAssistantPage`.
   */
  async conversationScope(projectId: string, threadId: string): Promise<string> {
    if (projectId === GLOBAL_BROWSER_PROJECT_ID) return `browser-conversation:${threadId}`
    // Only an assistant's tasks file a browser under something other than the
    // project or the thread, so only there does resolving a scope need the thread
    // row. Reading it on every browser operation would put a database read on the
    // path of every click.
    const assistantId =
      projectId === ASSISTANT_SPACE_ID
        ? ((await this.host.threads.get(threadId))?.assistantId ?? null)
        : null
    return conversationScopeId(projectId, threadId, assistantId)
  }
}
