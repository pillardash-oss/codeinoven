/**
 * Generated JavaScript shared by Pi's shell-tool wrappers for background runs.
 *
 * OpenCode lets the model run a shell call in the background: the tool returns
 * immediately, the turn ends, and when the command finishes the harness wakes
 * the same session with the command's result. Pi's built-in shell tools have no
 * such mode, so this module provides the small runtime both app-owned extended
 * shell tools share (`bash` in the base-tools extension and `powershell`/`cmd`
 * in the Windows shell extension).
 *
 * The shared code lives at module scope of the composed extension, so there is
 * one registry of live background shells per Pi process, one stop-flag poller,
 * and one status snapshot channel. It is deliberately dependency-light: it
 * spawns the command directly, writes output to a project scratch log, watches
 * completion, and calls `pi.sendMessage(..., { triggerTurn: true })` to wake the
 * thread — the same wake channel background sub-agents use.
 */
import {
  CIO_BACKGROUND_SHELL_DONE_MESSAGE_TYPE,
  CIO_BACKGROUND_SHELL_STATUS_KEY
} from '../../../../lib/core-tools'

export function piBackgroundShellSharedSource(): string {
  return String.raw`import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Type } from 'typebox'

const CIO_BG_STATUS_KEY = ${JSON.stringify(CIO_BACKGROUND_SHELL_STATUS_KEY)}
const CIO_BG_DONE_TYPE = ${JSON.stringify(CIO_BACKGROUND_SHELL_DONE_MESSAGE_TYPE)}
const CIO_BG_STOP_FLAG_PATH = '__CIO_STOP_FLAG_PATH__'
const CIO_BG_MAX_OUTPUT = 24000
const CIO_BG_STOP_POLL_MS = 400
const CIO_BG_STOP_GRACE_MS = 2000

const CIO_BG_PARAMETER_DESCRIPTION =
  'Run the command in the background and return immediately. When it finishes you are resumed automatically with its exit status and output; use it for a long command that finishes on its own (a build, a test suite, a full check). For a dev server, probe instance or watcher that must keep running, use cio_process_start instead.'

const CIO_BG_DESCRIPTION_SUFFIX =
  '\n\nPass background:true to run a command without waiting for it. The command runs to completion in the background and wakes you with its result; keep working on other things or end your turn and act when the result arrives.'

let __cioBackgroundShellsHolder = null

/**
 * The Pi session's shell environment. Mirrors the PI_* variables Pi's built-in
 * bash tool exposes, so a background script sees the same session it would in
 * the foreground.
 */
function __cioShellEnvironment(ctx) {
  const env = Object.assign({}, process.env)
  delete env.PI_SESSION_ID
  delete env.PI_SESSION_FILE
  delete env.PI_PROVIDER
  delete env.PI_MODEL
  delete env.PI_REASONING_LEVEL
  if (!ctx) return env
  try {
    const manager = ctx.sessionManager
    if (manager && typeof manager.getSessionId === 'function') {
      const id = manager.getSessionId()
      if (id) env.PI_SESSION_ID = id
    }
    if (manager && typeof manager.getSessionFile === 'function') {
      const file = manager.getSessionFile()
      if (file) env.PI_SESSION_FILE = file
    }
  } catch {}
  try {
    const model = ctx.model
    if (model && model.provider) env.PI_PROVIDER = model.provider
    if (model && model.id) env.PI_MODEL = model.id
    if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel
  } catch {}
  return env
}

function __cioReadBoundedTail(path, maxBytes) {
  try {
    const size = statSync(path).size
    if (!size) return ''
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    const fd = openSync(path, 'r')
    try {
      readSync(fd, buffer, 0, length, size - length)
    } finally {
      closeSync(fd)
    }
    return buffer.toString('utf8')
  } catch {
    return ''
  }
}

/**
 * One shared registry for every background shell a Pi process owns.
 *
 * A shell is started in its own process group on POSIX so a stop can kill its
 * whole tree; output goes to .cio/tmp/background-shells/<id>.log; completion
 * sends one custom message that triggers a new turn on the session. The status
 * snapshot is republished on every start/finish so the app knows the session
 * still holds background work (and does not evict its Pi process or start an
 * unattended update under it).
 */
function __cioBackgroundShells(pi) {
  if (__cioBackgroundShellsHolder && __cioBackgroundShellsHolder.pi === pi) {
    return __cioBackgroundShellsHolder.api
  }
  const shells = new Map()
  let uiRef = null
  let counter = 0
  let stopPollTimer = null
  let stopFlagMtimeMs = -1
  let lastStopToken = ''
  let consumedStopToken = ''
  let processExitBound = false

  function publishStatus() {
    const ui = uiRef
    if (!ui || typeof ui.setStatus !== 'function') return
    const snapshot = []
    for (const record of shells.values()) {
      snapshot.push({
        shellId: record.shellId,
        ...(typeof record.pid === 'number' ? { pid: record.pid } : {}),
        command: record.command,
        cwd: record.cwd,
        startedAt: record.startedAt
      })
    }
    try {
      ui.setStatus(CIO_BG_STATUS_KEY, JSON.stringify({ shells: snapshot }))
    } catch {}
  }

  function signalShell(record, signal) {
    if (!record.pid) return
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/pid', String(record.pid), '/t', '/f'], {
          windowsHide: true,
          stdio: 'ignore'
        })
        killer.once('error', () => {
          try {
            record.child.kill()
          } catch {}
        })
      } catch {
        try {
          record.child.kill()
        } catch {}
      }
      return
    }
    try {
      process.kill(-record.pid, signal)
    } catch {
      try {
        record.child.kill(signal)
      } catch {}
    }
  }

  function terminateShell(record, reason) {
    if (record.finished) return
    if (reason === 'stop') record.stopRequested = true
    if (reason === 'timeout') record.timedOut = true
    signalShell(record, 'SIGTERM')
    if (process.platform !== 'win32' && !record.killEscalation) {
      record.killEscalation = setTimeout(() => {
        if (!record.finished) signalShell(record, 'SIGKILL')
      }, CIO_BG_STOP_GRACE_MS)
      if (record.killEscalation && typeof record.killEscalation.unref === 'function') {
        record.killEscalation.unref()
      }
    }
  }

  function pollStop() {
    if (shells.size === 0) {
      if (stopPollTimer) {
        clearInterval(stopPollTimer)
        stopPollTimer = null
      }
      return
    }
    let token = ''
    try {
      const info = statSync(CIO_BG_STOP_FLAG_PATH)
      if (info.mtimeMs !== stopFlagMtimeMs) {
        stopFlagMtimeMs = info.mtimeMs
        const parsed = JSON.parse(readFileSync(CIO_BG_STOP_FLAG_PATH, 'utf8'))
        const source = parsed && typeof parsed === 'object' ? parsed : {}
        lastStopToken = typeof source.token === 'string' ? source.token : ''
      }
      token = lastStopToken
    } catch {
      stopFlagMtimeMs = -1
      lastStopToken = ''
    }
    if (!token || token === consumedStopToken) return
    consumedStopToken = token
    for (const record of Array.from(shells.values())) terminateShell(record, 'stop')
  }

  function ensureStopPoll() {
    if (stopPollTimer) return
    stopPollTimer = setInterval(pollStop, CIO_BG_STOP_POLL_MS)
    if (stopPollTimer && typeof stopPollTimer.unref === 'function') stopPollTimer.unref()
  }

  function finishShell(record, info) {
    if (record.finished) return
    record.finished = true
    if (record.timeoutTimer) clearTimeout(record.timeoutTimer)
    if (record.killEscalation) clearTimeout(record.killEscalation)
    shells.delete(record.shellId)
    publishStatus()
    if (shells.size === 0 && stopPollTimer) {
      clearInterval(stopPollTimer)
      stopPollTimer = null
    }
    if (record.stopRequested || record.shuttingDown) return
    const durationMs = Date.now() - record.startedAt
    const duration = (durationMs / 1000).toFixed(1) + 's'
    const output = __cioReadBoundedTail(record.logPath, CIO_BG_MAX_OUTPUT)
    let outcome = 'exit code ' + (info.exitCode === null || info.exitCode === undefined ? 0 : info.exitCode)
    if (info.spawnError) outcome = 'failed to start: ' + info.spawnError
    else if (record.timedOut) outcome = 'timed out after ' + record.timeoutSeconds + ' seconds'
    else if (info.signal) outcome = 'terminated by signal ' + info.signal
    const logNote = 'Full output: ' + record.logPath
    const content =
      'Background command finished (shell ID: ' + record.shellId + ', ' + outcome + ', duration: ' + duration + ').' +
      '\n\nCommand:\n' + record.command +
      '\n\n' + (output ? 'Output:\n' + output : '(no output)') +
      '\n\n' + logNote
    try {
      if (pi && typeof pi.sendMessage === 'function') {
        void pi.sendMessage(
          {
            customType: CIO_BG_DONE_TYPE,
            content,
            display: false,
            details: {
              shellId: record.shellId,
              pid: record.pid,
              command: record.command,
              cwd: record.cwd,
              exitCode: info.exitCode === undefined ? null : info.exitCode,
              signal: info.signal || null,
              timedOut: record.timedOut === true,
              spawnError: info.spawnError || null,
              durationMs,
              output,
              logPath: record.logPath
            }
          },
          { triggerTurn: true, deliverAs: 'steer' }
        )
      }
    } catch {}
  }

  function startShell(command, cwd, ctx, launch, timeout) {
    const shellId = 'bg_' + Date.now().toString(36) + '_' + (++counter).toString(36)
    const logDirectory = join(cwd, '.cio', 'tmp', 'background-shells')
    mkdirSync(logDirectory, { recursive: true })
    const logPath = join(logDirectory, shellId + '.log')
    const logFd = openSync(logPath, 'a')
    if (ctx && ctx.ui) uiRef = ctx.ui
    const resolved = launch(command, cwd, ctx)
    let child
    try {
      const stdio = [resolved.stdinCommand === undefined ? 'ignore' : 'pipe', logFd, logFd]
      child = spawn(resolved.file, resolved.args || [], {
        cwd,
        env: resolved.env || __cioShellEnvironment(ctx),
        detached: process.platform !== 'win32',
        windowsHide: true,
        windowsVerbatimArguments: resolved.windowsVerbatimArguments === true,
        stdio
      })
    } finally {
      closeSync(logFd)
    }
    const record = {
      shellId,
      pid: child.pid,
      child,
      command,
      cwd,
      logPath,
      startedAt: Date.now(),
      timeoutSeconds: timeout === undefined ? null : timeout,
      finished: false,
      stopRequested: false,
      timedOut: false,
      shuttingDown: false
    }
    shells.set(shellId, record)
    if (resolved.stdinCommand !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(resolved.stdinCommand)
    }
    child.once('error', (error) => {
      finishShell(record, { spawnError: error && error.message ? error.message : String(error) })
    })
    child.once('exit', (code, signal) => {
      finishShell(record, { exitCode: code, signal })
    })
    if (typeof timeout === 'number') {
      record.timeoutTimer = setTimeout(() => terminateShell(record, 'timeout'), timeout * 1000)
      if (record.timeoutTimer && typeof record.timeoutTimer.unref === 'function') {
        record.timeoutTimer.unref()
      }
    }
    publishStatus()
    ensureStopPoll()
    return record
  }

  function stopAllForShutdown() {
    for (const record of Array.from(shells.values())) {
      record.shuttingDown = true
      record.suppressWake = true
      terminateShell(record, 'stop')
    }
  }

  if (pi && typeof pi.on === 'function') {
    try {
      pi.on('session_shutdown', () => stopAllForShutdown())
    } catch {}
  }
  if (!processExitBound) {
    processExitBound = true
    process.once('exit', () => {
      for (const record of Array.from(shells.values())) {
        record.shuttingDown = true
        record.stopRequested = true
        if (typeof record.pid === 'number') {
          if (process.platform === 'win32') {
            try {
              record.child.kill()
            } catch {}
          } else {
            try {
              process.kill(-record.pid, 'SIGKILL')
            } catch {}
          }
        }
      }
    })
  }

  function wrap(definition, options) {
    if (!definition || typeof definition.execute !== 'function') return definition
    const declared = (definition.parameters && definition.parameters.properties) || {}
    const parameters = Type.Object(
      Object.assign({}, declared, {
        background: Type.Optional(Type.Boolean({ description: CIO_BG_PARAMETER_DESCRIPTION }))
      })
    )
    const description =
      typeof definition.description === 'string'
        ? definition.description + CIO_BG_DESCRIPTION_SUFFIX
        : definition.description
    return {
      ...definition,
      description,
      parameters,
      async execute(toolCallId, args, signal, onUpdate, ctx) {
        const input =
          args && typeof args === 'object' && !Array.isArray(args) ? args : {}
        if (input.background === true) {
          const command = typeof input.command === 'string' ? input.command : ''
          if (!command.trim()) throw new Error('command must be a non-empty shell command')
          const timeout = input.timeout
          if (
            timeout !== undefined &&
            (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0)
          ) {
            throw new Error('Invalid timeout: must be a finite number of seconds')
          }
          const cwd = ctx && typeof ctx.cwd === 'string' && ctx.cwd ? ctx.cwd : process.cwd()
          const record = startShell(command, cwd, ctx, options.launch, timeout)
          return {
            content: [
              {
                type: 'text',
                text:
                  'Command running in the background (shell ID: ' +
                  record.shellId +
                  '). PID: ' +
                  (record.pid === undefined ? 'unknown' : String(record.pid)) +
                  '.\nOutput is being captured to ' +
                  record.logPath +
                  '.\nYou will be resumed automatically when the command finishes; do not wait for it.'
              }
            ],
            details: {
              shellId: record.shellId,
              pid: record.pid,
              command: record.command,
              logPath: record.logPath,
              background: true
            }
          }
        }
        const forwarded = Object.assign({}, input)
        delete forwarded.background
        return definition.execute(toolCallId, forwarded, signal, onUpdate, ctx)
      }
    }
  }

  const api = { wrap }
  __cioBackgroundShellsHolder = { pi, api }
  return api
}
`
}
