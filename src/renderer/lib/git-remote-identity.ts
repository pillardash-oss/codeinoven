/**
 * Parses a git remote URL into the hosting platform (for its brand icon) and
 * the repository path (e.g. `owner/repo`) to show instead of the raw URL.
 */

export type GitRemotePlatform = 'github' | 'gitlab'

export interface GitRemoteIdentity {
  /** Brand icon to show   unrecognized/self-hosted hosts default to GitHub. */
  platform: GitRemotePlatform
  /** `owner/repo` (or deeper group path on GitLab), no `.git` suffix. */
  path: string
}

/**
 * Browsable web URL for a git remote, from either an ssh or https origin.
 * Returns null when the URL is not one a browser can open.
 */
export function remoteWebUrl(url: string | undefined | null): string | null {
  const trimmed = url?.trim()
  if (!trimmed) return null
  const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?$/u.exec(trimmed)
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`
  if (/^https?:\/\//u.test(trimmed)) return trimmed.replace(/\.git$/u, '')
  return null
}

export function parseRemoteIdentity(url: string | undefined | null): GitRemoteIdentity | null {
  const trimmed = url?.trim()
  if (!trimmed) return null

  const sshMatch = /^(?:ssh:\/\/)?[\w.-]+@([^:/]+)[:/](.+?)(?:\.git)?\/?$/u.exec(trimmed)
  const httpMatch = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/u.exec(trimmed)
  const match = sshMatch ?? httpMatch
  const host = match?.[1]?.toLowerCase() ?? ''
  const path = match?.[2] ?? ''
  if (!host || !path) return null

  const platform: GitRemotePlatform = host.includes('gitlab') ? 'gitlab' : 'github'
  return { platform, path }
}
