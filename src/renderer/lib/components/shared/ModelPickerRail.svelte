<script lang="ts">
  import CioChevronDown from '@pdslng/cio-icon/CioChevronDown.svelte'
  import CioChevronUp from '@pdslng/cio-icon/CioChevronUp.svelte'
  import CioLayers from '@pdslng/cio-icon/CioLayers.svelte'
  import CioStar from '@pdslng/cio-icon/CioStar.svelte'
  import CioTabUtilities from '@pdslng/cio-icon/CioTabUtilities.svelte'
  import CioTag from '@pdslng/cio-icon/CioTag.svelte'
  import RailHighlight from '../layout/RailHighlight.svelte'
  import ModelPickerHarnessIcon from './ModelPickerHarnessIcon.svelte'
  import type { PickerHarnessOption, PickerRailView } from './model-picker-helpers'

  interface Props {
    view: PickerRailView
    showFavorites: boolean
    showProfiles: boolean
    showFree: boolean
    harnessOptions: readonly PickerHarnessOption[]
    showHarnesses: boolean
    onSelect: (view: PickerRailView) => void
  }

  let {
    view,
    showFavorites,
    showProfiles,
    showFree,
    harnessOptions,
    showHarnesses,
    onSelect
  }: Props = $props()

  function isActive(kind: PickerRailView['kind'], harnessId?: string): boolean {
    if (view.kind !== kind) return false
    if (kind === 'harness') return view.kind === 'harness' && view.harnessId === harnessId
    return true
  }

  function revisionKey(): string {
    const harnessPart = view.kind === 'harness' ? `harness:${view.harnessId}` : view.kind
    return `${harnessPart}|${showFavorites}|${showProfiles}|${showFree}|${harnessOptions.map((option) => option.id).join(',')}`
  }

  function buttonClass(active: boolean, disabled = false): string {
    return `relative flex h-8 w-8 shrink-0 items-center justify-center outline-none transition-colors duration-150 focus-visible:outline-none ${
      active ? 'text-foreground' : 'text-muted hover:bg-elevated hover:text-foreground'
    } ${disabled ? 'cursor-not-allowed opacity-50' : ''}`
  }

  /** One harness button plus the column gap, the step a page scroll overlaps. */
  const HARNESS_ROW_STEP = 34

  let harnessList: HTMLDivElement | undefined
  let harnessScrollTop = $state(0)
  let harnessViewport = $state(0)
  let harnessContent = $state(0)
  /** True while the harness column is taller than the rail section showing it. */
  const harnessOverflows = $derived(harnessContent - harnessViewport > 2)
  /** Hidden content above or below, which decides the top and bottom chevrons. */
  const harnessCanScrollUp = $derived(harnessOverflows && harnessScrollTop > 2)
  const harnessCanScrollDown = $derived(
    harnessOverflows && harnessScrollTop + harnessViewport < harnessContent - 2
  )

  /**
   * Track the harness list's scroll position and size.
   *
   * The inner column is observed as well as the scroll box: harness sections come
   * and go with the catalog, and only the column's height changes when they do,
   * so observing the scroll box alone would leave a stale overflow verdict.
   */
  function attachHarnessList(node: HTMLDivElement): () => void {
    harnessList = node
    const items = node.firstElementChild
    const sync = (): void => {
      harnessScrollTop = node.scrollTop
      harnessViewport = node.clientHeight
      harnessContent = node.scrollHeight
    }
    sync()
    const sizes = new ResizeObserver(sync)
    sizes.observe(node)
    if (items instanceof HTMLElement) sizes.observe(items)
    node.addEventListener('scroll', sync, { passive: true })
    return () => {
      sizes.disconnect()
      node.removeEventListener('scroll', sync)
      if (harnessList === node) harnessList = undefined
    }
  }

  /** Page the harness list toward an edge, overlapping one button for context. */
  function scrollHarnesses(direction: -1 | 1): void {
    const node = harnessList
    if (!node) return
    const page = Math.max(HARNESS_ROW_STEP, node.clientHeight - HARNESS_ROW_STEP)
    node.scrollBy({ top: direction * page, behavior: 'smooth' })
  }
</script>

<!--
  Icon-only rail for the model picker. Same height as the picker popover: the
  parent lays this beside the list column in one flex row, so this stretches
  while only its harness section scrolls. Active state mirrors the app view rail
  (shared elevated surface + brightened glyph + `aria-current`).
