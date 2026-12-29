import { constants } from 'node:fs'
import { access, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  CuaBridgeStatus,
  CuaInstallation,
  CuaInstallationSource,
  CuaPermissionStatus,
  CuaUpdateCheck,
  CuaUpdateProgress,
  HarnessUtilityBinding,
  PermissionLevel,
  ResolvedUtility,
  UtilityDefinitionFor
} from '../../lib/types'
import { isUnrestrictedLevel } from '../../lib/permission-level'
import type { StorageEngine } from '../storage/storage-engine'
import { Logger } from '../system/logger'

const execFileAsync = promisify(execFile)
const CONFIG_PATH = 'computer-use/cua-bridge.json'
/** Release the manual download fallback points at, and the newest stable release we know. */
const CUA_TARGET_VERSION = '0.28.2'
/**
 * How compatibility is decided.
 *
 * A minimum, not a pinned minor: every verb and MCP tool CodeInOven drives
 * (`--version`, `list-tools`, `mcp`, `status`, `stop`, `permissions status
 * --json`, plus the tool names the PiP and the orchestration service call) has
 * been present and unchanged from 0.17.0 through 0.28.2, and the MCP surface is
 * probed at runtime anyway, so pinning one minor only had the effect of locking a
 * user out of their own driver the moment it updated.
 */
const CUA_MINIMUM_VERSION = '0.17.0'
const CUA_SUPPORTED_VERSION_RANGE = `${CUA_MINIMUM_VERSION} or newer`
const CUA_RELEASE_BASE_URL = 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.28.2'
const CUA_RELEASE_URL = 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.28.2'
const CUA_DOCUMENTATION_URL = 'https://cua.ai/docs/how-to-guides/driver/install'
const CUA_UPDATE_URL = 'https://cua.ai/docs/how-to-guides/driver/update'
const CUA_PERMISSIONS_URL = 'https://cua.ai/docs/reference/cua-driver/macos-permissions'
const CUA_REPOSITORY_URL = 'https://github.com/trycua/cua'
const CUA_UTILITY_ID = 'cio:cua-driver'
/**
 * Environment every driver process this app starts is given.
 *
 * Cua Driver turns on telemetry and an hourly GitHub update check by default in
 * its daemon and CLI alike. CodeInOven owns both: the update check is an
 * explicit settings action (`readUpdateCheck` / `runCuaUpdater`), telemetry is
 * off. The MCP client already received these flags, but the daemon was launched
 * with `open`, which drops the caller's environment, so the standing daemon kept
 * reaching GitHub on its own. Passing them explicitly with `--env` and on every
 * driver subprocess closes that path.
 */
const CUA_DRIVER_OFFLINE_ENV = {
  CUA_DRIVER_RS_UPDATE_CHECK: 'false',
  CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false'
} as const
/**
 * The `open` invocation that starts a Cua Driver daemon in the background.
 *
 * `--env` is the only way those flags survive LaunchServices: `open` does not
 * pass the caller's environment, so a bare `open` left the daemon checking
 * GitHub and sending telemetry on its own.
 */
export function cuaDriverOpenArgs(appRoot: string | null, serveArgs: readonly string[]): string[] {
  const envArgs = Object.entries(CUA_DRIVER_OFFLINE_ENV).flatMap(([key, value]) => [
    '--env',
    `${key}=${value}`
  ])
  return appRoot
    ? ['-g', ...envArgs, appRoot, '--args', ...serveArgs]
    : ['-g', ...envArgs, '-a', 'CuaDriver', '--args', ...serveArgs]
}
/** Environment for every driver subprocess spawned outside `open`. */
const DRIVER_CLI_ENV = { ...process.env, ...CUA_DRIVER_OFFLINE_ENV }
const PERMISSION_CACHE_TTL_MS = 20_000
/**
 * How long a recorded permission verdict is trusted before a settings read may
 * verify it again.
 *
 * A verdict is only recorded while a daemon happens to be running, or after a
 * read the user asked for started one. Re-checking needs that same start, which is
 * the side effect this app must keep rare, so the window is generous: the verdict
 * changes only when the user changes it in System Settings.
 */
const PERMISSION_VERDICT_TTL_MS = 60 * 60_000
/**
 * How long a probed bridge status is served from memory.
 *
 * Every turn resolves this bridge through `resolveUtility()`, and a probe is not
 * free: it scans the install locations and spawns the driver twice (`list-tools`
 * and `status`, measured at ~0.3 s here), all of it on the critical path of the
 * prompt before the harness is even reached. The TTL only bounds staleness for
 * changes made outside the app; every mutation this service performs drops the
 * cache itself, so the value is never older than the last thing the user did.
 */
const STATUS_CACHE_TTL_MS = 60_000
const DAEMON_START_TIMEOUT_MS = 8_000
const DAEMON_WAIT_STEP_MS = 300
/** How long a stop is given to take effect before the daemon's pid is signalled. */
const DAEMON_STOP_TIMEOUT_MS = 6_000
/** How long each escalating signal is given before the next, and before a failed stop is reported. */
const DAEMON_STOP_SIGNAL_TIMEOUT_MS = 3_000
const UPDATE_CHECK_TIMEOUT_MS = 30_000
/** The updater downloads roughly 70 MB and then swaps a signed app bundle in. */
const UPDATE_APPLY_TIMEOUT_MS = 20 * 60_000
/**
 * How long to keep watching the installed copy after the updater settles.
 *
 * Cua's installer runs `pkill -x cua-driver` while it swaps the binary, which
 * also matches the `update --apply` process we are waiting on, so the update can
 * outlive its own parent. Version readback, not the exit code, decides success.
 */
const UPDATE_VERIFY_TIMEOUT_MS = 120_000
/**
 * A clean exit means the installer finished on its own, so the new binary is
 * already on disk and only a filesystem-level readback delay is worth waiting for.
 */
const UPDATE_VERIFY_QUICK_MS = 15_000
const UPDATE_VERIFY_STEP_MS = 1_500
/** Installer milestones are chatty; the renderer only needs the latest one. */
const UPDATE_PROGRESS_INTERVAL_MS = 250
const UPDATE_OUTPUT_TAIL_LINES = 12
/**
 * A killed updater is the normal end of a successful swap, so an update may not
 * report a non-zero exit and still have installed. Anything else is a failure.
 */
const UPDATER_TERMINATION_SIGNAL_HINT =
  "Cua's installer stopped the driver while it swapped the binary. Check the installed version and try again if it did not change."

let permissionCache: { status: CuaPermissionStatus; at: number } | null = null

/**
 * Whether an installed driver advertises the legacy MCP flag, keyed by its
 * binary path and version.
 *
 * Bare `cua-driver mcp` serves a packed `apps`/`computer` surface on newer
 * drivers, which rejects the session label this app's gateway and PiP attach
 * (`unknown field `session``) and does not expose the named tools the playbook
 * drives. The legacy flag restores that surface. Older drivers predate both the
 * packed surface and the flag, so support is probed from the `mcp --help` text
 * instead of guessed from a version cutoff.
 */
const legacyMcpSupport = new Map<string, boolean>()

/** The MCP launch arguments implied by one driver's `mcp --help` output. */
export function cuaMcpArgsFromHelp(helpOutput: string | null): string[] {
  return helpOutput !== null && /--legacy-mcp\b/u.test(helpOutput)
    ? ['mcp', '--legacy-mcp']
    : ['mcp']
}

async function probeLegacyMcpArgs(
  binaryPath: string,
  version: string | undefined
): Promise<string[]> {
  const key = `${binaryPath}@${version ?? ''}`
  const cached = legacyMcpSupport.get(key)
  if (cached !== undefined) return cached ? ['mcp', '--legacy-mcp'] : ['mcp']
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['mcp', '--help'], {
      timeout: 8_000,
      maxBuffer: 1_000_000,
      env: DRIVER_CLI_ENV
    })
    const args = cuaMcpArgsFromHelp(`${stdout}\n${stderr}`)
    legacyMcpSupport.set(key, args.includes('--legacy-mcp'))
    return args
  } catch {
    // A transient probe failure must not pin a driver without the flag for the
    // rest of the process: the next resolve retries.
    return ['mcp']
  }
}

/**
 * The probed bridge status, and the probes in flight, shared by every instance.
 *
 * Four places construct this service (the utility surface, the computer-use
 * preview, the turn orchestrator and the utilities IPC), so a per-instance
 * cache made the prompt path pay a full probe once per instance instead of once
 * per change. The snapshot lives at module scope for the same reason
 * `permissionCache` and `daemonClaims` do.
 */
let statusCache: { at: number; status: CuaBridgeStatus } | null = null
/** One probe per shape of probe, keyed by whether it may start a daemon. */
const statusInFlight = new Map<boolean, Promise<CuaBridgeStatus>>()
/**
 * The bridge's own config, read once per process.
 *
 * The turn path asks whether the bridge is enabled before it does anything
 * else, and a storage read before every prompt is exactly the kind of small
 * repeated cost this service exists to stop paying. Every write replaces it.
 */
