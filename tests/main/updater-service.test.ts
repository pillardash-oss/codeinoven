import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfig } from '../../src/lib/types'
import type { StorageEngine } from '../../src/main/storage/storage-engine'
import { DEFAULT_AGENT_BEHAVIOR_PROMPT } from '../../src/lib/agent-behavior'
import { DEFAULT_SPEECH_SETTINGS } from '../../src/lib/speech/types'
import {
  DEFAULT_MAX_CONFLICT_FILE_BYTES,
  DEFAULT_STEER_TO_START_WORK_MINUTES
} from '../../src/lib/types'
import {
  DEFAULT_BACKGROUND_WAKE_LEAD_MS,
  DEFAULT_BROWSER_HIBERNATION_MINUTES,
  DEFAULT_BROWSER_HISTORY_LIMIT,
  DEFAULT_CIO_CLEANUP_RETENTION_DAYS,
  DEFAULT_MAX_BACKGROUND_WAKE_HOLD_MS
} from '../../src/lib/types/settings'
import { DEFAULT_CIO_CLEANUP_EXCLUDED_CATEGORIES } from '../../src/lib/types/cio-cleanup'
import {
  UpdaterService,
  type CaptureActivitySource,
  type DownloadActivitySource,
  type SessionActivitySource
} from '../../src/main/notifications/updater-service'
import type { CloseConfirmationTab } from '../../src/lib/ipc/notifications'
import type { BrowserDownload } from '../../src/lib/ipc/browser'
import {
  baseVersion,
  isRunningNewestBuild,
  selectNightlyChannelRelease
} from '../../src/main/notifications/updater-install-recovery'
import { UPDATE_TIMELINE_FILE } from '../../src/main/notifications/updater-timeline'

interface MockAutoUpdater {
  isUpdaterActive: () => boolean
  logger: unknown
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  setFeedURL: ReturnType<typeof vi.fn>
  channel: string | null
  allowPrerelease: boolean
  checkForUpdates: ReturnType<typeof vi.fn>
  downloadUpdate: ReturnType<typeof vi.fn>
  quitAndInstall: ReturnType<typeof vi.fn>
  on: (event: string, handler: (...args: unknown[]) => void) => void
  emit: (event: string, ...args: unknown[]) => void
}

const { autoUpdater, autoUpdaterHandlers, nativeAutoUpdater, runningVersion } = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => void>()
  // The version the app reports, mutable so a launch after an update can be
  // simulated on the update timeline without restarting a process.
  const runningVersion = { current: '0.1.0' }
  let channel: string | null = null
  const updater = {
    isUpdaterActive: () => true,
    logger: null,
    autoDownload: false,
    autoInstallOnAppQuit: false,
    setFeedURL: vi.fn(),
    allowPrerelease: false,
    get channel(): string | null {
      return channel
    },
    // electron-updater's real setter accepts only a string and throws
    // "Channel must be a string" otherwise. Mirroring that here means a
    // regression back to a null channel makes the stable-channel case fail
    // instead of quietly passing.
    set channel(value: string | null) {
      if (typeof value !== 'string') {
        throw new Error(`Channel must be a string, but got: ${String(value)}`)
      }
      channel = value
    },
    checkForUpdates: vi.fn(() => Promise.resolve()),
    downloadUpdate: vi.fn(() => Promise.resolve()),
    quitAndInstall: vi.fn(),
    on: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler)
    },
    emit: (event: string, ...args: unknown[]) => {
      handlers.get(event)?.(...args)
    }
  } as MockAutoUpdater
  // Electron's native updater is what Squirrel.Mac itself calls during a
  // dispatched install; the service re-issues a cancelled local transfer there.
  const native = { checkForUpdates: vi.fn(() => Promise.resolve()) }
  return {
    autoUpdater: updater,
    autoUpdaterHandlers: handlers,
    nativeAutoUpdater: native,
    runningVersion
  }
})

vi.mock('electron-updater', () => ({ default: { autoUpdater } }))
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  // The updater only runs in a shipped build, so the fixture is one: a
  // development launch (isPackaged without a handed app path) has nothing to
  // update and never reaches these flows.
  app: { getVersion: () => runningVersion.current, isPackaged: true },
  autoUpdater: nativeAutoUpdater
}))

const DEFERRED_POLL_MS = 5_000

