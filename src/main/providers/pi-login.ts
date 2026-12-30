import { createHash } from 'node:crypto'
import { Logger } from '../system/logger'
import { importPiAiProvidersRegistry } from './pi-ai-registry'

/**
 * Headless sign-in for any provider in Pi's built-in registry, running the
 * exact `login()` implementations the pinned `@earendil-works/pi-ai` ships  
 * the same code Pi's TUI executes. Multi-field flows (Cloudflare's key +
 * account id + gateway id, Bedrock's AWS inputs, …), OAuth browser/device
 * flows, and select prompts all come from Pi itself, so an in-app login
 * produces credentials byte-compatible with what Pi's own TUI writes.
 *
 * The module is loaded by `importPiAiProvidersRegistry`   see
 * `pi-ai-registry.ts` for the resolution strategy and fallbacks.
 */

/** Events surfaced to the UI while a sign-in flow runs. */
export type PiLoginEvent =
  | { type: 'auth_url'; url: string; instructions?: string }
  | { type: 'device_code'; userCode: string; verificationUri: string }
  | { type: 'progress'; message: string }
  | { type: 'info'; message: string }

/** A question the flow needs answered before it can continue. */
export interface PiLoginPrompt {
  type: 'text' | 'secret' | 'select' | 'manual_code'
  message: string
  placeholder?: string
  options?: Array<{ id: string; label: string }>
}

export interface PiLoginHandlers {
  onEvent(event: PiLoginEvent): void
  prompt(prompt: PiLoginPrompt): Promise<string>
  signal: AbortSignal
}

/** Credential returned by a completed sign-in, ready for Pi's auth store. */
export type PiLoginCredential =
  | ({ type: 'api_key'; key?: string; env?: Record<string, string> } & Record<string, unknown>)
  | ({ type: 'oauth'; refresh: string; access: string; expires: number } & Record<string, unknown>)

/** App-supplied context for a sign-in flow, mirroring pi-ai's LoginOptions. */
export interface PiLoginOptions {
  /**
   * Stable id of this app installation, sent by flows that register the host
   * with the provider (OpenAI's "Sign in with ChatGPT"). pi-ai calls it only
   * from the flows that need it, and it must return the same id every time.
   */
  getDeviceId?: () => string
}

interface ProviderAuthFlow {
  login(
    interaction: {
      signal: AbortSignal
      prompt(prompt: unknown): Promise<string>
      notify(event: unknown): void
    },
    options?: PiLoginOptions
  ): Promise<Record<string, unknown>>
}

interface PiProvider {
  id: string
  name?: string
  auth?: {
    apiKey?: { name?: string; login?: ProviderAuthFlow['login'] }
    oauth?: ProviderAuthFlow
  }
}

interface RegistryModule {
  builtinProviders(): PiProvider[]
}

let registryModulePromise: Promise<RegistryModule> | null = null

async function registryModule(): Promise<RegistryModule> {
  // A failed import must never be cached   see pi-catalog.ts for the rationale.
  registryModulePromise ??= importPiAiProvidersRegistry(
    'Pi sign-in flows'
  ) as Promise<RegistryModule>
  try {
    return await registryModulePromise
  } catch (error) {
    registryModulePromise = null
    throw error
  }
}

/** Which sign-in methods Pi defines for a catalog provider. */
export interface PiProviderAuthInfo {
  oauth: boolean
  apiKeyLogin: boolean
}

/** Read the sign-in methods Pi itself declares for every catalog provider. */
export async function listPiProviderAuthInfo(): Promise<Map<string, PiProviderAuthInfo>> {
  const registry = await registryModule()
  const info = new Map<string, PiProviderAuthInfo>()
  for (const provider of registry.builtinProviders()) {
    info.set(provider.id, {
      oauth: provider.auth?.oauth !== undefined,
      apiKeyLogin: provider.auth?.apiKey?.login !== undefined
    })
  }
  return info
}

async function findPiProvider(providerId: string): Promise<PiProvider | undefined> {
  const registry = await registryModule()
  return registry.builtinProviders().find((provider) => provider.id === providerId)
}

