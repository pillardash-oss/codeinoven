import { invoke, subscribe } from '$lib/ipc.svelte'
import type { UpdaterStatus, UpdaterWaitingWork } from '$shared/ipc-contract'

const NO_WAITING_WORK: UpdaterWaitingWork = { threads: 0, downloads: 0, speech: 0, calls: 0 }

class UpdaterState {
  status = $state<UpdaterStatus>({
    canAutoUpdate: false,
    state: 'idle'
  })
  /** What a pending install is waiting on, pushed on every deferred decision. */
  waitingFor = $state<UpdaterWaitingWork>(NO_WAITING_WORK)

  private cleanups: Array<() => void> = []

  init(): void {
    void this.refresh()

    const unsubStatus = subscribe('updater:status', (status) => {
      this.status = status
    })
    this.cleanups.push(unsubStatus)

    const unsubWaiting = subscribe(
      'updater:waiting-for-work',
      (threads, downloads, speech, calls) => {
        this.waitingFor = { threads, downloads, speech, calls }
      }
    )
    this.cleanups.push(unsubWaiting)
  }

  destroy(): void {
    for (const cleanup of this.cleanups) cleanup()
    this.cleanups = []
  }

  async refresh(): Promise<void> {
    try {
      this.status = await invoke('updater:getStatus')
    } catch {
      // Updater not available — use default idle state
    }
  }

  /** Explicit user-initiated check — failures surface as a visible error state. */
  async checkForUpdates(): Promise<void> {
    try {
      this.status = await invoke('updater:check', true)
    } catch (error: unknown) {
      this.status = {
        canAutoUpdate: false,
        state: 'error',
        errorMessage: error instanceof Error ? error.message : 'Failed to check for updates'
      }
    }
  }

  async downloadUpdate(): Promise<void> {
    try {
      await invoke('updater:download')
    } catch (error: unknown) {
      this.status = {
        canAutoUpdate: false,
        state: 'error',
        errorMessage: error instanceof Error ? error.message : 'Failed to download update'
      }
    }
  }

  async installUpdate(): Promise<void> {
    try {
      await invoke('updater:install')
    } catch {
      // Install is fire-and-forget — app may quit
    }
  }
}

export const updaterState = new UpdaterState()
