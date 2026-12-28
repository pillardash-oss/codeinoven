<script lang="ts">
  import CioBookmark from '@pdslng/cio-icon/CioBookmark.svelte'
  import CioCheck from '@pdslng/cio-icon/CioCheck.svelte'
  import CioEye from '@pdslng/cio-icon/CioEye.svelte'
  import CioPin from '@pdslng/cio-icon/CioPin.svelte'
  import CioServer from '@pdslng/cio-icon/CioServer.svelte'
  import CioTabGit from '@pdslng/cio-icon/CioTabGit.svelte'
  import CioTemporaryChat from '@pdslng/cio-icon/CioTemporaryChat.svelte'
  import AgentIcon from '$lib/agent-icons/AgentIcon.svelte'
  import AuthoredWorkMarks from '$lib/components/threads/AuthoredWorkMarks.svelte'
  import ThreadFollowUpMark from '$lib/components/threads/ThreadFollowUpMark.svelte'
  import ThreadNoteMark from '$lib/components/threads/ThreadNoteMark.svelte'
  import StatusBadge from '$lib/components/shared/StatusBadge.svelte'
  import ThreadDropdown from '$lib/components/shared/ThreadDropdown.svelte'
  import ThreadHoverPopover from '$lib/components/shared/ThreadHoverPopover.svelte'
  import { formatDateTime } from '$shared/date-time-format'
  import { createThreadActionsMenu } from '$lib/components/shared/thread-actions-menu.svelte'
  import { createThreadHoverPopover } from '$lib/components/shared/thread-hover-popover.svelte'
  import {
    THREAD_HOVER_POPOVER_SURFACE_CLASS,
    threadHoverPopoverStyle
  } from '$lib/components/shared/thread-hover-popover-layout'
  import ChangeScopeModal from '$lib/components/threads/ChangeScopeModal.svelte'
  import { threadRowPress } from '$lib/thread-row-press.svelte'
  import ThreadIndicatorSlot from '$lib/components/threads/ThreadIndicatorSlot.svelte'
  import Modal from '$lib/components/ui/Modal.svelte'
  import StatusPill from '$lib/components/ui/StatusPill.svelte'
  import ThreadScopeChip from '$lib/components/shared/ThreadScopeChip.svelte'
  import ThreadDeleteConfirm from '$lib/components/ui/ThreadDeleteConfirm.svelte'
  import { LIVE_RAIL_DASH_MS } from '$lib/components/threads/thread-state-marks'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import { longPress } from '$lib/long-press.svelte'
  import { relativeTimeClock } from '$lib/relative-time.svelte'
  import { orchestrationCoordinatorState } from '$lib/stores/orchestration-coordinator.svelte'
  import { reportError } from '$lib/stores/app-errors.svelte'
  import { browserStore } from '$lib/stores/browser-access.svelte'
  import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
  import { preloadThreadConversation } from '$lib/stores/thread-preload'
  import { THREAD_DRAG_TYPE } from '$lib/components/chats/chat-composer-drop-source'
  import VendorIcon from '$lib/vendor-icons/VendorIcon.svelte'
  import { DEFAULT_SCOPE_BUCKET_ID, type Thread } from '$shared/types'
  import { ThreadRowState } from './ThreadRow/thread-row-state.svelte'

  import { Portal } from 'bits-ui'
  import { fade } from 'svelte/transition'
  import { motionDuration } from '$lib/motion'
  import type { Component } from 'svelte'
  import type { Attachment } from 'svelte/attachments'

  interface Props {
    thread: Thread
    selected?: boolean
    /** Dense one/two-line rendering: the pinned section, scope slices, the
     *  board, and every other compact surface. */
    compact?: boolean
    /** Three-line rendering: the sidebar's Threads list and a project's own
     *  thread list. Every other view keeps the one/two-line row. */
    detailed?: boolean
    /** Hide the project name   the surrounding list already names the project
     *  (a project's own thread list sits under its folder). */
    hideProjectName?: boolean
    /** Presentation-only row for searchable thread pickers. */
    picker?: boolean
    /** Surface label for compact switcher rows. */
    pickerBadge?: string
    /** Project icon URL to show before the status indicator. */
    projectIconUrl?: string | null
    /** Mark shown in the project-icon slot when the thread's container has no
     *  project icon of its own   the hidden Chats and Assistant containers. */
    projectIconGlyph?: Component | null
    /** Whether "Change Scope" appears in the actions menu. */
    showChangeScope?: boolean
    /** Hide the scope chip   used when the surrounding view is already scoped. */
    hideScope?: boolean
    /** A branch the surrounding list already names, left off the row when it matches. */
    hideBranch?: string | null
    onOpen?: (t: Thread) => void
    onRename?: (t: Thread, newName: string) => Promise<void>
    onTogglePin?: (t: Thread) => void
    onBookmark?: (t: Thread) => void
    showBookmark?: boolean
    onDelete?: (t: Thread) => Promise<void>
    onFork?: (t: Thread) => void
    /** Optional callback fired when the rename input changes (for move-on-edit behaviour). */
    onRenameInputChange?: (t: Thread) => void
    /** Callback for drag-to-reorder within the same list; position is relative to this item. */
    onMoveThread?: (id: string, targetId: string, position: 'before' | 'after') => void
  }

  let {
    thread,
    selected = false,
    compact = false,
    detailed = false,
    hideProjectName = false,
    picker = false,
    pickerBadge,
    projectIconUrl = null,
    projectIconGlyph = null,
    showChangeScope = true,
    hideScope = false,
    hideBranch = null,
    onOpen = () => {},
    onRename = async () => {},
    onTogglePin = () => {},
    onBookmark = () => {},
    showBookmark = false,
    onDelete = async () => {},
    onFork = () => {},
    onRenameInputChange,
    onMoveThread
  }: Props = $props()

  const componentId = $props.id()
  let renameThreadFormId = $derived(`${componentId}-thread-${thread.id}-rename-form`)

  /** How long the "todo" dot is held after a draft is cleared on send, so the
   *  badge does not flash to the thread's stale status before the harness
   *  confirms the new working state. */
  const DRAFT_GRACE_MS = 2000

  /** Keep the shared clock reading live while this row is on screen. It is one
   *  timer for every row on the list, never one per thread, and it disarms as
   *  soon as the last row unmounts. */
  $effect(() => relativeTimeClock.hold())

  /** The orchestrator mark is read once for the whole app, not once per row: a
   *  row asking is what starts that single read, after first paint. */
  $effect(() => orchestrationCoordinatorState.ensureInitiators())

  let dropIndicator = $state<'before' | 'after' | null>(null)

  function setDragImage(e: DragEvent, label: string): void {
    const ghost = document.createElement('div')
    ghost.textContent = label
    ghost.style.cssText =
      'position:absolute;top:-1000px;left:-1000px;padding:3px 8px;background:var(--color-surface);border:1px solid var(--color-border);font-size:13px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.15)'
    document.body.appendChild(ghost)
    e.dataTransfer!.setDragImage(ghost, 0, 0)
    requestAnimationFrame(() => document.body.removeChild(ghost))
  }

  function handleDragStart(e: DragEvent): void {
    e.dataTransfer!.setData('text/plain', thread.id)
    // The row is also a conversation the composer can be handed as context: the
    // payload is the thread's identity and the title its badge reads, so a drop
    // on the conversation attaches it without a second lookup.
    e.dataTransfer!.setData(
      THREAD_DRAG_TYPE,
      JSON.stringify({
        projectId: thread.projectId,
        threadId: thread.id,
        title: thread.title
      })
    )
    // Both a reorder inside the list and a context attachment on the
    // conversation accept this drag.
    e.dataTransfer!.effectAllowed = 'copyMove'
    setDragImage(e, thread.title)
  }

  function handleDragOver(e: DragEvent): void {
    // A folder/file dragged in from the OS belongs to the sidebar's drop target,
    // not to a thread reorder.
    if (e.dataTransfer?.types.includes('Files')) return
    e.preventDefault()
    if (!onMoveThread) return
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    dropIndicator = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  }

  function handleDrop(e: DragEvent): void {
    if (e.dataTransfer?.types.includes('Files')) return
    e.preventDefault()
    const draggedId = e.dataTransfer!.getData('text/plain')
    if (draggedId && draggedId !== thread.id && onMoveThread) {
      onMoveThread(draggedId, thread.id, dropIndicator ?? 'after')
    }
    dropIndicator = null
  }

  function handleDragLeave(): void {
    dropIndicator = null
  }

  let hovered = $state(false)

  const rowState = new ThreadRowState({
    thread: () => thread,
    selected: () => selected,
    compact: () => compact,
    detailed: () => detailed,
    hideProjectName: () => hideProjectName,
    picker: () => picker,
    projectIconUrl: () => projectIconUrl,
    projectIconGlyph: () => projectIconGlyph,
    hideScope: () => hideScope,
    hideBranch: () => hideBranch,
    hovered: () => hovered
  })

  $effect(() => {
    if (rowState.isTyping) {
      rowState.holdDraftDot()
      return
    }
    if (!rowState.holdingDraft) return
    const timer = setTimeout(() => rowState.releaseDraftDot(), DRAFT_GRACE_MS)
    return () => clearTimeout(timer)
  })
  /** The ellipsis was revealed by a long press, so closing the menu hides it again. */
  let touchRevealed = $state(false)
  let showMenu = $state(false)
  /** The row's info popover, shared with every other surface that shows one. */
  const popover = createThreadHoverPopover({
    isBlocked: () => showMenu,
    onDismiss: () => {
      hovered = false
    }
  })
  /** Debounces the message warmup so a fast mouse pass never fires an IPC call. */
  let preloadTimer: ReturnType<typeof setTimeout> | undefined
  const PRELOAD_DEBOUNCE_MS = 200

  /** Warm the thread's message cache so a click opens without the "Loading
   *  conversation…" spinner. The bounded load is non-destructive and skipped
   *  once the thread has messages (the currently selected row is already
   *  loading through the open view, so it never needs this). The working trace
   *  is warmed in the same pass: a live thread's tail is the only part of its
   *  conversation that is not in the message mirror. */
  function preloadThread(): void {
    if (picker || selected) return
    preloadThreadConversation(thread)
  }

  /**
   * Drop the press mark once the click that follows this release has run.
   *
   * `pointerup` is dispatched before `click`, and the click is what opens the
   * thread: clearing on the release itself would unlight the row for the whole
   * flush the open spends building the conversation, and the row would blink
   * between the two. A task's delay lands after both.
   */
  function settlePressRelease(threadId: string): void {
    setTimeout(() => threadRowPress.release(threadId), 0)
  }

  /** How many harness icons fit on the single bottom line before the +n chip. */
  let visibleHarnessCount = $state(0)
  let harnessRowEl = $state<HTMLSpanElement>()

  const captureHarnessRowElement: Attachment<HTMLSpanElement> = (element) => {
    harnessRowEl = element
    return () => {
      if (harnessRowEl === element) harnessRowEl = undefined
    }
  }

  $effect(() => {
    const row = harnessRowEl
    if (!row) return
    let frame = 0
    const measure = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const total = rowState.harnessIds.length
        if (total === 0) {
          visibleHarnessCount = 0
          return
        }
        // Each icon is 14px with a 4px gap. Show as many harness icons as fit,
        // favouring icons over a +n number; only reserve space for the +n chip
        // once something actually overflows. Never render more icons than fit
        // so overflow-hidden can't clip a partial icon off the edge.
        const ICON = 14
        const GAP = 4
        const PLUS = 22
        const perIcon = ICON + GAP
        let count = Math.floor((row.clientWidth + GAP) / perIcon)
        count = Math.min(total, count)
        if (count < total) {
          const withPlus = Math.floor((row.clientWidth - PLUS + GAP) / perIcon)
          count = Math.max(1, Math.min(total, withPlus))
        }
        visibleHarnessCount = count
      })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  })

  const captureRowElement: Attachment<HTMLDivElement> = (element) => {
    popover.setRow(element)
    return () => popover.setRow(undefined)
  }

  const capturePopoverElement: Attachment<HTMLDivElement> = (element) => {
    popover.setPopover(element)
    return () => popover.setPopover(undefined)
  }

  const actionsMenu = createThreadActionsMenu({
    getThread: () => thread,
    onRename: (t, newName) => onRename(t, newName),
    onTogglePin: (t) => onTogglePin(t),
    onBookmark: (t) => onBookmark(t),
    showBookmark: () => showBookmark,
    onFork: (t) => onFork(t),
    onDelete: (t) => onDelete(t),
    onDeleteError: (error) =>
      reportError(error, 'Could not delete thread', {
        projectId: thread.projectId,
        threadId: thread.id
      }),
    onOpenNotes: (t) => {
      onOpen(t)
      contextSidebarState.openThreadNote(t.projectId, t.id, t.title, {
        edit: true,
        focusEditor: true
      })
    },
    showChangeScope: () => showChangeScope,
    showNotes: () => true,
    showCopyId: () => true
  })

  // ─── Hover interactions ──────────────────────────────────────────────────

  function onRowEnter(): void {
    hovered = true
    popover.enter()
    // Warm the cache early   before the popover (550ms)   so the click path
    // into the thread is already fast by the time the user acts.
    clearTimeout(preloadTimer)
    preloadTimer = setTimeout(preloadThread, PRELOAD_DEBOUNCE_MS)
  }

  function onRowLeave(): void {
    hovered = false
    popover.leave()
    clearTimeout(preloadTimer)
  }

  /**
   * Touch has no hover and no right click, so a long press stands in for both:
   * it reveals the row's ellipsis and opens the same actions menu.
   */
  function openActionsByTouch(): void {
    touchRevealed = true
    hovered = true
    popover.hide()
    showMenu = true
  }

  /** Right-click anywhere on the row opens the actions menu. */
  function openContextMenu(e: MouseEvent): void {
    e.preventDefault()
    e.stopPropagation()
    popover.hide()
    showMenu = true
  }
