import type { NativeDockRequest } from './native-dock'
/**
 * The native overlay's geometry and projections: the toast stack and the browser
 * tab strip that a frameless child window draws over a browser page.
 *
 * The in-app browser's page is a native `WebContentsView` and composites above
 * every DOM node of the app window, so a toast or a floating panel drawn in the
 * DOM is painted under it. No `z-index` fixes that, so while a page covers the
 * place a surface needs, that surface moves into this window instead: same
 * place, same content, same state.
 *
 * Two processes place themselves by these numbers, so they live here rather than
 * in either of them: the app renderer (the toaster in `Toaster.svelte`, the tab
 * strip in `browser-strip-overlay.svelte.ts`), and the overlay window that draws
 * them (`src/main/browser/browser-overlay-window.ts`).
 *
 * Each projection is deliberately narrower than the thing it mirrors. It carries
 * everything the overlay can draw and nothing the boundary cannot carry: the
 * handlers stay in the app renderer, which the overlay asks to run them by
 * reporting an interaction back by id.
 */

import type { BrowserViewBounds } from './ipc/browser'

/** One toast card's width, from svelte-sonner's own `TOAST_WIDTH`. */
export const TOAST_CARD_WIDTH = 356

/** The stack's distance from the window content's right edge, from the toaster's
 *  own `offset` prop. */
export const TOAST_STACK_RIGHT = 24

/** The stack's distance from the top of the window content, from the same prop. */
export const TOAST_STACK_TOP = 56

/**
 * The toaster's own top offset inside the overlay document.
 *
 * The overlay window now spans the whole window content, so the document's own
 * top edge is the content's top edge and this lands a card exactly at
 * `TOAST_STACK_TOP`. It used to subtract a header offset because the window
 * opened below the header, which is what left the top band of the app undimmed
 * under a modal backdrop.
 */
export const TOAST_OVERLAY_INNER_TOP = TOAST_STACK_TOP

/**
 * Where the overlay window sits for a window content of `content`.
 *
 * The window spans the whole content area, the application header included, so
 * the overlay document shares the app window's own content coordinates and every
 * region places itself with the numbers the app renderer measured. Nothing is
 * drawn over the header: the window is transparent and click-through outside
 * what a region actually paints, so covering it costs the header nothing. The
 * one surface that needs the whole window is a modal dock (the thread switcher),
 * whose backdrop is meant to dim and hold every pixel the way its DOM
 * counterpart does.
 */
export function browserOverlayWindowBounds(content: BrowserViewBounds): BrowserViewBounds {
  return { x: content.x, y: content.y, width: content.width, height: content.height }
}

/**
 * The link a page's pointer is resting on, reduced to what the overlay draws.
 *
 * A browser shows where a link leads in a small bubble pinned to the bottom left
 * of its viewport. A `WebContentsView` has no such chrome, so the page's resolved
 * `update-target-url` is painted here instead. It is paint-only: the bubble never
 * takes a press, so it is deliberately absent from the overlay's click-through
 * decision and the page underneath stays live.
 */
export interface BrowserStatusOverlay {
  /** The resolved address the page reported for the link, never empty. */
  url: string
  /** The bubble's left edge, in the overlay document's own client coordinates. */
  left: number
  /** The bubble's bottom edge, measured up from the document's own bottom edge. */
  bottom: number
}

/** How far the bubble sits from the page's own bottom-left corner. */
export const STATUS_BUBBLE_INSET = 4

/**
 * How long the pointer must rest on a link before the bubble appears.
 *
 * A native browser holds its status bubble back rather than painting one the
 * instant a pointer crosses a link, so sweeping across a page does not flash a
 * bubble for every link passed over. The same resting delay applies here; once
 * the bubble is up, moving between links updates it live with no delay.
 */
export const STATUS_BUBBLE_DELAY_MS = 1500

/**
 * Where the status bubble belongs for a page laid out at `page`, given the
 * height of the window content the overlay window spans.
 *
 * `page` is in window-content coordinates and the overlay document starts at the
 * content top, so a point's distance from the document's bottom is the content
 * height minus its y. Clamped at zero so a page flush with the bottom edge (the
 * usual case) still leaves the bubble inside the window.
 */
export function browserStatusOverlayPlacement(
  page: BrowserViewBounds,
  contentHeight: number
): { left: number; bottom: number } {
  return {
    left: Math.max(0, Math.round(page.x + STATUS_BUBBLE_INSET)),
    bottom: Math.max(0, Math.round(contentHeight - (page.y + page.height) + STATUS_BUBBLE_INSET))
  }
}

/** The status a projected toast carries: sonner's own set. */
export type ToastOverlayKind = 'default' | 'success' | 'error' | 'warning' | 'info' | 'loading'

/**
 * The icons a projected card can lead with.
 *
 * A card's icon cannot cross this boundary as the component the app renderer
 * holds, so it crosses as one of these tokens and each side resolves it: the
 * app renderer names the token the live toast's icon stands for, and the overlay
 * looks the component back up in its own registry (`toast-icons.ts`). Adding an
 * icon is therefore one entry in that registry plus the icon at the call site,
 * and the main-process validator has to name the token too: this projection is a
 * whitelist, so a field it does not know is a field the card silently loses.
 * That is exactly how the memory proposal lost its icon, as a `memory` *kind* the
 * validator's kind set did not carry.
 */
