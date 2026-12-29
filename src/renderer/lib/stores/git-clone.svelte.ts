import type { Project } from '$shared/types'

type ProjectCreatedHandler = (project: Project) => void | Promise<void>

/**
 * App-owned Git clone flow. Once loaded, the modal stays mounted so a clone
 * keeps running (and its PTY stays alive) after the chooser that opened it
 * closes or the user navigates away.
 */
class GitCloneStore {
  initialized = $state(false)
  open = $state(false)
  private onProjectCreated: ProjectCreatedHandler | null = null

  show(onProjectCreated?: ProjectCreatedHandler): void {
    this.onProjectCreated = onProjectCreated ?? null
    this.initialized = true
    this.open = true
  }

  close(): void {
    this.open = false
  }

  async handleProjectCreated(project: Project): Promise<void> {
    await this.onProjectCreated?.(project)
  }
}

export const gitCloneStore = new GitCloneStore()
