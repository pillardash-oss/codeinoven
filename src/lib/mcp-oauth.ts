/**
 * Shared MCP OAuth callback details.
 *
 * The main process binds the loopback listener and the renderer shows the
 * redirect URI a developer-registered client must whitelist, so both read the
 * same ports and path from here instead of keeping separate copies.
 */

/** Path of the loopback redirect URI; the authorization server echoes the code here. */
export const MCP_OAUTH_CALLBACK_PATH = '/callback'

/** Fixed loopback ports tried in order before falling back to a free port. */
export const MCP_OAUTH_CALLBACK_PORTS = [45_963, 45_964, 45_965, 45_966] as const

/** The stable redirect URI a pre-registered client should whitelist. */
export function mcpOAuthRedirectUri(): string {
  return `http://127.0.0.1:${MCP_OAUTH_CALLBACK_PORTS[0]}${MCP_OAUTH_CALLBACK_PATH}`
}

/**
 * Whether an authorization failure means the server refused automatic client
 * registration and needs a client the user registered themselves.
 */
export function isMcpOAuthRegistrationRefusal(message: string): boolean {
  return /dynamic client registration|dynamic registration is not available|does not support dynamic client registration|automatic client registration/iu.test(
    message
  )
}

/** What the user should do after a server declines automatic registration. */
export function mcpOAuthRegistrationGuidance(): string {
  return `This server declined automatic client registration. Create an OAuth client with the server, add the redirect URI ${mcpOAuthRedirectUri()} to it, enter its client ID below, and sign in again. For Meta apps, that client ID is the App ID; leave the client secret blank unless the server issued one.`
}
