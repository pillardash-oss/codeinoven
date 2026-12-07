import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, symlink, unlink } from 'node:fs/promises'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Logger } from '../../system/logger'

/** Where macOS keeps the login keychain, relative to the user's home. */
const MAC_KEYCHAINS_DIR = join('Library', 'Keychains')
const MAC_SECURITY_PLIST = join('Library', 'Preferences', 'com.apple.security.plist')

/**
 * Give a redirected HOME its login keychain back.
 *
 * `agy` stores its OAuth credential in the macOS login keychain (its Go keyring
 * package shells out to `/usr/bin/security`), and macOS resolves that keychain
 * from `$HOME/Library/Keychains`. Every Antigravity launch CodeInOven makes
 * redirects HOME: a managed account points it at its own container, and the
 * per-turn MCP overlay points it at the turn's generated home. Under such a HOME
 * the login keychain does not exist at all, so macOS raises a "Keychain Not
 * Found" SecurityAgent alert whose only offered repair is resetting (deleting)
 * the user's keychain.
 *
 * Linking the real keychains directory into the redirected home keeps the CLI's
 * credential store working and the prompt away: `security` follows the symlink,
 * finds the same `login.keychain-db` it uses under the real home, and reads and
 * writes exactly the items it would without the overlay.
 */
export async function linkMacosLoginKeychain(
  containerHome: string,
  realHome: string = homedir()
): Promise<void> {
  if (process.platform !== 'darwin') return
  const realKeychains = join(realHome, MAC_KEYCHAINS_DIR)
  if (!existsSync(realKeychains)) return
  const accountKeychainPath = join(realKeychains, ACCOUNT_KEYCHAIN_FILE)
  if (existsSync(accountKeychainPath)) {
    try {
      await runSecurity('security', ['unlock-keychain', '-p', '', accountKeychainPath])
    } catch (error) {
      Logger.dev(
        `Antigravity account keychain could not be unlocked at ${accountKeychainPath}:`,
        error
      )
    }
  }
  const linkPath = join(containerHome, MAC_KEYCHAINS_DIR)
  try {
    // A dangling symlink already occupies the path, and lstat sees it.
    await lstat(linkPath)
    return
  } catch {
    // Nothing linked yet, which is the normal case.
  }
  try {
    await mkdir(dirname(linkPath), { recursive: true })
    await symlink(realKeychains, linkPath, 'dir')
  } catch (error) {
    Logger.dev(`Antigravity login keychain could not be linked at ${linkPath}:`, error)
  }
  const realPlist = join(realHome, MAC_SECURITY_PLIST)
  if (existsSync(realPlist)) {
    const linkPlist = join(containerHome, MAC_SECURITY_PLIST)
    try {
      await lstat(linkPlist)
    } catch {
      try {
        await mkdir(dirname(linkPlist), { recursive: true })
        await symlink(realPlist, linkPlist, 'file')
      } catch (error) {
        Logger.dev(`Antigravity security plist could not be linked at ${linkPlist}:`, error)
      }
    }
  }
}

const runSecurity = promisify(execFile)

/**
 * The account keychain's file name. It must not be `login.keychain-db`: macOS
 * treats a file of that name as the user's login keychain, refuses to unlock it
 * with its own password and can route items into the real login keychain.
 */
const ACCOUNT_KEYCHAIN_FILE = 'codeinoven-account.keychain-db'

/** The isolated login keychain a managed account's HOME owns. */
export function accountKeychainPath(containerHome: string): string {
  return join(containerHome, MAC_KEYCHAINS_DIR, ACCOUNT_KEYCHAIN_FILE)
}

/**
 * Give a managed Antigravity account a keychain of its own.
 *
 * `agy` keeps its Google OAuth token under one fixed keychain service name, so
 * every account that shares the user's login keychain shares one token: signing
 * a second Google account in overwrites the first. A managed container instead
 * gets its own keychain (empty password, no auto-lock), registered as the
 * search list and default keychain for that HOME through `security` itself, so
 * each account stores and reads only its own token and the user's real
 * keychain is never touched.
 *
 * Containers made by older builds carry a symlink to the real keychains
 * directory; that link is replaced, which means such an account signs in once
 * more and from then on keeps its own credential.
 */
export async function ensureIsolatedLoginKeychain(containerHome: string): Promise<void> {
  if (process.platform !== 'darwin') return
  const keychainsDir = join(containerHome, MAC_KEYCHAINS_DIR)
  const keychainPath = accountKeychainPath(containerHome)
  try {
    if ((await lstat(keychainsDir)).isSymbolicLink()) await unlink(keychainsDir)
  } catch {
    // Nothing there yet, which is the normal case for a new account.
  }
  try {
    await mkdir(keychainsDir, { recursive: true })
    await mkdir(join(containerHome, 'Library', 'Preferences'), { recursive: true })
    if (!existsSync(keychainPath)) {
      await runSecurity('security', ['create-keychain', '-p', '', keychainPath])
    }
    // No timeout and no lock on sleep, so a background turn never meets a
    // locked keychain and an unlock prompt.
    await runSecurity('security', ['set-keychain-settings', keychainPath])
    await runSecurity('security', ['unlock-keychain', '-p', '', keychainPath])
    // `security` writes these preferences under the HOME it is given, so the
    // account's own preferences name its keychain and the user's stay as they are.
    const env = { ...process.env, HOME: containerHome }
    await runSecurity('security', ['list-keychains', '-d', 'user', '-s', keychainPath], { env })
    await runSecurity('security', ['default-keychain', '-d', 'user', '-s', keychainPath], { env })
  } catch (error) {
    Logger.info('Antigravity account keychain could not be prepared', {
      containerHome,
      error: error instanceof Error ? error.message : String(error)
    })
  }
}
