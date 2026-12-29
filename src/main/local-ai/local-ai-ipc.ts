/**
 * IPC for the Local AI page.
 *
 * The renderer never runs a shell to answer "is this engine installed": detection,
 * the readiness probe, and the model picker all happen here. The installs and the
 * servers themselves run in the PTY service, so the user watches real output.
 *
 * The engine a call is for travels with every request, because the page serves two
 * of them: `llama-server` for GGUF models and `mlx_lm.server` for MLX repositories.
 * Only llama.cpp writes a log file of its own, so the log channels are the one part
 * that stays llama.cpp-only.
 */
import { BrowserWindow, shell } from 'electron'
import os from 'node:os'
import { isAbsolute } from 'node:path'
import { stat } from 'node:fs/promises'
import { trustedIpcMain as ipcMain } from '../ipc/trusted-ipc-main'
import { sendToRenderer } from '../ipc/renderer-delivery'
// The app's own picker wrapper: it reopens where the human last picked, which
// is what every other file picker here does.
import { dialog } from '../system/file-dialogs'
import {
  isLlamaCppHostValid,
  isLlamaCppPortValid,
  llamaCppBaseUrl,
  localAiModelCopy,
  localAiPtyId,
  type LlamaCppLogStream,
  type LocalAiRuntimeId,
  type LocalAiRuntimeStatus
} from '../../lib/llama-cpp'
import { detectLlamaCppRuntime } from './llama-cpp-runtime'
import { detectMlxRuntime } from './mlx-runtime'
import { localAiServerRunning, probeLocalAiServer, stopLocalAiServer } from './local-ai-process'
import { followLocalAiLog, localAiLogPath, tailLocalAiLog } from './local-ai-log'
import { measureModelPath, resolveModelLocation } from './local-ai-model-location'
import { inspectLocalAiRepo } from './local-ai-repo-profile'
import { adoptCachedModelPath, adoptLocalAiModel, deleteLocalAiModel } from './local-ai-model-store'
import { sharedLocalAiRuntimeRegistry } from './local-ai-runtime-registry'

/** Bounds on the prompt cache a local model is allowed to keep, in bytes. */
const PROMPT_CACHE_MIN_BYTES = 512 * 1024 * 1024
const PROMPT_CACHE_MAX_BYTES = 3 * 1024 * 1024 * 1024

/** The engines the page can launch, and the order a bad value falls back through. */
function readRuntime(value: unknown): LocalAiRuntimeId {
  return value === 'mlx' ? 'mlx' : 'llama.cpp'
}

