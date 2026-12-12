import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import { delimiter, join, resolve, win32 } from 'node:path'
import type { HarnessExecutionTarget } from '../../lib/types'
import {
  buildProcessEnvironment,
  buildProcessEnvironmentAsync,
  resolveExecutablePathAsync,
  commandRequiresShell,
  resolveExecutablePath
} from './cli-environment'
import { spawnInUtilityHost } from './harness-utility-host'
import { ensureAcpAgentsLoaded, findAcpAgent, isAcpAgentId } from './acp/acp-agents-store'
import { appResourcesRoot } from '../bootstrap/app-resources'
import { Logger } from '../system/logger'

/**
 * Entry points of the bundled Pi resource (see `scripts/build-pi-harness.ts`).
 *
 * `'rpc'` is the session entry point every turn spawns: it hard-codes
 * `--mode rpc` ahead of the caller's arguments. `'cli'` is the plain command
 * entry point a PATH install exposes, and it is the only one that reaches
 * Pi's own argument parser with the caller's arguments intact   one-shot
 * package/config commands such as `pi update --models` need it.
 */
type BundledPiEntry = 'rpc' | 'cli'

/**
 * Absolute path of one bundled Pi entry point, or `undefined` when the bundled
 * runtime (or that entry point) is missing   e.g. a dev checkout that never ran
 * the build script. Used only as a fallback when no `pi` is found on PATH or in
 * WSL   a real install always takes priority.
 */
function bundledPiEntryPath(entry: BundledPiEntry): string | undefined {
  const base = join(appResourcesRoot(), 'harnesses/pi')
  const path = join(base, entry === 'cli' ? 'dist/bundle/cli.js' : 'dist/bundle/rpc-entry.js')
  return existsSync(path) ? path : undefined
}

/**
 * Point a resolved runtime at another bundled Pi entry point. Only a bundled
 * runtime has more than one; a native or WSL install is returned untouched.
 */
function applyBundledEntry(
  runtime: HarnessRuntime | null,
  entry: BundledPiEntry | undefined
): HarnessRuntime | null {
  if (!runtime || !entry || entry === 'rpc' || runtime.target.kind !== 'bundled') return runtime
  const resolvedPath = bundledPiEntryPath(entry)
  return resolvedPath ? { ...runtime, resolvedPath } : runtime
}

/**
 * Vendor directory of the bundled Pi runtime (see `scripts/build-pi-harness.ts`),
 * or `undefined` when Pi is not bundled. Lets main-process features reuse the
 * libraries vendored beside the harness   e.g. pi-ai's headless OAuth flows  
 * which do not exist in the packaged app's own node_modules.
 */
export function bundledPiVendorDir(): string | undefined {
  const base = join(appResourcesRoot(), 'harnesses/pi')
  const vendor = join(base, 'vendor')
  return existsSync(vendor) ? vendor : undefined
}

/**
 * Version of the bundled Pi harness, read from the file the harness build writes
 * beside it.
 *
 * Asking the bundle itself (a `--version` child) meant spawning a whole Electron
 * run-as-node process that had to parse the entire harness bundle just to print
 * one line. On a low-end machine that probe was the heaviest thing the Harnesses
 * page did, and it ran even though the answer is a constant shipped with the app.
 */
