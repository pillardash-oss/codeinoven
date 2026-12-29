/**
 * Homebrew jobs started from the Local AI settings page, rendered at the app
 * root so leaving settings never unmounts the terminal or destroys its PTY.
 *
 * The panel that owns the job is mounted once by `LocalAiBrewDockHost`. A card
 * in the settings page only starts the job and reads its status.
 */
import { invoke } from '$lib/ipc.svelte'
import { APP_SLUG } from '$shared/brand'
import type { LlamaCppBrewJobKind, LocalAiRuntimeId } from '$shared/llama-cpp'

export interface LocalAiBrewJob {
  id: string
  runtime: LocalAiRuntimeId
  kind: LlamaCppBrewJobKind
  terminalId: string
  command: string
  args: string[]
  environment: Record<string, string>
  minimized: boolean
  exitCode: number | null
  cancelled: boolean
  stopping: boolean
}

export interface LocalAiBrewJobInput {
  runtime: LocalAiRuntimeId
  kind: LlamaCppBrewJobKind
  command: string
  args: string[]
  environment: Record<string, string>
}

class LocalAiBrewJobStore {
  jobs = $state<LocalAiBrewJob[]>([])

  start(input: LocalAiBrewJobInput): string {
    const id = crypto.randomUUID()
    const job: LocalAiBrewJob = {
      id,
      runtime: input.runtime,
      kind: input.kind,
      terminalId: `local-ai-brew-${input.runtime}-${input.kind}-${Date.now()}-${id.slice(0, 8)}`,
      command: input.command,
      args: input.args,
      environment: input.environment,
      minimized: false,
      exitCode: null,
      cancelled: false,
      stopping: false
    }
    this.jobs = [...this.jobs, job]
    return id
  }

  minimize(id: string): void {
    this.#patch(id, { minimized: true })
  }

  expand(id: string): void {
    this.#patch(id, { minimized: false })
  }

  stop(id: string): void {
    const job = this.#find(id)
    if (!job || job.exitCode !== null) return
    this.#patch(id, { cancelled: true, stopping: true })
    void invoke('pty:destroy', job.terminalId)
  }

  finish(id: string, exitCode: number): void {
    this.#patch(id, { exitCode, stopping: false })
  }

  close(id: string): void {
    const job = this.#find(id)
    if (!job || job.exitCode === null) return
    this.jobs = this.jobs.filter((candidate) => candidate.id !== id)
  }

  storageKeyFor(id: string): string {
    return `${APP_SLUG}.localAiBrewPanel.${id}.v1`
  }

  #find(id: string): LocalAiBrewJob | undefined {
    return this.jobs.find((job) => job.id === id)
  }

  #patch(id: string, patch: Partial<LocalAiBrewJob>): void {
    this.jobs = this.jobs.map((job) => (job.id === id ? { ...job, ...patch } : job))
  }
}

export const localAiBrewJobs = new LocalAiBrewJobStore()
