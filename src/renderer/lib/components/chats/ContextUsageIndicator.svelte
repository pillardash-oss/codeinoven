<script lang="ts">
  import CioArchive from '@pdslng/cio-icon/CioArchive.svelte'
  import CioBatteryCharging from '@pdslng/cio-icon/CioBatteryCharging.svelte'
  import CioChevronDown from '@pdslng/cio-icon/CioChevronDown.svelte'
  import CioForward from '@pdslng/cio-icon/CioForward.svelte'
  import CioMemory from '@pdslng/cio-icon/CioMemory.svelte'
  import CioPerson from '@pdslng/cio-icon/CioPerson.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import { SvelteSet } from 'svelte/reactivity'
  import { slide } from 'svelte/transition'
  import AgentIcon from '$lib/agent-icons/AgentIcon.svelte'
  import { getAgentIcon } from '$lib/agent-icons/registry'
  import { providerCatalog } from '$lib/stores/provider-catalog.svelte'
  import { resolveModelProvider } from '$shared/provider-identity'
  import VendorIcon from '$lib/vendor-icons/VendorIcon.svelte'
  import type {
    AgentBankedResets,
    AgentContextUsage,
    AgentHarnessUsage,
    AgentRateLimitWindow,
    HarnessModelUsage,
    UsageEfficiencyKpis
  } from '$shared/types'
  import UsageWindowList from '../shared/UsageWindowList.svelte'
  import ShoePopover from './ShoePopover.svelte'
  import {
    compactCount,
    creditsLabel,
    formatExpiry,
    formatMoney,
    quotaPercent,
    shortWindowLabel
  } from '$lib/format/usage'

  interface Props {
    usage?: AgentContextUsage
    /** Destination window selected in the composer, for a pre-send preview. */
    previewContextWindow?: number
    /** Normalized per-turn efficiency and cost-coverage KPIs for this thread. */
    efficiencyKpis?: UsageEfficiencyKpis
    /** Per-harness quota telemetry when a thread used more than one harness. */
    harnessUsage?: AgentHarnessUsage[]
    /** Display label of the account the usage readings belong to. */
    accountLabel?: string
    /** The account quota window stated beside the context meter. */
    accountLimit?: AgentRateLimitWindow
    canCompact?: boolean
    compacting?: boolean
    onCompact?: () => void
    /** Opens the destructive confirmation dialog for redeeming a banked reset. */
    onActivateBankedReset?: () => void
    /** Called when the user hovers the indicator to flush the latest usage. */
    onReveal?: () => void
    /** Called when the user stops hovering the indicator. */
    onHide?: () => void
    /** A request to open the panel, for the composer's `/status` command. */
    openRequest?: number
    /** Whether live account usage is currently being fetched from the harness. */
    refreshing?: boolean
  }

  let {
    usage,
    previewContextWindow,
    efficiencyKpis,
    harnessUsage = [],
    accountLabel,
    accountLimit,
    canCompact = false,
    compacting = false,
    onCompact,
    onActivateBankedReset,
    onReveal,
    onHide,
    openRequest,
    refreshing = false
  }: Props = $props()

  /** The meter's cells, bottom first: five of them, so each one is 20% of the
   *  context. They are drawn as a column that fills upward, which reads as a
  /** The meter's cells, bottom first: four of them, so each one is a quarter of
   *  the context. They are drawn as a column that fills upward, which reads as a
   *  gauge at a glance where a one-pixel bar had to be measured. */
  const METER_CELLS = [0, 1, 2, 3] as const

  /** The ring's radius and the arc it takes to fill it, for the popover header. */
  const RING_RADIUS = 10
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

  const displayedContextWindow = $derived(previewContextWindow ?? usage?.contextWindow)
  const displayedContextPercent = $derived(
    usage?.contextUsed !== undefined &&
      displayedContextWindow !== undefined &&
      displayedContextWindow > 0
      ? (usage.contextUsed / displayedContextWindow) * 100
      : previewContextWindow === undefined
        ? usage?.contextPercent
        : undefined
  )
  const boundedPercent = $derived(
    displayedContextPercent === undefined
      ? undefined
      : Math.max(0, Math.min(100, displayedContextPercent))
  )
  /**
   * A zero total only goes unreported when something on the thread was never
   * priced. A thread whose every cost event is priced at zero is a known zero,
   * and saying "Cost not reported" over it states the opposite of the record.
   */
  const costTotalKnown = $derived(
    (usage?.costUsd ?? 0) > 0 ||
      (efficiencyKpis !== undefined &&
        efficiencyKpis.pricedCostEvents > 0 &&
        efficiencyKpis.unavailableCostEvents === 0)
  )
  const fillClass = $derived(
    boundedPercent === undefined
      ? 'bg-overlay'
      : boundedPercent >= 90
        ? 'bg-danger'
        : boundedPercent >= 70
          ? 'bg-warning'
          : 'bg-success'
  )
  /** The ring's arc and the number beside it carry the same severity colour, so
   *  a nearly full context reads amber then red in both. */
  const ringClass = $derived(
    boundedPercent === undefined
      ? 'stroke-dimmed'
      : boundedPercent >= 90
        ? 'stroke-danger'
        : boundedPercent >= 70
          ? 'stroke-warning'
          : 'stroke-success'
  )
  const ringLabelClass = $derived(
    boundedPercent === undefined
      ? 'text-dimmed'
      : boundedPercent >= 90
        ? 'text-danger'
        : boundedPercent >= 70
          ? 'text-warning'
          : 'text-success'
  )
  /** The ring's empty track, under the arc. */
  const trackClass = 'stroke-overlay'
  /** The ring's arc, drawn from the top: the shape states the reading, and the
   *  number beside it states it exactly. */
  const ringDash = $derived(
    boundedPercent === undefined ? 0 : (boundedPercent / 100) * RING_CIRCUMFERENCE
  )
  const percentLabel = $derived(
    boundedPercent === undefined ? '' : `${Math.round(boundedPercent)}%`
  )
  /** Cells of the four that are full. Four cells at a quarter each, so the meter
   *  reads as a gauge rather than a bar: rounding keeps the closest reading, and
   *  the number beside it carries the exact one. */
  const filledCells = $derived(
    boundedPercent === undefined ? 0 : Math.min(METER_CELLS.length, Math.round(boundedPercent / 25))
  )
  const limitPercent = $derived.by(() => {
    const percent = accountLimit && quotaPercent(accountLimit)
    return percent === undefined ? undefined : Math.round(percent)
  })
  const limitClass = $derived(
    limitPercent === undefined || limitPercent < 70
      ? 'text-foreground'
      : limitPercent >= 90
        ? 'text-danger'
        : 'text-warning'
  )
  const triggerLabel = $derived.by(() => {
    const context =
      boundedPercent === undefined
        ? 'Context usage unavailable'
        : `Context ${Math.round(boundedPercent)}% used`
    return accountLimit && limitPercent !== undefined
      ? `${context}, ${accountLimit.label} ${limitPercent}% used`
      : context
  })
  const multiHarness = $derived(harnessUsage.length > 1)
  const cacheHitLabel = $derived(
    efficiencyKpis?.cacheHitRatio == null
      ? undefined
      : `${Math.round(efficiencyKpis.cacheHitRatio * 100)}%`
  )

  /** Every catalog the app has loaded, so a model row's mark is resolved from the
   *  provider it ran through rather than from its id alone. */
  const providers = $derived(providerCatalog.allCached())
  /** Collapsed harness sections   sections are open by default. */
  const collapsedHarnesses = new SvelteSet<string>()
  function toggleHarness(id: string): void {
    if (collapsedHarnesses.has(id)) collapsedHarnesses.delete(id)
    else collapsedHarnesses.add(id)
  }

  function harnessKey(entry: AgentHarnessUsage): string {
    return entry.harnessId
  }
