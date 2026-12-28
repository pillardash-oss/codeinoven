import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  ensureIsolatedLoginKeychain,
  isContainerKeychainEntry,
  parseKeychainList
} from '../../../../src/main/drivers/antigravity/antigravity-keychain'

interface SecurityCall {
  args: string[]
}

const security = vi.hoisted(() => {
  return {
    calls: [] as SecurityCall[],
    /** `security` subcommand that should fail, or null when all succeed. */
    failing: null as string | null,
    /** Exit code reported for the failing subcommand, as `security` reports it. */
    failingCode: 51,
    /** Calls before the failing subcommand starts succeeding, or null to always fail. */
    failTimes: null as number | null
  }
})

vi.mock('node:child_process', () => ({
  execFile: (
    _file: string,
    args: string[],
    optionsOrCallback: unknown,
    maybeCallback?: unknown
  ) => {
    type Callback = (error: Error | null, result: { stdout: string; stderr: string }) => void
    const callback = (
      typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback
    ) as Callback
    security.calls.push({ args: [...args] })
    if (security.failing !== null && args[0] === security.failing) {
      if (security.failTimes === null) {
        const error = Object.assign(new Error(`security: ${args[0]}: failed`), {
          code: security.failingCode
        })
        callback(error, { stdout: '', stderr: '' })
        return
      }
      if (security.failTimes > 0) {
        security.failTimes -= 1
        const error = Object.assign(new Error(`security: ${args[0]}: failed`), {
          code: security.failingCode
        })
        callback(error, { stdout: '', stderr: '' })
        return
      }
    }
    callback(null, { stdout: '', stderr: '' })
  }
}))

const realPlatform = process.platform

function pretendMacos(): void {
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
}

function subcommands(): string[] {
  return security.calls.map((call) => call.args[0] ?? '')
}

let containerHome: string

beforeEach(async () => {
  pretendMacos()
  security.calls.length = 0
  security.failing = null
  security.failingCode = 51
  security.failTimes = null
  containerHome = await mkdtemp(join(tmpdir(), 'cio-keychain-'))
  await mkdir(join(containerHome, 'Library', 'Keychains'), { recursive: true })
  await writeFile(join(containerHome, 'Library', 'Keychains', 'codeinoven-account.keychain-db'), '')
})

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  await rm(containerHome, { recursive: true, force: true })
})

describe('ensureIsolatedLoginKeychain', () => {
  it('unlocks the keychain before any call that cannot carry its password', async () => {
    await ensureIsolatedLoginKeychain(containerHome)

    expect(subcommands()).toEqual([
      'unlock-keychain',
      'set-keychain-settings',
      'list-keychains',
      'default-keychain'
    ])
    const [unlock] = security.calls
    expect(unlock.args[unlock.args.indexOf('-p') + 1]).toBe('')
  })

  it('still registers the keychain when its settings are refused', async () => {
    // The refused call used to share one try block with the unlock that follows
    // it, so "User canceled" skipped every step after the password sheet.
    security.failing = 'set-keychain-settings'

    await ensureIsolatedLoginKeychain(containerHome)

    expect(subcommands()).toEqual([
      'unlock-keychain',
      'set-keychain-settings',
      'list-keychains',
      'default-keychain'
    ])
  })

  it('stops before anything that could prompt when the keychain cannot be unlocked', async () => {
    security.failing = 'unlock-keychain'
    security.failingCode = 50

    await ensureIsolatedLoginKeychain(containerHome)

    expect(subcommands()).toEqual(['unlock-keychain'])
  })

  it('replaces a keychain whose password is not the empty one', async () => {
    // The first unlock is refused as a wrong password, the fresh keychain opens.
    security.failing = 'unlock-keychain'
    security.failTimes = 1

    await ensureIsolatedLoginKeychain(containerHome)

    expect(subcommands()).toEqual([
      'unlock-keychain',
      'create-keychain',
      'unlock-keychain',
      'set-keychain-settings',
      'list-keychains',
      'default-keychain'
    ])
  })
})

describe('isContainerKeychainEntry', () => {
  const root = join('/data', 'provider-accounts', 'containers')

  it('matches a keychain inside a container', () => {
    expect(
      isContainerKeychainEntry(
        join(root, 'pending-1', 'Library', 'Keychains', 'codeinoven-account.keychain-db'),
        root
      )
    ).toBe(true)
  })

  it('ignores the user keychains and a directory that only shares the prefix', () => {
    const userKeychain = join('/Users', 'me', 'Library', 'Keychains', 'login.keychain-db')

    expect(isContainerKeychainEntry(userKeychain, root)).toBe(false)
    expect(
      isContainerKeychainEntry(join('/data', 'provider-accounts', 'containers-old'), root)
    ).toBe(false)
  })
})

describe('parseKeychainList', () => {
  it('unquotes the printed paths and drops anything that is not one', () => {
    const loginKeychain = join('/Users', 'me', 'Library', 'Keychains', 'login.keychain-db')
    const containerKeychain = join('/data', 'x.keychain-db')

    expect(parseKeychainList(`    "${loginKeychain}"\n    "${containerKeychain}"\n`)).toEqual([
      loginKeychain,
      containerKeychain
    ])
    expect(parseKeychainList('garbage\n"a"\n')).toEqual(['a'])
  })
})