let configCache: CuaBridgeConfig | null = null

/**
 * Every daemon claim in this process, keyed by the run that took it.
 *
 * The driver's daemon is one process per machine, so its claims have to be one
 * set per process. Three services each hold a `CuaBridgeService` (the utility
 * surface, the computer-use preview and the turn orchestrator), and a
 * per-instance map meant a release in one of them could not see a claim taken in
 * another: it could stop a daemon a live run was still using, and it could leave
 * one up because its own map looked empty.
 *
 * The driver's authorization mode is decided when the daemon starts and is
 * immutable for the daemon's lifetime, and restarting it ends every live
 * session, so the first run to claim a mode owns it until that run ends.
 */
const daemonClaims = new Map<string, CuaDaemonClaim>()

/**
 * The last permission verdict the driver gave, written through to the config.
 *
 * Verifying macOS permissions needs a running daemon, and starting one to answer
 * a read is the one driver side effect this app must not perform on its own: it
 * wakes a signed app, takes seconds, and every instance it launches that fails to
 * become the shared daemon lives on in the process table. The verdict itself only
 * changes when the user changes it in System Settings, so the last one is
 * recorded here and reused until a read that already has a daemon re-verifies it.
 */
let rememberedPermission: CuaPermissionStatus | null = null

/**
 * One queue for the work that starts or terminates driver processes.
 *
 * A permission probe briefly starts a daemon, and the stray sweep terminates
 * driver processes: run those beside each other and the sweep kills the daemon
 * the probe is reading from, or the probe's daemon outlives a sweep that already
 * listed it. Every operation that touches a driver process body is appended
 * here instead, so the two can never overlap.
 */
let daemonWorkTail: Promise<unknown> = Promise.resolve()

function runDaemonWork<T>(work: () => Promise<T>): Promise<T> {
  const run = daemonWorkTail.then(work, work)
  daemonWorkTail = run.catch(() => undefined)
  return run
}

/** Whether a process id still exists, without signalling it. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Terminate one process, escalating only when the polite signal did not take.
 *
 * The pid comes from a process-table read taken moments earlier, so the process
 * is re-checked before every signal: a pid the system has since handed to
 * another program must never receive this signal.
 */
async function terminateProcess(pid: number): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!processAlive(pid)) return
    try {
      process.kill(pid, signal)
    } catch {
      return
    }
    const deadline = Date.now() + DAEMON_STOP_SIGNAL_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (!processAlive(pid)) return
      await sleep(DAEMON_WAIT_STEP_MS)
    }
  }
  Logger.info('A Cua Driver process would not stop', { pid })
}

/**
 * The driver's daemon-wide authorization modes. `bounded` needs an immutable
 * per-session manifest that CodeInOven never writes, so it is never requested;
 * it is still parsed so a daemon someone else started is recognised as a
 * mismatch rather than as "no mode".
 */
type CuaDaemonPermissionMode = 'standard' | 'bounded' | 'unrestricted'

/**
 * The mode a run needs. `cua-driver status` prints
 * `permission mode: standard (built_in_default)`; the source in parentheses is
 * kept so a refused request can say who decided the mode instead of guessing.
 */
interface CuaDaemonMode {
  mode: CuaDaemonPermissionMode
  source: string
}

/**
 * One `cua-driver status` read: the mode the daemon enforces and the process
 * that owns it.
 *
 * The pid is what makes "the daemon I started" a fact instead of an assumption.
 * Several actors share this daemon (each turn's claim, each computer-use
 * preview, the transient permission probe), so a caller that started one
 * without taking a claim may only stop that same process.
 */
interface CuaDaemonReport {
  mode: CuaDaemonMode | null
  pid: number | null
}

interface CuaDaemonClaim {
  mode: CuaDaemonPermissionMode
  /** The binary that owns the daemon, recorded so a release never rediscovers it. */
  binaryPath: string
}

interface CuaBridgeConfig {
  enabled: boolean
  /**
   * The last verdict the driver gave for the macOS permissions computer use
   * needs. Recorded so a read never has to start a daemon to answer.
   */
  permission?: CuaPermissionStatus
  /** When that verdict was observed, in epoch milliseconds. */
  permissionCheckedAt?: number
}

interface CuaCandidate {
  path: string
  source: CuaInstallationSource
}

/** The subset of `cua-driver check-update --json` that the settings surface uses. */
interface CuaUpdateCheckPayload {
  current_version?: string
  latest_version?: string
  update_available?: boolean
  cache_hit?: boolean
  checked_at?: string
  release_notes_url?: string | null
  install_command?: string | null
  current_channel?: string
  selected_channel?: string
  error?: string | null
}

interface UpdaterOutcome {
  /** False when the process never started, so no installer is running. */
  started: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  /** Bounded tail of the installer's own output, for a failure explanation. */
  tail: string[]
}

/**
 * Discovers and configures the separately installed Cua Driver without copying
 * binaries or persistent harness configuration into a user's repository.
 */
export class CuaBridgeService {
  constructor(private readonly storage: StorageEngine) {}

  /** A second click must join the running update, not start a second installer. */
  private updateInFlight: Promise<CuaBridgeStatus> | null = null

  /**
   * The last milestone this app's own update run published, kept in the main
   * process for the whole run.
   *
   * The renderer that starts an update can be unmounted at any moment (the user
   * leaves the Computer use settings), and a fresh mount cannot replay events it
   * was not subscribed for. Holding the state here lets that mount read what the
   * installer is doing, or what it finished with, instead of showing the update
   * button again while the download is still running.
   */
  private updateState: CuaUpdateProgress | null = null

  /**
   * The bridge's current state for a surface the user opened: a probe when the
   * snapshot is stale, the snapshot otherwise.
   *
   * A settings read is a user action, so it is one of the two places allowed to
   * verify macOS permissions by briefly starting the driver's daemon. Nothing on
   * the turn path may do that: see `statusForTurn`.
   */
  async getStatus(): Promise<CuaBridgeStatus> {
    const cached = statusCache
    if (cached && Date.now() - cached.at < STATUS_CACHE_TTL_MS) return { ...cached.status }
    return this.probeStatusShared(this.shouldVerifyPermissions(await this.loadConfig()))
  }

  /**
   * Whether a read may start the driver to verify the macOS permissions.
   *
   * Starting a daemon to answer a read is the one driver side effect this app must
   * keep rare, so only a verdict that is missing, or old enough that the user may
   * have changed it since, earns one. Even then the caller has to be a surface the
   * user opened: see `statusForTurn`.
   */
  private shouldVerifyPermissions(config: CuaBridgeConfig): boolean {
    if (platformName() !== 'macos') return false
    if (config.permission === undefined) return true
    const checkedAt = config.permissionCheckedAt ?? 0
    return Date.now() - checkedAt > PERMISSION_VERDICT_TTL_MS
  }

  /**
   * The bridge's state on the prompt's critical path, or null when this turn
   * must not be offered computer use.
   *
   * Three rules keep a capability the user may never touch off the chat's
   * timeline:
   *
   * 1. A bridge that was never enabled is answered from the config alone. No
   *    install scan, no driver subprocess, no daemon: the capability they did
   *    not ask for has to cost them nothing.
   * 2. A warm snapshot is served without waiting, even when it has aged out. A
   *    stale read refreshes itself in the background for the next turn instead
   *    of making this one wait for a subprocess.
   * 3. A cold snapshot (the first turn after launch, before the boot warm-up
   *    settles) joins the warm-up probe, which happens once per process.
   */
  async statusForTurn(): Promise<CuaBridgeStatus | null> {
    const config = await this.loadConfig()
    if (!config.enabled) return null
    const cached = statusCache
    if (cached) {
      if (Date.now() - cached.at >= STATUS_CACHE_TTL_MS) this.refreshStatusInBackground()
      return { ...cached.status }
    }
    // A turn never starts a daemon, not even the first one after launch: the boot
    // warm-up owns establishing the verdict, and it is already on its way.
    try {
      return await this.probeStatusShared(false)
    } catch (error) {
      Logger.dev('Cua bridge status could not be read for this turn:', error)
      return null
    }
  }

  /**
   * Probe the bridge once while the app boots.
   *
   * Every turn reads the snapshot, so paying for the only probe that may verify
   * macOS permissions by starting the driver's daemon here is what keeps the
   * prompt path free of install scans and subprocess spawns. A bridge the user
   * never enabled is not probed at all.
   */
  async warmStatus(): Promise<void> {
    const config = await this.loadConfig()
    if (!config.enabled || statusCache !== null) return
    // A fresh verdict is trusted: permissions change only by the user's own hand,
    // and verifying them needs a daemon. Only a launch with nothing on record (the
    // first one after this change) verifies, once.
    const allowDaemonStart = this.shouldVerifyPermissions(config)
    await this.probeStatusShared(allowDaemonStart).catch((error: unknown) => {
      Logger.dev('Cua bridge warm-up probe failed:', error)
    })
  }

