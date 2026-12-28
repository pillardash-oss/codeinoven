/**
 * Longest a Pi process may take to persist an in-flight OAuth credential write
 * before it is terminated.
 *
 * OpenAI and Anthropic refresh tokens are single-use: once the token request
 * has gone out, keeping the old auth.json after exit leaves a spent refresh
 * token behind and the next request fails with `invalid_grant`. Pi's OAuth
 * refresh timeout is 15 seconds, so graceful shutdown waits beyond it.
 */
export const PI_PROCESS_SHUTDOWN_GRACE_MS = 20_000
