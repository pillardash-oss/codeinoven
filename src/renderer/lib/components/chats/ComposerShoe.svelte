<script lang="ts" module>
  // Aliased: this file also imports the component itself, and the type is the
  // union the component renders while the value is the component.
  import type { ComposerIdentity as ComposerIdentityData } from './ComposerIdentity.svelte'

  /**
   * Worker threads only: whether the finished task is handed back to the
   * Sr. Engineer for review, or stays a private iteration loop the user drives.
   */
  export interface ComposerWorkerReport {
    /** False when the worker keeps its work private instead of reporting back. */
    enabled: boolean
    /** Applies the choice; the shoe confirms before reporting is switched off. */
    onChange: (enabled: boolean) => void
  }

  /**
   * The scope segment's data. Only a project thread has a scope: a chat, a
   * assistant task and a browser conversation have no board to belong to.
   */
  export interface ComposerScope {
    projectId: string
    threadId: string
    bucket: ScopeBucket
    /** New threads can reassign the scope; existing ones toggle the scope view. */
    isNewThread: boolean
    /**
     * The scope is stated, not chosen. A bound assistant task's scope is its
     * binding, which the task's own picker changes, so the shoe must not offer
     * the composer's project-scope reassignment for it.
     */
    readOnly?: boolean
    /** Opens the projects/threads scope view for this thread (existing threads). */
    onOpenScopeView?: () => void | Promise<void>
  }

  export type { ComposerUsage } from './composer-usage'

  /**
   * Everything the shoe states about one composer, in the order it renders:
   * what the composer writes into, the scope it belongs to (projects), the Oven
   * the work runs on, and   inside `identity`   the branch. This is the whole
   * contract: every composer in the app renders the same shoe, and a surface the
   * shoe cannot name yet is a missing `ComposerIdentity` member, not a new bar.
   */
  export interface ComposerShoeData {
    /** What this composer writes into, which names and marks the identity segment. */
    identity: ComposerIdentityData
    /** Project threads only. */
    scope?: ComposerScope
    /** While a turn streams, scope interactions are inert and the tips gain the
     *  steer key. */
    isWorking?: boolean
    /** The Oven segment, rendered by the host through a snippet it owns. */
    oven?: import('svelte').Snippet
    /** Opens the Oven picker from a slash command or palette action. */
    onOpenOven?: () => void
    /** Worker threads only. */
    report?: ComposerWorkerReport
  }
</script>

