/**
 * Close-overlay coordination for the Cmd/Ctrl+W "close the active surface"
 * shortcut.
 *
 * Reusable overlay components (`Modal`, `DockableModal`) register their close
 * behavior on a LIFO stack while open, so the shortcut closes exactly the
 * topmost registered overlay. Genuine modal dialogs — bits-ui Dialog/AlertDialog,
 * which listen for Escape on `document` — are closed through a non-bubbling
 * synthetic Escape on `document`. Non-bubbling events keep window-level
 * listeners (e.g. the chat composer's double-Escape stop) inert, so the
 * shortcut can never abort a running turn.
 *
 * Only `aria-modal="true"` dialogs are considered: hover-only popovers and
 * pickers that merely carry `role="dialog"` (e.g. the context-usage popover)
 * are permanently in the DOM and must never be mistaken for an open modal, or
 * the shortcut would be swallowed and never close the active thread.
 */

import { SvelteSet } from 'svelte/reactivity'

export type CloseHandler = () => void

/** Register a menu for the lifetime of its open state and dismiss it before
 * window-level composer handlers run. Capture-phase recording handlers see
 * the registration before this listener consumes Escape. */
export function trackEscapeMenu(isOpen: () => boolean, close: CloseHandler): void {
  $effect(() => {
    if (!isOpen()) return
    const unregister = registerOverlayClose(close)
    const onKeydown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        closeHandlers[closeHandlers.length - 1] !== close
      )
        return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('keydown', onKeydown)
    return () => {
      document.removeEventListener('keydown', onKeydown)
      unregister()
    }
  })
}

const closeHandlers: CloseHandler[] = []
const nonBlockingHandlers = new SvelteSet<CloseHandler>()
/**
 * The dictation targets each overlay hosts, named by the overlays that hold a
 * microphone.
 *
 * A floating dockable panel is an overlay, so it claims Escape: a recording made
 * in its own editor then lost the key to the panel's close, and Escape closed
 * the panel instead of stopping the microphone. An overlay that names the
 * targets it hosts gives Escape back to the recording made inside it, and only
 * while that overlay is the surface on top.
 */
const escapeRecordingHosts = new WeakMap<CloseHandler, () => readonly string[]>()

/**
 * How a surface steps aside when a navigation outside it asks every surface to.
 *
 * The close chord and stepping aside are not always the same act. The full
 * screen thread browser separates them: Cmd/Ctrl+W closes the page the user is
 * reading, while a navigation that came from elsewhere must only minimize the
 * overlay and leave that page in the strip. Without this the notification's
 * "Open thread" ran the chord's behavior on its way out and closed the tab the
 * user was on.
 */
const dismissHandlers = new WeakMap<CloseHandler, CloseHandler>()

/** Register an overlay's close behavior. Returns an unsubscribe function. */
export function registerOverlayClose(
  handler: CloseHandler,
  blocksSwitching = true,
  recordingTargets?: () => readonly string[],
  options: { dismiss?: CloseHandler } = {}
): () => void {
  closeHandlers.push(handler)
  if (!blocksSwitching) nonBlockingHandlers.add(handler)
  if (recordingTargets) escapeRecordingHosts.set(handler, recordingTargets)
  if (options.dismiss) dismissHandlers.set(handler, options.dismiss)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    nonBlockingHandlers.delete(handler)
    escapeRecordingHosts.delete(handler)
    dismissHandlers.delete(handler)
    const index = closeHandlers.indexOf(handler)
    if (index !== -1) closeHandlers.splice(index, 1)
  }
}

/**
 * The dictation targets hosted by the overlay that owns Escape right now.
 *
 * Only the topmost overlay that owns the window is consulted, including when it
 * names no targets: an overlay opened above a recording panel still takes
 * Escape for itself.
 */
export function topOverlayRecordingTargets(): readonly string[] {
  for (let index = closeHandlers.length - 1; index >= 0; index--) {
    const handler = closeHandlers[index]
    if (nonBlockingHandlers.has(handler)) continue
    return escapeRecordingHosts.get(handler)?.() ?? []
  }
  return []
}

/** Invoke the topmost registered overlay's close behavior. */
export function requestCloseTopOverlay(): boolean {
  const handler = closeHandlers[closeHandlers.length - 1]
  if (!handler) return false
  handler()
  return true
}