function bundledPiVersion(): string | undefined {
  try {
    const value = readFileSync(join(appResourcesRoot(), 'harnesses/pi/.version'), 'utf8').trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** The bundled Pi runtime, spawned via Electron's own embedded Node. */
function bundledPiRuntime(command: string, entry: BundledPiEntry = 'rpc'): HarnessRuntime | null {
  if (command !== 'pi') return null
  const resolvedPath = bundledPiEntryPath(entry)
  if (!resolvedPath) return null
  const version = bundledPiVersion()
  return {
    command,
    executable: process.execPath,
    resolvedPath,
    target: { kind: 'bundled' },
    ...(version ? { version } : {})
  }
}

/**
 * Whether a harness command is usable on this machine: a native PATH install
 * or, for Pi, the bundled runtime shipped with the app. Provider-catalog
 * discovery and catalog filtering must use this instead of a bare PATH lookup
 * (see `resolveExecutablePath`), otherwise a machine without a system `pi`
 * would exclude the bundled Pi from every model picker even though sessions
 * run it fine through `prepareHarnessInvocation`.
 */
export function isHarnessCommandAvailable(
  command: string,
  env: NodeJS.ProcessEnv = buildProcessEnvironment()
): boolean {
  if (resolveExecutablePath(command, env) !== undefined) return true
  return bundledPiRuntime(command) !== null
}

export async function isHarnessCommandAvailableAsync(
  command: string,
  env?: NodeJS.ProcessEnv
): Promise<boolean> {
  return (
    (await resolveExecutablePathAsync(command, env)) !== undefined ||
    bundledPiRuntime(command) !== null
  )
}

/**
 * Whether a harness can actually run on this machine right now.
 *
 * Most harnesses are available when their fixed binary resolves. The ACP
 * harness has no fixed binary: it is available when the user configured an
 * agent command and that command resolves, which is what lets any ACP-speaking
 * harness be used without a dedicated driver.
 */
export async function isHarnessAvailableAsync(
  id: string,
  command: string | undefined,
  env?: NodeJS.ProcessEnv
): Promise<boolean> {
  if (isAcpAgentId(id)) {
    await ensureAcpAgentsLoaded()
    const agent = await findAcpAgent(id)
    if (!agent || agent.enabled === false) return false
    return isHarnessCommandAvailableAsync(agent.command, env)
  }
  return command !== undefined && (await isHarnessCommandAvailableAsync(command, env))
}

/**
 * Env overrides for spawning the bundled Pi runtime: `ELECTRON_RUN_AS_NODE`
 * makes Electron's own binary behave as a plain Node runtime, and `NODE_PATH`
 * points at the bundled `vendor/` directory for the launches that spawn a
 * plain run-as-node child (the fallback used when `utility-bridge.cjs` is
 * unavailable), where Node does honor it.
 *
 * `NODE_PATH` is deliberately NOT the mechanism that makes the bundled runtime
 * work: the vendored libraries are rewritten to relative specifiers at build
 * time (`scripts/pi-harness-bundle.ts`, guarded by
 * `tests/main/harness/bundled-pi-harness.test.ts`). Electron's `utilityProcess`
 * helpers (which run every bundled-harness invocation) ignore `NODE_PATH`
 * because Node initializes its global lookup paths before the fork env is
 * applied, so nothing here may depend on it resolving a package by name.
 */
function bundledPiEnv(env: NodeJS.ProcessEnv, runtime: HarnessRuntime): NodeJS.ProcessEnv {
  const vendorDir = join(runtime.resolvedPath, '../../../vendor')
  const nodePath = [vendorDir, env['NODE_PATH']].filter(Boolean).join(delimiter)
  return { ...env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: nodePath }
}

const DISCOVERY_TIMEOUT_MS = 8_000
const PATH_TRANSLATION_TIMEOUT_MS = 5_000
const MAX_CAPTURE_BYTES = 256 * 1024
const RUNTIME_CACHE_TTL_MS = 60_000
const PATH_CACHE_TTL_MS = 5 * 60_000
const MAX_RUNTIME_CACHE_ENTRIES = 64
const MAX_PATH_CACHE_ENTRIES = 256
const NON_INTERACTIVE_WSL_DISTRIBUTIONS = new Set([
  'docker-desktop',
  'docker-desktop-data',
  'podman-machine-default'
])

export interface HarnessRuntime {
  command: string
  executable: string
  resolvedPath: string
  target: HarnessExecutionTarget
  /**
   * Version the runtime reports without being asked. Only the bundled Pi has one
   * (the app ships it, so the build already knows), which is what lets a probe
   * answer for it without spawning the harness at all.
   */
  version?: string
}

export interface PreparedHarnessInvocation {
  command: string
  args: string[]
  cwd?: string
  env: NodeJS.ProcessEnv
  shell: boolean
  runtime: HarnessRuntime
}

export interface HarnessTerminalHandoff {
  command: string
  args: string[]
  runtime: HarnessRuntime
}

export interface WslTerminalHandoff {
  command: string
  args: string[]
}

interface CacheEntry<T> {
  value: T
  checkedAt: number
}

interface CaptureResult {
  code: number | null
  /** Signal that ended the process, or null when it exited on its own. */
  signal: NodeJS.Signals | null
  stdout: Buffer
  stderr: Buffer
}

const runtimeCache = new Map<string, CacheEntry<HarnessRuntime | null>>()
const pathCache = new Map<string, CacheEntry<string>>()
let distributionCache: CacheEntry<string[]> | null = null
let pathTranslationQueueTail: Promise<void> = Promise.resolve()

function pruneCache<T>(cache: Map<string, CacheEntry<T>>, maximum: number): void {
  while (cache.size > maximum) {
    const oldest = cache.keys().next().value
    if (typeof oldest !== 'string') return
    cache.delete(oldest)
  }
}

function fresh<T>(entry: CacheEntry<T> | undefined, ttl: number): entry is CacheEntry<T> {
  return entry !== undefined && Date.now() - entry.checkedAt < ttl
}

function decodeWslOutput(value: Buffer): string {
  if (value.length >= 2 && value[0] === 0xff && value[1] === 0xfe) {
    return value.subarray(2).toString('utf16le')
  }
  let zeroBytes = 0
  for (let index = 1; index < value.length; index += 2) {
    if (value[index] === 0) zeroBytes += 1
  }
  return zeroBytes > value.length / 8 ? value.toString('utf16le') : value.toString('utf8')
}

/** Whether a probe command would launch the app's own Electron binary as a raw
 *  run-as-node child (which macOS surfaces as a separate Dock app). */
function isBundledElectronCommand(command: string, args: string[]): boolean {
  return command === process.execPath && /\.(?:[cm]?js)$/iu.test(args[0] ?? '')
}

/** Run a bundled-harness probe in-process through the Electron utility helper. */
function captureInUtilityHost(
  command: string,
  args: string[],
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    shell?: boolean
    timeoutMs?: number
    maxOutputBytes?: number
  }
): Promise<CaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawnInUtilityHost({
      command,
      args,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env,
      shell: options.shell ?? false
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let capturedBytes = 0
    let settled = false
    const finish = (result: CaptureResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const append = (target: Buffer[], chunk: Buffer): void => {
      capturedBytes += chunk.byteLength
      if (capturedBytes > (options.maxOutputBytes ?? MAX_CAPTURE_BYTES)) {
        settled = true
        clearTimeout(timer)
        child.kill()
        reject(new Error('Harness probe produced too much output'))
        return
      }
      target.push(chunk)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error('Harness probe timed out'))
    }, options.timeoutMs ?? DISCOVERY_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => append(stdout, chunk))
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, chunk))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code, signal) => {
      finish({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
    })
  })
}