  /** Refresh a stale snapshot without a daemon, and without making anyone wait. */
  private refreshStatusInBackground(): void {
    if (statusInFlight.size > 0) return
    void this.probeStatusShared(false).catch((error: unknown) => {
      Logger.dev('Cua bridge status refresh failed:', error)
    })
  }

  private async probeStatusShared(allowDaemonStart: boolean): Promise<CuaBridgeStatus> {
    const inFlight = statusInFlight.get(allowDaemonStart)
    if (inFlight) return { ...(await inFlight) }
    // A read that may not start a daemon can always join the one that may, instead
    // of racing it to write the snapshot.
    if (!allowDaemonStart) {
      const stronger = statusInFlight.get(true)
      if (stronger) return { ...(await stronger) }
    }
    const probe = this.probeStatus(allowDaemonStart)
    statusInFlight.set(allowDaemonStart, probe)
    try {
      const status = await probe
      statusCache = { at: Date.now(), status }
      return { ...status }
    } finally {
      statusInFlight.delete(allowDaemonStart)
    }
  }

  /** Drop the cached probe after anything that can change what it reports. */
  private invalidateStatus(): void {
    statusCache = null
  }

  private async probeStatus(allowDaemonStart: boolean): Promise<CuaBridgeStatus> {
    const config = await this.loadConfig()
    const platform = platformName()
    const { installations, selected } = await this.selectedInstallation()
    if (!selected) {
      return this.baseStatus(config.enabled, platform, {
        installed: false,
        compatible: false,
        ready: false,
        mcpAvailable: false,
        daemonRunning: false,
        installations,
        permissionStatus: platform === 'macos' ? 'unknown' : 'not_required',
        detail: 'Cua Driver was not found in a supported install location.'
      })
    }

    const binaryPath = selected.realPath
    try {
      const version = selected.version
      const compatible = selected.compatible
      const permissionStatus = await this.permissionStatus(binaryPath, platform, allowDaemonStart)
      const [mcpAvailable, daemonRunning] = await Promise.all([
        this.hasMcpSurface(binaryPath),
        this.daemonRunning(binaryPath)
      ])
      const platformReady =
        platform === 'macos' ? selected.appBundle && permissionStatus === 'granted' : daemonRunning
      const ready = compatible && mcpAvailable && platformReady
      return this.baseStatus(config.enabled, platform, {
        installed: true,
        compatible,
        ready,
        mcpAvailable,
        daemonRunning,
        permissionStatus,
        binaryPath,
        installations,
        updateCommand: updateCommand(selected, platform),
        ...(version ? { version } : {}),
        ...(!version
          ? { detail: 'Cua Driver did not report a semantic version.' }
          : !compatible
            ? {
                detail: `CodeInOven is using ${selected.path} (${version}), which is older than the supported ${CUA_MINIMUM_VERSION} contract.`
              }
            : platform === 'macos' && !selected.appBundle
              ? {
                  detail:
                    'A standalone Cua binary is installed, but macOS computer use requires the signed CuaDriver.app in /Applications.'
                }
              : !mcpAvailable
                ? { detail: 'Cua Driver is installed, but its MCP tool surface is unavailable.' }
                : permissionStatus === 'missing'
                  ? { detail: 'Cua Driver still needs the required macOS permissions.' }
                  : platform === 'macos' && permissionStatus !== 'granted'
                    ? {
                        detail:
                          'Cua Driver permissions could not be verified. Start the Cua Driver daemon (cua-driver serve), then refresh.'
                      }
                    : platform !== 'macos' && !daemonRunning
                      ? {
                          detail:
                            'Start cua-driver serve in the interactive desktop session, then refresh.'
                        }
                      : {})
      })
    } catch (error) {
      return this.baseStatus(config.enabled, platform, {
        installed: true,
        compatible: false,
        ready: false,
        mcpAvailable: false,
        daemonRunning: false,
        installations,
        permissionStatus: platform === 'macos' ? 'unknown' : 'not_required',
        binaryPath,
        updateCommand: updateCommand(selected, platform),
        detail: error instanceof Error ? error.message : 'Cua Driver could not be inspected.'
      })
    }
  }

  async setEnabled(enabled: boolean): Promise<CuaBridgeStatus> {
    if (typeof enabled !== 'boolean') throw new TypeError('Cua bridge enabled state is invalid')
    if (enabled) {
      const status = await this.getStatus()
      if (!status.installed) throw new Error('Install Cua Driver before enabling the bridge')
      if (!status.compatible) {
        throw new Error(`Cua Driver ${CUA_SUPPORTED_VERSION_RANGE} is required`)
      }
      if (!status.mcpAvailable) throw new Error('Cua Driver MCP is unavailable')
      if (!status.ready) throw new Error(status.detail ?? 'Cua Driver is not ready')
    }
    // The recorded permission verdict outlives the toggle: it describes the
    // driver, not the preference, and losing it would make the next launch start
    // a daemon just to read it back.
    const config: CuaBridgeConfig = { ...(await this.loadConfig()), enabled }
    await this.storage.write(CONFIG_PATH, config)
    configCache = config
    this.invalidateStatus()
    return this.getStatus()
  }

  /**
   * Ask the installed driver whether Cua published a newer release.
   *
   * Deliberately outside `getStatus()`: every turn resolves this bridge through
   * `resolveUtility()`, so the status read has to stay local and fast. The driver
   * owns the GitHub round trip and caches it for 20 hours, so this runs only when
   * a user opens the Computer use settings.
   *
   * Returns null when no driver is installed: there is nothing to update yet.
   */
  async checkForUpdate(options: { skipCache?: boolean } = {}): Promise<CuaUpdateCheck | null> {
    const { selected } = await this.selectedInstallation()
    if (!selected) return null
    return this.readUpdateCheck(selected.realPath, options.skipCache === true)
  }

  /**
   * Update the installed driver in place, then report the refreshed bridge state.
   *
   * Cua's own updater does the work: it runs the canonical installer, which
   * verifies the release bundle's signature, replaces
   * `/Applications/CuaDriver.app` and the CLI together, and rolls the previous
   * copy back when that verification fails. Milestones stream to `onProgress`
   * because the download is large enough that silence would read as a hang.
   *
   * Success is decided by re-reading the installed version, never by the
   * updater's exit code: the installer stops the driver mid-swap, which also
   * ends the `update --apply` process that is being waited on.
   */
  async applyUpdate(onProgress?: (progress: CuaUpdateProgress) => void): Promise<CuaBridgeStatus> {
    if (this.updateInFlight) return this.updateInFlight
    // Every milestone is mirrored into this service as well as forwarded, so a
    // renderer that mounts after the run started reads the same state it would
    // have streamed live.
    const publish = (progress: CuaUpdateProgress): void => {
      this.updateState = progress
      onProgress?.(progress)
    }
    const run = this.runUpdate(publish).catch((updateError: unknown) => {
      // A failure raised before the installer reported one (no installation to
      // update, for example) still has to be the state the next mount reads.
      if (this.updateState?.state === 'updating') {
        this.updateState = {
          state: 'failed',
          error:
            updateError instanceof Error ? updateError.message : 'Cua Driver could not be updated.'
        }
      }
      throw updateError
    })
    this.updateInFlight = run
    try {
      return await run
    } finally {
      this.updateInFlight = null
      // The installed copy just changed (or failed to change): a cached probe of
      // the old one must never be served to the next turn.
      this.invalidateStatus()
    }
  }

  /**
   * The current, or most recently finished, update run.
   *
   * Read by a renderer that mounts late (the settings page is reopened while the
   * installer runs, or after it has finished) so the update row reflects the
   * real run instead of starting from nothing.
   */
  getUpdateState(): CuaUpdateProgress | null {
    return this.updateState ? { ...this.updateState } : null
  }

  /**
   * Resolve the installations this machine has, and the one CodeInOven drives.
   *
   * Shared by the status read and the update path so both always agree on which
   * copy an action would touch.
   */
  private async selectedInstallation(): Promise<{
    installations: CuaInstallation[]
    selected?: CuaInstallation
  }> {
    const installations = await discoverCuaInstallations()
    const selected = installations.find((installation) => installation.selected)
    return selected ? { installations, selected } : { installations }
  }