function defaultConfig(): AppConfig {
  return {
    theme: 'system',
    fontFamily: 'jetbrains-mono',
    appFontSize: 15,
    fontWeight: 200,
    contrastLevel: 'normal',
    zoomLevel: 1,
    onboardingCompleted: false,
    threadLimit: 70,
    switcherTerminalTabs: true,
    switcherFileTabs: true,
    switcherThreadBrowserTabs: true,
    questionTimeoutMs: 300_000,
    agentQuestionCap: 3,
    keybindings: {},
    preferredEditor: 'system',
    openLocalhostInCioBrowser: true,
    openAllLinksInCioBrowser: false,
    allowPrototypeExternalCdn: true,
    prototypeCdnAllowlist: [],
    inAppNotificationSound: { success: true, issue: true },
    memory: { enabled: true, chatEnabled: true, entries: [] },
    agentDefaults: {},
    auxiliaryAgents: {},
    modelProfiles: [],
    agentBehaviorPrompt: DEFAULT_AGENT_BEHAVIOR_PROMPT,
    autoDownloadUpdates: true,
    autoInstallUpdates: true,
    updateChannel: 'stable',
    keepAwakeWhileWorking: false,
    imageDescriptorAskAgain: false,
    autoRetryAfterReset: true,
    resumeWorkOnRestart: true,
    steerToStartWorkMinutes: DEFAULT_STEER_TO_START_WORK_MINUTES,
    defaultMergeMethod: 'squash',
    defaultPullStrategy: 'ask',
    maxDiffLines: 100,
    maxConflictFileBytes: DEFAULT_MAX_CONFLICT_FILE_BYTES,
    browserHibernationMinutes: DEFAULT_BROWSER_HIBERNATION_MINUTES,
    browserHistoryLimit: DEFAULT_BROWSER_HISTORY_LIMIT,
    browserAllowSiteKeymapOverride: true,
    backgroundMode: 'scheduled',
    launchAtLogin: true,
    launchAtLoginPrompted: false,
    autoRunMissedAssistantRuns: true,
    backgroundWakeLeadMs: DEFAULT_BACKGROUND_WAKE_LEAD_MS,
    maxBackgroundWakeHoldMs: DEFAULT_MAX_BACKGROUND_WAKE_HOLD_MS,
    browserSearchEngine: 'duckduckgo',
    llamaCppUnload: '30m',
    browserCustomSearchEngines: [],
    cioCleanupRetentionDays: DEFAULT_CIO_CLEANUP_RETENTION_DAYS,
    cioCleanupExcludedCategories: [...DEFAULT_CIO_CLEANUP_EXCLUDED_CATEGORIES],
    sound: structuredClone(DEFAULT_SPEECH_SETTINGS)
  }
}

interface StorageHarness extends StorageEngine {
  files: Map<string, unknown>
}

function makeStorage(overrides: Partial<StorageEngine> = {}): StorageHarness {
  const files = new Map<string, unknown>()
  const storage = {
    getConfig: vi.fn(async () => defaultConfig()),
    read: vi.fn(async <T>(path: string) => (files.get(path) as T | undefined) ?? null),
    write: vi.fn(async (path: string, data: unknown) => {
      files.set(path, data)
    }),
    remove: vi.fn(async (path: string) => {
      files.delete(path)
    }),
    ...overrides
  } as unknown as StorageHarness
  storage.files = files
  return storage
}