function capture(
  command: string,
  args: string[],
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    shell?: boolean
    timeoutMs?: number
    maxOutputBytes?: number
  }
): Promise<CaptureResult> {
  // Bundled-harness probes (electron run-as-node) must run in-process inside
  // Electron's utilityProcess helper; a direct child registers a standalone
  // LaunchServices app on macOS and bounces a terminal-like Dock icon.
  if (isBundledElectronCommand(command, args)) {
    return captureInUtilityHost(command, args, options)
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: options.env,
      shell: options.shell ?? false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let capturedBytes = 0
    let settled = false
    const finish = (result: CaptureResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const append = (target: Buffer[], chunk: Buffer): void => {
      capturedBytes += chunk.byteLength
      if (capturedBytes > (options.maxOutputBytes ?? MAX_CAPTURE_BYTES)) {
        settled = true
        clearTimeout(timer)
        child.kill()
        reject(new Error('Harness probe produced too much output'))
        return
      }
      target.push(chunk)
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error('Harness probe timed out'))
    }, options.timeoutMs ?? DISCOVERY_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => append(stdout, chunk))
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, chunk))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code, signal) => {
      finish({ code, signal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
    })
  })
}

async function wslExecutable(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (process.platform !== 'win32') return undefined
  const systemPath = win32.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'wsl.exe')
  if (
    await access(systemPath).then(
      () => true,
      () => false
    )
  )
    return systemPath
  return resolveExecutablePathAsync('wsl.exe', env, 'win32')
}

async function wslDistributions(force = false): Promise<string[]> {
  if (!force && distributionCache && fresh(distributionCache, RUNTIME_CACHE_TTL_MS)) {
    return distributionCache.value
  }
  const env = await buildProcessEnvironmentAsync()
  const executable = await wslExecutable(env)
  if (!executable) return []
  try {
    const result = await capture(executable, ['--list', '--quiet'], { env })
    if (result.code !== 0) return []
    const distributions = decodeWslOutput(result.stdout)
      .split(/\r?\n/u)
      .map((value) => value.replace(/\0/gu, '').trim())
      .filter(
        (value) =>
          Boolean(value) && !NON_INTERACTIVE_WSL_DISTRIBUTIONS.has(value.toLocaleLowerCase('en-US'))
      )
    distributionCache = { value: [...new Set(distributions)], checkedAt: Date.now() }
    return distributionCache.value
  } catch {
    distributionCache = { value: [], checkedAt: Date.now() }
    return []
  }
}

function distributionFromUncPath(path: string | undefined): string | undefined {
  if (!path) return undefined
  return /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?:\\|$)/iu.exec(path)?.[1]
}

function orderedDistributions(distributions: string[], projectPath?: string): string[] {
  const preferred = distributionFromUncPath(projectPath)
  if (!preferred) return distributions
  const matching = distributions.find(
    (distribution) =>
      distribution.toLocaleLowerCase('en-US') === preferred.toLocaleLowerCase('en-US')
  )
  return matching ? [matching] : []
}

function runtimeCacheKey(command: string, projectPath?: string): string {
  return `${distributionFromUncPath(projectPath) ?? 'host'}\0${command}`
}

async function nativeRuntime(
  command: string,
  env: NodeJS.ProcessEnv
): Promise<HarnessRuntime | null> {
  const executable = await resolveExecutablePathAsync(command, env)
  return executable
    ? { command, executable, resolvedPath: executable, target: { kind: 'native' } }
    : null
}

const WSL_DISCOVERY_SCRIPT =
  'login_path=$("${SHELL:-/bin/sh}" -lic \'printenv PATH\' 2>/dev/null || true); if [ -n "$login_path" ]; then PATH=$login_path; export PATH; fi; for command_name do command_path=$(command -v "$command_name" 2>/dev/null || true); printf "%s\\t%s\\n" "$command_name" "$command_path"; done'

