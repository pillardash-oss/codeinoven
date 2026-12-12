<script lang="ts">
  import CioCopy from '@pdslng/cio-icon/CioCopy.svelte'
  import CioFork from '@pdslng/cio-icon/CioFork.svelte'
  import CioMessagePlus from '@pdslng/cio-icon/CioMessagePlus.svelte'
  import CioNote from '@pdslng/cio-icon/CioNote.svelte'
  import CioTemporaryChat from '@pdslng/cio-icon/CioTemporaryChat.svelte'
  import { onMount } from 'svelte'
  import type { Attachment } from 'svelte/attachments'
  import { toast } from 'svelte-sonner'
  import { copyText } from '$lib/copy-text'
  import { NativeDockController } from '$lib/native-dock-controller.svelte'
  import { browserVisibility } from '$lib/stores/browser-visibility.svelte'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import { ICON_SIZE } from '$lib/components/icons/cio/scale'
  import {
    placeSelectionMenu,
    type SelectionMenuAnchor,
    type SelectionMenuSize
  } from '$lib/selection-anchors'

  interface Props {
    /** The highlighted text the menu acts on. */
    text: string
    anchor: SelectionMenuAnchor
    /** What the selection was taken from, for the menu's accessible name.
     *  A conversation quotes a response; a document quotes a passage. */
    selectionLabel?: string
    /**
     * Whether the selection already carries an annotation.
     *
     * A passage the user has commented on is offered an edit of that comment
     * rather than a second annotation on the same words.
     */
    annotated?: boolean
    onComment: () => void
    /** Opening a nested temp chat makes no sense inside one; hidden when omitted. */
    onElaborate?: () => void
    /** Opening a nested temp chat makes no sense inside one; hidden when omitted. */
    onQuickChat?: () => void
    /** Spinning the selection off into a fresh thread is always valid. */
    onNewThread?: () => void
    onClose: () => void
  }

  let {
    text,
    anchor,
    selectionLabel = 'response',
    annotated = false,
    onComment,
    onElaborate,
    onQuickChat,
    onNewThread,
    onClose
  }: Props = $props()

  const itemClass =
    'flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-xs text-foreground outline-none hover:bg-elevated focus-visible:bg-elevated'

  /** Read by the dismiss check, so a click inside the menu is not a dismissal. */
  let menuEl: HTMLDivElement | null = null
  let menuWidth = $state(0)
  let menuHeight = $state(0)
  /** Painting before the menu has been measured would jump it on the first
   *  frame, so the placement starts from the box a five-row menu roughly takes
   *  and corrects itself as soon as the real one is known. */
  const sizeEstimate: SelectionMenuSize = { width: 176, height: 150 }

  const placement = $derived(
    placeSelectionMenu(
      anchor,
      { width: menuWidth || sizeEstimate.width, height: menuHeight || sizeEstimate.height },
      { width: window.innerWidth, height: window.innerHeight }
    )
  )

  /**
   * The same menu drawn by the shared overlay window while a browser page
   * covers it.
   *
   * The menu opens beside the point a selection stopped at, and a selection in
   * a conversation beside an open thread browser stops at that column's right
   * edge: the menu then opens over the browser's own rectangle, which is a
   * native view the compositor paints above every DOM node, so the menu was
   * drawn underneath the page and never seen at all. No `z-index` reaches it.
   * While the page would cover the menu, the menu is instead drawn by the
   * overlay window that floats above the page, in the bounded panel form a
   * modal panel uses without the backdrop (`panel: true`): the projection
   * carries this menu's own root element, so the container, its layout and
   * every row cross into the overlay document with the same classes they have
   * here, and presses on the projected rows are reported back and
   * re-dispatched to these buttons, so the handlers stay here.
   *
   * Arming is confined to the cover itself. A menu the page does not reach
   * stays in this window, where it is instant and faithful, and the projection
   * exists only for the selections that land over the page.
   */
  const menuBounds = $derived({
    x: placement.left,
    y: placement.top,
    width: menuWidth || sizeEstimate.width,
    height: menuHeight || sizeEstimate.height
  })
  const native = new NativeDockController(
    `selection-menu-${crypto.randomUUID()}`,
    () => {},
    (width, height) => ({ x: placement.left, y: placement.top, width, height }),
    false,
    {
      panel: true,
      onHover: () => {},
      onDismiss: () => onClose(),
      onCommit: () => {},
      requireCompleteProjection: true
    }
  )
  const nativeEnabled = $derived(
    browserVisibility.canUseNativeDock &&
      !native.failed &&
      browserVisibility.overlapsNative(menuBounds)
  )
  const mountNative: Attachment<HTMLDivElement> = (element) => native.mount(element)

  $effect(() => {
    native.update(nativeEnabled, menuBounds)
  })

  /**
   * The fallback that keeps the menu readable when no projection is drawing
   * it: publish the menu's rectangle so a page it overlaps parks while the
   * menu is up, the way a dropdown menu does (`ui/EnumSelect.svelte`). A
   * rectangle the page does not reach hides nothing, so publishing it while
   * the projection is merely unarmed costs nothing, and the moment the
   * projection takes over the page stays attached and live under the menu.
   */
  const occlusionKey = `selection-menu-${crypto.randomUUID()}`
  $effect(() => {
    if (nativeEnabled) return
    browserVisibility.publishOcclusion(occlusionKey, menuBounds)
    return () => browserVisibility.clearOcclusion(occlusionKey)
  })

  function dismiss(event: MouseEvent): void {
    if (menuEl && event.target instanceof Node && menuEl.contains(event.target)) return
    onClose()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (keymapState.matches('palette-close', event)) onClose()
  }

  /**
   * A blur is not always the reader leaving this window.
   *
   * While the projection draws this menu over a page, the overlay window
   * borrows the keyboard the moment the pointer rests on an interactive dock,
   * because macOS only delivers native hover and cursor changes to a key window
   * (`main/browser/browser-overlay-window.ts`, `syncDockHoverFocus`). That
   * handover blurs this window with the pointer already on the menu the reader
   * is reaching for, and closing on it took the menu away exactly as it was
   * reached and cleared the highlight it had been opened for.
   *
   * So while the projection is responsible for the menu, this window's blur says
   * nothing about the reader's intent: the menu closes on the press outside it,
   * on Escape, on a scroll and on a resize, as it always has.
   */
  function handleBlur(): void {
    if (nativeEnabled) return
    onClose()
  }

  /** Copy the highlighted text, so the same menu that comments on a passage can
   *  also take it away. */
  async function copySelection(): Promise<void> {
    try {
      await copyText(text)
    } catch {
      toast.error('Failed to copy text')
    }
    onClose()
  }

  onMount(() => {
    // Capture phase for the scroll: a scroller's own scroll event never reaches
    // the window, and a menu left behind by a scrolled selection would point at
    // text that has moved.
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('keydown', handleKeydown, true)
    window.addEventListener('scroll', onClose, true)
    window.addEventListener('resize', onClose)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('keydown', handleKeydown, true)
      window.removeEventListener('scroll', onClose, true)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('blur', handleBlur)
    }
  })