function makeChatEngine(active: () => number): SessionActivitySource {
  return { activeSessionCount: active }
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
  vi.useFakeTimers()
  runningVersion.current = '0.1.0'
  autoUpdaterHandlers.clear()
  autoUpdater.quitAndInstall.mockClear()
  autoUpdater.checkForUpdates.mockClear()
  autoUpdater.checkForUpdates.mockResolvedValue(undefined)
  autoUpdater.downloadUpdate.mockClear()
  autoUpdater.downloadUpdate.mockResolvedValue(undefined)
  autoUpdater.allowPrerelease = false
  nativeAutoUpdater.checkForUpdates.mockClear()
  nativeAutoUpdater.checkForUpdates.mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

async function emitDownloaded(version = '9.9.9'): Promise<void> {
  autoUpdater.emit('update-downloaded', { version })
  await flush()
}

function makeDownload(overrides: Partial<BrowserDownload> = {}): BrowserDownload {
  return {
    id: 'download-1',
    tabId: 'browser:one',
    projectId: 'project-1',
    fileName: 'archive.zip',
    url: 'https://example.test/archive.zip',
    mimeType: 'application/zip',
    receivedBytes: 1_000,
    totalBytes: 10_000,
    speedBytes: 512,
    progress: 10,
    state: 'progressing',
    paused: false,
    savePath: '/tmp/archive.zip',
    error: '',
    resumable: true,
    startedAt: 1,
    ...overrides
  }
}

/** A download source whose list a test can move, like the browser's own. */
function makeDownloadSource(downloads: BrowserDownload[]): {
  source: DownloadActivitySource
  set: (next: BrowserDownload[]) => void
} {
  let current = downloads
  return {
    source: { inFlightDownloads: () => current },
    set: (next) => {
      current = next
    }
  }
}

function makeCall(overrides: Partial<CloseConfirmationTab> = {}): CloseConfirmationTab {
  return {
    tabId: 'browser:one',
    title: 'Weekly sync',
    projectId: 'project-1',
    projectName: 'In-house',
    microphone: true,
    camera: false,
    screen: false,
    ...overrides
  }
}

/** A capture source whose list a test can move, like the browser's own. */
function makeCaptureSource(tabs: CloseConfirmationTab[]): {
  source: CaptureActivitySource
  set: (next: CloseConfirmationTab[]) => void
} {
  let current = tabs
  return {
    source: { capturingTabs: async () => current },
    set: (next) => {
      current = next
    }
  }
}

describe('UpdaterService session-safe install', () => {
  it('auto-installs immediately when every session is idle', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    await emitDownloaded()

    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(service.status.state).toBe('idle')
  })

  it('does not auto-quit while any interactive or child-process work remains', async () => {
    const states = [
      'working',
      'permission',
      'question',
      'tool',
      'compaction',
      'child-process',
      'unresolved-draft'
    ] as const

    for (const state of states) {
      autoUpdater.quitAndInstall.mockClear()
      const storage = makeStorage()
      const service = new UpdaterService(storage)
      const active = { value: 1 }
      service.setChatEngine(makeChatEngine(() => active.value))

      await emitDownloaded()

      expect(autoUpdater.quitAndInstall, `state=${state}`).not.toHaveBeenCalled()
      expect(service.status.state, `state=${state}`).toBe('waiting')

      // A long-running command must never be force-interrupted.
      await vi.advanceTimersByTimeAsync(31 * 60 * 1000)
      expect(autoUpdater.quitAndInstall, `state=${state}`).not.toHaveBeenCalled()

      active.value = 0
      await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
      expect(autoUpdater.quitAndInstall, `state=${state}`).toHaveBeenCalledTimes(1)
      expect(service.status.state, `state=${state}`).toBe('idle')
    }
  })

  it('treats a live activity source as active work', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    const source = { active: true }
    service.addActivitySource({ activeSessionCount: () => (source.active ? 1 : 0) })

    await emitDownloaded()

    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.status.state).toBe('waiting')

    await vi.advanceTimersByTimeAsync(31 * 60 * 1000)
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()

    // A source going idle lets the deferred install proceed.
    source.active = false
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(service.status.state).toBe('idle')
  })

  it('idle-deferred installation executes exactly once', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    const active = { value: 1 }
    service.setChatEngine(makeChatEngine(() => active.value))

    await emitDownloaded()
    expect(service.status.state).toBe('waiting')

    active.value = 0
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS * 5)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('defers again when a new session becomes active while waiting', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    const active = { value: 1 }
    service.setChatEngine(makeChatEngine(() => active.value))

    await emitDownloaded()
    expect(service.status.state).toBe('waiting')

    // A session reports idle, but another one starts before the poll fires.
    active.value = 0
    active.value = 1
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.status.state).toBe('waiting')

    active.value = 0
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(service.status.state).toBe('idle')
  })

  it('explicit approval installs immediately when idle', async () => {
    const config = defaultConfig()
    config.autoInstallUpdates = false
    const storage = makeStorage({ getConfig: vi.fn(async () => config) })
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    await emitDownloaded()
    expect(service.status.state).toBe('downloaded')

    service.quitAndInstall()
    await flush()

    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('explicit approval defers to idle and never forces', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    const active = { value: 1 }
    service.setChatEngine(makeChatEngine(() => active.value))

    await emitDownloaded()
    autoUpdater.quitAndInstall.mockClear()
    expect(service.status.state).toBe('waiting')

    service.quitAndInstall()
    await flush()
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.status.state).toBe('waiting')

    await vi.advanceTimersByTimeAsync(31 * 60 * 1000)
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()

    active.value = 0
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('does not auto-install when automatic install is disabled', async () => {
    const config = defaultConfig()
    config.autoInstallUpdates = false
    const storage = makeStorage({ getConfig: vi.fn(async () => config) })
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    await emitDownloaded()

    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.status.state).toBe('downloaded')
  })

  it('persists a pending install and resumes it on the next launch', async () => {
    const storage = makeStorage()
    const first = new UpdaterService(storage)
    const active = { value: 1 }
    first.setChatEngine(makeChatEngine(() => active.value))

    await emitDownloaded()
    expect(first.status.state).toBe('waiting')
    first.stop()

    // Fresh service shares the same storage   the pending install is resumed.
    const resumed = new UpdaterService(storage)
    resumed.setChatEngine(makeChatEngine(() => 0))
    resumed.start()
    await flush()

    // Simulate electron-updater re-emitting the cached download on the new run.
    await emitDownloaded()
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(resumed.status.state).toBe('idle')
  })

  it('clean shutdown stops the deferred poll without losing the pending install', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    const active = { value: 1 }
    service.setChatEngine(makeChatEngine(() => active.value))

    await emitDownloaded()
    expect(service.status.state).toBe('waiting')

    service.stop()
    active.value = 0
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS * 5)
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()

    expect(storage.files.get('updater/install-pending.json')).toEqual({
      pending: true,
      approved: false
    })
  })

  it('waits for a running browser download instead of quitting through it', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    const downloads = makeDownloadSource([makeDownload()])
    service.setDownloadActivitySource(downloads.source)

    await emitDownloaded()

    // Quitting would stop the transfer and put the close prompt in front of the
    // user, so the automatic install waits it out instead.
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.status.state).toBe('waiting')

    await vi.advanceTimersByTimeAsync(31 * 60 * 1000)
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()

    downloads.set([])
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(service.status.state).toBe('idle')
  })

  it('does not wait for a download the user paused', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    service.setDownloadActivitySource(makeDownloadSource([makeDownload({ paused: true })]).source)

    await emitDownloaded()

    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('installs anyway when the user asks for it while a download runs', async () => {
    const config = defaultConfig()
    config.autoInstallUpdates = false
    const storage = makeStorage({ getConfig: vi.fn(async () => config) })
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    service.setDownloadActivitySource(makeDownloadSource([makeDownload()]).source)

    await emitDownloaded()
    expect(service.status.state).toBe('downloaded')

    service.quitAndInstall()
    await flush()

    // A direct request overrides the gate; the quit pauses the download and the
    // shutdown pipeline keeps its bytes for the next launch.
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('lists the running downloads it is waiting on for the force-install modal', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    service.setDownloadActivitySource(
      makeDownloadSource([makeDownload(), makeDownload({ id: 'download-2', paused: true })]).source
    )

    await emitDownloaded()

    const blockers = await service.blockers()
    expect(blockers.downloads.map((download) => download.id)).toEqual(['download-1'])
    expect(blockers.activeCount).toBe(1)
    expect(blockers.version).toBe('9.9.9')
  })

  it('waits for a browser tab in a call instead of restarting through the meeting', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    const calls = makeCaptureSource([makeCall()])
    service.setCaptureActivitySource(calls.source)

    await emitDownloaded()

    // The restart ends the tab's microphone and camera, so the unattended install
    // waits the call out instead of dropping the user out of the meeting.
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.status.state).toBe('waiting')

    calls.set([])
    await vi.advanceTimersByTimeAsync(DEFERRED_POLL_MS)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('lists the browser tabs in a call for the force-install modal', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    service.setCaptureActivitySource(makeCaptureSource([makeCall()]).source)

    await emitDownloaded()

    const blockers = await service.blockers()
    expect(blockers.tabs.map((tab) => tab.tabId)).toEqual(['browser:one'])
    expect(blockers.activeCount).toBe(1)
  })

  it('installs anyway when the user asks for it while a browser tab is in a call', async () => {
    const config = defaultConfig()
    config.autoInstallUpdates = false
    const storage = makeStorage({ getConfig: vi.fn(async () => config) })
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    service.setCaptureActivitySource(makeCaptureSource([makeCall()]).source)

    await emitDownloaded()
    expect(service.status.state).toBe('downloaded')

    service.quitAndInstall()
    await flush()

    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
  })

  it('goes back to downloaded when the quit prompt is declined', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    await emitDownloaded()
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(service.status.state).toBe('idle')

    service.handleInstallDeclined()
    await flush()

    // The update is still on disk and the rail offers it again, so nothing has
    // to be downloaded a second time.
    expect(service.status.state).toBe('downloaded')
    expect(service.status.availableVersion).toBe('9.9.9')
    expect(storage.files.get('updater/install-dispatch.json')).toBeUndefined()
    expect(storage.files.get('updater/install-pending.json')).toEqual({
      pending: false,
      approved: false
    })

    // The declined dispatch is not retried on its own, and its abandoned
    // watchdog must not turn into a failed install report either.
    await vi.advanceTimersByTimeAsync(31 * 60 * 1000)
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(service.status.state).toBe('downloaded')
  })

  it('ignores a decline when no install was dispatched', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 1))

    await emitDownloaded()
    expect(service.status.state).toBe('waiting')

    service.handleInstallDeclined()
    await flush()

    // A closed window is not a declined install: the gate is still waiting.
    expect(service.status.state).toBe('waiting')
  })
})