async function discoverInDistribution(
  executable: string,
  distribution: string,
  commands: string[],
  env: NodeJS.ProcessEnv
): Promise<Map<string, string>> {
  try {
    const result = await capture(
      executable,
      ['--distribution', distribution, '--', 'sh', '-lc', WSL_DISCOVERY_SCRIPT, 'cio', ...commands],
      { env }
    )
    if (result.code !== 0) return new Map()
    const discovered = new Map<string, string>()
    for (const line of decodeWslOutput(result.stdout).split(/\r?\n/u)) {
      const separator = line.indexOf('\t')
      if (separator <= 0) continue
      const command = line.slice(0, separator).trim()
      const path = line.slice(separator + 1).trim()
      if (commands.includes(command) && path.startsWith('/')) discovered.set(command, path)
    }
    return discovered
  } catch {
    return new Map()
  }
}

/**
 * Resolve a group of harness commands in one bounded pass. Native commands win
 * for Windows projects. A project opened through a WSL UNC root prefers its own
 * distribution so Linux tools do not cross the filesystem boundary.
 */
export async function discoverHarnessRuntimes(
  commands: string[],
  options: { projectPath?: string; force?: boolean } = {}
): Promise<Map<string, HarnessRuntime | null>> {
  const uniqueCommands = [...new Set(commands)]
  const result = new Map<string, HarnessRuntime | null>()
  const missing: string[] = []
  const preferredDistribution = distributionFromUncPath(options.projectPath)
  const env = await buildProcessEnvironmentAsync(process.env, process.platform, true, options.force)

  for (const command of uniqueCommands) {
    const key = runtimeCacheKey(command, options.projectPath)
    const cached = runtimeCache.get(key)
    if (!options.force && fresh(cached, RUNTIME_CACHE_TTL_MS)) {
      result.set(command, cached.value)
      continue
    }
    // Pi is the app's own engine: the bundled runtime IS CIO Pi, so it wins over
    // whatever `pi` happens to sit on PATH. A build without the bundled entry
    // still falls back to the native install below, and the harness page keeps
    // showing it as bundled Pi.
    const bundled = command === 'pi' ? bundledPiRuntime(command) : null
    if (bundled) {
      runtimeCache.set(key, { value: bundled, checkedAt: Date.now() })
      result.set(command, bundled)
      continue
    }
    const native = preferredDistribution ? null : await nativeRuntime(command, env)
    if (native) result.set(command, native)
    else missing.push(command)
  }

  if (missing.length > 0 && process.platform === 'win32') {
    const executable = await wslExecutable(env)
    const distributions = orderedDistributions(
      await wslDistributions(options.force),
      options.projectPath
    )
    if (executable) {
      for (const distribution of distributions) {
        const unresolved = missing.filter((command) => !result.has(command))
        if (unresolved.length === 0) break
        const discovered = await discoverInDistribution(executable, distribution, unresolved, env)
        for (const [command, resolvedPath] of discovered) {
          result.set(command, {
            command,
            executable,
            resolvedPath,
            target: { kind: 'wsl', distribution }
          })
        }
      }
    }
  }

  for (const command of missing) {
    if (!result.has(command)) {
      const native = preferredDistribution ? await nativeRuntime(command, env) : null
      result.set(command, native ?? bundledPiRuntime(command))
    }
  }
  for (const command of uniqueCommands) {
    const value = result.get(command) ?? null
    runtimeCache.set(runtimeCacheKey(command, options.projectPath), {
      value,
      checkedAt: Date.now()
    })
  }
  pruneCache(runtimeCache, MAX_RUNTIME_CACHE_ENTRIES)
  return result
}

export async function resolveHarnessRuntime(
  command: string,
  projectPath?: string
): Promise<HarnessRuntime | null> {
  return (await discoverHarnessRuntimes([command], { projectPath })).get(command) ?? null
}

function directWslPath(path: string, distribution: string): string | undefined {
  const match = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(.*)$/iu.exec(path)
  if (!match || match[1]?.toLocaleLowerCase('en-US') !== distribution.toLocaleLowerCase('en-US')) {
    return undefined
  }
  const remainder = (match[2] ?? '').replace(/\\/gu, '/')
  return remainder || '/'
}

async function translatePath(runtime: HarnessRuntime, path: string): Promise<string> {
  if (runtime.target.kind !== 'wsl') return path
  const direct = directWslPath(path, runtime.target.distribution)
  if (direct) return direct
  const key = `${runtime.target.distribution}\0${path}`
  const cached = pathCache.get(key)
  if (fresh(cached, PATH_CACHE_TTL_MS)) return cached.value
  const preceding = pathTranslationQueueTail
  let release: () => void = () => undefined
  pathTranslationQueueTail = new Promise<void>((resolve) => {
    release = resolve
  })
  await preceding
  try {
    const refreshed = pathCache.get(key)
    if (fresh(refreshed, PATH_CACHE_TTL_MS)) return refreshed.value
    const env = await buildProcessEnvironmentAsync()
    const result = await capture(
      runtime.executable,
      ['--distribution', runtime.target.distribution, '--', 'wslpath', '-a', '-u', path],
      { env, timeoutMs: PATH_TRANSLATION_TIMEOUT_MS }
    )
    if (result.code !== 0) {
      const detail = decodeWslOutput(result.stderr).trim()
      throw new Error(detail || `WSL could not translate ${path}`)
    }
    const translated = decodeWslOutput(result.stdout).split(/\r?\n/u)[0]?.trim()
    if (!translated) throw new Error(`WSL returned an empty path for ${path}`)
    pathCache.set(key, { value: translated, checkedAt: Date.now() })
    pruneCache(pathCache, MAX_PATH_CACHE_ENTRIES)
    return translated
  } finally {
    release()
  }
}