  private async runUpdate(
    onProgress?: (progress: CuaUpdateProgress) => void
  ): Promise<CuaBridgeStatus> {
    const { selected } = await this.selectedInstallation()
    if (!selected) throw new Error('Install Cua Driver before updating it')
    const previousVersion = selected.version
    onProgress?.({ state: 'updating', detail: "Starting Cua's installer" })
    const outcome = await runCuaUpdater(selected.realPath, onProgress)
    if (!outcome.started) {
      const reason = outcome.tail.join(' ').trim() || 'Cua Driver could not start its own updater.'
      onProgress?.({ state: 'failed', error: reason })
      throw new Error(reason)
    }
    // A signal death or a timeout is the swap's own side effect, and the installer
    // may still be finishing: watch for the new version for longer there.
    const mayOutliveUpdater = outcome.timedOut || outcome.signal !== null
    const installed = await this.waitForVersionChange(
      previousVersion,
      mayOutliveUpdater ? UPDATE_VERIFY_TIMEOUT_MS : UPDATE_VERIFY_QUICK_MS
    )
    if (!installed && outcome.exitCode !== 0) {
      const reason = outcome.timedOut
        ? "Cua's installer did not finish in time and the installed version did not change."
        : outcome.signal
          ? UPDATER_TERMINATION_SIGNAL_HINT
          : "Cua's installer failed and the installed version did not change."
      const detail = outcome.tail.join('\n')
      Logger.dev('Cua update failed:', outcome.exitCode, outcome.signal, detail)
      onProgress?.({ state: 'failed', error: detail ? `${reason}\n${detail}` : reason })
      throw new Error(detail ? `${reason} ${detail}` : reason)
    }
    // The bundle was replaced, so a cached permission verdict describes an app
    // that no longer exists on disk.
    permissionCache = null
    const status = await this.getStatus()
    onProgress?.({ state: 'installed', version: status.version ?? installed?.version })
    return status
  }

  private async readUpdateCheck(binaryPath: string, skipCache: boolean): Promise<CuaUpdateCheck> {
    const args = ['check-update', '--json', ...(skipCache ? ['--no-cache'] : [])]
    let output: string
    try {
      const { stdout, stderr } = await execFileAsync(binaryPath, args, {
        timeout: UPDATE_CHECK_TIMEOUT_MS,
        maxBuffer: 256_000,
        env: DRIVER_CLI_ENV
      })
      output = `${stdout}\n${stderr}`
    } catch (error) {
      output = childOutput(error)
      if (!output.trim()) {
        throw new Error(
          error instanceof Error && error.message
            ? `Cua Driver could not check for updates: ${error.message}`
            : 'Cua Driver could not check for updates.',
          { cause: error }
        )
      }
    }
    const payload = parseJsonObject(output) as CuaUpdateCheckPayload | null
    if (!payload) {
      throw new Error('Cua Driver did not return a readable release check.')
    }
    if (typeof payload.error === 'string' && payload.error.trim()) {
      throw new Error(`Cua Driver could not check for updates: ${payload.error.trim()}`)
    }
    const currentVersion = stringValue(payload.current_version)
    const latestVersion = stringValue(payload.latest_version)
    if (!currentVersion || !latestVersion) {
      throw new Error('Cua Driver did not report the released versions it compared.')
    }
    const channel = stringValue(payload.selected_channel) ?? stringValue(payload.current_channel)
    const checkedAt = stringValue(payload.checked_at)
    const releaseNotesUrl = stringValue(payload.release_notes_url)
    const installCommand = stringValue(payload.install_command)
    // The driver's verdict is the contract: it is channel-aware and strictly
    // newer-or-not, so a bare mismatch between the two strings must never turn
    // into an offer to install an older release (a retracted one, or a build
    // newer than the channel's published latest).
    const driverVerdict = payload.update_available
    return {
      currentVersion,
      latestVersion,
      // Only a driver that predates the field has no verdict, and then the
      // version pair decides: strictly newer, never merely different.
      updateAvailable:
        typeof driverVerdict === 'boolean'
          ? driverVerdict
          : compareVersions(latestVersion, currentVersion) > 0,
      cached: payload.cache_hit === true,
      ...(channel ? { channel } : {}),
      ...(checkedAt ? { checkedAt } : {}),
      ...(releaseNotesUrl ? { releaseNotesUrl } : {}),
      ...(installCommand ? { installCommand } : {})
    }
  }

  /**
   * Wait until some discovered installation reports a different version, or give
   * up. Polling rather than reading once, because the swap can outlive the
   * updater process this app is waiting on.
   */
  private async waitForVersionChange(
    previousVersion: string | undefined,
    budgetMs: number
  ): Promise<CuaInstallation | undefined> {
    const deadline = Date.now() + budgetMs
    for (;;) {
      const { selected } = await this.selectedInstallation()
      if (selected && selected.version !== previousVersion) return selected
      if (Date.now() >= deadline) return undefined
      await sleep(UPDATE_VERIFY_STEP_MS)
    }
  }

  async resolveUtility(
    harnessId: string,
    permissionLevel: PermissionLevel
  ): Promise<ResolvedUtility | null> {
    const status = await this.statusForTurn()
    if (!status || !status.ready || !status.binaryPath) return null
    const fullAccess = isUnrestrictedLevel(permissionLevel)
    const mcpArgs = await probeLegacyMcpArgs(status.binaryPath, status.version)
    const now = Date.now()
    const binding: HarnessUtilityBinding = {
      harnessId,
      strategy: 'mcp',
      nativeCapability: 'computer_use',
      transportName: 'cua-driver'
    }
    const utility: UtilityDefinitionFor<'mcp'> = {
      id: CUA_UTILITY_ID,
      kind: 'mcp',
      name: 'Cua Computer Use',
      description:
        'Operate desktop applications through the externally installed Cua Driver MCP server.',
      enabled: true,
      activation: 'on_demand',
      scope: { level: 'global' },
      config: {
        transport: 'stdio',
        command: status.binaryPath,
        args: mcpArgs,
        environment: {
          CUA_DRIVER_PERMISSION_MODE: fullAccess ? 'unrestricted' : 'standard',
          ...CUA_DRIVER_OFFLINE_ENV,
          ...(fullAccess
            ? { CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS: 'true' }
            : { CUA_DRIVER_DISABLE_UNRESTRICTED: 'true' })
        }
      },
      credentials: [],
      harnessBindings: [binding],
      appOwned: false,
      createdAt: now,
      updatedAt: now
    }
    return { utility, binding }
  }

  private async loadConfig(): Promise<CuaBridgeConfig> {
    const cached = configCache
    if (cached) return cached
    const value = await this.storage.read<unknown>(CONFIG_PATH)
    const record = isRecord(value) ? value : null
    const permission = record?.['permission']
    const checkedAt = record?.['permissionCheckedAt']
    rememberedPermission =
      permission === 'granted' || permission === 'missing' || permission === 'not_required'
        ? permission
        : null
    configCache = {
      enabled: record?.['enabled'] === true,
      ...(rememberedPermission ? { permission: rememberedPermission } : {}),
      ...(typeof checkedAt === 'number' && Number.isFinite(checkedAt)
        ? { permissionCheckedAt: checkedAt }
        : {})
    }
    return configCache
  }

