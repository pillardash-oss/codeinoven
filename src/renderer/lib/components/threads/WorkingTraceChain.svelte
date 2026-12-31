<script lang="ts">
  import CioArchive from '@pdslng/cio-icon/CioArchive.svelte'
  import CioCode from '@pdslng/cio-icon/CioCode.svelte'
  import CioForward from '@pdslng/cio-icon/CioForward.svelte'
  import CioSubagent from '@pdslng/cio-icon/CioSubagent.svelte'
  import AssistantIcon from '../icons/cio/AssistantIcon.svelte'
  import { slide } from 'svelte/transition'
  import { foldSlide } from '$lib/components/shared/card-motion'
  import { ElapsedTimer } from '$lib/elapsed.svelte'
  import { formatDurationMs } from '$lib/format/duration'
  import type { FileBlobUrlManager } from '$lib/media-urls.svelte'
  import {
    traceChainMarkers,
    traceChainShowsOutput,
    traceChainSpan,
    type TraceChain
  } from '$lib/working-trace-parts'
  import type { AgentPart, TurnCheckpointChangeSummary } from '$shared/types'
  import DeferredMarkdownView from '../markdown/DeferredMarkdownView.svelte'
  import WorkingTraceRow from './WorkingTraceRow.svelte'
  import { traceStepExpansion } from '$lib/stores/trace-step-expansion.svelte'

  interface Props {
    chain: TraceChain
    /** True for the newest chain, the one still receiving work. */
    active: boolean
    /** False for a trace that holds a single chain, where the fold header would
     *  only repeat the trace's own header. */
    showHeader: boolean
    /** True while this trace's turn is still streaming. */
    busy: boolean
    /** True only while a live session is streaming, never for restored traces. */
    live: boolean
    /** The newest reasoning entry, which shows the active thinking state. */
    lastReasoningId: string | null
    imageUrls: FileBlobUrlManager
    onCiteFile?: (path: string, line?: number) => void
    projectId?: string
    threadId?: string
    checkpointId?: string | null
    checkpointPaths?: string[]
    checkpointChanges?: TurnCheckpointChangeSummary[]
    onOpenSubagent?: (part: Extract<AgentPart, { type: 'subagent' }>) => void
    /** Rewrites this chain's output before it is drawn, so a conversation that
     *  carries app machinery in its text can strip it here too. */
    formatOutput?: (text: string) => string
    /** True inside a group reply's bubble: the rows take the bubble's own surface
     *  instead of painting the darker app fill behind them. */
    flat?: boolean
    /** False while an older page is being prepended, so the chain remount does not
     *  play its fold slide and collapse the height the reader's place is measured
     *  against. */
    animate?: boolean
    /**
     * The chain scrolls inside its own box (a trace embedded in a reply) instead of
     * inside the transcript, so its header pins to that box's own top edge and needs
     * an opaque fill: rows pass underneath it, not behind a pinned transcript header.
     */
    ownScroll?: boolean
    /** The conversation these steps belong to, for the reader's per-step state. */
    scope: string
    /** Called when the reader works inside these steps, so the trace they are
     *  working in becomes theirs instead of folding itself at the next step
     *  boundary or when the run settles. */
    onReaderInteraction?: () => void
  }

  let {
    chain,
    active,
    showHeader,
    busy,
    live,
    lastReasoningId,
    imageUrls,
    onCiteFile,
    projectId,
    threadId,
    checkpointId,
    checkpointPaths,
    checkpointChanges,
    onOpenSubagent,
    formatOutput,
    flat = false,
    animate = true,
    ownScroll = false,
    scope,
    onReaderInteraction
  }: Props = $props()

  /**
   * A settled chain folds the moment its output lands: the steps were the work,
   * the text is what the reader came for, and the text stays visible either way.
   * The newest chain that has not produced its output yet stays open so the work
   * is watchable while it happens. A reader who toggles a chain keeps that
   * choice for as long as the chain lives, and so does a reader who works inside
   * an open chain (expands a reasoning block or a tool card): the settle fold
   * would otherwise unmount what they are reading and pull it out from under the
   * scroll position.
   */
  let userChoice = $state<boolean | null>(null)
  /** Whether this chain holds a step the reader opened. Folding the chain would
   *  take that step off the screen, so the default fold waits until they close
   *  it themselves. */
  const holdsExpandedStep = $derived(
    chain.steps.some((step) => traceStepExpansion.isOpen(scope, step.id))
  )
  /**
   * Whether this chain's text is drawn as prose.
   *
   * Whenever the chain produced text, including between tool calls while the
   * turn is still working. Those words are the agent's message to the reader
   * about work in flight; hiding them left a reader deciding a question or a
   * proposal without the agent's explanation. The trace header states that the
   * turn is working, and the transcript still owns the closing answer.
   */
  const outputVisible = $derived(traceChainShowsOutput({ chain }))
  // A chain reads open whenever the trace itself is open: the rows are the work
  // the reader came to scroll through. A reader who folds a chain keeps that
  // choice until the chain is gone; paging an older page into it must not fold
  // the rows they are watching.
  const open = $derived((userChoice ?? true) || holdsExpandedStep)

  function keepOpenForReader(): void {
    if (userChoice === null) userChoice = true
    onReaderInteraction?.()
  }

  const span = $derived(traceChainSpan(chain))
  const durationStart = $derived(span?.start)
  /** Live counting only for the newest chain of a streaming trace; every other
   *  chain shows the frozen span its steps reported. */
  const durationEnd = $derived(live && active ? undefined : span?.end)

  const clock = new ElapsedTimer()
  $effect(() => {
    if (durationStart && durationEnd === undefined) clock.start()
    else {
      clock.stop()
      if (durationStart) clock.snapshot()
    }
    return () => clock.stop()
  })
  /** The chain's own duration in milliseconds. Millisecond precision keeps a
   *  fast chain readable as "<1s" instead of collapsing to "0s". */
  const durationMs = $derived(
    durationStart === undefined ? 0 : Math.max(0, (durationEnd ?? clock.now()) - durationStart)
  )
  const durationLabel = $derived(durationStart === undefined ? null : formatDurationMs(durationMs))

  const stepLabel = $derived(`${chain.steps.length} ${chain.steps.length === 1 ? 'step' : 'steps'}`)

  /**
   * What this chain of thought holds, so the reader can see where a compaction,
   * a delegated sub-agent, or code-mode work happened without opening the
   * steps. The trace header still carries the turn-wide totals; these mark the
   * exact step the action belongs to.
   */
  const markers = $derived(traceChainMarkers(chain))