/**
 * A stable device id for sign-in flows that register this installation with the
 * provider. OpenAI's "Sign in with ChatGPT" sends it as the agent host id and
 * rejects a missing or non-UUID value, and pi-ai's own CLI passes a fresh random
 * UUID on every sign-in, which makes the provider see a new device each time.
 *
 * CodeInOven derives it from the account's agent directory instead: the id is
 * the same across restarts, app updates and re-installs of the account, no
 * state file is written, and two accounts on one machine look like two hosts.
 */
function deriveDeviceId(hostSeed: string): string {
  const bytes = createHash('sha256').update(`codeinoven-agent-host:${hostSeed}`).digest()
  const hex = bytes.toString('hex')
  // UUID v4 shape, because the flow validates the value against a UUID pattern.
  const variant = ((bytes[8] & 0x3f) | 0x80).toString(16).padStart(2, '0')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`
}

/**
 * Run one provider's sign-in to completion   Pi's own `login()` for the
 * provider, OAuth flow or multi-field API-key flow alike. Emits browser URLs,
 * device codes and progress through `handlers`, and awaits prompts (paste-
 * the-code, account ids, selects) through `handlers.prompt`. Resolves with
 * the credential to store.
 *
 * `options.hostSeed` names this account's storage (its Pi agent directory), so
 * every flow that needs a device id gets one that is stable for this account.
 */
export async function runPiLogin(
  providerId: string,
  handlers: PiLoginHandlers,
  options: { hostSeed?: string } = {}
): Promise<PiLoginCredential> {
  const provider = await findPiProvider(providerId)
  const login = provider?.auth?.oauth?.login ?? provider?.auth?.apiKey?.login
  if (!login) {
    throw new Error(`"${providerId}" does not expose a sign-in flow in this Pi version.`)
  }
  const deviceId = deriveDeviceId(options.hostSeed ?? 'codeinoven')
  const authUrlRef: { url: string | null } = { url: null }
  const stopMonitoring =
    providerId === 'openai' ? monitorOpenAITokenExchange(authUrlRef) : undefined
  let credential: PiLoginCredential
  try {
    credential = (await login(
      {
        signal: handlers.signal,
        prompt: (raw: unknown) => handlers.prompt(normalizePrompt(raw)),
        notify: (raw: unknown) => {
          const event = forceFreshOpenAISignIn(providerId, normalizeEvent(raw))
          if (event.type === 'auth_url') authUrlRef.url = event.url
          handlers.onEvent(event)
        }
      },
      { getDeviceId: () => deviceId }
    )) as PiLoginCredential
  } finally {
    stopMonitoring?.()
  }
  if (credential.type !== 'api_key' && credential.type !== 'oauth') {
    throw new Error(`"${providerId}'s sign-in returned an unrecognized credential.`)
  }
  return credential
}

function describeClientId(value: string): string {
  if (!value) return 'missing'
  if (value === 'dynamic_agent_client') return 'unissued dynamic_agent_client'
  if (value.startsWith('oaiapp_')) return `issued oaiapp_ (${value.length} chars)`
  return `other (${value.length} chars, starts ${value.slice(0, 4)})`
}

/**
 * Record metadata about the OpenAI authorization-code exchange without any
 * token, code or verifier value, so a rejected grant can be told apart between
 * a wrong client id, a mismatched PKCE proof and a server-side refusal.
 */
