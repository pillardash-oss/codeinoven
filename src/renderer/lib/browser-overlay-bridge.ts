import { toast } from 'svelte-sonner'
import type { ToastT } from 'svelte-sonner'
import type { BrowserViewBounds } from '$shared/ipc-contract'
import {
  MAX_OVERLAY_TOASTS,
  TOAST_CARD_WIDTH,
  TOAST_STACK_RIGHT,
  TOAST_STACK_TOP,
  type ToastOverlayInteractionReport,
  type ToastOverlayKind,
  type ToastOverlayNotification,
  type ToastOverlayStack,
  type ToastOverlayStatusKind,
  type ToastOverlaySubjectKind,
  type ToastOverlayToast
} from '$shared/browser-overlay'
import MemoryToastComponent from './components/ui/MemoryToast.svelte'
import NotificationToastCard from './components/notifications/NotificationToastCard.svelte'
import { toastIconToken } from './components/ui/toast-icons'
import { logRendererDev } from './system/renderer-logger'
import { openMemoryProposal } from './stores/memory-proposal-open'

/**
 * The app renderer's side of the native browser overlay.
 *
 * svelte-sonner holds the toast stack in this renderer, and the overlay window
 * that draws it over a browser page cannot see that state. This module is the
 * whole translation in both directions: live toast state becomes the narrow,
 * serializable projections the overlay renders, and an interaction the overlay
 * reports becomes the handler call the original surface carries. The floating
 * tab strip's own projections live in `browser-strip-overlay-bridge`, which the
 * docked strip imports, so this module stays free of the browser store.
 *
 * Nothing here wraps a toast call. The stack projection is read off the live
 * state (`toast.getActiveToasts()`), so all 110 call sites across the app,
 * including the `Copy` action every error toast is given and the explicit-id
 * toasts the speech features reuse, arrive in the overlay with no call site
 * changed.
 */

/**
 * How tall a slice of the window's top right corner counts as the stack's
 * territory when asking whether a page covers it.
 *
 * The question is asked before a card is measured, so this is deliberately
 * taller than any card this app builds. Over-reserving only hands the stack to
 * the overlay a little sooner, while under-reserving would let a card poke out
 * from under a page.
 */
const TOAST_CORNER_PROBE_HEIGHT = 160

/** The kinds a toast's type maps to. Anything else draws as a plain card. */
const OVERLAY_KINDS: Readonly<Record<string, ToastOverlayKind>> = {
  success: 'success',
  error: 'error',
  warning: 'warning',
  info: 'info',
  loading: 'loading'
}

/**
 * The corner the toaster occupies in the app window.
 *
 * A page that reaches any of this rectangle would paint over the cards, which is
 * the one condition that puts the stack into the overlay window. The corner is
 * the same in every layout: the toaster is a fixed offset from the window's own
 * right edge, not from the page's.
 */
export function toastCornerBounds(viewportWidth: number): BrowserViewBounds {
  return {
    x: Math.round(viewportWidth) - TOAST_STACK_RIGHT - TOAST_CARD_WIDTH,
    y: TOAST_STACK_TOP,
    width: TOAST_CARD_WIDTH,
    height: TOAST_CORNER_PROBE_HEIGHT
  }
}

type ToastActionHandler = (event: MouseEvent) => void

/** The button of an action, when the toast carries one rather than a component. */
function actionButton(
  value: ToastT['action']
): { label: string; onClick: ToastActionHandler } | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as { label?: unknown; onClick?: unknown }
  if (typeof candidate.label !== 'string' || typeof candidate.onClick !== 'function') return null
  return { label: candidate.label, onClick: candidate.onClick as ToastActionHandler }
}

