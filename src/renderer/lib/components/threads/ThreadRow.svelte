<script lang="ts">
  import CioBookmark from '@pdslng/cio-icon/CioBookmark.svelte'
  import CioCheck from '@pdslng/cio-icon/CioCheck.svelte'
  import CioEye from '@pdslng/cio-icon/CioEye.svelte'
  import CioPin from '@pdslng/cio-icon/CioPin.svelte'
  import CioServer from '@pdslng/cio-icon/CioServer.svelte'
  import CioTabGit from '@pdslng/cio-icon/CioTabGit.svelte'
  import CioTemporaryChat from '@pdslng/cio-icon/CioTemporaryChat.svelte'
  import AgentIcon from '$lib/agent-icons/AgentIcon.svelte'
  import { agentDisplayName } from '$lib/agent-icons/agent-display-name'
  import AuthoredWorkMarks from '$lib/components/threads/AuthoredWorkMarks.svelte'
  import ThreadFollowUpMark from '$lib/components/threads/ThreadFollowUpMark.svelte'
  import ThreadNoteMark from '$lib/components/threads/ThreadNoteMark.svelte'
  import StatusBadge from '$lib/components/shared/StatusBadge.svelte'
  import ThreadDropdown from '$lib/components/shared/ThreadDropdown.svelte'
  import ThreadHoverPopover from '$lib/components/shared/ThreadHoverPopover.svelte'
  import { formatCompactAge, formatDateTime } from '$shared/date-time-format'
  import { createThreadActionsMenu } from '$lib/components/shared/thread-actions-menu.svelte'
  import { createThreadHoverPopover } from '$lib/components/shared/thread-hover-popover.svelte'
  import {
    THREAD_HOVER_POPOVER_SURFACE_CLASS,
    threadHoverPopoverStyle
  } from '$lib/components/shared/thread-hover-popover-layout'
  import ChangeScopeModal from '$lib/components/threads/ChangeScopeModal.svelte'
  import { threadRowPress } from '$lib/thread-row-press.svelte'
  import ThreadIndicatorSlot from '$lib/components/threads/ThreadIndicatorSlot.svelte'
  import {
    durableThreadIndicators,
    threadUsesEngineeringTooling,
    type ThreadIndicator
  } from '$lib/components/threads/thread-indicator'
  import {
    LIVE_RAIL_DASH_MS,
    liveRailDashCount,
    liveRailPaint,
    markDrawsGlyph,
    markRailClimbs,
    markRailStandsLit,
    RAIL_TRACK_INK,
    railPaint,
    THREAD_FOREIGN_MARK,
    threadRailMark,
    threadSecondaryMark,
    threadStateMark,
    type ThreadRowSecondary
  } from '$lib/components/threads/thread-state-marks'
  import Modal from '$lib/components/ui/Modal.svelte'
  import StatusPill from '$lib/components/ui/StatusPill.svelte'
  import ThreadScopeChip from '$lib/components/shared/ThreadScopeChip.svelte'
  import ThreadDeleteConfirm from '$lib/components/ui/ThreadDeleteConfirm.svelte'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import { longPress } from '$lib/long-press.svelte'
  import { relativeTimeClock } from '$lib/relative-time.svelte'
  import { speechController } from '$lib/speech/speech-controller.svelte'
  import { agentRuns } from '$lib/stores/agent-runs.svelte'
  import { orchestrationCoordinatorState } from '$lib/stores/orchestration-coordinator.svelte'
  import { pawnAgentsState } from '$lib/stores/pawn-agents.svelte'
  import { reportError } from '$lib/stores/app-errors.svelte'
  import { backgroundWork } from '$lib/stores/background-work.svelte'
  import { browserStore } from '$lib/stores/browser-access.svelte'
  import { browserAudio } from '$lib/stores/browser-audio.svelte'
  import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
  import { effectiveThreadTitle } from '$lib/stores/draft-label'
  import { foreignRuns } from '$lib/stores/foreign-runs.svelte'
  import { pipState } from '$lib/stores/pip.svelte'
  import { displayAvailability } from '$lib/stores/display-availability.svelte'
  import { providerCatalog } from '$lib/stores/provider-catalog.svelte'
  import { rendererRecovery } from '$lib/stores/renderer-recovery.svelte'
  import { scopeState } from '$lib/stores/scope.svelte'
  import { ovens } from '$lib/stores/ovens.svelte'
  import { temporaryChatUnread } from '$lib/stores/temporary-chat-unread.svelte'
  import { preloadThreadConversation } from '$lib/stores/thread-preload'
  import { threadNotesState } from '$lib/stores/thread-notes.svelte'
  import { threadMessages } from '$lib/stores/thread-messages.svelte'
  import { isThreadLiveWorking } from '$lib/thread-status-badge'
  import { threadScopeBucket } from '$lib/threads/thread-scope'
  import { THREAD_DRAG_TYPE } from '$lib/components/chats/chat-composer-drop-source'
  import VendorIcon from '$lib/vendor-icons/VendorIcon.svelte'
  import { threadStatusPolicy, settledThreadReadsUnread } from '$shared/thread-status-policy'
  import { resolveModelProvider } from '$shared/provider-identity'
  import type { Thread } from '$shared/types'
  import {
    coordinatorHasUnreadWorkers,
    DEFAULT_SCOPE_BUCKET_ID,
    isOrchestrationChildThread
  } from '$shared/types'
  import { delegatesAwaitingUser, delegatesWorking } from '$lib/thread-delegate-activity'
  import { LOCAL_OVEN_ID } from '$shared/ovens'
  import { dispatchBadgeFor } from './thread-dispatch-badge'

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

  /** Title shown in the UI   the real title once generated, else a draft label. */
  let displayTitle = $derived(effectiveThreadTitle(thread))

  /** Project that owns this thread, resolved for the row's meta line. Hidden
   *  containers (Chats, Assistant) have no project record, so the name falls
   *  back to nothing and only the glyph shows. */
  let project = $derived(
    scopeState.projectRecords.find((candidate) => candidate.id === thread.projectId) ?? null
  )
  let projectName = $derived(project?.name ?? null)

  /** Live temporary (side) chats hanging off this thread. A side chat is
   *  conversation started off this thread, so the row marks it wherever the row
   *  is shown. The mark is a fact about the thread, never a control: clicking
   *  the row already opens the thread the side chat hangs off. */
  let temporaryChats = $derived(contextSidebarState.temporaryChatsFor(thread.projectId, thread.id))
  let hasTemporaryChat = $derived(temporaryChats.length > 0)
  let temporaryChatLabel = $derived(
    temporaryChats.length > 1 ? `${temporaryChats.length} temporary chats` : 'Temporary chat'
  )

  /** How long the "todo" dot is held after a draft is cleared on send, so the
   *  badge does not flash to the thread's stale status before the harness
   *  confirms the new working state. */
  const DRAFT_GRACE_MS = 2000

  let effectivePinned = $derived(thread.pinned)

  /** The row's last-activity stamp, measured against the shared clock rather
   *  than the instant this row last happened to render. A quiet thread used to
   *  keep claiming "Now" until something unrelated re-rendered the row. */
  let lastActivityAge = $derived(formatCompactAge(thread.lastActivity, relativeTimeClock.now))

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

  /** Distinct harnesses used in this thread's session, newest first. */
  let harnessIds = $derived.by((): string[] => {
    // Defensive dedupe: a harness may appear more than once in the source data
    // (rows without usage-table entries), and a keyed each
    // block over it must never see the same key twice.
    const ids = Array.from(new Set(thread.usedHarnessIds ?? []))
    if (thread.settings?.harnessId && !ids.includes(thread.settings.harnessId)) {
      return [...ids, thread.settings.harnessId]
    }
    return ids
  })

  /** How many harness icons fit on the single bottom line before the +n chip. */
  let visibleHarnessCount = $state(0)
  let harnessRowEl = $state<HTMLSpanElement>()

  const captureHarnessRowElement: Attachment<HTMLSpanElement> = (element) => {
    harnessRowEl = element
    return () => {
      if (harnessRowEl === element) harnessRowEl = undefined
    }
  }

  function harnessName(id: string): string {
    return agentDisplayName(id)
  }

  /** Harness icons shown on the full row's footer line before the `+n` chip. */
  const MAX_HARNESS_ICONS = 3

  /** Provider name for the thread's current model, resolved for its vendor icon. */
  let currentModelProviderName = $derived.by((): string | null => {
    const provider = resolveModelProvider(
      providerCatalog.cached(thread.projectId) ?? providerCatalog.allCached(),
      {
        providerId: thread.settings?.providerId,
        harnessId: thread.settings?.harnessId,
        modelId: thread.settings?.modelId
      }
    )
    return provider?.name ?? null
  })

  /** Provider id of the thread's current model   ids drive icon resolution so
   *  custom CodeInOven providers (`cio-…`) always render the CodeInOven mark. */
  const currentModelProviderId = $derived(thread.settings?.providerId ?? null)

  $effect(() => {
    const row = harnessRowEl
    if (!row) return
    let frame = 0
    const measure = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const total = harnessIds.length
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

  // ─── Status vs Stage ──────────────────────────────────────────────────────
  //
  //   Status  = overall thread state for the dot indicator
  //             working | spec | unread | error | completed | approval | read
  //   Stage   = what the agent is currently DOING (only when working)
  //             planning | executing
  //   Stage appears only in the hover popover, never on the row itself.
  //
  //   Badge dot conventions: todo = filled gray, done/read = transparent ring.

  type ThreadState =
    | 'unread'
    | 'temporary-unread'
    | 'read'
    | 'todo'
    | 'completed'
    | 'working'
    | 'formulating-assignment'
    | 'waiting-subagents'
    | 'working-paused'
    | 'spec'
    | 'approval'
    | 'error'

  /** Whether the user is typing into this thread's composer right now.
   *
   *  Deliberately narrower than "has any unsent content": it reports a composer
   *  the user has actually touched, not a message waiting behind the thread's own
   *  run, and the two must stay apart or the row could not tell "waiting to send"
   *  from "typing now" -- which is the whole reason the secondary slot can say
   *  which of the two happened last. Live dictation counts too: from the first mic
   *  press through transcription the user is drafting with their voice, so the row
   *  reads draft before the transcript reaches the composer. */
  let isTyping = $derived(
    rendererRecovery.hasTypedContent(thread.projectId, thread.id) ||
      speechController.isCapturingThread(thread.id)
  )

  /** Whether a message is waiting behind the thread's own run. */
  let hasQueuedMessage = $derived(
    rendererRecovery.queuedMessageCount(thread.projectId, thread.id) > 0
  )

  /** Whether the message that will send next is waiting on other threads.
   *
   *  The head of the queue is what happens next, so a plain message ahead of a
   *  start-after keeps the plain clock: it still sends the moment the run stops.
   *  Only a head that cannot go without another thread finishing reads as
   *  scheduled. */
  let queueHeadWaits = $derived(
    (rendererRecovery.queuedMessageFor(thread.projectId, thread.id)?.startAfterThreads.length ??
      0) > 0
  )

  /** Orchestration worker/auditor threads stay silent: never presented as unread.
   *  A coordinator row, though, stays unread while any of its non-reporting
   *  workers is unread: it clears only once the coordinator itself and all of
   *  its workers are read. Reporting workers hold nothing open, since their
   *  progress shows through the Assignment lifecycle instead. */
  let effectiveRead = $derived(
    isOrchestrationChildThread(thread) ||
      (thread.read && !coordinatorHasUnreadWorkers(thread, scopeState.allScopeThreads))
  )

  /** A finished temporary (side) chat on this thread is still unread   the
   *  parent thread's own `read` flag never changes for side chats, so the
   *  badge comes from the side-chat store instead. */
  let hasTemporaryChatUnread = $derived(temporaryChatUnread.hasUnread(thread.projectId, thread.id))

  /** When the most recent unread side chat of this thread landed (0 if none). */
  let temporaryChatUnreadAt = $derived(
    temporaryChatUnread.lastUnreadAt(thread.projectId, thread.id)
  )

  /** When the parent thread's own run last settled (0 if never in this window). */
  let primarySettledAt = $derived(agentRuns.settledAt(thread.projectId, thread.id))

  /** Aggregate child activity onto the Sr. Engineer row   the public source of truth. */
  let delegatedWorkActive = $derived(delegatesWorking(thread, scopeState.allScopeThreads))

  /** Whether a worker, auditor or pawn this thread owns is parked on the user.
   *  The child has no row of its own, so the gate is reported here, and it
   *  outranks the thread's own working state: the run it started is standing
   *  still until the user answers. */
  let delegatedAwaitingUser = $derived(delegatesAwaitingUser(thread, scopeState.allScopeThreads))

  /** Whether this thread's own turn is producing work right now. The one
   *  live-working rule (`isThreadLiveWorking`) keeps a thread parked on the user
   *  out of this, so a permission, question, or secret card never reads as work in
   *  progress   its status is the authority until the user answers. */
  let ownWorking = $derived(isThreadLiveWorking(thread))

  /** Whether the row is live at all: its own turn, or the workers it dispatched.
   *  A Sr. Engineer row stays live while its workers run, even with its own turn
   *  parked between dispatches. */
  let isWorking = $derived(ownWorking || delegatedWorkActive)
  let isRetryPaused = $derived(thread.status === 'working-paused')
  /** Another CodeInOven instance owns this thread's in-flight turn, so its live
   *  output and its stop control are there rather than here. */
  let isForeignRun = $derived(foreignRuns.isForeign(thread.projectId, thread.id))

  /** Whether this thread is standing still on delegated work: an inline spawn, or
   *  a status/output read called with `wait: true`, is still in flight, or the
   *  thread's own turn is not running while the workers it dispatched still are.
   *  The row keeps saying the thread is live, but with a held spine and the robot
   *  above it, so a parent waiting on a worker never reads as a parent thinking.
   *
   *  The first half is answered by the turn's own transcript, so a run owned by
   *  another instance keeps its window mark: this window streams no parts for it
   *  and could only guess. The second half is answered by the workers themselves,
   *  which are threads of this window, so a Sr. Engineer parked between dispatches
   *  wears the wait rather than the climbing spine of work it is not doing. */
  let waitsOnSubagents = $derived(
    isWorking &&
      !isForeignRun &&
      (ownWorking
        ? threadMessages.waitsOnSubagents(thread.projectId, thread.id)
        : delegatedWorkActive)
  )
  /** Whether the row wears the working mark on its own account.
   *
   *  The persisted status is deliberately not a second source here. `isWorking`
   *  already falls back to it before any live session has settled the run, and
   *  from the moment a session settles, the live flag is the authority: reading
   *  the status again let a stale `planning`/`executing` row keep spinning on the
   *  sidebar while the header, the rail and the scope strips  every surface on
   *  the shared rule  had already read the thread as idle. */
  let isBusyIndicator = $derived(isWorking || isRetryPaused)
  let isRecording = $derived(speechController.isRecordingThread(thread.id))
  /** The thread's agent is driving the computer right now   window-scoped or
   *  desktop-scoped. Shares the recorder's indicator slot via `indicator`. */
  let isUsingComputerUse = $derived(pipState.isThreadUsingComputerUse(thread.id))
  /** The thread's agent is driving a display target (an emulator, a simulator, a
   *  mirrored screen) right now. Shares the same indicator slot. */
  let isUsingDisplay = $derived(displayAvailability.isThreadUsingDisplay(thread.id))
  /** When a browser tab owned by this thread started playing sound, or null while
   *  the thread's browser is silent. Shares the recorder's indicator slot. */
  let browserAudioAt = $derived(browserAudio.threadAudioStartedAt(thread.id))
  /** TTS playing on this thread   shares the recorder's indicator slot. */
  let isSpeaking = $derived(!isRecording && speechController.isSpeakingThread(thread.id))
  /** The mic has closed but the transcript has not landed yet   same indicator
   *  slot, distinct label, shown only when neither recording nor speaking. */
  let isTranscribing = $derived(
    !isRecording && !isSpeaking && speechController.isTranscribingThread(thread.id)
  )
  /** Armed delivery of the transcription in flight: the user has told the app to
   *  send (or steer) the transcript the moment it lands. */
  let voiceSendStage = $derived(
    isTranscribing ? speechController.voiceSendStageForThread(thread.id) : null
  )
  /**
   * The row has one indicator slot and this is what owns it. Last action wins:
   * of listening, speaking, transcribing, and the agent using the computer, the
   * action that began most recently is shown. Recording start already cancels
   * playback, so the speech candidates cannot both be live; the speech
   * controller reports when each began and computer use reports the agent's
   * most recent action.
   *
   * The durable Engineering mark is not an action in flight. It is pushed last
   * with the oldest candidate time, so any live action takes the slot and the
   * mark returns the moment the slot is free.
   */
  /** Every live action on this thread right now, each kept rather than ranked
   *  away.
   *
   *  The old row resolved these to one winner because it had one status slot and
   *  a spinner, a clock and a vendor mark all had to share it. The state now
   *  lives on the rail, so the row can afford to say all of it: a thread that is
   *  recording while a browser tab of its own plays sound shows both, and a
   *  thread that is engineering while recording keeps its engineering mark. */
  let activeIndicators = $derived.by((): ThreadIndicator[] => {
    const live: ThreadIndicator[] = []
    if (isRecording) live.push('recording')
    if (isSpeaking) live.push('speaking')
    if (isTranscribing) {
      live.push(
        voiceSendStage === 'steer'
          ? 'transcribing-steer'
          : voiceSendStage === 'send'
            ? 'transcribing-send'
            : 'transcribing'
      )
    }
    if (isUsingDisplay) live.push('display')
    if (isUsingComputerUse) live.push('computer-use')
    if (browserAudioAt !== null) live.push('browser-audio')
    for (const kind of browserAudio.activitiesForThread(thread.id)) {
      if (kind !== 'audio')
        live.push(
          kind === 'microphone'
            ? 'browser-microphone'
            : kind === 'camera'
              ? 'browser-camera'
              : 'browser-screen'
        )
    }
    // The durable marks: tooling engaged, work dispatched elsewhere, workers
    // spawned, and commands the harness is still running after the turn ended.
    live.push(
      ...durableThreadIndicators({
        engineering: threadUsesEngineeringTooling(thread),
        dispatched: orchestrationCoordinatorState.hasDispatched(thread.id),
        delegates: pawnAgentsState.hasWorkers(thread.id),
        backgroundCommands: backgroundWork.count(thread.id)
      })
    )
    return live
  })

  /**
   * Sending clears the draft, which would otherwise flash the row back to the
   * thread's stale status before the harness confirms the working state. Hold the
   * draft mark for a short grace after the composer empties, so the transition
   * reads as draft -> working instead of draft -> settled -> working.
   */
  let holdingDraft = $state(false)

  function holdDraftDot(): void {
    holdingDraft = true
  }

  function releaseDraftDot(): void {
    holdingDraft = false
  }

  $effect(() => {
    if (isTyping) {
      holdDraftDot()
      return
    }
    if (!holdingDraft) return
    const timer = setTimeout(releaseDraftDot, DRAFT_GRACE_MS)
    return () => clearTimeout(timer)
  })

  let threadState = $derived.by((): ThreadState => {
    // A failure needs the user whether or not they have opened it: unread is
    // reserved for a completed run nobody has opened
    // (`settledThreadReadsUnread`), so a failed row wears its error mark from the
    // moment it settles and the green unread dot can never hide it.
    if (thread.status === 'failed') return 'error'
    if (thread.status === 'working-paused') return 'working-paused'
    if (thread.status === 'awaiting_approval') return 'approval'
    // A gate inside a hidden worker, auditor or pawn is the user's to answer,
    // and this row is the only one that can say so. It comes before the busy
    // marks on purpose: the thread's own turn is usually still running while it
    // waits on the blocked delegate, and a spinner there would hide the one
    // thing the run is standing still for.
    if (delegatedAwaitingUser) return 'approval'
    if (thread.status === 'spec') return 'spec'
    // An unread side chat must surface even while the parent thread itself is
    // still working: the row keeps pulsing (the busy indicator is independent
    // of the badge) but shows the unread dot instead of swallowing it.
    // Last action wins between the side chat and the parent thread's own turn:
    // a primary turn that settled after the side chat landed keeps the green
    // unread dot, and otherwise the side-chat unread keeps that same dot under
    // its own state. The marker that says "side chat" is the row's dashed glyph,
    // so no colour has to carry that meaning. Opening the thread reads the
    // primary turn but leaves the side chat unread, so the dot returns and stays
    // until the side-chat panel is focused (or the chat expires or is closed).
    if (hasTemporaryChatUnread) {
      if (!effectiveRead && primarySettledAt > temporaryChatUnreadAt) return 'unread'
      return 'temporary-unread'
    }
    if (waitsOnSubagents) return 'waiting-subagents'
    if (isWorking) return 'working'
    // The draft run writes `planning` while it formulates in the background and
    // keeps it after the asking turn settles, so no live session owns the row
    // during that gap. That retained planning status is the row's only signal
    // that an Assignment is being formulated; give it the working spine in the
    // specification's colour instead of letting it fall back to settled.
    if (thread.status === 'planning') return 'formulating-assignment'
    // The confirmed terminal state wins over the busy flag so a finished turn
    // flips straight to done/unread instead of lingering on the spinner.
    if (settledThreadReadsUnread(thread, effectiveRead)) return 'unread'
    if (thread.status === 'completed') return 'completed'
    if (isBusyIndicator) return 'working'
    if (thread.status === 'created') return 'todo'
    return 'read'
  })

  /** The word a state that wants the user shows in the detailed row's end slot,
   *  or null when the state is quiet. Four states want them: parked on the user
   *  (approval), a failed run, a spec ready for review, and a run paused on a
   *  retry. Every other state keeps its age. */
  let stateWord = $derived.by((): { label: string; color: string } | null => {
    switch (threadState) {
      case 'approval':
        return { label: 'Your call', color: 'var(--color-warning)' }
      case 'error':
        return { label: 'Failed', color: 'var(--color-danger)' }
      case 'spec':
        return { label: 'Spec ready', color: 'var(--color-thread-spec)' }
      case 'working-paused':
        return { label: 'Retrying', color: 'var(--color-warning)' }
      default:
        return null
    }
  })

  /** The secondary status riding this row, if any: what is waiting on the thread
   *  rather than what the thread is doing.
   *
   *  The slot is flexible and the last action wins. Typing takes it, sending
   *  hands it to the queue, and typing the next message takes it back. Typing is
   *  always the newest action, so it outranks a message already queued behind the
   *  run; the one case where it does not is a thread nothing has been sent into,
   *  whose primary status already is that draft. */
  let secondaryStatus = $derived.by((): ThreadRowSecondary | null => {
    // Typing first, and the `todo` guard is the one case where the primary status
    // already says draft: a thread nothing has been sent into, so there is no
    // second status for the row to report.
    if (isTyping && threadState !== 'todo') return 'draft'
    if (hasQueuedMessage) return queueHeadWaits ? 'scheduled' : 'queued'
    // The post-send grace, which only covers the gap the queue and a confirmed
    // working state have not filled yet.
    if (holdingDraft && threadState !== 'todo') return 'draft'
    return null
  })

  /** The thread's own status, which the rail carries: the mark that stays true
   *  whatever is waiting above it.
   *
   *  A run another instance owns replaces the working mark outright. It is the
   *  same state from this window's point of view (the thread is working), but the
   *  glyph has to say where the work is, because this window holds no stream and
   *  no stop control for it. Every other state is the thread's own and keeps its
   *  mark. */
  let primaryMark = $derived(isForeignRun ? THREAD_FOREIGN_MARK : threadStateMark(threadState))

  /** The secondary status's mark, or null when nothing is waiting. */
  let secondaryMark = $derived(
    secondaryStatus === null ? null : threadSecondaryMark(secondaryStatus)
  )

  /** The glyph: the secondary status when something is waiting, else the primary
   *  one. The thread's own state never leaves the row, because the rail beneath
   *  still carries it. */
  let glyphMark = $derived(secondaryMark ?? primaryMark)

  /** The glyph component itself, so the markup renders whichever mark owns the
   *  slot directly (a capitalised value is a dynamic component in Svelte). */
  let GlyphMarkIcon = $derived(glyphMark.icon)

  /** What the whole mark is called: both statuses when the row carries two, so
   *  assistive technology hears the thread's state and not only its glyph. */
  let markLabel = $derived(
    secondaryMark ? `${primaryMark.label} · ${secondaryMark.label}` : primaryMark.label
  )

  /** The mark whose spine this row draws, or null when it draws no rail.
   *
   *  The thread's own state has first claim, and a settled thread has no rail of its
   *  own. A draft waiting on a settled thread takes the rail over, so a done thread
   *  the user is typing into shows the spine under its pen; a queued message or a
   *  start-after draws no rail of its own, so those rows keep their quiet glyph
   *  alone. `threadRailMark` owns that rule, in the vocabulary beside the marks. */
  let railMark = $derived(threadRailMark(primaryMark, secondaryMark))

  /** Whether this row draws a rail under its glyph at all. A settled thread with
   *  nothing waiting on it does not: with nothing left to do it should attract no
   *  attention, and its glyph stands alone, vertically centred. */
  let spineRailVisible = $derived(railMark !== null)

  /** Whether the state's glyph is drawn above the rail at all.
   *
   *  Live work drops it: a rail whose dashes come alight says "running" every
   *  cycle, so the working mark spends no height on a pickaxe that would only
   *  repeat it, and the rail takes the height the glyph held. A secondary status
   *  keeps the slot, because what is waiting on the thread is not what the rail is
   *  showing. */
  let isSettled = $derived(primaryMark.tone === 'done' && primaryMark.rail === false)
  let spineGlyphVisible = $derived(
    isSettled ? secondaryMark !== null : markDrawsGlyph(primaryMark, secondaryMark !== null)
  )

  /** A settled row with nothing waiting draws no spine, and its title sits flush
   *  left; the gutter opens only while the row has a state to show. */
  let spineVisible = $derived(spineGlyphVisible || spineRailVisible)

  /** Whether the rail's light climbs it: work this window is driving, lighting one
   *  whole dash at a time from the bottom to the top. */
  let spineRailClimbs = $derived(railMark !== null && markRailClimbs(railMark))

  /** Whether the rail stands full instead: every dash lit, nothing moving. Work
   *  another instance is driving, or a draft waiting on a settled thread. */
  let spineRailStandsLit = $derived(railMark !== null && markRailStandsLit(railMark))

  /** Whether this rail is drawn on the counted live grid rather than the mark's own
   *  still shape: the climbing light, the standing full rail and a waiting draft are
   *  the same spine seen different ways, so they share its dashes. */
  let spineRailOnLiveGrid = $derived(spineRailClimbs || spineRailStandsLit)

  /** The live rail's height as laid out, which is the only thing that decides how
   *  many dashes it has room for. A rail that has not been measured yet reports
   *  nothing here and the count answers with the fullest column, so the first frame
   *  is drawn where the row is about to land. */
  let spineRailHeight = $state(0)

  /** How many dashes this rail's height has room for: the grid the row paints and
   *  the steps the light climbs it in, from one decision. */
  let spineDashCount = $derived(liveRailDashCount(spineRailHeight))

  /** The rail's paint: the rail mark's own colour, in the shape its dash names,
   *  which is the second carrier beside the hue. The rail is the same width as the
   *  glyph above it, so the mark reads as one column. */
  let spineRailPaint = $derived(railMark === null ? '' : railPaint(railMark))

  /** The light on a live rail, or the full face of one that stands: whole dashes at
   *  full strength, on the grid the reveal animation steps through, so a step lights
   *  a dash and never leaves a stretched half dash behind it. Both wear the same
   *  paint, which is what makes them read as one spine. */
  let spineLivePaint = $derived(railMark === null ? '' : liveRailPaint(railMark, spineDashCount))

  /** The track a live rail lights along: the same dashes on the same grid, in a
   *  fraction of the state's colour, so the spine keeps its full height and its
   *  shape between one lit dash and the next. */
  let spineTrackPaint = $derived(
    railMark === null ? '' : liveRailPaint(railMark, spineDashCount, RAIL_TRACK_INK)
  )

  /** The row's own ground, when the state wants the user. A tint is the second
   *  carrier beside the rail, so approval and error are findable from across the
   *  sidebar. It is written as an inline style, the same way the scope chip draws
   *  its mixed border, rather than as an arbitrary utility class: this keeps the
   *  colour honest against the theme tokens and adds no class the build has to
   *  discover. It never pulses.
   *
   *  The tint mixes over the ground the row already has, never over nothing: an
   *  inline background beats the `bg-selected` class, so a failed row that is the
   *  thread the user has open used to lose its selection fill to the danger cast
   *  and read like every other failed row. Mixed over the selected ground, the
   *  row carries both facts: the state keeps its hue and the selection keeps its
   *  fill. */
  /**
   * Whether the row reads as the open thread.
   *
   * The press counts too: the pointer going down is the user's own action, and
   * the row it lands on must light in that frame instead of waiting for the
   * conversation it opens to be built. See `threadRowPress`.
   */
  const lit = $derived(selected || (!picker && threadRowPress.id === thread.id))

  let rowTintStyle = $derived.by(() => {
    const ground = lit ? 'var(--color-selected)' : 'transparent'
    if (threadState === 'approval') {
      return `background: color-mix(in srgb, var(--color-warning) 8%, ${ground});`
    }
    if (threadState === 'error') {
      return `background: color-mix(in srgb, var(--color-danger) 8%, ${ground});`
    }
    return ''
  })

  /** Title colour, shared by every row layout. */
  /** The origin badge an orchestrated dispatch wears, above its title. */
  let dispatchBadge = $derived(dispatchBadgeFor(thread))

  let titleClass = $derived(
    threadState === 'approval'
      ? 'font-medium text-warning'
      : threadState === 'unread' || threadState === 'temporary-unread'
        ? 'font-medium text-foreground'
        : 'text-foreground'
  )

  /** Row padding and line rhythm. The detailed row keeps its own lines tight
   *  and spends its space between rows instead, so consecutive entries read as
   *  separate cards rather than one tall block. Its left padding also clears the
   *  state rail, which runs the full height of the row. */
  let rowLayoutClass = $derived(
    detailed
      ? `gap-1 py-1.5 pr-2.5 mb-3 relative transition-[padding] duration-200 motion-reduce:transition-none ${spineVisible ? 'pl-[1.625rem]' : 'pl-2.5'}`
      : compact
        ? 'gap-1 px-2 py-1 mb-1'
        : 'gap-1 px-2 py-1.5 mb-1'
  )

  /** Human-readable stage label, only meaningful when isWorking is true. */
  let stageLabel = $derived.by((): string => {
    if (waitsOnSubagents) return 'Waiting on sub-agents'
    switch (thread.status) {
      case 'planning':
        return 'Planning'
      case 'executing':
        return 'Working'
      case 'working-paused':
        return threadStatusPolicy(thread.status).label
      default:
        return delegatedWorkActive ? 'Coordinating delegated work' : ''
    }
  })

  let scopeBucket = $derived(threadScopeBucket(thread))

  /** Whether the scope chip shows at all. The detailed row draws it on its
   *  context line, beside the project name; the one/two-line row keeps it on its
   *  footer. `hideScope` is the caller saying the surrounding view is already
   *  scoped. */
  let scopeVisible = $derived(scopeBucket !== null && !hideScope)

  /** Whether the thread runs on an Oven rather than this computer. */
  let isRemote = $derived(
    Boolean(thread.settings?.ovenId && thread.settings.ovenId !== LOCAL_OVEN_ID)
  )

  /** Oven the thread runs on, resolved for its mark. Its name lives on the
   *  hover card, so a row only carries the box icon. */
  let oven = $derived(isRemote ? ovens.identity(thread.settings?.ovenId) : null)

  /** Git branch the thread's checkout is on, when main resolved one. */
  let branch = $derived.by(() => {
    const name = thread.branch?.trim() || null
    return name !== null && name === hideBranch ? null : name
  })

  /** The branch as the row shows it: the whole name, and the browser's own
   *  ellipsis only when the line genuinely runs out of width. It used to be cut
   *  to four characters, which hid the part that tells two branches apart while
   *  the row still had room to spare. */
  let branchLabel = $derived(branch)

  $effect(() => {
    if (isRemote) void ovens.ensure()
  })

  /** The authored-work sessions this thread has entered, in the canonical order
   *  the markers are drawn in. Drawn from the persisted set: main records every
   *  session the thread enters, so a thread that designed something and later cut
   *  a video about it draws both marks rather than the last one over the first. */
  let authoredWorkKinds = $derived(
    thread.authoredWorkKinds ?? (thread.authoredWorkKind ? [thread.authoredWorkKind] : [])
  )

  let hasNote = $derived(threadNotesState.has(thread.id))

  /** Whether the bottom line (harnesses, scope, branch, time) is shown. A remote
   *  thread always shows it: the Oven and the branch belong on every row of it,
   *  and a temporary chat's mark lives on that line. */
  let showBottomRow = $derived(
    authoredWorkKinds.length > 0 ||
      scopeBucket !== null ||
      harnessIds.length > 1 ||
      hasNote ||
      hasTemporaryChat ||
      isRemote ||
      branch !== null ||
      dispatchBadge !== null
  )

  /** Whether the meta line names the project: the project's own icon and the
   *  name, or the container glyph for hidden containers. A project's own list
   *  hides the name but still shows the icon. */
  let showProjectMeta = $derived(
    Boolean(projectIconUrl || projectIconGlyph || (projectName && !hideProjectName))
  )

  /** The one mark a row can carry before its project: a pin or a bookmark, in
   *  the place the user reaches for when they want it gone again. */
  let pinMarkVisible = $derived(effectivePinned || Boolean(thread.bookmarked))

  /** Whether the detailed row has anything for its meta line besides the
   *  last-edited time: what the thread ran with, where it ran, the branch and
   *  every marker it carries. With none of those, the time rides on the primary
   *  line and the row stays two lines tall. The scope is not counted here: it
   *  lives on the context line above, so a thread whose only extra is a scope
   *  does not open a meta line just to fill it. */
  let hasRowExtras = $derived(
    harnessIds.length > 0 ||
      branch !== null ||
      isRemote ||
      hasNote ||
      hasTemporaryChat ||
      authoredWorkKinds.length > 0 ||
      dispatchBadge !== null ||
      scopeVisible ||
      showProjectMeta ||
      pinMarkVisible
  )

  /** Status remains visible for pinned threads; hover temporarily reveals the pin action. */
  let pinVisible = $derived(hovered || effectivePinned)

  /** Tooltip for the row's one visible mark in the dot layouts: the only place a
   *  collapsed row can explain itself, since the badge is a bare dot or icon.
   *  Both statuses are named when the row carries two, so a collapsed row never
   *  hides the thread's own state behind the thing waiting on it. */
  let badgeTitle = $derived.by((): string => {
    const primary = isForeignRun
      ? 'Running in another instance'
      : isRetryPaused || isWorking
        ? stageLabel || primaryMark.label
        : thread.status === 'spec'
          ? 'Spec ready'
          : threadState === 'approval'
            ? threadStatusPolicy(thread.status).label
            : threadState === 'temporary-unread'
              ? 'Temporary chat unread'
              : primaryMark.label
    return secondaryMark ? `${primary} · ${secondaryMark.label}` : primary
  })

  /** Maps ThreadState to StatusBadge props   all colours flow through the
   *  canonical StatusBadge component so every indicator stays consistent. */
  let badgeProps = $derived.by(
    (): {
      stage?: 'todo' | 'working' | 'spec' | 'issue' | 'unread' | 'done' | 'pinned'
      tone?: 'todo' | 'working' | 'working-paused' | 'attention' | 'spec' | 'done' | 'error'
      kind?: 'completed' | 'attention' | 'error'
      variant?: 'dot' | 'spinner' | 'icon'
      icon?: Component | null
      color?: string
    } | null => {
      // The dot layouts have one visible mark, so a wait takes it, exactly as it
      // takes the glyph in the detailed row. The sub-agent wait is the thread's
      // own live state, not a second status, so it outranks what is queued
      // behind it: the clock says a message is waiting, the robot says why the
      // thread itself is standing still, and only one of those fits a dot.
      if (threadState === 'waiting-subagents') {
        return { variant: 'icon', icon: primaryMark.icon, tone: 'working' }
      }
      if (secondaryMark) {
        return secondaryStatus === 'draft'
          ? { stage: 'todo' }
          : { variant: 'icon', stage: 'working', icon: secondaryMark.icon }
      }
      switch (threadState) {
        case 'unread':
          return { stage: 'unread' }
        case 'todo':
          return { stage: 'todo' }
        case 'working':
          // Work owned by another instance keeps the working colour but gets a
          // distinct, still icon: a spinner here would promise live output this
          // window never receives. The glyph comes from the primary mark, which
          // is what the spine draws, so the badge and the rail can never name
          // the same state with two different icons.
          return isForeignRun
            ? { variant: 'icon', icon: primaryMark.icon, tone: 'working' }
            : { variant: 'spinner', stage: 'working' }
        case 'formulating-assignment':
          return { variant: 'spinner', tone: 'spec' }
        case 'working-paused':
          return { variant: 'spinner', tone: 'working-paused' }
        case 'spec':
          return { stage: 'spec' }
        case 'approval':
          return { kind: 'attention' }
        case 'temporary-unread':
          // The same circular unread dot as a primary thread: what is waiting, not
          // which kind of thing is waiting. The row's own dashed side-chat marker
          // names the side chat, so no second colour does the talking.
          return { stage: 'unread' }
        case 'error':
          return { kind: 'error' }
        default:
          // completed / read → transparent ring
          return null
      }
    }
  )

  /** A busy row never paints a working/warning background tint and never
   *  pulses. The badge is the authority on the thread's state (spinner, clock,
   *  or another instance's icon), so selecting the thread is the only thing
   *  that changes a row's background. A tinted working row reads as "this is
   *  the open thread" at a glance when it is not, and a running pulse is a
   *  frame cost for as long as the state lasts, so both were removed on
   *  purpose. */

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
  {#if hasTemporaryChat}
    <!-- The context sidebar's temporary-chat tab mark, carried onto the row so a
         side chat is visible from the list that spawned it. It keeps the row's
         neutral icon colour: the dashed circle is the mark, never a hue. -->
    <span
      class="flex shrink-0 items-center text-muted"
      role="img"
      aria-label={temporaryChatLabel}
      title={temporaryChatLabel}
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
        : 'justify-start'} {pinVisible ? 'opacity-0' : 'opacity-100'}"
      aria-hidden={pinVisible}
    >
      {#if badgeProps}
        <StatusBadge
          stage={badgeProps.stage}
          tone={badgeProps.tone}
          kind={badgeProps.kind}
          color={badgeProps.color}
          variant={badgeProps.variant ?? 'dot'}
          icon={badgeProps.icon}
          size="md"
          title={badgeTitle}
        />
      {:else}
        <span
          class="h-2 w-2 border border-border-strong bg-transparent"
          aria-label={threadState}
          title={threadState}
        ></span>
      {/if}
    </span>
    <span
      role="button"
      tabindex={-1}
      class="absolute inset-0 flex items-center justify-center transition-opacity duration-150 hover:bg-overlay {pinVisible
        ? 'opacity-100'
        : 'pointer-events-none opacity-0'}"
      aria-label={effectivePinned ? 'Unpin thread' : 'Pin thread'}
      aria-hidden={!pinVisible}
      title={effectivePinned ? 'Unpin' : 'Pin'}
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
          class={effectivePinned ? 'text-accent' : 'text-dimmed'}
        />{/if}
    </span>
  </span>
{/snippet}

{#if picker}
  <div
    class="flex w-full flex-col justify-center gap-1 px-2.5 py-1.5 {compact
      ? 'h-9'
      : 'min-h-11'} text-left transition-colors {selected ? 'bg-selected' : ''}"
    title={displayTitle}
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
        {#if badgeProps}
          <StatusBadge
            stage={badgeProps.stage}
            tone={badgeProps.tone}
            kind={badgeProps.kind}
            color={badgeProps.color}
            variant={badgeProps.variant ?? 'dot'}
            icon={badgeProps.icon}
            size="md"
            title={badgeTitle}
          />
        {:else}
          <span
            class="h-2 w-2 border border-border-strong bg-transparent"
            aria-label={threadState}
            title={threadState}
          ></span>
        {/if}
      </span>
      <span
        class="min-w-0 flex-1 truncate text-[0.75rem] {threadState === 'approval'
          ? 'font-medium text-warning'
          : threadState === 'unread' || threadState === 'temporary-unread'
            ? 'font-medium text-foreground'
            : 'text-foreground'}"
      >
        {displayTitle}
      </span>
      {@render peekIndicator()}
      {#if compact || !showBottomRow}
        {#if activeIndicators.length > 0}
          {#each activeIndicators as live (live)}
            <ThreadIndicatorSlot indicator={live} />
          {/each}
        {:else if isBusyIndicator && currentModelProviderName}
          <span class="flex shrink-0 items-center" title={thread.settings?.modelId ?? 'Model'}>
            <VendorIcon
              class="text-muted opacity-50 grayscale"
              name={currentModelProviderName}
              id={currentModelProviderId ?? undefined}
              size={13}
            />
          </span>
        {:else}
          <span class="whitespace-nowrap text-[0.625rem] text-dimmed">{lastActivityAge}</span>
        {/if}
      {:else if currentModelProviderName}
        <span class="flex shrink-0 items-center" title={thread.settings?.modelId ?? 'Model'}>
          <VendorIcon
            class="text-muted opacity-50 grayscale"
            name={currentModelProviderName}
            id={currentModelProviderId ?? undefined}
            size={13}
          />
        </span>
      {/if}
      {#if pickerBadge}
        <StatusPill><span class={lit ? 'text-accent' : undefined}>{pickerBadge}</span></StatusPill>
      {/if}
      {#if lit}
        <CioCheck size={13} class="shrink-0 text-primary" />
      {/if}
    </span>

    {#if showBottomRow && !compact}
      <!-- Scope is the track that gives way: the harness track keeps its icons
           (`max-content` minimum) and the marks track keeps its own content, so
           a crowded row narrows the scope instead of overlapping it. -->
      <span
        class="grid w-full min-w-0 grid-cols-[minmax(max-content,1fr)_minmax(0,max-content)_minmax(max-content,1fr)] items-center gap-1.5"
      >
        {#if harnessIds.length > 0}
          <span class="col-start-1 flex min-w-0 items-center gap-1 overflow-hidden">
            {#each harnessIds.slice(0, 3) as harnessId (harnessId)}
              <AgentIcon
                class="opacity-50 grayscale"
                agentId={harnessId}
                label={harnessName(harnessId)}
                size={14}
              />
            {/each}
            {#if harnessIds.length > 3}
              <span class="shrink-0 text-[0.625rem] tabular-nums text-dimmed">
                +{harnessIds.length - 3}
              </span>
            {/if}
          </span>
        {/if}

        <ThreadScopeChip {thread} classes="col-start-2 pb-1 pt-0.5" />

        <span class="col-start-3 flex min-w-0 items-center justify-end gap-1 overflow-hidden">
          {#if isRemote}
            <span
              class="flex h-3 w-3 shrink-0 items-center justify-center text-muted"
              title={`Oven: ${oven?.name ?? 'unknown'}`}
              aria-label={`Oven: ${oven?.name ?? 'unknown'}`}
            >
              {#if oven?.iconUrl}
                <img src={oven.iconUrl} alt="" class="h-3 w-3 object-contain" draggable="false" />
              {:else}
                <CioServer size={11} class="shrink-0" />
              {/if}
            </span>
          {/if}
          {#if branch}
            <span
              class="flex min-w-0 items-center gap-1 text-[0.625rem] text-muted"
              title={`Branch: ${branch}`}
            >
              <CioTabGit size={10} class="shrink-0" aria-hidden="true" />
              <span>{branchLabel}</span>
            </span>
          {/if}
          <ThreadFollowUpMark threadId={thread.id} />
          <ThreadNoteMark threadId={thread.id} />
          <AuthoredWorkMarks kinds={authoredWorkKinds} />
          {#each activeIndicators as live (live)}
            <ThreadIndicatorSlot indicator={live} />
          {/each}
          {#if activeIndicators.length === 0}
            <span class="whitespace-nowrap text-[0.625rem] text-dimmed">{lastActivityAge}</span>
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
    class="relative flex w-full flex-col text-left transition-colors {rowLayoutClass} {lit
      ? 'bg-selected ring-1 ring-border-strong ring-inset'
      : 'hover:bg-elevated'}"
    style={rowTintStyle}
    title={displayTitle}
    aria-current={lit ? 'true' : undefined}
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
      {#if spineVisible}
        <span
          class="pointer-events-none absolute inset-y-0 left-0 flex w-[1.125rem] flex-col items-center pt-1.5 {spineRailVisible
            ? ''
            : 'justify-center pt-0'}"
          transition:fade={{ duration: motionDuration(180) }}
        >
          {#if spineGlyphVisible}
            <span
              class="flex h-[0.875rem] w-[0.875rem] flex-none items-center justify-center opacity-60"
              style="color: {glyphMark.colour};"
              role="img"
              title={markLabel}
              aria-label={markLabel}
            >
              <GlyphMarkIcon size={14} strokeWidth={1.8} aria-hidden="true" />
            </span>
          {/if}
          {#if spineRailVisible}
            {#if spineRailOnLiveGrid}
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
                bind:clientHeight={spineRailHeight}
                role={spineGlyphVisible ? undefined : 'img'}
                title={spineGlyphVisible ? undefined : markLabel}
                aria-label={spineGlyphVisible ? undefined : markLabel}
              >
                {#if spineRailClimbs}
                  <span
                    class="absolute inset-0"
                    style="background: {spineTrackPaint};"
                    aria-hidden="true"
                  ></span>
                  <span
                    class="spine-lit absolute inset-0"
                    style="background: {spineLivePaint}; --spine-steps: {spineDashCount}; --spine-beat: {LIVE_RAIL_DASH_MS /
                      1000}s;"
                    aria-hidden="true"
                  ></span>
                {:else}
                  <span
                    class="absolute inset-0"
                    style="background: {spineLivePaint};"
                    aria-hidden="true"
                  ></span>
                {/if}
              </span>
            {:else}
              <span
                class="mt-px min-h-[0.3125rem] w-[0.875rem] flex-1 opacity-60"
                style="background: {spineRailPaint};"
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
          <span class="line-clamp-2 min-w-0 break-words text-[0.75rem] {titleClass}">
            {displayTitle}
          </span>
        </span>
        {@render peekIndicator()}

        <!-- Single-line default: time rides on the top line, swapped for the
           working model's provider icon while the thread is working -->
        {#if !showBottomRow}
          {#if activeIndicators.length > 0}
            {#each activeIndicators as live (live)}
              <ThreadIndicatorSlot indicator={live} />
            {/each}
          {:else if isBusyIndicator && currentModelProviderName}
            <span
              class="flex shrink-0 items-center transition-opacity duration-150 {hovered
                ? 'opacity-0'
                : 'opacity-100'}"
              aria-hidden={hovered}
              title={thread.settings?.modelId ?? 'Model'}
            >
              <VendorIcon
                class="text-muted opacity-50 grayscale"
                name={currentModelProviderName}
                id={currentModelProviderId ?? undefined}
                size={13}
              />
            </span>
          {:else}
            <span
              class="whitespace-nowrap text-[0.625rem] text-dimmed transition-opacity duration-150 {hovered
                ? 'opacity-0'
                : 'opacity-100'}"
              aria-hidden={hovered}>{lastActivityAge}</span
            >
          {/if}
        {:else}
          <!-- Current working / last worked model   provider icon alone -->
          {#if currentModelProviderName}
            <span
              class="flex shrink-0 items-center transition-opacity duration-150 {hovered
                ? 'opacity-0'
                : 'opacity-100'}"
              aria-hidden={hovered}
              title={thread.settings?.modelId ?? 'Model'}
            >
              <VendorIcon
                class="text-muted opacity-50 grayscale"
                name={currentModelProviderName}
                id={currentModelProviderId ?? undefined}
                size={13}
              />
            </span>
          {/if}
        {/if}
      </span>

      {#if showBottomRow}
        <!-- Bottom line: harnesses (left), scope (center), time (right) -->
        <span
          class="grid w-full min-w-0 items-center gap-3 {harnessIds.length > 0
            ? 'grid-cols-[minmax(3.2rem,1fr)_minmax(0,max-content)_minmax(max-content,1fr)]'
            : 'grid-cols-[minmax(0,1fr)_minmax(0,max-content)_minmax(max-content,1fr)]'}"
        >
          {#if dispatchBadge || harnessIds.length > 0}
            <span
              {@attach captureHarnessRowElement}
              class="col-start-1 flex min-w-0 items-center gap-1 overflow-hidden"
            >
              {#if dispatchBadge}
                <span class="truncate text-[0.625rem] text-muted" title={dispatchBadge.title}
                  >{dispatchBadge.label}</span
                >
              {/if}
              {#each harnessIds.slice(0, visibleHarnessCount) as harnessId (harnessId)}
                <AgentIcon
                  class="opacity-50 grayscale"
                  agentId={harnessId}
                  label={harnessName(harnessId)}
                  size={14}
                />
              {/each}
              {#if visibleHarnessCount < harnessIds.length}
                <span class="shrink-0 text-[0.625rem] tabular-nums text-dimmed">
                  +{harnessIds.length - visibleHarnessCount}
                </span>
              {/if}
            </span>
          {/if}

          {#if !hideScope}
            <ThreadScopeChip {thread} classes="col-start-2 max-w-[7rem] pb-1 pt-0.5" />
          {/if}

          <span class="col-start-3 flex min-w-0 items-center justify-end gap-1 overflow-hidden">
            {#if isRemote}
              <span
                class="flex h-3 w-3 shrink-0 items-center justify-center text-muted"
                title={`Oven: ${oven?.name ?? 'unknown'}`}
                aria-label={`Oven: ${oven?.name ?? 'unknown'}`}
              >
                {#if oven?.iconUrl}
                  <img src={oven.iconUrl} alt="" class="h-3 w-3 object-contain" draggable="false" />
                {:else}
                  <CioServer size={11} class="shrink-0" />
                {/if}
              </span>
            {/if}
            {#if branch}
              <span
                class="flex min-w-0 items-center gap-1 text-[0.625rem] text-muted"
                title={`Branch: ${branch}`}
              >
                <CioTabGit size={10} class="shrink-0" aria-hidden="true" />
                <span>{branchLabel}</span>
              </span>
            {/if}
            <ThreadFollowUpMark threadId={thread.id} />
            <ThreadNoteMark threadId={thread.id} />
            {@render temporaryChatMarker()}
            <AuthoredWorkMarks kinds={authoredWorkKinds} />
            {#each activeIndicators as live (live)}
              <ThreadIndicatorSlot indicator={live} />
            {/each}
            {#if activeIndicators.length === 0}
              <span
                class="whitespace-nowrap text-[0.625rem] text-dimmed transition-opacity duration-150 {hovered
                  ? 'opacity-0'
                  : 'opacity-100'}"
                aria-hidden={hovered}>{lastActivityAge}</span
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
        <span class="line-clamp-2 min-w-0 flex-1 break-words text-[0.75rem] {titleClass}"
          >{displayTitle}</span
        >
        {@render peekIndicator()}
        {#if activeIndicators.length > 0}
          <!-- Every live action the thread has, not only the loudest one. A thread
               can be recording while a browser tab of its own plays sound, and
               the row must be able to say both at once. -->
          {#each activeIndicators as live (live)}
            <span class="flex shrink-0 items-center">
              <ThreadIndicatorSlot indicator={live} />
            </span>
          {/each}
        {:else if stateWord}
          <!-- A state that wants the user says so in a word. The hue fills the
               stamp; the letters stay in the foreground colour, so contrast
               never depends on an amber or a violet passing AA. -->
          <span
            class="flex shrink-0 items-center border-l-2 bg-elevated py-0.5 pl-1 pr-1.5 text-[0.5625rem] font-bold uppercase tracking-[0.08em] text-foreground"
            style="border-left-color: {stateWord.color};"
          >
            {stateWord.label}
          </span>
        {:else if currentModelProviderName}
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
              name={currentModelProviderName}
              id={currentModelProviderId ?? undefined}
              size={13}
            />
          </span>
        {:else if !hasRowExtras}
          <span
            class="shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums text-muted transition-opacity duration-150 {hovered
              ? 'opacity-0'
              : 'opacity-100'}"
            aria-hidden={hovered}
            title={`Edited ${formatDateTime(thread.lastActivity)}`}>{lastActivityAge}</span
          >
        {/if}
        {#if hasRowExtras && activeIndicators.length === 0 && !stateWord}
          <!-- The footer that carries the age hides in a narrow sidebar, so the age
               moves up here and the row never loses when it was last touched. -->
          <span
            class="shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums text-muted @[16rem]/row:hidden"
            title={`Edited ${formatDateTime(thread.lastActivity)}`}>{lastActivityAge}</span
          >
        {/if}
      </span>

      {#if hasRowExtras}
        <!-- Footer line: what the thread runs with on the left, then where it
             runs, its branch, every marker it carries and its last-edited time
             on the right. Both tracks reserve their own content width
             (`max-content` minimum), so neither the harness icons nor the marks
             can be squeezed or overlapped. The scope is no longer here: it moved
             up to the context line, where it belongs with the project name. -->
        <!-- In a narrow sidebar the footer yields to the title, so the row spends
             its height on the one thing the user reads. -->
        <span
          class="hidden w-full @[16rem]/row:grid min-w-0 grid-cols-[minmax(0,1fr)_max-content] items-center gap-2 overflow-hidden"
        >
          {#if dispatchBadge || harnessIds.length > 0 || showProjectMeta || scopeVisible || pinMarkVisible}
            <span class="col-start-1 flex min-w-0 items-center gap-1.5 overflow-hidden">
              {#if pinMarkVisible}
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
              {#if showProjectMeta}
                <span
                  class="flex min-w-0 items-center gap-1 text-[0.625rem] text-muted"
                  title={projectName ?? undefined}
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
                    <ContainerIcon size={12} strokeWidth={1.8} aria-hidden="true" />
                  {/if}
                  {#if projectName && !hideProjectName}
                    <span class="truncate">{projectName}</span>
                  {/if}
                </span>
              {/if}
              {#if scopeVisible}
                <ThreadScopeChip {thread} classes="shrink max-w-[6.5rem]" />
              {/if}
              {#if dispatchBadge}
                <span class="truncate text-[0.625rem] text-muted" title={dispatchBadge.title}
                  >{dispatchBadge.label}</span
                >
              {/if}
              {#each harnessIds.slice(0, MAX_HARNESS_ICONS) as harnessId (harnessId)}
                <AgentIcon
                  class="opacity-50 grayscale"
                  agentId={harnessId}
                  label={harnessName(harnessId)}
                  size={14}
                />
              {/each}
              {#if harnessIds.length > MAX_HARNESS_ICONS}
                <span class="shrink-0 text-[0.625rem] tabular-nums text-dimmed"
                  >+{harnessIds.length - MAX_HARNESS_ICONS}</span
                >
              {/if}
            </span>
          {/if}
          <span class="col-start-2 flex min-w-0 items-center justify-end gap-1.5 overflow-hidden">
            {#if isRemote}
              <span
                class="flex h-3 w-3 shrink-0 items-center justify-center text-muted"
                title={`Oven: ${oven?.name ?? 'unknown'}`}
                aria-label={`Oven: ${oven?.name ?? 'unknown'}`}
              >
                {#if oven?.iconUrl}
                  <img src={oven.iconUrl} alt="" class="h-3 w-3 object-contain" draggable="false" />
                {:else}
                  <CioServer size={11} class="shrink-0" />
                {/if}
              </span>
            {/if}
            {#if branch}
              <span
                class="flex min-w-0 items-center gap-0.5 text-[0.625rem] text-muted"
                title={`Branch: ${branch}`}
              >
                <CioTabGit size={10} class="shrink-0" aria-hidden="true" />
                <!-- The branch keeps its text until the row genuinely runs out:
                     its track is max-content, so only a name longer than this
                     cap truncates. It used to lose characters while the row
                     still had room to give. -->
                <span class="max-w-[10rem] truncate">{branchLabel}</span>
              </span>
            {/if}
            <ThreadFollowUpMark threadId={thread.id} />
            <ThreadNoteMark threadId={thread.id} />
            {@render temporaryChatMarker()}
            <AuthoredWorkMarks kinds={authoredWorkKinds} />
            <span
              class="shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums text-muted"
              title={`Edited ${formatDateTime(thread.lastActivity)}`}>{lastActivityAge}</span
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
        vertical={compact ? showBottomRow : true}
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
          {isWorking}
          {waitsOnSubagents}
          {isRetryPaused}
          {stageLabel}
          threadState={secondaryStatus === 'scheduled' ? 'scheduled' : threadState}
          {isForeignRun}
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
