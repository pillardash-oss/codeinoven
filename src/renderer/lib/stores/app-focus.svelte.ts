import { subscribe } from '$lib/ipc.svelte'

/**
 * Whether the whole app still holds the keyboard, as main reads it.
 *
 * `document.hasFocus()` is false whenever an embedded view (the global browser,
 * a side panel) owns the keyboard even though the app is in front, and it is the
 * only focus verdict a window can read for itself. That disagreement made an
 * open thread look unread again the moment the user stepped into the global
 * browser view while the run it was showing finished: the read-settle gate saw a
 * window that "was not focused", while main correctly suppressed the off-app
 * notification because the app was in front. Nothing on screen could explain
 * either decision.
 *
 * Main sends one verdict per window state, so every surface reads the same
 * answer to "did the user leave the app?" instead of guessing from DOM focus.
 * The initial value assumes the app is in front, which is the state it is in
 * when a renderer first mounts after launch.
 */
class AppFocusState {
  focused = $state(true)

  constructor() {
    subscribe('app:focusChanged', (focused) => {
      this.focused = focused === true
    })
  }

  /**
   * Whether this window's document has the keyboard, or an embedded view inside
   * the app does. A surface deciding "is the user here?" reads this, never
   * `document.hasFocus()`, which cannot see an embedded view's focus.
   */
  get userIsHere(): boolean {
    return this.focused || document.hasFocus()
  }
}

export const appFocus = new AppFocusState()
