import { describe, expect, it, vi } from 'vitest'

/**
 * A parked view and a displayed view are the same native object, and a
 * `WebContentsView` lives in exactly one window. Parking a view the app window is
 * showing therefore removes it from the window and leaves the user looking at an
 * empty frame under a tab that still names its page: the black tab with a real
 * title that only came back after leaving the browser view and returning to it.
 */

interface FakeWindowInit {
  width: number
  height: number
  x: number
  y: number
}

class FakeWindow {
  readonly contentView: {
    children: unknown[]
    addChildView: (view: unknown) => void
    removeChildView: (view: unknown) => void
  }
  private destroyed = false
  private visible = false
  shownInactive = 0

  constructor(init: FakeWindowInit) {
    this.bounds = { x: init.x, y: init.y, width: init.width, height: init.height }
    this.contentView = {
      children: [],
      addChildView: (view: unknown) => {
        const index = this.contentView.children.indexOf(view)
        if (index >= 0) this.contentView.children.splice(index, 1)
        this.contentView.children.push(view)
      },
      removeChildView: (view: unknown) => {
        const index = this.contentView.children.indexOf(view)
        if (index >= 0) this.contentView.children.splice(index, 1)
      }
    }
  }

  bounds: { x: number; y: number; width: number; height: number }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isVisible(): boolean {
    return this.visible
  }

  isMinimized(): boolean {
    return false
  }

  getBounds() {
    return this.bounds
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = bounds
  }

  showInactive(): void {
    this.visible = true
    this.shownInactive += 1
  }

  setIgnoreMouseEvents(): void {}

  setMenuBarVisibility(): void {}

  on(): void {}

  off(): void {}

  destroy(): void {
    this.destroyed = true
    this.visible = false
    for (const child of [...this.contentView.children]) {
      this.contentView.removeChildView(child)
    }
  }

  private onClose: (() => void) | null = null
}

const windows: FakeWindow[] = []

vi.mock('electron', () => ({
  BaseWindow: class {
    private readonly window: FakeWindow
    constructor(init: FakeWindowInit) {
      this.window = new FakeWindow(init)
      windows.push(this.window)
    }
    get contentView() {
      return this.window.contentView
    }
    isDestroyed() {
      return this.window.isDestroyed()
    }
    isVisible() {
      return this.window.isVisible()
    }
    isMinimized() {
      return this.window.isMinimized()
    }
    getBounds() {
      return this.window.getBounds()
    }
    getContentBounds() {
      return this.window.getBounds()
    }
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      this.window.setBounds(bounds)
    }
    showInactive() {
      this.window.showInactive()
    }
    setIgnoreMouseEvents() {}
    setMenuBarVisibility() {}
    on() {}
    off() {}
    destroy() {
      this.window.destroy()
    }
  },
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1728, height: 1080 } }),
    on: () => undefined,
    off: () => undefined
  }
}))

const { BrowserTabStage } = await import('../../../src/main/browser/browser-service/browser-stage')

/** A view shaped enough for the stage: contents, bounds and window parentage. */
function fakeView(input: { id: number; visible?: 'visible' | 'hidden' | 'detached' }) {
  const view = {
    bounds: null as { x: number; y: number; width: number; height: number } | null,
    webContents: {
      id: input.id,
      isDestroyed: () => false,
      mainFrame: { detached: input.visible === 'detached' },
      executeJavaScript: async () =>
        input.visible === 'hidden' ? 'hidden' : input.visible === 'visible' ? 'visible' : '',
      sendInputEvent: () => undefined
    },
    setBounds(bounds: { x: number; y: number; width: number; height: number }) {
      view.bounds = bounds
    }
  }
  return view as unknown as import('electron').WebContentsView
}

describe('parking a browser tab', () => {
  it('never takes a view the app window is showing', async () => {
    const appWindow = new (await import('electron')).BaseWindow({
      width: 800,
      height: 600,
      x: 0,
      y: 0
    })
    appWindow.showInactive()
    const stage = new BrowserTabStage(appWindow)
    const view = fakeView({ id: 7, visible: 'visible' })
    appWindow.contentView.addChildView(view)

    stage.park(view, { width: 1280, height: 800 })

    expect(stage.isParked(view)).toBe(false)
    expect(appWindow.contentView.children).toContain(view)
    const stageWindow = windows[windows.length - 1]
    expect(stageWindow?.contentView.children ?? []).not.toContain(view)
    stage.dispose()
  })

  it('parks a view the app window has let go', async () => {
    const appWindow = new (await import('electron')).BaseWindow({
      width: 800,
      height: 600,
      x: 0,
      y: 0
    })
    appWindow.showInactive()
    const stage = new BrowserTabStage(appWindow)
    const view = fakeView({ id: 8, visible: 'visible' })
    appWindow.contentView.addChildView(view)
    appWindow.contentView.removeChildView(view)

    stage.park(view, { width: 1280, height: 800 })

    expect(stage.isParked(view)).toBe(true)
    stage.dispose()
  })

  it('answers that a page mid-navigation is nothing to repair', async () => {
    const appWindow = new (await import('electron')).BaseWindow({
      width: 800,
      height: 600,
      x: 0,
      y: 0
    })
    appWindow.showInactive()
    const stage = new BrowserTabStage(appWindow)
    const view = fakeView({ id: 9, visible: 'detached' })
    stage.park(view, { width: 1280, height: 800 })

    await expect(stage.verifyVisible(view)).resolves.toBe(true)
    stage.dispose()
  })

  it('reports a page that says it is hidden, so the stage is rebuilt', async () => {
    const appWindow = new (await import('electron')).BaseWindow({
      width: 800,
      height: 600,
      x: 0,
      y: 0
    })
    appWindow.showInactive()
    const stage = new BrowserTabStage(appWindow)
    const view = fakeView({ id: 10, visible: 'hidden' })
    stage.park(view, { width: 1280, height: 800 })

    await expect(stage.verifyVisible(view)).resolves.toBe(false)
    stage.dispose()
  })

  it('does not re-park a view a restart finds on the app window', async () => {
    const appWindow = new (await import('electron')).BaseWindow({
      width: 800,
      height: 600,
      x: 0,
      y: 0
    })
    appWindow.showInactive()
    const stage = new BrowserTabStage(appWindow)
    const view = fakeView({ id: 11, visible: 'visible' })
    stage.park(view, { width: 1280, height: 800 })
    // The user brings the page on screen while the stage is being rebuilt.
    const parked = windows[windows.length - 1]
    parked?.contentView.removeChildView(view)
    appWindow.contentView.addChildView(view)

    stage.restart(view, { width: 1280, height: 800 })
    await new Promise((resolve) => setImmediate(resolve))

    expect(appWindow.contentView.children).toContain(view)
    expect(stage.isParked(view)).toBe(false)
    stage.dispose()
  })
})
