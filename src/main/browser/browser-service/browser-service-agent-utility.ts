import type { PermissionLevel } from '../../../lib/types'
import { GLOBAL_BROWSER_PROJECT_ID } from '../../../lib/ipc-contract'
import { browserActionTargetScript, type BrowserActionTarget } from './browser-action-policy'
import {
  agentCheckScript,
  agentComboboxScript,
  agentEvaluateScript,
  agentFieldValueScript,
  agentFocusScript,
  agentHitTestScript,
  agentQueryScript,
  agentScrollScript,
  agentSelectScript,
  agentPrepareTypingScript,
  agentSnapshotScript,
  agentTypeScript,
  agentListboxOptionsScript,
  agentWaitScript,
  AGENT_REF_ATTRIBUTE,
  BROWSER_WAIT_MAX_TIMEOUT_MS,
  MAX_TEXT_CHARS
} from './browser-agent-page'
import {
  agentCount,
  dragAgentMouse,
  MAX_TYPED_KEYSTROKES,
  normalizeAgentModifiers,
  pressAgentKey,
  sendAgentMouse
} from './browser-agent-input'
import { sendToRenderer } from '../../ipc/renderer-delivery'
import { type BrowserTab } from './browser-types'
import {
  DEFAULT_PARKED_VIEWPORT,
  agentTabIdFor,
  browserContextKey,
  samePageUrl,
  validateAttention,
  validateBrowserUrl,
  validateProjectId,
  validateThreadId,
  validateUtilityPage,
  validateUtilityTabId,
  validateViewportRequest
} from './browser-validation'
import type { BrowserService } from '../browser-service'
import type { AgentTarget } from './browser-service-agent-script'
import type { AgentFrameEntry } from './browser-agent-frames'
import { comboboxOptions, pickComboboxOption, type ComboboxOption } from './browser-agent-combobox'
import { fitSnapshot } from './browser-agent-snapshot-fit'
import { asObject } from './browser-service-common'
import { liveContents, liveWindowContents } from './browser-view-contents'
import {
  ATTACHED_PAGE_MUTATION_OPERATIONS,
  ATTACHED_PAGE_READ_OPERATIONS
} from './browser-service-agent-approval'

/**
 * The browser capability an agent drives.
 *
 * One entry point takes the operation an agent asked for and runs it against a tab's
 * page. Any page action is allowed: a browser assistant that stops to ask before
 * every click is not an assistant, so nothing here is gated.
 */

/** Elements one embedded document reports, so one frame cannot fill the whole read. */
const MAX_FRAME_ELEMENTS = 120
/** Characters of an embedded document's text a snapshot reports. */
const MAX_FRAME_TEXT = 4000
/** Agent pages one project keeps before the least recently used ones are released. */
const AGENT_PAGES_PER_PROJECT = 3
/** How long an agent page may sit unused before the sweep may release it. */
const AGENT_PAGE_IDLE_MS = 10 * 60 * 1000
/** Steps one `run` may carry, so one call is a flow and not a whole program. */
const MAX_RUN_STEPS = 40
/**
 * How long a `navigate` waits for the page it started before answering.
 *
 * Long enough for a real site to commit its document, short enough that a page
 * that never finishes cannot stall the call. The answer reports the address the
 * page reached and whether it is still loading either way.
 */
const NAVIGATE_SETTLE_TIMEOUT_MS = 20_000
/** Fields one query may read from an element, so no answer becomes a dump. */
const MAX_QUERY_FIELDS = 24
/** Characters one property path or style name a query accepts. */
const MAX_QUERY_FIELD_CHARS = 200
/** Characters of markup one query may return for an element. */
const MAX_QUERY_HTML_CHARS = 8000
/** Times a combobox is read while its list fills, and the pause between reads. */
const COMBOBOX_POLL_ATTEMPTS = 12
const COMBOBOX_POLL_INTERVAL_MS = 250

/** One option, and the document that drew it, so it is clicked where it lives. */
interface ComboboxChoice {
  option: ComboboxOption
  entry: AgentFrameEntry
}

/** A pause in the main process, for a list a page fills in its own time. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * What `browser-service-agent-utility` reads off the browser service.
 *
 * Each member is the service's own declaration, so this unit and the composition
 * root cannot drift apart: a changed signature is a compile error here.
 */
export interface AgentUtilityHost {
  readonly activeTabId: BrowserService['activeTabId']
  readonly agentBoundedNumber: BrowserService['agentBoundedNumber']
  readonly agentEntry: BrowserService['agentEntry']
  readonly agentFrames: BrowserService['agentFrames']
  readonly agentPointFrom: BrowserService['agentPointFrom']
  readonly agentSelector: BrowserService['agentSelector']
  readonly agentSignedNumber: BrowserService['agentSignedNumber']
  readonly agentTabClaimOwners: BrowserService['agentTabClaimOwners']
  readonly agentTabClaims: BrowserService['agentTabClaims']
  readonly agentTabIds: BrowserService['agentTabIds']
  readonly agentTabLastUsed: BrowserService['agentTabLastUsed']
  readonly agentTabList: BrowserService['agentTabList']
  readonly agentTarget: BrowserService['agentTarget']
  readonly agentTargetChange: BrowserService['agentTargetChange']
  readonly optionalAgentTarget: BrowserService['optionalAgentTarget']
  readonly serveWorkspacePreview: BrowserService['serveWorkspacePreview']
  readonly runAgentScriptIn: BrowserService['runAgentScriptIn']
  readonly assistantPageTabIds: BrowserService['assistantPageTabIds']
  readonly boxOfExistingTab: BrowserService['boxOfExistingTab']
  readonly closeUnreferencedAgentTabs: BrowserService['closeUnreferencedAgentTabs']
  readonly releaseStaleAgentTabs: BrowserService['releaseStaleAgentTabs']
  readonly captureScreenshot: BrowserService['captureScreenshot']
  readonly clickAgentTarget: BrowserService['clickAgentTarget']
  readonly conversationBoxFor: BrowserService['conversationBoxFor']
  readonly conversationScope: BrowserService['conversationScope']
  readonly conversationTabIds: BrowserService['conversationTabIds']
  readonly downloadsForConversation: BrowserService['downloadsForConversation']
  readonly ensureTab: BrowserService['ensureTab']
  readonly isRelaxed: BrowserService['isRelaxed']
  readonly load: BrowserService['load']
  readonly optionalAgentSelector: BrowserService['optionalAgentSelector']
  readonly paintAgentCursor: BrowserService['paintAgentCursor']
  readonly paintAgentCursorAtElement: BrowserService['paintAgentCursorAtElement']
  readonly parkTab: BrowserService['parkTab']
  readonly parkedViewportFor: BrowserService['parkedViewportFor']
  readonly rememberReveal: BrowserService['rememberReveal']
  readonly requiredInputString: BrowserService['requiredInputString']
  readonly runAgentScript: BrowserService['runAgentScript']
  readonly stage: BrowserService['stage']
  readonly stateFor: BrowserService['stateFor']
  readonly tabs: BrowserService['tabs']
  readonly previousPageTarget: BrowserService['previousPageTarget']
  readonly threadBrowserHint: BrowserService['threadBrowserHint']
  readonly touchParkedTab: BrowserService['touchParkedTab']
  readonly uploadFiles: BrowserService['uploadFiles']
  readonly utilityTabContext: BrowserService['utilityTabContext']
  readonly utilityTarget: BrowserService['utilityTarget']
  readonly waitForTabLoad: BrowserService['waitForTabLoad']
  readonly window: BrowserService['window']
}

