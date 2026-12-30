/**
 * Shared MCP OAuth client identity and callback details.
 *
 * The main process binds the loopback listener, the renderer shows the redirect
 * URI a developer-registered client must whitelist, and the hosted Client ID
 * Metadata Document published at `MCP_OAUTH_CLIENT_METADATA_URL` describes the
 * same client. Everything lives here so those surfaces cannot drift apart.
 */

import { APP_NAME, APP_SLUG, SUPPORT_EMAIL, WEBSITE_URL } from './brand'

/** Path of the loopback redirect URI; the authorization server echoes the code here. */
export const MCP_OAUTH_CALLBACK_PATH = '/callback'

/** Fixed loopback ports tried in order before falling back to a free port. */
export const MCP_OAUTH_CALLBACK_PORTS = [45_963, 45_964, 45_965, 45_966] as const

/** Public URL serving this app's Client ID Metadata Document. */
export const MCP_OAUTH_CLIENT_METADATA_URL = `${WEBSITE_URL}/oauth/client.json`

/** Public URL of the mark the hosted metadata document points at. */
export const MCP_OAUTH_CLIENT_LOGO_URL = `${WEBSITE_URL}/oauth/icon.svg`

/** Stable redirect URIs listed in the hosted Client ID Metadata Document. */
export function mcpOAuthClientRedirectUris(): string[] {
  return MCP_OAUTH_CALLBACK_PORTS.map(
    (port) => `http://127.0.0.1:${port}${MCP_OAUTH_CALLBACK_PATH}`
  )
}

/** The stable redirect URI a pre-registered client should whitelist. */
export function mcpOAuthRedirectUri(): string {
  return mcpOAuthClientRedirectUris()[0]
}

/**
 * CodeInOven's own Meta app ID for the Meta Ads MCP server.
 *
 * Meta declines dynamic client registration from apps it does not recognize,
 * and Meta MCP servers are public clients that take only an App ID (never a
 * secret). Once the CodeInOven Meta developer app is registered, its App ID
 * goes here so every installation connects without the user creating a Meta
 * app. The manual Client ID field stays as the fallback when it is empty.
 */
export const MCP_OAUTH_META_ADS_APP_ID = ''

/** The Meta Ads MCP server URL the registered app ID applies to. */
const META_ADS_MCP_URL = 'https://mcp.facebook.com/ads'

/**
 * The built-in OAuth client ID for a known server, when CodeInOven ships one.
 * A user-entered or stored client ID always takes precedence.
 */
export function mcpOAuthBuiltInClientId(serverUrl: string): string | undefined {
  const appId = MCP_OAUTH_META_ADS_APP_ID.trim()
  if (!appId) return undefined
  try {
    const url = new URL(serverUrl)
    if (url.origin !== new URL(META_ADS_MCP_URL).origin) return undefined
    if (url.pathname.replace(/\/+$/, '') !== '/ads') return undefined
    return appId
  } catch {
    return undefined
  }
}

/**
 * The OAuth client metadata published for Client ID Metadata Document clients
 * that recognize CodeInOven without a per-server registration.
 */
export function mcpOAuthClientMetadata(): Record<string, unknown> {
  return {
    client_name: APP_NAME,
    client_uri: WEBSITE_URL,
    logo_uri: MCP_OAUTH_CLIENT_LOGO_URL,
    policy_uri: `${WEBSITE_URL}/privacy`,
    contacts: [SUPPORT_EMAIL],
    software_id: APP_SLUG,
    software_version: '1',
    redirect_uris: mcpOAuthClientRedirectUris(),
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    application_type: 'native'
  }
}

/**
 * Pick the hosted Client ID Metadata Document for an authorization server that
 * supports it for public clients, or `undefined` to fall back to dynamic
 * registration.
 */
export function mcpOAuthClientMetadataDocument(
  metadata:
    | {
        client_id_metadata_document_supported?: boolean
        token_endpoint_auth_methods_supported?: string[]
      }
    | undefined,
  redirectUrl: string
): { url: string; redirectUrl: string } | undefined {
  if (!metadata?.client_id_metadata_document_supported) return undefined
  if (!metadata.token_endpoint_auth_methods_supported?.includes('none')) return undefined
  if (!mcpOAuthClientRedirectUris().includes(redirectUrl)) return undefined
  return { url: MCP_OAUTH_CLIENT_METADATA_URL, redirectUrl }
}

/**
 * Whether an authorization failure means the server refused automatic client
 * registration and needs a client the user registered themselves.
 */
export function isMcpOAuthRegistrationRefusal(message: string): boolean {
  return /dynamic client registration|dynamic registration is not available|does not support dynamic client registration|automatic client registration|invalid_client_metadata|client_id_metadata_document|metadata document/iu.test(
    message
  )
}

/** What the user should do after a server declines automatic registration. */
export function mcpOAuthRegistrationGuidance(): string {
  return `This server declined automatic client registration. Create an OAuth client with the server, add the redirect URI ${mcpOAuthRedirectUri()} to it, enter its client ID below, and sign in again. For Meta apps, that client ID is the App ID; leave the client secret blank unless the server issued one.`
}