</script>

<div class="min-w-0">
  {#snippet stepList()}
    <div
      transition:slide={animate ? foldSlide() : { duration: 0 }}
      class="flex min-w-0 flex-col gap-1.5"
      onclickcapture={keepOpenForReader}
      onkeydowncapture={keepOpenForReader}
    >
      {#each chain.steps as step (step.id)}
        <WorkingTraceRow
          part={step}
          {busy}
          {live}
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
    </div>
  {/snippet}
  {#if chain.steps.length > 0}
    {#if showHeader}
      <!-- Sticky within the transcript scroller, directly under the pinned
           trace header: a reader deep in a long chain keeps its fold control on
           screen instead of having to scroll back to the head. -->
      <button
        type="button"
        class="sticky z-10 flex w-full items-center gap-1.5 py-1 text-left text-[0.6875rem] text-dimmed transition-colors hover:text-foreground {ownScroll
          ? 'bg-surface'
          : flat
            ? 'bg-transparent'
            : 'bg-app'}"
        style="top: {ownScroll ? '0px' : 'var(--cio-trace-header-h, 0px)'}"
        aria-expanded={open}
        title={open ? 'Hide the steps behind this output' : 'Show the steps behind this output'}
        onclick={() => {
          const next = !open
          // Opening these steps is the reader's own gesture: the chain grows the
          // transcript where they are, so the tail follower must not read that
          // growth as new work at a bottom they are still watching.
          if (next) onReaderInteraction?.()
          userChoice = next
        }}
      >
        <CioForward size={12} class="shrink-0 transition-transform {open ? 'rotate-90' : ''}" />
        <span class="font-medium">{stepLabel}</span>
        {#if durationLabel}
          <span class="tabular-nums">· {durationLabel}</span>
        {/if}
        {#if markers.compacted || markers.pawnCount > 0 || markers.subagentCount > 0 || markers.codeMode}
          <span class="flex items-center gap-1.5">
            {#if markers.compacted}
              <span
                class="flex items-center gap-1 border border-border bg-dimmed/10 px-1.5 py-0.5 text-[0.5625rem] font-semibold tracking-wide uppercase"
                title="This step compacted earlier context."
              >
                <CioArchive size={10} />
                Compacted
              </span>
            {/if}
            {#if markers.pawnCount > 0}
              <span
                class="flex items-center gap-1 border border-border bg-dimmed/10 px-1.5 py-0.5 text-[0.5625rem] font-semibold tracking-wide tabular-nums uppercase"
                title={`This step delegated work to ${markers.pawnCount} pawn${
                  markers.pawnCount === 1 ? '' : 's'
                }.`}
              >
                <AssistantIcon size={10} />
                {markers.pawnCount}
              </span>
            {/if}
            {#if markers.subagentCount > 0}
              <span
                class="flex items-center gap-1 border border-border bg-dimmed/10 px-1.5 py-0.5 text-[0.5625rem] font-semibold tracking-wide tabular-nums uppercase"
                title={`This step delegated work to ${markers.subagentCount} sub-agent${
                  markers.subagentCount === 1 ? '' : 's'
                }.`}
              >
                <CioSubagent size={10} />
                {markers.subagentCount}
              </span>
            {/if}
            {#if markers.codeMode}
              <span
                class="flex items-center gap-1 border border-border bg-dimmed/10 px-1.5 py-0.5 text-[0.5625rem] font-semibold tracking-wide uppercase"
                title="This step ran code-mode work."
              >
                <CioCode size={10} />
                Code
              </span>
            {/if}
          </span>
        {/if}
      </button>
      {#if open}
        {@render stepList()}
      {/if}
    {:else}
      {@render stepList()}
    {/if}
  {/if}
  {#if chain.output && outputVisible}
    {@const outputText = formatOutput ? formatOutput(chain.output.text) : chain.output.text}
    {#if outputText.trim() !== ''}
      <div class="min-w-0 text-[0.8125rem] text-foreground">
        <DeferredMarkdownView text={outputText} {onCiteFile} />
      </div>
    {/if}
  {/if}
</div>