/** The props the one component toast this app raises is given. */
function memoryProposalProps(
  entry: ToastT
): { message: string; details: string; projectId: string; threadId: string } | null {
  if (entry.component !== MemoryToastComponent) return null
  const props = entry.componentProps as Record<string, unknown> | undefined
  const message = props?.['message']
  const details = props?.['details']
  const projectId = props?.['projectId']
  const threadId = props?.['threadId']
  if (typeof message !== 'string' || !message) return null
  if (typeof projectId !== 'string' || typeof threadId !== 'string') return null
  return { message, details: typeof details === 'string' ? details : '', projectId, threadId }
}

/** The status kinds a notification card may carry. */
const NOTIFICATION_STATUS_KINDS: ReadonlySet<string> = new Set([
  'completed',
  'chat-completed',
  'attention',
  'spec',
  'error',
  'working',
  'missed',
  'system-error',
  'system-warning'
])

const NOTIFICATION_SUBJECT_KINDS: ReadonlySet<string> = new Set([
  'project',
  'chat',
  'assistant',
  'browser',
  'memory',
  'system'
])

function isStatusKind(value: unknown): value is ToastOverlayStatusKind {
  return typeof value === 'string' && NOTIFICATION_STATUS_KINDS.has(value)
}

function isSubjectKind(value: unknown): value is ToastOverlaySubjectKind {
  return typeof value === 'string' && NOTIFICATION_SUBJECT_KINDS.has(value)
}

/** Read the structured card props of a notification toast, or null for any other card. */
function notificationProps(entry: ToastT): ToastOverlayNotification | null {
  if (entry.component !== NotificationToastCard) return null
  const props = entry.componentProps as Record<string, unknown> | undefined
  const raw = props?.['notification']
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const status = record['status']
  const title = record['title']
  const body = record['body']
  const details = record['details']
  const rawSubject = record['subject']
  if (
    !isStatusKind(status) ||
    typeof title !== 'string' ||
    title.length === 0 ||
    typeof body !== 'string' ||
    !rawSubject ||
    typeof rawSubject !== 'object' ||
    Array.isArray(rawSubject)
  ) {
    return null
  }
  const subjectRecord = rawSubject as Record<string, unknown>
  const kind = subjectRecord['kind']
  const name = subjectRecord['name']
  const iconUrl = subjectRecord['iconUrl']
  const color = subjectRecord['color']
  if (!isSubjectKind(kind) || typeof name !== 'string' || name.length === 0) return null
  return {
    status,
    title,
    body,
    ...(typeof details === 'string' && details.length > 0 ? { details } : {}),
    subject: {
      kind,
      name,
      ...(typeof iconUrl === 'string' && iconUrl.length > 0 ? { iconUrl } : {}),
      ...(typeof color === 'string' && color.length > 0 ? { color } : {})
    }
  }
}

/**
 * One toast, projected for the overlay.
 *
 * A toast whose text is a component cannot be projected: the overlay would have
 * to render a Svelte component from another renderer's props. The memory
 * proposal is the only toast the app raises that way, and it is projected from
 * its own props instead, as a plain card with the one button it shows and the
 * memory icon it leads with. Any future component toast has nothing the overlay
 * can draw, so it is dropped here rather than drawn empty: it is the one case
 * where a toast would be invisible over a page, and must receive a serializable
 * projection before a caller can use it.
 *
 * Every other card carries its icon as a token, never as the component the
 * renderer holds (`toast-icons.ts`): the component cannot cross this boundary,
 * and it is what keeps a call site's icon option from being dropped on the way
 * out.
 */
