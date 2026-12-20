// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'

vi.mock('$lib/ipc.svelte', () => ({
  invoke: vi.fn(async () => undefined),
  subscribe: vi.fn(() => () => {}),
  subscribeGuarded: vi.fn(() => () => {})
}))

if (typeof globalThis.ResizeObserver !== 'function') {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    writable: true,
    configurable: true,
    value: class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
  })
}

if (typeof Element.prototype.animate !== 'function') {
  Object.defineProperty(Element.prototype, 'animate', {
    writable: true,
    configurable: true,
    value: () => ({
      onfinish: null,
      cancel: () => {},
      finish: () => {},
      addEventListener: () => {},
      removeEventListener: () => {}
    })
  })
}

import WorkingTrace from '$lib/components/threads/WorkingTrace.svelte'
import type { AgentPart } from '$shared/types'

const toolPart: AgentPart = {
  type: 'tool',
  id: 'tool-1',
  messageID: 'message-1',
  callID: 'call-1',
  tool: 'bash',
  state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt' }
}

let mountCount = 0

function mountTrace(): {
  scroller: HTMLDivElement
  onLoadOlderParts: ReturnType<typeof vi.fn>
  destroy: () => void
} {
  mountCount += 1
  const scroller = document.createElement('div')
  scroller.className = 'conversation-scroll'
  Object.defineProperty(scroller, 'scrollTop', { writable: true, configurable: true, value: 0 })
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 })
  scroller.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: 600,
      left: 0,
      right: 1000,
      width: 1000,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({})
    }) as DOMRect
  document.body.append(scroller)
  const onLoadOlderParts = vi.fn(async () => {})
  const component = mount(WorkingTrace, {
    target: scroller,
    props: {
      parts: [toolPart],
      open: true,
      busy: true,
      active: true,
      totalSteps: 164,
      olderPartsAvailable: true,
      onLoadOlderParts,
      projectId: 'project-1',
      threadId: `scope-${mountCount}`
    }
  })
  return {
    scroller,
    onLoadOlderParts,
    destroy: () => {
      void unmount(component)
      scroller.remove()
    }
  }
}

describe('WorkingTrace lazy older-step paging', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('pulls older steps when the transcript is scrolled up to its top', async () => {
    const trace = mountTrace()
    await tick()
    // The transcript sits partway down the trace, then the reader scrolls up
    // to the very top. A prompt or other block above the trace keeps its first
    // row away from the scroller top, which the old header-relative band read
    // as "not at the top" forever.
    trace.scroller.scrollTop = 120
    trace.scroller.dispatchEvent(new Event('scroll'))
    await tick()
    trace.scroller.scrollTop = 0
    trace.scroller.dispatchEvent(new Event('scroll'))
    await tick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(trace.onLoadOlderParts).toHaveBeenCalled()
    trace.destroy()
  })

  it('pulls older steps when the trace starts below other content in the viewport', async () => {
    const original = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.classList.contains('conversation-scroll')) {
        return {
          top: 0,
          bottom: 600,
          left: 0,
          right: 1000,
          width: 1000,
          height: 600,
          x: 0,
          y: 0,
          toJSON: () => ({})
        } as DOMRect
      }
      // A prompt or earlier answer above the trace pushes its first row down
      // the viewport; it is still visibly on screen at the top of the loaded
      // work, so scrolling up must still page older steps in.
      return {
        top: 200,
        bottom: 250,
        left: 0,
        right: 1000,
        width: 1000,
        height: 50,
        x: 0,
        y: 200,
        toJSON: () => ({})
      } as DOMRect
    }
    try {
      const trace = mountTrace()
      await tick()
      trace.scroller.scrollTop = 100
      trace.scroller.dispatchEvent(new Event('scroll'))
      await tick()
      trace.scroller.scrollTop = 50
      trace.scroller.dispatchEvent(new Event('scroll'))
      await tick()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(trace.onLoadOlderParts).toHaveBeenCalled()
      trace.destroy()
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original
    }
  })
})
