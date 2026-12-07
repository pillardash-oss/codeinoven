import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AgentRateLimitWindow } from '../../lib/types'
import { accountKeychainPath } from '../drivers/antigravity/antigravity-keychain'
import { buildProcessEnvironment } from '../drivers/cli-environment'
import { Logger } from '../system/logger'

/**
 * Antigravity plan quota, read straight from Google Cloud Code.
 *
 * `agy` exposes no usage command and its turn payload only carries quota when a
 * turn happens to report one, so an on-demand read has to go to the same service
 * the CLI itself talks to. `retrieveUserQuotaSummary` answers with the merged
 * pools Antigravity meters today (a Gemini pool and a Claude/GPT pool, each with
 * a rolling window), which is the authoritative source; builds without that RPC
 * fall back to the per-model `fetchAvailableModels` snapshot.
 *
 * The read authenticates with the account's own Antigravity OAuth token and
 * refreshes it in memory when it has expired. CodeInOven never writes back to
 * the harness credential store: the CLI refreshes its own token on its next run.
 *
 * The token lives in one of two places depending on whether the CLI could store
 * it in the OS keyring: the file store under the harness directory, or, when
 * keyring writes succeed, the login keychain alone (the CLI writes no file in
 * that case). Both are read here, because an account that only has a keychain
 * item would otherwise report no quota at all.
 */

/** Cloud Code base URLs, tried in this order (the daily one serves first). */
const CLOUD_CODE_BASES = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://cloudcode-pa.googleapis.com'
] as const

const QUOTA_SUMMARY_PATH = '/v1internal:retrieveUserQuotaSummary'
const AVAILABLE_MODELS_PATH = '/v1internal:fetchAvailableModels'
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'

/**
 * Antigravity's installed-application OAuth client, the pair the CLI ships and
 * uses for its refresh grant. Google does not treat an installed-app "secret" as
 * confidential (it is present in every copy of the client), and it is required
 * to exchange the stored refresh token for an access token.
 */
const GOOGLE_CLIENT_ID = '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com'
const GOOGLE_CLIENT_SECRET = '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'

/**
 * Cloud Code answers by client identity: with a browser or Go default user
 * agent it routes to the Gemini Code Assist backend, which rejects Antigravity
 * accounts with `403 SUBSCRIPTION_REQUIRED`. This header is what selects
 * Antigravity's own quota service.
 */
const ANTIGRAVITY_USER_AGENT = 'antigravity'

const REQUEST_TIMEOUT_MS = 8_000
/** Treat a token as expired this long before its stated expiry. */
const TOKEN_EXPIRY_SKEW_MS = 60_000

/** Rolling window length per Cloud Code `window` value, in minutes. */
const WINDOW_MINUTES: Readonly<Record<string, number>> = {
  '5h': 300,
  session: 300,
  daily: 1_440,
  day: 1_440,
  weekly: 10_080,
  week: 10_080,
  monthly: 44_640,
  month: 44_640
}

/** Pool names for bucket ids whose group carries no display name. */
const POOL_BY_BUCKET_PREFIX: ReadonlyArray<[prefix: string, pool: string]> = [
  ['gemini', 'Gemini'],
  ['3p', 'Claude and GPT']
]

const POOL_ORDER = ['Gemini', 'Claude and GPT'] as const

interface AntigravityTokenStore {
  token?: {
    access_token?: string
    refresh_token?: string
    /** ISO-8601 timestamp (the CLI writes an offset-qualified local time). */
    expiry?: string
  }
}

/** Access tokens minted by refresh, reused until expiry, keyed per account. */
const cachedAccessTokens = new Map<string, { token: string; expiresAt: number }>()

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function epochMilliseconds(value: unknown): number | undefined {
  const text = stringValue(value)
  if (text === undefined) return undefined
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Percent consumed from a `remainingFraction`, at 0.1% precision.
 *  The provider reports the fraction, so the percent is derived and rounded —
 *  raw float noise (`41.838240000000006`) would be persisted otherwise. */
function usedPercentFor(remainingFraction: number): number {
  const percent = Math.max(0, Math.min(100, (1 - remainingFraction) * 100))
  return Math.round(percent * 10) / 10
}

/** `Gemini Models` → `Gemini`, so a pool label reads like a name, not a section. */
function cleanGroupName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return value.replace(/\s+models?$/iu, '').trim() || undefined
}

function poolNameFor(bucketId: string | undefined, groupName: string | undefined): string {
  if (groupName !== undefined) return groupName
  const normalized = bucketId?.toLocaleLowerCase('en-US')
  const match = POOL_BY_BUCKET_PREFIX.find(([prefix]) => normalized?.startsWith(prefix) === true)
  return match?.[1] ?? 'Antigravity'
}