  private async hasMcpSurface(binaryPath: string): Promise<boolean> {
    try {
      await execFileAsync(binaryPath, ['list-tools'], {
        timeout: 8_000,
        maxBuffer: 1_000_000,
        env: DRIVER_CLI_ENV
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * The driver's macOS permission status, read from the daemon that holds the
   * TCC grants.
   *
   * Only a running daemon's own identity can answer this: with none running the
   * driver reports `daemon_running: false`, so this is 'unknown'. A probe may
   * therefore start a daemon of its own to answer, and the whole safety of that
   * lives in the teardown   see `stopUnownedDaemon`. What it must never do is
   * stop a daemon another actor is using: every turn start, every computer-use
   * preview and this read itself can otherwise land on the same daemon, and
   * stopping one under a live run leaves that run's MCP server proxying to a dead
   * socket, which is a turn of computer-use calls timing out on a driver that
   * answers in milliseconds.
   */
  private async permissionStatus(
    binaryPath: string,
    platform: CuaBridgeStatus['platform'],
    allowDaemonStart: boolean
  ): Promise<CuaPermissionStatus> {
    if (platform !== 'macos') return 'not_required'
    const running = await this.daemonRunning(binaryPath)
    if (running) {
      const status = await this.readPermissionStatus(binaryPath)
      this.rememberPermissionVerdict(status)
      return status
    }
    const cached = permissionCache
    if (cached && Date.now() - cached.at < PERMISSION_CACHE_TTL_MS) return cached.status
    // A read that may not start a daemon answers with the last verdict the driver
    // gave. macOS permissions only change when the user changes them in System
    // Settings, and the settings surface re-verifies them the moment it opens.
    if (!allowDaemonStart) return rememberedPermission ?? 'unknown'
    return runDaemonWork(() => this.probePermissionStatus(binaryPath))
  }

  /**
   * Verify permissions against a daemon started for this read only, and leave no
   * driver process behind.
   *
   * Call only through `runDaemonWork`: it starts and terminates processes.
   */
  private async probePermissionStatus(binaryPath: string): Promise<CuaPermissionStatus> {
    const probe = await this.startDaemonTransiently(binaryPath)
    if (!probe) {
      // A start that never reported still may have launched an instance that is
      // not serving: nothing else is going to reap it.
      await this.reapStrayDriverProcesses(binaryPath)
      return 'unknown'
    }
    try {
      const status = await this.readPermissionStatus(binaryPath)
      permissionCache = { status, at: Date.now() }
      this.rememberPermissionVerdict(status)
      return status
    } finally {
      await this.stopUnownedDaemon(binaryPath, probe)
      await this.reapStrayDriverProcesses(binaryPath)
    }
  }

  /**
   * Record the verdict the driver gave, so no later read needs a daemon.
   *
   * Written through to the config because the interesting case is the process
   * that has not started yet: the next launch answers readiness from disk.
   */
  private rememberPermissionVerdict(status: CuaPermissionStatus): void {
    if (status !== 'granted' && status !== 'missing') return
    if (rememberedPermission === status && configCache?.permission === status) return
    rememberedPermission = status
    const config = configCache
    if (!config) return
    if (config.permission === status) return
    configCache = { ...config, permission: status, permissionCheckedAt: Date.now() }
    void this.storage.write(CONFIG_PATH, configCache).catch((error: unknown) => {
      Logger.dev('Cua Driver permission verdict could not be recorded:', error)
    })
  }

  /**
   * Stop a daemon a transient probe started, and only that one.
   *
   * Two things make a probe's daemon someone else's. A claim means a run now
   * depends on it and owns its lifetime, and every path that runs a driver
   * process claims before it spawns one, so a claim is present from the moment
   * another client could have joined it. A different pid means the daemon was
   * replaced (a claim restarting it in the mode that run needs, or the driver's
   * own relaunch), so this probe no longer owns what is running either way.
   */
  private async stopUnownedDaemon(binaryPath: string, probe: CuaDaemonReport): Promise<void> {
    if (daemonClaims.size > 0) return
    const live = await this.readDaemonReport(binaryPath)
    if (!live || live.pid === null || live.pid !== probe.pid) return
    await this.stopDaemon(binaryPath)
  }

  private async readPermissionStatus(binaryPath: string): Promise<CuaPermissionStatus> {
    try {
      const { stdout, stderr } = await execFileAsync(
        binaryPath,
        ['permissions', 'status', '--json'],
        {
          timeout: 8_000,
          maxBuffer: 256_000,
          env: DRIVER_CLI_ENV
        }
      )
      const payload = parsePermissionJson(`${stdout}\n${stderr}`)
      if (payload !== null) {
        if (payload.daemon_running === false) return 'unknown'
        if (payload.accessibility !== undefined && payload.screen_recording !== undefined) {
          return payload.accessibility && payload.screen_recording ? 'granted' : 'missing'
        }
      }
      return parseTextPermissionStatus(`${stdout}\n${stderr}`)
    } catch {
      return 'unknown'
    }
  }

  /**
   * Start a daemon for a read that must not outlive it, and answer which process
   * it started so the caller can stop exactly that one.
   *
   * `open` is deliberately asked for an existing instance rather than a new one:
   * `-n` starts a *second* instance beside the one already serving, `stop` can
   * only address the process the daemon reports, and those duplicates then sat in
   * the process table for days with nothing owning them.
   */
  private async startDaemonTransiently(binaryPath: string): Promise<CuaDaemonReport | null> {
    const args = cuaDriverOpenArgs(appBundleRoot(binaryPath), ['serve'])
    try {
      await execFileAsync('open', args, { timeout: 8_000, maxBuffer: 128_000 })
    } catch {
      return null
    }
    const deadline = Date.now() + DAEMON_START_TIMEOUT_MS
    while (Date.now() < deadline) {
      const report = await this.readDaemonReport(binaryPath)
      if (report) return report
      await sleep(DAEMON_WAIT_STEP_MS)
    }
    return null
  }

  /**
   * Stop the shared daemon, and see that it is gone.
   *
   * `cua-driver stop` can return with the daemon still up and a client still
   * attached, so the read-back is the only proof that the mode this app asked for
   * has stopped being enforced. What survives the read-back is terminated by pid,
   * and only while the daemon still reports that same pid, so the signal cannot
   * land on a process the system has since handed the number to.
   */
  private async stopDaemon(binaryPath: string): Promise<void> {
    const before = await this.readDaemonReport(binaryPath)
    try {
      await execFileAsync(binaryPath, ['stop'], {
        timeout: 8_000,
        maxBuffer: 128_000,
        env: DRIVER_CLI_ENV
      })
    } catch {
      // A daemon that is already gone makes this a no-op.
    }
    const pid = before?.pid ?? null
    if (pid === null) return
    if (!(await this.daemonStillReports(binaryPath, pid, DAEMON_STOP_TIMEOUT_MS))) return
    // A `stop` that did not take is information, not a failure to push through:
    // the driver refuses while a client is attached, and signalling the daemon
    // then ends that client's control session (the PiP reports it as "daemon
    // control session closed"). Only a daemon with nothing attached at all is
    // signalled, and anything else is reported for the next attempt.
    const sessions = await this.readDaemonSessions(binaryPath)
    if (sessions === null || sessions.total > 0) {
      Logger.info('The Cua Driver daemon was left running, with a client still attached', { pid })
      return
    }
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        process.kill(pid, signal)
      } catch {
        return
      }
      if (!(await this.daemonStillReports(binaryPath, pid, DAEMON_STOP_SIGNAL_TIMEOUT_MS))) return
    }
    Logger.info('The Cua Driver daemon would not stop', { pid, binaryPath })
  }

  /** Whether the daemon still reports that pid once the window has passed. */
  private async daemonStillReports(
    binaryPath: string,
    pid: number,
    milliseconds: number
  ): Promise<boolean> {
    const deadline = Date.now() + milliseconds
    for (;;) {
      const live = await this.readDaemonReport(binaryPath)
      if (!live || live.pid === null || live.pid !== pid) return false
      if (Date.now() >= deadline) return true
      await sleep(DAEMON_WAIT_STEP_MS)
    }
  }

  /**
   * The daemon's authorization mode as the daemon itself reports it, or null
   * when no daemon is running.
   *
   * A read, never a guess: cua-driver answers `permission mode: <mode>
   * (<source>)`, and that answer is the only thing that says which mode the
   * shared daemon will actually enforce.
   */
  private async readDaemonMode(binaryPath: string): Promise<CuaDaemonMode | null> {
    return (await this.readDaemonReport(binaryPath))?.mode ?? null
  }

  /**
   * One `cua-driver status` read, parsed once for both facts it carries: which
   * mode the daemon enforces, and which process is enforcing it.
   */
  private async readDaemonReport(binaryPath: string): Promise<CuaDaemonReport | null> {
    try {
      const { stdout, stderr } = await execFileAsync(binaryPath, ['status'], {
        timeout: 8_000,
        maxBuffer: 256_000,
        env: DRIVER_CLI_ENV
      })
      return parseDaemonReport(`${stdout}\n${stderr}`)
    } catch {
      return null
    }
  }

  /**
   * Make the shared daemon match the tier of a computer-use run that is about
   * to start, and record that the run owns that mode.
   *
   * The mode cannot be negotiated per client: the daemon reads it once at
   * startup, so a second client asking for something else is ignored. Without
   * this, a `full_access` run leaves an approval-free daemon serving later
   * `auto_review` threads, and an `auto_review` client that happens to start the
   * daemon silently downgrades a `full_access` run.
   *
   * Throws instead of degrading when another live run owns a different mode: a
   * restart would end that run's sessions, and running under the wrong mode is
   * the silent failure this exists to prevent.
   */
  async claimDaemonMode(permissionLevel: PermissionLevel, ownerKey: string): Promise<void> {
    const required = daemonModeForPermission(permissionLevel)
    const conflicting = [...daemonClaims.entries()].find(
      ([owner, claim]) => owner !== ownerKey && claim.mode !== required
    )
    if (conflicting) {
      throw new Error(
        `The Cua Driver daemon is running in ${conflicting[1].mode} mode for another computer-use run, ` +
          `and its authorization mode cannot change until that run ends. This run needs ${required} mode.`
      )
    }
    const { selected } = await this.selectedInstallation()
    if (!selected) throw new Error('Cua Driver was not found in a supported install location')
    const binaryPath = selected.realPath
    // A stray instance of the same bundle answers `open` before the launch this
    // run asks for ever starts, so the daemon would come up in whatever mode the
    // leftover had. Sweep before claiming: this run has no claim yet.
    await runDaemonWork(() => this.reapStrayDriverProcesses(binaryPath))
    daemonClaims.set(ownerKey, { mode: required, binaryPath })
    Logger.dev('Cua Driver daemon claim taken', {
      owner: ownerKey,
      mode: required,
      claims: daemonClaims.size
    })
    try {
      const live = await this.readDaemonMode(binaryPath)
      if (live?.mode === required) return
      // `status` answering without a readable mode means a daemon is up that this
      // app cannot read, not that none is running. Spawning a second one leaves
      // the unreadable daemon behind as a stray nothing owns.
      if (!live && (await this.daemonRunning(binaryPath))) {
        throw new Error(
          'A Cua Driver daemon is running, but its permission mode could not be read. ' +
            'Run `cua-driver stop` and try again.'
        )
      }
      // Only macOS has an app bundle to launch the daemon in, and on Windows and
      // Linux the daemon belongs to the interactive desktop session rather than
      // to this app, so a wrong mode there is reported instead of replaced.
      if (platformName() !== 'macos') {
        const current = live ? `${live.mode} mode` : 'no mode at all'
        throw new Error(
          `The Cua Driver daemon is running in ${current}, and this run needs ${required} mode. ` +
            `Restart it with \`cua-driver serve --permission-mode ${required}${modeArgs(required)
              .map((flag) => ` ${flag}`)
              .join('')}\` and try again.`
        )
      }
      // A daemon someone else started with the wrong mode is replaced rather than
      // adopted: every run this app starts has to run at the tier the user chose.
      await this.stopDaemon(binaryPath)
      await this.startDaemon(binaryPath, required)
    } catch (error) {
      // A start that failed after the daemon actually came up must not leave it
      // running: with the claim gone, nothing would ever stop it.
      await this.abandonDaemon(binaryPath, required)
      daemonClaims.delete(ownerKey)
      throw error
    }
  }

  /**
   * Drop one run's claim, and stop a daemon that is still running unrestricted
   * once nothing needs it.
   *
   * A standard daemon is left alone: it is the driver's own default, and keeping
   * it up costs the next run nothing. An unrestricted one is not, because it
   * disables every runtime approval prompt for as long as it lives.
   */
  async releaseDaemonClaim(ownerKey: string): Promise<void> {
    const claim = daemonClaims.get(ownerKey)
    if (!claim) return
    daemonClaims.delete(ownerKey)
    Logger.dev('Cua Driver daemon claim released', {
      owner: ownerKey,
      mode: claim.mode,
      claims: daemonClaims.size
    })
    if (daemonClaims.size > 0 || claim.mode === 'standard') return
    const live = await this.readDaemonMode(claim.binaryPath)
    if (!live || live.mode === 'standard') return
    await this.stopDaemon(claim.binaryPath)
  }

  /**
   * Stop an unrestricted daemon that outlived the process which asked for its
   * tier.
   *
   * Claims live in memory, so a quit, a crash or a `kill -9` abandons them and the
   * daemon stays up in the one mode that disables every approval prompt. Startup
   * is the moment to correct that: no claim of this process can exist yet, so an
   * unrestricted daemon with no live session is one nobody asked for. A standard
   * daemon is the driver's own default and is left alone, exactly as
   * `releaseDaemonClaim` leaves it.
   */
  async reapAbandonedDaemon(): Promise<void> {
    if (platformName() !== 'macos') return
    if (daemonClaims.size > 0) return
    const { selected } = await this.selectedInstallation()
    if (!selected) return
    const binaryPath = selected.realPath
    await runDaemonWork(async () => {
      const live = await this.readDaemonReport(binaryPath)
      // Only a daemon whose mode was actually read as unrestricted is reaped: a
      // standard, bounded or unreadable one may belong to someone else.
      if (live && live.pid !== null && live.mode?.mode === 'unrestricted') {
        // Another CodeInOven instance may be mid-run against this daemon, and its
        // sessions are the only evidence either process has. This read's own
        // session is discounted, or the reap could never fire.
        const sessions = await this.readDaemonSessions(binaryPath)
        if (sessions !== null && sessions.attributed === 0 && daemonClaims.size === 0) {
          Logger.info('Stopping a Cua Driver daemon left over from an earlier run', {
            pid: live.pid,
            mode: live.mode.mode,
            source: live.mode.source
          })
          await this.stopDaemon(binaryPath)
        }
      }
      // Whatever the report says, duplicates from an earlier launch are still in
      // the process table and only a sweep can see them.
      await this.reapStrayDriverProcesses(binaryPath)
    })
  }

  /**
   * Terminate driver processes nothing owns.
   *
   * `cua-driver stop` can only address the process the daemon reports, so an
   * instance that never became the shared daemon survives every later stop and
   * sits in the process table for days: three of them were found on this machine
   * while chasing dispatch latency, all parented to launchd. The process table is
   * the only place they are visible, so the sweep compares it against the paths
   * the driver is installed at.
   *
   * Call only through `runDaemonWork`: it terminates processes.
   */
  private async reapStrayDriverProcesses(binaryPath: string): Promise<void> {
    // A run owns the daemon and its lifetime; nothing else may end one.
    if (daemonClaims.size > 0) return
    const live = await this.readDaemonReport(binaryPath)
    if (live && live.pid !== null) {
      // Something is serving. Anyone attached to it is a run this app cannot
      // account for, and ending it would end their control session.
      const sessions = await this.readDaemonSessions(binaryPath)
      if (sessions === null || sessions.total > 0) return
    }
    const strays = (await this.driverProcessIds(binaryPath)).filter(
      (pid) => pid !== live?.pid && pid !== process.pid
    )
    if (strays.length === 0) return
    Logger.info('Stopping Cua Driver processes nothing is using', { pids: strays, binaryPath })
    for (const pid of strays) await terminateProcess(pid)
  }

  /**
   * Every live daemon process for this driver, read from the process table.
   *
   * Identity is the executable path, not the program name: the driver is reachable
   * through the app bundle, a symlink in `~/.local/bin` and possibly a PATH
   * directory, and all of those are the same binary. The MCP proxy
   * (`cua-driver mcp`) shares that path but is a client of the daemon, so only a
   * `serve` invocation counts.
   */
  private async driverProcessIds(binaryPath: string): Promise<number[]> {
    const { installations } = await this.selectedInstallation()
    const executablePaths = new Set<string>([binaryPath])
    for (const installation of installations) {
      executablePaths.add(installation.path)
      executablePaths.add(installation.realPath)
      for (const alias of installation.aliases) executablePaths.add(alias)
    }
    let listing: string
    try {
      const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,command='], {
        timeout: 8_000,
        maxBuffer: 8_000_000
      })
      listing = stdout
    } catch (error) {
      Logger.dev('The process table could not be read:', error)
      return []
    }
    const pids: number[] = []
    for (const line of listing.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const separator = trimmed.indexOf(' ')
      if (separator <= 0) continue
      const pid = Number.parseInt(trimmed.slice(0, separator), 10)
      if (!Number.isFinite(pid) || pid === process.pid) continue
      const [executable, ...args] = trimmed.slice(separator + 1).split(/\s+/)
      if (!executable || !args.includes('serve')) continue
      if (!executablePaths.has(executable)) continue
      pids.push(pid)
    }
    return pids
  }

