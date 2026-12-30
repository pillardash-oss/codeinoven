<script lang="ts">
  import CioAttention from '@pdslng/cio-icon/CioAttention.svelte'
  import CioDocuments from '@pdslng/cio-icon/CioDocuments.svelte'
  import CioFolderInput from '@pdslng/cio-icon/CioFolderInput.svelte'
  import CioProjects from '@pdslng/cio-icon/CioProjects.svelte'
  import CioServer from '@pdslng/cio-icon/CioServer.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import CioTabGit from '@pdslng/cio-icon/CioTabGit.svelte'
  import { DropdownMenu } from 'bits-ui'
  import Modal from '../ui/Modal.svelte'
  import OvenProjectModal from './OvenProjectModal.svelte'
  import { invoke } from '$lib/ipc.svelte'
  import { gitCloneStore } from '$lib/stores/git-clone.svelte'
  import { reportError } from '$lib/stores/app-errors.svelte'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import { encodeShortcutTokens } from '$lib/keymap/keymap'
  import { ICON_SIZE } from '$lib/components/icons/cio/scale'
  import { APP_NAME } from '$shared/brand'
  import type { ChangeTrackingMode, Project, RepositoryPreflightResult } from '$shared/types'
  import { folderBaseName } from '$lib/project-location'

  interface Props {
    onProjectCreated: (project: Project) => void | Promise<void>
    onExisting?: (project: Project) => void | Promise<void>
    title?: string
    triggerAddProject?: number
    /** Which add-project flow the external trigger should start. */
    triggerKind?: 'local' | 'git-clone'
    /** Spotlight mode renders the creation options as a centered dialog instead of the plus dropdown. */
    mode?: 'dropdown' | 'spotlight'
    /** Spotlight mode: controlled visibility. */
    open?: boolean
    onClose?: () => void
    /**
     * The button's step on the icon scale. The app bar's action slot draws it at
     * the compact step (28px box, 15px mark), beside controls of the same size;
     * a row of full-size header controls asks for `control` (32px box, 17px mark)
     * so this button is never the one mark that reads a step smaller than its
     * neighbours.
     */
    size?: 'compact' | 'control'
    /**
     * Text beside the mark on the trigger. A labelled trigger grows with its
     * label (which truncates) instead of keeping the square mark-only box, so
     * the control can sit in a panel's action row as a named button.
     */
    label?: string
  }

  let {
    onProjectCreated,
    onExisting,
    title = 'Add project',
    triggerAddProject = 0,
    triggerKind = 'local',
    mode = 'dropdown',
    open = false,
    onClose = () => {},
    size = 'compact',
    label = undefined
  }: Props = $props()

  /** The trigger's box and the mark inside it, one step apart by request. */
  let triggerBox = $derived(size === 'control' ? 'h-8 w-8' : 'h-7 w-7')
  let triggerIconSize = $derived(size === 'control' ? ICON_SIZE.control : ICON_SIZE.row)

  /** Highest trigger value already handled. The control unmounts in other modes
   *  (e.g. Chats) and remounts later; re-initialising from the live value keeps
   *  a stale trigger from re-opening the add-project flow on remount. */
  // Intentional initial-value capture   this is the baseline that later triggers
  // are compared against.
  // svelte-ignore state_referenced_locally
  let handledTrigger = triggerAddProject
  /** React to external trigger (e.g. keyboard shortcut) to start the add-project flow. */
  $effect(() => {
    if (triggerAddProject > handledTrigger) {
      handledTrigger = triggerAddProject
      if (triggerKind === 'git-clone') addGitCloneProject()
      else void addLocalFolder()
    }
  })
  let showOvenModal = $state(false)

  let showTrackingModal = $state(false)
  let pendingProjectFolder = $state('')
  let repositoryPreflight = $state<RepositoryPreflightResult | null>(null)
  let trackingSetupBusy = $state(false)
  let trackingSetupError = $state('')

  /** The spotlight chooser closes as soon as a way of adding a project is picked. */
  function closeChooser(): void {
    if (mode === 'spotlight') onClose()
  }

  async function addLocalFolder(): Promise<void> {
    // Open the native picker before dismissing the chooser: on macOS the sheet
    // is attached to the window, and closing a modal in the same turn cancels
    // the picker instead of showing it.
    const folder = await invoke('dialog:pickFolder')
    closeChooser()
    if (!folder) return

    // The main process is the authority on whether this folder is already a
    // project. A project deleted in this session stays in the renderer's list
    // until a refresh, and trusting that list turned re-adding the same folder
    // into a silent no-op: the add flow reported "existing", created nothing,
    // and the project never appeared.
    const existing = await invoke('project:findByPath', folder).catch(() => null)
    if (existing) {
      await onExisting?.(existing)
      return
    }

    const preflight = await invoke('repository:preflight', folder)
    if (preflight.status === 'git') {
      try {
        await createLocalProject(folder, 'git')
      } catch (error) {
        reportError(error, 'The project could not be added.')
      }
      return
    }

    pendingProjectFolder = folder
    repositoryPreflight = preflight
    trackingSetupError = ''
    showTrackingModal = true
  }

  async function createLocalProject(
    folder: string,
    changeTrackingMode: ChangeTrackingMode
  ): Promise<void> {
    const name = folderBaseName(folder)
    const project = await invoke('project:create', {
      name,
      path: folder,
      source: 'local',
      changeTrackingMode
    })
    await onProjectCreated(project)
  }

  function closeTrackingModal(): void {
    if (trackingSetupBusy) return
    showTrackingModal = false
    pendingProjectFolder = ''
    repositoryPreflight = null
    trackingSetupError = ''
  }

  async function initializeGitAndCreateProject(): Promise<void> {
    if (!pendingProjectFolder || repositoryPreflight?.status === 'git_unavailable') return
    trackingSetupBusy = true
    trackingSetupError = ''
    try {
      const result = await invoke('repository:init', pendingProjectFolder)
      if (result.status !== 'git') {
        trackingSetupError = result.detail ?? 'Git could not be initialized.'
        return
      }
      await createLocalProject(pendingProjectFolder, 'git')
      trackingSetupBusy = false
      closeTrackingModal()
    } catch (error) {
      trackingSetupError = error instanceof Error ? error.message : 'Git could not be initialized.'
    } finally {
      trackingSetupBusy = false
    }
  }

  async function createProjectWithManualTracking(): Promise<void> {
    if (!pendingProjectFolder) return
    trackingSetupBusy = true
    trackingSetupError = ''
    try {
      await createLocalProject(pendingProjectFolder, 'manual')
      trackingSetupBusy = false
      closeTrackingModal()
    } catch (error) {
      trackingSetupError =
        error instanceof Error ? error.message : 'The project could not be added.'
    } finally {
      trackingSetupBusy = false
    }
  }

  function addOvenProject(): void {
    closeChooser()
    showOvenModal = true
  }

  function addGitCloneProject(): void {
    closeChooser()
    gitCloneStore.show(onProjectCreated)
  }
