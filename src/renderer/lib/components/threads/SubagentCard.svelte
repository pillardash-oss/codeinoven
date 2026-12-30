<script lang="ts">
  import CioExternalLink from '@pdslng/cio-icon/CioExternalLink.svelte'
  import CioSubagent from '@pdslng/cio-icon/CioSubagent.svelte'
  import AssistantIcon from '../icons/cio/AssistantIcon.svelte'
  import type { AgentPart } from '$shared/types'
  import { ElapsedTimer } from '$lib/elapsed.svelte'
  import { createSubscriber } from 'svelte/reactivity'
  import {
    subagentModelLabel,
    subagentStatusLabel,
    subagentTaskLabel,
    workerKindLabel,
    workerKindTitle
  } from '$lib/subagent-presentation'
  import CardButton from '../shared/CardButton.svelte'
  import CardFrame from '../shared/CardFrame.svelte'
  import CardHead from '../shared/CardHead.svelte'
  import type { CardChipData } from '../shared/CardTimer.svelte'
  import SubagentModeBadge from './SubagentModeBadge.svelte'
  import SubagentStatusIcon from './SubagentStatusIcon.svelte'

  interface Props {
    part: Extract<AgentPart, { type: 'subagent' }>
    /** True only while a live session is streaming this sub-agent. */
    live?: boolean
    onOpen?: (part: Extract<AgentPart, { type: 'subagent' }>) => void
  }

  let { part, live = false, onOpen }: Props = $props()

  const clock = new ElapsedTimer()
  const activity = $derived(part.activity)
  // A pawn wears the assistant mark, and both the card and its open control
  // say pawn explicitly so the thread is never mistaken for a nested worker.
  const isPawn = $derived(activity.pawn === true)
  const kindLabel = $derived(workerKindLabel(activity))
  const kindTitle = $derived(workerKindTitle(activity))
  const mark = $derived(isPawn ? AssistantIcon : CioSubagent)
  const start = $derived(activity.time?.start)
  const end = $derived(activity.time?.end)
  const status = $derived(activity.status)
  const taskLabel = $derived(subagentTaskLabel(activity))
  const modelLabel = $derived(subagentModelLabel(activity, true))

  // The card keeps counting only while this worker is genuinely live: a settled
  // or restored run freezes at its recorded end (or at the last observed tick),
  // never at whatever the wall clock says when the trace re-renders.
  $effect(() => {
    if (status === 'running' && live) clock.start()
    else {
      clock.stop()
      if (!end) clock.snapshot()
    }
    return () => clock.stop()
  })

  const elapsed = $derived(clock.seconds(start, end))
  const subscribeToClock = createSubscriber((update) => {
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  })
  /** A parked worker counts down to the retry the app scheduled for it. */
  const now = $derived.by(() => {
    if (activity.retryAt === undefined) return Date.now()
    subscribeToClock()
    return Date.now()
  })
  const retryInSeconds = $derived(
    activity.retryAt === undefined
      ? undefined
      : Math.max(0, Math.ceil((activity.retryAt - now) / 1_000))
  )

  /** The run duration as `m:ss`, the reading the head chip shows. */
  function elapsedClock(seconds: number): string {
    const minutes = Math.floor(seconds / 60)
    const remainder = seconds % 60
    return `${minutes}:${String(remainder).padStart(2, '0')}`
  }

  /** A live run reads `Running m:ss`; a settled one is frozen at its total. */
  const chip = $derived.by<CardChipData>(() => {
    if (retryInSeconds !== undefined) {
      if (retryInSeconds === 0) return { text: 'Retrying', tone: 'paused' }
      return {
        text:
          activity.retryCooldown === true
            ? `Retry cooldown: ${retryInSeconds}`
            : `Retry in ${retryInSeconds}s`,
        tone: 'paused'
      }
    }
    if (!start) return { text: subagentStatusLabel(status), tone: 'paused' }
    const total = elapsedClock(elapsed)
    return clock.ticking ? { text: `Running ${total}` } : { text: total }
  })
</script>

<CardFrame placement="top" label={isPawn ? 'Pawn agent' : 'Sub-agent'}>
  <CardHead {chip} icon={mark} title={taskLabel} divider={false}>
    {#snippet meta()}
      <SubagentStatusIcon {status} size={12} />
      <span
        class="shrink-0 border border-border bg-raised px-1.5 py-0.5 text-[0.5625rem] font-semibold tracking-wide text-muted uppercase"
        title={kindTitle}
        aria-label={kindTitle}
      >
        {kindLabel}
      </span>
      <SubagentModeBadge background={activity.background} />
      {#if modelLabel}
        <span
          class="hidden max-w-32 min-w-0 truncate text-[0.625rem] text-dimmed sm:block"
          title={activity.modelId ?? modelLabel}
        >
          {modelLabel}
        </span>
      {/if}
    {/snippet}
    {#snippet controls()}
      {#if onOpen}
        <CardButton
          label="Open session"
          title={isPawn ? 'Open the pawn agent session' : 'Open the sub-agent session'}
          icon={CioExternalLink}
          size="xs"
          onclick={() => onOpen?.(part)}
        />
      {/if}
    {/snippet}
  </CardHead>
</CardFrame>