  /**
   * The daemon's own session list, or null when the answer could not be read.
   * Every caller treats null as "someone is using it".
   */
  private async readDaemonSessions(
    binaryPath: string
  ): Promise<{ total: number; attributed: number } | null> {
    try {
      const { stdout } = await execFileAsync(binaryPath, ['sessions', '--json'], {
        timeout: 8_000,
        maxBuffer: 256_000,
        env: DRIVER_CLI_ENV
      })
      return parseDaemonSessions(stdout)
    } catch {
      return null
    }
  }

  /**
   * Stop a daemon this app started for a run that then failed, when leaving it
   * up would keep a mode nobody asked for. A standard daemon is the driver's own
   * default and is left alone.
   */
  private async abandonDaemon(binaryPath: string, mode: CuaDaemonPermissionMode): Promise<void> {
    if (mode === 'standard') return
    const live = await this.readDaemonMode(binaryPath)
    if (!live || live.mode === 'standard') return
    await this.stopDaemon(binaryPath)
  }

  /**
   * Start the shared daemon in one exact mode and verify what it adopted.
   *
   * The requested mode is not proof: a managed policy can disable unrestricted
   * mode outright, and the daemon then reports the mode it settled on. Comparing
   * the two is what turns that into a failure the run can report instead of a
   * permission tier the user never chose.
   */
  private async startDaemon(binaryPath: string, mode: CuaDaemonPermissionMode): Promise<void> {
    const serveArgs = ['serve', '--permission-mode', mode, ...modeArgs(mode)]
    const args = cuaDriverOpenArgs(appBundleRoot(binaryPath), serveArgs)
    try {
      await execFileAsync('open', args, { timeout: 8_000, maxBuffer: 128_000 })
    } catch (error) {
      throw new Error('The Cua Driver daemon could not be started', { cause: error })
    }
    const deadline = Date.now() + DAEMON_START_TIMEOUT_MS
    for (;;) {
      const live = await this.readDaemonMode(binaryPath)
      if (live) {
        if (live.mode === mode) return
        throw new Error(
          `The Cua Driver daemon started in ${live.mode} mode (${live.source}) instead of ${mode} mode.`
        )
      }
      if (Date.now() >= deadline) {
        throw new Error(`The Cua Driver daemon did not start in ${mode} mode`)
      }
      await sleep(DAEMON_WAIT_STEP_MS)
    }
  }

  private async daemonRunning(binaryPath: string): Promise<boolean> {
    try {
      await execFileAsync(binaryPath, ['status'], {
        timeout: 8_000,
        maxBuffer: 256_000,
        env: DRIVER_CLI_ENV
      })
      return true
    } catch {
      return false
    }
  }

