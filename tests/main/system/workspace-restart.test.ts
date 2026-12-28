import { beforeEach, describe, expect, it, vi } from 'vitest'

const showMessageBox = vi.hoisted(() => vi.fn())
const focus = vi.hoisted(() => vi.fn())

vi.mock('electron', () => ({
  app: { focus },
  dialog: { showMessageBox }
}))
vi.mock('../../../src/main/system/logger', () => ({
  Logger: { info: vi.fn(), error: vi.fn(), dev: vi.fn() }
}))

import {
  markWorkspaceResponsive,
  markWorkspaceUnresponsive,
  offerWorkspaceRestart,
  requestWorkspaceRestart
} from '../../../src/main/system/workspace-restart'

interface FakeContents {
  isCrashed: () => boolean
  isDestroyed: () => boolean
  forcefullyCrashRenderer: ReturnType<typeof vi.fn>
  reload: ReturnType<typeof vi.fn>
}

interface FakeWindow {
  isDestroyed: () => boolean
  webContents: FakeContents
}

function makeTarget(crashed = false): {
  contents: FakeContents
  window: FakeWindow
  openWindow: ReturnType<typeof vi.fn>
  target: { window: () => never; openWindow: () => void }
} {
  const contents: FakeContents = {
    isCrashed: () => crashed,
    isDestroyed: () => false,
    forcefullyCrashRenderer: vi.fn(),
    reload: vi.fn()
  }
  const window: FakeWindow = { isDestroyed: () => false, webContents: contents }
  const openWindow = vi.fn()
  const target = {
    window: () => window as never,
    openWindow: () => openWindow()
  }
  return { contents, window, openWindow, target }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

beforeEach(() => {
  showMessageBox.mockReset()
  focus.mockReset()
})

describe('workspace restart under a frozen renderer', () => {
  it('rebuilds a renderer known to be unresponsive without waiting on a dialog', async () => {
    const { contents, target } = makeTarget()
    markWorkspaceUnresponsive(contents as never)
    showMessageBox.mockReturnValue(new Promise(() => {}))

    await requestWorkspaceRestart(target)

    expect(showMessageBox).not.toHaveBeenCalled()
    expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    markWorkspaceResponsive(contents as never)
  })

  it('lets an explicit tray restart supersede the automatic not-responding offer', async () => {
    const { contents, target } = makeTarget()
    markWorkspaceUnresponsive(contents as never)
    const offer = deferred<{ response: number; checkboxChecked: boolean }>()
    showMessageBox.mockReturnValue(offer.promise)

    const offering = offerWorkspaceRestart(target)
    expect(showMessageBox).toHaveBeenCalledTimes(1)

    await requestWorkspaceRestart(target)

    expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    offer.resolve({ response: -1, checkboxChecked: false })
    await offering
    expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
    markWorkspaceResponsive(contents as never)
  })

  it('still confirms an explicit restart for a renderer that is answering', async () => {
    const { contents, target } = makeTarget()
    showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false })

    await requestWorkspaceRestart(target)

    expect(showMessageBox).toHaveBeenCalledTimes(1)
    expect(contents.forcefullyCrashRenderer).toHaveBeenCalledTimes(1)
  })

  it('leaves an answering renderer alone when the restart question is cancelled', async () => {
    const { contents, target } = makeTarget()
    showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false })

    await requestWorkspaceRestart(target)

    expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled()
  })
})