/** Window wording and length for a Cloud Code `window` value. */
function windowCopy(window: string | undefined): { label?: string; minutes?: number } {
  const normalized = window?.trim().toLocaleLowerCase('en-US')
  if (normalized === undefined || normalized.length === 0) return {}
  const minutes = WINDOW_MINUTES[normalized]
  if (minutes === 300) return { label: '5-hour limit', minutes }
  if (minutes === 1_440) return { label: 'daily limit', minutes }
  if (minutes === 10_080) return { label: 'weekly limit', minutes }
  if (minutes === 44_640) return { label: 'monthly limit', minutes }
  return { label: `${normalized} window` }
}

/**
 * `retrieveUserQuotaSummary` → one window per metered pool bucket. Accepts both
 * the bare payload (`groups`) and the language-server envelope
 * (`response.groups`).
 *
 * Returns `null` when the body is not a summary at all. Reported buckets stay
 * authoritative, but a partial summary can be supplemented with missing pools
 * from the per-model snapshot.
 */
export function mapAntigravityQuotaSummary(value: unknown): AgentRateLimitWindow[] | null {
  const root = record(value)
  if (!root) return null
  const envelope = record(root['response']) ?? root
  const groups = envelope['groups']
  if (!Array.isArray(groups)) return null
  const windows: AgentRateLimitWindow[] = []
  const seen = new Set<string>()
  for (const rawGroup of groups) {
    const group = record(rawGroup)
    if (!group) continue
    const groupName = cleanGroupName(stringValue(group['displayName']))
    const buckets = Array.isArray(group['buckets']) ? group['buckets'] : []
    for (const rawBucket of buckets) {
      const bucket = record(rawBucket)
      if (!bucket) continue
      const remainingFraction =
        finiteNumber(bucket['remainingFraction']) ??
        (bucket['remainingFraction'] === undefined &&
        epochMilliseconds(bucket['resetTime']) !== undefined
          ? 0
          : undefined)
      if (remainingFraction === undefined) continue
      const bucketId = stringValue(bucket['bucketId'])
      const id = bucketId ?? `${groupName ?? 'pool'}-${windows.length}`
      if (seen.has(id)) continue
      seen.add(id)
      const { label, minutes } = windowCopy(stringValue(bucket['window']))
      const pool = poolNameFor(bucketId, groupName)
      const resetsAt = epochMilliseconds(bucket['resetTime'])
      windows.push({
        id: `antigravity:${id}`,
        label: label === undefined ? pool : `${pool} ${label}`,
        usedPercent: usedPercentFor(remainingFraction),
        ...(minutes === undefined ? {} : { windowMinutes: minutes }),
        ...(resetsAt === undefined ? {} : { resetsAt })
      })
    }
  }
  return windows
}

/**
 * `fetchAvailableModels` fallback → the worst remaining fraction per pool.
 * Every model in a pool shares the pool's limit, so the lowest fraction is what
 * the account can still spend. Internal models (autocomplete and tab previews)
 * are dropped: they are not selectable workload and would skew the pool.
 */
export function mapAntigravityModelQuotas(value: unknown): AgentRateLimitWindow[] {
  const models = record(record(value)?.['models'])
  if (!models) return []
  const pools = new Map<string, { remainingFraction: number; resetsAt?: number }>()
  for (const [modelId, rawModel] of Object.entries(models)) {
    const model = record(rawModel)
    if (!model || model['isInternal'] === true || modelId.startsWith('tab_')) continue
    const quota = record(model['quotaInfo'])
    if (quota === null) continue
    const resetsAt = epochMilliseconds(quota['resetTime'])
    // Cloud Code omits the numeric zero for exhausted quotas. Require a reset
    // timestamp before interpreting an absent fraction as an exhausted pool.
    const remainingFraction =
      finiteNumber(quota['remainingFraction']) ??
      (quota['remainingFraction'] === undefined && resetsAt !== undefined ? 0 : undefined)
    if (remainingFraction === undefined) continue
    const provider = `${stringValue(model['apiProvider']) ?? ''} ${stringValue(model['modelProvider']) ?? ''}`
    const pool = /GEMINI/iu.test(provider) ? POOL_ORDER[0] : POOL_ORDER[1]
    const existing = pools.get(pool)
    if (existing && existing.remainingFraction <= remainingFraction) continue
    pools.set(pool, { remainingFraction, ...(resetsAt === undefined ? {} : { resetsAt }) })
  }
  return POOL_ORDER.flatMap((pool) => {
    const entry = pools.get(pool)
    if (!entry) return []
    return [
      {
        id: `antigravity:${pool}`,
        label: `${pool} limit`,
        usedPercent: usedPercentFor(entry.remainingFraction),
        ...(entry.resetsAt === undefined ? {} : { resetsAt: entry.resetsAt })
      }
    ]
  })
}