/**
 * Whether `handler` is the overlay the window hands Escape to right now.
 *
 * Several dockable panels of the same kind can be open at once (one env editor
 * per project), and every one of them listens for the close key. Only the panel
 * the user last worked in may answer it, so one Escape closes one panel instead
 * of every panel on screen.
 */
export function isTopOverlay(handler: CloseHandler): boolean {
  return closeHandlers[closeHandlers.length - 1] === handler
}

/**
 * Make `handler` the overlay the close key answers to, without registering it.
 *
 * A panel promotes itself when the user works in it, so Escape and the close
 * shortcut close the panel the user is actually in rather than whichever panel
 * happened to be mounted last.
 */
export function promoteOverlay(handler: CloseHandler): void {
  const index = closeHandlers.indexOf(handler)
  if (index < 0 || index === closeHandlers.length - 1) return
  closeHandlers.splice(index, 1)
  closeHandlers.push(handler)
}

/**
 * Step every surface that owns the window aside, top down.
 *
 * A navigation the user asked for from outside the shell (a notification's
 * "Open thread") has to leave nothing in front of the workspace. A modal that
 * owns the window still honoured such a navigation: the thread opened behind a
 * full screen reader or a confirm sheet, and the surface the user had just left
 * kept the window. Overlays that registered as not owning the window are left
 * alone; a floating dockable panel registers as owning it, so the notification
 * panel closes behind the card that was clicked.
 *
 * A closed overlay does not leave the stack until Svelte flushes its unmount, so
 * the handlers already asked to close are tracked here: re-reading the stack
 * would call the same overlay on every pass.
 *
 * Stepping aside runs the surface's dismiss behavior, never its close chord: a
 * full screen reader that answers Cmd/Ctrl+W by closing the page it shows was
 * closing that page here too, so a notification click left the user's tab gone
 * from the strip instead of waiting for them where they left it.
 */
export function closeBlockingSurfaces(limit = 6): void {
  const called: CloseHandler[] = []
  for (let step = 0; step < limit; step++) {
    let handler: CloseHandler | undefined
    for (let index = closeHandlers.length - 1; index >= 0; index--) {
      const candidate = closeHandlers[index]
      if (nonBlockingHandlers.has(candidate) || called.includes(candidate)) continue
      handler = candidate
      break
    }
    if (handler) {
      called.push(handler)
      const dismiss = dismissHandlers.get(handler)
      if (dismiss) dismiss()
      else handler()
      continue
    }
    // Registered overlays are gone; anything still in front is a bits-ui dialog
    // or an element-level Escape handler, which answers the synthetic Escape.
    if (!closeTopVisibleDialog()) return
  }
}

const DIALOG_SELECTOR = '[aria-modal="true"], [role="alertdialog"]'

function isVisible(element: Element): boolean {
  if (element instanceof HTMLElement) {
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false
    }
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

/** The topmost visible dialog currently rendered, if any. */
export function findTopVisibleDialog(): Element | null {
  const dialogs = Array.from(document.querySelectorAll(DIALOG_SELECTOR))
  for (let index = dialogs.length - 1; index >= 0; index--) {
    if (isVisible(dialogs[index])) return dialogs[index]
  }
  return null
}

/**
 * Close the topmost visible dialog, if any. Dispatches a non-bubbling Escape on
 * `document` for bits-ui Dialog/AlertDialog EscapeLayers and on the dialog
 * element itself for element-level Escape handlers. Returns whether an overlay
 * was found (regardless of whether it actually closed).
 */
export function closeTopVisibleDialog(): boolean {
  const overlay = findTopVisibleDialog()
  if (!overlay) return false
  document.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: false, cancelable: true })
  )
  overlay.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', bubbles: false, cancelable: true })
  )
  return true
}

/**
 * True while any overlay that owns Escape is open: a registered reusable
 * overlay (Modal / DockableModal / SideSheet / BottomSheet) or a visible
 * aria-modal dialog (bits-ui palettes and dialogs). Safe to call from a late
 * keydown listener during the very keydown that closes the overlay: Svelte
 * flushes the unmount/unregistration in a microtask after the event finishes
 * dispatching, so the overlay is still registered and mounted for the whole
 * duration of that event.
 */
export function isOverlayOpen(): boolean {
  return (
    closeHandlers.some((handler) => !nonBlockingHandlers.has(handler)) ||
    findTopVisibleDialog() !== null
  )
}