/**
 * The control description a page script reported, as a review target.
 *
 * The shape crosses a page boundary, so it is rebuilt field by field rather than
 * trusted: a page that answers with something else yields `null`, which the review
 * treats as an unidentified control.
 */
export function asBrowserActionTarget(value: unknown): BrowserActionTarget | null {
  const record = asObject(value)
  if (!record) return null
  const text = (field: string): string => (typeof record[field] === 'string' ? record[field] : '')
  return {
    tag: text('tag'),
    type: text('type'),
    role: text('role'),
    label: text('label'),
    name: text('name'),
    href: text('href'),
    download: record['download'] === true,
    expanded: record['expanded'] === true,
    formMethod: text('formMethod'),
    formAction: text('formAction')
  }
}

export class BrowserServiceAgentUtility {
  constructor(private readonly host: AgentUtilityHost) {}

  async executeUtility(
    operation: string,
    input: Record<string, unknown>,
    context: {
      projectId: string
      threadId: string
      // Only the upload path consults this. Callers that can never upload (the
      // design and video preview sessions) omit it, and the upload fallback then
      // treats the missing level as review-required rather than full access.
      permissionLevel?: PermissionLevel
      sessionId?: string
    }
  ): Promise<unknown> {
    const projectId = validateProjectId(context.projectId)
    const threadId = validateThreadId(context.threadId)
    const contextKey = browserContextKey(projectId, threadId)
    if (operation === 'open') {
      const url = validateBrowserUrl(this.host.requiredInputString(input, 'url'))
      const attention = validateAttention(input['attention'])
      // One agent page per conversation. A research turn opens several pages, and
      // minting a tab for each one left a renderer process behind every time:
      // 154 processes and 7.8 GB in a five hour session. The tab this
      // conversation already owns is navigated instead, and its id is derived from
      // the conversation so a strip restored after a restart is the same row rather
      // than a second copy of it.
      const existing = this.host.agentTabIds.get(contextKey) ?? null
      const reused = existing !== null && this.host.tabs.has(existing)
      // A project's threads share one strip, so the pages of conversations that
      // finished hours ago are what made it look like agents keep opening tabs. Every
      // open is a chance to let those go, and it happens before this one is chosen so
      // the budget counts the page about to be used.
      this.host.releaseStaleAgentTabs({
        projectId,
        keepTabId: existing ?? agentTabIdFor(projectId, threadId),
        budget: AGENT_PAGES_PER_PROJECT,
        idleMs: AGENT_PAGE_IDLE_MS,
        maxClose: 2
      })
      // A page this conversation was already handed and is already showing needs no
      // second copy of itself in the strip: opening it again means "work on this
      // page", which is what the page is for.
      if (!reused && input['fresh'] !== true) {
        const adopted = await this.adoptOpenPage(projectId, threadId, contextKey, url, attention)
        if (adopted) return adopted
        // A browser conversation is the page it is about: the user opened that tab
        // and asked this conversation about it, so reaching for an address there
        // means pointing that page at it, exactly as typing an address in the tab
        // does. Minting a page of the agent's own left the page the user was
        // looking at untouched and put a second copy in the same box.
        const navigated = await this.openConversationPage(
          projectId,
          threadId,
          contextKey,
          url,
          attention
        )
        if (navigated) return navigated
      }
      const tabId = reused && existing ? existing : agentTabIdFor(projectId, threadId)
      // A tab this conversation has no box for joins the page the user is on,
      // exactly as a new tab in a browser does: same box, same indicator, right
      // beside it in the strip.
      const sourceTabId = this.host.activeTabId ?? undefined
      const boxId =
        (await this.host.conversationBoxFor(projectId, threadId)) ??
        this.host.boxOfExistingTab(tabId) ??
        (sourceTabId ? this.host.boxOfExistingTab(sourceTabId) : null)
      const tab = this.host.ensureTab(tabId, projectId, threadId, boxId)
      tab.initialNavigationStarted = true
      // Mount the tab offscreen before anything else: the page must run whether
      // or not the user ends up looking at it.
      if (!reused) this.host.parkTab(tabId)
      else if (this.host.activeTabId !== tabId && !this.host.stage.isParked(tab.view)) {
        // The parked cap can drop a view off the stage window without freeing it,
        // so a reused tab is mounted again before it navigates.
        this.host.parkTab(tabId)
      }
      this.host.load(tabId, url)
      this.host.agentTabIds.set(contextKey, tabId)
      this.host.agentTabLastUsed.set(tabId, Date.now())
      this.host.agentTabClaimOwners.set(tabId, { projectId, threadId })
      this.publishAgentClaims()
      this.host.closeUnreferencedAgentTabs(contextKey)
      // An opportunistic reveal is skipped once the user has shown twice that
      // they leave agent-opened tabs straight away.
      const relaxed = attention === 'focus' && this.host.isRelaxed(threadId)
      const reveal = attention === 'focus' && !relaxed
      if (reveal) this.host.rememberReveal(tabId, threadId)
      sendToRenderer(liveWindowContents(this.host.window), 'browser:openRequested', url, {
        projectId,
        threadId,
        requestedTabId: tabId,
        ...(sourceTabId ? { sourceTabId } : {}),
        reveal,
        boxId: tab.boxId
      })
      return {
        ...this.host.utilityTabContext(tabId, tab),
        viewport: this.host.parkedViewportFor(tab),
        attention: reveal ? 'focus' : 'background',
        relaxed,
        // Said plainly, because a model that cannot tell an open from a reuse
        // keeps calling open as though each call added a tab.
        reuse: reused ? 'navigated' : 'created',
        detail: reused
          ? 'This is the page this conversation already had: it was navigated, and no new tab was opened. Use navigate to change page from here, and this same page stays the target.'
          : 'This conversation now has one page of its own. Every later operation works on it, and navigate changes it.',
        page: this.host.stateFor(tabId, tab),
        ...(await this.host.threadBrowserHint(projectId, threadId, tabId, contextKey))
      }
    }

    const page = validateUtilityPage(input['page'])
    const namedTabId = validateUtilityTabId(input['tabId'])
    // The strip, read-only and free: an agent that cannot see which tabs are open
    // guesses at the browser it is driving.
    if (operation === 'tabs') {
      return {
        projectId,
        threadId,
        tabs: await this.host.agentTabList({ projectId, threadId, contextKey }),
        ...(await this.host.threadBrowserHint(projectId, threadId, null, contextKey))
      }
    }
    // What this conversation's pages downloaded, with the path each file landed
    // on: an agent-driven download is saved into the scratch pad with no dialog,
    // so this is how the agent finds the file it just asked for.
    if (operation === 'downloads') {
      const tabIds = await this.host.conversationTabIds({ projectId, threadId, contextKey })
      return {
        projectId,
        threadId,
        downloads: this.host.downloadsForConversation(projectId, tabIds).map((download) => ({
          id: download.id,
          url: download.url,
          fileName: download.fileName,
          savePath: download.savePath,
          state: download.state,
          receivedBytes: download.receivedBytes,
          totalBytes: download.totalBytes,
          error: download.error,
          startedAt: download.startedAt
        })),
        ...(await this.host.threadBrowserHint(projectId, threadId, null, contextKey))
      }
    }
    const target = await this.host.utilityTarget({
      projectId,
      threadId,
      contextKey,
      page,
      tabId: namedTabId
    })
    if (!target) {
      // The conversation's browser holding a page this process has not mounted, or
      // a browser conversation's bound page that is not in memory right now, is
      // told exactly that instead of being told to open a page it already has.
      throw new Error(
        page === 'user' || page === 'strip'
          ? 'The thread browser has no page for this conversation right now, so there is nothing to read. Open a page of your own with "open" if you need one.'
          : page === 'agent'
            ? 'You have no page of your own open in this conversation. Open one with "open", or pass page "user" to reach the page the thread browser resolved for you. Opening the address this conversation is already showing returns that page instead of a copy of it; pass fresh: true to open one of your own.'
            : this.host.assistantPageTabIds.has(threadId)
              ? 'The page the user is on is not loaded right now, so it cannot be read. Open a page of your own with "open" if you need one.'
              : 'Open a browser page before using this operation'
      )
    }
    // The strip names the thread behind a tab from this, so it is published the
    // moment an agent takes one, not when the tab's page happens to change.
    this.publishAgentClaims()
    const { tabId, tab, attached } = target
    if (!attached && (tab.projectId !== projectId || tab.threadId !== threadId)) {
      throw new Error('The current browser tab belongs to a different project or thread')
    }
    if (attached && !ATTACHED_PAGE_READ_OPERATIONS.has(operation)) {
      if (!ATTACHED_PAGE_MUTATION_OPERATIONS.has(operation)) {
        throw new Error(
          `The page the user is on is attached for reading (${[...ATTACHED_PAGE_READ_OPERATIONS].join(', ')}), so "${operation}" is unavailable.`
        )
      }
    }
    // The control a mutation acts on, read before it happens, so the answer can
    // report what changed. Nothing is approved: every page action is allowed.
    const reviewedTarget =
      ATTACHED_PAGE_MUTATION_OPERATIONS.has(operation) && operation !== 'upload'
        ? await this.reviewedActionTarget(operation, input, tab)
        : null
    // An operation is a use, whether the page is the agent's own or the one the
    // conversation was handed: it revives a tab the agent owns that was evicted
    // from the parked set or put to sleep, and it resets the clock the strip reads
    // before it sleeps a page. Only an agent-owned page is parked or claimed by
    // that bookkeeping; a page belonging to the user is never parked.
    this.host.agentTabLastUsed.set(tabId, Date.now())
    if (!attached) {
      if (this.host.activeTabId !== tabId && !this.host.stage.isParked(tab.view)) {
        this.host.parkTab(tabId)
      } else {
        this.host.touchParkedTab(tabId)
      }
    }
    const utilityContext = {
      ...this.host.utilityTabContext(tabId, tab),
      // Which page the answer came from, so the agent can tell a page it opened
      // apart from the page the user is reading.
      page: attached ? ('user' as const) : ('agent' as const),
      ...this.movedPageHint(contextKey, tabId),
      ...(await this.host.threadBrowserHint(projectId, threadId, tabId, contextKey))
    }
    if (operation === 'viewport') {
      const viewport = validateViewportRequest(
        input,
        tab.requestedViewport?.viewport ?? DEFAULT_PARKED_VIEWPORT
      )
      tab.requestedViewport = { viewport, at: Date.now() }
      if (this.host.stage.isParked(tab.view)) {
        // Re-park rather than setBounds directly: the stage owns where each
        // parked view sits inside its window.
        this.host.stage.park(tab.view, viewport)
        return { ...utilityContext, viewport, applied: 'parked' }
      }
      return {
        ...utilityContext,
        viewport,
        applied: 'displayed',
        detail:
          'The user is viewing this tab, so it is laid out at the on-screen size right now. This viewport holds until you change it, and it is the size the page renders at the next time the tab is offscreen, however the user had it on screen.'
      }
    }
    if (operation === 'preview') {
      // A page this conversation wrote has no origin of its own, and the browser
      // only opens http(s). Serving the conversation's folder gives the page a
      // URL; `open` then drives it like any other page.
      const result = await this.host.serveWorkspacePreview({
        projectId,
        threadId,
        ...(typeof input['path'] === 'string' && input['path'].trim().length > 0
          ? { path: input['path'] }
          : {})
      })
      return { ...utilityContext, result }
    }
    if (operation === 'navigate') {
      const url = validateBrowserUrl(this.host.requiredInputString(input, 'url'))
      this.host.load(tabId, url)
      // The load is awaited, because a navigate that answers before the document
      // changed reads as success while the next step lands on the previous page: a
      // flow then waits for `complete` on the old document and reports its address
      // as the new one. The wait has a ceiling so a slow site cannot stall the call,
      // and the answer names the address the page actually reached either way.
      await this.host.waitForTabLoad(tabId, NAVIGATE_SETTLE_TIMEOUT_MS)
      const contents = liveContents(tab.view)
      const reached = contents && !contents.isDestroyed() ? contents.getURL() : url
      const loading = contents ? !contents.isDestroyed() && contents.isLoading() : false
      return {
        ...utilityContext,
        url: reached,
        requestedUrl: url,
        loading,
        ...(reached !== url
          ? {
              detail: loading
                ? 'The page is still loading; the address reported is the one it has committed so far.'
                : 'The page followed a redirect or was replaced, so this is the address it actually reached.'
            }
          : {})
      }
    }
    if (operation === 'reload') {
      liveContents(tab.view)?.reload()
      return { ...utilityContext, reloading: true }
    }
    if (operation === 'snapshot') {
      return { ...utilityContext, ...(await this.readSnapshot(tab, input)) }
    }
    if (operation === 'query') {
      return { ...utilityContext, result: await this.readQuery(tab, input) }
    }
    if (operation === 'run') {
      return this.runSteps(input, utilityContext, {
        projectId,
        threadId,
        ...(context.permissionLevel ? { permissionLevel: context.permissionLevel } : {}),
        ...(context.sessionId ? { sessionId: context.sessionId } : {})
      })
    }
    if (operation === 'click') {
      const target = this.host.agentTarget(input, tab.view.webContents)
      const changed = await this.host.agentTargetChange(target, reviewedTarget)
      if (changed) return { ...utilityContext, result: { clicked: false, reason: changed } }
      return { ...utilityContext, result: await this.host.clickAgentTarget(tab, target, input) }
    }
    if (operation === 'type') {
      const target = this.host.agentTarget(input, tab.view.webContents)
      const text = this.host.requiredInputString(input, 'text', true)
      const changed = await this.host.agentTargetChange(target, reviewedTarget)
      if (changed) return { ...utilityContext, result: { typed: false, reason: changed } }
      // A picker keeps only an option it offered, so text typed into one is a query
      // the control throws away. Choosing the option is what the caller meant.
      if (text && input['append'] !== true && input['submit'] !== true) {
        const probe = asObject(
          await this.host.runAgentScriptIn(
            target.entry,
            agentComboboxScript({
              selector: target.selector,
              open: false,
              refPrefix: target.entry.index === 0 ? '' : `f${target.entry.index}`
            })
          )
        )
        if (probe?.['combobox'] === true) {
          const chosen = await this.chooseCombobox(tab, target, text)
          if (chosen) {
            await this.host.paintAgentCursorAtElement(tab, target)
            return {
              ...utilityContext,
              result: { typed: chosen['selected'] === true, picker: true, ...chosen }
            }
          }
        }
      }
      const result = await this.typeWithKeys(tab, target, {
        text,
        append: input['append'] === true
      })
      await this.host.paintAgentCursorAtElement(tab, target)
      if (input['submit'] === true) {
        await pressAgentKey(tab.view.webContents, {
          key: 'Enter',
          modifiers: [],
          times: 1
        })
      }
      return { ...utilityContext, result }
    }
    if (operation === 'press') {
      const contents = tab.view.webContents
      const target = this.host.optionalAgentTarget(input, contents)
      if (target) {
        const focused = await this.host.runAgentScriptIn(
          target.entry,
          agentFocusScript(target.selector)
        )
        if (asObject(focused)?.['focused'] !== true) {
          return {
            ...utilityContext,
            result: { pressed: false, reason: 'the target could not be focused', detail: focused }
          }
        }
        await this.host.paintAgentCursorAtElement(tab, target)
      }
      const result = await pressAgentKey(contents, {
        key: this.host.requiredInputString(input, 'key'),
        modifiers: normalizeAgentModifiers(input['modifiers']),
        times: agentCount(input['times'], 1, 20)
      })
      return {
        ...utilityContext,
        result: { ...result, focused: target?.selector ?? 'current focus' }
      }
    }
    if (operation === 'select') {
      const target = this.host.agentTarget(input, tab.view.webContents)
      const changed = await this.host.agentTargetChange(target, reviewedTarget)
      if (changed) return { ...utilityContext, result: { selected: false, reason: changed } }
      const values = Array.isArray(input['values'])
        ? (input['values'] as unknown[]).filter(
            (value): value is string => typeof value === 'string'
          )
        : []
      const result = asObject(
        await this.host.runAgentScriptIn(
          target.entry,
          agentSelectScript({
            selector: target.selector,
            ...(typeof input['value'] === 'string' ? { value: input['value'] } : {}),
            ...(typeof input['label'] === 'string' ? { label: input['label'] } : {}),
            ...(values.length > 0 ? { values } : {})
          })
        )
      )
      if (result?.['selected'] === true || result?.['reason'] !== 'element is not a select') {
        return { ...utilityContext, result }
      }
      // A portal's picker is an input that owns a listbox, not a `<select>`. Choosing
      // there means opening it, typing the choice so its filter runs, and clicking the
      // option, because the text alone is thrown away the moment the field blurs.
      const query =
        (typeof input['label'] === 'string' ? input['label'] : '') ||
        (typeof input['value'] === 'string' ? input['value'] : '') ||
        values[0] ||
        ''
      const combobox = await this.chooseCombobox(tab, target, query)
      return { ...utilityContext, result: combobox ?? result }
    }
    if (operation === 'check') {
      const target = this.host.agentTarget(input, tab.view.webContents)
      const changed = await this.host.agentTargetChange(target, reviewedTarget)
      if (changed) return { ...utilityContext, result: { checked: false, reason: changed } }
      const result = await this.host.runAgentScriptIn(
        target.entry,
        agentCheckScript({ selector: target.selector, checked: input['checked'] !== false })
      )
      return { ...utilityContext, result }
    }
    if (operation === 'scroll') {
      const contents = tab.view.webContents
      const target = this.host.optionalAgentTarget(input, contents)
      const entry = target?.entry ?? this.host.agentEntry(input, contents)
      const to = input['to'] === 'top' || input['to'] === 'bottom' ? input['to'] : undefined
      const result = await this.host.runAgentScriptIn(
        entry,
        agentScrollScript({
          ...(target ? { selector: target.selector } : {}),
          deltaX: this.host.agentSignedNumber(input['deltaX'], 0),
          deltaY: this.host.agentSignedNumber(input['deltaY'], target || to ? 0 : 600),
          ...(to ? { to } : {})
        })
      )
      return { ...utilityContext, result }
    }
    if (operation === 'mouse') {
      const contents = tab.view.webContents
      const action = input['action']
      if (
        action !== 'move' &&
        action !== 'hover' &&
        action !== 'click' &&
        action !== 'down' &&
        action !== 'up' &&
        action !== 'wheel'
      ) {
        throw new TypeError('action must be move, hover, click, down, up, or wheel')
      }
      const point = await this.host.agentPointFrom(input, tab, 'point')
      const button =
        input['button'] === 'right' || input['button'] === 'middle' ? input['button'] : 'left'
      await sendAgentMouse(contents, {
        action,
        x: point.x,
        y: point.y,
        button,
        clickCount: agentCount(input['clickCount'], 1, 3),
        deltaX: this.host.agentSignedNumber(input['deltaX'], 0),
        deltaY: this.host.agentSignedNumber(input['deltaY'], 0),
        modifiers: normalizeAgentModifiers(input['modifiers'])
      })
      await this.host.paintAgentCursor(tab, point)
      return {
        ...utilityContext,
        result: { action, x: point.x, y: point.y, button, trusted: true }
      }
    }
    if (operation === 'drag') {
      const contents = tab.view.webContents
      const from = await this.host.agentPointFrom(input, tab, 'from')
      const to = await this.host.agentPointFrom(input, tab, 'to')
      const modifiers = normalizeAgentModifiers(input['modifiers'])
      const result = await dragAgentMouse(contents, { from, to, modifiers })
      await this.host.paintAgentCursor(tab, to)
      return {
        ...utilityContext,
        result: {
          ...result,
          from: { x: from.x, y: from.y },
          to: { x: to.x, y: to.y },
          trusted: true
        }
      }
    }
    if (operation === 'wait') {
      const result = await this.host.runAgentScriptIn(
        this.host.agentEntry(input, tab.view.webContents),
        agentWaitScript({
          ...(typeof input['selector'] === 'string' ? { selector: input['selector'] } : {}),
          ...(typeof input['text'] === 'string' ? { text: input['text'] } : {}),
          ...(typeof input['urlIncludes'] === 'string'
            ? { urlIncludes: input['urlIncludes'] }
            : {}),
          ...(input['gone'] === true ? { gone: true } : {}),
          ...(input['visible'] === false ? { visible: false } : {}),
          ...(input['changed'] === true ? { changed: true } : {}),
          timeoutMs: this.host.agentBoundedNumber(
            input['timeoutMs'],
            5000,
            0,
            BROWSER_WAIT_MAX_TIMEOUT_MS
          )
        })
      )
      return { ...utilityContext, result }
    }
    if (operation === 'evaluate') {
      const expression = this.host.requiredInputString(input, 'expression')
      const result = await this.host.runAgentScriptIn(
        this.host.agentEntry(input, tab.view.webContents),
        agentEvaluateScript(expression)
      )
      return { ...utilityContext, result }
    }
    if (operation === 'upload') {
      const result = await this.host.uploadFiles(tabId, tab, input, context.permissionLevel, {
        projectId,
        threadId,
        ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId })
      })
      return { ...utilityContext, result }
    }
    if (operation === 'screenshot') {
      return { ...utilityContext, ...(await this.host.captureScreenshot(tabId, tab, input)) }
    }
    if (operation === 'console') {
      return { ...utilityContext, entries: [...tab.consoleEntries] }
    }
    throw new Error(`In-app browser does not expose the operation "${operation}"`)
  }

  /**
   * Open a page the conversation is already on, instead of a second copy of it.
   *
   * A conversation is handed a page (the thread browser's own, or one it worked on
   * before), and reaching for the same address again is the commonest open there is:
   * the agent read about a page, or the user pointed the strip at it, and the agent
   * then asks for it. Minting a page of its own there puts the same site in the strip
   * twice, once as the page the user is reading and once as the agent's copy, which
   * is duplication nobody asked for and the user has to clean up.
   *
   * The page is only adopted when the conversation owns nothing yet and the page it
   * was handed is showing exactly that address, so this can never take a tab away from
   * an agent that has one, and never diverts an open to a different page. The answer
   * says `reuse: "already-open"` so a caller knows it is working on the page the
   * conversation already had.
   */
  private async adoptOpenPage(
    projectId: string,
    threadId: string,
    contextKey: string,
    url: string,
    attention: 'focus' | 'background'
  ): Promise<Record<string, unknown> | null> {
    const assigned = await this.host.utilityTarget({
      projectId,
      threadId,
      contextKey,
      page: 'user'
    })
    if (!assigned || assigned.attached === false) return null
    const contents = liveContents(assigned.tab.view)
    const current = contents && !contents.isDestroyed() ? contents.getURL() : ''
    if (!samePageUrl(current, url)) return null
    const relaxed = attention === 'focus' && this.host.isRelaxed(threadId)
    const reveal = attention === 'focus' && !relaxed
    sendToRenderer(liveWindowContents(this.host.window), 'browser:openRequested', url, {
      projectId,
      threadId,
      requestedTabId: assigned.tabId,
      reveal,
      boxId: assigned.tab.boxId
    })
    return {
      ...this.host.utilityTabContext(assigned.tabId, assigned.tab),
      url,
      page: 'user',
      attached: true,
      reuse: 'already-open',
      attention: reveal ? 'focus' : 'background',
      relaxed,
      detail:
        'This conversation is already on that page, so no second tab was opened: this is the page shown here, and it stays the target of every later operation. Operations that change it are reviewed. Open a different address, or navigate, to move it elsewhere.'
    }
  }

  /**
   * Point a browser conversation's own page at an address instead of opening a
   * second tab for it.
   *
   * Only a browser conversation qualifies: in an ordinary thread the page the agent
   * opens is its own and the user's page must stay where it is, which is why
   * `adoptOpenPage` refuses to divert an open. Here the tab and the conversation are
   * the same thing, and a page of the agent's own would be a duplicate of the one the
   * user is already reading. `fresh: true` still asks for a page of its own, and a
   * conversation whose tab the user closed keeps the ordinary open path.
   */
  private async openConversationPage(
    projectId: string,
    threadId: string,
    contextKey: string,
    url: string,
    attention: 'focus' | 'background'
  ): Promise<Record<string, unknown> | null> {
    if (projectId !== GLOBAL_BROWSER_PROJECT_ID) return null
    const target = await this.host.utilityTarget({
      projectId,
      threadId,
      contextKey,
      page: 'user'
    })
    if (!target || target.attached === false) return null
    const relaxed = attention === 'focus' && this.host.isRelaxed(threadId)
    const reveal = attention === 'focus' && !relaxed
    this.host.load(target.tabId, url)
    this.host.agentTabLastUsed.set(target.tabId, Date.now())
    this.publishAgentClaims()
    sendToRenderer(liveWindowContents(this.host.window), 'browser:openRequested', url, {
      projectId,
      threadId,
      requestedTabId: target.tabId,
      reveal,
      boxId: target.tab.boxId
    })
    return {
      ...this.host.utilityTabContext(target.tabId, target.tab),
      url,
      viewport: this.host.parkedViewportFor(target.tab),
      attention: reveal ? 'focus' : 'background',
      relaxed,
      page: 'user',
      attached: true,
      reuse: 'navigated',
      detail:
        'This is the page this conversation is about: it was navigated to the address, and no second tab was opened. Every later operation works on it, and navigate changes it from here.',
      ...(await this.host.threadBrowserHint(projectId, threadId, target.tabId, contextKey))
    }
  }

  /** Tell the renderer which tabs agents are on, so a tab can name its thread. */
  private publishAgentClaims(): void {
    sendToRenderer(
      liveWindowContents(this.host.window),
      'browser:agentTabClaimsChanged',
      this.host.agentTabClaims()
    )
  }

  /** Route a browser action through the ledger and confirm consequential effects. */
  /**
   * Choose an option from a combobox, the way a person does.
   *
   * Opening it, typing the choice so its own filter runs, and clicking the option is
   * the only sequence such a control keeps: the text typed into it is a query, not a
   * value, and a picker that filters a long list offers nothing until the query is
   * there. The click goes through the ordinary element path, so a choice inside a
   * frame, under an overlay, or in a portal blade is the same action. `null` means the
   * element is not a combobox at all, and the caller reports what the select said.
   */
  private async chooseCombobox(
    tab: BrowserTab,
    target: AgentTarget,
    query: string
  ): Promise<Record<string, unknown> | null> {
    const contents = tab.view.webContents
    const read = async (open: boolean): Promise<Record<string, unknown> | null> =>
      asObject(
        await this.host.runAgentScriptIn(
          target.entry,
          agentComboboxScript({
            selector: target.selector,
            open,
            refPrefix: target.entry.refPrefix
          })
        )
      )
    const opened = await read(true)
    if (opened?.['found'] === false) return { selected: false, reason: 'not found' }
    if (opened?.['combobox'] !== true) return null
    if (query) {
      const typed = await this.typeWithKeys(tab, target, { text: query, append: false })
      if (typed['typed'] !== true) {
        return {
          selected: false,
          reason: `the picker could not be typed into: ${String(typed['reason'] ?? 'unknown reason')}`
        }
      }
    }
    // The list is read in every document, because a portal draws it in a layer that
    // does not belong to the frame the field lives in.
    const frames = this.host.agentFrames(contents)
    let found: ComboboxChoice[] = []
    let searched = frames
    for (let attempt = 0; attempt < COMBOBOX_POLL_ATTEMPTS; attempt += 1) {
      found = await this.comboboxChoicesAcrossFrames(searched)
      if (found.length > 0) break
      const withList = new Set(found.map((choice) => choice.entry.index))
      if (withList.size > 0) searched = frames.filter((entry) => withList.has(entry.index))
      await delay(COMBOBOX_POLL_INTERVAL_MS)
    }
    const choice = pickComboboxOption(
      found.map((entry) => entry.option),
      query
    )
    if (!choice) {
      return {
        selected: false,
        reason:
          found.length === 0
            ? 'the picker offered no options: its list was not found in any document of the page'
            : 'no option matched what was asked for',
        ...(found.length > 0
          ? { options: found.slice(0, 20).map((entry) => entry.option.label) }
          : {})
      }
    }
    const chosen = found.find((entry) => entry.option.ref === choice.ref)
    if (!chosen) return { selected: false, reason: 'the option went away before it was clicked' }
    await this.host.clickAgentTarget(
      tab,
      { selector: `[${AGENT_REF_ATTRIBUTE}="${choice.ref}"]`, entry: chosen.entry },
      {}
    )
    const after = (await read(false)) ?? {}
    return {
      selected: true,
      via: 'combobox',
      label: choice.label,
      value: String(after['value'] ?? choice.value ?? choice.label),
      ...(chosen.entry.index === 0 ? {} : { frame: chosen.entry.index }),
      ...(after['expanded'] === true ? { stillOpen: true } : {})
    }
  }

  /** The options every document of the page offers right now, each with its frame. */
  private async comboboxChoicesAcrossFrames(frames: AgentFrameEntry[]): Promise<ComboboxChoice[]> {
    const choices: ComboboxChoice[] = []
    for (const entry of frames) {
      const report = asObject(
        await this.host
          .runAgentScriptIn(entry, agentListboxOptionsScript({ refPrefix: entry.refPrefix }))
          .catch(() => null)
      )
      for (const option of comboboxOptions(report)) choices.push({ option, entry })
    }
    return choices
  }

  /**
   * Type the way a hand would: focus the field, then send the text as keystrokes.
   *
   * A page distinguishes a script from a keyboard, so a field written through its value
   * setter never fires the `keydown` a search-as-you-type box, a shortcut handler or a
   * rich editor listens for. The text therefore goes in as real key sequences, up to
   * {@link MAX_TYPED_KEYSTROKES} characters; anything longer, and any text with a line
   * break (Enter submits the form it is typed into), is inserted in one step instead,
   * and the result says which happened.
   */
  private async typeWithKeys(
    tab: BrowserTab,
    target: AgentTarget,
    request: { text: string; append: boolean }
  ): Promise<Record<string, unknown>> {
    const contents = tab.view.webContents
    const prepared = asObject(
      await this.host.runAgentScriptIn(
        target.entry,
        agentPrepareTypingScript({ selector: target.selector, append: request.append })
      )
    )
    if (prepared?.['ok'] !== true) {
      return { typed: false, reason: prepared?.['reason'] ?? 'element is not editable' }
    }
    const typedWithKeys = !/[\r\n]/u.test(request.text)
      ? request.text.slice(0, MAX_TYPED_KEYSTROKES)
      : ''
    const remainder = request.text.slice(typedWithKeys.length)
    for (const character of typedWithKeys) {
      await pressAgentKey(contents, { key: character, modifiers: [], times: 1 })
    }
    if (remainder.length > 0) {
      // Keys already replaced the prepared selection, so only the rest of the text has
      // to append. When no key was sent (a line break, or an empty text that clears the
      // field) the insert carries the caller's own append flag instead.
      await this.host.runAgentScriptIn(
        target.entry,
        agentTypeScript({
          selector: target.selector,
          text: remainder,
          append: request.append || typedWithKeys.length > 0
        })
      )
    }
    const read = asObject(
      await this.host.runAgentScriptIn(target.entry, agentFieldValueScript(target.selector))
    )
    const expected =
      (request.append ? Number(prepared['previousLength'] ?? 0) : 0) + request.text.length
    const length = Number(read?.['length'] ?? 0)
    return {
      typed: true,
      mode: typedWithKeys.length === request.text.length ? 'keys' : 'inserted',
      keystrokes: typedWithKeys.length,
      inserted: remainder.length,
      applied: length === expected,
      length,
      value: read?.['value'] ?? '',
      ...(target.entry.index === 0 ? {} : { frame: target.entry.index }),
      ...(length === expected
        ? {}
        : {
            reason: 'the field did not keep the text it was given; check its type or its validation'
          })
    }
  }

  /**
   * Read the page, every document it is made of, in one call.
   *
   * A page renders its real content inside frames: a portal blade, a payment form,
   * a chat widget. Reading only the top document reported a title and nothing to
   * act on, which is exactly what left an agent clicking at invented coordinates.
   * Every frame is read here with its own reference prefix, so a control inside a
   * frame comes back with a handle that works on its own.
   */
  private async readSnapshot(
    tab: BrowserTab,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const contents = tab.view.webContents
    const interactiveOnly = input['interactiveOnly'] !== false
    const maxElements = this.host.agentBoundedNumber(input['maxElements'], 300, 1, 1000)
    const maxText =
      input['text'] === false ? 0 : this.host.agentBoundedNumber(input['maxText'], 20000, 0, 40000)
    const onlyFrame = typeof input['frame'] === 'number' ? input['frame'] : null
    const entries = this.host
      .agentFrames(contents)
      .filter((entry) => onlyFrame === null || entry.index === onlyFrame)
    const elements: unknown[] = []
    const frames: Record<string, unknown>[] = []
    let remaining = maxElements
    let combined: Record<string, unknown> | null = null
    for (const entry of entries) {
      if (remaining <= 0 && entry.index > 0) break
      const budget = entry.index === 0 ? remaining : Math.min(remaining, MAX_FRAME_ELEMENTS)
      let report: Record<string, unknown> | null
      try {
        report = asObject(
          await this.host.runAgentScriptIn(
            entry,
            agentSnapshotScript({
              interactiveOnly,
              maxElements: Math.max(budget, 1),
              maxText: entry.index === 0 ? maxText : Math.min(maxText, MAX_FRAME_TEXT),
              refPrefix: entry.refPrefix
            })
          )
        )
      } catch (error) {
        frames.push({
          frame: entry.index,
          url: entry.url,
          name: entry.name,
          error: error instanceof Error ? error.message : String(error)
        })
        continue
      }
      if (!report) continue
      const reported = Array.isArray(report['elements']) ? report['elements'] : []
      for (const element of reported) {
        if (remaining <= 0) break
        remaining -= 1
        elements.push(
          entry.index === 0 || !asObject(element)
            ? element
            : { ...asObject(element), frame: entry.index }
        )
      }
      if (entry.index === 0) {
        combined = report
        frames.push({
          frame: 0,
          url: entry.url,
          name: entry.name,
          elements: reported.length
        })
        continue
      }
      frames.push({
        frame: entry.index,
        url: String(report['url'] ?? entry.url),
        name: entry.name,
        title: report['title'] ?? '',
        elements: reported.length,
        ...(typeof report['text'] === 'string' && report['text'].length > 0
          ? { text: report['text'] }
          : {})
      })
    }
    const { snapshot, omitted } = fitSnapshot({
      ...(combined ?? {}),
      count: elements.length,
      elements,
      frames
    })
    return {
      snapshot,
      ...(omitted
        ? {
            omitted,
            narrow:
              'The page did not fit in one answer. Pass frame with a frame number from the frames list to read that document alone, or text: false to keep only the controls.'
          }
        : {}),
      detail:
        'Each element carries ref (pass it as ref to act on that element), its unique CSS selector, its live value, checked state, accessibility state and box, so an action targets exactly what was read. Elements drawn inside a web component carry shadow: true and a selector across the boundary (host >>> inner), and the toolkit resolves them the same way. Elements inside a frame carry a ref prefixed with that frame (f2r7) and work the same way; the frames list names every document that was read, with the text of each embedded one. When the page is showing floating layers (a menu, a picker list, a dialog), they are listed with the ref of their container. query reads one element in full when this summary is not enough.'
    }
  }

  /**
   * Read one element, or a set of them, in full.
   *
   * A snapshot summarises a page so an agent can see what to do next; this answers
   * the next question, which is everything about one element: an attribute no
   * selector names, a computed style, a property the page keeps its state in, or the
   * accessibility description a screen reader would get. It reads through shadow
   * roots, so a control inside a web component is describable at all.
   */
  private async readQuery(
    tab: BrowserTab,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const contents = tab.view.webContents
    const entry = this.host.agentEntry(input, contents)
    const text = (field: string): string | undefined => {
      const value = input[field]
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
    }
    const report = asObject(
      await this.host.runAgentScriptIn(
        entry,
        agentQueryScript({
          ...(text('ref') ? { ref: text('ref') } : {}),
          ...(text('selector') ? { selector: text('selector') } : {}),
          ...(text('text') ? { text: text('text') } : {}),
          ...(text('role') ? { role: text('role') } : {}),
          ...(text('tag') ? { tag: text('tag') } : {}),
          ...(text('scope') ? { scope: text('scope') } : {}),
          pointerTargets: input['pointerTargets'] === true,
          limit: this.host.agentBoundedNumber(input['limit'], 20, 1, 500),
          maxText: this.host.agentBoundedNumber(input['maxText'], 500, 0, MAX_TEXT_CHARS),
          attributes: input['attributes'] !== false,
          properties: this.queryFields(input['properties']),
          style: this.queryFields(input['style']),
          accessibility: input['accessibility'] !== false,
          allProperties: input['allProperties'] === true,
          outerHtml: this.host.agentBoundedNumber(input['outerHtml'], 0, 0, MAX_QUERY_HTML_CHARS)
        })
      )
    )
    const result = report ?? { found: false, count: 0, elements: [] }
    return entry.index === 0 ? result : { ...result, frame: entry.index }
  }

  /** Property paths, style names or attribute names one query may read. */
  private queryFields(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    const fields: string[] = []
    for (const entry of value) {
      if (typeof entry !== 'string') continue
      const trimmed = entry.trim()
      if (trimmed.length === 0 || trimmed.length > MAX_QUERY_FIELD_CHARS) continue
      if (!fields.includes(trimmed)) fields.push(trimmed)
      if (fields.length >= MAX_QUERY_FIELDS) break
    }
    return fields
  }

  /**
   * Run a whole flow in one call.
   *
   * One operation per round trip is what made a five field form five model steps,
   * which is the cost this exists to remove: the steps here carry the same input the
   * single operations take, run in order against one page, and answer with one
   * compact result per step. A step that fails stops the run by default, because a
   * flow that carries on after a failed click acts on a page that is not the one it
   * was written against; `stopOnError: false` keeps going and reports each failure.
   *
   * Each step is one ordinary operation, so it takes the same real input and the same
   * page targeting. Nothing is approved: the whole run is one call and every step in
   * it is allowed.
   */
  private async runSteps(
    input: Record<string, unknown>,
    utilityContext: Record<string, unknown>,
    context: {
      projectId: string
      threadId: string
      permissionLevel?: PermissionLevel
      sessionId?: string
    }
  ): Promise<unknown> {
    const raw = input['steps']
    if (!Array.isArray(raw) || raw.length === 0) {
      throw new TypeError('steps must be a list of {"op": "click", ...} operations to run in order')
    }
    if (raw.length > MAX_RUN_STEPS) {
      throw new TypeError(
        `A run carries at most ${MAX_RUN_STEPS} steps. Split the flow into two calls rather than one long one.`
      )
    }
    const stopOnError = input['stopOnError'] !== false
    const page = input['page']
    const results: Record<string, unknown>[] = []
    let failed = false
    for (const [index, step] of raw.entries()) {
      const record = asObject(step)
      const operation = typeof record?.['op'] === 'string' ? record['op'].trim() : ''
      if (!operation) {
        failed = true
        results.push({ step: index, error: 'each step needs an "op" naming the operation to run' })
        if (stopOnError) break
        continue
      }
      if (operation === 'run') {
        failed = true
        results.push({ step: index, op: operation, error: 'a run cannot contain another run' })
        if (stopOnError) break
        continue
      }
      const stepInput: Record<string, unknown> = { ...record }
      delete stepInput['op']
      // Every step stays on the page the run was pointed at, so a flow cannot drift
      // onto another tab because one step named a different page.
      if (page !== undefined) stepInput['page'] = page
      try {
        const outcome = asObject(await this.executeUtility(operation, stepInput, context))
        results.push({ step: index, op: operation, ...this.stepSummary(outcome) })
      } catch (error) {
        failed = true
        results.push({
          step: index,
          op: operation,
          error: error instanceof Error ? error.message : String(error)
        })
        if (stopOnError) break
      }
    }
    // The run's own tab context is the answer's context: repeating it per step would
    // make a twelve step flow cost more tokens than the page it drove.
    return {
      ...utilityContext,
      result: {
        steps: results.length,
        requested: raw.length,
        failed,
        ...(failed && stopOnError ? { stopped: true } : {})
      },
      steps: results
    }
  }

  /** One step's answer, without the tab context this run already reported. */
  private stepSummary(outcome: Record<string, unknown> | null): Record<string, unknown> {
    if (!outcome) return {}
    const summary: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(outcome)) {
      if (key === 'tabId' || key === 'projectId' || key === 'threadId' || key === 'page') continue
      if (value === undefined) continue
      summary[key] = value
    }
    return summary
  }

  /**
   * Say so when the page moved between two calls.
   *
   * A conversation's page is the tab the user handed it, so the user pointing that
   * conversation's strip at another tab legitimately moves it. The one thing that must
   * never happen is a model typing into a different site without being told, which is
   * why the tab this call did not want is named in its result instead of silently
   * replacing the last one.
   */
  private movedPageHint(
    contextKey: string,
    answeredTabId: string
  ): { pageMoved?: { fromTabId: string; fromUrl: string; detail: string } } {
    const previous = this.host.previousPageTarget(contextKey)
    if (!previous || previous.tabId === answeredTabId) return {}
    return {
      pageMoved: {
        fromTabId: previous.tabId,
        fromUrl: previous.url,
        detail:
          'The page this call worked on is not the one the previous call worked on: the user pointed this conversation at another tab. Read the page before acting again, or open a page of your own with "open" and use page "agent" to keep one of your own.'
      }
    }
  }

  /**
   * The control a mutation acts on: the one an element operation names, or the one
   * under the pointer a coordinate operation aims at.
   *
   * A pointer operation carries no element, so this has to ask the page what is at
   * that point. Without it, clicking a Delete button by coordinate would report no
   * change at all.
   */
  async reviewedActionTarget(
    operation: string,
    input: Record<string, unknown>,
    tab: BrowserTab
  ): Promise<BrowserActionTarget | null> {
    const contents = tab.view.webContents
    const target = this.host.optionalAgentTarget(input, contents)
    if (target) {
      return asBrowserActionTarget(
        await this.host.runAgentScriptIn(target.entry, browserActionTargetScript(target.selector))
      )
    }
    if (operation === 'mouse' || operation === 'drag') {
      const point = await this.host
        .agentPointFrom(input, tab, operation === 'drag' ? 'to' : 'point')
        .catch(() => null)
      if (!point) return null
      // The point is asked for inside its own document (the coordinates a hit test
      // understands), and the control it lands on is read there too.
      const hit = asObject(
        await this.host.runAgentScriptIn(
          point.entry,
          agentHitTestScript({ x: point.localX, y: point.localY })
        )
      )
      const hitSelector = typeof hit?.['selector'] === 'string' ? hit['selector'] : ''
      if (!hitSelector) return null
      return asBrowserActionTarget(
        await this.host.runAgentScriptIn(point.entry, browserActionTargetScript(hitSelector))
      )
    }
    return null
  }
}