  private baseStatus(
    enabled: boolean,
    platform: CuaBridgeStatus['platform'],
    status: Omit<
      CuaBridgeStatus,
      | 'enabled'
      | 'targetVersion'
      | 'supportedVersionRange'
      | 'platform'
      | 'architecture'
      | 'downloadLabel'
      | 'downloadName'
      | 'installUrl'
      | 'documentationUrl'
      | 'updateUrl'
      | 'permissionsUrl'
      | 'repositoryUrl'
    >
  ): CuaBridgeStatus {
    const architecture = architectureName()
    const download = downloadFor(platform, architecture)
    return {
      enabled,
      targetVersion: CUA_TARGET_VERSION,
      supportedVersionRange: CUA_SUPPORTED_VERSION_RANGE,
      platform,
      architecture,
      downloadLabel: download.label,
      ...(download.name ? { downloadName: download.name } : {}),
      installUrl: download.url,
      documentationUrl: CUA_DOCUMENTATION_URL,
      updateUrl: CUA_UPDATE_URL,
      permissionsUrl: CUA_PERMISSIONS_URL,
      repositoryUrl: CUA_REPOSITORY_URL,
      ...status
    }
  }
}

async function discoverCuaInstallations(): Promise<CuaInstallation[]> {
  const executable = process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
  const pathCandidates = (process.env['PATH'] ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((directory): CuaCandidate => ({
      path: join(directory, executable),
      source: installationSource(join(directory, executable))
    }))
  const candidates: CuaCandidate[] = [
    ...(process.env['CUA_DRIVER_PATH']
      ? [{ path: process.env['CUA_DRIVER_PATH'], source: 'environment' as const }]
      : []),
    { path: join(homedir(), '.local', 'bin', executable), source: 'canonical' },
    ...(process.platform === 'darwin'
      ? [
          {
            path: '/Applications/CuaDriver.app/Contents/MacOS/cua-driver',
            source: 'application' as const
          },
          { path: '/opt/homebrew/bin/cua-driver', source: 'homebrew' as const },
          { path: '/usr/local/bin/cua-driver', source: 'path' as const }
        ]
      : []),
    ...pathCandidates
  ]
  const accessible: Array<CuaCandidate & { realPath: string }> = []
  const seenPaths = new Set<string>()
  for (const candidate of candidates) {
    if (seenPaths.has(candidate.path)) continue
    seenPaths.add(candidate.path)
    try {
      await access(candidate.path, constants.X_OK)
      accessible.push({ ...candidate, realPath: await realpath(candidate.path) })
    } catch {
      // Try the next documented or PATH-derived location.
    }
  }

  const groups = new Map<string, Array<CuaCandidate & { realPath: string }>>()
  for (const candidate of accessible) {
    const group = groups.get(candidate.realPath) ?? []
    group.push(candidate)
    groups.set(candidate.realPath, group)
  }
  const installations = await Promise.all(
    [...groups.entries()].map(async ([resolvedPath, group]): Promise<CuaInstallation> => {
      const aliases = [...new Set(group.map(({ path }) => path))]
      const source = groupSource(group, resolvedPath)
      const preferredPath =
        group.find((candidate) => candidate.source === source)?.path ?? aliases[0] ?? resolvedPath
      const version = await binaryVersion(resolvedPath)
      return {
        path: preferredPath,
        realPath: resolvedPath,
        aliases,
        source,
        ...(version ? { version } : {}),
        compatible: version !== undefined && isCompatibleVersion(version),
        appBundle: isAppBundlePath(resolvedPath),
        selected: false
      }
    })
  )
  const explicit = installations.find((installation) =>
    installation.aliases.includes(process.env['CUA_DRIVER_PATH'] ?? '')
  )
  const selected = explicit ?? [...installations].sort(compareInstallations)[0]
  return installations
    .map((installation) => ({
      ...installation,
      selected: installation.realPath === selected?.realPath
    }))
    .sort((left, right) => Number(right.selected) - Number(left.selected))
}

async function binaryVersion(binaryPath: string): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: 8_000,
      maxBuffer: 128_000,
      env: DRIVER_CLI_ENV
    })
    return parseVersion(`${stdout}\n${stderr}`)
  } catch {
    return undefined
  }
}

function groupSource(
  candidates: Array<CuaCandidate & { realPath: string }>,
  resolvedPath: string
): CuaInstallationSource {
  if (candidates.some(({ source }) => source === 'environment')) return 'environment'
  if (isAppBundlePath(resolvedPath)) return 'application'
  if (installationSource(resolvedPath) === 'homebrew') return 'homebrew'
  if (candidates.some(({ source }) => source === 'canonical')) return 'canonical'
  return 'path'
}

function installationSource(value: string): CuaInstallationSource {
  if (
    value.startsWith('/opt/homebrew/') ||
    value.includes('/Homebrew/') ||
    value.includes('/Cellar/')
  ) {
    return 'homebrew'
  }
  return 'path'
}

function isAppBundlePath(value: string): boolean {
  return value.includes('/CuaDriver.app/Contents/MacOS/')
}

function compareInstallations(left: CuaInstallation, right: CuaInstallation): number {
  const leftScore = installationScore(left)
  const rightScore = installationScore(right)
  if (leftScore !== rightScore) return rightScore - leftScore
  return compareVersions(right.version, left.version)
}

function installationScore(installation: CuaInstallation): number {
  if (process.platform === 'darwin' && installation.compatible && installation.appBundle) return 4
  if (installation.compatible) return 3
  if (process.platform === 'darwin' && installation.appBundle) return 2
  return 1
}

function compareVersions(left?: string, right?: string): number {
  const leftParts = semanticVersionParts(left)
  const rightParts = semanticVersionParts(right)
  for (let index = 0; index < 3; index += 1) {
    const difference = leftParts[index] - rightParts[index]
    if (difference !== 0) return difference
  }
  return 0
}

function semanticVersionParts(value?: string): [number, number, number] {
  const match = value?.match(/^(\d+)\.(\d+)\.(\d+)/u)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0]
}

function parseVersion(value: string): string | undefined {
  return value.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/u)?.[1]
}

/**
 * Whether this driver release is one CodeInOven can drive.
 *
 * A floor rather than a pinned minor: the verbs and MCP tools this app depends
 * on have been stable across every release since 0.17.0, and the MCP surface is
 * probed at runtime, so refusing a newer driver only stranded the user on the
 * version they already had.
 */
function isCompatibleVersion(value: string): boolean {
  return compareVersions(value, CUA_MINIMUM_VERSION) >= 0
}

/**
 * The daemon's session list, as two counts, or null when it could not be read.
 *
 * `total` counts every session still in `active`. `attributed` excludes the session
 * a CLI invocation creates for itself, which is what every read of this kind is,
 * so it is not another actor using the daemon.
 *
 * Both are needed because the two callers are asking different questions. A reap
 * deciding whether anything else wants the daemon discounts its own read, or it
 * could never fire at all. A signal deciding whether the process can be killed has
 * to count everything, including this read.
 */
function parseDaemonSessions(output: string): { total: number; attributed: number } | null {
  const start = output.indexOf('{')
  if (start < 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(output.slice(start))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const sessions = (parsed as { sessions?: unknown }).sessions
  if (!Array.isArray(sessions)) return null
  let total = 0
  let attributed = 0
  for (const entry of sessions) {
    if (typeof entry !== 'object' || entry === null) continue
    const session = entry as { state?: unknown; implicit?: unknown }
    if (session.state !== 'active') continue
    total += 1
    if (session.implicit !== true) attributed += 1
  }
  return { total, attributed }
}

function platformName(): CuaBridgeStatus['platform'] {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'linux') return 'linux'
  return 'unsupported'
}

function architectureName(): CuaBridgeStatus['architecture'] {
  if (process.arch === 'arm64') return 'arm64'
  if (process.arch === 'x64') return 'x64'
  return 'unsupported'
}

function downloadFor(
  platform: CuaBridgeStatus['platform'],
  architecture: CuaBridgeStatus['architecture']
): { url: string; label: string; name?: string } {
  const architectureLabel = architecture === 'arm64' ? 'ARM64' : 'x64'
  const assetArchitecture = architecture === 'arm64' ? 'arm64' : 'x86_64'
  if (architecture === 'unsupported' || platform === 'unsupported') {
    return { url: CUA_RELEASE_URL, label: 'View supported downloads' }
  }
  if (platform === 'macos') {
    const name = `cua-driver-rs-${CUA_TARGET_VERSION}-darwin-${assetArchitecture}.tar.gz`
    return {
      url: `${CUA_RELEASE_BASE_URL}/${name}`,
      label: `Download Cua ${CUA_TARGET_VERSION} for macOS (${architectureLabel})`,
      name
    }
  }
  if (platform === 'windows') {
    const name = `cua-driver-rs-${CUA_TARGET_VERSION}-windows-${assetArchitecture}.zip`
    return {
      url: `${CUA_RELEASE_BASE_URL}/${name}`,
      label: `Download Cua ${CUA_TARGET_VERSION} for Windows (${architectureLabel})`,
      name
    }
  }
  const name = `cua-driver-rs-${CUA_TARGET_VERSION}-linux-${assetArchitecture}.tar.gz`
  return {
    url: `${CUA_RELEASE_BASE_URL}/${name}`,
    label: `Download Cua ${CUA_TARGET_VERSION} for Linux (${architectureLabel})`,
    name
  }
}