<script lang="ts">
  import type { ComposerUsage as ComposerUsageData } from './composer-usage'
  import CioActions from '@pdslng/cio-icon/CioActions.svelte'
  import CioChevronDown from '@pdslng/cio-icon/CioChevronDown.svelte'
  import CioClipboardCheck from '@pdslng/cio-icon/CioClipboardCheck.svelte'
  import CioClipboardX from '@pdslng/cio-icon/CioClipboardX.svelte'
  import CioFolderGit from '@pdslng/cio-icon/CioFolderGit.svelte'
  import CioForward from '@pdslng/cio-icon/CioForward.svelte'
  import CioTabGit from '@pdslng/cio-icon/CioTabGit.svelte'
  import { trackEscapeMenu } from '$lib/overlay-close.svelte'
  import { scopeState } from '$lib/stores/scope.svelte'
  import { moveThreadToScope } from '$lib/stores/thread-scope-move'
  import { scopeJobs } from '$lib/stores/scope-jobs.svelte'
  import { projectRemotes } from '$lib/stores/project-remotes.svelte'
  import { reportError } from '$lib/stores/app-errors.svelte'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import { projectIdentityTitle } from '$lib/project-location'
  import { formatTokenRate, formatTokenRateExact } from '$lib/token-rate.svelte'
  import AgentIcon from '$lib/agent-icons/AgentIcon.svelte'
  import VendorIcon from '$lib/vendor-icons/VendorIcon.svelte'
  import { vendorMatches } from '$lib/components/shared/model-picker-helpers'
  import type { GenerationFact } from '$lib/generation-details'
  import type { ScopeBucket, ScopeChoice, ScopeEnvironmentMode } from '$shared/types'
  import ScopeBadge from '$lib/components/shared/ScopeBadge.svelte'
  import ScopePickerMenu from '$lib/components/shared/ScopePickerMenu.svelte'
  import ScopeCreateModal from '$lib/components/scope/ScopeCreateModal.svelte'
  import ChangeScopeModal from '$lib/components/threads/ChangeScopeModal.svelte'
  import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte'
  import ShortcutHint from '$lib/components/ui/ShortcutHint.svelte'
  import ComposerIdentity from './ComposerIdentity.svelte'
  import ContextUsageIndicator from './ContextUsageIndicator.svelte'
  import ShoePopover from './ShoePopover.svelte'
  import type { ComposerReadingSurface } from './chat-composer-slash.svelte'
  import { uniqueScopeName } from '$shared/scope-naming'

  interface Props {
    shoe: ComposerShoeData
    /**
     * The composer's own reading: context and quota. Required, because the
     * battery is always on screen   it is how the user checks a model choice
     * before sending, and hovering it is what fetches live quota.
     */
    usage: ComposerUsageData
    /** Runs whenever the scope picker menu closes, so the composer that renders
     *  the shoe can win its focus back and resume typing at the saved caret. */
    onScopeMenuClosed?: () => void
  }

  let { shoe, usage, onScopeMenuClosed }: Props = $props()
  /** The project this thread belongs to, whichever way the shoe learned it. */
  let projectId = $derived(
    shoe.identity.kind === 'project' ? shoe.identity.activeProjectId : (shoe.scope?.projectId ?? '')
  )
  let threadId = $derived(shoe.scope?.threadId ?? '')
  let bucket = $derived(shoe.scope?.bucket)
  let isNewThread = $derived(shoe.scope?.isNewThread ?? false)
  let scopeReadOnly = $derived(shoe.scope?.readOnly ?? false)
  let isWorking = $derived(shoe.isWorking ?? false)
  // A project thread names its project, and a bound assistant task carries the
  // checkout it works in, so the branch pill states a real branch in both cases
  // from the same row.
  let project = $derived(
    shoe.identity.kind === 'project' ||
      shoe.identity.kind === 'task' ||
      shoe.identity.kind === 'assistant'
      ? shoe.identity.project
      : undefined
  )
  /** Worker reporting is the one control the shoe states besides the identity. */
  let report = $derived(shoe.report)

  let menuOpen = $state(false)
  let creatingAuto = $state(false)
  let createModalOpen = $state(false)
  /**
   * Thread the full creation form was opened for. Frozen at open time because
   * the docked run outlives this shoe and the props keep tracking the selected
   * thread, so assigning on completion must never read them back.
   */
  let createTarget: { projectId: string; threadId: string } | null = $state(null)
  /** Full change-scope modal, opened by right-clicking the scope badge. */
  let changeScopeOpen = $state(false)
  /** The worker reporting dropdown, and the confirmation that guards turning it off. */
  let reportMenuOpen = $state(false)
  let reportConfirmOpen = $state(false)
  /** The breakdown's folded groups: how the app measured, and what the harness
   *  itself reported. Both stay folded until a reader asks for them. */
  let measurementOpen = $state(false)
  let rawReportOpen = $state(false)

  trackEscapeMenu(() => menuOpen, closeMenu)
  trackEscapeMenu(
    () => reportMenuOpen,
    () => {
      reportMenuOpen = false
    }
  )

  async function assignScopeToThread(
    targetProjectId: string,
    targetThreadId: string,
    bucketId: string
  ): Promise<void> {
    try {
      // A refusal (a working thread in a worktree scope) is toasted by the
      // helper itself, so it is user feedback rather than a reported error.
      if (!(await moveThreadToScope(targetProjectId, targetThreadId, bucketId))) return
      closeMenu()
    } catch (error) {
      reportError(error, 'The scope could not be changed.')
    }
  }

  async function assignScope(bucketId: string): Promise<void> {
    await assignScopeToThread(projectId, threadId, bucketId)
  }

  /** Freeze the creation target and open the full scope form. */
  function openCreateModal(): void {
    createTarget = { projectId, threadId }
    createModalOpen = true
  }

  /** Apply a freshly created scope to the thread the form was opened for. */
  function assignCreatedScope(bucketId: string): void {
    const target = createTarget
    createTarget = null
    if (!target) {
      void assignScope(bucketId)
      return
    }
    void assignScopeToThread(target.projectId, target.threadId, bucketId)
  }

  /** Create a scope + isolated worktree in one go; the thread lands in the new
   *  scope and the agent performs its work there with the copy environment. */
  async function autoCreateScope(): Promise<void> {
    if (creatingAuto) return
    creatingAuto = true
    // Freeze the initiating thread: the run outlives this menu and the props
    // keep tracking the selected thread, so reading them on completion would
    // move whichever thread the user switched to instead of this one.
    const targetProjectId = projectId
    const targetThreadId = threadId
    const board = scopeState.boards.get(targetProjectId)
    const candidate = `Auto scope ${board ? board.buckets.length + 1 : 2}`
    // Names are how scopes are referenced, so an auto name must never collide
    // with a renamed or still-present scope on the board.
    const title = uniqueScopeName(
      (board?.buckets ?? []).map((existing) => existing.name),
      candidate
    )
    // The run reports through the app-level worktree dock, so the panel survives
    // this menu closing and the user moving on to the new thread.
    scopeJobs.create(
      targetProjectId,
      {
        title,
        isolated: true,
        runSetup: true,
        environmentMode: 'copy' as ScopeEnvironmentMode
      },
      {
        targetThreadId,
        onCreated: (createdId) =>
          void assignScopeToThread(targetProjectId, targetThreadId, createdId)
      }
    )
    creatingAuto = false
    closeMenu()
  }

  /**
   * Apply one pick from the shared scope menu: inheriting keeps the thread in
   * its own scope, a dedicated choice defers to the auto-created worktree, and
   * a board scope reassigns the thread to it.
   */
  function selectScope(choice: ScopeChoice): void {
    if (choice.mode === 'inherit') {
      closeMenu()
      return
    }
    if (choice.mode === 'dedicated') {
      void autoCreateScope()
      return
    }
    void assignScope(choice.bucketId)
  }

  function toggleMenu(): void {
    if (!isNewThread) {
      menuOpen = false
      void shoe.scope?.onOpenScopeView?.()
      return
    }
    if (menuOpen) {
      closeMenu()
      return
    }
    openScopeMenu()
  }

  /** Opens the scope picker for callers that already know it is live (the
   *  composer's `/scope` slash action); inert on existing or working threads. */
  export function openScopeMenu(): void {
    if (!isNewThread || isWorking) return
    menuOpen = true
    void scopeState.ensureBoardLoaded(projectId)
  }

  /** The reading the user last asked for by command, and the token that makes a
   *  repeated request for the same reading read as a new one. Both are asked for
   *  while the run is live, so neither is ever gated on the shoe being idle. */
  let readingRequest = $state<{ surface: ComposerReadingSurface; token: number } | null>(null)
  let readingToken = 0

  /** Opens the context battery or the generation rate from outside the shoe (the
   *  composer's `/status` and `/tps` commands, which have no pointer to hover).
   *  The reveal and hide work rides this call rather than the panel's own effect,
   *  because it runs on the user's action: flushing a live reading reads and
   *  writes the state the reading is drawn from, which no effect may do. */
  export function openReading(surface: ComposerReadingSurface): void {
    const previous = readingRequest?.surface
    if (previous === 'context' && surface !== 'context') usage.onHide?.()
    if (surface === 'context') usage.onReveal?.()
    readingToken += 1
    readingRequest = { surface, token: readingToken }
  }

  const contextOpenRequest = $derived(
    readingRequest?.surface === 'context' ? readingRequest.token : undefined
  )
  const rateOpenRequest = $derived(
    readingRequest?.surface === 'rate' ? readingRequest.token : undefined
  )

  /** The single close path for the scope menu: every dismissal   Escape, a
   *  pick, the click-away overlay, or toggling the shoe again   routes through
   *  here so the composer's focus restoration sees exactly one transition. */
  function closeMenu(): void {
    if (!menuOpen) return
    menuOpen = false
    onScopeMenuClosed?.()
  }

  function toggleReportMenu(): void {
    reportMenuOpen = !reportMenuOpen
    if (reportMenuOpen) menuOpen = false
  }

  /**
   * Switching reporting off is destructive: it silently changes what the
   * Sr. Engineer can see, so it confirms first. Switching it back on restores
   * the hand-off and needs no confirmation.
   */
  function selectReport(enabled: boolean): void {
    reportMenuOpen = false
    if (!report || enabled === report.enabled) return
    if (enabled) {
      report.onChange(true)
      return
    }
    reportConfirmOpen = true
  }

  function confirmReportOff(): void {
    reportConfirmOpen = false
    report?.onChange(false)
  }

  /** Git remote origin URL for the project, surfaced on the branch pill. */
  let remoteOriginUrl = $derived(projectRemotes.get(projectId) ?? null)
  let branchTitle = $derived(
    remoteOriginUrl ?? (project ? projectIdentityTitle(project) : undefined)
  )
  // Resolve the project's Git remote so hovering the branch reveals it.
  $effect(() => {
    const path = project?.path
    if (!projectId || !path) return
    void projectRemotes.ensure(projectId, path)
  })

  /**
   * How much of the row the composer's room can hold, as measured:
   *
   * - `full`: every reading in the row fits.
   * - `tips`: the keyboard tips give way. They are read once, so they go before the
   *   row shortens a name or drops a figure.
   * - `readings`: the rate and the context percent go down to their own marks, each
   *   of which still says what it is and states its figure under a tap or a hover.
   *
   * A stage is only entered when the row genuinely does not fit with the stage above
   * it, and the read below runs again whenever the composer's room changes, so a
   * composer that grows gives every reading back.
   *
   * The decision is measured, never a width of the composer: the shoe hugs its own
   * content, so a width threshold is a guess about how long the names in the row
   * happen to be, and it takes the figures away while the row still has room to
   * spare.
   */
  type ShoeFit = 'full' | 'tips' | 'readings'
  const FITS: readonly ShoeFit[] = ['full', 'tips', 'readings']
  let fit = $state<ShoeFit>('full')
  const MEASURING_CLASS = 'shoe-measuring'

  /** A computed length, and zero for the keywords a computed style can report in
   *  place of one, so the room is a number even on a box with no border. */
  function length(value: string): number {
    const parsed = Number.parseFloat(value)
    return Number.isFinite(parsed) ? parsed : 0
  }

  /**
   * Attached to the row, which is the box that has to hold every segment, and the
   * one box whose stage decides what the row reads.
   */
  function attachRow(row: HTMLElement): () => void {
    const foundCard = row.parentElement
    const foundWrapper = foundCard?.parentElement
    if (!foundCard || !foundWrapper) return () => {}
    const card: HTMLElement = foundCard
    const wrapper: HTMLElement = foundWrapper
    let disposed = false

    /**
     * One read per stage, from the top down: the row laid out at the width it asks
     * for, showing exactly what that stage still shows, and the first stage that
     * fits is the one the row keeps. The stage is the row's own attribute for the
     * length of the read, so the rules that hide a stage's readings are also what
     * measures it, and nothing paints between the writes.
     */
    function measure(): void {
      const wrapperStyle = getComputedStyle(wrapper)
      const cardStyle = getComputedStyle(card)
      const available =
        wrapper.clientWidth -
        length(wrapperStyle.paddingLeft) -
        length(wrapperStyle.paddingRight) -
        length(cardStyle.paddingLeft) -
        length(cardStyle.paddingRight) -
        length(cardStyle.borderLeftWidth) -
        length(cardStyle.borderRightWidth)
      if (!(available > 0)) return
      row.classList.add(MEASURING_CLASS)
      let next: ShoeFit = 'readings'
      for (const stage of FITS) {
        row.dataset.shoeFit = stage
        // The box it asks for, and the scroll extent in case a segment overflows
        // that box: both are read from the one layout this stage just forced.
        const natural = Math.max(row.scrollWidth, row.getBoundingClientRect().width)
        if (natural <= available) {
          next = stage
          break
        }
      }
      row.classList.remove(MEASURING_CLASS)
      row.dataset.shoeFit = next
      fit = next
    }

    measure()
    // Every width in this row is text, and the real faces land after the first read
    // on a cold start: one more read once they are ready keeps a fallback face from
    // deciding a stage.
    void document.fonts?.ready.then(() => {
      if (!disposed) measure()
    })
    /**
     * The read above writes the row's own stage, and that write resizes the row and
     * the card hugging it, which is exactly what the observer watches. Running the
     * read inside the delivery therefore reschedules layout the browser had no frame
     * left to report, and Chromium logs it as "ResizeObserver loop completed with
     * undelivered notifications" on ordinary composer work. One queued frame
     * collapses however many reports arrive into a single read once the layout has
     * settled, and the stage write is idempotent, so it stops after one pass.
     */
    let pendingFrame = 0
    function schedule(): void {
      if (disposed || pendingFrame !== 0) return
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = 0
        if (!disposed) measure()
      })
    }
    // The composer's own width is the room, and the card is what reports the row
    // outgrowing it. Observing the card alone never reports the room coming back: a
    // card that hugs a truncated row keeps its width while the composer grows around
    // it, which is how a figure stayed hidden after the composer had space for it.
    const observer = new ResizeObserver(schedule)
    observer.observe(wrapper)
    observer.observe(card)
    return () => {
      disposed = true
      if (pendingFrame !== 0) cancelAnimationFrame(pendingFrame)
      pendingFrame = 0
      observer.disconnect()
    }
  }