</script>

{#snippet peekIndicator()}
  {#if browserStore()?.hasThreadPeek(thread.projectId, thread.id)}
    <span
      role="img"
      class="flex shrink-0 items-center text-accent"
      title="Peek open in this thread"
      aria-label="Peek open in this thread"><CioEye size={12} /></span
    >
  {/if}
{/snippet}

{#snippet temporaryChatMarker()}
  {#if rowState.hasTemporaryChat}
    <!-- The context sidebar's temporary-chat tab mark, carried onto the row so a
         side chat is visible from the list that spawned it. It keeps the row's
         neutral icon colour: the dashed circle is the mark, never a hue. -->
    <span
      class="flex shrink-0 items-center text-muted"
      role="img"
      aria-label={rowState.temporaryChatLabel}
      title={rowState.temporaryChatLabel}
    >
      <CioTemporaryChat size={11} strokeWidth={2} aria-hidden="true" />
    </span>
  {/if}
{/snippet}

{#snippet threadStatusSlot(centered: boolean)}
  <span class="relative h-4 w-4 shrink-0">
    <span
      class="absolute inset-0 flex items-center transition-opacity duration-150 {centered
        ? 'justify-center'
        : 'justify-start'} {rowState.pinVisible ? 'opacity-0' : 'opacity-100'}"
      aria-hidden={rowState.pinVisible}
    >
      {#if rowState.badgeProps}
        <StatusBadge
          stage={rowState.badgeProps.stage}
          tone={rowState.badgeProps.tone}
          kind={rowState.badgeProps.kind}
          color={rowState.badgeProps.color}
          variant={rowState.badgeProps.variant ?? 'dot'}
          icon={rowState.badgeProps.icon}
          size="md"
          title={rowState.badgeTitle}
        />
      {:else}
        <span
          class="h-2 w-2 border border-border-strong bg-transparent"
          aria-label={rowState.threadState}
          title={rowState.threadState}
        ></span>
      {/if}
    </span>
    <span
      role="button"
      tabindex={-1}
      class="absolute inset-0 flex items-center justify-center transition-opacity duration-150 hover:bg-overlay {rowState.pinVisible
        ? 'opacity-100'
        : 'pointer-events-none opacity-0'}"
      aria-label={rowState.effectivePinned ? 'Unpin thread' : 'Pin thread'}
      aria-hidden={!rowState.pinVisible}
      title={rowState.effectivePinned ? 'Unpin' : 'Pin'}
      onclick={(e: MouseEvent) => {
        e.stopPropagation()
        onTogglePin(thread)
      }}
      onkeydown={(e: KeyboardEvent) => {
        if (keymapState.matches('thread-pin', e)) {
          e.stopPropagation()
          onTogglePin(thread)
        }
      }}
    >
      {#if thread.bookmarked}<CioBookmark size={11} class="text-accent" />{:else}<CioPin
          size={11}
          class={rowState.effectivePinned ? 'text-accent' : 'text-dimmed'}
        />{/if}
    </span>
  </span>
{/snippet}

{#if picker}
  <div
    class="flex w-full flex-col justify-center gap-1 px-2.5 py-1.5 {compact
      ? 'h-9'
      : 'min-h-11'} text-left transition-colors {selected ? 'bg-selected' : ''}"
    title={rowState.displayTitle}
  >
    <span class="flex w-full min-w-0 items-center gap-2">
      {#if projectIconUrl}
        <img src={projectIconUrl} alt="" class="h-3.5 w-3.5 shrink-0 object-contain" />
      {:else if projectIconGlyph}
        {@const ContainerIcon = projectIconGlyph}
        <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted">
          <ContainerIcon size={12} strokeWidth={1.8} aria-hidden="true" />
        </span>
      {/if}
      <span class="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden="true">
        {#if rowState.badgeProps}
          <StatusBadge
            stage={rowState.badgeProps.stage}
            tone={rowState.badgeProps.tone}
            kind={rowState.badgeProps.kind}
            color={rowState.badgeProps.color}
            variant={rowState.badgeProps.variant ?? 'dot'}
            icon={rowState.badgeProps.icon}
            size="md"
            title={rowState.badgeTitle}
          />
        {:else}
          <span
            class="h-2 w-2 border border-border-strong bg-transparent"
            aria-label={rowState.threadState}
            title={rowState.threadState}
          ></span>
        {/if}
      </span>
      <span
        class="min-w-0 flex-1 truncate text-[0.75rem] {rowState.threadState === 'approval'
          ? 'font-medium text-warning'
          : rowState.threadState === 'unread' || rowState.threadState === 'temporary-unread'
            ? 'font-medium text-foreground'
            : 'text-foreground'}"
      >
        {rowState.displayTitle}
      </span>
      {@render peekIndicator()}
      {#if compact || !rowState.showBottomRow}
        {#if rowState.activeIndicators.length > 0}
          {#each rowState.activeIndicators as live (live)}
            <ThreadIndicatorSlot indicator={live} />
          {/each}
        {:else if rowState.isBusyIndicator && rowState.currentModelProviderName}
          <span class="flex shrink-0 items-center" title={thread.settings?.modelId ?? 'Model'}>
            <VendorIcon
              class="text-muted opacity-50 grayscale"
              name={rowState.currentModelProviderName}
              id={rowState.currentModelProviderId ?? undefined}
              size={13}
            />
          </span>
        {:else}
          <span class="whitespace-nowrap text-[0.625rem] text-dimmed"
            >{rowState.lastActivityAge}</span
          >
        {/if}
      {:else if rowState.currentModelProviderName}
        <span class="flex shrink-0 items-center" title={thread.settings?.modelId ?? 'Model'}>
          <VendorIcon
            class="text-muted opacity-50 grayscale"
            name={rowState.currentModelProviderName}
            id={rowState.currentModelProviderId ?? undefined}
            size={13}
          />
        </span>
      {/if}
      {#if pickerBadge}
        <StatusPill
          ><span class={rowState.lit ? 'text-accent' : undefined}>{pickerBadge}</span></StatusPill
        >
      {/if}
      {#if rowState.lit}
        <CioCheck size={13} class="shrink-0 text-primary" />
      {/if}
    </span>

    {#if rowState.showBottomRow && !compact}
      <!-- Scope is the track that gives way: the harness track keeps its icons
           (`max-content` minimum) and the marks track keeps its own content, so
           a crowded row narrows the scope instead of overlapping it. -->
      <span
        class="grid w-full min-w-0 grid-cols-[minmax(max-content,1fr)_minmax(0,max-content)_minmax(max-content,1fr)] items-center gap-1.5"
      >
        {#if rowState.harnessIds.length > 0}
          <span class="col-start-1 flex min-w-0 items-center gap-1 overflow-hidden">
            {#each rowState.harnessIds.slice(0, 3) as harnessId (harnessId)}
              <AgentIcon
                class="opacity-50 grayscale"
                agentId={harnessId}
                label={rowState.harnessName(harnessId)}
                size={14}
              />
            {/each}
            {#if rowState.harnessIds.length > 3}
              <span class="shrink-0 text-[0.625rem] tabular-nums text-dimmed">
                +{rowState.harnessIds.length - 3}
              </span>
            {/if}
          </span>
        {/if}

        <ThreadScopeChip {thread} classes="col-start-2 pb-1 pt-0.5" />

        <span class="col-start-3 flex min-w-0 items-center justify-end gap-1 overflow-hidden">
          {#if rowState.isRemote}
            <span
              class="flex h-3 w-3 shrink-0 items-center justify-center text-muted"
              title={`Oven: ${rowState.oven?.name ?? 'unknown'}`}
              aria-label={`Oven: ${rowState.oven?.name ?? 'unknown'}`}
            >
              {#if rowState.oven?.iconUrl}
                <img
                  src={rowState.oven.iconUrl}
                  alt=""
                  class="h-3 w-3 object-contain"
                  draggable="false"
                />
              {:else}
                <CioServer size={11} class="shrink-0" />
              {/if}
            </span>
          {/if}
          {#if rowState.branch}
            <span
              class="flex min-w-0 items-center gap-1 text-[0.625rem] text-muted"
              title={`Branch: ${rowState.branch}`}
            >
              <CioTabGit size={10} class="shrink-0" aria-hidden="true" />
              <span>{rowState.branchLabel}</span>
            </span>
          {/if}
          <ThreadFollowUpMark threadId={thread.id} />
          <ThreadNoteMark threadId={thread.id} />
          <AuthoredWorkMarks kinds={rowState.authoredWorkKinds} />
          {#each rowState.activeIndicators as live (live)}
            <ThreadIndicatorSlot indicator={live} />
          {/each}
          {#if rowState.activeIndicators.length === 0}
            <span class="whitespace-nowrap text-[0.625rem] text-dimmed"
              >{rowState.lastActivityAge}</span
            >
          {/if}
        </span>
      </span>
    {/if}
  </div>
{/if}

<div
  {@attach captureRowElement}
  {@attach longPress({ onLongPress: openActionsByTouch, enabled: !picker })}
  class="@container/row relative {picker ? 'hidden' : ''}"
  role="listitem"
  data-thread-row={thread.id}
  aria-hidden={picker}
  draggable={!picker}
  ondragstart={handleDragStart}
  ondragover={handleDragOver}
  ondrop={handleDrop}
  ondragleave={handleDragLeave}
  onmouseenter={onRowEnter}
  onmouseleave={onRowLeave}
>
  <!-- Stable drop indicator   always rendered, opacity toggled to avoid layout shift -->
  <div
    class="pointer-events-none absolute left-0 right-0 top-0 h-[2px] transition-opacity duration-100 {dropIndicator ===
    'before'
      ? 'bg-primary opacity-100'
      : 'opacity-0'}"
  ></div>
  <div
    class="pointer-events-none absolute bottom-0 left-0 right-0 h-[2px] transition-opacity duration-100 {dropIndicator ===
    'after'
      ? 'bg-primary opacity-100'
      : 'opacity-0'}"
  ></div>
  <button
    class="relative flex w-full flex-col text-left transition-colors {rowState.rowLayoutClass} {rowState.lit
      ? 'bg-selected ring-1 ring-border-strong ring-inset'
      : 'hover:bg-elevated'}"
    style={rowState.rowTintStyle}
    title={rowState.displayTitle}
    aria-current={rowState.lit ? 'true' : undefined}
    onpointerdown={() => {
      threadRowPress.press(thread.id)
      preloadThread()
    }}
    onpointerup={() => settlePressRelease(thread.id)}
    onpointercancel={() => settlePressRelease(thread.id)}
    onpointerleave={() => settlePressRelease(thread.id)}
    onclick={() => {
      popover.hide()
      onOpen(thread)
    }}
    oncontextmenu={openContextMenu}
  >
    {#if detailed}
      <!-- State mark: one column holding the pin, then the glyph, then the rail.
           The rail is the thread's primary status and always speaks for the
           thread itself; the glyph above it is the secondary status, the thing
           waiting on the thread, and falls back to the primary when nothing
           waits. Both are one centred column, so the title's gutter stays flush
           and even.
           A settled thread draws no rail at all: with nothing left to do it
           should attract no attention, so its row shows the glyph alone.
           While work is running the rail is live: its dashes light from the
           bottom of the column to the top, one whole dash at a time, and the
           working mark drops its own glyph for it, so the column is the pin and
           then one tall column of dashes coming alight. The state reads as work
           in progress rather than as a pictogram describing it.
           The pin is a real control at the top of the column, lit while the
           pointer is on the row or while the thread is pinned, so pinning is
           never hidden behind the context menu alone. -->
      {#if rowState.spineVisible}
        <span
          class="pointer-events-none absolute inset-y-0 left-0 flex w-[1.125rem] flex-col items-center pt-1.5 {rowState.spineRailVisible
            ? ''
            : 'justify-center pt-0'}"
          transition:fade={{ duration: motionDuration(180) }}
        >
          {#if rowState.spineGlyphVisible}
            <span
              class="flex h-[0.875rem] w-[0.875rem] flex-none items-center justify-center opacity-60"
              style="color: {rowState.glyphMark.colour};"
              role="img"
              title={rowState.markLabel}
              aria-label={rowState.markLabel}
            >
              <rowState.GlyphMarkIcon size={14} strokeWidth={1.8} aria-hidden="true" />
            </span>
          {/if}
          {#if rowState.spineRailVisible}
            {#if rowState.spineRailOnLiveGrid}
              <!-- The spine: short dashes, never more than four, on a grid that
                 divides the rail's own box. `bind:clientHeight` is what hands the
                 grid its count, and it is the measured height of the box, not a
                 guess at it.
                 Work this window drives climbs the dashes: the light is a clip
                 stepped to the same grid, which is what keeps a step from stopping
                 half way through a dash and stretching it. The box, the row and
                 every row under it stay put, because only the light inside the box
                 moves.
                 Work another instance drives, and a draft waiting on a settled
                 thread, stand the same dashes full: no track, no motion.
                 The label sits on this box only when it is the row's whole mark. A
                 row that also draws a glyph says its state there, and a second copy
                 here would have the reader hear it twice. -->
              <span
                class="relative mt-px min-h-[0.3125rem] w-[0.875rem] flex-1 opacity-60"
                bind:clientHeight={rowState.spineRailHeight}
                role={rowState.spineGlyphVisible ? undefined : 'img'}
                title={rowState.spineGlyphVisible ? undefined : rowState.markLabel}
                aria-label={rowState.spineGlyphVisible ? undefined : rowState.markLabel}
              >
                {#if rowState.spineRailClimbs}
                  <span
                    class="absolute inset-0"
                    style="background: {rowState.spineTrackPaint};"
                    aria-hidden="true"
                  ></span>
                  <span
                    class="spine-lit absolute inset-0"
                    style="background: {rowState.spineLivePaint}; --spine-steps: {rowState.spineDashCount}; --spine-beat: {LIVE_RAIL_DASH_MS /
                      1000}s;"
                    aria-hidden="true"
                  ></span>
                {:else}
                  <span
                    class="absolute inset-0"
                    style="background: {rowState.spineLivePaint};"
                    aria-hidden="true"
                  ></span>
                {/if}
              </span>
            {:else}
              <span
                class="mt-px min-h-[0.3125rem] w-[0.875rem] flex-1 opacity-60"
                style="background: {rowState.spineRailPaint};"
                aria-hidden="true"
              ></span>
            {/if}
          {/if}
        </span>
      {/if}
    {/if}
    <!-- Clear gradient bottom edge so a row's end is obvious even with 2-colour rows -->
    <span
      class="pointer-events-none absolute inset-x-0 bottom-0 h-px"
      aria-hidden="true"
      style="background: linear-gradient(to right, transparent, var(--color-border-strong), transparent);"
    ></span>
    {#if !detailed}
      <!-- One/two-line row: every view except the Threads list and a project's
           own thread list -->
      <span class="flex w-full min-w-0 items-center gap-2">
        <!-- Project icon -->
        {#if projectIconUrl}
          <img src={projectIconUrl} alt="" class="h-3.5 w-3.5 shrink-0 object-contain" />
        {:else if projectIconGlyph}
          {@const ContainerIcon = projectIconGlyph}
          <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted">
            <ContainerIcon size={12} strokeWidth={1.8} aria-hidden="true" />
          </span>
        {/if}

        <!-- State indicator / pin toggle   fixed slot, opacity crossfade, zero layout shift -->
        {@render threadStatusSlot(Boolean(projectIconUrl || projectIconGlyph))}

        <span class="flex min-w-0 flex-1 flex-col">
          <span class="line-clamp-2 min-w-0 break-words text-[0.75rem] {rowState.titleClass}">
            {rowState.displayTitle}
          </span>
        </span>
        {@render peekIndicator()}

        <!-- Single-line default: time rides on the top line, swapped for the
           working model's provider icon while the thread is working -->
        {#if !rowState.showBottomRow}
          {#if rowState.activeIndicators.length > 0}
            {#each rowState.activeIndicators as live (live)}
              <ThreadIndicatorSlot indicator={live} />
            {/each}
          {:else if rowState.isBusyIndicator && rowState.currentModelProviderName}
            <span
              class="flex shrink-0 items-center transition-opacity duration-150 {hovered
                ? 'opacity-0'
                : 'opacity-100'}"
              aria-hidden={hovered}
              title={thread.settings?.modelId ?? 'Model'}
            >
              <VendorIcon
                class="text-muted opacity-50 grayscale"
                name={rowState.currentModelProviderName}
                id={rowState.currentModelProviderId ?? undefined}
                size={13}
              />
            </span>
          {:else}
            <span
              class="whitespace-nowrap text-[0.625rem] text-dimmed transition-opacity duration-150 {hovered
                ? 'opacity-0'
                : 'opacity-100'}"
              aria-hidden={hovered}>{rowState.lastActivityAge}</span
            >
          {/if}
        {:else}
          <!-- Current working / last worked model   provider icon alone -->
          {#if rowState.currentModelProviderName}
            <span
              class="flex shrink-0 items-center transition-opacity duration-150 {hovered
                ? 'opacity-0'
                : 'opacity-100'}"
              aria-hidden={hovered}
              title={thread.settings?.modelId ?? 'Model'}
            >
              <VendorIcon
                class="text-muted opacity-50 grayscale"
                name={rowState.currentModelProviderName}
                id={rowState.currentModelProviderId ?? undefined}
                size={13}
              />
            </span>
          {/if}
        {/if}
      </span>

      {#if rowState.showBottomRow}
        <!-- Bottom line: harnesses (left), scope (center), time (right) -->
        <span
          class="grid w-full min-w-0 items-center gap-3 {rowState.harnessIds.length > 0
            ? 'grid-cols-[minmax(3.2rem,1fr)_minmax(0,max-content)_minmax(max-content,1fr)]'
            : 'grid-cols-[minmax(0,1fr)_minmax(0,max-content)_minmax(max-content,1fr)]'}"
        >
          {#if rowState.dispatchBadge || rowState.harnessIds.length > 0}
            <span
              {@attach captureHarnessRowElement}
              class="col-start-1 flex min-w-0 items-center gap-1 overflow-hidden"
            >
              {#if rowState.dispatchBadge}
                <span
                  class="truncate text-[0.625rem] text-muted"
                  title={rowState.dispatchBadge.title}>{rowState.dispatchBadge.label}</span
                >
              {/if}
              {#each rowState.harnessIds.slice(0, visibleHarnessCount) as harnessId (harnessId)}
                <AgentIcon
                  class="opacity-50 grayscale"
                  agentId={harnessId}
                  label={rowState.harnessName(harnessId)}
                  size={14}
                />
              {/each}
              {#if visibleHarnessCount < rowState.harnessIds.length}
                <span class="shrink-0 text-[0.625rem] tabular-nums text-dimmed">
                  +{rowState.harnessIds.length - visibleHarnessCount}
                </span>
              {/if}
            </span>
          {/if}

          {#if !hideScope}
            <ThreadScopeChip {thread} classes="col-start-2 max-w-[7rem] pb-1 pt-0.5" />
          {/if}

          <span class="col-start-3 flex min-w-0 items-center justify-end gap-1 overflow-hidden">
            {#if rowState.isRemote}
              <span
                class="flex h-3 w-3 shrink-0 items-center justify-center text-muted"
                title={`Oven: ${rowState.oven?.name ?? 'unknown'}`}
                aria-label={`Oven: ${rowState.oven?.name ?? 'unknown'}`}
              >
                {#if rowState.oven?.iconUrl}
                  <img
                    src={rowState.oven.iconUrl}
                    alt=""
                    class="h-3 w-3 object-contain"
                    draggable="false"
                  />
                {:else}
                  <CioServer size={11} class="shrink-0" />
                {/if}
              </span>
            {/if}
            {#if rowState.branch}
              <span
                class="flex min-w-0 items-center gap-1 text-[0.625rem] text-muted"
                title={`Branch: ${rowState.branch}`}
              >
                <CioTabGit size={10} class="shrink-0" aria-hidden="true" />
                <span>{rowState.branchLabel}</span>
              </span>
            {/if}
            <ThreadFollowUpMark threadId={thread.id} />
            <ThreadNoteMark threadId={thread.id} />
            {@render temporaryChatMarker()}
            <AuthoredWorkMarks kinds={rowState.authoredWorkKinds} />
            {#each rowState.activeIndicators as live (live)}
              <ThreadIndicatorSlot indicator={live} />
            {/each}
            {#if rowState.activeIndicators.length === 0}
              <span
                class="whitespace-nowrap text-[0.625rem] text-dimmed transition-opacity duration-150 {hovered
                  ? 'opacity-0'
                  : 'opacity-100'}"
                aria-hidden={hovered}>{rowState.lastActivityAge}</span
              >
            {/if}
          </span>
        </span>
      {/if}
    {:else}
      <!-- Primary line: the title, and the end slot. The rail down the left edge
           carries the state, so this line spends its width on one thing: every
           live action the thread has, else the word for a state that wants the
           user, else the age. Pinning is not here: the row's context menu and
           the pin keymap already do it, so the line keeps no reserved space. -->
      <span class="flex w-full min-w-0 items-center gap-2">
        <span class="line-clamp-2 min-w-0 flex-1 break-words text-[0.75rem] {rowState.titleClass}"
          >{rowState.displayTitle}</span
        >
        {@render peekIndicator()}
        {#if rowState.activeIndicators.length > 0}
          <!-- Every live action the thread has, not only the loudest one. A thread
               can be recording while a browser tab of its own plays sound, and
               the row must be able to say both at once. -->
          {#each rowState.activeIndicators as live (live)}
            <span class="flex shrink-0 items-center">
              <ThreadIndicatorSlot indicator={live} />
            </span>
          {/each}
        {:else if rowState.stateWord}
          <!-- A state that wants the user says so in a word. The hue fills the
               stamp; the letters stay in the foreground colour, so contrast
               never depends on an amber or a violet passing AA. -->
          <span
            class="flex shrink-0 items-center border-l-2 bg-elevated py-0.5 pl-1 pr-1.5 text-[0.5625rem] font-bold uppercase tracking-[0.08em] text-foreground"
            style="border-left-color: {rowState.stateWord.color};"
          >
            {rowState.stateWord.label}
          </span>
        {:else if rowState.currentModelProviderName}
          <!-- The mark of the model that ran this thread. It sits here whenever
               nothing louder owns the slot, and the age has the meta line below,
               so both are on the row at once instead of one displacing the
               other. -->
          <span
            class="flex shrink-0 items-center transition-opacity duration-150 {hovered
              ? 'opacity-0'
              : 'opacity-100'}"
            aria-hidden={hovered}
            title={thread.settings?.modelId ?? 'Model'}
          >
            <VendorIcon
              class="text-muted opacity-50 grayscale"
              name={rowState.currentModelProviderName}
              id={rowState.currentModelProviderId ?? undefined}
              size={13}
            />
          </span>
        {:else if !rowState.hasRowExtras}
          <span
            class="shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums text-muted transition-opacity duration-150 {hovered
              ? 'opacity-0'
              : 'opacity-100'}"
            aria-hidden={hovered}
            title={`Edited ${formatDateTime(thread.lastActivity)}`}>{rowState.lastActivityAge}</span
          >
        {/if}
        {#if rowState.hasRowExtras && rowState.activeIndicators.length === 0 && !rowState.stateWord}
          <!-- The footer that carries the age hides in a narrow sidebar, so the age
               moves up here and the row never loses when it was last touched. -->
          <span
            class="shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums text-muted @[16rem]/row:hidden"
            title={`Edited ${formatDateTime(thread.lastActivity)}`}>{rowState.lastActivityAge}</span
          >
        {/if}
      </span>

      {#if rowState.hasRowExtras}
        <!-- Footer line: what the thread runs with on the left, then where it
             runs, its rowState.branch, every marker it carries and its last-edited time
             on the right. Both tracks reserve their own content width
             (`max-content` minimum), so neither the harness icons nor the marks
             can be squeezed or overlapped. The scope is no longer here: it moved
             up to the context line, where it belongs with the rowState.project name. -->
        <!-- In a narrow sidebar the footer yields to the title, so the row spends
             its height on the one thing the user reads. -->
        <span
          class="hidden w-full @[16rem]/row:grid min-w-0 grid-cols-[minmax(0,1fr)_max-content] items-center gap-2 overflow-hidden"
        >
          {#if rowState.dispatchBadge || rowState.harnessIds.length > 0 || rowState.showProjectMeta || rowState.scopeVisible || rowState.pinMarkVisible}
            <span class="col-start-1 flex min-w-0 items-center gap-1.5 overflow-hidden">
              {#if rowState.pinMarkVisible}
                <!-- Pin and bookmark live here, at the head of the line the user
                     already reads, so the one gesture they want is on the mark
                     itself. A role="button" span, not a real <button>: the whole
                     row is one already, and a button cannot be nested. The
                     `tabindex={-1}` keeps it out of the tab order for the same
                     reason, and the row's `thread-pin` keymap binding handles
                     the key. -->
                <span
                  role="button"
                  tabindex={-1}
                  class="flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center text-thread-pinned hover:bg-overlay"
                  aria-label={thread.bookmarked ? 'Remove bookmark' : 'Unpin thread'}
                  title={thread.bookmarked ? 'Remove bookmark' : 'Unpin'}
                  onclick={(e: MouseEvent) => {
                    e.stopPropagation()
                    // One handler for both marks: the pin toggle already knows
                    // that a bookmarked thread is un-bookmarked first, which is
                    // the only removal path the sidebar implements. `onBookmark`
                    // only ever sets the bookmark, so calling it here was a
                    // button that did nothing.
                    onTogglePin(thread)
                  }}
                  onkeydown={(e: KeyboardEvent) => {
                    if (!keymapState.matches('thread-pin', e)) return
                    e.stopPropagation()
                    onTogglePin(thread)
                  }}
                >
                  {#if thread.bookmarked}
                    <CioBookmark size={11} aria-hidden="true" />
                  {:else}
                    <CioPin size={11} fill="currentColor" aria-hidden="true" />
                  {/if}
                </span>
              {/if}
              {#if rowState.showProjectMeta}
                <span
                  class="flex items-center gap-1 text-[0.625rem] text-muted"
                  title={rowState.projectName ?? undefined}
                >
                  {#if projectIconUrl}
                    <img
                      src={projectIconUrl}
                      alt=""
                      class="h-3.5 w-3.5 shrink-0 object-contain"
                      draggable="false"
                    />
                  {:else if projectIconGlyph}
                    {@const ContainerIcon = projectIconGlyph}
                    <span class="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                      <ContainerIcon size={12} strokeWidth={1.8} aria-hidden="true" />
                    </span>
                  {/if}
                  {#if rowState.projectName && !hideProjectName}
                    <span class="min-w-0 truncate">{rowState.projectName}</span>
                  {/if}
                </span>
              {/if}
              {#if rowState.scopeVisible}
                <ThreadScopeChip {thread} classes="shrink max-w-[6.5rem]" />
              {/if}
              {#if rowState.dispatchBadge}
                <span
                  class="truncate text-[0.625rem] text-muted"
                  title={rowState.dispatchBadge.title}>{rowState.dispatchBadge.label}</span
                >
              {/if}
              {#each rowState.harnessIds.slice(0, rowState.MAX_HARNESS_ICONS) as harnessId (harnessId)}
                <AgentIcon
                  class="opacity-50 grayscale"
                  agentId={harnessId}
                  label={rowState.harnessName(harnessId)}
                  size={14}
                />
              {/each}
              {#if rowState.harnessIds.length > rowState.MAX_HARNESS_ICONS}
                <span class="shrink-0 text-[0.625rem] tabular-nums text-dimmed"
                  >+{rowState.harnessIds.length - rowState.MAX_HARNESS_ICONS}</span
                >
              {/if}
            </span>
          {/if}
          <span class="col-start-2 flex min-w-0 items-center justify-end gap-1.5 overflow-hidden">
            {#if rowState.isRemote}
              <span
                class="flex h-3 w-3 shrink-0 items-center justify-center text-muted"
                title={`Oven: ${rowState.oven?.name ?? 'unknown'}`}
                aria-label={`Oven: ${rowState.oven?.name ?? 'unknown'}`}
              >
                {#if rowState.oven?.iconUrl}
                  <img
                    src={rowState.oven.iconUrl}
                    alt=""
                    class="h-3 w-3 object-contain"
                    draggable="false"
                  />
                {:else}
                  <CioServer size={11} class="shrink-0" />
                {/if}
              </span>
            {/if}
            {#if rowState.branch}
              <span
                class="flex min-w-0 items-center gap-0.5 text-[0.625rem] text-muted"
                title={`Branch: ${rowState.branch}`}
              >
                <CioTabGit size={10} class="shrink-0" aria-hidden="true" />
                <!-- The branch keeps its text until the row genuinely runs out:
                     its track is max-content, so only a name longer than this
                     cap truncates. It used to lose characters while the row
                     still had room to give. -->
                <span class="max-w-[10rem] truncate">{rowState.branchLabel}</span>
              </span>
            {/if}
            <ThreadFollowUpMark threadId={thread.id} />
            <ThreadNoteMark threadId={thread.id} />
            {@render temporaryChatMarker()}
            <AuthoredWorkMarks kinds={rowState.authoredWorkKinds} />
            <span
              class="shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums text-muted"
              title={`Edited ${formatDateTime(thread.lastActivity)}`}
              >{rowState.lastActivityAge}</span
            >
          </span>
        </span>
      {/if}
    {/if}

    <!-- Ellipsis   far right, vertically centered across the whole row, shown on hover -->
    <span
      class="absolute right-1 top-1/2 flex -translate-y-1/2 items-center transition-opacity duration-150 {hovered
        ? 'opacity-100'
        : 'pointer-events-none opacity-0'}"
      aria-hidden={!hovered}
    >
      <ThreadDropdown
        bind:open={showMenu}
        items={actionsMenu.items}
        vertical={compact ? rowState.showBottomRow : true}
        onOpen={() => {
          popover.hide()
        }}
        onClose={() => {
          if (!touchRevealed) return
          touchRevealed = false
          hovered = false
        }}
      />
    </span>
  </button>

  <!-- Hover popover with thread info -->
  {#if popover.visible}
    <Portal>
      <div
        {@attach capturePopoverElement}
        class={THREAD_HOVER_POPOVER_SURFACE_CLASS}
        style={threadHoverPopoverStyle(popover.position.x, popover.position.y)}
      >
        <ThreadHoverPopover
          {thread}
          isWorking={rowState.isWorking}
          waitsOnSubagents={rowState.waitsOnSubagents}
          isRetryPaused={rowState.isRetryPaused}
          stageLabel={rowState.stageLabel}
          threadState={rowState.secondaryStatus === 'scheduled'
            ? 'scheduled'
            : rowState.threadState}
          isForeignRun={rowState.isForeignRun}
        />
      </div>
    </Portal>
  {/if}
</div>

{#if actionsMenu.renameError}
  <div class="fixed bottom-4 right-4 z-60 bg-danger px-4 py-2 text-sm text-on-danger shadow-lg">
    {actionsMenu.renameError}
  </div>
{/if}

<Modal open={actionsMenu.showRenameModal} title="Rename Thread" onClose={actionsMenu.cancelRename}>
  <form
    id={renameThreadFormId}
    class="space-y-4"
    onsubmit={(e: SubmitEvent) => {
      e.preventDefault()
      void actionsMenu.confirmRename()
    }}
  >
    <div>
      <label class="mb-1 block text-xs font-medium text-muted" for="thread-rename-input"
        >Title</label
      >
      <input
        id="thread-rename-input"
        type="text"
        class="w-full border bg-elevated px-3 py-2 text-sm text-foreground placeholder:text-dimmed"
        bind:value={actionsMenu.renameValue}
        oninput={() => onRenameInputChange?.(thread)}
      />
    </div>
  </form>

  {#snippet footer()}
    <button
      type="button"
      class="px-3 py-2 text-sm text-muted transition-colors hover:bg-elevated"
      onclick={actionsMenu.cancelRename}
    >
      Cancel
    </button>
    <button
      type="submit"
      form={renameThreadFormId}
      class="bg-primary px-4 py-2 text-sm font-medium text-on-primary transition-colors hover:bg-primary-hover"
      disabled={!actionsMenu.renameValue.trim()}
    >
      Save
    </button>
  {/snippet}
</Modal>

<ThreadDeleteConfirm
  open={actionsMenu.showDeleteModal}
  threadTitle={thread.title}
  onClose={actionsMenu.cancelDelete}
  onConfirm={actionsMenu.confirmDelete}
/>

{#if actionsMenu.showChangeScopeModal && !picker}
  <ChangeScopeModal
    open={actionsMenu.showChangeScopeModal}
    onClose={actionsMenu.cancelChangeScope}
    threadId={thread.id}
    projectId={thread.projectId}
    currentBucketId={thread.scopeBucketId ?? DEFAULT_SCOPE_BUCKET_ID}
  />
{/if}

<style>
  /*
   * Live work. The rail's dashes are drawn by the row; this is only the light that
   * climbs them. The light spans the whole cycle: one whole dash at a time from the
   * bottom to the top, and the top dash hands straight over to the bottom one. There
   * is no beat at the top and no beat of dark holding the restart back, because both
   * read as an invisible fifth dash waiting its turn: 1, 2, 3, 4, 1, 2, 3, 4.
   *
   * One dash per `LIVE_RAIL_DASH_MS`, whatever the count, so a two-dash rail keeps
   * the same rhythm as a four-dash one. The count is measured off the rail's own
   * height (`liveRailDashCount`) and handed to this rule by the markup, along with
   * the beat. Steps, not a smooth sweep: a light that moved continuously would leave
   * the dash it is passing half lit and half stretched.
   *
   * A clip animates no box, so nothing in the row or the list below it moves while
   * the light climbs, and the browser only has to repaint this one small column when
   * a step lands.
   */
  @keyframes cio-spine-light {
    0% {
      clip-path: inset(100% 0 0 0);
    }
    100% {
      clip-path: inset(0 0 0 0);
    }
  }

  .spine-lit {
    clip-path: inset(100% 0 0 0);
    animation: cio-spine-light calc(var(--spine-steps, 4) * var(--spine-beat, 0.45s))
      steps(var(--spine-steps, 4), start) infinite;
  }

  /* Reduced motion keeps the state and drops the loop: every dash stands lit, so
     the rail is the whole dashed spine in the working colour, still. */
  @media (prefers-reduced-motion: reduce) {
    .spine-lit {
      clip-path: none;
      animation: none;
    }
  }
</style>