function isWindowsPath(value: string): boolean {
  return win32.isAbsolute(value) || /^\\\\(?:wsl\$|wsl\.localhost)\\/iu.test(value)
}

async function translateArgument(runtime: HarnessRuntime, argument: string): Promise<string> {
  if (isWindowsPath(argument)) return translatePath(runtime, argument)
  const equals = argument.indexOf('=')
  if (equals > 0) {
    const value = argument.slice(equals + 1)
    if (isWindowsPath(value)) {
      return `${argument.slice(0, equals + 1)}${await translatePath(runtime, value)}`
    }
  }
  return argument
}

async function translateJsonPaths(
  runtime: HarnessRuntime,
  value: unknown,
  depth = 0
): Promise<unknown> {
  if (depth > 12) return value
  if (typeof value === 'string') {
    return isWindowsPath(value) ? translatePath(runtime, value) : value
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((entry) => translateJsonPaths(runtime, entry, depth + 1)))
  }
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    await Promise.all(
      Object.entries(value).map(async ([key, entry]) => [
        key,
        await translateJsonPaths(runtime, entry, depth + 1)
      ])
    )
  )
}

async function translateEnvironment(
  runtime: HarnessRuntime,
  env: NodeJS.ProcessEnv
): Promise<NodeJS.ProcessEnv> {
  const translatedEntries = await Promise.all(
    Object.entries(env).map(async ([key, value]): Promise<[string, string | undefined]> => {
      if (value === undefined) return [key, value]
      if (WINDOWS_ONLY_ENVIRONMENT_KEYS.has(key.toUpperCase())) return [key, value]
      if (isWindowsPath(value)) return [key, await translatePath(runtime, value)]
      if (value.length > 4 * 1024 * 1024 || !/^\s*[[{]/u.test(value)) return [key, value]
      try {
        const parsed = JSON.parse(value) as unknown
        return [key, JSON.stringify(await translateJsonPaths(runtime, parsed))]
      } catch {
        return [key, value]
      }
    })
  )
  return Object.fromEntries(translatedEntries)
}

const WINDOWS_ONLY_ENVIRONMENT_KEYS = new Set([
  'APPDATA',
  'COMSPEC',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'PATH',
  'PATHEXT',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PSMODULEPATH',
  'SYSTEMDRIVE',
  'SYSTEMROOT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'WINDIR',
  'WSLENV'
])

export function buildWslProcessEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const forwarded = Object.entries(env)
    .filter(
      ([key, value]) =>
        value !== undefined &&
        /^[A-Za-z_][A-Za-z0-9_]*$/u.test(key) &&
        !WINDOWS_ONLY_ENVIRONMENT_KEYS.has(key.toUpperCase())
    )
    .map(([key, value]) => (value && isWindowsPath(value) ? `${key}/p` : key))
  const inherited = env['WSLENV']?.split(':').filter(Boolean) ?? []
  return { ...env, WSLENV: [...new Set([...inherited, ...forwarded])].join(':') }
}

async function prepareNativeInvocation(
  runtime: HarnessRuntime,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<Pick<PreparedHarnessInvocation, 'command' | 'args' | 'shell'>> {
  if (!commandRequiresShell(runtime.executable)) {
    return { command: runtime.command, args, shell: false }
  }
  const powershellShim = runtime.executable.replace(/\.(?:cmd|bat)$/iu, '.ps1')
  const fixedPowershell = win32.join(
    env['SystemRoot'] ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const powershell = (await access(fixedPowershell).then(
    () => true,
    () => false
  ))
    ? fixedPowershell
    : await resolveExecutablePathAsync('powershell.exe', env, 'win32')
  if (
    !powershell ||
    !(await access(powershellShim).then(
      () => true,
      () => false
    ))
  ) {
    throw new Error(
      `${runtime.command} uses a Windows command shim without a safe PowerShell companion`
    )
  }
  return {
    command: powershell,
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      powershellShim,
      ...args
    ],
    shell: false
  }
}

export interface HarnessInvocationOptions {
  /** Metadata/auth-only commands do not need a Bash installation. */
  prepareWindowsTools?: boolean
  cwd?: string
  env?: NodeJS.ProcessEnv
  /**
   * Which bundled Pi entry point to launch when the command resolves to the
   * runtime bundled with the app (ignored for native and WSL installs, which
   * expose a single entry point). `'rpc'` (the default) is the session entry
   * point; `'cli'` is the command entry point, required by one-shot
   * package/config commands such as `pi update --models` because the RPC entry
   * point hard-codes `--mode rpc` ahead of the caller's arguments and Pi then
   * rejects them.
   */
  bundledEntry?: BundledPiEntry
}

/** Prepare one harness launch while preserving structured arguments and stdio. */
export async function prepareHarnessInvocation(
  command: string,
  args: string[],
  options: HarnessInvocationOptions = {}
): Promise<PreparedHarnessInvocation> {
  let env = { ...(options.env ?? (await buildProcessEnvironmentAsync())) }
  if (options.cwd) {
    // Set all runtime conventions before launch so harness children inherit
    // workspace scratch without changing the desktop process environment. A
    // workspace whose scratch cannot be created (a path that no longer exists,
    // or one we may not write to) must not fail the launch: the child then
    // inherits the ambient temp directory instead of the whole turn dying.
    const directory = resolve(options.cwd, '.cio', 'tmp', 'harness')
    try {
      await mkdir(directory, { recursive: true })
      env['TMPDIR'] = directory
      env['TEMP'] = directory
      env['TMP'] = directory
    } catch {
      // Leave TMPDIR/TEMP/TMP as inherited.
    }
  }
  if (process.platform !== 'win32') {
    // Pi is the app's own engine: the bundled runtime IS CIO Pi, so it wins for
    // `pi` before PATH is consulted. Leaving the choice to PATH made the same
    // checkout run installed Pi on one machine and the bundled one on another,
    // which silently switched the transport (RPC child versus shared host) with
    // no user choice involved. `resolveHarnessRuntime` and
    // `discoverHarnessRuntimes` already prefer the bundled runtime; this is the
    // resolver the driver actually launches with, so it has to agree with them.
    const bundled = command === 'pi' ? bundledPiRuntime(command, options.bundledEntry) : null
    if (bundled) {
      return {
        command: bundled.executable,
        args: [bundled.resolvedPath, ...args],
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: bundledPiEnv(env, bundled),
        shell: false,
        runtime: bundled
      }
    }
    // A command this resolver cannot find is still returned: the harness layer
    // reports a missing install as its own, actionable failure (and a fixture
    // driver degrades to its fallback), while throwing here turned every one of
    // those into a hard error in a place that never owned the message.
    return {
      command,
      args,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env,
      shell: false,
      runtime: { command, executable: command, resolvedPath: command, target: { kind: 'native' } }
    }
  }
  const runtime = applyBundledEntry(
    await resolveHarnessRuntime(command, options.cwd),
    options.bundledEntry
  )
  if (!runtime) throw new Error(`${command} was not found on Windows or in any WSL distribution`)
  if (runtime.target.kind !== 'wsl' && options.prepareWindowsTools !== false) {
    const { prepareWindowsGitRuntime } = await import('./windows-git-runtime')
    try {
      const git = await prepareWindowsGitRuntime(env)
      env = await buildProcessEnvironmentAsync(env)
      if (git) env['CLAUDE_CODE_GIT_BASH_PATH'] = git.bash
    } catch (error) {
      // Native PowerShell/CMD remain usable when provisioning cannot reach GitHub.
      Logger.info('Windows Git setup unavailable; continuing with native shells', error)
    }
  }
  if (runtime.target.kind === 'bundled') {
    return {
      command: runtime.executable,
      args: [runtime.resolvedPath, ...args],
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: bundledPiEnv(env, runtime),
      shell: false,
      runtime
    }
  }
  if (runtime.target.kind === 'native') {
    const native = await prepareNativeInvocation(runtime, args, env)
    return {
      command: native.command,
      args: native.args,
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env,
      shell: native.shell,
      runtime
    }
  }

  const [cwd, translatedArgs, translatedEnv] = await Promise.all([
    options.cwd
      ? translatePath(runtime, options.cwd)
      : Promise.resolve<string | undefined>(undefined),
    Promise.all(args.map((argument) => translateArgument(runtime, argument))),
    translateEnvironment(runtime, env)
  ])
  const launchArgs = [
    '--distribution',
    runtime.target.distribution,
    '--',
    'sh',
    '-c',
    'if [ "$1" = "__CIO_HOME__" ]; then cd -- "$HOME"; else cd -- "$1"; fi && shift && exec "$@"',
    'cio',
    cwd ?? '__CIO_HOME__',
    runtime.resolvedPath,
    ...translatedArgs
  ]
  return {
    command: runtime.executable,
    args: launchArgs,
    env: buildWslProcessEnvironment(translatedEnv),
    shell: false,
    runtime
  }
}

/** Prepare an interactive command for the user-visible terminal. */
export async function prepareHarnessTerminalHandoff(
  command: string,
  args: string[]
): Promise<HarnessTerminalHandoff> {
  const runtime = await resolveHarnessRuntime(command)
  if (!runtime) throw new Error(`${command} was not found on Windows or in any WSL distribution`)
  if (runtime.target.kind === 'bundled') {
    throw new Error(
      `${command} is bundled with CodeInOven   there is no CLI install to hand off to`
    )
  }
  if (runtime.target.kind === 'native') {
    // node-pty cannot execute a `.cmd`/`.bat` shim directly (ConPTY needs a real
    // executable image)   spawning one opens a blank terminal that never exits.
    // Route those through the same PowerShell shim invocation the structured
    // runner uses, so `pi update` & co. actually start on Windows.
    if (commandRequiresShell(runtime.executable)) {
      const shim = await prepareNativeInvocation(
        runtime,
        args,
        await buildProcessEnvironmentAsync()
      )
      return { command: shim.command, args: shim.args, runtime }
    }
    return { command: runtime.executable, args, runtime }
  }
  return {
    command: runtime.executable,
    args: ['--distribution', runtime.target.distribution, '--', runtime.resolvedPath, ...args],
    runtime
  }
}

/** The fixed Windows PowerShell location, for when it is not on the app's PATH. */
function fixedWindowsPowerShell(env: NodeJS.ProcessEnv): string {
  return win32.join(
    env['SystemRoot'] ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
}

/**
 * Resolve the executable for a documented one-shot command, falling back to the
 * fixed PowerShell location for a bare `powershell`.
 */
async function resolveTerminalExecutable(
  command: string,
  env: NodeJS.ProcessEnv
): Promise<string | undefined> {
  const resolved = await resolveExecutablePathAsync(command, env)
  if (resolved) return resolved
  if (process.platform === 'win32' && (command === 'powershell' || command === 'powershell.exe')) {
    const fixed = fixedWindowsPowerShell(env)
    return (await access(fixed).then(
      () => true,
      () => false
    ))
      ? fixed
      : undefined
  }
  return undefined
}

/**
 * Prepare a documented one-shot CLI command (the package manager or installer
 * shell an install/uninstall channel uses) for the user-visible embedded
 * terminal.
 *
 * node-pty's Windows ConPTY host resolves the executable against PATH looking
 * for a file of exactly that name, so a bare `npm`, `winget` or `powershell`
 * never starts there (Windows ships `npm.cmd`, `winget.exe`, `powershell.exe`),
 * and it cannot execute a `.cmd`/`.bat` shim at all. An install handoff that
 * returned the documented bare command therefore died with a bare
 * "File not found" the moment the terminal opened. Resolve the executable here
 * and route a `.cmd`/`.bat` shim through its PowerShell companion, the same way
 * the interactive harness handoff already does, so an install or uninstall
 * actually starts. A POSIX PTY resolves the bare name against the PATH it is
 * given, so non-Windows is returned untouched.
 */
export async function prepareTerminalCommandHandoff(
  command: string,
  args: string[]
): Promise<{ command: string; args: string[] }> {
  if (process.platform !== 'win32') return { command, args }
  const env = await buildProcessEnvironmentAsync()
  const executable = await resolveTerminalExecutable(command, env)
  if (!executable) {
    throw new Error(`${command} was not found on this machine, so it cannot run in the terminal.`)
  }
  if (!commandRequiresShell(executable)) return { command: executable, args }
  const shim = await prepareNativeInvocation(
    { command, executable, resolvedPath: executable, target: { kind: 'native' } },
    args,
    env
  )
  return { command: shim.command, args: shim.args }
}

export async function prepareWslTerminalHandoff(
  distribution: string,
  command: string,
  args: string[]
): Promise<WslTerminalHandoff> {
  const executable = await wslExecutable(await buildProcessEnvironmentAsync())
  if (!executable) throw new Error('Windows Subsystem for Linux is unavailable')
  return {
    command: executable,
    args: ['--distribution', distribution, '--', command, ...args]
  }
}

function validateHarnessHomePath(relativePath: string): void {
  if (
    relativePath.length === 0 ||
    relativePath.startsWith('/') ||
    relativePath.split('/').some((segment) => segment === '..')
  ) {
    throw new Error('WSL harness config path is invalid')
  }
}

export async function probeHarnessRuntime(
  runtime: HarnessRuntime,
  args: string[],
  env?: NodeJS.ProcessEnv
): Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; reason: string }> {
  env ??= await buildProcessEnvironmentAsync()
  try {
    const command = runtime.executable
    const probeArgs =
      runtime.target.kind === 'wsl'
        ? ['--distribution', runtime.target.distribution, '--', runtime.resolvedPath, ...args]
        : runtime.target.kind === 'bundled'
          ? [runtime.resolvedPath, ...args]
          : args
    const result = await capture(command, probeArgs, {
      env:
        runtime.target.kind === 'wsl'
          ? buildWslProcessEnvironment(env)
          : runtime.target.kind === 'bundled'
            ? bundledPiEnv(env, runtime)
            : env,
      shell: runtime.target.kind === 'native' && commandRequiresShell(runtime.executable)
    })
    const stdout = decodeWslOutput(result.stdout)
    const stderr = decodeWslOutput(result.stderr)
    if (result.code === 0) return { ok: true, stdout, stderr }
    return {
      ok: false,
      reason:
        (stderr || stdout).split(/\r?\n/u)[0]?.trim() ||
        describeHarnessExit('Harness probe', result.code, result.signal)
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Why a harness process ended without a clean exit.
 *
 * A process stopped by a signal reports no exit code, so the `code ?? 'unknown'`
 * this replaces described the app's most common harness failure   an executable
 * the operating system refuses to run, which macOS kills with SIGKILL during
 * exec   as if nothing had been observed at all. Naming the signal is the whole
 * difference between "the harness install is broken" and an anonymous crash.
 */
export function describeHarnessExit(
  command: string,
  code: number | null,
  signal: NodeJS.Signals | null
): string {
  if (typeof code === 'number') return `${command} exited with code ${code}`
  if (signal) return `${command} was killed by ${signal}`
  return `${command} exited without a status code`
}

/** Non-zero exit from a bounded harness command, carrying the captured output. */
export class HarnessCommandError extends Error {
  /** undefined when the process could not report an exit code. */
  readonly exitCode?: number
  readonly stdout: string
  readonly stderr: string

  constructor(detail: string, exitCode: number | undefined, stdout: string, stderr: string) {
    super(detail)
    this.name = 'HarnessCommandError'
    this.exitCode = exitCode
    this.stdout = stdout
    this.stderr = stderr
  }
}

/** Run a finite harness command and collect bounded output. */
export async function runHarnessCommand(
  command: string,
  args: string[],
  options: HarnessInvocationOptions & {
    timeoutMs?: number
    maxOutputBytes?: number
  } = {}
): Promise<{ stdout: string; stderr: string }> {
  const prepared = await prepareHarnessInvocation(command, args, {
    prepareWindowsTools: options.prepareWindowsTools ?? false,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.bundledEntry ? { bundledEntry: options.bundledEntry } : {})
  })
  const result = await capture(prepared.command, prepared.args, {
    ...(prepared.cwd ? { cwd: prepared.cwd } : {}),
    env: prepared.env,
    shell: prepared.shell,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxOutputBytes ? { maxOutputBytes: options.maxOutputBytes } : {})
  })
  const stdout = decodeWslOutput(result.stdout)
  const stderr = decodeWslOutput(result.stderr)
  if (result.code !== 0) {
    const detail =
      (stderr || stdout).split(/\r?\n/u)[0]?.trim() ||
      describeHarnessExit(command, result.code, result.signal)
    throw new HarnessCommandError(detail, result.code ?? undefined, stdout, stderr)
  }
  return { stdout, stderr }
}

/**
 * Read a file below the harness owner's home directory. `undefined` means the
 * harness is native and the caller should use the host filesystem. `null`
 * means a WSL harness owns the file but it does not exist or cannot be read.
 */
export async function readHarnessHomeFile(
  command: string,
  relativePath: string,
  projectPath?: string
): Promise<string | null | undefined> {
  validateHarnessHomePath(relativePath)
  const runtime = await resolveHarnessRuntime(command, projectPath)
  if (!runtime || runtime.target.kind !== 'wsl') return undefined
  try {
    const result = await capture(
      runtime.executable,
      [
        '--distribution',
        runtime.target.distribution,
        '--',
        'sh',
        '-c',
        'cat -- "$HOME/$1"',
        'cio',
        relativePath
      ],
      { env: await buildProcessEnvironmentAsync(), maxOutputBytes: 4 * 1024 * 1024 }
    )
    return result.code === 0 ? decodeWslOutput(result.stdout) : null
  } catch {
    return null
  }
}

/** Atomically write a file below a WSL harness owner's home directory. */
export async function writeHarnessHomeFile(
  command: string,
  relativePath: string,
  content: string
): Promise<boolean> {
  const runtime = await resolveHarnessRuntime(command)
  if (!runtime || runtime.target.kind !== 'wsl') return false
  const distribution = runtime.target.distribution
  validateHarnessHomePath(relativePath)
  if (Buffer.byteLength(content) > 4 * 1024 * 1024) {
    throw new Error('WSL harness config content is invalid')
  }
  const environment = await buildProcessEnvironmentAsync()
  await new Promise<void>((resolve, reject) => {
    const script =
      'target="$HOME/$1"; directory=${target%/*}; mkdir -p -- "$directory"; temporary="$target.cio.$$"; trap \'rm -f -- "$temporary"\' EXIT HUP INT TERM; cat > "$temporary" && chmod 600 "$temporary" && mv -f -- "$temporary" "$target"; result=$?; trap - EXIT HUP INT TERM; exit $result'
    const child = spawn(
      runtime.executable,
      ['--distribution', distribution, '--', 'sh', '-c', script, 'cio', relativePath],
      {
        env: environment,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe']
      }
    )
    let stderr = ''
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(new Error('WSL harness config write timed out'))
    }, DISCOVERY_TIMEOUT_MS)
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString()
    })
    child.on('error', (error) => finish(error))
    child.on('exit', (code) => {
      finish(
        code === 0
          ? undefined
          : new Error(stderr.trim() || `WSL harness config write exited with code ${code}`)
      )
    })
    child.stdin?.end(content)
  })
  return true
}
