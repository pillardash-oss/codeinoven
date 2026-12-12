import { rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  accountKeychainPath,
  deleteAntigravityKeychainSecret
} from '../drivers/antigravity/antigravity-keychain'
import { ANTIGRAVITY_TOKEN_FILE_NAMES } from '../usage/antigravity-quota'

/**
 * Remove the Antigravity CLI's stored credential for one account.
 *
 * `agy` keeps its Google OAuth token in the OS keyring, falling back to token
 * files under `$HOME/.gemini/antigravity-cli/`, and exposes no logout
 * subcommand: `/logout` is a slash command, and the CLI refuses it in print mode
 * because clearing stored credentials is an effect that outlives the run.
 * CodeInOven therefore removes the credential from the same stores it reads:
 * the token files, and the keychain item (the account's own keychain when its
 * HOME is isolated, the user's login keychain otherwise).
 */
export async function removeAntigravityCredential(
  environment: NodeJS.ProcessEnv = {}
): Promise<void> {
  const home = environment['HOME'] ?? environment['USERPROFILE'] ?? homedir()
  const tokenDirectory = join(home, '.gemini', 'antigravity-cli')
  for (const name of ANTIGRAVITY_TOKEN_FILE_NAMES) {
    await rm(join(tokenDirectory, name), { force: true })
  }
  await deleteAntigravityKeychainSecret(home === homedir() ? undefined : accountKeychainPath(home))
}
