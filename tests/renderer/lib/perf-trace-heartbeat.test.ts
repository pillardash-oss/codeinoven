// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The heartbeat must survive losing its document.
 *
 * Importing the tracer installs a 250ms interval that reads `document`. A test
 * environment tears its document down at the end of the file, and the interval
 * outlives that teardown, so its next beat used to throw `ReferenceError:
 * document is not defined` from a timer no test can catch — which failed the
 * whole Quality job while every test passed. The beat now ends the heartbeat
 * instead of throwing, and this test is what keeps it that way.
 */
describe('renderer perf-trace heartbeat', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('ends itself instead of throwing when the document is gone', async () => {
    vi.useFakeTimers()
    const { perfTracer } = await import('$lib/perf-trace')
    expect(perfTracer).toBeDefined()

    vi.stubGlobal('document', undefined)

    expect(() => vi.advanceTimersByTime(1_000)).not.toThrow()
    // The stopped heartbeat does not keep waking up either.
    expect(() => vi.advanceTimersByTime(1_000)).not.toThrow()
  })
})