/**
 * Token file names the CLI has written for its keyring-fallback store, newest
 * first: current builds name it after the Jetski credential, older builds after
 * Antigravity itself.
 */
export const ANTIGRAVITY_TOKEN_FILE_NAMES = [
  'jetski-standalone-oauth-token',
  'antigravity-oauth-token'
] as const

/** Login-keychain item the CLI's Go keyring package stores its token under. */
const KEYCHAIN_SERVICE = 'gemini'
const KEYCHAIN_ACCOUNT = 'antigravity'
/** Prefix the Go keyring package puts on a value it base64-encodes into an item. */
const KEYCHAIN_BASE64_PREFIX = 'go-keyring-base64:'
const MACOS_SECURITY_BINARY = '/usr/bin/security'

/** Home directory the CLI's token lookup is redirected to, when it is. */
function tokenHome(environment: NodeJS.ProcessEnv): string {
  return environment['HOME'] ?? environment['USERPROFILE'] ?? homedir()
}

/**
 * The token exactly as the CLI's file store holds it, taken from the macOS login
 * keychain, or null when the keychain has no item for it.
 *
 * A machine where the CLI's keyring writes succeed has no token file at all, so
 * the keychain item is the only copy of the credential that can be carried to
 * another machine (an Oven account, for example).
 */
export async function readAntigravityKeychainToken(): Promise<Buffer | null> {
  const store = await readKeychainTokenStore()
  return store === null ? null : Buffer.from(`${JSON.stringify(store)}\n`, 'utf8')
}

/** Location of the CLI's OAuth token, honoring a HOME override from the caller. */
export function antigravityTokenPath(environment: NodeJS.ProcessEnv): string {
  return join(tokenHome(environment), '.gemini', 'antigravity-cli', ANTIGRAVITY_TOKEN_FILE_NAMES[0])
}

type CloudCodeOutcome = { kind: 'ok'; value: unknown } | { kind: 'auth' } | { kind: 'unavailable' }

/** POST one Cloud Code method, degrading to the next base URL on a transport gap. */
async function cloudCodeRequest(
  path: string,
  token: string,
  userAgent: string
): Promise<CloudCodeOutcome> {
  for (const base of CLOUD_CODE_BASES) {
    try {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': userAgent
        },
        body: '{}',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
      // A rejected token fails identically on the other base, so stop early.
      if (response.status === 401 || response.status === 403) return { kind: 'auth' }
      if (!response.ok) continue
      return { kind: 'ok', value: (await response.json()) as unknown }
    } catch (error) {
      Logger.dev('Antigravity quota request failed:', error)
    }
  }
  return { kind: 'unavailable' }
}

/** Exchange the stored refresh token for a fresh access token (memory only). */
async function refreshAccessToken(refreshToken: string): Promise<string | undefined> {
  try {
    const response = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) return undefined
    const payload = record((await response.json()) as unknown)
    const accessToken = stringValue(payload?.['access_token'])
    if (accessToken === undefined) return undefined
    const expiresIn = finiteNumber(payload?.['expires_in']) ?? 3_600
    cachedAccessTokens.set(refreshToken, {
      token: accessToken,
      expiresAt: Date.now() + expiresIn * 1_000
    })
    return accessToken
  } catch (error) {
    Logger.dev('Antigravity token refresh failed:', error)
    return undefined
  }
}

function usableCachedToken(refreshToken: string | undefined): string | undefined {
  if (refreshToken === undefined) return undefined
  const cached = cachedAccessTokens.get(refreshToken)
  if (!cached) return undefined
  if (cached.expiresAt - TOKEN_EXPIRY_SKEW_MS <= Date.now()) return undefined
  return cached.token
}

function usableStoredToken(store: AntigravityTokenStore): string | undefined {
  const accessToken = stringValue(store.token?.access_token)
  if (accessToken === undefined) return undefined
  const expiry = epochMilliseconds(store.token?.expiry)
  // An undated token is treated as usable: a rejected one still falls through to
  // the refresh path, so the read never depends on the CLI's stamp format.
  if (expiry !== undefined && expiry - TOKEN_EXPIRY_SKEW_MS <= Date.now()) return undefined
  return accessToken
}

async function readTokenFile(path: string): Promise<AntigravityTokenStore | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as AntigravityTokenStore
  } catch (error) {
    Logger.dev('Antigravity token file unavailable:', error)
    return null
  }
}

const execFileAsync = promisify(execFile)

