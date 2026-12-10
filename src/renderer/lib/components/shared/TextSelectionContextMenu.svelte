<script lang="ts">
  import { ideContextActions, type IdeMenuAction } from '$lib/editor/ide-context'
  import CioBrowser from '@pdslng/cio-icon/CioBrowser.svelte'
  import CioClipboardPaste from '@pdslng/cio-icon/CioClipboardPaste.svelte'
  import CioCopy from '@pdslng/cio-icon/CioCopy.svelte'
  import CioEraser from '@pdslng/cio-icon/CioEraser.svelte'
  import CioExternalLink from '@pdslng/cio-icon/CioExternalLink.svelte'
  import CioLink from '@pdslng/cio-icon/CioLink.svelte'
  import CioScissors from '@pdslng/cio-icon/CioScissors.svelte'
  import CioSelectAll from '@pdslng/cio-icon/CioSelectAll.svelte'
  import CioThreadBrowser from '@pdslng/cio-icon/CioThreadBrowser.svelte'
  import { SUPPORT_EMAIL } from '$shared/brand'
  import { onMount } from 'svelte'
  import type { Attachment } from 'svelte/attachments'
  import { toast } from 'svelte-sonner'
  import { invoke } from '$lib/ipc.svelte'
  import { copyText } from '$lib/copy-text'
  import {
    canOpenInCioBrowser,
    openInCioBrowser,
    openInGlobalBrowserTabOnScreen,
    openInGlobalCioBrowser
  } from '$lib/open-in-browser'
  import { rendererRecovery } from '$lib/stores/renderer-recovery.svelte'
  import { terminalEntryForHost, type TerminalHostEntry } from '$lib/terminal/host-registry'
  import { buildPasteData } from '$lib/terminal/input-compat'
  import { selectWordAt } from '$lib/terminal/word-select'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import { claimSelectionAnnotationMenu } from '$lib/selection-menu'
  import { editorSpellingAt, type EditorSpelling } from '$lib/editor-spelling'
  import { NativeDockController } from '$lib/native-dock-controller.svelte'
  import { browserVisibility } from '$lib/stores/browser-visibility.svelte'

  type MenuKind = 'text' | 'editable' | 'terminal'

  interface TextMenuTarget {
    ideActions?: IdeMenuAction[]
    kind: MenuKind
    x: number
    y: number
    text: string
    linkHref: string | null
    /** Editable element for Cut / Paste / Select All actions. */
    editable: HTMLInputElement | HTMLTextAreaElement | HTMLElement | null
    /** Live terminal for terminal Copy / Paste / Select All / Clear actions. */
    terminal: TerminalHostEntry | null
  }

  let target = $state<TextMenuTarget | null>(null)
  let spelling = $state.raw<EditorSpelling | null>(null)
  let menuEl: HTMLDivElement | null = null
  /** Identifies the open menu, so an IDE answer that lands after the reader has
   *  already opened another one cannot replace its items. */
  let menuSequence = 0

  function captureMenu(element: HTMLDivElement): () => void {
    menuEl = element
    return () => {
      menuEl = null
    }
  }
  let menuWidth = $state(0)
  let menuHeight = $state(0)
  /** The thread browser takes a page only while a project thread is on screen to
   *  own the tab, so the thread item is offered exactly when it can work. The
   *  global browser needs no thread, so its item is always offered. */
  const cioBrowserAvailable = $derived(canOpenInCioBrowser())
  /**
   * Whether the reader is in the app-wide browser view itself.
   *
   * That view is where the global browser's own tab is on screen, so a link there
   * belongs to it: the thread browser would point at a project thread's tab the
   * reader is not using, and "open in the global browser" would name what is
   * already in front of them. The menu answers with the two destinations that
   * make sense there, a new tab and the tab on screen.
   */
  const browsingInApp = $derived(rendererRecovery.activeView === 'browser')

  const itemClass =
    'flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-xs text-foreground outline-none hover:bg-elevated focus-visible:bg-elevated disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent'

  const menuLeft = $derived.by(() => {
    if (!target) return 0
    const width = menuWidth || 200
    return Math.max(8, Math.min(target.x, window.innerWidth - width - 8))
  })
  const menuTop = $derived.by(() => {
    if (!target) return 0
    const height = menuHeight || 100
    return Math.max(8, Math.min(target.y, window.innerHeight - height - 8))
  })
  const positionStyle = $derived.by(() => {
    if (!target) return ''
    return `left: ${menuLeft}px; top: ${menuTop}px;`
  })

  /**
   * The same menu drawn by the shared overlay window while a browser page
   * covers it.
   *
   * A right-click lands at the cursor, and a cursor in a conversation beside
   * an open thread browser is at that column's edge: the menu then opens over
   * the browser's own rectangle, which is a native view the compositor paints
   * above every DOM node, so this menu was drawn underneath the page and
   * never seen. No `z-index` reaches it. While the page would cover the menu
   * it is instead drawn by the overlay window floating above the page, in
   * the bounded panel form a modal panel uses without the backdrop
   * (`panel: true`): the projection carries this menu's own root element, so
   * the container and every row cross into the overlay document with the
   * same classes they have here, and presses on the projected rows are
   * reported back and re-dispatched to these buttons, so the handlers, the
   * clipboard writes and the external opens stay here.
   *
   * Arming is confined to the cover itself: a menu the page does not reach
   * opens in this window exactly as it always has.
   */
  const menuBounds = $derived({
    x: menuLeft,
    y: menuTop,
    width: menuWidth || 200,
    height: menuHeight || 100
  })
  const native = new NativeDockController(
    `text-selection-menu-${crypto.randomUUID()}`,
    () => {},
    (width, height) => ({ x: menuLeft, y: menuTop, width, height }),
    false,
    {
      panel: true,
      onHover: () => {},
      onDismiss: () => close(),
      onCommit: () => {},
      requireCompleteProjection: true
    }
  )
  const nativeEnabled = $derived(
    target !== null &&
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
   * rectangle the page does not reach hides nothing, and the moment the
   * projection takes over the page stays attached under the menu.
   */
  const occlusionKey = `text-selection-menu-${crypto.randomUUID()}`
  $effect(() => {
    if (!target || nativeEnabled) return
    browserVisibility.publishOcclusion(occlusionKey, menuBounds)
    return () => browserVisibility.clearOcclusion(occlusionKey)
  })

  /**
   * Absolute web address as this app's menus mean it: something the default
   * browser can be handed.
   *
   * Relative and fragment-only hrefs are refused rather than resolved against
   * the app's own origin: the renderer has no web-facing address, so
   * `new URL('#fn-2', location.href)` would offer "Copy Link" for a footnote a
   * reader could never open.
   */
  function externalUrl(value: string): string | null {
    try {
      const url = new URL(value)
      if (
        url.protocol !== 'http:' &&
        url.protocol !== 'https:' &&
        !(url.protocol === 'mailto:' && url.pathname === SUPPORT_EMAIL)
      )
        return null
      return url.toString()
    } catch {
      return null
    }
  }

  /**
   * The external address an element stands for, when it is not a link.
   *
   * An "open on GitHub" control is a button: it has no `href` for a context menu
   * to read, so it declares the address it opens in a `data-external-url`
   * attribute instead, and right-clicking it offers exactly the items a real
   * link gets. Reading it from the closest ancestor lets a decorative icon sit
   * inside the declaring control without breaking the lookup.
   */
  function declaredExternalUrl(element: Element): string | null {
    const declaring = element.closest('[data-external-url]')
    if (!(declaring instanceof HTMLElement)) return null
    const value = declaring.dataset.externalUrl
    return value ? externalUrl(value) : null
  }

  /** The external address of an anchor, ignoring links that stay in the app. */
  function anchorExternalUrl(anchor: HTMLAnchorElement): string | null {
    return externalUrl(anchor.getAttribute('href') ?? '')
  }

  function selectionText(): string {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed) return ''
    return selection.toString()
  }

  function asEditableField(
    element: Element
  ): HTMLInputElement | HTMLTextAreaElement | HTMLElement | null {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      return element
    }
    if (element instanceof HTMLElement && element.isContentEditable) return element
    const closest = element.closest(
      'input, textarea, [contenteditable="true"], [contenteditable=""]'
    )
    if (closest instanceof HTMLInputElement || closest instanceof HTMLTextAreaElement) {
      return closest
    }
    return closest instanceof HTMLElement && closest.isContentEditable ? closest : null
  }

  function editableSelection(element: HTMLInputElement | HTMLTextAreaElement): string {
    const { selectionStart, selectionEnd } = element
    if (selectionStart === null || selectionEnd === null) return ''
    return element.value.slice(selectionStart, selectionEnd)
  }

  /**
   * Decide whether this right-click should open this menu. Returns the menu
   * target, or null to let other context menu behavior proceed untouched.
   */
  function resolveTarget(event: MouseEvent): TextMenuTarget | null {
    const element = event.target instanceof Element ? event.target : null
    if (!element) return null

    // Terminals own their selection on canvas (no DOM selection) and render
    // text via the GPU, so they must be resolved before the editable and text
    // heuristics below — both of which would decline and fall through to the
    // native menu, whose Copy item is blind to the terminal selection.
    const terminalHost = element.closest('.terminal-host')
    if (terminalHost instanceof HTMLElement) {
      const terminal = terminalEntryForHost(terminalHost)
      if (terminal) {
        let text = terminal.term.hasSelection() ? terminal.term.getSelection() : ''
        if (!text) text = selectWordAt(terminal.term, terminalHost, event.clientX, event.clientY)
        return {
          kind: 'terminal',
          x: event.clientX,
          y: event.clientY,
          text,
          linkHref: null,
          editable: null,
          terminal
        }
      }
    }

    const editable = asEditableField(element)
    if (editable) {
      const text =
        editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement
          ? editableSelection(editable)
          : selectionText()
      return {
        kind: 'editable',
        x: event.clientX,
        y: event.clientY,
        text,
        linkHref: null,
        editable,
        terminal: null
      }
    }

    // Citation links have their own dedicated context menu.
    const anchor = element.closest('a')
    if (anchor instanceof HTMLAnchorElement && anchor.dataset.citationPath) {
      return null
    }

    const text = selectionText()
    const linkHref = anchor ? anchorExternalUrl(anchor) : declaredExternalUrl(element)

    // Only take over when there is something selected or a link was hit;
    // otherwise the native menu is more useful (e.g. spellcheck, inspect).
    if (!text && !linkHref) return null

    return {
      kind: 'text',
      x: event.clientX,
      y: event.clientY,
      text,
      linkHref,
      editable: null,
      terminal: null
    }
  }

  function handleContextMenu(event: MouseEvent): void {
    // An annotatable surface owns the menu for the text it annotates: a
    // selection in an assistant response or in a rendered document opens the
    // same action menu a highlight opens, which is where its annotation is
    // written and where the plain copy item now lives. Asked first because this
    // listener runs in the capture phase, ahead of any element handler.
    if (claimSelectionAnnotationMenu(event)) return
    const resolved = resolveTarget(event)
    if (!resolved) return
    event.preventDefault()
    event.stopPropagation()
    const sequence = ++menuSequence
    const ideActions = ideContextActions(event)
    target = {
      ...resolved,
      ideActions: Array.isArray(ideActions) ? ideActions : []
    }
    if (!Array.isArray(ideActions)) {
      // The menu opens immediately with its local items; the language server's
      // own actions are appended when they arrive, so a cold server never
      // leaves the reader waiting on a right-click.
      void Promise.resolve(ideActions)
        .then((loaded) => {
          if (sequence !== menuSequence || !target) return
          target = { ...target, ideActions: loaded }
        })
        .catch(() => undefined)
    }
    spelling =
      resolved.kind === 'editable' && resolved.editable
        ? editorSpellingAt(event, resolved.editable)
        : null
  }

  function close(): void {
    menuSequence++
    target = null
    spelling = null
  }

  function dismiss(event: MouseEvent): void {
    if (menuEl && event.target instanceof Node && menuEl.contains(event.target)) return
    close()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (keymapState.matches('palette-close', event)) close()
  }

  /**
   * A blur is not always the reader leaving this window.
   *
   * While the projection draws this menu over a page, the overlay window
   * borrows the keyboard the moment the pointer rests on an interactive dock,
   * because macOS only delivers native hover and cursor changes to a key window
   * (`main/browser/browser-overlay-window.ts`, `syncDockHoverFocus`). That
   * handover blurs this window with the pointer already on the menu the reader
   * is reaching for, and closing on it made the menu vanish as it was reached.
   *
   * So while the projection is responsible for the menu, this window's blur says
   * nothing about the reader's intent: the menu closes on the press outside it,
   * on Escape, on a scroll and on a resize, as it always has.
   */
  function handleBlur(): void {
    if (nativeEnabled) return
    close()
  }

  function refocusEditable(element: TextMenuTarget['editable']): void {
    element?.focus()
  }

  /**
   * The editing host a right-click landed in: the outermost contenteditable
   * ancestor, not the clicked node. `element.isContentEditable` is true for
   * every descendant of an editor   a paragraph, an inline code span, a code
   * block's own `<code>`   so resolving the target from the clicked element
   * made Select All select that one fragment: a paragraph out of a whole note,
   * a single code block out of the document. Select All means the field.
   */
  function editingHostOf(element: HTMLElement): HTMLElement {
    let host = element
    let parent = element.parentElement
    while (parent) {
      const editable = parent.closest('[contenteditable="true"], [contenteditable=""]')
      if (!(editable instanceof HTMLElement)) break
      host = editable
      parent = editable.parentElement
    }
    return host
  }

  async function copy(value: string, label: string): Promise<void> {
    try {
      await copyText(value)
    } catch {
      toast.error(`Failed to copy ${label}`)
    }
    close()
  }

  async function addSpellingWord(): Promise<void> {
    const entry = spelling
    close()
    if (!entry) return
    try {
      if (!(await invoke('spellcheck:addWord', entry.word))) {
        toast.error('Could not add the word to the dictionary')
        return
      }
      entry.ignore?.()
    } catch {
      toast.error('Could not add the word to the dictionary')
    }
  }

  async function cut(t: TextMenuTarget): Promise<void> {
    const element = t.editable
    if (!element || !t.text) {
      close()
      return
    }
    refocusEditable(element)
    try {
      await copyText(t.text)
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        const start = element.selectionStart ?? 0
        const end = element.selectionEnd ?? 0
        element.setRangeText('', start, end, 'end')
        element.dispatchEvent(new Event('input', { bubbles: true }))
      } else {
        window.getSelection()?.deleteFromDocument()
      }
    } catch {
      toast.error('Failed to cut text')
    }
    close()
  }

  async function paste(t: TextMenuTarget): Promise<void> {
    const element = t.editable
    if (!element) {
      close()
      return
    }
    refocusEditable(element)
    try {
      const clipboardText = await invoke('clipboard:readText')
      if (clipboardText) {
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
          const start = element.selectionStart ?? element.value.length
          const end = element.selectionEnd ?? element.value.length
          element.setRangeText(clipboardText, start, end, 'end')
          element.dispatchEvent(new Event('input', { bubbles: true }))
        } else {
          document.execCommand('insertText', false, clipboardText)
        }
      }
    } catch {
      toast.error('Failed to paste text')
    }
    close()
  }

  function selectAll(t: TextMenuTarget): void {
    const element = t.editable
    if (!element) return
    refocusEditable(element)
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      element.select()
    } else {
      const range = document.createRange()
      range.selectNodeContents(editingHostOf(element))
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
    close()
  }

  async function openInBrowser(href: string): Promise<void> {
    try {
      await invoke('shell:openExternal', href)
    } catch {
      toast.error('Failed to open link in browser')
    }
    close()
  }

  /**
   * Load the link in the in-app browser instead of handing it to the system
   * one. The menu is dismissed first: the browser renders a native view
   * composited above every DOM surface, so a menu still on screen would be
   * painted underneath the page that replaces it.
   */
  function openLinkInCioBrowser(href: string): void {
    close()
    if (openInCioBrowser(href)) return
    toast.error('The CIO browser has no project thread to open this link in')
  }

  /**
   * Load the link in the app-wide global browser instead of a project's tab. The
   * menu is dismissed first for the same reason as above: the browser renders a
   * native view composited above every DOM surface.
   */
  function openLinkInGlobalCioBrowser(href: string): void {
    close()
    openInGlobalCioBrowser(href)
  }

  /**
   * Load the link in the browser tab already on screen, moving the page the user
   * is reading rather than opening a second one beside it. The menu is dismissed
   * first for the same reason as above: the page is a native view composited over
   * every DOM surface.
   */
  function openLinkInActiveBrowserTab(href: string): void {
    close()
    openInGlobalBrowserTabOnScreen(href)
  }

  async function pasteIntoTerminal(t: TextMenuTarget): Promise<void> {
    const terminal = t.terminal
    if (!terminal) {
      close()
      return
    }
    try {
      const clipboardText = await invoke('clipboard:readText')
      if (clipboardText) {
        terminal.write(buildPasteData(terminal.term, clipboardText))
      }
    } catch {
      toast.error('Failed to paste into terminal')
    }
    close()
  }

  function selectAllInTerminal(t: TextMenuTarget): void {
    t.terminal?.term.selectAll()
    close()
  }

  function clearTerminal(t: TextMenuTarget): void {
    t.terminal?.term.clear()
    close()
  }

  onMount(() => {
    // Capture phase so we run before bits-ui citation menu triggers and can
    // stop them when an editable field or text selection takes priority.
    window.addEventListener('contextmenu', handleContextMenu, true)
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('keydown', handleKeydown, true)
    window.addEventListener('blur', handleBlur)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('contextmenu', handleContextMenu, true)
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('keydown', handleKeydown, true)
      window.removeEventListener('blur', handleBlur)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  })
