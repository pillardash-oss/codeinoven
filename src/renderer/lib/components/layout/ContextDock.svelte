<script module lang="ts">
  import { ICON_SIZE, RAIL_ICON_STROKE } from '$lib/components/icons/cio/scale'
  import type { Component, Snippet } from 'svelte'
  import type { ThreadStatusTone } from '$shared/thread-status-policy'

  export interface ContextDockAppearance {
    /** The accent the identity resolved to, always present: a colour alone draws
     *  as a filled disc. */
    color: string
    /** The identity's own mark as an image data URL, when it has one. */
    iconUrl?: string | null
  }

  export interface ContextDockCountText {
    text: string
    tone: 'neutral' | 'success' | 'danger'
  }

  export interface ContextDockItem {
    id: string
    /** Used for both the tooltip and the accessible name. */
    label: string
    /** Omit in favor of `countLabel` for items that show a number instead of an icon. */
    icon?: Component
    /**
     * The identity the tool stands for when that identity is the user's own
     * rather than a fixed concept: the tool draws this in place of `icon`, so the
     * rail carries the colour and the mark of the thing currently in use.
     */
    appearance?: ContextDockAppearance
    /** Renders as plain text instead of `icon`   e.g. the message-history count. */
    countLabel?: string
    active: boolean
    /** The work behind this item is emitting sound. */
    playing?: boolean
    recording?: boolean
    media?: readonly MediaActivity[]
    /** Renders a small status dot on the icon   e.g. pending memory proposals.
     *  Colours and variants flow through the global `ThreadStatusTone` palette
     *  (same vocabulary as thread rows and `StatusBadge`), so the rail can
     *  mirror any thread tone, including `working-paused` for will-retry. */
    badge?: ThreadStatusTone
    /**
     * The exact accent for a badge whose state has no status tone, e.g. the
     * unread green a finished quick-chat response wears. Takes precedence over
     * `badge`, and may be set on its own.
     */
    badgeColor?: string
    /** Accessible description for the badge, required whenever `badge` is set. */
    badgeTitle?: string
    /** Renders a compact neutral count badge above the tool icon. */
    countBadge?: string
    countBadgeTone?: 'working'
    /**
     * A single row of small, plain coloured counts at the icon's top-right, each
     * with its own tone and no frame around it. Used where one count cannot
     * carry the whole story, e.g. a live turn's insertions and deletions
     * ("+128/-24").
     */
    countText?: ContextDockCountText[]
    /** Coloured emphasis: amber for attention-worthy tools (e.g. a thread note),
     *  and nothing else   blue on the rail means work in progress, never the
     *  kind of tool an icon stands for. */
    tone?: 'warning'
    /**
     * A floating flyout (e.g. a dropdown) docked to this specific item. Rendered
     * as a sibling of the trigger button inside a shared `position: relative`
     * wrapper, so it anchors to the item itself   immune to the item's position
     * shifting within the rail. Content is responsible for its own `absolute`
     * positioning (typically `right-full` to dock to the left of the rail).
     */
    menu?: Snippet
    /**
     * Preview shown to the left of the item after a short hover, e.g. the
     * Changes summary. It is informational only   it never captures the click
     * and it hides as soon as the pointer leaves the icon (its own wrapper is
     * `pointer-events-none`), so it can never get stuck open.
     */
    flyout?: Snippet
    /**
     * Folds the tool into the dock's More menu instead of the rail. A tool that
     * is not needed right now waits there, and comes out onto the rail the
     * moment it is (a note written, a memory to review, a design this thread
     * made).
     */
    overflow?: boolean
    /** Slides up out of the More menu when it reaches the rail, so the user
     *  sees that this thread holds that kind of work. */
    emerges?: boolean
    onSelect: () => void
    onContextMenu?: (event: MouseEvent) => void
  }
</script>