</script>

<div
  class="flex min-w-0 items-center gap-px whitespace-nowrap"
  data-shoe-fit={fit}
  {@attach attachRow}
>
  <!-- Scope: the board the thread belongs to. Project threads only. -->
  {#if bucket}
    <div class="relative min-w-0">
      <button
        type="button"
        class="group flex h-6 min-w-0 max-w-full shrink cursor-pointer items-center gap-1.5 px-1.5 text-[0.6875rem] text-muted transition-colors hover:bg-elevated hover:text-foreground"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        title={isNewThread
          ? `Change the scope of this new thread   currently ${bucket.name}`
          : `Toggle the scoped views for ${bucket.name}`}
        onclick={toggleMenu}
        oncontextmenu={(event: MouseEvent) => {
          event.preventDefault()
          if (isWorking || scopeReadOnly) return
          changeScopeOpen = true
        }}
        aria-disabled={isWorking}
      >
        {#if bucket.root.kind === 'worktree'}
          <span
            class="flex shrink-0 items-center"
            role="img"
            aria-label="Managed Git worktree scope on {bucket.root.branch}"
            title="Managed Git worktree scope on {bucket.root.branch}"
          >
            <CioFolderGit size={12} class="text-warning" />
          </span>
        {/if}
        <ScopeBadge {bucket} size="sm" variant="mark" />
        {#if isNewThread}
          <span
            class="shrink-0 text-dimmed transition-transform duration-200 group-hover:text-foreground group-aria-expanded:rotate-180 group-aria-expanded:text-foreground"
          >
            <CioChevronDown size={11} />
          </span>
        {/if}
      </button>

      {#if changeScopeOpen}
        <ChangeScopeModal
          open={changeScopeOpen}
          {projectId}
          {threadId}
          currentBucketId={bucket.id}
          onClose={() => (changeScopeOpen = false)}
        />
      {/if}

      {#if isNewThread && menuOpen}
        <button
          class="fixed inset-0 z-30 cursor-default"
          aria-label="Close scope menu"
          onclick={closeMenu}
        ></button>
        <div class="absolute bottom-full left-0 z-40 mb-1.5">
          <ScopePickerMenu
            {projectId}
            target={{
              bucket,
              fallbackName: bucket.name,
              hint: 'Inherited',
              createLabel: 'Auto create new scope & worktree',
              createHint: 'Copy env',
              createTitle: 'Generate a new scope with its own isolated worktree (copy environment)'
            }}
            value={{ mode: 'inherit' }}
            busy={creatingAuto}
            autofocusSearch
            label="Thread scope"
            onSelect={selectScope}
            onCreateScope={openCreateModal}
            onClose={closeMenu}
          />
        </div>
      {/if}
    </div>
  {/if}

  <!-- What this composer writes into: a project, a plain chat, an assistant, a task,
       or the browser tab a conversation answers about. -->
  <ComposerIdentity identity={shoe.identity} />

  {#if shoe.oven}
    <!-- One hairline separates what the work is from where it runs. -->
    <span class="mx-1 h-3 w-px shrink-0 bg-border-strong" aria-hidden="true"></span>
    {@render shoe.oven()}
  {/if}

  {#if project?.branch}
    <!-- The branch is the one reading the row never gives up: it stays, truncated, and
         a tap states the whole name, because a branch that is hidden is a branch the
         user cannot check what the work will land on. -->
    <ShoePopover label="Branch" openOnHover={false} panelClass="p-2.5">
      {#snippet trigger({ props })}
        <button
          {...props}
          class="flex h-6 min-w-0 shrink cursor-pointer items-center gap-1.5 px-1.5 text-[0.6875rem] text-muted transition-colors hover:bg-elevated hover:text-foreground"
          title={branchTitle}
          aria-label={`Branch ${project.branch}. Open to read the full name`}
        >
          <CioTabGit size={11} class="shrink-0 text-dimmed" />
          <span class="shoe-branch-label truncate">{project.branch}</span>
        </button>
      {/snippet}

      <div class="flex items-start gap-1.5">
        <CioTabGit size={11} class="mt-0.5 shrink-0 text-dimmed" />
        <span class="min-w-0 font-medium break-all text-foreground">{project.branch}</span>
      </div>
      {#if remoteOriginUrl}
        <p class="mt-1.5 break-all text-[0.625rem] text-dimmed">{remoteOriginUrl}</p>
      {/if}
    </ShoePopover>
  {/if}

  <!-- Worker reporting: green while the worker hands its finished task back to
       the Sr. Engineer, amber when it keeps the work private. -->
  {#if report}
    <div class="relative min-w-0 shrink">
      <button
        type="button"
        class="flex h-6 min-w-0 max-w-full shrink items-center gap-1.5 px-1.5 text-[0.6875rem] whitespace-nowrap transition-colors hover:bg-elevated {report.enabled
          ? 'text-success'
          : 'font-bold text-warning'}"
        aria-haspopup="menu"
        aria-expanded={reportMenuOpen}
        title={report.enabled
          ? 'Reporting is on   this worker reports to the Sr. Engineer when its task is done'
          : 'Reporting is off   this worker will not report to the Sr. Engineer when its task is done'}
        aria-label={report.enabled
          ? 'Worker reporting: on. This worker reports to the Sr. Engineer when its task is done'
          : 'Worker reporting: off. This worker will not report to the Sr. Engineer'}
        onclick={toggleReportMenu}
      >
        {#if report.enabled}
          <CioClipboardCheck size={12} class="shrink-0" />
        {:else}
          <CioClipboardX size={12} strokeWidth={2.75} class="shrink-0" />
        {/if}
        <span class="shoe-report-label min-w-0 truncate"
          >{report.enabled ? 'Reporting' : 'Not reporting'}</span
        >
      </button>

      {#if reportMenuOpen}
        <button
          class="fixed inset-0 z-30 cursor-default"
          aria-label="Close worker reporting menu"
          onclick={() => (reportMenuOpen = false)}
        ></button>
        <div
          class="absolute bottom-full right-0 z-40 mb-1.5 w-60 border bg-surface p-1.5 shadow-lg"
          role="menu"
          aria-label="Worker reporting"
        >
          <p
            class="px-2.5 pt-1 pb-0.5 text-[0.5625rem] font-semibold tracking-wide text-dimmed uppercase"
          >
            Worker reports their work
          </p>
          <p class="px-2.5 pb-1.5 text-[0.625rem] leading-snug text-muted">
            Report to the Sr. Engineer when the task is done so it can audit the thread.
          </p>
          <button
            type="button"
            class="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-elevated {report.enabled
              ? 'font-medium text-success'
              : 'text-muted'}"
            title="Report to the Sr. Engineer when the task is done"
            aria-label="Report to the Sr. Engineer when the task is done"
            role="menuitemradio"
            aria-checked={report.enabled}
            onclick={() => selectReport(true)}
          >
            <CioClipboardCheck size={12} class="shrink-0 text-success" />
            Report
          </button>
          <button
            type="button"
            class="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-elevated {report.enabled
              ? 'text-muted'
              : 'font-bold text-warning'}"
            title="Never report to the Sr. Engineer, so no review or audit is triggered"
            aria-label="Never report to the Sr. Engineer"
            role="menuitemradio"
            aria-checked={!report.enabled}
            onclick={() => selectReport(false)}
          >
            <CioClipboardX size={12} strokeWidth={2.75} class="shrink-0 text-warning" />
            Don't report
          </button>
        </div>
      {/if}
    </div>
  {/if}

  <!-- What the context holds, before the keys: the composer's own reading, in the
       row the composer already owns, so the toolbar above keeps its room. It is
       never hidden: a thread with no reading yet still shows the meter, which is
       what the user hovers or taps to check usage before sending. Its popover opens
       over the composer it belongs to. -->
  <ContextUsageIndicator
    usage={usage.usage}
    previewContextWindow={usage.previewContextWindow}
    efficiencyKpis={usage.efficiencyKpis}
    harnessUsage={usage.harnessUsage ?? []}
    accountLabel={usage.accountLabel}
    accountLimit={usage.accountLimit}
    canCompact={usage.canCompact ?? false}
    compacting={usage.compacting ?? false}
    onCompact={usage.onCompact}
    onActivateBankedReset={usage.onActivateBankedReset}
    onReveal={usage.onReveal}
    onHide={usage.onHide}
    openRequest={contextOpenRequest}
    refreshing={usage.refreshing ?? false}
  />

  <!-- One generation fact: a quiet label, a right-aligned value, and where the
       value came from on the row's own title. No rules between rows, and one
       weight only, so the figures carry the reading and the labels stay quiet. -->
  {#snippet generationFactRow(fact: GenerationFact)}
    <div class="flex items-baseline justify-between gap-3 text-[0.625rem] leading-5">
      <dt class="text-dimmed" title={fact.source}>{fact.label}</dt>
      <dd class="shrink-0 text-foreground tabular-nums">{fact.value}</dd>
    </div>
  {/snippet}

  <!-- The generation speed: the rate beside the context meter, and the facts behind
       it on hover or on a tap. The panel opens with the pointer and leaves with it,
       with no delay and nothing lingering, and a tap holds it open for a finger that
       has no hover to keep it there. Its upward offset is the shared shell's own
       bottom padding, part of the target, so the gap the user aims across is not a
       dead band that closes the panel under their hand. -->
  {#if isWorking || usage.generationRate != null}
    {@const details = usage.generationDetails}
    {@const attribution = details?.attribution}
    {@const providerName = attribution?.providerName ?? attribution?.providerId}
    {@const modelLabel = attribution?.modelLabel}
    <!-- The harness and the vendor it ran through: two marks that would be the
         same artwork twice when the provider is the harness's own vendor, so the
         vendor mark only joins in when it says something the harness mark does
         not. A model has no mark of its own in this app, so it is named under the
         figure instead of drawn with a mark borrowed from its vendor. -->
    {@const vendorMarkShown =
      providerName !== undefined &&
      (attribution?.harnessId === undefined || !vendorMatches(attribution.harnessId, providerName))}
    <ShoePopover label="Generation speed details" openRequest={rateOpenRequest}>
      {#snippet trigger({ props })}
        <button
          {...props}
          class="flex h-6 min-w-0 shrink items-center gap-1 px-2 text-[0.625rem] text-muted tabular-nums transition-colors hover:bg-elevated hover:text-foreground"
          title="Generation speed details"
          aria-label="Generation speed details"
        >
          <CioActions size={12} class="shrink-0" />
          <!-- The rate keeps a column of its own: a fixed width, so a reading that
               grows never widens the shoe or shifts what sits after it. When the row
               runs out it goes before the branch does   the mark stays, and a tap or
               a hover states the figure. The exact figure is the panel's header. -->
          <span class="shoe-generation-label w-[4.5rem] min-w-0 shrink truncate">
            {usage.generationRate != null ? `~${formatTokenRate(usage.generationRate)}` : '… tok/s'}
          </span>
        </button>
      {/snippet}

      <div class="flex items-center justify-between gap-3">
        <span class="text-sm font-medium text-foreground tabular-nums">
          {usage.generationRate != null
            ? `~${formatTokenRateExact(usage.generationRate)}`
            : 'Measuring'}
        </span>
        <span class="flex shrink-0 items-center gap-1.5">
          {#if attribution?.harnessId}
            <AgentIcon
              agentId={attribution.harnessId}
              size={14}
              label={`Harness: ${attribution.harnessName ?? attribution.harnessId}`}
            />
          {/if}
          {#if vendorMarkShown && providerName}
            <span
              class="flex shrink-0 items-center"
              role="img"
              title={`Provider: ${providerName}`}
              aria-label={`Provider: ${providerName}`}
            >
              <VendorIcon name={providerName} id={attribution?.providerId} size={12} />
            </span>
          {/if}
        </span>
      </div>
      <p class="mt-0.5 flex min-w-0 items-center gap-1 text-[0.625rem]">
        {#if modelLabel}
          <span class="min-w-0 truncate text-muted" title={modelLabel}>{modelLabel}</span>
          <span class="shrink-0 text-dimmed" aria-hidden="true">&middot;</span>
        {/if}
        <span class="shrink-0 text-dimmed">{isWorking ? 'streaming now' : 'last message'}</span>
      </p>

      <dl class="mt-2.5">
        {#each details?.facts ?? [] as fact (fact.label)}
          {@render generationFactRow(fact)}
        {/each}
      </dl>

      {#if details?.measurement.length}
        <button
          type="button"
          class="mt-1.5 flex h-6 w-full items-center gap-1 text-[0.625rem] text-dimmed transition-colors hover:text-foreground"
          aria-expanded={measurementOpen}
          title="How the app timed the generation window"
          onclick={() => (measurementOpen = !measurementOpen)}
        >
          {#if measurementOpen}
            <CioChevronDown size={11} />
          {:else}
            <CioForward size={11} />
          {/if}
          Measurement
        </button>
        {#if measurementOpen}
          <dl>
            {#each details.measurement as fact (fact.label)}
              {@render generationFactRow(fact)}
            {/each}
          </dl>
        {/if}
      {/if}

      {#if details?.raw.length}
        <button
          type="button"
          class="flex h-6 w-full items-center gap-1 text-[0.625rem] text-dimmed transition-colors hover:text-foreground"
          aria-expanded={rawReportOpen}
          title="Numeric fields the harness reported for this message"
          onclick={() => (rawReportOpen = !rawReportOpen)}
        >
          {#if rawReportOpen}
            <CioChevronDown size={11} />
          {:else}
            <CioForward size={11} />
          {/if}
          Harness report
        </button>
        {#if rawReportOpen}
          <dl>
            {#each details.raw as fact (fact.label)}
              <div class="flex items-baseline justify-between gap-3 text-[0.625rem] leading-5">
                <dt class="min-w-0 truncate text-dimmed" title={fact.label}>{fact.label}</dt>
                <dd class="shrink-0 text-foreground tabular-nums">{fact.value}</dd>
              </div>
            {/each}
          </dl>
        {/if}
      {/if}
    </ShoePopover>
  {/if}

  <!-- The tips: the keys that end a message, there only to be read. Nothing here
       lights up, because there is nothing to pick, and they are the first thing
       the row gives up when the composer tightens. -->
  <span class="shoe-tips flex h-6 shrink-0 items-center gap-1.5 px-2">
    <ShortcutHint keys={keymapState.keysFor('chat-send')} />
    <span class="shoe-tip-text text-[0.625rem] tracking-[0.02em] text-dimmed">send</span>
    {#if isWorking}
      <ShortcutHint keys={keymapState.keysFor('chat-steer')} />
      <span class="shoe-tip-text text-[0.625rem] tracking-[0.02em] text-dimmed">steer</span>
    {/if}
  </span>
</div>

<ConfirmDialog
  open={reportConfirmOpen}
  title="Stop reporting to the Sr. Engineer?"
  confirmLabel="Turn off report"
  cancelLabel="Cancel"
  onCancel={() => (reportConfirmOpen = false)}
  onConfirm={confirmReportOff}
>
  <p>
    This worker will not report to the Sr. Engineer that it is done, so the Sr. Engineer will not
    audit the thread to confirm it is aligned with the Assignment.
  </p>
  <p>
    The task stays with you instead: keep iterating on this thread and turn reporting back on when
    you want the Sr. Engineer to review and audit the finished work.
  </p>
</ConfirmDialog>

{#if createModalOpen}
  <ScopeCreateModal
    open={createModalOpen}
    {projectId}
    targetThreadId={createTarget?.threadId ?? threadId}
    onCreated={(createdId) => assignCreatedScope(createdId)}
    onClose={() => (createModalOpen = false)}
  />
{/if}

<style>
  /* The shoe wrapper is the query container (`.composer-shoe` carries the
     `@container` class), so every threshold below is a width of the room the
     composer leaves that wrapper: the composer, less the wrapper's own inline
     padding. As the composer tightens, give the truncating stages room in
     order   the worker label and the location, then the scope and Oven names. The
     branch keeps a name of some length all the way down, and the identity is what
     holds out longest.

     The tips, the rate and the context percent are not on that list, because no
     width can say when they cost the row something: see `data-shoe-fit` below,
     which is set by measuring the row instead.

     The scope badge, the Oven's label and the context percent are drawn by child
     components, so only `:global(...)` reaches them from here. `shoe-branch-label`
     and `shoe-report-label` are this component's own markup and stay scoped. */

  /* The reporting pill reserves the width of its widest label so flipping the
     switch never shifts the row, and truncates once the shoe runs out of room. */
  .shoe-report-label {
    min-width: 4.5rem;
  }

  @container (max-width: 700px) {
    :global(.shoe-project) {
      max-width: 9rem;
    }

    :global(.scope-badge-label) {
      max-width: 7rem;
    }

    .shoe-branch-label {
      max-width: 6rem;
    }

    .shoe-report-label {
      min-width: 0;
      max-width: 4.5rem;
    }
  }

  /* Out of room, as measured, in two steps: the tips go first, because they are
     read once, and only then do the rate and the context percent go down to their
     own marks, each of which still says what it is and states its figure under a tap
     or a hover.

     These rules are global on purpose: the stage they key off is put on the row by
     the measurement, not written in this template where the compiler could find it,
     and that same measurement lays the row out for a stage by writing the attribute,
     so what hides a stage's readings is also what measures it. */
  :global([data-shoe-fit='tips'] .shoe-tips),
  :global([data-shoe-fit='readings'] .shoe-tips) {
    display: none;
  }

  :global([data-shoe-fit='readings'] .shoe-generation-label),
  :global([data-shoe-fit='readings'] .context-usage-label),
  :global([data-shoe-fit='readings'] .account-limit-suffix) {
    display: none;
  }

  /* The one read that decides a stage: the row laid out at the width it asks for,
     showing exactly what the stage it is being measured as still shows. Nothing
     paints between the class going on and coming off. */
  :global(.shoe-measuring) {
    flex: none;
    width: max-content;
  }

  @container (max-width: 610px) {
    .shoe-report-label {
      display: none;
    }

    :global(.shoe-identity-location) {
      display: none;
    }
  }

  /* Names give way to marks. The scope keeps its colour bar and the Oven keeps
     its own icon, so both still say which one they are for anyone who hovers. */
  @container (max-width: 420px) {
    :global(.scope-badge-label),
    :global(.oven-segment-label) {
      display: none;
    }

    /* The branch is still here at its narrowest: a shorter name beat none. */
    .shoe-branch-label {
      max-width: 4rem;
    }
  }
</style>
