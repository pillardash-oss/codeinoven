import { agentDisplayName } from '$lib/agent-icons/agent-display-name'
import { formatCompactAge } from '$shared/date-time-format'
import { threadRowPress } from '$lib/thread-row-press.svelte'
import {
  durableThreadIndicators,
  threadUsesEngineeringTooling,
  type ThreadIndicator
} from '$lib/components/threads/thread-indicator'
import {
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
import { relativeTimeClock } from '$lib/relative-time.svelte'
import { speechController } from '$lib/speech/speech-controller.svelte'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import { orchestrationCoordinatorState } from '$lib/stores/orchestration-coordinator.svelte'
import { pawnAgentsState } from '$lib/stores/pawn-agents.svelte'
import { backgroundWork } from '$lib/stores/background-work.svelte'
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
import { threadNotesState } from '$lib/stores/thread-notes.svelte'
import { threadMessages } from '$lib/stores/thread-messages.svelte'
import { isThreadLiveWorking } from '$lib/thread-status-badge'
import { branchMatchesScopeName, threadScopeBucket } from '$lib/threads/thread-scope'
import { threadStatusPolicy, settledThreadReadsUnread } from '$shared/thread-status-policy'
import { resolveModelProvider } from '$shared/provider-identity'
import type { Thread } from '$shared/types'
import { coordinatorHasUnreadWorkers, isOrchestrationChildThread } from '$shared/types'
import { delegatesAwaitingUser, delegatesWorking } from '$lib/thread-delegate-activity'
import { LOCAL_OVEN_ID } from '$shared/ovens'
import { dispatchBadgeFor } from '../thread-dispatch-badge'
import type { Component } from 'svelte'

/** Everything the row's presentation state reads from its props and the pointer. */
export interface ThreadRowStateInput {
  thread: () => Thread
  selected: () => boolean
  compact: () => boolean
  detailed: () => boolean
  hideProjectName: () => boolean
  picker: () => boolean
  projectIconUrl: () => string | null | undefined
  projectIconGlyph: () => Component | null | undefined
  hideScope: () => boolean
  hideBranch: () => string | null | undefined
  hovered: () => boolean
}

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

/**
 * The thread row's derived presentation state: the status, marks, spine, labels,
 * styles and visibility rules the row draws, computed from the thread and the
 * app stores. Owning it here keeps the component to markup and interactions.
 */
export class ThreadRowState {
  private readonly input: ThreadRowStateInput

  constructor(input: ThreadRowStateInput) {
    this.input = input
  }

  private get thread(): Thread {
    return this.input.thread()
  }

  private get selected(): boolean {
    return this.input.selected()
  }

  private get compact(): boolean {
    return this.input.compact()
  }

  private get detailed(): boolean {
    return this.input.detailed()
  }

  private get hideProjectName(): boolean {
    return this.input.hideProjectName()
  }

  private get picker(): boolean {
    return this.input.picker()
  }

  private get projectIconUrl(): string | null | undefined {
    return this.input.projectIconUrl()
  }

  private get projectIconGlyph(): Component | null | undefined {
    return this.input.projectIconGlyph()
  }

  private get hideScope(): boolean {
    return this.input.hideScope()
  }

  private get hideBranch(): string | null | undefined {
    return this.input.hideBranch()
  }

  private get hovered(): boolean {
    return this.input.hovered()
  }

  /** Title shown in the UI   the real title once generated, else a draft label. */
  readonly displayTitle = $derived(effectiveThreadTitle(this.thread))

  /** Project that owns this thread, resolved for the row's meta line. Hidden
   *  containers (Chats, Assistant) have no project record, so the name falls
   *  back to nothing and only the glyph shows. */
  readonly project = $derived(
    scopeState.projectRecords.find((candidate) => candidate.id === this.thread.projectId) ?? null
  )
  readonly projectName = $derived(this.project?.name ?? null)

  /** Live temporary (side) chats hanging off this thread. A side chat is
   *  conversation started off this thread, so the row marks it wherever the row
   *  is shown. The mark is a fact about the thread, never a control: clicking
   *  the row already opens the thread the side chat hangs off. */
  readonly temporaryChats = $derived(
    contextSidebarState.temporaryChatsFor(this.thread.projectId, this.thread.id)
  )
  readonly hasTemporaryChat = $derived(this.temporaryChats.length > 0)
  readonly temporaryChatLabel = $derived(
    this.temporaryChats.length > 1
      ? `${this.temporaryChats.length} temporary chats`
      : 'Temporary chat'
  )

  readonly effectivePinned = $derived(this.thread.pinned)

  /** The row's last-activity stamp, measured against the shared clock rather
   *  than the instant this row last happened to render. A quiet thread used to
   *  keep claiming "Now" until something unrelated re-rendered the row. */
  readonly lastActivityAge = $derived(
    formatCompactAge(this.thread.lastActivity, relativeTimeClock.now)
  )

  /** Distinct harnesses used in this thread's session, newest first. */
  readonly harnessIds = $derived.by((): string[] => {
    // Defensive dedupe: a harness may appear more than once in the source data
    // (rows without usage-table entries), and a keyed each
    // block over it must never see the same key twice.
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- a throwaway dedupe set for one derivation
    const ids = Array.from(new Set(this.thread.usedHarnessIds ?? []))
    if (this.thread.settings?.harnessId && !ids.includes(this.thread.settings.harnessId)) {
      return [...ids, this.thread.settings.harnessId]
    }
    return ids
  })

  harnessName(id: string): string {
    return agentDisplayName(id)
  }

  /** Harness icons shown on the full row's footer line before the `+n` chip. */
  readonly MAX_HARNESS_ICONS = 3

  /** Provider name for the thread's current model, resolved for its vendor icon. */
  readonly currentModelProviderName = $derived.by((): string | null => {
    const provider = resolveModelProvider(
      providerCatalog.cached(this.thread.projectId) ?? providerCatalog.allCached(),
      {
        providerId: this.thread.settings?.providerId,
        harnessId: this.thread.settings?.harnessId,
        modelId: this.thread.settings?.modelId
      }
    )
    return provider?.name ?? null
  })

  /** Provider id of the thread's current model   ids drive icon resolution so
   *  custom CodeInOven providers (`cio-…`) always render the CodeInOven mark. */
  readonly currentModelProviderId = $derived(this.thread.settings?.providerId ?? null)

  /** Whether the user is typing into this thread's composer right now.
   *
   *  Deliberately narrower than "has any unsent content": it reports a composer
   *  the user has actually touched, not a message waiting behind the thread's own
   *  run, and the two must stay apart or the row could not tell "waiting to send"
   *  from "typing now" -- which is the whole reason the secondary slot can say
   *  which of the two happened last. Live dictation counts too: from the first mic
   *  press through transcription the user is drafting with their voice, so the row
   *  reads draft before the transcript reaches the composer. */
  readonly isTyping = $derived(
    rendererRecovery.hasTypedContent(this.thread.projectId, this.thread.id) ||
      speechController.isCapturingThread(this.thread.id)
  )

  /** Whether a message is waiting behind the thread's own run. */
  readonly hasQueuedMessage = $derived(
    rendererRecovery.queuedMessageCount(this.thread.projectId, this.thread.id) > 0
  )

  /** Whether the message that will send next is waiting on other threads.
   *
   *  The head of the queue is what happens next, so a plain message ahead of a
   *  start-after keeps the plain clock: it still sends the moment the run stops.
   *  Only a head that cannot go without another thread finishing reads as
   *  scheduled. */
  readonly queueHeadWaits = $derived(
    (rendererRecovery.queuedMessageFor(this.thread.projectId, this.thread.id)?.startAfterThreads
      .length ?? 0) > 0
  )

  /** Orchestration worker/auditor threads stay silent: never presented as unread.
   *  A coordinator row, though, stays unread while any of its non-reporting
   *  workers is unread: it clears only once the coordinator itself and all of
   *  its workers are read. Reporting workers hold nothing open, since their
   *  progress shows through the Assignment lifecycle instead. */
  readonly effectiveRead = $derived(
    isOrchestrationChildThread(this.thread) ||
      (this.thread.read && !coordinatorHasUnreadWorkers(this.thread, scopeState.allScopeThreads))
  )

  /** A finished temporary (side) chat on this thread is still unread   the
   *  parent thread's own `read` flag never changes for side chats, so the
   *  badge comes from the side-chat store instead. */
  readonly hasTemporaryChatUnread = $derived(
    temporaryChatUnread.hasUnread(this.thread.projectId, this.thread.id)
  )

  /** When the most recent unread side chat of this thread landed (0 if none). */
  readonly temporaryChatUnreadAt = $derived(
    temporaryChatUnread.lastUnreadAt(this.thread.projectId, this.thread.id)
  )

  /** When the parent thread's own run last settled (0 if never in this window). */
  readonly primarySettledAt = $derived(agentRuns.settledAt(this.thread.projectId, this.thread.id))

  /** Aggregate child activity onto the Sr. Engineer row   the public source of truth. */
  readonly delegatedWorkActive = $derived(delegatesWorking(this.thread, scopeState.allScopeThreads))

  /** Whether a worker, auditor or pawn this thread owns is parked on the user.
   *  The child has no row of its own, so the gate is reported here, and it
   *  outranks the thread's own working state: the run it started is standing
   *  still until the user answers. */
  readonly delegatedAwaitingUser = $derived(
    delegatesAwaitingUser(this.thread, scopeState.allScopeThreads)
  )

  /** Whether this thread's own turn is producing work right now. The one
   *  live-working rule (`isThreadLiveWorking`) keeps a thread parked on the user
   *  out of this, so a permission, question, or secret card never reads as work in
   *  progress   its status is the authority until the user answers. */
  readonly ownWorking = $derived(isThreadLiveWorking(this.thread))

  /** Whether the row is live at all: its own turn, or the workers it dispatched.
   *  A Sr. Engineer row stays live while its workers run, even with its own turn
   *  parked between dispatches. */
  readonly isWorking = $derived(this.ownWorking || this.delegatedWorkActive)
  readonly isRetryPaused = $derived(this.thread.status === 'working-paused')
  /** Another CodeInOven instance owns this thread's in-flight turn, so its live
   *  output and its stop control are there rather than here. */
  readonly isForeignRun = $derived(foreignRuns.isForeign(this.thread.projectId, this.thread.id))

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
  readonly waitsOnSubagents = $derived(
    this.isWorking &&
      !this.isForeignRun &&
      (this.ownWorking
        ? threadMessages.waitsOnSubagents(this.thread.projectId, this.thread.id)
        : this.delegatedWorkActive)
  )
  /** Whether the row wears the working mark on its own account.
   *
   *  The persisted status is deliberately not a second source here. `isWorking`
   *  already falls back to it before any live session has settled the run, and
   *  from the moment a session settles, the live flag is the authority: reading
   *  the status again let a stale `planning`/`executing` row keep spinning on the
   *  sidebar while the header, the rail and the scope strips  every surface on
   *  the shared rule  had already read the thread as idle. */
  readonly isBusyIndicator = $derived(this.isWorking || this.isRetryPaused)
  readonly isRecording = $derived(speechController.isRecordingThread(this.thread.id))
  /** The thread's agent is driving the computer right now   window-scoped or
   *  desktop-scoped. Shares the recorder's indicator slot via `indicator`. */
  readonly isUsingComputerUse = $derived(pipState.isThreadUsingComputerUse(this.thread.id))
  /** The thread's agent is driving a display target (an emulator, a simulator, a
   *  mirrored screen) right now. Shares the same indicator slot. */
  readonly isUsingDisplay = $derived(displayAvailability.isThreadUsingDisplay(this.thread.id))
  /** When a browser tab owned by this thread started playing sound, or null while
   *  the thread's browser is silent. Shares the recorder's indicator slot. */
  readonly browserAudioAt = $derived(browserAudio.threadAudioStartedAt(this.thread.id))
  /** TTS playing on this thread   shares the recorder's indicator slot. */
  readonly isSpeaking = $derived(
    !this.isRecording && speechController.isSpeakingThread(this.thread.id)
  )
  /** The mic has closed but the transcript has not landed yet   same indicator
   *  slot, distinct label, shown only when neither recording nor speaking. */
  readonly isTranscribing = $derived(
    !this.isRecording && !this.isSpeaking && speechController.isTranscribingThread(this.thread.id)
  )
  /** Armed delivery of the transcription in flight: the user has told the app to
   *  send (or steer) the transcript the moment it lands. */
  readonly voiceSendStage = $derived(
    this.isTranscribing ? speechController.voiceSendStageForThread(this.thread.id) : null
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
  readonly activeIndicators = $derived.by((): ThreadIndicator[] => {
    const live: ThreadIndicator[] = []
    if (this.isRecording) live.push('recording')
    if (this.isSpeaking) live.push('speaking')
    if (this.isTranscribing) {
      live.push(
        this.voiceSendStage === 'steer'
          ? 'transcribing-steer'
          : this.voiceSendStage === 'send'
            ? 'transcribing-send'
            : 'transcribing'
      )
    }
    if (this.isUsingDisplay) live.push('display')
    if (this.isUsingComputerUse) live.push('computer-use')
    if (this.browserAudioAt !== null) live.push('browser-audio')
    for (const kind of browserAudio.activitiesForThread(this.thread.id)) {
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
        engineering: threadUsesEngineeringTooling(this.thread),
        dispatched: orchestrationCoordinatorState.hasDispatched(this.thread.id),
        delegates: pawnAgentsState.hasWorkers(this.thread.id),
        backgroundCommands: backgroundWork.count(this.thread.id)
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
  holdingDraft = $state(false)

  holdDraftDot(): void {
    this.holdingDraft = true
  }

  releaseDraftDot(): void {
    this.holdingDraft = false
  }

  readonly threadState = $derived.by((): ThreadState => {
    // A failure needs the user whether or not they have opened it: unread is
    // reserved for a completed run nobody has opened
    // (`settledThreadReadsUnread`), so a failed row wears its error mark from the
    // moment it settles and the green unread dot can never hide it.
    if (this.thread.status === 'failed') return 'error'
    if (this.thread.status === 'working-paused') return 'working-paused'
    if (this.thread.status === 'awaiting_approval') return 'approval'
    // A gate inside a hidden worker, auditor or pawn is the user's to answer,
    // and this row is the only one that can say so. It comes before the busy
    // marks on purpose: the thread's own turn is usually still running while it
    // waits on the blocked delegate, and a spinner there would hide the one
    // thing the run is standing still for.
    if (this.delegatedAwaitingUser) return 'approval'
    if (this.thread.status === 'spec') return 'spec'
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
    if (this.hasTemporaryChatUnread) {
      if (!this.effectiveRead && this.primarySettledAt > this.temporaryChatUnreadAt) return 'unread'
      return 'temporary-unread'
    }
    if (this.waitsOnSubagents) return 'waiting-subagents'
    if (this.isWorking) return 'working'
    // The draft run writes `planning` while it formulates in the background and
    // keeps it after the asking turn settles, so no live session owns the row
    // during that gap. That retained planning status is the row's only signal
    // that an Assignment is being formulated; give it the working spine in the
    // specification's colour instead of letting it fall back to settled.
    if (this.thread.status === 'planning') return 'formulating-assignment'
    // The confirmed terminal state wins over the busy flag so a finished turn
    // flips straight to done/unread instead of lingering on the spinner.
    if (settledThreadReadsUnread(this.thread, this.effectiveRead)) return 'unread'
    if (this.thread.status === 'completed') return 'completed'
    if (this.isBusyIndicator) return 'working'
    if (this.thread.status === 'created') return 'todo'
    return 'read'
  })

  /** The word a state that wants the user shows in the detailed row's end slot,
   *  or null when the state is quiet. Four states want them: parked on the user
   *  (approval), a failed run, a spec ready for review, and a run paused on a
   *  retry. Every other state keeps its age. */
  readonly stateWord = $derived.by((): { label: string; color: string } | null => {
    switch (this.threadState) {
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
  readonly secondaryStatus = $derived.by((): ThreadRowSecondary | null => {
    // Typing first, and the `todo` guard is the one case where the primary status
    // already says draft: a thread nothing has been sent into, so there is no
    // second status for the row to report.
    if (this.isTyping && this.threadState !== 'todo') return 'draft'
    if (this.hasQueuedMessage) return this.queueHeadWaits ? 'scheduled' : 'queued'
    // The post-send grace, which only covers the gap the queue and a confirmed
    // working state have not filled yet.
    if (this.holdingDraft && this.threadState !== 'todo') return 'draft'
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
  readonly primaryMark = $derived(
    this.isForeignRun ? THREAD_FOREIGN_MARK : threadStateMark(this.threadState)
  )

  /** The secondary status's mark, or null when nothing is waiting. */
  readonly secondaryMark = $derived(
    this.secondaryStatus === null ? null : threadSecondaryMark(this.secondaryStatus)
  )

  /** The glyph: the secondary status when something is waiting, else the primary
   *  one. The thread's own state never leaves the row, because the rail beneath
   *  still carries it. */
  readonly glyphMark = $derived(this.secondaryMark ?? this.primaryMark)

  /** The glyph component itself, so the markup renders whichever mark owns the
   *  slot directly (a capitalised value is a dynamic component in Svelte). */
  readonly GlyphMarkIcon = $derived(this.glyphMark.icon)

  /** What the whole mark is called: both statuses when the row carries two, so
   *  assistive technology hears the thread's state and not only its glyph. */
  readonly markLabel = $derived(
    this.secondaryMark
      ? `${this.primaryMark.label} · ${this.secondaryMark.label}`
      : this.primaryMark.label
  )

  /** The mark whose spine this row draws, or null when it draws no rail.
   *
   *  The thread's own state has first claim, and a settled thread has no rail of its
   *  own. A draft waiting on a settled thread takes the rail over, so a done thread
   *  the user is typing into shows the spine under its pen; a queued message or a
   *  start-after draws no rail of its own, so those rows keep their quiet glyph
   *  alone. `threadRailMark` owns that rule, in the vocabulary beside the marks. */
  readonly railMark = $derived(threadRailMark(this.primaryMark, this.secondaryMark))

  /** Whether this row draws a rail under its glyph at all. A settled thread with
   *  nothing waiting on it does not: with nothing left to do it should attract no
   *  attention, and its glyph stands alone, vertically centred. */
  readonly spineRailVisible = $derived(this.railMark !== null)

  /** Whether the state's glyph is drawn above the rail at all.
   *
   *  Live work drops it: a rail whose dashes come alight says "running" every
   *  cycle, so the working mark spends no height on a pickaxe that would only
   *  repeat it, and the rail takes the height the glyph held. A secondary status
   *  keeps the slot, because what is waiting on the thread is not what the rail is
   *  showing. */
  readonly isSettled = $derived(this.primaryMark.tone === 'done' && this.primaryMark.rail === false)
  readonly spineGlyphVisible = $derived(
    this.isSettled
      ? this.secondaryMark !== null
      : markDrawsGlyph(this.primaryMark, this.secondaryMark !== null)
  )

  /** A settled row with nothing waiting draws no spine, and its title sits flush
   *  left; the gutter opens only while the row has a state to show. */
  readonly spineVisible = $derived(this.spineGlyphVisible || this.spineRailVisible)

  /** Whether the rail's light climbs it: work this window is driving, lighting one
   *  whole dash at a time from the bottom to the top. */
  readonly spineRailClimbs = $derived(this.railMark !== null && markRailClimbs(this.railMark))

  /** Whether the rail stands full instead: every dash lit, nothing moving. Work
   *  another instance is driving, or a draft waiting on a settled thread. */
  readonly spineRailStandsLit = $derived(this.railMark !== null && markRailStandsLit(this.railMark))

  /** Whether this rail is drawn on the counted live grid rather than the mark's own
   *  still shape: the climbing light, the standing full rail and a waiting draft are
   *  the same spine seen different ways, so they share its dashes. */
  readonly spineRailOnLiveGrid = $derived(this.spineRailClimbs || this.spineRailStandsLit)

  /** The live rail's height as laid out, which is the only thing that decides how
   *  many dashes it has room for. A rail that has not been measured yet reports
   *  nothing here and the count answers with the fullest column, so the first frame
   *  is drawn where the row is about to land. */
  spineRailHeight = $state(0)

  /** How many dashes this rail's height has room for: the grid the row paints and
   *  the steps the light climbs it in, from one decision. */
  readonly spineDashCount = $derived(liveRailDashCount(this.spineRailHeight))

  /** The rail's paint: the rail mark's own colour, in the shape its dash names,
   *  which is the second carrier beside the hue. The rail is the same width as the
   *  glyph above it, so the mark reads as one column. */
  readonly spineRailPaint = $derived(this.railMark === null ? '' : railPaint(this.railMark))

  /** The light on a live rail, or the full face of one that stands: whole dashes at
   *  full strength, on the grid the reveal animation steps through, so a step lights
   *  a dash and never leaves a stretched half dash behind it. Both wear the same
   *  paint, which is what makes them read as one spine. */
  readonly spineLivePaint = $derived(
    this.railMark === null ? '' : liveRailPaint(this.railMark, this.spineDashCount)
  )

  /** The track a live rail lights along: the same dashes on the same grid, in a
   *  fraction of the state's colour, so the spine keeps its full height and its
   *  shape between one lit dash and the next. */
  readonly spineTrackPaint = $derived(
    this.railMark === null ? '' : liveRailPaint(this.railMark, this.spineDashCount, RAIL_TRACK_INK)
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
  readonly lit = $derived(this.selected || (!this.picker && threadRowPress.id === this.thread.id))

  readonly rowTintStyle = $derived.by(() => {
    const ground = this.lit ? 'var(--color-selected)' : 'transparent'
    if (this.threadState === 'approval') {
      return `background: color-mix(in srgb, var(--color-warning) 8%, ${ground});`
    }
    if (this.threadState === 'error') {
      return `background: color-mix(in srgb, var(--color-danger) 8%, ${ground});`
    }
    return ''
  })

  /** Title colour, shared by every row layout. */
  /** The origin badge an orchestrated dispatch wears, above its title. */
  readonly dispatchBadge = $derived(dispatchBadgeFor(this.thread))

  readonly titleClass = $derived(
    this.threadState === 'approval'
      ? 'font-medium text-warning'
      : this.threadState === 'unread' || this.threadState === 'temporary-unread'
        ? 'font-medium text-foreground'
        : 'text-foreground'
  )

  /** Row padding and line rhythm. The detailed row keeps its own lines tight
   *  and spends its space between rows instead, so consecutive entries read as
   *  separate cards rather than one tall block. Its left padding also clears the
   *  state rail, which runs the full height of the row. */
  readonly rowLayoutClass = $derived(
    this.detailed
      ? `gap-1 py-1.5 pr-2.5 mb-3 relative transition-[padding] duration-200 motion-reduce:transition-none ${this.spineVisible ? 'pl-[1.625rem]' : 'pl-2.5'}`
      : this.compact
        ? 'gap-1 px-2 py-1 mb-1'
        : 'gap-1 px-2 py-1.5 mb-1'
  )

  /** Human-readable stage label, only meaningful when isWorking is true. */
  readonly stageLabel = $derived.by((): string => {
    if (this.waitsOnSubagents) return 'Waiting on sub-agents'
    switch (this.thread.status) {
      case 'planning':
        return 'Planning'
      case 'executing':
        return 'Working'
      case 'working-paused':
        return threadStatusPolicy(this.thread.status).label
      default:
        return this.delegatedWorkActive ? 'Coordinating delegated work' : ''
    }
  })

  readonly scopeBucket = $derived(threadScopeBucket(this.thread))

  /** Whether the scope chip shows at all. The detailed row draws it on its
   *  context line, beside the project name; the one/two-line row keeps it on its
   *  footer. `hideScope` is the caller saying the surrounding view is already
   *  scoped. */
  readonly scopeVisible = $derived(this.scopeBucket !== null && !this.hideScope)

  /** Whether the thread runs on an Oven rather than this computer. */
  readonly isRemote = $derived(
    Boolean(this.thread.settings?.ovenId && this.thread.settings.ovenId !== LOCAL_OVEN_ID)
  )

  /** Oven the thread runs on, resolved for its mark. Its name lives on the
   *  hover card, so a row only carries the box icon. */
  readonly oven = $derived(this.isRemote ? ovens.identity(this.thread.settings?.ovenId) : null)

  /** Git branch the thread's checkout is on, when main resolved one.
   *  A branch that merely restates the scope's own name (managed `cio/<slug>`
   *  branches included) is left off the row so the scope chip keeps the space. */
  readonly branch = $derived.by(() => {
    const name = this.thread.branch?.trim() || null
    if (name === null || name === this.hideBranch) return null
    if (this.scopeBucket && branchMatchesScopeName(name, this.scopeBucket.name)) return null
    return name
  })

  /** The branch as the row shows it: the whole name, and the browser's own
   *  ellipsis only when the line genuinely runs out of width. It used to be cut
   *  to four characters, which hid the part that tells two branches apart while
   *  the row still had room to spare. */
  readonly branchLabel = $derived(this.branch)

  /** The authored-work sessions this thread has entered, in the canonical order
   *  the markers are drawn in. Drawn from the persisted set: main records every
   *  session the thread enters, so a thread that designed something and later cut
   *  a video about it draws both marks rather than the last one over the first. */
  readonly authoredWorkKinds = $derived(
    this.thread.authoredWorkKinds ??
      (this.thread.authoredWorkKind ? [this.thread.authoredWorkKind] : [])
  )

  readonly hasNote = $derived(threadNotesState.has(this.thread.id))

  /** Whether the bottom line (harnesses, scope, branch, time) is shown. A remote
   *  thread always shows it: the Oven and the branch belong on every row of it,
   *  and a temporary chat's mark lives on that line. */
  readonly showBottomRow = $derived(
    this.authoredWorkKinds.length > 0 ||
      this.scopeBucket !== null ||
      this.harnessIds.length > 1 ||
      this.hasNote ||
      this.hasTemporaryChat ||
      this.isRemote ||
      this.branch !== null ||
      this.dispatchBadge !== null
  )

  /** Whether the meta line names the project: the project's own icon and the
   *  name, or the container glyph for hidden containers. A project's own list
   *  hides the name but still shows the icon. */
  readonly showProjectMeta = $derived(
    Boolean(
      this.projectIconUrl || this.projectIconGlyph || (this.projectName && !this.hideProjectName)
    )
  )

  /** The one mark a row can carry before its project: a pin or a bookmark, in
   *  the place the user reaches for when they want it gone again. */
  readonly pinMarkVisible = $derived(this.effectivePinned || Boolean(this.thread.bookmarked))

  /** Whether the detailed row has anything for its meta line besides the
   *  last-edited time: what the thread ran with, where it ran, the branch and
   *  every marker it carries. With none of those, the time rides on the primary
   *  line and the row stays two lines tall. The scope is not counted here: it
   *  lives on the context line above, so a thread whose only extra is a scope
   *  does not open a meta line just to fill it. */
  readonly hasRowExtras = $derived(
    this.harnessIds.length > 0 ||
      this.branch !== null ||
      this.isRemote ||
      this.hasNote ||
      this.hasTemporaryChat ||
      this.authoredWorkKinds.length > 0 ||
      this.dispatchBadge !== null ||
      this.scopeVisible ||
      this.showProjectMeta ||
      this.pinMarkVisible
  )

  /** Status remains visible for pinned threads; hover temporarily reveals the pin action. */
  readonly pinVisible = $derived(this.hovered || this.effectivePinned)

  /** Tooltip for the row's one visible mark in the dot layouts: the only place a
   *  collapsed row can explain itself, since the badge is a bare dot or icon.
   *  Both statuses are named when the row carries two, so a collapsed row never
   *  hides the thread's own state behind the thing waiting on it. */
  readonly badgeTitle = $derived.by((): string => {
    const primary = this.isForeignRun
      ? 'Running in another instance'
      : this.isRetryPaused || this.isWorking
        ? this.stageLabel || this.primaryMark.label
        : this.thread.status === 'spec'
          ? 'Spec ready'
          : this.threadState === 'approval'
            ? threadStatusPolicy(this.thread.status).label
            : this.threadState === 'temporary-unread'
              ? 'Temporary chat unread'
              : this.primaryMark.label
    return this.secondaryMark ? `${primary} · ${this.secondaryMark.label}` : primary
  })

  /** Maps ThreadState to StatusBadge props   all colours flow through the
   *  canonical StatusBadge component so every indicator stays consistent. */
  readonly badgeProps = $derived.by(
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
      if (this.threadState === 'waiting-subagents') {
        return { variant: 'icon', icon: this.primaryMark.icon, tone: 'working' }
      }
      if (this.secondaryMark) {
        return this.secondaryStatus === 'draft'
          ? { stage: 'todo' }
          : { variant: 'icon', stage: 'working', icon: this.secondaryMark.icon }
      }
      switch (this.threadState) {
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
          return this.isForeignRun
            ? { variant: 'icon', icon: this.primaryMark.icon, tone: 'working' }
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
}