-->
<nav
  class="group/rail relative flex min-h-0 w-10 shrink-0 flex-col items-center gap-0.5 self-stretch border-r border-border py-2"
  aria-label="Model picker sections"
>
  <RailHighlight revision={revisionKey()} currentValue="true" accentSide="right" />

  <button
    type="button"
    class={buttonClass(isActive('all'))}
    aria-label="Show all models"
    title="Show all models"
    aria-current={isActive('all') ? 'true' : undefined}
    onclick={() => onSelect({ kind: 'all' })}
  >
    <CioTabUtilities size={16} strokeWidth={1.8} />
  </button>

  {#if showFavorites}
    <button
      type="button"
      class={buttonClass(isActive('favorites'))}
      aria-label="Show favorite models only"
      title="Show favorite models only"
      aria-current={isActive('favorites') ? 'true' : undefined}
      onclick={() => onSelect({ kind: 'favorites' })}
    >
      <CioStar size={16} strokeWidth={1.8} />
    </button>
  {/if}

  {#if showProfiles}
    <button
      type="button"
      class={buttonClass(isActive('profiles'))}
      aria-label="Show model profiles"
      title="Show model profiles"
      aria-current={isActive('profiles') ? 'true' : undefined}
      onclick={() => onSelect({ kind: 'profiles' })}
    >
      <CioLayers size={16} strokeWidth={1.8} />
    </button>
  {/if}

  {#if showFree}
    <button
      type="button"
      class={buttonClass(isActive('free'))}
      aria-label="Show free models only"
      title="Show free models only"
      aria-current={isActive('free') ? 'true' : undefined}
      onclick={() => onSelect({ kind: 'free' })}
    >
      <CioTag size={16} strokeWidth={1.8} />
    </button>
  {/if}

  {#if showHarnesses}
    <div class="mx-1 my-1 w-6 shrink-0 border-t border-border"></div>
    <!--
      The harness column scrolls without a scrollbar: a classic 6px scrollbar took
      that width out of the content box, so the w-8 icons were centred 3px left of
      the section buttons above them. Chevrons that surface on hover keep the
      icons on the same centre line and still say which way there is more to see.
    -->
    <div class="relative flex min-h-0 w-full flex-1 flex-col">
      <div
        {@attach attachHarnessList}
        class="flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="group"
        aria-label="Show one harness"
      >
        <div class="flex w-full shrink-0 flex-col items-center gap-0.5">
          {#each harnessOptions as option (option.id)}
            {@const active = isActive('harness', option.id)}
            {@const disabled = option.unavailable === true}
            <button
              type="button"
              class={buttonClass(active, disabled)}
              aria-label={disabled
                ? `${option.name} is unavailable here`
                : `Show only ${option.name} models`}
              title={disabled
                ? (option.reason ?? `${option.name} is not installed on this Oven`)
                : `Show only ${option.name} models`}
              aria-current={active ? 'true' : undefined}
              {disabled}
              onclick={() => onSelect({ kind: 'harness', harnessId: option.id })}
            >
              <ModelPickerHarnessIcon harnessId={option.id} size={16} />
            </button>
          {/each}
        </div>
      </div>
      {#if harnessCanScrollUp}
        <button
          type="button"
          class="pointer-events-none absolute inset-x-0 top-0 flex h-4 items-center justify-center bg-gradient-to-b from-surface to-transparent text-dimmed opacity-0 transition-opacity duration-150 group-hover/rail:pointer-events-auto group-hover/rail:opacity-100 group-focus-within/rail:pointer-events-auto group-focus-within/rail:opacity-100 hover:text-foreground"
          title="Scroll harnesses up"
          aria-label="Scroll harnesses up"
          onclick={() => scrollHarnesses(-1)}
        >
          <CioChevronUp size={12} strokeWidth={2.2} />
        </button>
      {/if}
      {#if harnessCanScrollDown}
        <button
          type="button"
          class="pointer-events-none absolute inset-x-0 bottom-0 flex h-4 items-center justify-center bg-gradient-to-t from-surface to-transparent text-dimmed opacity-0 transition-opacity duration-150 group-hover/rail:pointer-events-auto group-hover/rail:opacity-100 group-focus-within/rail:pointer-events-auto group-focus-within/rail:opacity-100 hover:text-foreground"
          title="Scroll harnesses down"
          aria-label="Scroll harnesses down"
          onclick={() => scrollHarnesses(1)}
        >
          <CioChevronDown size={12} strokeWidth={2.2} />
        </button>
      {/if}
    </div>
  {/if}
</nav>