<script lang="ts">
  import StatusBadge from '$lib/components/shared/StatusBadge.svelte'
  import { onDestroy } from 'svelte'
  import RailHighlight from './RailHighlight.svelte'
  import type { MediaActivity } from '$shared/media-activity'
  import RailAudioBadge from './RailAudioBadge.svelte'
  import CioEllipsis from '@pdslng/cio-icon/CioEllipsis.svelte'
  import { fly, slide } from 'svelte/transition'
  import { motionDuration } from '$lib/motion'
  import { trackBrowserOcclusion } from '$lib/stores/browser-visibility.svelte'
  import type { Attachment } from 'svelte/attachments'
  import { tooltipState } from '$lib/components/ui/tooltip-manager.svelte'

  interface Props {
    /** Ordered groups of tools. Empty groups are dropped. */
    groups: ContextDockItem[][]
  }

  let { groups }: Props = $props()

  let visibleGroups = $derived(
    groups
      .map((group) => group.filter((item) => !item.overflow))
      .filter((group) => group.length > 0)
  )

  /** The same items in rail order, flattened: group boundaries no longer draw
   *  anything, so the dock renders one run of tools. */
  let visibleItems = $derived(visibleGroups.flat())

  /** Tools that are not needed right now, folded behind the More button. */
  let moreItems = $derived(groups.flat().filter((item) => item.overflow))

  let moreOpen = $state(false)

  /**
   * The item whose hover preview is showing, or null.
   *
   * A short delay before showing keeps a pointer crossing the rail on its way
   * somewhere else from flashing a preview on every icon it passes. Hiding is
   * immediate: the preview is not interactive, so there is nothing to keep it
   * open for.
   */
  let hoveredId = $state<string | null>(null)
  let hoverTimer: ReturnType<typeof setTimeout> | null = null

  function showFlyout(id: string): void {
    cancelHoverTimer()
    hoverTimer = setTimeout(() => {
      hoverTimer = null
      hoveredId = id
      // The trigger keeps its required `title` for accessibility, but once the
      // preview is open the rail's own label tooltip only covers it. Cancel the
      // pending tooltip so the preview stays the one thing read on hover.
      tooltipState.end()
    }, 220)
  }

  function hideFlyout(id: string): void {
    cancelHoverTimer()
    if (hoveredId === id) hoveredId = null
  }

  function cancelHoverTimer(): void {
    if (hoverTimer) {
      clearTimeout(hoverTimer)
      hoverTimer = null
    }
  }

  onDestroy(cancelHoverTimer)

  /** Identity of every item and which one is current, both of which move the
   *  shared highlight. The dock's own box never resizes when a tool takes over,
   *  so nothing else would re-measure it. */
  let highlightRevision = $derived(
    visibleGroups
      .map((group) => group.map((item) => `${item.id}:${item.active}`).join(','))
      .join('|') +
      (moreOpen ? `|more:${moreItems.map((item) => `${item.id}:${item.active}`).join(',')}` : '')
  )

  /** Keep idle tools muted and light up the current tool. */
  function toneClass(item: ContextDockItem): string {
    return item.active ? 'text-primary' : 'text-dimmed hover:bg-elevated hover:text-muted'
  }

  /** Text colour for one token of a `countText` row. */
  function countTextClass(tone: ContextDockCountText['tone']): string {
    if (tone === 'success') return 'text-success'
    if (tone === 'danger') return 'text-danger'
    return 'text-muted'
  }

  /**
   * Lift the hover preview to the viewport instead of leaving it inside the
   * rail's layout box, where the workspace's `overflow-clip` cuts it off. The
   * card docks to the left of its trigger and clamps itself inside the viewport
   * so a trigger near the top or bottom never pushes the card off screen.
   */
  const positionFlyout: Attachment<HTMLElement> = (element) => {
    const trigger = element.parentElement?.querySelector<HTMLElement>(':scope > button')
    if (!trigger) return
    const gap = 6
    const padding = 8
    const place = (): void => {
      const triggerRect = trigger.getBoundingClientRect()
      const cardRect = element.getBoundingClientRect()
      const maxLeft = Math.max(padding, window.innerWidth - cardRect.width - padding)
      const left = Math.min(Math.max(triggerRect.left - gap - cardRect.width, padding), maxLeft)
      const maxTop = Math.max(padding, window.innerHeight - cardRect.height - padding)
      const centeredTop = triggerRect.top + triggerRect.height / 2 - cardRect.height / 2
      const top = Math.min(Math.max(centeredTop, padding), maxTop)
      element.style.left = `${Math.round(left)}px`
      element.style.top = `${Math.round(top)}px`
    }
    place()
    const cardObserver = new ResizeObserver(place)
    cardObserver.observe(element)
    const triggerObserver = new ResizeObserver(place)
    triggerObserver.observe(trigger)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      cardObserver.disconnect()
      triggerObserver.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }
</script>

<!--
  The dock lip: a fixed-width vertical rail pinned to the right window edge. It
  never scrolls with the panel and never resizes, so the tool icons stay in the
  same place whether the context sidebar is open or closed.
-->
<nav
  class="relative flex h-full w-10 shrink-0 flex-col items-center gap-0.5 bg-surface py-2"
  aria-label="Context tools"
  data-region="context-dock"
