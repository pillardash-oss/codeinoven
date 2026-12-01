/**
 * Run one agent command with the env values its inject rule admits, redacted.
 *
 * An agent session never holds a ruled value (see `agentSessionEnvironment`), so a
 * command that needs one is handed to the app instead: the harness's pre-tool hook
 * rewrites it into a launcher, the launcher asks the gateway to run it, and the app
 * spawns it with the values added to the agent's own environment. The values live
 * only in that child, and every byte it prints is streamed back with each value
 * replaced, so the transcript and the agent's context never see one.
 *
 * Redaction covers what the command prints. A script the agent can edit may still
 * send a value elsewhere; that is the documented limit of injecting at runtime.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { ServerResponse } from 'node:http'
import { Logger } from '../system/logger'

/** Values shorter than this are not redacted: masking `1` or `true` mangles output. */
export const REDACTION_MIN_LENGTH = 6

/** One frame of the launcher stream, written as a line of JSON. */
export type AgentEnvRunFrame =
  | { stream: 'stdout' | 'stderr'; data: string }
  | { exit: number; signal?: string }
  | { error: string }

/**
 * The names a command's environment adds over the session's, with their values.
 *
 * Only a value the session does not already hold needs the app: anything else is
 * already in the agent's shell, so running it here would protect nothing.
 */
export function addedEnvironment(
  command: Record<string, string>,
  session: Record<string, string>
): Record<string, string> {
  const added: Record<string, string> = {}
  for (const [name, value] of Object.entries(command)) {
    if (session[name] !== value) added[name] = value
  }
  return added
}

/**
 * A streaming replacer for a set of secret values.
 *
 * Output arrives in chunks that may split a value in two, so the tail that could
 * still be the start of a value is held back until the next chunk or the end.
 */
export function createRedactor(values: Record<string, string>): {
  push(text: string): string
  flush(): string
} {
  const secrets = Object.entries(values)
    .filter(([, value]) => value.length >= REDACTION_MIN_LENGTH)
    // Longest first, so a value that contains another is masked whole.
    .sort((left, right) => right[1].length - left[1].length)
  const hold = secrets.reduce((longest, [, value]) => Math.max(longest, value.length - 1), 0)
  let pending = ''

  const replace = (text: string): string => {
    let result = text
    for (const [name, value] of secrets) result = result.split(value).join(`[redacted:${name}]`)
    return result
  }

  return {
    push(text) {
      if (secrets.length === 0) return text
      const combined = pending + text
      if (combined.length <= hold) {
        pending = combined
        return ''
      }
      const cut = combined.length - hold
      // A value that starts before the cut and ends after it would be emitted half
      // unmasked, so the cut moves back to the start of any such value.
      let safe = cut
      for (const [, value] of secrets) {
        let index = combined.indexOf(value, Math.max(0, cut - value.length + 1))
        while (index !== -1 && index < cut) {
          if (index + value.length > cut) safe = Math.min(safe, index)
          index = combined.indexOf(value, index + 1)
        }
      }
      pending = combined.slice(safe)
      return replace(combined.slice(0, safe))
    },
    flush() {
      const rest = replace(pending)
      pending = ''
      return rest
    }
  }
}

export interface AgentEnvRunRequest {
  command: string
  cwd: string
  /** The agent shell's own environment, which the command would have run with. */
  baseEnvironment: Record<string, string>
  /** The values the command's rule admits, added on top and redacted from output. */
  injected: Record<string, string>
}

/** The shell a command line is handed to, the way the agent's Bash tool runs it. */
function commandShell(): string {
  return process.env['SHELL'] || '/bin/bash'
}

/** Start the command in its own process group, with the admitted values added. */
function spawnCommand(request: AgentEnvRunRequest): ChildProcess {
  return spawn(commandShell(), ['-c', request.command], {
    cwd: request.cwd,
    env: { ...request.baseEnvironment, ...request.injected },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  })
}

/** End a command this module started, with every process it spawned. */
function stopTree(child: ChildProcess): void {
  if (child.pid === undefined) return
  try {
    if (process.platform === 'win32') child.kill()
    else process.kill(-child.pid, 'SIGTERM')
  } catch (error: unknown) {
    Logger.dev('An agent env run could not be stopped:', error)
  }
}

