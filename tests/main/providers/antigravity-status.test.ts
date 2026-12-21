import { beforeEach, describe, expect, it, vi } from 'vitest'

const probe = vi.hoisted(() => ({
  response: 'authenticated' as 'authenticated' | 'logged-out-error' | 'logged-out-unknown'
}))

vi.mock('../../../src/main/drivers/cli-environment', () => ({
  buildProcessEnvironmentAsync: async (env: NodeJS.ProcessEnv) => env
}))

vi.mock('../../../src/main/drivers/antigravity/antigravity-self-update', () => ({
  holdAntigravitySelfUpdate: async () => undefined
}))

vi.mock('../../../src/main/drivers/harness-runtime', () => {
  class HarnessCommandError extends Error {
    readonly exitCode?: number
    readonly stdout: string
    readonly stderr: string

    constructor(detail: string, exitCode: number | undefined, stdout: string, stderr: string) {
      super(detail)
      this.name = 'HarnessCommandError'
      this.exitCode = exitCode
      this.stdout = stdout
      this.stderr = stderr
    }
  }
  return {
    HarnessCommandError,
    runHarnessCommand: async () => {
      if (probe.response === 'authenticated') {
        return {
          stdout: 'gemini-2.5-pro\tGemini 2.5 Pro\n',
          stderr: ''
        }
      }
      const stderr =
        probe.response === 'logged-out-error'
          ? 'Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n'
          : 'You are not logged into Antigravity.\n'
      throw new HarnessCommandError(stderr.split('\n')[0] ?? '', 1, '', stderr)
    }
  }
})

import { readAntigravityStatus } from '../../../src/main/providers/provider-account-status-parsers'

describe('readAntigravityStatus', () => {
  beforeEach(() => {
    probe.response = 'authenticated'
  })

  it('recognizes an authenticated account from model slugs', async () => {
    expect((await readAntigravityStatus()).state).toBe('authenticated')
  })

  it('keeps the full failed-probe output so the sign-in notice is read', async () => {
    probe.response = 'logged-out-error'
    expect((await readAntigravityStatus()).state).toBe('unauthenticated')
  })

  it('recognizes the not-logged-into notice as unauthenticated', async () => {
    probe.response = 'logged-out-unknown'
    expect((await readAntigravityStatus()).state).toBe('unauthenticated')
  })
})
