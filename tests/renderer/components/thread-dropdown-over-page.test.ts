// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import type { BrowserViewBounds } from '$shared/ipc-contract'
import type { NativeDockInteraction } from '$shared/native-dock'
import ThreadDropdown from '$lib/components/shared/ThreadDropdown.svelte'

/**
 * A thread context menu over a native browser page (including the composition
 * the video editor plays) cannot be raised by z-index: the native view is
 * composited above every DOM node. It is projected into the overlay window
 * instead, and falls back to parking the page when no projection can draw it.
 */
const bridge = vi.hoisted(() => ({
  overlaps: false,
  updates: [] as { enabled: boolean; bounds: BrowserViewBounds }[],
  mounts: 0,
  occlusionPublished: [] as { key: string; bounds: BrowserViewBounds }[],
  occlusionCleared: [] as string[],
  dismiss: undefined as (() => void) | undefined
}))

vi.mock('$lib/native-dock-controller.svelte', () => ({
  NativeDockController: class {
    ready = false
    failed = false
    constructor(
      _id: string,
      _interact: (report: NativeDockInteraction) => void,
      _measuredBounds: (width: number, height: number) => BrowserViewBounds,
      _passive?: boolean,
      options?: { onDismiss?: () => void }
    ) {
      bridge.dismiss = options?.onDismiss
    }
    mount(_element: HTMLElement): () => void {
      bridge.mounts++
      return () => {}
    }
    update(enabled: boolean, bounds: BrowserViewBounds): void {
      bridge.updates.push({ enabled, bounds })
    }
  }
}))

vi.mock('$lib/stores/browser-visibility.svelte', () => ({
  browserVisibility: {
    canUseNativeDock: true,
    overlapsNative: () => bridge.overlaps,
    publishOcclusion: (key: string, bounds: BrowserViewBounds) => {
      bridge.occlusionPublished.push({ key, bounds })
    },
    clearOcclusion: (key: string) => {
      bridge.occlusionCleared.push(key)
    }
  }
}))

// jsdom ships no ResizeObserver, which the menu projection observes.
if (typeof globalThis.ResizeObserver !== 'function') {
  globalThis.ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  } as unknown as typeof ResizeObserver
}

// jsdom reports every element as zero-sized; give the menu itself a real
// rectangle so its projection measurement reaches the bridge without lying to
// bits-ui's own positioning measurements of everything else.
const originalRect = HTMLElement.prototype.getBoundingClientRect
beforeEach(() => {
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.getAttribute('role') !== 'menu') return originalRect.call(this)
    return {
      x: 100,
      y: 100,
      left: 100,
      top: 100,
      right: 260,
      bottom: 300,
      width: 160,
      height: 200,
      toJSON: () => ({})
    } as DOMRect
  }
})
afterEach(() => {
  HTMLElement.prototype.getBoundingClientRect = originalRect
})

const mounted: ReturnType<typeof mount>[] = []

function renderMenu(onClose = vi.fn()) {
  const target = document.createElement('div')
  document.body.append(target)
  const instance = mount(ThreadDropdown, {
    target,
    props: {
      open: true,
      items: [{ label: 'Rename', onClick: vi.fn() }],
      onClose
    }
  })
  mounted.push(instance)
  flushSync()
  return { instance, onClose }
}

beforeEach(() => {
  document.body.innerHTML = ''
  bridge.overlaps = false
  bridge.updates = []
  bridge.mounts = 0
  bridge.occlusionPublished = []
  bridge.occlusionCleared = []
  bridge.dismiss = undefined
})

afterEach(() => {
  for (const instance of mounted.splice(0)) void unmount(instance)
})

describe('the thread context menu beside a native page', () => {
  it('projects the menu over a native page instead of parking it', () => {
    bridge.overlaps = true
    renderMenu()
    flushSync()

    expect(bridge.mounts).toBe(1)
    expect(bridge.updates.at(-1)?.enabled).toBe(true)
    expect(bridge.occlusionPublished).toHaveLength(0)
  })

  it('publishes the menu rectangle as an occlusion when no projection covers it', () => {
    bridge.overlaps = false
    const { instance } = renderMenu()
    flushSync()

    expect(bridge.updates.at(-1)?.enabled).toBe(false)
    expect(bridge.occlusionPublished.length).toBeGreaterThan(0)

    void unmount(instance)
    mounted.splice(mounted.indexOf(instance), 1)
    flushSync()

    expect(bridge.occlusionCleared.length).toBeGreaterThan(0)
  })

  it('closes the menu when the projected panel reports a dismissal', () => {
    bridge.overlaps = true
    const { onClose } = renderMenu()
    flushSync()

    bridge.dismiss?.()
    flushSync()

    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
