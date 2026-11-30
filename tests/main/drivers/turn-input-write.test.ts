import { EventEmitter } from 'events'
import { describe, expect, it, vi } from 'vitest'
import type { ChildProcess } from 'child_process'
import {
  TURN_INPUT_WRITE_TIMEOUT_MS,
  turnInputOpen,
  writeTurnInputWithin
} from '../../../src/main/drivers/persistent-cli/persistent-cli-process'

/**
 * One turn's input pipe, in the shape these helpers read.
 *
 * `write` only reports through its callback when the payload is accepted, so a
 * test can model both a healthy pipe and one that stopped draining.
 */
class FakeInput extends EventEmitter {
  writableEnded = false
  destroyed = false
  write = vi.fn((_input: string, callback?: (error?: Error | null) => void): void => callback?.())
}

function fakeChild(input: FakeInput | undefined): ChildProcess {
  return {
    stdin: input,
    killed: false,
    exitCode: null,
    signalCode: null
  } as unknown as ChildProcess
}

/** The shape the driver passes in: one error that names the real cause. */
function closedInputError(cause?: Error): Error {
  return new Error(
    cause ? `the turn input is gone: ${cause.message}` : 'the turn input is gone',
    cause ? { cause } : undefined
  )
}

describe('turn input writes', () => {
  it('reports an input the harness can no longer accept', () => {
    expect(turnInputOpen(undefined)).toBe(false)
    const ended = new FakeInput()
    ended.writableEnded = true
    expect(turnInputOpen(fakeChild(ended))).toBe(false)
    const destroyed = new FakeInput()
    destroyed.destroyed = true
    expect(turnInputOpen(fakeChild(destroyed))).toBe(false)
    expect(turnInputOpen(fakeChild(new FakeInput()))).toBe(true)
  })

  it('reports an input whose process already exited', () => {
    const child = fakeChild(new FakeInput()) as { exitCode: number | null }
    child.exitCode = 0
    expect(turnInputOpen(child as unknown as ChildProcess)).toBe(false)
  })

  it('fails at once when the turn input is already closed', async () => {
    const input = new FakeInput()
    input.writableEnded = true
    await expect(writeTurnInputWithin(fakeChild(input), 'x', closedInputError)).rejects.toThrow(
      'the turn input is gone'
    )
    expect(input.write).not.toHaveBeenCalled()
  })

  it('resolves once the pipe accepts the payload', async () => {
    const input = new FakeInput()
    await writeTurnInputWithin(fakeChild(input), 'payload', closedInputError)
    expect(input.write).toHaveBeenCalledWith('payload', expect.any(Function))
  })

  it('fails within the deadline when the pipe never accepts the payload', async () => {
    const input = new FakeInput()
    // A harness that stopped reading: the payload is never acknowledged.
    input.write = vi.fn()
    const started = Date.now()
    await expect(
      writeTurnInputWithin(fakeChild(input), 'payload', closedInputError, 20)
    ).rejects.toThrow(/accepted nothing within 20ms/)
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('fails when the input closes under the payload being written', async () => {
    const input = new FakeInput()
    input.write = vi.fn((_input: string, callback?: (error?: Error | null) => void) => {
      input.destroyed = true
      callback?.()
    })
    await expect(
      writeTurnInputWithin(fakeChild(input), 'payload', closedInputError)
    ).rejects.toThrow('the turn input is gone')
  })

  it('bounds every tool interaction at fifteen seconds', () => {
    expect(TURN_INPUT_WRITE_TIMEOUT_MS).toBe(15_000)
  })
})