export type ToastOverlayIcon = 'memory' | 'clipboard'

/** The status glyph a notification card leads with. */
export type ToastOverlayStatusKind =
  | 'completed'
  | 'chat-completed'
  | 'attention'
  | 'spec'
  | 'error'
  | 'working'
  | 'missed'
  | 'system-error'
  | 'system-warning'

/** The source mark a notification card puts beside its origin name. */
export type ToastOverlaySubjectKind =
  'project' | 'chat' | 'assistant' | 'browser' | 'memory' | 'system'

export interface ToastOverlaySubject {
  kind: ToastOverlaySubjectKind
  name: string
  iconUrl?: string | null
  color?: string
}

/** The complete custom notification card the overlay draws. */
export interface ToastOverlayNotification {
  status: ToastOverlayStatusKind
  title: string
  body: string
  details?: string
  subject: ToastOverlaySubject
}

/**
 * One toast, reduced to what the overlay can draw.
 *
 * `title` is always a string: every toast this app raises passes one, and the one
 * toast that passes a component instead (the memory proposal) is projected from
 * its own props rather than its component.
 */
export interface ToastOverlayToast {
  id: number | string
  kind: ToastOverlayKind
  /** The icon this card leads with, when it carries one. */
  icon?: ToastOverlayIcon
  title: string
  description?: string
  duration?: number
  /** CSS custom properties sonner honours, used by the agent-notification accent. */
  style?: string
  /** Structured notification content, drawn as the dedicated notification card. */
  notification?: ToastOverlayNotification
  closeButton?: boolean
  dismissible?: boolean
  action?: { label: string }
  cancel?: { label: string }
}

/**
 * The most cards the overlay is ever asked to draw.
 *
 * The stack is projected from svelte-sonner's live state, and sonner holds every
 * toast that has not dismissed itself yet, newest first. A window whose toast
 * timers are paused keeps all of them, so the list can outgrow any number of
 * cards a person could read. Both sides of the boundary share this ceiling and
 * neither may turn a longer list into a lost stack: the app renderer projects
 * only the newest cards that fit, and the main-process validator keeps the same
 * slice rather than refusing the update. Refusing one is how a busy session lost
 * every notification over a browser page, because the overlay is the only surface
 * a card reaches while a page covers the toaster's corner.
 */
export const MAX_OVERLAY_TOASTS = 16

/** The whole stack, and the theme the cards are drawn in. */
export interface ToastOverlayStack {
  toasts: ToastOverlayToast[]
  theme: 'light' | 'dark'
  typography?: NativeDockRequest['typography']
}

/**
 * A stack on its way to the overlay, stamped with the revision it belongs to.
 *
 * The overlay draws cards whose handlers live in the app renderer, so a card it
 * cannot report back about is a card with dead buttons. The revision is what the
 * overlay echoes once the cards are drawn: hearing it is the app renderer's proof
 * that the round trip works, and not hearing it is what takes the stack back
 * before the user ever presses a button that would do nothing.
 */
export interface ToastOverlayRequestStack extends ToastOverlayStack {
  /** Monotonic per app renderer, so an answer to an older stack is never
   *  mistaken for an answer to the current one. */
  revision: number
}

/**
 * How long the app renderer waits for the overlay to confirm a stack before it
 * stops using the overlay for the rest of the session.
 *
 * The wait is not there to save the card on screen: a stack the overlay never
 * confirmed was never drawn either, so there is nothing left to rescue. It is
 * there to stop handing the cards after it to a window that cannot answer, which
 * is why it is generous. The first toast of a browsing session pays for creating
 * a second renderer and loading its document, and a dev-mode module graph is
 * slower than a built one; a warm overlay confirms in a frame, long before this.
 */
export const OVERLAY_ACK_TIMEOUT_MS = 10_000

/** What the overlay reports once the content it was given is drawn. */
export interface BrowserOverlayAck {
  /** The revision of the stack it drew, once it drew one. */
  revision?: number
  /** The ids of the cards now on its screen. */
  drawn?: Array<number | string>
  /** The revision of the tab strip it drew, once it drew one. */
  stripRevision?: number
}

/** What the user did to a card in the overlay. The overlay never runs a handler
 *  itself: it reports the interaction and the app renderer runs the original. */
export type ToastOverlayInteraction = 'action' | 'cancel' | 'dismiss' | 'autoclose'

/**
 * Where the pointer is inside the overlay document, in that document's own
 * client coordinates, or null when there is no window to measure it in.
 *
 * The document asks for this whenever it has to settle the click-through state
 * from scratch, instead of believing what its own pointer events say. Events are
 * not a reliable witness here: this window ignores the mouse until a card is
 * under the pointer, and the call that lifts that is what makes the window
 * server re-evaluate the window the pointer is over, which sends back a mouseout
 * that is indistinguishable from the pointer having left. Believing it put the
 * window back into click-through while the pointer sat on a card, so the next
 * press fell through to the page and the card's button did nothing.
 */
