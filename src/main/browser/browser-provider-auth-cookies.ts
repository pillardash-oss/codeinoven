import { session, type Cookie } from 'electron'
import { GLOBAL_BROWSER_PROJECT_ID } from '../../lib/types'
import { Logger } from '../system/logger'
import { browserPartitionFor } from './browser-service/browser-validation'
import {
  isBrowserOwnedPartition,
  listBrowserProfiles
} from './browser-service/browser-profile-store'

/**
 * Cookies that bind an OpenAI/ChatGPT browser session to an account or to a
 * previous dynamic client registration. A stale copy left in the app browser
 * makes the authorize page mint a grant for a dead session, and the token
 * exchange then fails with `invalid_grant` (upstream pi#10258). Cloudflare
 * clearance and device cookies are kept so the sign-in page still loads.
 */
const OPENAI_SESSION_COOKIES = new Set([
  'oai-client-auth-info',
  'oai-client-session-epoch',
  '__Host-unified_session_manifest',
  '_account',
  '_account_is_fedramp',
  'oai-sc'
])

function isOpenAISignInCookie(cookie: Cookie): boolean {
  const domain = (cookie.domain ?? '').replace(/^\./u, '').toLowerCase()
  const onOpenAI =
    domain === 'openai.com' ||
    domain.endsWith('.openai.com') ||
    domain === 'chatgpt.com' ||
    domain.endsWith('.chatgpt.com')
  if (!onOpenAI) return false
  const name = cookie.name
  return (
    OPENAI_SESSION_COOKIES.has(name) ||
    name.startsWith('__Secure-next-auth.session-token') ||
    name.startsWith('__Secure-authjs.session-token') ||
    name.startsWith('__Host-usc_')
  )
}

/** The browser partitions whose cookie jars an in-app sign-in page may use. */
async function browserPartitions(): Promise<Set<string>> {
  const partitions = new Set<string>([browserPartitionFor(GLOBAL_BROWSER_PROJECT_ID)])
  try {
    for (const profile of await listBrowserProfiles()) {
      if (isBrowserOwnedPartition(profile.partition)) partitions.add(profile.partition)
    }
  } catch (error) {
    Logger.dev('Browser profiles could not be listed before OpenAI sign-in:', error)
  }
  return partitions
}

/**
 * Drop stale OpenAI/ChatGPT session cookies before opening the Sign in with
 * ChatGPT flow in the app browser, so the authorize page cannot reuse a dead
 * browser session that the token endpoint rejects as `invalid_grant`.
 */
export async function clearOpenAISignInCookies(): Promise<void> {
  let removed = 0
  for (const partition of await browserPartitions()) {
    const browserSession = session.fromPartition(partition)
    const cookies = await browserSession.cookies.get({})
    for (const cookie of cookies) {
      if (!isOpenAISignInCookie(cookie)) continue
      const domain = (cookie.domain ?? '').replace(/^\./u, '')
      if (!domain) continue
      const url = `${cookie.secure ? 'https' : 'http'}://${domain}${cookie.path ?? '/'}`
      await browserSession.cookies.remove(url, cookie.name)
      removed++
    }
  }
  if (removed > 0) {
    Logger.info('Cleared stale OpenAI sign-in cookies from the app browser', { removed })
  }
}
