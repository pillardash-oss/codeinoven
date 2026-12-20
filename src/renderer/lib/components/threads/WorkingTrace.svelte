<script lang="ts">
  import CioSubagent from '@pdslng/cio-icon/CioSubagent.svelte'
  import { onDestroy, tick } from 'svelte'
  import { slide } from 'svelte/transition'
  import { foldSlide } from '$lib/components/shared/card-motion'
  import ActionSheet from '../ui/ActionSheet.svelte'
  import type { MenuItem } from '$lib/components/shared/ThreadDropdown.svelte'
  import type {
    AgentPart,
    OvenPrepareStep,
    ThinkingLevel,
    TurnCheckpointChangeSummary
  } from '$shared/types'
  import type { TraceSpan } from '$shared/working-trace-span'
  import { traceEndInstant } from '$shared/working-trace-span'
  import type { OvenAppearance } from '$shared/ovens'
  import { isImageMime } from '$lib/mime'
  import { FileBlobUrlManager } from '$lib/media-urls.svelte'
  import type { SubagentPart } from '$lib/working-trace-parts'
  import {
    groupTraceIntoChains,
    isSubagentPart,
    latestWorkingTraceParts,
    mergeTurnSubagents,
    tracePartsSpan
  } from '$lib/working-trace-parts'
  import { ElapsedTimer } from '$lib/elapsed.svelte'
  import {
    subagentIsRunning,
    subagentStatusLabel,
    subagentTaskLabel
  } from '$lib/subagent-presentation'
  import WorkingTraceChain from './WorkingTraceChain.svelte'
  import WorkingTraceStatus from './WorkingTraceStatus.svelte'
  import WorkingTraceSummary from './WorkingTraceSummary.svelte'
  import { subagentBadgeLabel, subagentBadgeTitle } from './working-trace-subagents'
  import { workingTraceStartTime } from './working-trace-start'
  import { traceStepExpansion, traceStepScope } from '$lib/stores/trace-step-expansion.svelte'

  interface Props {
    parts: AgentPart[]
    open?: boolean
    busy?: boolean
    /** True once this trace's turn produced a completed assistant message   the
     *  only condition under which the trace may fold itself. */
    done?: boolean
    /** True when this trace was rehydrated from persisted state because no live
     *  session activity is confirming the run. Renders a saved-activity note
     *  instead of a live "Agent working…" spinner. */
    rehydrated?: boolean
    /** True when this run belongs to another CodeInOven instance, which is where
     *  its live output and stop control are. */
    foreignRun?: boolean
    /** What the app is doing before the harness streams, e.g. preparing a remote
     *  checkout or cloning a repository. */
    note?: string | null
    /** The parallel preparation steps behind that note: install the harness,
     *  install git, clone the checkout. Each reports its own state. */
    steps?: OvenPrepareStep[] | null
    /** What this trace is, in the header. Defaults to "Worked" once settled
     *  and "Working" while live. A trace that belongs to another session   an
     *  Assignment draft offshoot bubbled up into its coordinator thread   names
     *  itself here, so it never reads as a second copy of the turn's own trace
     *  above it. */
    headerLabel?: string
    initialOpen?: boolean
    /**
     * This trace's fold state, when the caller already keeps it.
     *
     * The conversation keeps the fold for the live turn so the line underneath
     * can say what is happening while the trace is closed, and it is the only
     * way those two can never disagree: passing it makes the trace draw exactly
     * this value, and every change goes back through `onToggle` instead of being
     * applied here. Leave it undefined for a trace that owns its own fold, which
     * is every other trace.
     */
    folded?: boolean
    initialUserOpened?: boolean
    /** True when the user explicitly folded this turn's trace. A folded trace
     *  stays folded   it is never force-opened by the busy state or a remount
     *  until a new turn begins. */
    initiallyFolded?: boolean
    /** When the agent started working on this trace; used to show a live duration. */
    startTime?: number
    /**
     * The instant this turn's last message closed, once the turn has really
     * closed (see `traceEndInstant`).
     *
     * A turn outlives its last step: the harness writes its answer afterwards,
     * and it can sit quiet for a long time before it does. The header states the
     * duration of the turn, so the close ends it, and the mounted span — the
     * extent of the rows underneath — only stands in when no close was reported.
     */
    closedAt?: number
    /**
     * The app's own end of this turn, for a trace that mounts no entries to
     * measure.
     *
     * A folded trace mounts none, so a settled turn reports its duration from
     * this boundary instead of from whatever window happens to be on screen.
     * A reported `closedAt` outranks it.
     */
    endTime?: number
    /** Attribution for the model currently working on this trace. */
    modelLabel?: string | null
    /**
     * True where the header must carry no attribution at all, only the work and
     * the fold control: inside a group conversation the trace belongs to the
     * speaker named above its bubble, and in a temporary chat the message footer
     * already names the model that answered.
     */
    hideAttribution?: boolean
    /**
     * True inside a group reply, where the trace is a section of the bubble rather
     * than a band of its own. Its rows then take the bubble's own surface instead
     * of painting the darker app fill behind them.
     */
    flat?: boolean
    /**
     * A maximum height for the open body, in rem.
     *
     * A group bubble is a reply, not a page: an expanding trace would drag the
     * bubble with it and push the rest of the conversation away. The body scrolls
     * inside that ceiling instead, so the bubble keeps one height while the work
     * keeps arriving.
     */
    bodyMaxHeightRem?: number
    /** True while this trace is on screen. A hidden trace   the workspace keeps
     *  a thread mounted behind Settings/Scope and other views   does not pull
     *  its older durable pages, so coming back mounts what the reader is
     *  looking at instead of streaming in a turn nobody is reading. */
    active?: boolean
    /** Total thinking and tool steps the whole turn holds, from the durable
     *  fold. The header shows this even when only the newest window of steps is
     *  mounted, so the count states the turn's real size instead of climbing as
     *  older pages load. Zero when the turn's total is not known. */
    totalSteps?: number
    /** True when the durable stream holds entries older than the oldest this
     *  trace holds, so the top of the trace can pull another page. */
    olderPartsAvailable?: boolean
    /**
     * Every sub-agent step the whole turn delegated to, from the durable fold,
     * whether or not it is inside `parts`.
     *
     * A trace mounts one bounded page at a time and a turn spawns its workers
     * near the start, so the page on screen often holds none of them. The header
     * badge reports the turn from this list, and it must say so even while the
     * step that delegated the work sits on a page nobody has scrolled to.
     */
    turnSubagentParts?: AgentPart[]
    /** True when any step of this whole turn compacted its context, from the
     *  durable fold, so the header marks it even while the compaction step sits
     *  on a page nobody has scrolled to. */
    turnCompacted?: boolean
    /** Earliest start to latest end across this whole turn's steps, from the
     *  durable fold. The header duration reads this instead of the mounted
     *  entries, which cover only the pages loaded so far. */
    turnSpan?: TraceSpan | null
    /** Pull the next older durable page into this trace's parts. Called once per
     *  gesture at the trace's top, and to fill a trace whose content fits. */
    onLoadOlderParts?: () => void | Promise<void>
    /** Thinking level used for this trace's turn, when the model reasons. */
    thinkingLevel?: ThinkingLevel | null
    providerName?: string | null
    providerId?: string | null
    harnessId?: string | null
    harnessName?: string | null
    accountLabel?: string | null
    accountId?: string | null
    ovenLabel?: string | null
    ovenIsLocal?: boolean
    ovenAppearance?: OvenAppearance
    isFast?: boolean
    projectId?: string
    threadId?: string
    checkpointId?: string | null
    checkpointPaths?: string[]
    checkpointChanges?: TurnCheckpointChangeSummary[]
    onToggle?: (open: boolean, userOpened: boolean, userFolded: boolean) => void
    /**
     * Tell the conversation the reader took the viewport by working inside this
     * trace.
     *
     * A trace body is not height-bounded inside the transcript, so its rows grow
     * the transcript itself: opening a tool call there resizes the scroller, and
     * a tail follower that is still engaged re-anchors the reader to the bottom
     * on that very resize   and again on every step the run appends afterwards.
     * The card they opened slides off the top of the screen each time.
     *
     * The reader's gesture is what moves the viewport out of the reading band,
     * so the caller that owns the scroller hears about it here and hands the
     * viewport to them instead of following the tail.
     */
    onReaderClaimsViewport?: () => void
    onOpenSubagent?: (part: Extract<AgentPart, { type: 'subagent' }>) => void
    onCiteFile?: (path: string, line?: number) => void
    /** Rewrites a chain's output before it is drawn. A conversation whose text
     *  carries app machinery (an assistant authoring turn) hands its own
     *  filter here, so a step's text reads like the turn's answer does. */
    formatOutput?: (text: string) => string
  }

  let {
    parts,
    open = false,
    busy = false,
    done = false,
    rehydrated = false,
    foreignRun = false,
    note = null,
    steps = null,
    headerLabel = 'Worked',
    initialOpen = false,
    folded,
    initialUserOpened = false,
    initiallyFolded = false,
    startTime,
    closedAt,
    endTime,
    active = true,
    totalSteps = 0,
    olderPartsAvailable = false,
    turnSubagentParts = [],
    turnCompacted = false,
    turnSpan = null,
    onLoadOlderParts,
    modelLabel = null,
    hideAttribution = false,
    flat = false,
    bodyMaxHeightRem,
    thinkingLevel = null,
    providerName,
    providerId,
    harnessId,
    harnessName,
    accountLabel,
    ovenLabel,
    ovenIsLocal,
    ovenAppearance,
    isFast = false,
    projectId,
    threadId,
    checkpointId = null,
    checkpointPaths = [],
    checkpointChanges = [],
    onToggle,
    onReaderClaimsViewport,
    onOpenSubagent,
    onCiteFile,
    formatOutput
  }: Props = $props()

  // Intentional initial-value capture   props are only used to seed local state.
  // Only a trace that is live right now may mount open, and only when the reader
  // has not folded it. Everything else   a settled turn, and a turn whose
  // completion was never recorded because the run was cut short (an app quit or
  // restart mid-turn leaves `done` false for a turn that is no longer working)
  //   mounts folded instead of staying expanded forever.
  // svelte-ignore state_referenced_locally
  let localOpen = $state(
    initialUserOpened || (busy && !done && !initiallyFolded && (open || initialOpen))
  )
  // svelte-ignore state_referenced_locally
  let localUserOpened = $state(initialUserOpened)
  // svelte-ignore state_referenced_locally
  let localUserFolded = $state(initiallyFolded)
  /** True when the caller owns the fold, so this trace only reflects it. */
  const controlled = $derived(folded !== undefined)
  const userOpened = $derived(controlled ? initialUserOpened : localUserOpened)
  const userFolded = $derived(controlled ? initiallyFolded : localUserFolded)
  /** True once this mount has carried live work. A trace that was live and is
   *  not any more has settled, whether or not the turn reported its completion.
   *  Plain, not reactive: only the run-state effect below reads it. */
  let sawLiveWork = false
  /** True once this mount has folded itself for a settled run. The close
   *  happens once, so a trace the reader opens after it stays open for as long
   *  as the visit lasts. Plain, not reactive: only the run-state effect writes
   *  and reads it. */
  let autoClosedOnSettle = false
  /** Newest activity this trace was already showing (or had already folded) the
   *  last time it decided whether to open.
   *
   *  A turn the app is still holding can be resumed by an automatic retry: the
   *  run goes busy again with the PREVIOUS attempt's steps still mounted. Opening
   *  the body for that inserts a screenful of work above the reader and pushes
   *  the transcript they were reading down, and the fold that follows pushes it
   *  straight back, which is the jumping scroll a retrying thread shows. Only
   *  genuinely new work past this mark may open the trace by itself. `-1` means
   *  it has not been captured yet. Plain not reactive: the run-state effect owns
   *  it. */
  let openedAtActivity = -1
  /**
   * The fold this effect last asked the owner for, and the activity it asked at.
   *
   * A controlled trace reports a fold to its owner and reads the answer back as
   * `folded`. When the owner does not hand that answer back (the run store keeps
   * its own idea of whether a trace is open, and a run whose stream and run state
   * disagree clears it again), asking on every flush is an update-depth loop:
   * the trace opens, the owner closes it, the effect opens it again, and Svelte
   * aborts after a thousand passes with `effect_update_depth_exceeded`. One
   * request per activity value is enough: either the owner honours it, or it has
   * a reason this component cannot see, and repeating cannot change either.
   * Plain not reactive: only this effect writes it.
   */
  let foldRequest: { open: boolean; activity: number } | null = null
  let imageUrls = new FileBlobUrlManager()
  const visibleParts = $derived(latestWorkingTraceParts(parts))
  const isOpen = $derived(controlled ? !folded : localOpen)
  /** The conversation this trace belongs to: the key its steps' expansion state
   *  is remembered against, for as long as the reader stays in the thread. */
  const stepScope = $derived(traceStepScope(projectId, threadId))
  /** Whether the reader has a step open inside this trace. */
  const holdsExpandedStep = $derived(
    visibleParts.some(
      (part) => part.type !== 'text' && traceStepExpansion.isOpen(stepScope, part.id)
    )
  )
  /** True while a page is being pulled in above the mounted rows. The chain
   *  key is the step that opened it, so prepending an older page remounts the
   *  chain that now starts at the older step. Its fold animation must stay off
   *  during that remount, or the body measures mid-slide and the reader's
   *  place is corrected by a height the transition has not finished growing. */
  let pagingOlder = $state(false)
  /** The trace's root. It exists only to find the transcript scroller the trace
   *  lives in, because the trace no longer owns a scroller of its own. */
  let traceRootEl = $state<HTMLDivElement>()
  /** The trace body. Its oldest mounted child is the sentinel that older pages
   *  load above once the reader reaches the top of the mounted work. */
  let traceBodyEl = $state<HTMLDivElement>()
  /** The transcript scroller that now drives the trace's own scrolling. */
  const scrollRoot = $derived(traceRootEl?.closest('.conversation-scroll') ?? null)
  /** The element whose scrolling reaches this trace's older pages.
   *
   * A full-width trace has no scroller of its own, so the transcript arriving at
   * its top is the reader reaching its oldest work. A group reply is height
   * bounded and scrolls inside its own body, and a scroll never leaves that box,
   * so the body is what paging has to listen to there. */
  const pagingRoot = $derived(bodyMaxHeightRem === undefined ? scrollRoot : (traceBodyEl ?? null))
  /** The sticky header's measured height, published as a custom property so a
   *  chain's fold header pins directly beneath it instead of under it. */
  let traceHeaderHeight = $state(0)
  /** How far below the scroller's top the oldest mounted work counts as the top. */
  const pagingTopInset = $derived(bodyMaxHeightRem === undefined ? traceHeaderHeight : 0)
  /**
   * Whether the height-bounded body is following the live tail.
   *
   * A group reply's trace is a small scroller of its own, and a run appends a
   * row at a time to it. Without this the newest step always landed below the
   * fold, so the work could not be watched as it arrived and every attempt to
   * follow it meant chasing the scrollbar. Latched from the reader's own
   * position: at the bottom of the box it keeps the newest entry in view, and
   * the moment they scroll up it stops and leaves them where they are.
   */
  let followingTail = true
  /** How close to the bottom still counts as following. */
  const TRACE_TAIL_REACH = 24
  /** The turn's trace as chains of thought, grouped from the mounted steps.
   *  A chain that produced an output is keyed by that output, which is the
   *  boundary that defines it, so paging older steps in above never remounts a
   *  chain or replays its fold. */
  const chains = $derived(groupTraceIntoChains(visibleParts))
  /** Thinking and tool steps currently mounted. */
  const mountedStepCount = $derived(visibleParts.filter((part) => part.type !== 'text').length)
  /** The header count: the whole turn's step total when the durable fold reports
   *  it, so a trace showing only its newest window still states the real size
   *  and the figure never climbs as older pages load. */
  const stepCount = $derived(Math.max(mountedStepCount, totalSteps))
  /** Whether older mounted steps exist beyond what is currently on screen.
   *  The durable fold's own `hasOlder` flag can lag behind a live header when
   *  parts arrived through a path that did not also toggle it; the turn's own
   *  step total is the second witness, so a trace that reports more steps than
   *  it has mounted can still ask for the older page. */
  const hasOlderSteps = $derived(olderPartsAvailable || totalSteps > mountedStepCount)
  /** The trace's whole wall-clock span, from its earliest entry to its latest.
   *  The turn's own span wins when the durable fold reported one: the mounted
   *  entries are only the pages loaded so far. */
  const traceSpan = $derived(turnSpan ?? tracePartsSpan(visibleParts))
  /** True while an older page is in flight, so one arrival loads exactly one
   *  page. Plain, not reactive: only the scroll handler reads it and nothing
   *  renders from it. */
  let loadingOlderParts = false
  /** Latched while the oldest mounted step sits in the top zone, so standing
   *  there does not load a page per scroll event. */
  let atTraceTop = false
  /** How many older pages one arrival at the top may pull. A page mounts above
   *  the viewport and the correction below keeps the reader where they were, so
   *  the sentinel can land right back in the top zone: a page of folded chain
   *  headers is shorter than the reach, and a page the body already drew adds
   *  no height at all. Without this loop that one page was all a reader ever
   *  got, however much they kept scrolling back. Bounded so a trace made of
   *  one-line pages cannot run away into the whole turn. */
  const TRACE_FILL_LIMIT = 8

  /** Pull older pages while the reader stays at the top of the mounted work,
   *  holding their place across every prepend. The added rows land above what
   *  is on screen, so the scroller is moved down by exactly the height they
   *  added. The transcript turns native scroll anchoring off, so this is the
   *  only correction applied.
   *
   *  `byReader` is true only when an upward scroll asked for the page: that is
   *  the reader working inside this trace, and the settle fold must not take
   *  the page they reached off the screen. The automatic fill below the
   *  transcript is the app's own doing and leaves the fold alone. */
  async function pullOlderPage(byReader = false): Promise<void> {
    if (loadingOlderParts) return
    loadingOlderParts = true
    pagingOlder = true
    try {
      for (let pulled = 0; pulled < TRACE_FILL_LIMIT; pulled += 1) {
        if (!hasOlderSteps || !onLoadOlderParts) return
        const body = traceBodyEl
        if (!body || !pagingRoot) return
        // The body is the trace's own content box: its height moves only when
        // the trace grows, where the transcript's scroll height also moves for
        // every other message that streams while the read is in flight.
        const previousBodyHeight = body.scrollHeight
        try {
          await onLoadOlderParts()
        } catch {
          // A failed page read leaves the reader where they are; the next
          // gesture tries again.
          return
        }
        if (byReader) markReaderInteraction()
        await tick()
        const scroller = pagingRoot
        if (!scroller) return
        const grown = (traceBodyEl?.scrollHeight ?? previousBodyHeight) - previousBodyHeight
        if (grown > 0) scroller.scrollTop += grown
        // The sentinel left the top zone: the page the reader asked for is
        // behind them, and the next gesture is theirs, not another load.
        if (!traceTopReached()) return
      }
    } finally {
      await tick()
      pagingOlder = false
      loadingOlderParts = false
      // A batch can end while the oldest mounted row is still in the top zone:
      // a page made mostly of bookkeeping entries (step markers, task-list
      // snapshots) grows the fold but hardly moves the rendered rows, so the
      // latch this batch set would block every later scroll-up and leave the
      // reader on the same couple of steps. Releasing it here lets the next
      // upward scroll page again instead of hitting the latch forever.
      atTraceTop = false
    }
  }

  /** True while the oldest mounted step sits at the trace header, where the
   *  reader has reached the top of the loaded work. The body's current first
   *  child is the sentinel: once a page lands above it the sentinel is pushed
   *  out of the zone, which is what stops one arrival loading page after page.
   *
   *  The zone reaches one viewport below the header line as well as above it:
   *  a fast scroll can carry the sentinel past the narrow band between two
   *  scroll events, and a reader who overshot is at the top more than one who
   *  stopped exactly inside it. */
  function traceTopReached(): boolean {
    const root = pagingRoot
    const body = traceBodyEl
    if (!root || !body) return false
    // At the very top of the loaded content there is nothing left to scroll
    // toward, whatever sits above the trace (the prompt, an earlier answer).
    // Measuring only against the trace header failed when the prompt above it
    // kept the first row hundreds of pixels down the scroller, so the top of
    // the conversation never paged older steps in.
    if (root.scrollTop <= 1) return isOpen
    const oldest = body.firstElementChild
    // A trace with nothing mounted is already at the top of what it shows: it
    // has to pull its first page before it has a sentinel to measure.
    if (!oldest) return isOpen
    const offset = oldest.getBoundingClientRect().top - root.getBoundingClientRect().top
    // The oldest mounted row has entered the viewport (or sits within one
    // viewport above it, where a fast scroll overshoots the narrow top band).
    // It no longer has to reach the trace header itself: a prompt or other
    // block above the trace can sit above it at the scroll top forever.
    return offset <= root.clientHeight && offset >= pagingTopInset - root.clientHeight
  }

  /** Fold the trace so its header keeps the screen position it already had.
   *  While the body is mounted and the reader is inside it the header is pinned
   *  to the top of the transcript, so collapsing the body without touching the
   *  scroller would throw the header off the top and drop the reader wherever
   *  that scroll offset now lands. Moving the scroller to the header's own
   *  content offset leaves the header exactly where the eye last saw it and
   *  slides the work below up to meet it. A reader parked below the trace on the
   *  answer, or already above the header, keeps their place. */
  function foldToHeader(): void {
    const root = scrollRoot
    const trace = traceRootEl
    if (!root || !trace) return
    const rootRect = root.getBoundingClientRect()
    const headerOffset = trace.getBoundingClientRect().top - rootRect.top + root.scrollTop
    const body = traceBodyEl
    if (body) {
      const bodyBottom = body.getBoundingClientRect().bottom - rootRect.top + root.scrollTop
      if (root.scrollTop > bodyBottom) return
    }
    if (root.scrollTop <= headerOffset) return
    root.scrollTop = headerOffset
  }

  /** True when the oldest mounted trace row is inside the visible area of its
   *  paging scroller. A full-width trace can be shorter than the transcript
   *  viewport (it has no scroller of its own), so a scroll event never fires
   *  when the reader wheels up over its rows: the wheel gesture itself has to
   *  ask for the older page. */
  function oldestMountedWorkVisible(): boolean {
    const root = pagingRoot
    const body = traceBodyEl
    if (!root || !body) return false
    const oldest = body.firstElementChild
    if (!oldest) return true
    const rootRect = root.getBoundingClientRect()
    const oldestRect = oldest.getBoundingClientRect()
    return oldestRect.bottom > rootRect.top && oldestRect.top < rootRect.bottom
  }

  // A wheel-up over the trace itself asks for older steps even when the
  // transcript has nothing to scroll. One page per gesture burst: the page
  // prepends above the reader (the transcript compensates their scrollTop), so
  // loading on every wheel tick of one flick would keep cancelling the gesture.
  let lastWheelOlderAt = 0
  $effect(() => {
    const el = traceRootEl
    if (!el || !isOpen) return
    const onWheel = (event: WheelEvent): void => {
      if (event.deltaY >= 0) return
      if (!active || !hasOlderSteps || !onLoadOlderParts) return
      if (!oldestMountedWorkVisible()) return
      const now = Date.now()
      if (now - lastWheelOlderAt < 250) return
      lastWheelOlderAt = now
      void pullOlderPage(true)
    }
    el.addEventListener('wheel', onWheel, { passive: true })
    return () => el.removeEventListener('wheel', onWheel)
  })

  // The transcript scroller drives a full-width trace, and a height-bounded
  // reply body drives its own. Reaching the top of the mounted work on a
  // scroll-up loads one older page; following the live tail and keeping the
  // reader's place across content growth stay the transcript's job, so nothing
  // scrolls this trace by hand any more.
  $effect(() => {
    const root = pagingRoot
    if (!root || !isOpen || !active || !hasOlderSteps || !onLoadOlderParts) return
    let previousTop = root.scrollTop
    const onScroll = (): void => {
      const top = root.scrollTop
      const scrolledUp = top < previousTop
      previousTop = top
      if (!scrolledUp) return
      if (!isOpen) return
      if (!traceTopReached()) {
        atTraceTop = false
        return
      }
      if (atTraceTop) return
      atTraceTop = true
      void pullOlderPage(true)
    }
    root.addEventListener('scroll', onScroll, { passive: true })
    return () => root.removeEventListener('scroll', onScroll)
  })

  // Watch the bounded body's own scroll position, so following the tail is the
  // reader's choice and not a guess: at the bottom it follows, and one scroll up
  // hands the position back to them.
  $effect(() => {
    const body = traceBodyEl
    if (!body || bodyMaxHeightRem === undefined) return
    const nearBottom = (): boolean =>
      body.scrollHeight - body.scrollTop - body.clientHeight <= TRACE_TAIL_REACH
    followingTail = nearBottom()
    const onScroll = (): void => {
      followingTail = nearBottom()
    }
    body.addEventListener('scroll', onScroll, { passive: true })
    return () => body.removeEventListener('scroll', onScroll)
  })

  // A new step while the reader is at the bottom of the box: keep the newest
  // entry in view instead of appending it below the fold. The scroll waits a
  // frame, after the new row has been laid out.
  $effect(() => {
    void visibleParts.length
    void chains.length
    const body = traceBodyEl
    if (!body || bodyMaxHeightRem === undefined || !followingTail) return
    const frame = requestAnimationFrame(() => {
      if (!followingTail) return
      const el = traceBodyEl
      if (el) el.scrollTop = el.scrollHeight
    })
    return () => cancelAnimationFrame(frame)
  })

  // A trace that shows fewer rows than a screenful leaves older steps behind a
  // scroll of its own it does not have, so fill up to the visible height one
  // page at a time until the trace fills that height or the turn's older entries
  // run out. The target is the trace's own surface, never the whole transcript:
  // measuring the transcript meant a long conversation suppressed the fill, and
  // a run showing two of its twenty-five steps opened with two rows in a thread
  // that could scroll but whose trace could not page itself into view. Bounded
  // by the viewport, never the turn, so a long turn still opens on a fraction
  // of its steps.
  $effect(() => {
    void visibleParts.length
    void parts.length
    void isOpen
    void hasOlderSteps
    if (!isOpen || !active || !hasOlderSteps || !onLoadOlderParts) return
    const root = pagingRoot
    const body = traceBodyEl
    if (!root || !body) return
    // A bounded reply body is capped rather than sized by its content, so its
    // own client height is the ceiling it should fill; a full-width trace fills
    // the transcript's viewport instead.
    const fillTarget = bodyMaxHeightRem === undefined ? root.clientHeight : bodyMaxHeightRem * 16
    if (body.scrollHeight >= fillTarget) return
    const bodyRect = body.getBoundingClientRect()
    const rootRect = root.getBoundingClientRect()
    // A trace scrolled out of view is not filled: nobody is reading it, and it
    // would pull pages for a turn that is not on screen.
    if (bodyRect.bottom <= rootRect.top || bodyRect.top >= rootRect.bottom) return
    void pullOlderPage()
  })

  // When no explicit start is available, fall back to the earliest timestamp the
  // whole turn reported, then to the mounted entries, so the timer keeps counting
  // even at message boundaries and never restarts from a page of the turn.
  const effectiveStartTime = $derived(
    workingTraceStartTime(visibleParts, startTime ?? traceSpan?.start)
  )

  /**
   * True while the turn this trace belongs to is still in progress.
   *
   * This is the trace's own claim about the work, and the header's orb reads it:
   * a trace the run is still feeding is not settled, whatever its clock is doing.
   * It used to read the live-session flag instead, so a trace restored from the
   * durable fold (the run is busy but the live session has not confirmed it yet,
   * or the trace was re-mounted while the turn kept running) showed the settled
   * wrench beside the composer's "working" line and a step count that kept
   * climbing. An orb next to work is never a lie; a wrench next to it is.
   */
  const traceInProgress = $derived(busy)

  /** True only while a live session is streaming this trace. A restored trace
   *  (busy with the saved-activity note) is historical: its durations are
   *  frozen snapshots, never live wall-clock counts. */
  const liveActivity = $derived(busy && !rehydrated)

  // Live count of how long the agent has been working. Ticks every second
  // while the trace is genuinely live; a restored trace pins one snapshot so
  // the timer never keeps counting after the run it belonged to is over.
  const agentClock = new ElapsedTimer()
  $effect(() => {
    if (!busy || !effectiveStartTime) {
      agentClock.stop()
      return
    }
    if (liveActivity) agentClock.start()
    else {
      agentClock.stop()
      agentClock.snapshot()
    }
    return () => agentClock.stop()
  })

  const elapsed = $derived(busy && effectiveStartTime ? agentClock.seconds(effectiveStartTime) : 0)
  /** The trace's total duration in seconds: the live clock while it works, the
   *  turn's own end once it settles. Null when nothing reported a timestamp. */
  const totalDurationSeconds = $derived.by((): number | null => {
    if (busy && effectiveStartTime) return elapsed
    const end = traceEndInstant({ span: traceSpan, closedAt, endTime })
    const origin = effectiveStartTime ?? traceSpan?.start
    if (end === undefined || origin === undefined) return null
    return Math.max(0, (end - origin) / 1000)
  })
  // Convert file:// image URLs to blob: Object URLs so attached images render
  // reliably in the Electron renderer.
  $effect(() => {
    if (!isOpen) return
    for (const part of visibleParts) {
      if (part.type === 'file' && isImageMime(part.mime) && part.url.startsWith('file://')) {
        void imageUrls.load(part.url, part.mime)
      }
    }
  })

  onDestroy(() => imageUrls.destroy())

  /** Request a fold-state change.
   *
   * A controlled trace reports it to the owner, which stores it and hands it
   * straight back as `folded`; an uncontrolled trace keeps it here. Either way
   * nothing else in this component writes the fold, so the state the reader sees
   * and the state the owner knows about are one value. */
  function setFold(
    nextOpen: boolean,
    nextUserOpened = userOpened,
    nextUserFolded = userFolded
  ): void {
    if (controlled) {
      onToggle?.(nextOpen, nextUserOpened, nextUserFolded)
      return
    }
    if (
      localOpen === nextOpen &&
      localUserOpened === nextUserOpened &&
      localUserFolded === nextUserFolded
    ) {
      return
    }
    localOpen = nextOpen
    localUserOpened = nextUserOpened
    localUserFolded = nextUserFolded
    onToggle?.(nextOpen, nextUserOpened, nextUserFolded)
  }

  /** Ask the owner for a fold, once per distinct request. */
  function requestFold(open: boolean, activity: number): void {
    if (foldRequest && foldRequest.open === open && foldRequest.activity === activity) return
    foldRequest = { open, activity }
    setFold(open)
  }

  /**
   * The reader took the viewport by working inside this trace   they opened a
   * tool call, a reasoning block, a chain, the trace body itself.
   *
   * Their own gesture is what resizes the transcript, so the tail follower must
   * stop reading that growth as work arriving at the bottom of a reader who is
   * still there. A height-bounded reply body stops following its own tail, and
   * the conversation that owns the transcript scroller is told to hand the
   * viewport over: from here the fold, the tail follower and the steps that keep
   * arriving are all corrections for a reader who is no longer at the bottom,
   * and every one of them would slide the block they just opened off the top of
   * the screen.
   */
  function claimReaderViewport(): void {
    followingTail = false
    onReaderClaimsViewport?.()
  }

  /**
   * The reader worked inside this trace   they opened a tool call, a reasoning
   * block, a chain. From that moment the trace is theirs: the idle blip a
   * harness reports between steps, and the settle at the end of the turn, must
   * not fold away what they are reading.
   *
   * This is what a live turn did to them before: a step finishing was reported
   * as the run going idle, the trace closed itself, and the card they had just
   * expanded went with it   again on the next step.
   */
  function markReaderInteraction(): void {
    claimReaderViewport()
    if (isOpen && userOpened) return
    setFold(true, true, false)
  }

  $effect(() => {
    // The newest activity mounted right now. A retry keeps the old parts, so
    // this value stands still until the attempt really produces work.
    const activity = traceSpan?.end ?? traceSpan?.start ?? 0
    if (openedAtActivity < 0) openedAtActivity = isOpen ? 0 : activity
    // The owner's answer arrived, so a later change may ask again.
    if (foldRequest && foldRequest.open === isOpen) foldRequest = null
    // A live turn keeps its work on screen; a trace the user explicitly folded
    // stays folded while it works, so a harness busy blip never re-opens it.
    if (busy) {
      sawLiveWork = true
      if (visibleParts.length > 0 && !isOpen && !userFolded && activity > openedAtActivity) {
        requestFold(true, activity)
        // This activity has now been opened for; asking again at the same mark
        // is what turned a disagreeing owner into a loop.
        openedAtActivity = activity
      }
      return
    }
    // The moment the run settles, its answer is already outside the trace, so
    // the log folds itself by default and the reader opens it for the detail.
    // Settled is decided by the run stopping, not only by the turn reporting its
    // completion: an interrupted turn, and a run the app quit in the middle of,
    // leave `done` false for work that has stopped, and that is exactly the
    // expanded trace a settled thread must not keep showing.
    //
    // The close happens once, for the first settle this mount sees, and it is
    // the app's default rather than the reader's decision: a trace they opened
    // themselves stays open when the work ends, because they are reading it.
    // Only leaving the thread forgets it (the view remounts folded).
    //
    // A controlled trace leaves this to its owner, which holds the same rule
    // across remounts; deciding here as well would also close a trace the
    // reader had already reopened after the owner's close.
    if (controlled) return
    if (localUserOpened) return
    // A trace holding a step the reader opened is theirs, exactly like one they
    // opened themselves: closing it would take that step off the screen.
    if (holdsExpandedStep) return
    if ((done || sawLiveWork) && !autoClosedOnSettle) {
      autoClosedOnSettle = true
      if (isOpen) foldToHeader()
      setFold(false, false, localUserFolded)
      openedAtActivity = activity
    }
  })

  function onSummaryClick(event: MouseEvent): void {
    event.preventDefault()
    if (isOpen) foldToHeader()
    const nextOpen = !isOpen
    // Opening the body is the reader's own gesture like any other, so it takes
    // the viewport: the body mounting below the header is growth the reader
    // asked for, not work arriving at a tail they are still following.
    if (nextOpen) claimReaderViewport()
    setFold(nextOpen, nextOpen, !nextOpen)
  }

  let lastReasoningId = $derived.by((): string | null => {
    for (let i = visibleParts.length - 1; i >= 0; i--) {
      if (visibleParts[i].type === 'reasoning') return visibleParts[i].id
    }
    return null
  })
  const mountedSubagentParts = $derived(
    visibleParts.filter((part): part is SubagentPart => part.type === 'subagent')
  )
  /** The turn's delegation: the fold's own list, advanced by whatever the live
   *  stream has already shown in the mounted rows. */
  const subagentParts = $derived(
    mergeTurnSubagents(turnSubagentParts.filter(isSubagentPart), mountedSubagentParts)
  )
  const subagentCount = $derived(subagentParts.length)
  const runningSubagents = $derived(
    subagentParts.filter((part) => subagentIsRunning(part.activity))
  )
  const activeSubagentCount = $derived(runningSubagents.length)
  /** What the single running worker was asked to do, so the header badge can
   *  name the task instead of only counting heads. */
  const soleActiveTask = $derived(
    runningSubagents.length === 1 ? subagentTaskLabel(runningSubagents[0].activity) : null
  )
  const subagentBadgeTitleText = $derived(
    subagentBadgeTitle(soleActiveTask, subagentCount, activeSubagentCount)
  )
  const subagentBadgeLabelText = $derived(
    subagentBadgeLabel(soleActiveTask, activeSubagentCount, subagentCount)
  )
  const hasCompaction = $derived(
    turnCompacted ||
      visibleParts.some((part) => part.type === 'compaction' || part.type === 'compaction-summary')
  )

  // One clock for the whole dropdown list: it ticks only while a worker is
  // actually live, so a finished or restored list shows frozen durations.
  const listClock = new ElapsedTimer()
  $effect(() => {
    if (activeSubagentCount > 0 && liveActivity) listClock.start()
    else {
      listClock.stop()
      if (activeSubagentCount > 0) listClock.snapshot()
    }
    return () => listClock.stop()
  })

  function subagentElapsed(part: SubagentPart): number {
    return listClock.seconds(part.activity.time?.start, part.activity.time?.end)
  }

  // Touch devices get a bottom-sheet list instead of the hover-oriented
  // dropdown, whose small hit targets and portal positioning are unreliable
  // on a touch device with a soft keyboard.
  const coarsePointer =
    typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
  let subagentSheetOpen = $state(false)

  function subagentSheetItems(): MenuItem[] {
    return subagentParts.map((part) => ({
      label: `${subagentTaskLabel(part.activity)} - ${subagentStatusLabel(part.activity.status)}`,
      icon: CioSubagent,
      onClick: () => onOpenSubagent?.(part)
    }))
  }
