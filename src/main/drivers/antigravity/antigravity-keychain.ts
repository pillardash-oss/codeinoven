import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, stat, symlink, unlink } from 'node:fs/promises'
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

/** Login-keychain item the CLI's Go keyring package stores its token under. */
export const ANTIGRAVITY_KEYCHAIN_SERVICE = 'gemini'
export const ANTIGRAVITY_KEYCHAIN_ACCOUNT = 'antigravity'

const SECURITY_BINARY = '/usr/bin/security'
const KEYCHAIN_OUTPUT_LIMIT = 64 * 1024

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

/**
 * The CLI's stored token, read from a keychain: the user's login keychain when
 * no path is given, an account's own keychain otherwise.
 *
 * The value is returned exactly as the CLI stored it (the Go keyring package's
 * `go-keyring-base64:` envelope included) so a caller that moves it between
 * keychains preserves the format the CLI expects to read back.
 */
export async function readAntigravityKeychainSecret(keychainPath?: string): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  if (keychainPath !== undefined && !existsSync(keychainPath)) return null
  const args = [
    'find-generic-password',
    '-s',
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    '-a',
    ANTIGRAVITY_KEYCHAIN_ACCOUNT,
    '-w'
  ]
  if (keychainPath !== undefined) args.push(keychainPath)
  try {
    const { stdout } = await runSecurity(SECURITY_BINARY, args, {
      maxBuffer: KEYCHAIN_OUTPUT_LIMIT
    })
    const stored = stdout.trim()
    return stored.length > 0 ? stored : null
  } catch (error) {
    // A missing item is the normal answer for a keychain that never held one.
    Logger.dev('Antigravity keychain item unavailable:', error)
    return null
  }
}

/**
 * Remove the CLI's stored token from a keychain: the user's login keychain when
 * no path is given, an account's own keychain otherwise.
 *
 * A missing item is the normal answer for a keychain that never held one, so
 * deleting twice is harmless and a logout stays idempotent.
 */
export async function deleteAntigravityKeychainSecret(keychainPath?: string): Promise<void> {
  if (process.platform !== 'darwin') return
  if (keychainPath !== undefined && !existsSync(keychainPath)) return
  const args = [
    'delete-generic-password',
    '-s',
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    '-a',
    ANTIGRAVITY_KEYCHAIN_ACCOUNT
  ]
  if (keychainPath !== undefined) args.push(keychainPath)
  try {
    await runSecurity(SECURITY_BINARY, args, { maxBuffer: KEYCHAIN_OUTPUT_LIMIT })
  } catch (error) {
    Logger.dev('Antigravity keychain item could not be removed:', error)
  }
}

/**
 * When the CLI's keychain item was last written, in epoch milliseconds, or null
 * when the keychain holds no item. Read from the item's attributes, never its
 * protected data, so this never raises a keychain access prompt.
 */
async function keychainItemModifiedAt(keychainPath?: string): Promise<number | null> {
  if (process.platform !== 'darwin') return null
  if (keychainPath !== undefined && !existsSync(keychainPath)) return null
  const args = [
    'find-generic-password',
    '-s',
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    '-a',
    ANTIGRAVITY_KEYCHAIN_ACCOUNT
  ]
  if (keychainPath !== undefined) args.push(keychainPath)
  try {
    const { stdout } = await runSecurity(SECURITY_BINARY, args, {
      maxBuffer: KEYCHAIN_OUTPUT_LIMIT
    })
    // `"mdat"<timedate>=0x<hex> "YYYYMMDDHHMMSSZ\0"`   the hex blob is the
    // timestamp in ASCII, and the quoted copy is its human-readable form.
    const match = /"mdat"<timedate>=0x([0-9A-Fa-f]+)/u.exec(stdout)
    if (!match) return null
    const [stamp] = Buffer.from(match[1], 'hex').toString('utf8').split('\u0000')
    const parsed = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u.exec(stamp ?? '')
    if (!parsed) return null
    return Date.UTC(
      Number(parsed[1]),
      Number(parsed[2]) - 1,
      Number(parsed[3]),
      Number(parsed[4]),
      Number(parsed[5]),
      Number(parsed[6])
    )
  } catch {
    return null
  }
}

/** Put the CLI's token into a keychain, replacing an item that is already there. */
async function writeKeychainSecret(secret: string, keychainPath: string): Promise<void> {
  await runSecurity(SECURITY_BINARY, [
    'add-generic-password',
    '-U',
    '-s',
    ANTIGRAVITY_KEYCHAIN_SERVICE,
    '-a',
    ANTIGRAVITY_KEYCHAIN_ACCOUNT,
    '-w',
    secret,
    keychainPath
  ])
}

/**
 * Move a sign-in that just completed into the account's own keychain.
 *
 * The CLI resolves its keyring through the keychain search list of the HOME it
 * runs under, but a sign-in can still land in the user's login keychain (the
 * search list is a per-user preference, and not every macOS version honors a
 * redirected HOME for it). When that happens the account's container stays
 * empty, the post-exit status probe reads it as signed out, and the whole
 * sign-in is thrown away even though it succeeded.
 *
 * So when the login terminal closes, the login keychain is checked for an item
 * written after the container was created, and that token is copied into the
 * container's keychain. The user's login keychain is left untouched: it is the
 * CLI's own store for the default account, and deleting from it would sign that
 * account out. Copying is enough because the container is what this account's
 * turns read.
 *
 * Returns whether a credential was moved.
 */
export async function reconcileAntigravityLoginCredential(containerHome: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  const keychainPath = accountKeychainPath(containerHome)
  if (!existsSync(keychainPath)) return false
  const signedInAt = await keychainItemModifiedAt()
  if (signedInAt === null) return false
  // Only a token written after this container was reserved belongs to the
  // sign-in that just ran; an older one is the user's default account.
  let containerCreatedAt: number
  try {
    const info = await stat(containerHome)
    containerCreatedAt = info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs
  } catch {
    return false
  }
  if (signedInAt <= containerCreatedAt) return false
  const ownedAt = await keychainItemModifiedAt(keychainPath)
  if (ownedAt !== null && ownedAt >= signedInAt) return false
  const secret = await readAntigravityKeychainSecret()
  if (secret === null) return false
  if ((await readAntigravityKeychainSecret(keychainPath)) === secret) return false
  try {
    await writeKeychainSecret(secret, keychainPath)
  } catch (error) {
    Logger.info('Antigravity sign-in could not be moved into the account keychain', {
      containerHome,
      error: error instanceof Error ? error.message : String(error)
    })
    return false
  }
  Logger.info('Moved a completed Antigravity sign-in into the account keychain', {
    containerHome
  })
  return true
}