describe('UpdaterService check failure handling', () => {
  it('a background check network failure falls back to idle, not a sticky error', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    autoUpdater.checkForUpdates.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'))
    service.start()
    await flush()

    // electron-updater both emits 'error' and rejects the check promise.
    autoUpdater.emit('error', new Error('getaddrinfo ENOTFOUND'))
    await flush()

    expect(service.status.state).toBe('idle')
    expect(service.status.errorMessage).toBeUndefined()
  })

  it('an explicit user-initiated check failure still reports the error', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    autoUpdater.checkForUpdates.mockRejectedValue(new Error('offline'))
    const pending = service.checkForUpdates(true)
    await flush()
    autoUpdater.emit('error', new Error('offline'))
    await pending

    expect(service.status.state).toBe('error')
    expect(service.status.errorMessage).toBe('offline')
  })

  it('a background failure never clobbers a downloaded update', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 1))

    await emitDownloaded()
    expect(service.status.state).toBe('waiting')

    autoUpdater.checkForUpdates.mockRejectedValue(new Error('offline'))
    const pending = service.checkForUpdates()
    autoUpdater.emit('error', new Error('offline'))
    await flush()
    await pending

    expect(service.status.state).toBe('waiting')
  })
})

describe('UpdaterService macOS local transfer', () => {
  const realPlatform = process.platform

  function setPlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  }

  beforeEach(() => {
    setPlatform('darwin')
  })

  afterEach(() => {
    setPlatform(realPlatform)
  })

  /** Dispatch an install and let it reach the platform installer. */
  async function dispatchInstall(): Promise<{ service: UpdaterService; storage: StorageHarness }> {
    const config = defaultConfig()
    config.autoInstallUpdates = false
    const storage = makeStorage({ getConfig: vi.fn(async () => config) })
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))
    await emitDownloaded()
    service.quitAndInstall()
    await flush()
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    return { service, storage }
  }

  /** The cancellation macOS reports when the network path changes mid-transfer. */
  function cancelledTransfer(): Error {
    return Object.assign(new Error('The network connection was lost.'), { code: -1005 })
  }

  it('re-issues a cancelled loopback transfer instead of failing the install', async () => {
    const { service } = await dispatchInstall()

    autoUpdater.emit('error', cancelledTransfer())
    await flush()

    // Nothing was downloaded from the internet, so this is not an error state.
    expect(service.status.state).not.toBe('error')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(nativeAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1)

    // A network change takes more than one beat to settle: keep retrying.
    autoUpdater.emit('error', cancelledTransfer())
    await flush()
    await vi.advanceTimersByTimeAsync(2_000)
    expect(nativeAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(service.status.state).not.toBe('error')
  })

  it('keeps the cached payload and its failure budget when every retry is used up', async () => {
    const { service, storage } = await dispatchInstall()

    // Every attempt fails at once; the delays grow between them.
    const delays = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000]
    for (const delay of delays) {
      autoUpdater.emit('error', cancelledTransfer())
      await flush()
      await vi.advanceTimersByTimeAsync(delay)
    }
    autoUpdater.emit('error', cancelledTransfer())
    await flush()

    expect(nativeAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(delays.length)
    expect(service.status.state).toBe('error')
    expect(service.status.errorMessage).toContain('choose Install to retry')
    expect(service.status.installRetryable).toBe(true)
    // No build was installed or rejected, so this must not count against the
    // version's attempt limit   the cached update stays installable.
    expect(storage.files.get('updater/install-failure.json')).toBeUndefined()
    expect(storage.files.get('updater/install-dispatch.json')).toBeUndefined()
  })

  it('retries the cached install after every hand-off was cancelled', async () => {
    const { service } = await dispatchInstall()

    const delays = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000]
    for (const delay of delays) {
      autoUpdater.emit('error', cancelledTransfer())
      await flush()
      await vi.advanceTimersByTimeAsync(delay)
    }
    autoUpdater.emit('error', cancelledTransfer())
    await flush()
    expect(service.status.state).toBe('error')
    expect(service.status.installRetryable).toBe(true)

    autoUpdater.quitAndInstall.mockClear()
    service.retryInstall()
    await flush()

    // The retry goes through the same gate as a downloaded update, handing the
    // cached payload to the installer again instead of opening About.
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1)
    expect(service.status.state).toBe('idle')
    expect(service.status.installRetryable).toBeUndefined()
  })

  it('does not retry an error that has nothing cached to install', async () => {
    const config = defaultConfig()
    config.autoDownloadUpdates = false
    const storage = makeStorage({ getConfig: vi.fn(async () => config) })
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    autoUpdater.emit('update-available', { version: '9.9.9', files: [] })
    await flush()
    autoUpdater.emit('error', new Error('the update server is unreachable'))
    await flush()
    expect(service.status.state).toBe('error')
    expect(service.status.installRetryable).toBeUndefined()

    autoUpdater.quitAndInstall.mockClear()
    service.retryInstall()
    await flush()

    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(service.status.state).toBe('error')
  })

  it('treats a real installer failure as final instead of retrying it', async () => {
    const { service } = await dispatchInstall()

    autoUpdater.emit('error', new Error('ShipIt could not validate the signature'))
    await flush()

    expect(nativeAutoUpdater.checkForUpdates).not.toHaveBeenCalled()
    expect(service.status.state).toBe('error')
    expect(service.status.errorMessage).toBe(
      'The update could not be installed: ShipIt could not validate the signature'
    )
  })
})