</script>

<div class="min-w-0" bind:this={traceRootEl} style="--cio-trace-header-h: {traceHeaderHeight}px">
  <!-- The header pins to the transcript's top while the reader scrolls through
       this trace's work, so folding it is always one click away without a
       scroll back. The body is the transcript's now: one scroller, not two. -->
  <div
    class="sticky top-0 z-20 {flat ? 'bg-transparent' : 'bg-app'}"
    bind:clientHeight={traceHeaderHeight}
  >
    <WorkingTraceSummary
      open={isOpen}
      live={traceInProgress}
      count={stepCount}
      durationSeconds={totalDurationSeconds}
      {hasCompaction}
      {subagentCount}
      {activeSubagentCount}
      {subagentParts}
      {coarsePointer}
      {headerLabel}
      title={subagentBadgeTitleText}
      label={subagentBadgeLabelText}
      elapsedFor={subagentElapsed}
      {modelLabel}
      {hideAttribution}
      {isFast}
      {thinkingLevel}
      {providerName}
      {providerId}
      {harnessId}
      {harnessName}
      {accountLabel}
      {ovenLabel}
      {ovenIsLocal}
      {ovenAppearance}
      onOpen={(part) => onOpenSubagent?.(part)}
      onOpenSheet={() => (subagentSheetOpen = true)}
      onToggle={onSummaryClick}
    />
  </div>
  {#if isOpen}
    <div
      bind:this={traceBodyEl}
      transition:slide={foldSlide()}
      class="flex min-w-0 flex-col gap-2 pb-2"
      class:overflow-y-auto={bodyMaxHeightRem !== undefined}
      style:max-height={bodyMaxHeightRem === undefined ? undefined : `${bodyMaxHeightRem}rem`}
    >
      {#each chains as chain, index (chain.id)}
        <WorkingTraceChain
          {chain}
          {flat}
          ownScroll={bodyMaxHeightRem !== undefined}
          animate={!pagingOlder}
          {formatOutput}
          scope={stepScope}
          onReaderInteraction={markReaderInteraction}
          active={liveActivity && index === chains.length - 1}
          showHeader={chains.length > 1 || chain.output !== null}
          {busy}
          live={liveActivity}
          {lastReasoningId}
          {imageUrls}
          {onCiteFile}
          {projectId}
          {threadId}
          {checkpointId}
          {checkpointPaths}
          {checkpointChanges}
          {onOpenSubagent}
        />
      {/each}
      {#if busy && (foreignRun || rehydrated || note || (steps?.length ?? 0) > 0)}
        <WorkingTraceStatus {rehydrated} {foreignRun} {note} {steps} />
      {/if}
    </div>
  {/if}
</div>

{#if coarsePointer}
  <ActionSheet
    open={subagentSheetOpen}
    title="Sub-agents"
    items={subagentSheetItems()}
    onClose={() => (subagentSheetOpen = false)}
  />
{/if}
