import { randomUUID } from 'node:crypto'
import { BrowserWindow } from 'electron'
import { sendToRenderer } from '../ipc/renderer-delivery'
import type { AppErrorRecord } from '../../lib/ipc/app-errors'
import { Logger } from './logger'

/**
 * Main-process half of the Exceptions tab.
 *
 * Every main-process error (a caught failure logged through `Logger.error`, an
 * uncaught exception, an unhandled rejection, or an error toast raised by main)
 * is recorded here and pushed to every live renderer. A bounded snapshot is
 * kept for renderers that attach later, covering a parked window and errors
 * raised before the first window loaded: the failure that never appeared as a
 * toast is still there to read, copy and report.
 */
const MAX_RECORDS = 100
const MAX_MESSAGE_CHARS = 8000
const MAX_DETAILS_CHARS = 16000

export interface AppErrorInput {
  id?: string
  message: string
  details?: string
  timestamp?: number
  projectId?: string
  threadId?: string
}

let records: AppErrorRecord[] = []
let installed = false
let broadcasting = false

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

/** Push one record to every open window; failures to deliver never recurse. */
function broadcastRecord(record: AppErrorRecord): void {
  if (broadcasting) return
  broadcasting = true
  try {
    for (const win of BrowserWindow.getAllWindows()) {
      sendToRenderer(win.webContents, 'app:error', record)
    }
  } catch (error) {
    // Let the durable log carry a broken delivery path without re-entering the
    // bridge that is currently broadcasting.
    Logger.errorFromRenderer('An app exception could not be shown in the Exceptions panel', error)
  } finally {
    broadcasting = false
  }
}

/**
 * Record one main-process failure and mirror it to every renderer.
 *
 * Identical messages coalesce into one row with a count, matching the
 * renderer's own panel, so a repeating failure does not flood the list.
 */
export function recordAppError(input: AppErrorInput): AppErrorRecord | null {
  const message = clip(input.message.trim(), MAX_MESSAGE_CHARS)
  if (!message) return null
  const details = input.details?.trim() ? clip(input.details.trim(), MAX_DETAILS_CHARS) : undefined
  const timestamp =
    typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
      ? input.timestamp
      : Date.now()
  const existing = records.find((entry) => entry.message === message)
  if (existing) {
    const updated: AppErrorRecord = {
      ...existing,
      count: existing.count + 1,
      ...((existing.details ?? details) ? { details: existing.details ?? details } : {}),
      ...((existing.projectId ?? input.projectId)
        ? { projectId: existing.projectId ?? input.projectId }
        : {}),
      ...((existing.threadId ?? input.threadId)
        ? { threadId: existing.threadId ?? input.threadId }
        : {})
    }
    records = records.map((entry) => (entry.id === existing.id ? updated : entry))
    broadcastRecord(updated)
    return updated
  }
  const record: AppErrorRecord = {
    id: input.id?.trim() || randomUUID(),
    kind: 'error',
    message,
    timestamp,
    count: 1,
    ...(details ? { details } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.threadId ? { threadId: input.threadId } : {})
  }
  records = [record, ...records].slice(0, MAX_RECORDS)
  broadcastRecord(record)
  return record
}

/** Bounded main-process exceptions, newest first, for a newly attached renderer. */
export function snapshotAppErrors(): AppErrorRecord[] {
  return records.map((record) => ({ ...record }))
}

/** Test seam: drop the recorded exceptions without uninstalling the hooks. */
export function clearAppErrors(): void {
  records = []
}

/**
 * Install the main-process capture path once.
 *
 * Main listens to the durable logger before it writes its first record; every
 * error-level line that did not originate from a renderer already captured
 * locally becomes a visual record in the Exceptions tab.
 */
export function installAppErrorBridge(): void {
  if (installed) return
  installed = true
  Logger.onError(({ message, details, timestamp }) => {
    recordAppError({ message, ...(details ? { details } : {}), timestamp })
  })
}