</script>

{#if target}
  <!--
    The menu is drawn above every modal, not merely above the panels.

    It is a window-level surface: the terminal it serves can be a full screen
    action's output, an Oven's own shell or a provider's sign-in, and all of
    those live inside `ui/Modal.svelte`, whose panel stacks at `z-60` (and `z-80`
    over a browser page). At `z-50` the menu opened *behind* that panel and was
    invisible to the user, which read as the terminal having no context menu at
    all. `data-layer-above-modal` is the other half of the contract: a modal locks
    the page with `body { pointer-events: none }` and treats an outside press as a
    backdrop press, so this layer opts back into pointer events in `app.css` and
    `lib/layer-above-modal.ts` keeps a press on it from dismissing the modal
    underneath.
  -->
  <!--
    The wrapper positions the menu in this window only. It is not part of
    the projection: the menu element inside it is the projected root, and
    the overlay window's own wrapper places that copy at the same bounds,
    so the menu the user sees over a page is this same element and shape.
  -->
  <div
    class="fixed z-90"
    style={positionStyle}
    style:opacity={native.ready ? 0 : 1}
    style:pointer-events={native.ready ? 'none' : 'auto'}
    data-layer-above-modal
  >
    <div
      {@attach captureMenu}
      {@attach mountNative}
      bind:clientWidth={menuWidth}
      bind:clientHeight={menuHeight}
      class="min-w-44 border border-border bg-surface p-1 shadow-xl"
      role="menu"
    >
      {#each target.ideActions ?? [] as action (action.label)}
        <button
          type="button"
          role="menuitem"
          class={itemClass}
          onclick={() => {
            close()
            action.run()
          }}>{action.label}</button
        >
      {/each}
      {#if target.kind === 'editable'}
        {#if spelling}
          {#each spelling.suggestions as suggestion (suggestion)}
            <button
              type="button"
              class={itemClass}
              role="menuitem"
              onclick={() => {
                spelling?.replace(suggestion)
                close()
              }}
            >
              {suggestion}
            </button>
          {/each}
          {#if spelling.ignore}
            <button
              type="button"
              class={itemClass}
              role="menuitem"
              onclick={() => {
                spelling?.ignore?.()
                close()
              }}>Ignore</button
            >
          {/if}
          <button type="button" class={itemClass} role="menuitem" onclick={addSpellingWord}>
            Add to Dictionary
          </button>
          <div role="separator" class="my-1 h-px bg-border"></div>
        {/if}
        <button
          type="button"
          class={itemClass}
          role="menuitem"
          disabled={!target.text}
          onclick={() => cut(target!)}
        >
          <CioScissors class="size-3.5 shrink-0 text-text-muted" />
          Cut
        </button>
        <button
          type="button"
          class={itemClass}
          role="menuitem"
          disabled={!target.text}
          onclick={() => copy(target!.text, 'text')}
        >
          <CioCopy class="size-3.5 shrink-0 text-text-muted" />
          Copy
        </button>
        <button type="button" class={itemClass} role="menuitem" onclick={() => paste(target!)}>
          <CioClipboardPaste class="size-3.5 shrink-0 text-text-muted" />
          Paste
        </button>
        <button type="button" class={itemClass} role="menuitem" onclick={() => selectAll(target!)}>
          <CioSelectAll class="size-3.5 shrink-0 text-text-muted" />
          Select All
        </button>
      {:else if target.kind === 'terminal'}
        <button
          type="button"
          class={itemClass}
          role="menuitem"
          disabled={!target.text}
          onclick={() => copy(target!.text, 'text')}
        >
          <CioCopy class="size-3.5 shrink-0 text-text-muted" />
          Copy
        </button>
        <button
          type="button"
          class={itemClass}
          role="menuitem"
          onclick={() => pasteIntoTerminal(target!)}
        >
          <CioClipboardPaste class="size-3.5 shrink-0 text-text-muted" />
          Paste
        </button>
        <button
          type="button"
          class={itemClass}
          role="menuitem"
          onclick={() => selectAllInTerminal(target!)}
        >
          <CioSelectAll class="size-3.5 shrink-0 text-text-muted" />
          Select All
        </button>
        <button
          type="button"
          class={itemClass}
          role="menuitem"
          onclick={() => clearTerminal(target!)}
        >
          <CioEraser class="size-3.5 shrink-0 text-text-muted" />
          Clear
        </button>
      {:else}
        {#if target.text}
          <button
            type="button"
            class={itemClass}
            role="menuitem"
            onclick={() => copy(target!.text, 'text')}
          >
            <CioCopy class="size-3.5 shrink-0 text-text-muted" />
            Copy
          </button>
        {/if}
        {#if target.linkHref}
          <button
            type="button"
            class={itemClass}
            role="menuitem"
            onclick={() => openInBrowser(target!.linkHref!)}
          >
            <CioExternalLink class="size-3.5 shrink-0 text-text-muted" />
            {target.linkHref.startsWith('mailto:')
              ? 'Open in Email App'
              : 'Open in Default Browser'}
          </button>
          {#if !target.linkHref.startsWith('mailto:')}
            {#if browsingInApp}
              <button
                type="button"
                class={itemClass}
                role="menuitem"
                title="Open in a new tab of the app-wide browser"
                onclick={() => openLinkInGlobalCioBrowser(target!.linkHref!)}
              >
                <CioBrowser class="size-3.5 shrink-0 text-text-muted" />
                Open in New Tab
              </button>
              <button
                type="button"
                class={itemClass}
                role="menuitem"
                title="Open in the browser tab already on screen"
                onclick={() => openLinkInActiveBrowserTab(target!.linkHref!)}
              >
                <CioBrowser class="size-3.5 shrink-0 text-text-muted" />
                Open in Current Tab
              </button>
            {:else}
              <button
                type="button"
                class={itemClass}
                role="menuitem"
                title="Open in the app-wide global browser"
                onclick={() => openLinkInGlobalCioBrowser(target!.linkHref!)}
              >
                <CioBrowser class="size-3.5 shrink-0 text-text-muted" />
                Open in Global CIO Browser
              </button>
              {#if cioBrowserAvailable}
                <button
                  type="button"
                  class={itemClass}
                  role="menuitem"
                  title="Open in the CIO browser tab for this project"
                  onclick={() => openLinkInCioBrowser(target!.linkHref!)}
                >
                  <CioThreadBrowser class="size-3.5 shrink-0 text-text-muted" />
                  Open in Thread Browser
                </button>
              {/if}
            {/if}
          {/if}
          <button
            type="button"
            class={itemClass}
            role="menuitem"
            onclick={() => copy(target!.linkHref!, 'link')}
          >
            <CioLink class="size-3.5 shrink-0 text-text-muted" />
            Copy Link
          </button>
          {#if target.text}
            <button
              type="button"
              class={itemClass}
              role="menuitem"
              onclick={() => copy(target!.text, 'text')}
            >
              <CioCopy class="size-3.5 shrink-0 text-text-muted" />
              Copy Text
            </button>
          {/if}
        {/if}
      {/if}
    </div>
  </div>
{/if}