/** What a finished command left behind, already redacted. */
export interface AgentEnvRunResult {
  exitCode: number
  signal?: string
  stdout: string
  stderr: string
  /** True when output past the cap was dropped from the front. */
  truncated: boolean
  timedOut: boolean
}

/** Output kept per stream; the tail is what a failing command's reader needs. */
export const AGENT_ENV_RUN_OUTPUT_LIMIT = 30_000

/**
 * Run the command to completion and return its redacted output.
 *
 * The tool form of `streamAgentEnvRun`, for a harness whose shell the app cannot
 * rewrite: the agent calls a tool instead, and the answer is the redacted result.
 */
export function runAgentEnvCommand(
  request: AgentEnvRunRequest,
  timeoutMs: number
): Promise<AgentEnvRunResult> {
  return new Promise((resolveRun) => {
    const output = { stdout: '', stderr: '' }
    let truncated = false
    let timedOut = false
    const keep = (stream: 'stdout' | 'stderr', text: string): void => {
      const next = output[stream] + text
      if (next.length > AGENT_ENV_RUN_OUTPUT_LIMIT) truncated = true
      output[stream] = next.slice(-AGENT_ENV_RUN_OUTPUT_LIMIT)
    }
    let child: ChildProcess
    try {
      child = spawnCommand(request)
    } catch (error: unknown) {
      resolveRun({
        exitCode: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : 'The command could not start',
        truncated: false,
        timedOut: false
      })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      stopTree(child)
    }, timeoutMs)
    for (const stream of ['stdout', 'stderr'] as const) {
      const source = child[stream]
      if (!source) continue
      const decoder = new StringDecoder('utf8')
      const redactor = createRedactor(request.injected)
      source.on('data', (chunk: Buffer) => keep(stream, redactor.push(decoder.write(chunk))))
      source.on('end', () => keep(stream, redactor.push(decoder.end()) + redactor.flush()))
    }
    child.on('error', (error) => {
      clearTimeout(timer)
      resolveRun({
        exitCode: 1,
        ...output,
        stderr: output.stderr + error.message,
        truncated,
        timedOut
      })
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolveRun({
        exitCode: code ?? 1,
        ...(signal ? { signal } : {}),
        ...output,
        truncated,
        timedOut
      })
    })
  })
}

/**
 * Spawn the command and stream its redacted output as JSON lines.
 *
 * The child is its own process group, so a launcher that goes away (the agent's
 * tool call timed out or was interrupted) takes the whole tree down with it rather
 * than leaving a server running that nobody owns.
 */
export function streamAgentEnvRun(request: AgentEnvRunRequest, response: ServerResponse): void {
  response.writeHead(200, { 'Content-Type': 'application/x-ndjson' })
  const write = (frame: AgentEnvRunFrame): void => {
    if (!response.writableEnded) response.write(`${JSON.stringify(frame)}\n`)
  }

  let child: ChildProcess
  try {
    child = spawnCommand(request)
  } catch (error: unknown) {
    write({ error: error instanceof Error ? error.message : 'The command could not start' })
    response.end()
    return
  }

  let settled = false
  response.on('close', () => {
    if (!settled) stopTree(child)
  })

  for (const stream of ['stdout', 'stderr'] as const) {
    const source = child[stream]
    if (!source) continue
    const decoder = new StringDecoder('utf8')
    const redactor = createRedactor(request.injected)
    source.on('data', (chunk: Buffer) => {
      const text = redactor.push(decoder.write(chunk))
      if (text) write({ stream, data: text })
    })
    source.on('end', () => {
      const text = redactor.push(decoder.end()) + redactor.flush()
      if (text) write({ stream, data: text })
    })
  }

  child.on('error', (error) => {
    settled = true
    write({ error: error.message })
    response.end()
  })
  child.on('close', (code, signal) => {
    settled = true
    write(signal ? { exit: code ?? 1, signal } : { exit: code ?? 0 })
    response.end()
  })
}