export function projectToast(entry: ToastT): ToastOverlayToast | null {
  const memory = memoryProposalProps(entry)
  if (memory) {
    return {
      id: entry.id,
      kind: 'default',
      icon: 'memory',
      title: memory.message,
      description: memory.details || undefined,
      duration: entry.duration,
      // The icon chip (`toaster.css`) derives its tint from `--status`, so
      // the memory card's icon reads primary the way status icons read
      // their own colour.
      style: '--status: var(--color-primary);',
      closeButton: entry.closeButton,
      dismissible: entry.dismissible,
      action: { label: 'Review Memory' },
      notification: {
        status: 'attention',
        title: 'Memory proposal',
        body: memory.message,
        ...(memory.details ? { details: memory.details } : {}),
        subject: { kind: 'memory', name: 'Memory' }
      }
    }
  }
  const notification = notificationProps(entry)
  if (notification) {
    const action = actionButton(entry.action)
    const cancel = actionButton(entry.cancel)
    return {
      id: entry.id,
      kind: 'default',
      title: notification.title,
      duration: entry.duration,
      dismissible: entry.dismissible,
      notification,
      action: action ? { label: action.label } : undefined,
      cancel: cancel ? { label: cancel.label } : undefined
    }
  }
  if (typeof entry.title !== 'string' || entry.title.length === 0) return null
  const action = actionButton(entry.action)
  const cancel = actionButton(entry.cancel)
  return {
    id: entry.id,
    kind: OVERLAY_KINDS[entry.type] ?? 'default',
    icon: toastIconToken(entry.icon),
    title: entry.title,
    description: typeof entry.description === 'string' ? entry.description : undefined,
    duration: entry.duration,
    style: entry.style,
    closeButton: entry.closeButton,
    dismissible: entry.dismissible,
    action: action ? { label: action.label } : undefined,
    cancel: cancel ? { label: cancel.label } : undefined
  }
}

/** The whole stack, as the overlay receives it. */
export function projectStack(
  toasts: readonly ToastT[],
  theme: 'light' | 'dark',
  typography?: ToastOverlayStack['typography']
): ToastOverlayStack {
  // Sonner holds every toast that has not dismissed itself, newest first, and a
  // window whose timers are paused holds all of them. The overlay draws the top
  // of that stack, and the boundary that carries it refuses nothing, so only the
  // newest cards within its ceiling are projected: anything beyond them would
  // reach a surface that cannot draw it anyway.
  const newest = toasts.length > MAX_OVERLAY_TOASTS ? toasts.slice(0, MAX_OVERLAY_TOASTS) : toasts
  const projected: ToastOverlayToast[] = []
  for (const entry of newest) {
    const card = projectToast(entry)
    if (card) projected.push(card)
  }
  return { toasts: projected, theme, typography }
}

/**
 * Run what the user did to a card the overlay drew.
 *
 * The overlay holds no handlers, so every interaction is looked up against the
 * live toast here. A report naming a toast that has already gone is answered by
 * doing nothing, which is what keeps the overlay's own dismissal from turning
 * into a loop: the overlay dismisses the card it drew, reports it, and this
 * finds the toast already dropped.
 */
export function handleToastOverlayInteraction(report: ToastOverlayInteractionReport): void {
  const live = toast.getActiveToasts().find((entry) => entry.id === report.id)
  if (!live) {
    // The overlay draws from a projection and holds no handlers, so a press on a
    // card this window has already dropped is the one case where a control that
    // was on screen goes nowhere. Only a press is logged: dismissals and
    // auto-closes cross the boundary by design and would only be noise.
    if (report.interaction === 'action' || report.interaction === 'cancel') {
      logRendererDev(
        `The toast overlay reported a ${report.interaction} on card ${String(report.id)}, which is no longer on the stack`
      )
    }
    return
  }
  if (report.interaction === 'action' || report.interaction === 'cancel') {
    const memory = report.interaction === 'action' ? memoryProposalProps(live) : null
    if (memory) {
      void openMemoryProposal(memory.projectId, memory.threadId).catch(() => {})
      toast.dismiss(report.id)
      return
    }
    const button = actionButton(report.interaction === 'action' ? live.action : live.cancel)
    // A real event, so a handler that cancels the dismissal the way svelte-sonner
    // allows (`event.preventDefault()`) keeps the toast on screen here too.
    const click = new MouseEvent('click', { bubbles: true, cancelable: true })
    button?.onClick(click)
    if (!click.defaultPrevented) toast.dismiss(report.id)
    return
  }
  if (report.interaction === 'dismiss') live.onDismiss?.(live)
  else live.onAutoClose?.(live)
  toast.dismiss(report.id)
}
