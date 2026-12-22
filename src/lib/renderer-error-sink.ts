/**
 * Lets the lightweight renderer logger mirror a caught failure into the
 * Exceptions panel without importing the panel's store (which would create a
 * cycle through the workspace and IPC stores).
 *
 * The sink lives on `window` under a symbol so module re-evaluation replaces
 * the previous one instead of stacking callbacks.
 */
export interface RendererErrorSink {
  (id: string, message: string, cause?: unknown): void
}

const SINK_KEY = Symbol.for('codeinoven.renderer-error-sink')

type WindowSinkHost = { [key: symbol]: unknown }

function sinkHost(): WindowSinkHost | null {
  if (typeof window === 'undefined') return null
  return window as unknown as WindowSinkHost
}

/** Install the active panel-side sink. Passing null clears it. */
export function setRendererErrorSink(sink: RendererErrorSink | null): void {
  const host = sinkHost()
  if (!host) return
  host[SINK_KEY] = sink ?? undefined
}

/**
 * Hand a caught renderer failure to the panel, when one is listening.
 *
 * Error reporting itself must never throw or interfere with the original error.
 */
export function notifyRendererErrorSink(id: string, message: string, cause?: unknown): void {
  const host = sinkHost()
  const sink = host?.[SINK_KEY]
  if (typeof sink !== 'function') return
  try {
    ;(sink as RendererErrorSink)(id, message, cause)
  } catch {
    // A broken error reporter must not replace the failure it was reporting.
  }
}
