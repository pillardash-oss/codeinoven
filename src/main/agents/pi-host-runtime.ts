/**
 * The app's CIO Pi hosts, owned by main.
 *
 * The supervisor stays lazy: nothing starts until the first session asks for it,
 * and a host stops itself when the last session on it goes away. Every live host
 * is registered with the app's service registry while it runs, one row per
 * process, so the task manager lists a real process per host (pid, CPU and
 * memory) instead of a row per thread, and main can stop one of them.
 */
import { PiHostSupervisor } from './pi-host-supervisor'
import { spawnPiHost } from './pi-host-launcher'
import { HostCpuSampler } from './host-cpu-sampler'
import { resourcePressure } from '../system/resource-pressure'
import { appServiceRegistry } from '../system/app-service-registry'
import { Logger } from '../system/logger'

let supervisor: PiHostSupervisor | null = null
let unsubscribeHosts: (() => void) | null = null
/**
 * Per-host CPU, the reading that decides whether new work needs another host.
 *
 * It lives here rather than in the supervisor because it is a timer over the
 * app's process metrics, and a timer is armed and disarmed by whoever knows
 * whether there is anything to answer for (see {@link syncHostServices}).
 */
const hostCpu = new HostCpuSampler()
/** Retry that waits for Electron to name a host process's pid. */
let pidRetry: ReturnType<typeof setTimeout> | null = null
/** Pid retries left for the hosts running right now. */
let pidRetriesLeft = 20
/** Registry row per live host, keyed by its OS pid. */
const hostServiceIds = new Map<number, string>()

/** The supervisor every hosted session goes through. */
export function piHostSupervisor(): PiHostSupervisor {
  if (supervisor !== null) return supervisor
  const created = new PiHostSupervisor(spawnPiHost, {
    requestTimeoutMs: 10 * 60_000,
    // Placement is main's decision, and it is about the host process, not the
    // device: a second host relieves this host's event loop, and it can never
    // relieve whatever else on the machine is using the CPU. The device reading
    // is there only to refuse a second process on a machine short on memory.
    readHostCpu: (pid) => hostCpu.cpuPercent(pid),
    readPressure: () => resourcePressure.read()
  })
  // A host is a process, so its row is created when it starts and dropped when
  // it goes: a service announced without a pid had no process behind it, which
  // is exactly why the task manager could show the host but never its usage.
  unsubscribeHosts = created.onHostsChanged(() => syncHostServices(created))
  syncHostServices(created)
  Logger.dev('CIO Pi host supervisor created')
  supervisor = created
  return created
}

/** Release the supervisor handle and stop its bookkeeping. */
function releaseSupervisor(): PiHostSupervisor | null {
  unsubscribeHosts?.()
  unsubscribeHosts = null
  if (pidRetry !== null) clearTimeout(pidRetry)
  pidRetry = null
  hostCpu.stop()
  const current = supervisor
  supervisor = null
  return current
}

/** Release the supervisor and its service rows, stopping hosts immediately. */
export function stopPiHost(): void {
  releaseSupervisor()?.stop()
  for (const id of hostServiceIds.values()) appServiceRegistry.unregister(id)
  hostServiceIds.clear()
}

/**
 * Stop every Pi host gracefully, waiting for sessions to settle credential
 * writes before any process is terminated.
 */
export async function stopPiHostGracefully(): Promise<void> {
  const current = releaseSupervisor()
  try {
    await current?.stopGracefully()
  } finally {
    for (const id of hostServiceIds.values()) appServiceRegistry.unregister(id)
    hostServiceIds.clear()
  }
}

/**
 * Reconcile one registry row per live host.
 *
 * Rows are keyed by pid, so a host that exited loses its row and a new host
 * gets its own, and re-registering a live one keeps its original start time.
 * A host is only listed once the operating system has named its pid: Electron
 * creates the utility process asynchronously, so the spawn that announces the
 * host reports none yet, and a row registered then would carry pid 0 and show
 * no CPU or memory for as long as it lived.
 *
 * The detail is written from the live host state, so it is only correct for the
 * moment it is written: this runs again every time a session lands on a host,
 * leaves it, or starts and finishes a turn. That is what keeps a running host
 * from claiming it carries none, or from looking busy after its work is done.
 */
function syncHostServices(host: PiHostSupervisor): void {
  const live = host.pids()
  const named = live.filter((pid) => pid > 0)
  for (const [pid, id] of [...hostServiceIds]) {
    if (named.includes(pid)) continue
    appServiceRegistry.unregister(id)
    hostServiceIds.delete(pid)
  }
  named.forEach((pid, index) => {
    // Working threads, not resident ones: a session stays on its host after its
    // turn ends so the next prompt is instant, and counting those made a host
    // with nothing to do read as if it were still carrying three threads.
    const working = host.busyOn(pid)
    const carrying =
      working === 0
        ? 'No hosted threads'
        : `${working} hosted thread${working === 1 ? '' : 's'} working`
    const detail =
      named.length === 1 ? carrying : `Pi host ${index + 1} of ${named.length}, ${carrying}`
    hostServiceIds.set(
      pid,
      appServiceRegistry.register({
        id: `pi-host-${pid}`,
        kind: 'worker',
        name: named.length === 1 ? 'CIO Pi host' : `CIO Pi host ${index + 1}`,
        detail,
        scope: 'app',
        pid,
        // Ending one host takes only its own sessions, so the others keep
        // working; their clients are told the way a crash tells them.
        stop: () => host.stopHost(pid)
      })
    )
  })
  if (live.length > named.length && pidRetry === null && pidRetriesLeft > 0) {
    pidRetriesLeft -= 1
    pidRetry = setTimeout(() => {
      pidRetry = null
      if (supervisor === host) syncHostServices(host)
    }, 250)
    pidRetry.unref?.()
  }
  if (live.length === named.length) pidRetriesLeft = 20
  syncHostCpuSampling(host, live)
}

/**
 * Arm or disarm the host CPU sampler.
 *
 * Sampling is a timer, so it exists only while it has an answer to give: a host
 * with a turn in flight (which is exactly when a sub-agent asks for a session and
 * a placement decision is made), or a temporary host whose loan the primary's
 * own CPU decides on. A host keeping idle sessions warm needs neither, and an
 * idle app then holds no timer at all.
 */
function syncHostCpuSampling(host: PiHostSupervisor, live: number[]): void {
  const working = live.some((pid) => pid > 0 && host.busyOn(pid) > 0)
  if (live.length > 1 || working) hostCpu.start()
  else hostCpu.stop()
}
