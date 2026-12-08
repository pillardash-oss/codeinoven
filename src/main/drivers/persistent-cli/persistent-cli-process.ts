import type { ChildProcess } from 'child_process'
import { TurnInputClosedError } from '../driver.interface'

/**
 * How long one tool interaction may wait for a turn's input pipe to accept it.
 *
 * A pipe to a live harness takes milliseconds to accept a control payload. The
 * deadline exists for the other state: the CLI stopped reading its input, so
 * `write` never calls back and the tool call it carries hangs with no bound at
 * all. Fifteen seconds is far beyond anything a working turn needs and far
 * below what a person waits before calling the app broken, so a wedged pipe
 * becomes a tool error that says what happened instead of a spinner.
 */
export const TURN_INPUT_WRITE_TIMEOUT_MS = 15_000

export function hasProcessExited(child: ChildProcess): boolean {
  return (
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)
  )
}

/**
 * Whether a turn process can still accept bytes on its input pipe.
 *
 * Cost: a synchronous property read, so every control payload checks it before
 * writing rather than trusting a write into a stream nobody reads.
 */
export function turnInputOpen(child: ChildProcess | undefined): boolean {
  if (!child || child.killed || hasProcessExited(child)) return false
  const stdin = child.stdin
  return Boolean(stdin && !stdin.destroyed && !stdin.writableEnded)
}

/**
 * Write one control payload to a turn's input, bounded in time.
 *
 * Every permission reply, question answer and tool result leaves on this pipe,
 * so all three fail the same way: `TurnInputClosedError` when the turn already
 * ended, and the same error once `timeoutMs` passes without the pipe accepting
 * the payload.
 */
export function writeTurnInputWithin(
  child: ChildProcess | undefined,
  input: string,
  errorFor: (cause?: Error) => Error,
  timeoutMs: number = TURN_INPUT_WRITE_TIMEOUT_MS
): Promise<void> {
  const stdin = child?.stdin
  if (!turnInputOpen(child) || !stdin) return Promise.reject(errorFor())
  return new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(errorFor(error))
      else resolve()
    }
    const timer = setTimeout(
      () => finish(new Error(`the turn input accepted nothing within ${timeoutMs}ms`)),
      timeoutMs
    )
    timer.unref?.()
    stdin.write(input, (error) => {
      if (error) finish(error)
      else if (!turnInputOpen(child))
        finish(new Error('the turn input closed while it was written'))
      else finish()
    })
  })
}

/** Build the driver-specific error for a turn whose input is gone. */
export function turnInputClosedError(
  sessionId: string,
  harnessName: string
): (cause?: Error) => Error {
  return (cause?: Error) =>
    new TurnInputClosedError(sessionId, harnessName, cause ? { cause } : undefined)
}

export function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasProcessExited(child)) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const finish = (exited: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('exit', onExit)
      child.removeListener('close', onClose)
      resolve(exited)
    }
    const onExit = (): void => finish(true)
    const onClose = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', onExit)
    child.once('close', onClose)
  })
}