export function registerLocalAiIpc(
  options: {
    hasPtySession?: (terminalId: string) => boolean
  } = {}
): void {
  const followers = new Map<string, () => void>()

  /** The engine's binary, its version, and the installer that manages it here. */
  ipcMain.handle(
    'localAi:detect',
    (_, rawRuntime: unknown, rawCheckUpdate: unknown): Promise<LocalAiRuntimeStatus> => {
      const checkUpdate = rawCheckUpdate === true
      return readRuntime(rawRuntime) === 'mlx'
        ? detectMlxRuntime(checkUpdate)
        : detectLlamaCppRuntime(checkUpdate)
    }
  )

  /** Whether one of our engines still holds this row's port, whatever its status. */
  ipcMain.handle('localAi:serverRunning', async (_, rawPort: unknown, rawRuntime: unknown) => {
    const port = typeof rawPort === 'number' ? rawPort : Number.NaN
    if (!isLlamaCppPortValid(port)) return false
    return localAiServerRunning(port, readRuntime(rawRuntime))
  })

  /** Ends the process holding a row's port when no PTY of ours owns it. */
  ipcMain.handle('localAi:stopServer', async (_, rawPort: unknown, rawRuntime: unknown) => {
    const port = typeof rawPort === 'number' ? rawPort : Number.NaN
    if (!isLlamaCppPortValid(port)) return false
    return stopLocalAiServer(port, readRuntime(rawRuntime))
  })

  ipcMain.handle('localAi:logPath', (_, rawId: unknown) => localAiLogPath(requireEntryId(rawId)))

  ipcMain.handle('localAi:logTail', (_, rawId: unknown) => tailLocalAiLog(requireEntryId(rawId)))

  /** Subscribe or unsubscribe a row's log stream, seeding what the file holds. */
  ipcMain.handle(
    'localAi:logStream',
    async (event, rawId: unknown, rawFollow: unknown): Promise<LlamaCppLogStream> => {
      const entryId = requireEntryId(rawId)
      const follow = rawFollow === true
      const lines = await tailLocalAiLog(entryId)
      const existing = followers.get(entryId)
      if (existing) {
        existing()
        followers.delete(entryId)
      }
      if (!follow) return { source: 'file', lines }
      const sessionAlive = options.hasPtySession?.(localAiPtyId(entryId)) ?? false
      if (sessionAlive) {
        // The PTY is still streaming this row's output, so a second source would
        // print every line twice.
        return { source: 'pty', lines: [] }
      }
      const target = event.sender
      // The card already listens on the PTY data channel for this row, so a
      // followed log file arrives exactly like the terminal output it replaces.
      const channel = `pty:data:${localAiPtyId(entryId)}`
      let stop = (): void => undefined
      const follower = await followLocalAiLog(entryId, (chunk) => {
        if (!sendToRenderer(target, channel, chunk)) stop()
      })
      stop = (): void => {
        follower.stop()
        if (followers.get(entryId) === stop) followers.delete(entryId)
      }
      followers.set(entryId, stop)
      return { source: 'file', lines }
    }
  )

  ipcMain.handle(
    'localAi:probe',
    async (_, rawHost: unknown, rawPort: unknown, rawRuntime: unknown) => {
      if (typeof rawHost !== 'string' || !isLlamaCppHostValid(rawHost)) {
        return { ready: false, models: [], error: 'The host is not valid' }
      }
      const port = typeof rawPort === 'number' ? rawPort : Number.NaN
      if (!isLlamaCppPortValid(port)) {
        return { ready: false, models: [], error: 'The port is not valid' }
      }
      // A row may bind every interface; the probe always goes over loopback,
      // which is where that server listens too.
      return probeLocalAiServer(
        llamaCppBaseUrl({ host: rawHost, port }),
        port,
        readRuntime(rawRuntime)
      )
    }
  )

  /**
   * Where the model this row downloaded lives, so the row stops naming a tag and
   * names the folder instead. Asked once, when the row answers.
   */
  ipcMain.handle(
    'localAi:modelLocation',
    async (_, rawReference: unknown, rawHost: unknown, rawPort: unknown, rawRuntime: unknown) => {
      if (typeof rawReference !== 'string' || rawReference.length > 512) return null
      if (typeof rawHost !== 'string' || !isLlamaCppHostValid(rawHost)) return null
      const port = typeof rawPort === 'number' ? rawPort : Number.NaN
      if (!isLlamaCppPortValid(port)) return null
      return resolveModelLocation({
        baseUrl: llamaCppBaseUrl({ host: rawHost, port }),
        runtime: readRuntime(rawRuntime),
        reference: rawReference
      })
    }
  )

  /**
   * Which engine of ours can serve a repository, read from the repository itself.
   *
   * The page asks this before it starts a row saved from a Hugging Face tag, so a
   * repository the wrong engine cannot load is named before a multi-gigabyte
   * download rather than after one.
   */
  ipcMain.handle('localAi:repoProfile', async (_, rawReference: unknown) => {
    const reference = typeof rawReference === 'string' ? rawReference.slice(0, 512) : ''
    return inspectLocalAiRepo(reference)
  })

  /**
   * Move a finished download into the app's own model directory.
   *
   * The cache a model is fetched into is the engine's scratch area, so the row is
   * rewritten to a path the app owns once the weights are all there.
   */
  ipcMain.handle(
    'localAi:adoptModel',
    async (_, rawReference: unknown, rawPath: unknown): Promise<string | null> => {
      if (typeof rawReference !== 'string' || rawReference.length > 512) return null
      if (typeof rawPath !== 'string' || rawPath.length > 4_096) return null
      return await adoptLocalAiModel(rawReference, rawPath)
    }
  )

  /**
   * Move a model a saved row already points at out of the cache it landed in.
   *
   * Rows saved before models had their own folder still name the cache, and their
   * commands still show that path. The page runs this once per row.
   */
  ipcMain.handle('localAi:adoptPath', async (_, rawPath: unknown): Promise<string | null> => {
    if (typeof rawPath !== 'string' || rawPath.length > 4_096) return null
    return await adoptCachedModelPath(rawPath)
  })

  /** Delete a model the app owns, and nothing else. */
  ipcMain.handle('localAi:deleteModel', async (_, rawPath: unknown): Promise<boolean> => {
    if (typeof rawPath !== 'string' || rawPath.length > 4_096) return false
    return await deleteLocalAiModel(rawPath)
  })

  /**
   * How much of this machine a local model's prompt cache may hold.
   *
   * `mlx_lm.server` bounds that cache only when it is told to, and an unbounded
   * cache is what turns a loaded model into a Metal out-of-memory failure. The page
   * caps a row that names no cap of its own at this share of RAM.
   */
  ipcMain.handle('localAi:memoryBudget', () => {
    const totalBytes = os.totalmem()
    const promptCacheBytes = Math.min(
      PROMPT_CACHE_MAX_BYTES,
      Math.max(PROMPT_CACHE_MIN_BYTES, Math.round(totalBytes * 0.1))
    )
    return { totalBytes, promptCacheBytes }
  })

  ipcMain.handle('localAi:pickModel', async (_event, rawRuntime: unknown) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
    if (win && !win.isFocused()) win.focus()
    const runtime = readRuntime(rawRuntime)
    const copy = localAiModelCopy(runtime)
    // An MLX model is a folder of weights; a GGUF model is a single file. The
    // dialog names and filters what this engine actually loads, so a wrong choice
    // is obvious before the user picks it.
    const options: Electron.OpenDialogOptions =
      runtime === 'mlx'
        ? { title: copy.pickTitle, properties: ['openDirectory'] }
        : {
            title: copy.pickTitle,
            properties: ['openFile'],
            filters: [
              { name: 'GGUF models', extensions: ['gguf'] },
              { name: 'All Files', extensions: ['*'] }
            ]
          }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled) return null
    return result.filePaths[0] ?? null
  })

  /**
   * Bytes the row's model occupies on disk, for the card's size column.
   *
   * A model the user keeps anywhere on the machine is the app's to measure, not
   * the renderer's: the walk over an MLX snapshot runs here, off the UI thread.
   */
  ipcMain.handle('localAi:modelSize', async (_, rawPath: unknown) => {
    const path = readModelPath(rawPath)
    return path ? await measureModelPath(path) : null
  })

  /**
   * Show the row's model in the OS file manager.
   *
   * A GGUF model is a file, so it is highlighted in its folder; an MLX model is
   * a folder of weights, so the folder itself opens. The path is only stat-ed,
   * never read, which is what lets a model outside the app's own roots open
   * without a scope grant.
   */
  ipcMain.handle('localAi:revealModel', async (_, rawPath: unknown): Promise<boolean> => {
    const path = readModelPath(rawPath)
    if (!path) return false
    try {
      const metadata = await stat(path)
      if (metadata.isDirectory()) return (await shell.openPath(path)) === ''
      if (!metadata.isFile()) return false
      shell.showItemInFolder(path)
      return true
    } catch {
      return false
    }
  })

  // The page's "Unload now": the user overriding the idle window, which the
  // confirmation card warns about before it reaches here.
  ipcMain.handle('localAi:unloadNow', () => sharedLocalAiRuntimeRegistry().unloadNow())
}

/**
 * A model path the page asks about: absolute, bounded, and never a link to
 * somewhere else. Anything the caller could not have meant is null.
 */
function readModelPath(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const path = value.trim()
  if (path.length === 0 || path.length > 4_096) return null
  if (path.includes('\0') || !isAbsolute(path)) return null
  return path
}

/** The row id names a log file, so it is validated here, not at the log path. */
function requireEntryId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 80) {
    throw new Error('Unknown local AI server id')
  }
  return value.trim()
}