export interface ToastOverlayCursor {
  x: number
  y: number
}

export interface ToastOverlayInteractionReport {
  id: number | string
  interaction: ToastOverlayInteraction
}

/**
 * The stack the overlay should draw, or null to take it down.
 *
 * `toasts` empty means the page still covers the stack's corner but nothing is
 * showing: the window is hidden and kept, so the next toast is instant.
 */
export type ToastOverlayRequest = ToastOverlayRequestStack | null

/**
 * One tab, reduced to what the strip the overlay draws can show.
 *
 * `icon` is a data URL   a favicon or the tab's own custom icon   or null for
 * the globe fallback; the overlay document cannot ask the main process for an
 * icon, so whatever it draws has to arrive ready to render.
 */
/**
 * The page's chrome, reduced to what the strip above it can show.
 *
 * The address is read-only text here, exactly as it is in the docked panel: the
 * control opens the address spotlight, where the address is replaced and the
 * pages already visited are offered, so no editable copy of it crosses the
 * boundary. Every control's handler stays in the app renderer; the overlay
 * reports the press and the renderer runs the original.
 */
export interface BrowserStripOverlayChrome {
  /** The page's address, empty on a blank tab. */
  url: string
  /** https, so the row shows a closed padlock instead of an open one. */
  secure: boolean
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  bookmarked: boolean
  /**
   * The extension a Web Store page offers to install, when there is one, and
   * whether that install is already done or in flight. Null on every other page.
   */
  storeOffer: BrowserStripStoreOffer | null
}

/** The store page's install affordance, as the strip's chrome row draws it. */
export interface BrowserStripStoreOffer {
  title: string
  /** The extension is installed, so the chip opens the panel instead. */
  installed: boolean
  /** This extension's own install is queued or running. */
  installing: boolean
}

/** A control on the strip's chrome row. */
export type BrowserStripOverlayAction =
  | 'back'
  | 'forward'
  | 'reload'
  | 'stop'
  | 'open-address'
  | 'toggle-bookmark'
  | 'open-site-menu'
  | 'act-on-store-offer'

export interface BrowserStripOverlayTab {
  id: string
  label: string
  /** The page's address, for the row's tooltip; empty on a blank tab. */
  url: string
  icon: string | null
  /** The tab's own accent colour, or null. */
  accent: string | null
  active: boolean
  loading: boolean
  pinned: boolean
  hibernated: boolean
  audible: boolean
  microphoneActive?: boolean
  cameraActive?: boolean
  screenActive?: boolean
  muted: boolean
}

/**
 * The floating tab strip, reduced to a value.
 *
 * `width` is the panel's own width and `top` its viewport top edge, because the
 * panel's geometry is the app's layout's, not the overlay document's: the
 * document starts at the application header's bottom edge, and the header's
 * height follows the user's font size, so the strip's top inside the document is
 * `top` minus that edge.
 */
export interface BrowserStripOverlayStrip {
  width: number
  top: number
  theme: 'light' | 'dark'
  /** The address row above the tab list, mirroring the docked panel's chrome. */
  chrome: BrowserStripOverlayChrome
  tabs: BrowserStripOverlayTab[]
}

/**
 * A strip on its way to the overlay, stamped with the revision it belongs to.
 *
 * A row here has no handler of its own: selecting or closing a tab works only
 * while the overlay can reach the app renderer that owns the strip. The overlay
 * echoes the revision once the strip is drawn, and not hearing that is what
 * makes the app renderer fall back to the DOM panel before the user clicks a row
 * that would do nothing.
 */
export interface BrowserStripOverlayRequest extends BrowserStripOverlayStrip {
  /** Monotonic per app renderer, so an answer to an older strip is never
   *  mistaken for an answer to the current one. */
  revision: number
}

/** What the user did to the strip the overlay drew. */
export type BrowserStripOverlayInteraction =
  | { kind: 'select'; tabId: string }
  | { kind: 'close'; tabId: string }
  /** The pointer entered or left the strip's own rectangle, which is what opens
   *  and closes the floating panel while the overlay is the one drawing it. */
  | { kind: 'pointer'; over: boolean }
  /**
   * A chrome control was pressed. `x`/`y` are the point, in the overlay
   * document's own client coordinates, a native popup should drop from, which is
   * what a site-settings menu needs and no other action reads.
   */
  | { kind: 'action'; action: BrowserStripOverlayAction; x: number; y: number }

/**
 * Everything the overlay is drawing at one moment, for the document's pull.
 *
 * One snapshot rather than one per region because the document becomes ready
 * once: it asks this question the moment its listener is bound, and asking it
 * twice would race the two answers against each other.
 */
export interface BrowserOverlaySnapshot {
  docks: NativeDockRequest[]
  stack: ToastOverlayRequestStack | null
  strip: BrowserStripOverlayRequest | null
  status: BrowserStatusOverlay | null
}
