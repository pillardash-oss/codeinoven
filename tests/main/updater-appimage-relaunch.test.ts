import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { app, updater } = vi.hoisted(() => ({
  app: { emitter: null as EventEmitter | null, relaunch: vi.fn() },
  updater: { emitter: null as EventEmitter | null, autoRunAppAfterInstall: true }
}))
vi.mock('electron', () => ({
  app: {
    once: (event: string, listener: () => void) => app.emitter?.once(event, listener),
    removeListener: (event: string, listener: () => void) =>
      app.emitter?.removeListener(event, listener),
    relaunch: app.relaunch
  }
}))
vi.mock('electron-updater', () => ({
  default: {
    autoUpdater: {
      get autoRunAppAfterInstall() {
        return updater.autoRunAppAfterInstall
      },
      set autoRunAppAfterInstall(value: boolean) {
        updater.autoRunAppAfterInstall = value
      },
      on: (event: string, listener: (...args: unknown[]) => void) =>
        updater.emitter?.on(event, listener),
      removeListener: (event: string, listener: (...args: unknown[]) => void) =>
        updater.emitter?.removeListener(event, listener)
    }
  }
}))
import { prepareAppImageRelaunch } from '../../src/main/notifications/updater-appimage-relaunch'

afterEach(() => {
  vi.unstubAllEnvs()
  app.relaunch.mockClear()
})

describe('AppImage update handoff', () => {
  function prepare(): () => void {
    app.emitter = new EventEmitter()
    updater.emitter = new EventEmitter()
    updater.autoRunAppAfterInstall = true
    vi.stubEnv('APPIMAGE', join(process.cwd(), 'CodeInOven.AppImage'))
    return prepareAppImageRelaunch()
  }

  it('waits through shutdown and relaunches the renamed installed image once', () => {
    prepare()
    expect(updater.autoRunAppAfterInstall).toBe(false)
    const installed = join(process.cwd(), 'codeinoven-0.6.0.AppImage')
    updater.emitter?.emit('appimage-filename-updated', installed)
    app.emitter?.emit('before-quit')
    expect(app.relaunch).not.toHaveBeenCalled()
    app.emitter?.emit('will-quit')
    app.emitter?.emit('will-quit')
    expect(app.relaunch).toHaveBeenCalledExactlyOnceWith({ execPath: installed, args: [] })
    expect(updater.autoRunAppAfterInstall).toBe(true)
  })

  it('keeps a custom AppImage filename', () => {
    prepare()
    app.emitter?.emit('will-quit')
    expect(app.relaunch).toHaveBeenCalledWith({
      execPath: process.env['APPIMAGE'],
      args: []
    })
  })

  it.each(['error', 'declined'] as const)('cancels relaunch on %s', (reason) => {
    const cancel = prepare()
    if (reason === 'error') updater.emitter?.emit('error', new Error('install failed'))
    else cancel()
    app.emitter?.emit('will-quit')
    expect(app.relaunch).not.toHaveBeenCalled()
    expect(updater.autoRunAppAfterInstall).toBe(true)
    expect(updater.emitter?.listenerCount('appimage-filename-updated')).toBe(0)
  })
})