/**
 * The CLI's token as the macOS login keychain holds it.
 *
 * `agy` prefers the keyring and writes no file once a keyring write succeeds, so
 * the keychain is the only store left on a machine where it worked. The value
 * is the same JSON object the file store holds, wrapped by the Go keyring
 * package in a `go-keyring-base64:` envelope.
 *
 * A HOME-isolated account keeps its token in the keychain its container owns, so
 * `home` selects that file explicitly. Without a path `security` only consults
 * the user's login keychain, which would hand a managed account the primary
 * account's token and, with it, the wrong quota.
 */
async function readKeychainTokenStore(home?: string): Promise<AntigravityTokenStore | null> {
  if (process.platform !== 'darwin') return null
  const keychainPath = home === undefined ? undefined : accountKeychainPath(home)
  if (keychainPath !== undefined && !existsSync(keychainPath)) return null
  try {
    const args = ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w']
    if (keychainPath !== undefined) args.push(keychainPath)
    const { stdout } = await execFileAsync(MACOS_SECURITY_BINARY, args, {
      timeout: REQUEST_TIMEOUT_MS,
      maxBuffer: 64 * 1024
    })
    const stored = stdout.trim()
    if (stored.length === 0) return null
    const payload = stored.startsWith(KEYCHAIN_BASE64_PREFIX)
      ? Buffer.from(stored.slice(KEYCHAIN_BASE64_PREFIX.length), 'base64').toString('utf8')
      : stored
    return JSON.parse(payload) as AntigravityTokenStore
  } catch (error) {
    Logger.dev('Antigravity keychain token unavailable:', error)
    return null
  }
}

/**
 * The CLI's token store for this account: its file first, then the keychain.
 *
 * The keychain belongs to the HOME the CLI ran under. The default account uses
 * the user's login keychain, while a managed container has one of its own, so
 * each account reads only its own credential and quota.
 */
async function readTokenStore(
  environment: NodeJS.ProcessEnv
): Promise<AntigravityTokenStore | null> {
  const home = tokenHome(environment)
  for (const name of ANTIGRAVITY_TOKEN_FILE_NAMES) {
    const store = await readTokenFile(join(home, '.gemini', 'antigravity-cli', name))
    if (store) return store
  }
  return readKeychainTokenStore(home === homedir() ? undefined : home)
}

/**
 * The account's current quota, or null when Antigravity cannot report any
 * (not signed in, token revoked, or every endpoint unreachable).
 */
export async function readAntigravityAccountUsage(
  environment: NodeJS.ProcessEnv = {}
): Promise<{ rateLimits: AgentRateLimitWindow[] } | null> {
  const env = buildProcessEnvironment({ ...process.env, ...environment })
  const store = await readTokenStore(env)
  if (!store) return null
  const refreshToken = stringValue(store.token?.refresh_token)
  let refreshed = false
  let accessToken = usableCachedToken(refreshToken) ?? usableStoredToken(store)
  if (accessToken === undefined && refreshToken !== undefined) {
    accessToken = await refreshAccessToken(refreshToken)
    refreshed = true
  }
  if (accessToken === undefined) return null

  let summary = await cloudCodeRequest(QUOTA_SUMMARY_PATH, accessToken, ANTIGRAVITY_USER_AGENT)
  if (summary.kind === 'auth' && refreshToken !== undefined && !refreshed) {
    const renewed = await refreshAccessToken(refreshToken)
    if (renewed !== undefined) {
      accessToken = renewed
      summary = await cloudCodeRequest(QUOTA_SUMMARY_PATH, accessToken, ANTIGRAVITY_USER_AGENT)
    }
  }
  if (summary.kind === 'auth') return null
  const summaryWindows = summary.kind === 'ok' ? mapAntigravityQuotaSummary(summary.value) : null
  const missingPools = POOL_ORDER.filter(
    (pool) =>
      !summaryWindows?.some(
        (window) => window.label.startsWith(`${pool} `) || window.label === pool
      )
  )
  if (summaryWindows && missingPools.length === 0) {
    return { rateLimits: summaryWindows }
  }

  // Google can omit exhausted pools from an otherwise valid summary. Fill only
  // missing pools, preserving the authoritative summary buckets and windows.
  const models = await cloudCodeRequest(AVAILABLE_MODELS_PATH, accessToken, ANTIGRAVITY_USER_AGENT)
  if (models.kind !== 'ok') return summaryWindows ? { rateLimits: summaryWindows } : null
  const windows = mapAntigravityModelQuotas(models.value)
  if (summaryWindows) {
    const supplements = windows.filter((window) =>
      missingPools.some((pool) => window.id === `antigravity:${pool}`)
    )
    return { rateLimits: [...supplements, ...summaryWindows] }
  }
  return windows.length > 0 ? { rateLimits: windows } : null
}
