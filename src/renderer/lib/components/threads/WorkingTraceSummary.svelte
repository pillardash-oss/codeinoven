<script lang="ts">
  import CioArchive from '@pdslng/cio-icon/CioArchive.svelte'
  import CioTools from '@pdslng/cio-icon/CioTools.svelte'
  import ThinkingOrb from '$lib/thinking-orb/ThinkingOrb.svelte'
  import { formatDurationMs } from '$lib/format/duration'
  import type { SubagentPart } from '$lib/working-trace-parts'
  import type { ThinkingLevel } from '$shared/types'
  import type { OvenAppearance } from '$shared/ovens'
  import WorkingTraceMetadata from './WorkingTraceMetadata.svelte'
  import WorkingTraceSubagentBadge from './WorkingTraceSubagentBadge.svelte'

  interface Props {
    /** True while the trace's entries are mounted. */
    open: boolean
    /** True while the turn this trace belongs to is still in progress, so the
     *  header keeps the thinking orb for as long as work is actually happening,
     *  folded or not. Only a settled trace shows the cog   a run the app is still
     *  feeding reads as working even when its clock is pinned to a restored
     *  snapshot. */
    live: boolean
    /** Number of thinking and tool steps this trace holds. */
    count: number
    /** Total wall-clock seconds the trace occupied, or null when unknown. */
    durationSeconds: number | null
    hasCompaction: boolean
    subagentCount: number
    activeSubagentCount: number
    subagentParts: SubagentPart[]
    /** Touch devices get the bottom sheet instead of the hover dropdown. */
    coarsePointer: boolean
    /** What this trace is, in the header. A trace of another session (an
     *  Assignment draft offshoot) names itself so it cannot be read as a repeat
     *  of the turn's own trace. */
    headerLabel: string
    /** Sub-agent badge wording, owned by the parent's derivations. */
    title: string
    label: string
    elapsedFor: (part: SubagentPart) => number
    /** Attribution for the model working on this trace, shown at the far right
     *  only while the trace is live. */
    modelLabel: string | null
    /**
     * True where the trace must not carry the model, harness and account chips
     * at all: a group conversation, whose reply's trace belongs to the speaker
     * named above it and would report one speaker's machinery beside every
     * bubble, and a temporary chat, whose message footer already names the model
     * that answered. The summary then keeps only the work: steps, time and the
     * fold control.
     */
    hideAttribution?: boolean
    isFast: boolean
    thinkingLevel: ThinkingLevel | null
    providerName?: string | null
    providerId?: string | null
    harnessId?: string | null
    harnessName?: string | null
    accountLabel?: string | null
    ovenLabel?: string | null
    ovenIsLocal?: boolean
    ovenAppearance?: OvenAppearance
    onOpen: (part: SubagentPart) => void
    onOpenSheet: () => void
    onToggle: (event: MouseEvent) => void
  }

  let {
    open,
    live,
    count,
    durationSeconds,
    hasCompaction,
    subagentCount,
    activeSubagentCount,
    subagentParts,
    coarsePointer,
    headerLabel,
    title,
    label,
    elapsedFor,
    modelLabel,
    hideAttribution = false,
    isFast,
    thinkingLevel,
    providerName,
    providerId,
    harnessId,
    harnessName,
    accountLabel,
    ovenLabel,
    ovenIsLocal = false,
    ovenAppearance,
    onOpen,
    onOpenSheet,
    onToggle
  }: Props = $props()

  // A trace that produced no thinking or tool steps states its duration alone:
  // "0 steps" beside a 14 minute span reads as a broken counter.
  const stepLabel = $derived(count > 0 ? `${count} ${count === 1 ? 'step' : 'steps'}` : null)
  const durationLabel = $derived(
    durationSeconds === null ? null : formatDurationMs(durationSeconds * 1000)
  )
  const measureLabel = $derived(
    [stepLabel, durationLabel].filter((part): part is string => part !== null).join(' · ')
  )
  // A trace of another session is not "behind this answer": the same fold control
  // says what it actually folds, so the two traces never read as one another.
  const foldSubject = $derived(
    headerLabel === 'Working Trace'
      ? 'the work behind this answer'
      : `the ${headerLabel.toLowerCase()}`
  )
</script>

<div
  class="group/trace relative flex min-w-0 items-center gap-x-2 py-1 text-left text-[0.6875rem] font-medium text-muted"
>
  <!-- Each cluster keeps its own rule, on one line: the title's rule closes the
       summary and the attribution's rule closes the metadata, both stretched to
       the row's height so the pair lines up. The target is an overlay so the
       sub-agent dropdown stays a real sibling instead of a button nested inside
       a button. -->
  <button
    type="button"
    class="absolute inset-0 cursor-pointer"
    aria-expanded={open}
    aria-label={open ? `Hide ${foldSubject}` : `Show ${foldSubject}`}
    title={open ? `Hide ${foldSubject}` : `Show ${foldSubject}`}
    onclick={onToggle}
  ></button>
  <div
    class="pointer-events-none relative inline-flex min-w-0 flex-initial items-center gap-x-1.5 self-stretch overflow-hidden border-b border-border pb-1 transition-colors group-hover/trace:border-border-strong group-hover/trace:text-foreground"
  >
    <!-- The icon keeps the left gutter shared with every step below, so the orb
         and the cog sit on the same edge as the thinking and tool marks. -->
    <span class="flex h-5 shrink-0 items-center">
      {#if live}
        <ThinkingOrb size={20} label="Weaving" />
      {:else}
        <CioTools size={12} />
      {/if}
    </span>
    <span class="shrink-0 whitespace-nowrap">{headerLabel}</span>
    {#if measureLabel}
      <span
        class="shrink-0 whitespace-nowrap text-[0.625rem] tabular-nums text-dimmed transition-colors group-hover/trace:text-foreground"
      >
        {measureLabel}
      </span>
    {/if}
    {#if hasCompaction || subagentCount > 0}
      <!-- Only the sub-agent dropdown takes the click; the plain badges let it
           fall through to the line's own toggle. -->
      <span class="relative z-10 flex min-w-0 items-center gap-1.5">
        {#if hasCompaction}
          <span
            class="flex shrink-0 items-center gap-1 bg-dimmed/10 px-1.5 py-0.5 text-[0.5625rem]"
            title="This trace includes compacted context. Forking from here restores the compaction summary."
            aria-label="Compacted context. Forking from here restores the compaction summary."
          >
            <CioArchive size={10} />
            Compacted
          </span>
        {/if}
        {#if subagentCount > 0}
          <span class="pointer-events-auto flex min-w-0 max-w-56">
            <WorkingTraceSubagentBadge
              {coarsePointer}
              {title}
              {label}
              {subagentCount}
              {activeSubagentCount}
              parts={subagentParts}
              {elapsedFor}
              {onOpen}
              {onOpenSheet}
            />
          </span>
        {/if}
      </span>
    {/if}
  </div>
  <!-- The attribution belongs to the turn that is running: a finished trace
       keeps its steps and time, never the model chips. -->
  {#if modelLabel && !hideAttribution && live}
    <div
      class="pointer-events-none relative ml-auto inline-flex min-w-0 max-w-[50%] shrink-0 items-center self-stretch overflow-hidden border-b border-border pb-1 transition-colors group-hover/trace:border-border-strong"
    >
      <WorkingTraceMetadata
        {modelLabel}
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
      />
    </div>
  {/if}
</div>
