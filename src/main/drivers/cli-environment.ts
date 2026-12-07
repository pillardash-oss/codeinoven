import { access, readdir, readFile } from 'node:fs/promises'
import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { isAbsolute, join } from 'path'
import {
  commonWindowsGitRoots,
  selectedWindowsGitRuntime,
  windowsGitBins,
  windowsPathValue
} from './windows-git-paths'
import {
  INSTANCE_OWNER_ID,
  OWNED_PROCESS_MARKER,
  OWNED_SESSION_MARKER
} from '../system/process-ownership'

/** Parse a versioned nvm dir name like `v24.18.0` into `[major, minor, patch]`. */
function parseVersion(name: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(name)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** Descending semver comparison for versioned dir names; unparseable sorts last. */
function compareVersionsDescending(a: string, b: string): number {
  const va = parseVersion(a)
  const vb = parseVersion(b)
  if (!va) return 1
  if (!vb) return -1
  for (let i = 0; i < 3; i++) {
    if ((va[i] ?? 0) !== (vb[i] ?? 0)) return (vb[i] ?? 0) - (va[i] ?? 0)
  }
  return 0
}

/** Platform PATH list separator. */
function pathSeparator(platform: NodeJS.Platform): string {
  return platform === 'win32' ? ';' : ':'
}

function uniquePathEntries(
  entries: Array<string | undefined>,
  platform: NodeJS.Platform
): string[] {
  const seen = new Set<string>()
  return entries.filter((entry): entry is string => {
    if (!entry) return false
    const key = platform === 'win32' ? entry.toLowerCase() : entry
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Locate the nvm root the user has installed for the current platform. */
function nvmRoot(base: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    // nvm-windows stores versions under NVM_HOME (default %APPDATA%\nvm).
    return base['NVM_HOME'] ?? join(base['APPDATA'] ?? homedir(), 'nvm')
  }
  return join(base['HOME'] ?? homedir(), '.nvm')
}

/** Installed version dir names (e.g. `v24.18.0`), newest-first. */
function installedVersionNames(root: string, platform: NodeJS.Platform): string[] {
  const versionsRoot = platform === 'win32' ? root : join(root, 'versions', 'node')
  try {
    return readdirSync(versionsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && parseVersion(entry.name))
      .map((entry) => entry.name)
      .sort(compareVersionsDescending)
  } catch {
    return []
  }
}

/** Bin dir for a versioned dir   nvm-windows keeps node.exe in the version dir itself. */
function versionBinDir(root: string, version: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? join(root, version) : join(root, 'versions', 'node', version, 'bin')
}

/** Read an nvm alias file relative to the nvm root, trimmed. */
function readAlias(root: string, relativePath: string): string | undefined {
  try {
    return readFileSync(join(root, relativePath), 'utf8').trim()
  } catch {
    return undefined
  }
}

/**
 * Resolve an nvm alias value (e.g. `24`, `v24.18.0`, `lts/*`, `lts/iron`) to a
 * concrete installed version name. Falls back to the newest installed version.
 */
function resolveAliasToVersion(
  root: string,
  alias: string,
  installed: string[],
  depth = 0
): string | undefined {
  if (depth > 3) return undefined
  const value = alias.trim()
  if (!value || installed.length === 0) return undefined

  if (installed.includes(value)) return value
  const withoutV = value.replace(/^v/u, '')
  const exact = installed.find((v) => v.replace(/^v/u, '') === withoutV)
  if (exact) return exact

  const major = /^(\d+)$/u.exec(value)
  if (major) {
    return installed.find((v) => parseVersion(v)?.[0] === Number(major[1]))
  }

  if (value === 'lts/*') {
    const ltsWildcard = readAlias(root, join('alias', 'lts', '*'))
    if (ltsWildcard) return resolveAliasToVersion(root, ltsWildcard, installed, depth + 1)
    return installed[0]
  }

  if (value.startsWith('lts/')) {
    const codename = value.slice(4)
    const target = readAlias(root, join('alias', 'lts', codename))
    if (target) return resolveAliasToVersion(root, target, installed, depth + 1)
  }

  return undefined
}

/** The bin dir for the node version the user has selected as their nvm default. */
function preferredNodeBin(base: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const root = nvmRoot(base, platform)

  // nvm-windows points NVM_SYMLINK at the active node dir (contains node.exe directly).
  if (platform === 'win32') {
    const symlink = base['NVM_SYMLINK']
    if (symlink) return symlink
  }

  // Unix nvm `current` symlink, when nvm has an active version.
  const current = join(root, 'current')
  if (existsSync(current)) return join(current, 'bin')

  const installed = installedVersionNames(root, platform)
  const defaultAlias = readAlias(root, join('alias', 'default'))
  const resolved =
    defaultAlias && installed.length > 0
      ? resolveAliasToVersion(root, defaultAlias, installed)
      : undefined
  const version = resolved ?? installed[0]
  return version ? versionBinDir(root, version, platform) : undefined
}

export { OWNED_PROCESS_MARKER, OWNED_SESSION_MARKER }

/**
 * Desktop apps do not inherit a login shell PATH. Keep the augmented external
 * process environment in one place so every app-owned command agrees.
 *
 * The user's selected nvm version (default alias / current / newest installed)
 * is placed first so spawned harnesses and their `#!/usr/bin/env node`
 * children resolve the Node the user actually chose instead of an arbitrary
 * (often oldest) installed version.
 */
export function buildProcessEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  markOwned = true
): NodeJS.ProcessEnv {
  const root = nvmRoot(base, platform)
  return composeProcessEnvironment(
    base,
    platform,
    markOwned,
    installedVersionNames(root, platform),
    preferredNodeBin(base, platform)
  )
}

function composeProcessEnvironment(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  markOwned: boolean,
  installed: string[],
  preferred: string | undefined
): NodeJS.ProcessEnv {
  const sep = pathSeparator(platform)
  const home =
    base['HOME'] ?? (platform === 'win32' ? (base['USERPROFILE'] ?? homedir()) : homedir())
  // A managed account redirects HOME to its container, but a CLI the user
  // installed lives in their real home. Searching only the redirected home's
  // tool directories made every container process lose `agy` and fail with
  // "spawn agy ENOENT". Both homes are searched, the redirected one first so
  // an account-local tool still wins.
  const userHome = homedir()
  const toolHomes = home === userHome ? [home] : [home, userHome]
  const root = nvmRoot(base, platform)
  const windowsGit = platform === 'win32' ? selectedWindowsGitRuntime() : null

  const preferredManagerPaths =
    platform === 'win32'
      ? [
          base['NVM_SYMLINK'],
          base['PNPM_HOME'],
          base['VOLTA_HOME'] ? join(base['VOLTA_HOME'], 'bin') : undefined,
          base['NPM_CONFIG_PREFIX']
        ]
      : [
          base['PNPM_HOME'],
          base['VOLTA_HOME'] ? join(base['VOLTA_HOME'], 'bin') : undefined,
          base['FNM_MULTISHELL_PATH'] ? join(base['FNM_MULTISHELL_PATH'], 'bin') : undefined,
          base['NPM_CONFIG_PREFIX'] ? join(base['NPM_CONFIG_PREFIX'], 'bin') : undefined
        ]

  const commonPaths =
    platform === 'win32'
      ? [
          ...(base['ProgramFiles'] ? [join(base['ProgramFiles'], 'nodejs')] : []),
          ...(base['ProgramFiles(x86)'] ? [join(base['ProgramFiles(x86)'], 'nodejs')] : []),
          join(base['APPDATA'] ?? homedir(), 'npm'),
          join(base['LOCALAPPDATA'] ?? homedir(), 'Microsoft', 'WinGet', 'Links')
        ]
      : [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
          ...toolHomes.flatMap((toolHome) => [
            `${toolHome}/.local/bin`,
            `${toolHome}/.opencode/bin`,
            `${toolHome}/.bun/bin`,
            `${toolHome}/.cargo/bin`,
            `${toolHome}/.npm-global/bin`,
            `${toolHome}/.local/share/pnpm`,
            `${toolHome}/.yarn/bin`,
            `${toolHome}/.volta/bin`,
            `${toolHome}/.asdf/shims`,
            `${toolHome}/.local/share/mise/shims`,
            `${toolHome}/.local/share/rtx/shims`,
            `${toolHome}/.nodenv/shims`
          ])
        ]

  // All installed nvm bins, newest-first, excluding the already-preferred one.
  const versionBins = installed
    .map((version) => versionBinDir(root, version, platform))
    .filter((dir) => dir !== preferred)

  // The user's selected node version must come first so `#!/usr/bin/env node`
  // and PATH lookup resolve it even when the base PATH already carries an
  // older node (e.g. when the app is launched from a shell).
  const pathEntries = uniquePathEntries(
    [
      ...(preferred ? [preferred] : []),
      ...preferredManagerPaths,
      ...(windowsGit ? windowsGitBins(windowsGit.root) : []),
      ...(platform === 'win32' ? windowsPathValue(base) : (base['PATH'] ?? '')).split(sep),
      ...commonPaths,
      ...(platform === 'win32' ? commonWindowsGitRoots(base).flatMap(windowsGitBins) : []),
      ...versionBins
    ],
    platform
  )

  const environment: NodeJS.ProcessEnv = {
    ...base,
    PATH: pathEntries.join(sep)
  }
  if (platform === 'win32') {
    // Node otherwise picks the first case-insensitive PATH key, discarding additions.
    for (const key of Object.keys(environment)) {
      if (key !== 'PATH' && key.toLowerCase() === 'path') delete environment[key]
    }
    if (windowsGit && !base['CLAUDE_CODE_GIT_BASH_PATH'])
      environment['CLAUDE_CODE_GIT_BASH_PATH'] = windowsGit.bash
  }
  // Git read commands (status, diff) opportunistically refresh the index and
  // grab `.git/index.lock` to do it. Multiple app-owned processes share one
  // repository (git service polling, agents committing), so those refreshes
  // race real writes and surface as transient "index.lock: File exists"
  // failures. Disabling the opportunistic refresh keeps reads lock-free;
  // real index writes (add, commit) still take the lock when they must. An
  // explicit value in the base environment wins.
  if (base['GIT_OPTIONAL_LOCKS'] === undefined) {
    environment['GIT_OPTIONAL_LOCKS'] = '0'
  }
  if (markOwned) environment[OWNED_PROCESS_MARKER] = INSTANCE_OWNER_ID
  else delete environment[OWNED_PROCESS_MARKER]
  return environment
}

interface NodePaths {
  installed: string[]
  preferred: string | undefined
}
const nodePaths = new Map<string, { expires: number; pending: Promise<NodePaths> }>()

/** Async discovery is used by interactive paths; cache only filesystem metadata,
 * never a caller's credential-bearing environment. */
export async function buildProcessEnvironmentAsync(
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  markOwned = true,
  force = false
): Promise<NodeJS.ProcessEnv> {
  const root = nvmRoot(base, platform)
  const key = JSON.stringify([root, platform, base['NVM_SYMLINK']])
  let cached = nodePaths.get(key)
  if (!cached || force || cached.expires < Date.now()) {
    const pending = discoverNodePaths(root, base, platform)
    cached = { expires: Date.now() + 30_000, pending }
    if (nodePaths.size >= 32) nodePaths.delete(nodePaths.keys().next().value!)
    nodePaths.set(key, cached)
  }
  const paths = await cached.pending
  return composeProcessEnvironment(base, platform, markOwned, paths.installed, paths.preferred)
}

async function discoverNodePaths(
  root: string,
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Promise<NodePaths> {
  const installed = await readdir(platform === 'win32' ? root : join(root, 'versions', 'node'), {
    withFileTypes: true
  }).then(
    (entries) =>
      entries
        .filter((entry) => entry.isDirectory() && parseVersion(entry.name))
        .map((entry) => entry.name)
        .sort(compareVersionsDescending),
    () => []
  )
  if (platform === 'win32' && base['NVM_SYMLINK'])
    return { installed, preferred: base['NVM_SYMLINK'] }
  const current = join(root, 'current')
  if (
    await access(current).then(
      () => true,
      () => false
    )
  )
    return { installed, preferred: join(current, 'bin') }
  const read = (path: string): Promise<string> =>
    readFile(join(root, path), 'utf8').then(
      (value) => value.trim(),
      () => ''
    )
  let alias = await read(join('alias', 'default'))
  for (let depth = 0; depth < 4 && alias.startsWith('lts/'); depth += 1)
    alias = await read(join('alias', alias))
  // LTS aliases are resolved above, keeping the shared version-selection rules pure here.
  const version =
    alias && !alias.startsWith('lts/')
      ? resolveAliasToVersion(root, alias, installed)
      : installed[0]
  return { installed, preferred: version ? versionBinDir(root, version, platform) : undefined }
}

export async function resolveExecutablePathAsync(
  command: string,
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  for (const candidate of executableCandidates(
    command,
    env ?? (await buildProcessEnvironmentAsync(process.env, platform)),
    platform
  )) {
    if (
      await access(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK).then(
        () => true,
        () => false
      )
    )
      return candidate
  }
  return undefined
}

export async function resolveExecutablePathsAsync(
  command: string,
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Promise<string[]> {
  const results: string[] = []
  for (const candidate of executableCandidates(
    command,
    env ?? (await buildProcessEnvironmentAsync(process.env, platform)),
    platform
  )) {
    if (
      await access(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK).then(
        () => true,
        () => false
      )
    )
      results.push(candidate)
  }
  return results
}

/** Backward-compatible name for extensions that have not moved to the app-wide terminology. */
export function buildHarnessEnvironment(
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  return buildProcessEnvironment(base, platform)
}

/**
 * Resolve a command against the exact PATH supplied to harness processes.
 * Keeping this lookup in-process avoids depending on `which`/`where` being
 * present inside a packaged desktop environment and lets callers spawn the
 * resolved executable rather than asking `execvp(3)` to repeat the lookup.
 */
export function resolveExecutablePath(
  command: string,
  env: NodeJS.ProcessEnv = buildProcessEnvironment(),
  platform: NodeJS.Platform = process.platform
): string | undefined {
  for (const candidate of executableCandidates(command, env, platform)) {
    if (canExecute(candidate, platform)) return candidate
  }
  return undefined
}

/** Resolve every executable candidate in PATH order, without duplicates. */
export function resolveExecutablePaths(
  command: string,
  env: NodeJS.ProcessEnv = buildProcessEnvironment(),
  platform: NodeJS.Platform = process.platform
): string[] {
  return executableCandidates(command, env, platform).filter((candidate) =>
    canExecute(candidate, platform)
  )
}

function canExecute(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    accessSync(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function executableCandidates(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string[] {
  if (isAbsolute(command)) return [command]

  const extensions =
    platform === 'win32'
      ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter(Boolean)
          .map((extension) => extension.toLowerCase())
      : ['']
  const hasWindowsExtension = platform === 'win32' && /\.[^\\/]+$/u.test(command)
  const candidates = hasWindowsExtension ? [''] : extensions

  const paths: string[] = []
  const seen = new Set<string>()
  for (const directory of (env['PATH'] ?? '').split(pathSeparator(platform)).filter(Boolean)) {
    for (const extension of candidates) {
      const candidate = join(directory, `${command}${extension}`)
      const key = platform === 'win32' ? candidate.toLowerCase() : candidate
      if (!seen.has(key)) {
        seen.add(key)
        paths.push(candidate)
      }
    }
  }
  return paths
}

export type PackageManager = 'bun' | 'npm' | 'pnpm' | 'yarn'
export type PackageOperation = 'execute' | 'install'

export interface PackageCommand {
  manager: PackageManager
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  shell: boolean
}

/** Windows package managers are commonly `.cmd` shims and require cmd.exe. */
export function commandRequiresShell(
  command: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === 'win32' && /\.(?:cmd|bat)$/iu.test(command)
}

/**
 * Resolve a package operation without assuming that the user installed Bun.
 * Bun remains preferred for this Bun-authored application, while npm, pnpm,
 * and Yarn are deterministic fallbacks for packaged desktop users.
 */
export function resolvePackageCommand(
  operation: PackageOperation,
  packageName: string,
  args: string[] = [],
  base: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): PackageCommand {
  const env = buildProcessEnvironment(base, platform)
  const candidates: Array<{
    manager: PackageManager
    executable: string
    args: string[]
  }> =
    operation === 'execute'
      ? [
          { manager: 'bun', executable: 'bun', args: ['x', '--bun', packageName, ...args] },
          { manager: 'npm', executable: 'npx', args: ['--yes', packageName, ...args] },
          {
            manager: 'npm',
            executable: 'npm',
            args: ['exec', '--yes', '--', packageName, ...args]
          },
          { manager: 'pnpm', executable: 'pnpm', args: ['dlx', packageName, ...args] },
          { manager: 'yarn', executable: 'yarn', args: ['dlx', packageName, ...args] }
        ]
      : [
          { manager: 'bun', executable: 'bun', args: ['add', packageName, ...args] },
          {
            manager: 'npm',
            executable: 'npm',
            args: ['install', '--no-audit', '--no-fund', packageName, ...args]
          },
          { manager: 'pnpm', executable: 'pnpm', args: ['add', packageName, ...args] },
          { manager: 'yarn', executable: 'yarn', args: ['add', packageName, ...args] }
        ]

  for (const candidate of candidates) {
    const resolved = resolveExecutablePath(candidate.executable, env, platform)
    if (resolved) {
      return {
        manager: candidate.manager,
        command: resolved,
        args: candidate.args,
        env,
        shell: commandRequiresShell(resolved, platform)
      }
    }
  }

  throw new Error(
    `No supported JavaScript package manager was found. Install Bun, Node.js/npm, pnpm, or Yarn and restart CodeInOven.`
  )
}
