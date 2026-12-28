/**
 * Where the app-owned Pi extensions live.
 *
 * They are shared by every session of one app version instead of being copied
 * into each session's runtime folder. An app update writes the new version's
 * directory and the cleanup sweep removes every version that is not the one
 * currently running, so an old extension is never left behind as stale scratch.
 */

import { createHash } from 'node:crypto'

declare const __CODEINOVEN_APP_VERSION__: string

/** Root-relative folder holding one directory per app version. */
export const PI_EXTENSIONS_DIRECTORY = 'runtime/pi-extensions'

/** The version the running app was built as, or `dev` in tests. */
export function currentAppVersion(): string {
  const version =
    typeof __CODEINOVEN_APP_VERSION__ === 'string' ? __CODEINOVEN_APP_VERSION__.trim() : ''
  return version.length > 0 ? version : 'dev'
}

/** A version string safe as one directory segment on every platform. */
export function piExtensionVersionSegment(version: string = currentAppVersion()): string {
  const safe = version.trim().replace(/[^A-Za-z0-9._+-]/gu, '-')
  return safe.length > 0 ? safe : 'dev'
}

/** Root-relative directory of one app version's shared extensions. */
export function piExtensionVersionDirectory(version: string = currentAppVersion()): string {
  return `${PI_EXTENSIONS_DIRECTORY}/${piExtensionVersionSegment(version)}`
}

/** Root-relative path of the shared core-tools extension. */
export function piCoreToolsExtensionPath(version: string = currentAppVersion()): string {
  return `${piExtensionVersionDirectory(version)}/cio-core-tools.ts`
}

/** Root-relative path of one content's shared custom-providers extension. */
export function piProvidersExtensionPath(
  content: string,
  version: string = currentAppVersion()
): string {
  const digest = createHash('sha256').update(content).digest('hex').slice(0, 12)
  return `${piExtensionVersionDirectory(version)}/cio-providers-${digest}.ts`
}
