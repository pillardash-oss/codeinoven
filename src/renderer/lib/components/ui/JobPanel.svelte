<script lang="ts">
  import CioAttention from '@pdslng/cio-icon/CioAttention.svelte'
  import CioBan from '@pdslng/cio-icon/CioBan.svelte'
  import CioCheckCircle from '@pdslng/cio-icon/CioCheckCircle.svelte'
  import CioCircle from '@pdslng/cio-icon/CioCircle.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  /**
   * One background job as a dockable panel: what it is doing, the steps it goes
   * through, and what it left behind.
   *
   * Presentational on purpose. Every job owner in the app (the scope worktree
   * runs, the pull request batches and the syncs between checkouts) reports
   * progress in its own terms, so each resolves its own steps into
   * `JobStepView`s and hands them here. That is what keeps one panel, one footer
   * and one dockable behaviour instead of three copies that drift: a run that
   * spends minutes in the background is the same experience whoever started it.
   */

  import type { Snippet } from 'svelte'
  import DockableModal from './DockableModal.svelte'
  import type { JobStatus, JobStepView } from './job-view'

  interface Props {
    /** Panel heading: who the run belongs to and where it stands. */
    title: string
    status: JobStatus
    /** What the run is doing right now, phrased for its own kind of work. */
    statusLabel: string
    steps: readonly JobStepView[]
    /** The refusal that stopped the run, shown above the checklist's outcome. */
    error?: string | null
    /**
     * The run's own result block, under the checklist: a branch and folder for a
     * worktree, a count and the survivors for a pull request batch.
     */
    details?: Snippet
    /** One sentence: what happens next, or that the user may leave. */
    note: string
    /**
     * Optional primary action a run offers in its footer ("Try again"),
     * so a failure the user can act on is never a dead end. When set, the
     * closing button becomes secondary and this one owns Cmd/Ctrl+Enter.
     */
    actionWhileRunning?: boolean
    actionLabel?: string
    onAction?: () => void
    minimized: boolean
    /**
     * Whether the user sent this run to the background.
     *
     * The panel is then closed rather than docked: nothing of it stays on screen
     * while it works, and its dock chip appears once it settles. Minimizing is
     * the other gesture, and it docks the panel right away.
     */
    backgrounded?: boolean
    onMinimize: () => void
    /** Where "Run in background" sends the panel: away, with no chip while it works. */
    onBackground: () => void
    onClose: () => void
    storageKey: string
    dragLabel?: string
    defaultHeight?: number
    layer?: 'surface' | 'top'
  }

  let {
    title,
    status,
    statusLabel,
    steps,
    error = null,
    details,
    note,
    actionWhileRunning = false,
    actionLabel,
    onAction,
    minimized,
    backgrounded = false,
    onMinimize,
    onBackground,
    onClose,
    storageKey,
    dragLabel = 'Drag to move this run',
    defaultHeight = 420,
    layer = 'surface'
  }: Props = $props()

  const running = $derived(status === 'running')
  const done = $derived(status === 'succeeded')
  /** Work the user backed out of: ended, but nothing went wrong. */
  const cancelled = $derived(status === 'cancelled')
</script>

<DockableModal
  {layer}
  open={!backgrounded}
  {title}
  {minimized}
  closable={!running}
  {onMinimize}
  {onClose}
  {storageKey}
  {defaultHeight}
  {dragLabel}
>
  <div class="space-y-3">
    <p class="flex items-center gap-1.5 text-xs font-medium" aria-live="polite">
      {#if running}
        <CioSpinner size={13} class="animate-spin text-info" aria-hidden="true" />
        <span class="text-info">{statusLabel}</span>
      {:else if done}
        <CioCheckCircle size={13} class="text-success" aria-hidden="true" />
        <span class="text-success">{statusLabel}</span>
      {:else if cancelled}
        <CioBan size={13} class="text-muted" aria-hidden="true" />
        <span class="text-muted">{statusLabel}</span>
      {:else}
        <CioAttention size={13} class="text-danger" aria-hidden="true" />
        <span class="text-danger">{statusLabel}</span>
      {/if}
    </p>

    <ol class="space-y-1.5">
      {#each steps as step (step.id)}
        <li class="flex items-start gap-2 text-[0.6875rem]">
          {#if step.state === 'complete'}
            <CioCheckCircle size={12} class="mt-0.5 shrink-0 text-success" aria-hidden="true" />
          {:else if step.state === 'active'}
            <CioSpinner
              size={12}
              class="mt-0.5 shrink-0 animate-spin text-info"
              aria-hidden="true"
            />
          {:else if step.state === 'failed'}
            <CioAttention size={12} class="mt-0.5 shrink-0 text-danger" aria-hidden="true" />
          {:else}
            <CioCircle size={12} class="mt-0.5 shrink-0 text-dimmed" aria-hidden="true" />
          {/if}
          <span class="min-w-0 flex-1">
            <span
              class="block truncate {step.state === 'pending' ? 'text-dimmed' : 'text-foreground'}"
              title={step.label}
            >
              {step.label}
            </span>
            {#if step.detail}
              <!--
                A failure's reason is the point of the line, so it carries the danger
                tone; a reason a row was never attempted is information, not an error.
              -->
              <span
                class="block text-[0.625rem] leading-relaxed {step.state === 'failed'
                  ? 'text-danger'
                  : 'text-dimmed'}"
                title={step.detail}
              >
                {step.detail}
              </span>
            {/if}
          </span>
          {#if step.state === 'complete'}
            <span class="sr-only">completed</span>
          {:else if step.state === 'failed'}
            <span class="sr-only">failed</span>
          {:else if step.state === 'active'}
            <span class="sr-only">in progress</span>
          {/if}
        </li>
      {/each}
    </ol>

    {#if error}
      <p class="border border-danger/30 bg-danger/10 px-3 py-2 text-[0.6875rem] text-danger">
        {error}
      </p>
    {/if}

    {#if details}
      {@render details()}
    {/if}
  </div>

  <!--
    The host renders one unified dock row for every minimized run, so this panel
    contributes no chip of its own (mirrors `GitPullRequestSheet`).
  -->
  {#snippet dock()}{/snippet}

  {#snippet footer()}
    <p class="w-full pb-1 text-[0.6875rem] text-dimmed">{note}</p>
    {#if running}
      <button
        type="button"
        class="mr-auto px-3 py-2 text-sm text-muted hover:bg-elevated"
        data-modal-dismiss
        onclick={onBackground}
      >
        Run in background
      </button>
    {:else if actionLabel && onAction}
      <button
        type="button"
        class="mr-auto px-3 py-2 text-sm text-muted hover:bg-elevated"
        data-modal-dismiss
        onclick={onClose}
      >
        Done
      </button>
    {/if}
    {#if actionLabel && onAction && (!running || actionWhileRunning)}
      <button
        type="button"
        class="bg-primary px-4 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
        onclick={onAction}
      >
        {actionLabel}
      </button>
    {:else if !running && !(actionLabel && onAction)}
      <button
        type="button"
        class="bg-primary px-4 py-2 text-sm font-medium text-on-primary hover:bg-primary-hover"
        onclick={onClose}
      >
        Done
      </button>
    {/if}
  {/snippet}
</DockableModal>
