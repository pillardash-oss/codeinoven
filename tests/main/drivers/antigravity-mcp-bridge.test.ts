import { afterEach, describe, expect, it } from 'vitest'
import { lstat, mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { linkAntigravityProfile } from '../../../src/main/drivers/antigravity/antigravity-mcp-bridge'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'codeinoven-antigravity-profile-'))
  roots.push(root)
  return root
}

describe.skipIf(process.platform === 'win32')('linkAntigravityProfile', () => {
  it('links git identity and SSH keys from the user home for a managed account', async () => {
    const root = await tempRoot()
    const sessionHome = join(root, 'session')
    const accountHome = join(root, 'account')
    const userHome = join(root, 'user')

    await mkdir(join(accountHome, '.gemini', 'antigravity-cli'), { recursive: true })
    await mkdir(join(accountHome, '.gemini', 'config', 'projects'), { recursive: true })
    await writeFile(join(accountHome, '.gemini', 'config', 'config.json'), '{}')
    await mkdir(userHome, { recursive: true })
    await writeFile(join(userHome, '.gitconfig'), '[user]\n\tname = Test\n')
    await mkdir(join(userHome, '.config', 'git'), { recursive: true })
    await mkdir(join(userHome, '.ssh'), { recursive: true })

    await linkAntigravityProfile(sessionHome, accountHome, userHome)

    expect((await lstat(join(sessionHome, '.gitconfig'))).isSymbolicLink()).toBe(true)
    expect(await readlink(join(sessionHome, '.gitconfig'))).toBe(join(userHome, '.gitconfig'))
    expect(await readlink(join(sessionHome, '.ssh'))).toBe(join(userHome, '.ssh'))
    expect(await readlink(join(sessionHome, '.config', 'git'))).toBe(
      join(userHome, '.config', 'git')
    )
    expect(await readlink(join(sessionHome, '.gemini', 'antigravity-cli'))).toBe(
      join(accountHome, '.gemini', 'antigravity-cli')
    )
  })

  it.skipIf(process.platform !== 'darwin')(
    'links the macOS keychain from the account home, not the user home',
    async () => {
      const root = await tempRoot()
      const sessionHome = join(root, 'session')
      const accountHome = join(root, 'account')
      const userHome = join(root, 'user')

      await mkdir(join(accountHome, '.gemini', 'antigravity-cli'), { recursive: true })
      await mkdir(join(accountHome, 'Library', 'Keychains'), { recursive: true })
      await mkdir(join(accountHome, 'Library', 'Preferences'), { recursive: true })
      await writeFile(join(accountHome, 'Library', 'Preferences', 'com.apple.security.plist'), '')
      await mkdir(join(userHome, 'Library', 'Keychains'), { recursive: true })
      await mkdir(join(userHome, 'Library', 'Preferences'), { recursive: true })
      await writeFile(join(userHome, 'Library', 'Preferences', 'com.apple.security.plist'), '')

      await linkAntigravityProfile(sessionHome, accountHome, userHome)

      expect(await readlink(join(sessionHome, 'Library', 'Keychains'))).toBe(
        join(accountHome, 'Library', 'Keychains')
      )
      expect(
        await readlink(join(sessionHome, 'Library', 'Preferences', 'com.apple.security.plist'))
      ).toBe(join(accountHome, 'Library', 'Preferences', 'com.apple.security.plist'))
    }
  )

  it('keeps the account profile when the user has no git identity file', async () => {
    const root = await tempRoot()
    const sessionHome = join(root, 'session')
    const accountHome = join(root, 'account')
    const userHome = join(root, 'user')

    await mkdir(join(accountHome, '.gemini', 'antigravity-cli'), { recursive: true })
    await mkdir(userHome, { recursive: true })

    await linkAntigravityProfile(sessionHome, accountHome, userHome)

    await expect(lstat(join(sessionHome, '.gitconfig'))).rejects.toThrow()
    expect(await readlink(join(sessionHome, '.gemini', 'antigravity-cli'))).toBe(
      join(accountHome, '.gemini', 'antigravity-cli')
    )
  })
})