describe('UpdaterService update channel', () => {
  it('applies the string channel latest for the stable channel', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    await service.checkForUpdates()
    await flush()

    // A null here threw inside electron-updater's setter and left a stale
    // channel behind; the stable feed is the string `latest`.
    expect(autoUpdater.channel).toBe('latest')
    expect(autoUpdater.allowPrerelease).toBe(false)
  })

  it('selects the nightly channel with prereleases, then clears both on stable', async () => {
    const config = defaultConfig()
    config.updateChannel = 'nightly'
    const storage = makeStorage({ getConfig: vi.fn(async () => config) })
    const service = new UpdaterService(storage)

    await service.checkForUpdates()
    expect(autoUpdater.channel).toBe('nightly')
    expect(autoUpdater.allowPrerelease).toBe(true)

    config.updateChannel = 'stable'
    await service.checkForUpdates()
    expect(autoUpdater.channel).toBe('latest')
    expect(autoUpdater.allowPrerelease).toBe(false)
  })

  it('ignores an offered update older than the running build', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    // Running 0.1.0; a nightly of the same core is lower than the release.
    autoUpdater.emit('update-available', { version: '0.1.0-nightly.2', files: [] })
    await flush()

    expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
    expect(service.status.state).toBe('idle')
  })

  it('still downloads an offered update that is genuinely newer', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    autoUpdater.emit('update-available', { version: '0.2.0', files: [] })
    await flush()

    expect(autoUpdater.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('records the downloaded build so an offline launch can still install it', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)
    service.setChatEngine(makeChatEngine(() => 0))

    autoUpdater.emit('update-available', {
      version: '0.2.0',
      files: [{ url: 'codeinoven-0.2.0-arm64.zip', sha512: 'zip-hash', size: 10 }]
    })
    await flush()
    autoUpdater.emit('update-downloaded', { version: '0.2.0' })
    await flush()

    // The name and hash of the payload, not the payload itself, are what let the
    // check answer from disk when the feed is unreachable.
    expect(storage.files.get('updater/cached-update.json')).toMatchObject({
      version: '0.2.0',
      files: [{ url: 'codeinoven-0.2.0-arm64.zip', sha512: 'zip-hash', size: 10 }]
    })
  })
})

