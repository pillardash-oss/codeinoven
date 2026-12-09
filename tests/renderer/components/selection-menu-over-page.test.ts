// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import type { BrowserViewBounds } from '$shared/ipc-contract'
import type { NativeDockInteraction } from '$shared/native-dock'
import SelectionActionMenu from '$lib/components/shared/SelectionActionMenu.svelte'
import TextSelectionContextMenu from '$lib/components/shared/TextSelectionContextMenu.svelte'

/**
 * A blurred window is not a dismissed menu.
 *
 * While a selection menu is drawn over a browser page by the shared overlay
 * window, that window borrows the keyboard as soon as the pointer rests on the
 * menu: macOS delivers native hover and cursor changes to a key window only
 * (`main/browser/browser-overlay-window.ts`, `syncDockHoverFocus`). The handover
 * blurs the app window with the pointer already on the menu the reader is
 * reaching for. Closing there took the menu away as it was reached and, for the
 * annotation menu, cleared the highlight it had been opened for, which is what
 * made selecting text beside an open thread browser feel unreliable.
 *
 * These tests pin both halves: while the projection is responsible for the menu
 * a blur is ignored, and a menu drawn in this window still closes on it.
 */
const bridge = vi.hoisted(() => ({
  overlaps: false,
  updates: [] as { enabled: boolean; bounds: BrowserViewBounds }[],
  mounts: 0
}))

vi.mock('$lib/ipc.svelte', () => ({
  invoke: vi.fn().mockResolvedValue(true),
  subscribe: vi.fn(() => () => {}),
  subscribeGuarded: vi.fn(() => () => {})
}))

vi.mock('$lib/stores/browser-visibility.svelte', () => ({
  browserVisibility: {
    canUseNativeDock: true,
    overlapsNative: () => bridge.overlaps,
    publishOcclusion: vi.fn(),
    clearOcclusion: vi.fn()
  }
}))

/**
 * The controller's contract, as far as these menus use it: it mounts the menu,
 * takes the bounds, and reports whether the projection is drawing.
 */
vi.mock('$lib/native-dock-controller.svelte', () => ({
  NativeDockController: class {
    ready = false
    failed = false
    constructor(
      _id: string,
      _interact: (report: NativeDockInteraction) => void,
      _measuredBounds: (width: number, height: number) => BrowserViewBounds,
      _passive?: boolean,
      _options?: Record<string, unknown>
    ) {}
    mount(_element: HTMLElement): () => void {
      bridge.mounts++
      return () => {}
    }
    update(enabled: boolean, bounds: BrowserViewBounds): void {
      bridge.updates.push({ enabled, bounds })
    }
  }
}))

vi.mock('$lib/keymap/keymap-state.svelte', () => ({
  keymapState: { matches: () => false }
}))

vi.mock('$lib/copy-text', () => ({ copyText: vi.fn().mockResolvedValue(true) }))
vi.mock('svelte-sonner', () => ({ toast: { error: vi.fn() } }))
vi.mock('$lib/open-in-browser', () => ({
  canOpenInCioBrowser: () => false,
  openInCioBrowser: vi.fn(() => true),
  openInGlobalBrowserTabOnScreen: vi.fn(),
  openInGlobalCioBrowser: vi.fn()
}))
vi.mock('$lib/stores/renderer-recovery.svelte', () => ({
  rendererRecovery: { activeView: 'thread' }
}))
vi.mock('$lib/terminal/host-registry', () => ({ terminalEntryForHost: () => null }))
vi.mock('$lib/terminal/input-compat', () => ({ buildPasteData: vi.fn() }))
vi.mock('$lib/terminal/word-select', () => ({ selectWordAt: vi.fn(() => '') }))
vi.mock('$lib/selection-menu', () => ({ claimSelectionAnnotationMenu: () => false }))
vi.mock('$lib/editor-spelling', () => ({ editorSpellingAt: () => null }))

// jsdom ships no ResizeObserver, which Svelte's `bind:clientWidth` drives.
if (typeof globalThis.ResizeObserver !== 'function') {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver
}

const mounted: ReturnType<typeof mount>[] = []

function renderMenu(component: typeof SelectionActionMenu | typeof TextSelectionContextMenu) {
  const target = document.createElement('div')
  document.body.append(target)
  const instance = mount(component, { target, props: {} })
  mounted.push(instance)
  flushSync()
  return instance
}

function blur(): void {
  window.dispatchEvent(new Event('blur'))
}

beforeEach(() => {
  document.body.innerHTML = ''
  bridge.overlaps = false
  bridge.updates = []
  bridge.mounts = 0
})

afterEach(() => {
  for (const instance of mounted.splice(0)) void unmount(instance)
})

describe('selection menus beside a browser page', () => {
  it('keeps the annotation menu and its highlight when the overlay borrows the keyboard', () => {
    bridge.overlaps = true
    const onClose = vi.fn()
    const target = document.createElement('div')
    document.body.append(target)
    const instance = mount(SelectionActionMenu, {
      target,
      props: {
        text: 'a highlighted passage',
        anchor: { x: 200, y: 200 },
        onComment: vi.fn(),
        onClose
      }
    })
    mounted.push(instance)
    flushSync()

    expect(bridge.updates.at(-1)?.enabled).toBe(true)
    blur()

    expect(onClose).not.toHaveBeenCalled()
  })

  it('closes the annotation menu on a blur when the menu is drawn in this window', () => {
    bridge.overlaps = false
    const onClose = vi.fn()
    const target = document.createElement('div')
    document.body.append(target)
    const instance = mount(SelectionActionMenu, {
      target,
      props: {
        text: 'a highlighted passage',
        anchor: { x: 200, y: 200 },
        onComment: vi.fn(),
        onClose
      }
    })
    mounted.push(instance)
    flushSync()

    expect(bridge.updates.at(-1)?.enabled).toBe(false)
    blur()

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the text menu open when the overlay borrows the keyboard', () => {
    bridge.overlaps = true
    const paragraph = document.createElement('p')
    paragraph.textContent = 'a paragraph the reader right-clicked'
    document.body.append(paragraph)
    const selection = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(paragraph)
    selection?.removeAllRanges()
    selection?.addRange(range)

    const instance = renderMenu(TextSelectionContextMenu)
    paragraph.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 })
    )
    flushSync()
    expect(instance).toBeTruthy()
    expect(document.querySelector('[role="menu"]')).not.toBeNull()

    blur()
    flushSync()

    expect(document.querySelector('[role="menu"]')).not.toBeNull()
  })
})