>
  <!-- One current-tool surface for the whole dock, so switching tools slides it
       to the icon that took over instead of fading two separate ones. -->
  <RailHighlight revision={highlightRevision} currentValue="true" accentSide="left" />
  {#each visibleItems as item (item.id)}
    {@render tool(item, item.emerges ? 24 : 0)}
  {/each}
  {#if moreItems.length > 0}
    <button
      type="button"
      class="flex h-8 w-8 shrink-0 items-center justify-center transition-colors duration-150 {moreOpen ||
      moreItems.some((item) => item.active)
        ? 'text-primary'
        : 'text-dimmed hover:bg-elevated hover:text-muted'}"
      aria-label={moreOpen ? 'Hide more tools' : 'Show more tools'}
      title={moreOpen ? 'Hide more tools' : 'Show more tools'}
      aria-expanded={moreOpen}
      aria-controls="context-dock-more"
      onclick={() => (moreOpen = !moreOpen)}
    >
      <CioEllipsis size={ICON_SIZE.rail} strokeWidth={RAIL_ICON_STROKE} />
    </button>
    {#if moreOpen}
      <!-- The rest of the tools slide out of the More button as real rail
           icons, and the same button folds them away again. -->
      <div
        id="context-dock-more"
        class="flex flex-col items-center gap-0.5"
        transition:slide={{ duration: motionDuration(200) }}
      >
        {#each moreItems as item (item.id)}
          {@render tool(item, -12)}
        {/each}
      </div>
    {/if}
  {/if}
</nav>

{#snippet tool(item: ContextDockItem, rise: number)}
  {@const Icon = item.icon}
  <!-- An emerging tool rises out of More below it; an expanded one drops
       out of the More button above it. -->
  <div class="relative" in:fly={{ y: rise, duration: rise === 0 ? 0 : motionDuration(220) }}>
    <button
      type="button"
      class="relative flex h-8 w-8 shrink-0 items-center justify-center transition-colors duration-150 {toneClass(
        item
      )}"
      aria-label={item.label}
      aria-current={item.active ? 'true' : undefined}
      title={item.label}
      onpointerenter={item.flyout ? () => showFlyout(item.id) : undefined}
      onpointerleave={item.flyout ? () => hideFlyout(item.id) : undefined}
      onclick={item.onSelect}
      oncontextmenu={item.onContextMenu}
    >
      {#if item.countLabel !== undefined}
        <span class="text-[0.6875rem] font-semibold tabular-nums">{item.countLabel}</span>
      {:else if item.appearance}
        {#if item.appearance.iconUrl}
          <img src={item.appearance.iconUrl} alt="" class="h-4 w-4 object-contain" />
        {:else}
          <span class="h-3.5 w-3.5" style="background-color: {item.appearance.color}"></span>
        {/if}
      {:else if Icon}
        <Icon size={ICON_SIZE.rail} strokeWidth={RAIL_ICON_STROKE} />
      {/if}
      {#if item.media?.length || item.playing || item.recording}
        <RailAudioBadge
          label={item.label}
          activities={item.media ?? [
            ...(item.playing ? ['audio' as const] : []),
            ...(item.recording ? ['microphone' as const] : [])
          ]}
        />
      {/if}
      {#if item.badge || item.badgeColor}
        <span class="absolute -top-0.5 -right-0.5 flex items-start">
          {#if item.badge === 'working' || item.badge === 'working-paused'}
            <StatusBadge
              tone={item.badge}
              variant="spinner"
              title={item.badgeTitle ?? item.label}
            />
          {:else}
            <StatusBadge
              tone={item.badge}
              color={item.badgeColor}
              title={item.badgeTitle ?? item.label}
            />
          {/if}
        </span>
      {/if}
      {#if item.countBadge !== undefined}
        <span
          class="absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center px-1 text-[0.5625rem] font-semibold leading-none tabular-nums ring-1 {item.countBadgeTone ===
          'working'
            ? 'bg-thread-working text-on-primary ring-thread-working'
            : 'bg-raised text-muted ring-border'}"
          aria-hidden="true"
        >
          {item.countBadge}
        </span>
      {/if}
      {#if item.countText && item.countText.length > 0}
        <span
          class="absolute -top-1 right-1 flex items-center text-[0.5625rem] font-semibold leading-none tabular-nums whitespace-nowrap"
          aria-hidden="true"
        >
          {#each item.countText as token, tokenIndex (tokenIndex)}
            <span class={countTextClass(token.tone)}>{token.text}</span>
          {/each}
        </span>
      {/if}
    </button>
    {#if item.flyout && hoveredId === item.id}
      <!-- The card opens over the panel beside the dock, which a native thread
           browser paints above every DOM node. Publishing its rectangle parks
           that page for as long as the card is up, so the summary is readable
           instead of disappearing behind the page it describes. -->
      <div
        class="pointer-events-none fixed z-50"
        {@attach positionFlyout}
        {@attach trackBrowserOcclusion}
      >
        {@render item.flyout()}
      </div>
    {/if}
    {@render item.menu?.()}
  </div>
{/snippet}