describe('Nightly channel stable crossover', () => {
  it('reads the base a nightly is a preview of', () => {
    expect(baseVersion('0.5.66-nightly.5')).toBe('0.5.66')
    expect(baseVersion('0.5.66')).toBe('0.5.66')
  })

  it('stays on the nightly feed while stable only reaches the nightly base', () => {
    // The reported case: 0.5.66-nightly.5 installed, 0.5.66 published. Both are
    // the same release, so the feed must not offer a "new" stable build.
    const nightly = { version: '0.5.66-nightly.5' }
    const stable = { version: '0.5.66' }
    expect(selectNightlyChannelRelease(nightly, stable)).toBe(nightly)
  })

  it('stays on the nightly feed when the nightly base is ahead of stable', () => {
    const nightly = { version: '0.5.67-nightly.2' }
    const stable = { version: '0.5.66' }
    expect(selectNightlyChannelRelease(nightly, stable)).toBe(nightly)
  })

  it('crosses over to stable once its base is newer than the nightly feed', () => {
    const nightly = { version: '0.5.65-nightly.2' }
    const stable = { version: '0.5.66' }
    expect(selectNightlyChannelRelease(nightly, stable)).toBe(stable)
  })

  it('treats a bare release of the running nightly base as already installed', () => {
    expect(isRunningNewestBuild('0.5.66-nightly.5', '0.5.66')).toBe(true)
    expect(isRunningNewestBuild('0.5.66-nightly.5', '0.5.67')).toBe(false)
    expect(isRunningNewestBuild('0.5.65-nightly.2', '0.5.66')).toBe(false)
    expect(isRunningNewestBuild('0.5.66-nightly.5', '0.5.66-nightly.4')).toBe(true)
    expect(isRunningNewestBuild('0.5.66', '0.5.66-nightly.5')).toBe(true)
  })
})