</script>

{#snippet bankedResetRow(resets: AgentBankedResets)}
  <div transition:slide={{ duration: 250 }} class="border border-border bg-app/40 p-2.5">
    <div class="flex items-center gap-2">
      <CioBatteryCharging size={16} class="shrink-0 text-info" aria-hidden="true" />
      <span class="text-base leading-none font-semibold tabular-nums text-foreground">
        {resets.availableCount}
      </span>
      <span class="text-[0.625rem] font-medium text-muted">
        banked reset{resets.availableCount === 1 ? '' : 's'} available
      </span>
    </div>
    <div
      class="mt-1.5 max-h-24 space-y-1 overflow-y-auto text-[0.5625rem] tabular-nums text-dimmed"
    >
      {#each resets.credits ?? [] as credit (credit.id)}
        <p>{formatExpiry(credit.expiresAt)}</p>
      {:else}
        <p>Expiry time unavailable</p>
      {/each}
    </div>
    <button
      type="button"
      class="mt-2.5 flex h-6 w-full items-center justify-center gap-1.5 border border-border text-[0.625rem] font-medium text-foreground transition-colors hover:bg-elevated disabled:cursor-not-allowed disabled:text-dimmed"
      title="Redeem one banked reset   this immediately resets your usage windows"
      disabled={!onActivateBankedReset}
      onclick={onActivateBankedReset}
    >
      <CioBatteryCharging size={11} aria-hidden="true" />
      Reset usage
    </button>
  </div>
{/snippet}

{#snippet modelRows(models: HarnessModelUsage[])}
  <div class="border border-border bg-app/40 p-2">
    <p class="mb-1.5 text-[0.5625rem] font-semibold uppercase tracking-wide text-muted">
      Models used
    </p>
    {#each models as model (`${model.providerId}:${model.modelId}:${model.thinkingLevel ?? ''}`)}
      <div class="flex items-baseline justify-between gap-3 py-0.5 text-[0.625rem]">
        <span class="flex min-w-0 items-center gap-1.5">
          {#if model.providerId}
            {@const provider = resolveModelProvider(providers, {
              providerId: model.providerId,
              harnessId: model.harnessId,
              modelId: model.modelId
            })}
            <VendorIcon
              name={provider?.name ?? model.providerId}
              id={model.providerId}
              size={11}
              class="shrink-0 text-dimmed"
            />
          {/if}
          <span class="truncate font-medium text-foreground">{model.modelId}</span>
          {#if model.thinkingLevel}
            <span
              class="flex shrink-0 items-center gap-1 border border-border bg-elevated px-1 py-0.5 text-[0.5625rem] font-semibold tracking-wide text-muted uppercase"
              title={`Thinking level: ${model.thinkingLevel}`}
              aria-label={`Thinking level: ${model.thinkingLevel}`}
            >
              <CioMemory size={9} />
              {model.thinkingLevel}
            </span>
          {/if}
        </span>
        <span class="shrink-0 tabular-nums text-dimmed">
          {model.costUsd > 0
            ? `${formatMoney(model.costUsd)} · ${compactCount(model.tokens.total)} tok`
            : `${compactCount(model.tokens.total)} tok`}
        </span>
      </div>
    {/each}
  </div>
{/snippet}

{#snippet harnessSection(entry: AgentHarnessUsage)}
  {@const key = harnessKey(entry)}
  {@const collapsed = collapsedHarnesses.has(key)}
  {@const icon = getAgentIcon(entry.harnessId)}
  {@const name = icon?.name ?? entry.harnessId}
  <div class="overflow-hidden border border-border bg-elevated">
    <button
      type="button"
      class="flex h-9 w-full items-center gap-1.5 px-2 text-left transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
      aria-expanded={!collapsed}
      title={collapsed ? `Expand ${name} quota` : `Collapse ${name} quota`}
      onclick={() => toggleHarness(key)}
    >
      {#if collapsed}
        <CioForward size={13} class="shrink-0 text-dimmed" />
      {:else}
        <CioChevronDown size={13} class="shrink-0 text-dimmed" />
      {/if}
      <AgentIcon agentId={entry.harnessId} size={16} />
      <span class="min-w-0 truncate text-[0.625rem] font-medium text-foreground">{name}</span>
      <span class="ml-auto shrink-0 tabular-nums text-[0.625rem] text-dimmed">
        {entry.costUsd > 0 || entry.pricedCostEvents > 0
          ? `${formatMoney(entry.costUsd)} consumed`
          : 'Cost not reported'}
      </span>
    </button>
    {#if !collapsed}
      <div class="space-y-2.5 px-2.5 pb-2.5">
        {#if entry.tokens && entry.tokens.total > 0}
          <p class="text-[0.5625rem] text-dimmed">
            Consumed {compactCount(entry.tokens.total)} tokens
            {#if entry.messageCount}
              · {entry.messageCount} turn{entry.messageCount === 1 ? '' : 's'}
            {/if}
          </p>
        {/if}
        {#if entry.models?.length}
          {@render modelRows(entry.models)}
        {/if}
        {#if entry.rateLimits.length > 0}
          <UsageWindowList limits={entry.rateLimits} preferAmount animate={false} />
        {:else if !creditsLabel(entry) && !entry.tokens && !entry.models?.length}
          <p class="text-[0.625rem] text-dimmed">No quota reported for this harness.</p>
        {/if}
        {#if creditsLabel(entry)}
          <p class="text-[0.5625rem] text-dimmed">Credits: {creditsLabel(entry)}</p>
        {/if}
        {#if entry.bankedResets?.availableCount}
          {@render bankedResetRow(entry.bankedResets)}
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

{#snippet usageDetail()}
  {#if refreshing}
    <div
      class="mb-3 h-0.5 overflow-hidden bg-overlay"
      role="progressbar"
      aria-label="Fetching live usage"
      aria-valuetext="Fetching live usage"
    >
      <div class="usage-loading-bar h-full w-1/3 bg-info"></div>
    </div>
  {/if}
  <div class="flex items-start justify-between gap-3">
    <div class="min-w-0">
      <div class="flex min-w-0 items-center gap-1.5">
        <p class="text-xs font-semibold text-foreground">Usage</p>
        {#if accountLabel}
          <span
            class="flex min-w-0 shrink items-center gap-1 bg-elevated px-1.5 py-0.5 text-[0.5625rem] font-medium text-muted"
            title={`Account: ${accountLabel}`}
            aria-label={`Account: ${accountLabel}`}
          >
            <CioPerson size={9} class="shrink-0" aria-hidden="true" />
            <span class="min-w-0 max-w-32 truncate">{accountLabel}</span>
          </span>
        {/if}
      </div>
      <p class="mt-0.5 text-[0.625rem] text-dimmed">
        {usage && costTotalKnown ? `${formatMoney(usage.costUsd)} spent` : 'Cost not reported'}
      </p>
    </div>
    <div class="flex items-center gap-2">
      {#if usage && creditsLabel(usage)}
        <span
          class="border border-border bg-elevated px-1.5 py-0.5 text-[0.5625rem] font-semibold tracking-wide text-muted uppercase tabular-nums"
        >
          {creditsLabel(usage)}
        </span>
      {/if}
      <!-- The ring and the number: the shape states the reading and the number
           states it exactly. A battery icon in one of three colours said only
           that something was coloured. -->
      <span
        class="flex shrink-0 items-center gap-1.5"
        title="Context used"
        aria-label={boundedPercent === undefined
          ? 'Context usage unavailable'
          : `Context ${Math.round(boundedPercent)}% used`}
      >
        <svg viewBox="0 0 24 24" class="h-4.5 w-4.5 -rotate-90" aria-hidden="true">
          <circle cx="12" cy="12" r={RING_RADIUS} fill="none" stroke-width="3" class={trackClass}
          ></circle>
          {#if boundedPercent !== undefined}
            <circle
              cx="12"
              cy="12"
              r={RING_RADIUS}
              fill="none"
              stroke-width="3"
              class={ringClass}
              stroke-dasharray={`${ringDash} ${RING_CIRCUMFERENCE}`}
            ></circle>
          {/if}
        </svg>
        {#if percentLabel}
          <span class="text-[0.625rem] font-medium tabular-nums {ringLabelClass}"
            >{percentLabel}</span
          >
        {/if}
      </span>
    </div>
  </div>

  {#if multiHarness}
    <div
      class="mt-3 max-h-64 space-y-2 overflow-y-auto border-t border-border pt-3"
      aria-label="Per-harness quota"
    >
      {#each harnessUsage as entry (harnessKey(entry))}
        {@render harnessSection(entry)}
      {/each}
    </div>
  {:else if harnessUsage[0] && (harnessUsage[0].rateLimits.length > 0 || harnessUsage[0].bankedResets)}
    <div class="mt-3 space-y-2.5 border-t border-border pt-3">
      {#if harnessUsage[0]?.models?.length}
        {@render modelRows(harnessUsage[0].models)}
      {/if}
      <UsageWindowList limits={harnessUsage[0].rateLimits} preferAmount animate={false} />
      {#if harnessUsage[0]?.bankedResets?.availableCount}
        {@render bankedResetRow(harnessUsage[0].bankedResets)}
      {/if}
    </div>
  {/if}

  {#if !multiHarness && !harnessUsage[0]?.bankedResets && usage?.bankedResets?.availableCount}
    <div class="mt-3 border-t border-border pt-3">
      {@render bankedResetRow(usage.bankedResets)}
    </div>
  {/if}

  <div class="mt-3 border-t border-border pt-3">
    <div class="mb-1 flex items-center justify-between gap-3 text-[0.625rem]">
      <span class="font-medium text-muted">Context (latest request)</span>
      <span class="tabular-nums text-dimmed">
        {usage?.contextUsed !== undefined
          ? `${usage.contextEstimated ? '≈' : ''}${compactCount(usage.contextUsed)}`
          : 'Unavailable'}
        {#if displayedContextWindow}
          / {compactCount(displayedContextWindow)}
        {/if}
      </span>
    </div>
    <div
      class="h-1.5 overflow-hidden bg-overlay"
      role="progressbar"
      aria-label={usage?.contextEstimated ? 'Estimated context used' : 'Context used'}
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow={Math.round(boundedPercent ?? 0)}
    >
      <div
        class={`h-full ${fillClass} transition-[width] duration-700 ease-out`}
        style={`width: ${boundedPercent ?? 0}%`}
      ></div>
    </div>
    {#if displayedContextWindow && usage?.contextUsed !== undefined}
      <div class="mt-2 grid grid-cols-3 gap-2 text-[0.5625rem] text-dimmed">
        <span>Used {compactCount(usage.contextUsed)}</span>
        <span
          >Available {compactCount(Math.max(0, displayedContextWindow - usage.contextUsed))}</span
        >
        <span>Window {compactCount(displayedContextWindow)}</span>
      </div>
    {/if}
    {#if usage?.contextEstimated}
      <p class="mt-1.5 text-[0.5625rem] text-dimmed">
        Approximate context usage. The selected harness may adjust it when preparing the next
        request.
      </p>
    {/if}
    <div class="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[0.5625rem] text-dimmed">
      <span>Input {usage?.tokens ? compactCount(usage.tokens.input) : 'Unavailable'}</span>
      <span>Output {usage?.tokens ? compactCount(usage.tokens.output) : 'Unavailable'}</span>
      <span>Reasoning {usage?.tokens ? compactCount(usage.tokens.reasoning) : 'Unavailable'}</span>
      <span
        >Cache {usage?.tokens
          ? compactCount(usage.tokens.cacheRead + usage.tokens.cacheWrite)
          : 'Unavailable'}{#if cacheHitLabel}
          · {cacheHitLabel}{/if}</span
      >
    </div>

    <button
      type="button"
      class="mt-3 flex h-8 w-full items-center justify-center gap-2 border border-border text-[0.6875rem] font-medium text-foreground hover:bg-elevated disabled:cursor-not-allowed disabled:text-dimmed"
      disabled={!canCompact || compacting}
      title={canCompact
        ? 'Check in: continue this thread in a fresh session, keeping the full history readable'
        : 'This agent cannot check this thread in yet'}
      onclick={onCompact}
    >
      {#if compacting}
        <CioSpinner size={12} class="animate-spin" />
        Checking in…
      {:else}
        <CioArchive size={12} />
        Checkpoint Work
      {/if}
    </button>
  </div>
{/snippet}

<!-- The panel opens above the control, portal-positioned so no pane can clip it.
     The shell takes a tap as well as a hover, so a touch reaches the same reading. -->
<ShoePopover label="Context and provider usage" {onReveal} {onHide} {openRequest}>
  {#snippet trigger({ props })}
    <!-- Console usage control: a four-cell column and its number, the reading the
         shoe carries. The cells keep the app's severity colours, so a nearly full
         context still reads amber then red at a glance. -->
    <button
      {...props}
      class="flex h-6 shrink-0 items-center gap-1.5 px-1.5 text-muted transition-colors hover:bg-elevated hover:text-foreground"
      aria-label={triggerLabel}
      title="Context and usage"
    >
      <span class="flex shrink-0 flex-col-reverse gap-0.5" aria-hidden="true">
        {#each METER_CELLS as cell (cell)}
          <span class="h-0.5 w-3 {cell < filledCells ? fillClass : 'bg-overlay'}"></span>
        {/each}
      </span>
      <span class="context-usage-label tabular-nums text-[0.6875rem] empty:hidden"
        >{percentLabel}</span
      >
      <!-- The account's limit is words, never a second gauge: the cells mean context
           and nothing else, and the window's own name says what this percent is of. -->
      {#if accountLimit && limitPercent !== undefined}
        <span class="h-3 w-px shrink-0 bg-border-strong" aria-hidden="true"></span>
        <span class="flex shrink-0 items-center gap-1 text-[0.6875rem] tabular-nums">
          <span class="text-dimmed">{shortWindowLabel(accountLimit)}</span>
          <span class={limitClass}>{limitPercent}%</span>
          <span class="account-limit-suffix text-dimmed">used</span>
        </span>
      {/if}
    </button>
  {/snippet}

  {@render usageDetail()}
</ShoePopover>

<style>
  .usage-loading-bar {
    animation: usage-loading 1.1s ease-in-out infinite;
  }

  @keyframes usage-loading {
    0% {
      transform: translateX(-120%);
    }
    100% {
      transform: translateX(420%);
    }
  }
</style>
