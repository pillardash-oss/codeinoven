import { trustedIpcMain as ipcMain } from './trusted-ipc-main'
import { Logger } from '../system/logger'
import { recordAppError, snapshotAppErrors } from '../system/app-error-bridge'
import type { RendererLogEntry, RendererLogLevel, RendererLogSource } from '../../lib/ipc-contract'
import { isBenignRendererErrorMessage } from '../../lib/renderer-error-classification'
import { logEngineNotice } from './renderer-notice-fold'

const MAX_MESSAGE_CHARS = 8000
const MAX_STACK_CHARS = 16000

/**
 * Engine warnings that reach `window.onerror` but describe browser bookkeeping.
 *
 * The patterns live in `lib/renderer-error-classification` because the
 * renderer's own Errors panel applies the same rule. Here they are still
 * recorded, at `dev` and folded per message by `renderer-notice-fold`, so a
 * layout loop someone is actually chasing stays in `main.jsonl` as one line and
 * a count while `error.log` keeps describing failures.
 */
function isBenignRendererError(entry: RendererLogEntry): boolean {
  if (entry.level !== 'error') return false
  return isBenignRendererErrorMessage(entry.message)
}

/**
 * Renderer-to-main durable logging bridge.
 *
 * The renderer runs in its own process and cannot import the main-process
 * `Logger`; JS errors that happen there (uncaught exceptions, unhandled
 * rejections, console errors) used to be invisible on disk. This handler
 * receives a tightly-shaped `RendererLogEntry` from the renderer, bounds and
 * redacts it, and routes it through the existing durable `Logger` so client
 * errors land in the current day folder's `error.log` / `main.jsonl` alongside
 * main-process records.
 *
 * The handler is registered before BrowserWindow navigation (hydration IPC) so
 * the bridge works from the very first renderer statement and is fire-and-forget:
 * it never throws and never blocks the renderer.
 */
function sanitize(raw: unknown): RendererLogEntry | null {
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  const rawLevel = record.level
  if (rawLevel !== 'dev' && rawLevel !== 'info' && rawLevel !== 'error') return null
  const level: RendererLogLevel = rawLevel
  if (typeof record.message !== 'string') return null
  const message = record.message.slice(0, MAX_MESSAGE_CHARS)
  if (!message) return null
  const stack =
    typeof record.stack === 'string' && record.stack
      ? record.stack.slice(0, MAX_STACK_CHARS)
      : undefined
  let source: RendererLogSource = 'error'
  if (
    record.source === 'unhandledrejection' ||
    record.source === 'console' ||
    record.source === 'watchdog'
  ) {
    source = record.source
  }
  const at = typeof record.at === 'number' && Number.isFinite(record.at) ? record.at : Date.now()
  const id =
    typeof record.id === 'string' && record.id.trim() ? record.id.trim().slice(0, 80) : undefined
  return { ...(id ? { id } : {}), level, message, source, stack, at }
}

export function registerRendererLogIpcHandler(): void {
  ipcMain.handle('logger:environment', () => Logger.environmentFacts())
  ipcMain.handle('app:errors', () => snapshotAppErrors())

  ipcMain.handle('renderer:log', (_event, raw: unknown) => {
    const entry = sanitize(raw)
    if (!entry) return
    const prefix = `[renderer:${entry.source}]`
    if (isBenignRendererError(entry)) {
      // Folded, so a layout loop that fires every frame leaves one line and a
      // count instead of a thousand identical records.
      logEngineNotice(prefix, entry.message)
      return
    }
    if (entry.level === 'error' && entry.id) {
      // The renderer's panel already holds this entry; keep the main snapshot
      // so a reloaded or newly attached renderer still shows the same row.
      recordAppError({
        id: entry.id,
        message: entry.message,
        ...(entry.stack ? { details: entry.stack } : {}),
        timestamp: entry.at
      })
    }
    if (entry.stack) {
      Logger.errorFromRenderer(prefix, entry.message, { stack: entry.stack })
      return
    }
    if (entry.level === 'info') Logger.info(prefix, entry.message)
    else if (entry.level === 'dev') Logger.dev(prefix, entry.message)
    else Logger.errorFromRenderer(prefix, entry.message)
  })
}
