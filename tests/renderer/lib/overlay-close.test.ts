// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  closeBlockingSurfaces,
  registerOverlayClose,
  requestCloseTopOverlay
} from '$lib/overlay-close.svelte'

const unregisters: (() => void)[] = []

function register(
  close: () => void,
  options: { blocksSwitching?: boolean; dismiss?: () => void } = {}
): () => void {
  const unregister = registerOverlayClose(
    close,
    options.blocksSwitching ?? true,
    undefined,
    options.dismiss ? { dismiss: options.dismiss } : {}
  )
  unregisters.push(unregister)
  return unregister
}

afterEach(() => {
  while (unregisters.length > 0) unregisters.pop()?.()
})

describe('closeBlockingSurfaces', () => {
  it('steps a surface aside through its dismiss behavior, not its close chord', () => {
    const closeChord = vi.fn()
    const dismiss = vi.fn()
    register(closeChord, { dismiss })

    closeBlockingSurfaces()

    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(closeChord).not.toHaveBeenCalled()
  })

  it('still runs the close chord for a surface that names no dismiss behavior', () => {
    const closeChord = vi.fn()
    register(closeChord)

    closeBlockingSurfaces()

    expect(closeChord).toHaveBeenCalledTimes(1)
  })

  it('leaves surfaces that do not own the window alone', () => {
    const floatingClose = vi.fn()
    register(floatingClose, { blocksSwitching: false })

    closeBlockingSurfaces()

    expect(floatingClose).not.toHaveBeenCalled()
  })

  it('asks the close chord, not the dismiss behavior, for the close shortcut', () => {
    const closeChord = vi.fn()
    const dismiss = vi.fn()
    register(closeChord, { dismiss })

    expect(requestCloseTopOverlay()).toBe(true)

    expect(closeChord).toHaveBeenCalledTimes(1)
    expect(dismiss).not.toHaveBeenCalled()
  })

  it('forgets the dismiss behavior when the surface unregisters', () => {
    const dismiss = vi.fn()
    const unregister = register(vi.fn(), { dismiss })
    unregister()

    closeBlockingSurfaces()

    expect(dismiss).not.toHaveBeenCalled()
  })
})