function monitorOpenAITokenExchange(authUrlRef: { url: string | null }): () => void {
  const originalFetch = globalThis.fetch
  const monitoredFetch: typeof fetch = async (input, init) => {
    const requestUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!requestUrl.startsWith('https://auth.openai.com/api/accounts/oauth/token')) {
      return originalFetch(input, init)
    }
    const rawBody = init?.body
    const body =
      rawBody instanceof URLSearchParams
        ? rawBody
        : typeof rawBody === 'string'
          ? new URLSearchParams(rawBody)
          : new URLSearchParams()
    const verifier = body.get('code_verifier') ?? ''
    let challenge: string | null = null
    if (authUrlRef.url) {
      try {
        challenge = new URL(authUrlRef.url).searchParams.get('code_challenge')
      } catch {
        challenge = null
      }
    }
    const computedChallenge = verifier
      ? createHash('sha256').update(verifier).digest('base64url')
      : ''
    const clientId = body.get('client_id') ?? ''
    Logger.info('[openai-oauth] token exchange request', {
      grantType: body.get('grant_type'),
      clientId: describeClientId(clientId),
      codeLength: (body.get('code') ?? '').length,
      redirectUri: body.get('redirect_uri'),
      resource: body.get('resource'),
      verifierLength: verifier.length,
      pkceMatches: challenge === null ? null : computedChallenge === challenge
    })
    const response = await originalFetch(input, init)
    const responseText = await response
      .clone()
      .text()
      .catch(() => '')
    const detail: Record<string, unknown> = { status: response.status }
    try {
      const data = JSON.parse(responseText) as Record<string, unknown>
      if (typeof data['error'] === 'string') detail['error'] = data['error']
      if (typeof data['error_reason'] === 'string') detail['errorReason'] = data['error_reason']
      if (typeof data['error_description'] === 'string')
        detail['errorDescription'] = data['error_description']
      if (response.ok) {
        detail['hasAccessToken'] = typeof data['access_token'] === 'string'
        detail['hasRefreshToken'] = typeof data['refresh_token'] === 'string'
        detail['hasIdToken'] = typeof data['id_token'] === 'string'
        detail['scope'] = data['scope']
      }
    } catch {
      detail['bodySnippet'] = responseText.slice(0, 200)
    }
    Logger.info('[openai-oauth] token exchange response', detail)
    return response
  }
  globalThis.fetch = monitoredFetch
  return () => {
    if (globalThis.fetch === monitoredFetch) globalThis.fetch = originalFetch
  }
}

const PROMPT_TYPES = new Set(['text', 'secret', 'select', 'manual_code'])

function normalizePrompt(raw: unknown): PiLoginPrompt {
  const prompt = raw as Record<string, unknown>
  const rawType = typeof prompt['type'] === 'string' ? prompt['type'] : 'text'
  const type = PROMPT_TYPES.has(rawType) ? (rawType as PiLoginPrompt['type']) : 'text'
  const options = Array.isArray(prompt['options'])
    ? (prompt['options'] as Array<Record<string, unknown>>).map((option) => ({
        id: String(option['id']),
        label: String(option['label'])
      }))
    : undefined
  return {
    type,
    message: typeof prompt['message'] === 'string' ? prompt['message'] : 'Sign-in',
    ...(typeof prompt['placeholder'] === 'string' ? { placeholder: prompt['placeholder'] } : {}),
    ...(options ? { options } : {})
  }
}

function normalizeEvent(raw: unknown): PiLoginEvent {
  const event = raw as Record<string, unknown>
  switch (event['type']) {
    case 'auth_url':
      return {
        type: 'auth_url',
        url: String(event['url']),
        ...(typeof event['instructions'] === 'string'
          ? { instructions: event['instructions'] }
          : {})
      }
    case 'device_code':
      return {
        type: 'device_code',
        userCode: String(event['userCode']),
        verificationUri: String(event['verificationUri'])
      }
    case 'progress':
      return { type: 'progress', message: String(event['message']) }
    default:
      return { type: 'info', message: String(event['message'] ?? '') }
  }
}

/**
 * OpenAI reuses an existing browser session on auth.openai.com; when that
 * session is stale it mints an authorization code the token endpoint rejects
 * as `invalid_grant`, and a browser outside the app cannot have its cookies
 * cleared for us. `prompt=login` asks OpenAI to establish a fresh session in
 * whichever browser opens the page.
 */
function forceFreshOpenAISignIn(providerId: string, event: PiLoginEvent): PiLoginEvent {
  if (providerId !== 'openai' || event.type !== 'auth_url') return event
  try {
    const url = new URL(event.url)
    if (url.hostname !== 'auth.openai.com') return event
    url.searchParams.set('prompt', 'login')
    return { ...event, url: url.toString() }
  } catch {
    return event
  }
}