describe('UpdaterService update timeline', () => {
  it('records and persists when a check ran', async () => {
    const storage = makeStorage()
    const service = new UpdaterService(storage)

    await service.checkForUpdates(true)

    expect(service.status.lastCheckedAt).toBeTypeOf('number')
    const stored = storage.files.get(UPDATE_TIMELINE_FILE) as { checkedAt: number } | undefined
    expect(stored?.checkedAt).toBe(service.status.lastCheckedAt)
  })

  it('stamps the launch that first runs a new version', async () => {
    const storage = makeStorage()
    storage.files.set(UPDATE_TIMELINE_FILE, {
      version: '0.0.9',
      checkedAt: null,
      updatedAt: null,
      updatedFromVersion: null
    })
    const service = new UpdaterService(storage)

    service.start()
    await flush()

    expect(service.status.lastUpdatedAt).toBeTypeOf('number')
    expect(service.status.lastUpdatedFromVersion).toBe('0.0.9')
    const stored = storage.files.get(UPDATE_TIMELINE_FILE) as { version: string }
    expect(stored.version).toBe('0.1.0')
    service.stop()
  })

  it('does not claim an update when the version is unchanged', async () => {
    const storage = makeStorage()
    storage.files.set(UPDATE_TIMELINE_FILE, {
      version: '0.1.0',
      checkedAt: 1_000,
      updatedAt: 2_000,
      updatedFromVersion: '0.0.9'
    })
    const service = new UpdaterService(storage)

    service.start()
    await flush()

    // The earlier stamp is kept, not replaced by this launch.
    expect(service.status.lastUpdatedAt).toBe(2_000)
    expect(service.status.lastUpdatedFromVersion).toBe('0.0.9')
    service.stop()
  })
})