</script>

<!--
  The wrapper positions the menu in this window only. It is not part of the
  projection: the menu element inside it is the projected root, and the
  overlay window's own wrapper places that copy at the same bounds, so the
  menu the user sees over a page is this same element and shape.
-->
<div
  class="fixed z-50"
  style:left={`${placement.left}px`}
  style:top={`${placement.top}px`}
  style:opacity={native.ready ? 0 : 1}
  style:pointer-events={native.ready ? 'none' : 'auto'}
>
  <div
    bind:this={menuEl}
    bind:clientWidth={menuWidth}
    bind:clientHeight={menuHeight}
    {@attach mountNative}
    class="flex min-w-44 flex-col border border-border bg-surface p-1 shadow-xl"
    role="menu"
    aria-label={`Actions for the selected ${selectionLabel}: ${text}`}
  >
    <button type="button" class={itemClass} role="menuitem" onclick={onComment}>
      {#if annotated}
        <CioNote class="size-3.5 shrink-0 text-text-muted" />
      {:else}
        <CioMessagePlus size={ICON_SIZE.inline} class="shrink-0 text-text-muted" />
      {/if}
      {annotated ? 'Edit comment' : 'Comment'}
    </button>
    {#if onElaborate}
      <button
        type="button"
        class={itemClass}
        role="menuitem"
        title="Explain this selection in a temporary read-only chat"
        onclick={onElaborate}
      >
        <CioTemporaryChat size={ICON_SIZE.inline} class="shrink-0 text-text-muted" />
        Explain
      </button>
    {/if}
    {#if onQuickChat}
      <button
        type="button"
        class={itemClass}
        role="menuitem"
        title="Start a temporary read-only chat with this selection"
        onclick={onQuickChat}
      >
        <CioTemporaryChat size={ICON_SIZE.inline} class="shrink-0 text-text-muted" />
        Quick chat
      </button>
    {/if}
    {#if onNewThread}
      <button
        type="button"
        class={itemClass}
        role="menuitem"
        title="Start a new thread with this selection already in the composer"
        onclick={onNewThread}
      >
        <CioFork size={ICON_SIZE.inline} class="shrink-0 text-text-muted" />
        New thread
      </button>
    {/if}
    <button type="button" class={itemClass} role="menuitem" onclick={copySelection}>
      <CioCopy size={ICON_SIZE.inline} class="shrink-0 text-text-muted" />
      Copy
    </button>
  </div>
</div>