function updateCommand(
  installation: CuaInstallation,
  platform: CuaBridgeStatus['platform']
): string {
  if (platform === 'windows') {
    return `& "${installation.realPath.replaceAll('"', '`"')}" update --apply`
  }
  return `'${installation.realPath.replaceAll("'", "'\\''")}' update --apply`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A non-empty trimmed string, or undefined for anything else the CLI may emit. */
function stringValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

/**
 * The JSON object a driver subcommand printed, ignoring any prose around it.
 *
 * Cua's CLI writes human hints to the same streams as the payload, so the
 * prefix before the first brace is never part of the answer.
 */
function parseJsonObject(output: string): Record<string, unknown> | null {
  const start = output.indexOf('{')
  if (start < 0) return null
  try {
    const value = JSON.parse(output.slice(start)) as unknown
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** Whatever a failed `execFile` managed to capture before it rejected. */
function childOutput(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const record = error as { stdout?: unknown; stderr?: unknown }
  const stdout = typeof record.stdout === 'string' ? record.stdout : ''
  const stderr = typeof record.stderr === 'string' ? record.stderr : ''
  return `${stdout}\n${stderr}`
}

/**
 * Run Cua's updater and stream its milestone lines.
 *
 * `spawn` rather than `execFile` because the install takes minutes and the user
 * needs to see it moving. Only the latest milestone is forwarded, at a bounded
 * rate, and only the tail is retained for a failure explanation.
 */
function runCuaUpdater(
  binaryPath: string,
  onProgress?: (progress: CuaUpdateProgress) => void
): Promise<UpdaterOutcome> {
  return new Promise((resolve) => {
    const child = spawn(binaryPath, ['update', '--apply'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: DRIVER_CLI_ENV
    })
    const tail: string[] = []
    const partials = new Map<string, string>()
    let started = false
    let lastEmittedAt = 0
    let lastEmitted = ''
    let timedOut = false

    const record = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      // Lines arrive split across chunks, so each stream keeps its remainder
      // instead of turning one milestone into two halves.
      const lines = `${partials.get(stream) ?? ''}${chunk.toString()}`.split('\n')
      partials.set(stream, lines.pop() ?? '')
      for (const line of lines) {
        const detail = installerMilestone(line)
        if (!detail) continue
        if (tail.at(-1) !== detail) {
          tail.push(detail)
          if (tail.length > UPDATE_OUTPUT_TAIL_LINES) tail.shift()
        }
        const now = Date.now()
        if (now - lastEmittedAt < UPDATE_PROGRESS_INTERVAL_MS || detail === lastEmitted) continue
        lastEmittedAt = now
        lastEmitted = detail
        onProgress?.({ state: 'updating', detail })
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => record('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => record('stderr', chunk))
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 5_000).unref()
    }, UPDATE_APPLY_TIMEOUT_MS)
    timer.unref()

    child.once('error', (error) => {
      clearTimeout(timer)
      resolve({
        started: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        tail: [error.message]
      })
    })
    child.once('spawn', () => {
      started = true
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ started, exitCode: code, signal, timedOut, tail })
    })
  })
}

/**
 * One displayable installer milestone, or undefined for noise.
 *
 * Cua's installer prefixes its own steps with `==>`, so those lines are the
 * milestones a user can follow. Anything that is only punctuation is dropped.
 */
function installerMilestone(line: string): string | undefined {
  const trimmed = line.trim()
  const milestone = trimmed.startsWith('==>') ? trimmed.slice(3).trim() : trimmed
  if (!milestone || /^[\s.:#=*_-]+$/u.test(milestone)) return undefined
  return milestone.length > 240 ? `${milestone.slice(0, 237)}...` : milestone
}

interface PermissionStatusJson {
  daemon_running?: boolean
  accessibility?: boolean
  screen_recording?: boolean
}

function parsePermissionJson(output: string): PermissionStatusJson | null {
  const value = parseJsonObject(output)
  if (!value) return null
  const payload: PermissionStatusJson = {}
  if (typeof value['daemon_running'] === 'boolean') {
    payload.daemon_running = value['daemon_running']
  }
  if (typeof value['accessibility'] === 'boolean') {
    payload.accessibility = value['accessibility']
  }
  if (typeof value['screen_recording'] === 'boolean') {
    payload.screen_recording = value['screen_recording']
  }
  return payload
}

function parseTextPermissionStatus(output: string): CuaPermissionStatus {
  const lower = output.toLocaleLowerCase()
  const accessibilityGranted = /accessibility[^\n]*(granted|✅)/u.test(lower)
  const screenRecordingGranted = /screen recording[^\n]*(granted|✅)/u.test(lower)
  if (accessibilityGranted && screenRecordingGranted) return 'granted'
  if (/(denied|not granted|missing|❌)/u.test(lower)) return 'missing'
  return 'unknown'
}

/**
 * The daemon-specific wording. `daemon transport error forwarding <tool>` is what
 * the MCP server answers when it cannot reach the daemon, and the socket path is
 * named in the same breath.
 */
const CUA_DAEMON_TRANSPORT_FAILURE_PATTERN = /daemon transport error|cua-driver\.sock/iu
/**
 * The generic I/O renderings the driver can produce for a lost socket (a connect
 * that finds no socket file, a write that hits a closed pipe, a response that was
 * cut off mid-line). Deliberately not enough on their own: the driver uses the
 * same wording for unrelated files and streams, so they only count next to a
 * daemon reference.
 */
const CUA_SOCKET_FAILURE_PATTERN =
  /os error (?:2|32|61)\b|connection refused|broken pipe|EOF while parsing/iu
const CUA_DAEMON_CONTEXT_PATTERN = /cua[\s-]?driver|daemon|\.sock/iu

/**
 * Whether a driver failure means the MCP server lost its connection to the
 * shared Cua daemon.
 *
 * That server owns one connection to the daemon and never re-establishes it, so
 * a daemon that dies mid-run (a crash, a driver update, a quit from the menu
 * bar) leaves it answering transport errors for the rest of its life. Measured
 * against cua-driver 0.17.0: the connected server keeps failing after
 * `cua-driver stop` while a freshly spawned one starts a new daemon and works.
 * Callers use this to drop a connection they cached instead of reusing one that
 * can never work again.
 */
export function isCuaDaemonTransportFailure(message: string): boolean {
  if (CUA_DAEMON_TRANSPORT_FAILURE_PATTERN.test(message)) return true
  return CUA_DAEMON_CONTEXT_PATTERN.test(message) && CUA_SOCKET_FAILURE_PATTERN.test(message)
}

/** The daemon mode one permission tier requires. */
function daemonModeForPermission(permissionLevel: PermissionLevel): CuaDaemonPermissionMode {
  return isUnrestrictedLevel(permissionLevel) ? 'unrestricted' : 'standard'
}

/**
 * The extra `cua-driver serve` flags one mode needs. Unrestricted mode is only
 * granted when the launch acknowledges its risk in the same breath.
 */
function modeArgs(mode: CuaDaemonPermissionMode): string[] {
  return mode === 'unrestricted' ? ['--dangerously-bypass-approvals'] : []
}

/**
 * Parse a `cua-driver status` report into the two facts this service decides on.
 *
 * Exported for the same reason `isCuaDaemonTransportFailure` is: the reading it
 * performs is what keeps two runs from disagreeing about who owns the shared
 * daemon, so it is verified directly rather than only through a live driver.
 */
export function parseDaemonReport(output: string): CuaDaemonReport {
  return { mode: parseDaemonMode(output), pid: parseDaemonPid(output) }
}

/**
 * Parse `permission mode: <mode> (<source>)` out of a `cua-driver status`
 * report. Null when the report carries no mode, which is also what a stopped
 * daemon's error output looks like.
 */
function parseDaemonMode(output: string): CuaDaemonMode | null {
  const match = /permission mode:\s*([a-z_]+)\s*\(([^)]*)\)/u.exec(output)
  const mode = match?.[1]
  if (mode !== 'standard' && mode !== 'bounded' && mode !== 'unrestricted') return null
  return { mode, source: match?.[2]?.trim() || 'unreported' }
}

/**
 * Parse `pid: <n>` out of a `cua-driver status` report, or null when the report
 * names no process (a stopped daemon's output is exactly this case).
 */
function parseDaemonPid(output: string): number | null {
  const match = /^\s*pid:\s*(\d+)\s*$/mu.exec(output)
  const pid = match ? Number(match[1]) : Number.NaN
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

function appBundleRoot(binaryPath: string): string | null {
  const marker = '/Contents/MacOS/'
  const index = binaryPath.indexOf(marker)
  return index < 0 ? null : binaryPath.slice(0, index)
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