</script>

{#if mode === 'dropdown'}
  <DropdownMenu.Root>
    <DropdownMenu.Trigger
      class="flex {label
        ? 'h-8 w-full min-w-0 justify-start gap-1.5 px-2'
        : `${triggerBox} justify-center`} items-center text-muted transition-colors hover:bg-elevated hover:text-foreground"
      aria-label={title}
      {title}
      data-shortcut={encodeShortcutTokens(keymapState.keysFor('nav-new-project'))}
    >
      <CioProjects size={triggerIconSize} strokeWidth={1.8} class="shrink-0" />
      {#if label}
        <span class="truncate text-[0.6875rem] font-medium">{label}</span>
      {/if}
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        side="bottom"
        align="end"
        sideOffset={6}
        collisionPadding={8}
        class="z-60 w-44 overflow-hidden border bg-surface p-1 shadow-lg"
      >
        <DropdownMenu.Item
          class="flex w-full items-center gap-2 px-2.5 py-2 text-sm text-foreground outline-none transition-colors hover:bg-elevated focus:bg-elevated"
          title="Add a folder from this device"
          onSelect={() => void addLocalFolder()}
        >
          <CioFolderInput size={14} class="shrink-0 text-muted" />
          Local Folder
        </DropdownMenu.Item>
        <DropdownMenu.Item
          class="flex w-full items-center gap-2 px-2.5 py-2 text-sm text-foreground outline-none transition-colors hover:bg-elevated focus:bg-elevated"
          title="Add a project on one of your Ovens"
          onSelect={addOvenProject}
        >
          <CioServer size={14} class="shrink-0 text-muted" />
          Remote Oven
        </DropdownMenu.Item>
        <DropdownMenu.Item
          class="flex w-full items-center gap-2 px-2.5 py-2 text-sm text-foreground outline-none transition-colors hover:bg-elevated focus:bg-elevated"
          title="Clone a Git repository"
          onSelect={addGitCloneProject}
        >
          <CioTabGit size={14} class="shrink-0 text-muted" />
          Clone Git Repo
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
{:else if open}
  <!-- Spotlight dialog: reachable from any view via Cmd/Ctrl+Shift+N. -->
  <Modal open {onClose} title="Add Project">
    <div class="grid gap-2">
      <button
        type="button"
        class="flex items-center gap-3 border p-3 text-left transition-colors hover:bg-elevated"
        title="Add a folder from this device"
        onclick={() => void addLocalFolder()}
      >
        <CioFolderInput size={16} class="shrink-0 text-muted" />
        <span>
          <span class="block text-sm font-medium">Local Folder</span>
          <span class="mt-0.5 block text-xs text-dimmed">Add a folder from this device.</span>
        </span>
      </button>
      <button
        type="button"
        class="flex items-center gap-3 border p-3 text-left transition-colors hover:bg-elevated"
        title="Add a project on one of your Ovens"
        onclick={addOvenProject}
      >
        <CioServer size={16} class="shrink-0 text-muted" />
        <span>
          <span class="block text-sm font-medium">Oven Project</span>
          <span class="mt-0.5 block text-xs text-dimmed">Pick an Oven and a folder on it.</span>
        </span>
      </button>
      <button
        type="button"
        class="flex items-center gap-3 border p-3 text-left transition-colors hover:bg-elevated"
        title="Clone a Git repository"
        onclick={addGitCloneProject}
      >
        <CioTabGit size={16} class="shrink-0 text-muted" />
        <span>
          <span class="block text-sm font-medium">Clone Git Repo</span>
          <span class="mt-0.5 block text-xs text-dimmed">Clone from https or ssh.</span>
        </span>
      </button>
    </div>
  </Modal>
{/if}

<OvenProjectModal open={showOvenModal} onClose={() => (showOvenModal = false)} {onProjectCreated} />

<Modal open={showTrackingModal} title="Set Up Change Tracking" onClose={closeTrackingModal}>
  <div class="space-y-4">
    <div class="flex gap-3 border bg-elevated p-3">
      <CioAttention size={18} class="mt-0.5 shrink-0 text-warning" />
      <div>
        <p class="text-sm font-medium">
          {repositoryPreflight?.status === 'git_unavailable'
            ? 'Git is not available'
            : 'This folder is not a Git repository'}
        </p>
        <p class="mt-1 text-xs leading-relaxed text-muted">
          Git tracking is more accurate and makes checkpoints, audits, diffs, and rollback easier.
          Manual tracking is available when Git is not appropriate.
        </p>
      </div>
    </div>

    <p
      class="truncate bg-raised px-3 py-2 font-mono text-xs text-muted"
      title={pendingProjectFolder}
    >
      {pendingProjectFolder}
    </p>

    {#if trackingSetupError}
      <p class="bg-danger/10 px-3 py-2 text-xs text-danger">
        {trackingSetupError}
      </p>
    {/if}

    <div class="grid gap-2 sm:grid-cols-2">
      <button
        type="button"
        class="flex items-start gap-2 border p-3 text-left transition-colors hover:bg-elevated disabled:opacity-50"
        disabled={trackingSetupBusy}
        title="Track changes with {APP_NAME} file snapshots"
        onclick={() => void createProjectWithManualTracking()}
      >
        <CioDocuments size={16} class="mt-0.5 shrink-0 text-muted" />
        <span>
          <span class="block text-sm font-medium">Track Changes Manually</span>
          <span class="mt-0.5 block text-xs text-dimmed">Use {APP_NAME} file snapshots.</span>
        </span>
      </button>

      <button
        type="button"
        class="flex items-start gap-2 bg-primary p-3 text-left text-on-primary transition-colors hover:bg-primary-hover disabled:opacity-50"
        disabled={trackingSetupBusy || repositoryPreflight?.status === 'git_unavailable'}
        title="Initialize a Git repository in this folder"
        onclick={() => void initializeGitAndCreateProject()}
      >
        {#if trackingSetupBusy}
          <CioSpinner size={16} class="mt-0.5 shrink-0 animate-spin" />
        {:else}
          <CioTabGit size={16} class="mt-0.5 shrink-0" />
        {/if}
        <span>
          <span class="block text-sm font-medium">Init Git</span>
          <span class="mt-0.5 block text-xs opacity-70">Recommended for reliable rollback.</span>
        </span>
      </button>
    </div>
  </div>

  {#snippet footer()}
    <button
      type="button"
      class="px-3 py-2 text-sm text-muted transition-colors hover:bg-elevated"
      disabled={trackingSetupBusy}
      title="Cancel"
      onclick={closeTrackingModal}
    >
      Cancel
    </button>
  {/snippet}
</Modal>
