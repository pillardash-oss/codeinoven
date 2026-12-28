import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  windows: [] as Array<{ webContents: { send: () => void; isDestroyed: () => boolean } }>,
  send: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => mocks.windows
  }
}))
vi.mock('../../src/main/ipc/renderer-delivery', () => ({ sendToRenderer: mocks.send }))

import { broadcastAppToast } from '../../src/main/ipc/app-toast'
import {
  clearAppErrors,
  installAppErrorBridge,
  recordAppError,
  snapshotAppErrors
} from '../../src/main/system/app-error-bridge'
import { Logger } from '../../src/main/system/logger'

installAppErrorBridge()

beforeEach(() => {
  mocks.send.mockReset()
  mocks.windows.splice(0, mocks.windows.length, {
    webContents: { send: () => undefined, isDestroyed: () => false }
  })
  clearAppErrors()
})

describe('main-process exceptions in the Exceptions panel', () => {
  it('mirrors every Logger.error record with its stack and timestamp', () => {
    Logger.error('The checkout could not be opened', new Error('permission denied'))

    const [entry] = snapshotAppErrors()
    expect(entry.message).toBe('The checkout could not be opened')
    expect(entry.details).toContain('Error: permission denied')
    expect(entry.details).toMatch(/^\s+at /m)
    expect(entry.timestamp).toBeGreaterThan(0)
    expect(mocks.send).toHaveBeenCalledWith(
      mocks.windows[0]?.webContents,
      'app:error',
      expect.objectContaining({ id: entry.id })
    )
  })

  it('keeps renderer-originated log lines out of the main broadcast', () => {
    Logger.errorFromRenderer('[renderer:error]', 'The overlay could not load')

    expect(snapshotAppErrors()).toEqual([])
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('coalesces the same error instead of stacking copies', () => {
    recordAppError({ message: 'An Oven request failed' })
    recordAppError({ message: 'An Oven request failed', details: 'timeout' })

    expect(snapshotAppErrors()).toHaveLength(1)
    expect(snapshotAppErrors()[0]?.count).toBe(2)
    expect(snapshotAppErrors()[0]?.details).toBe('timeout')
  })

  it('records error toasts even when no window is attached to show them', () => {
    mocks.windows.splice(0)
    broadcastAppToast({
      message: 'The screenshot could not be captured',
      type: 'error',
      details: 'permission denied',
      projectId: 'project-1',
      threadId: 'thread-1'
    })

    expect(snapshotAppErrors()).toEqual([
      expect.objectContaining({
        message: 'The screenshot could not be captured',
        details: 'permission denied',
        projectId: 'project-1',
        threadId: 'thread-1'
      })
    ])
  })
})
