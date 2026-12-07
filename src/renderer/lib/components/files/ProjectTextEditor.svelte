<script lang="ts">
  import { loadCachedPanelModule } from '$lib/lazy-panel'
  import type { AppPanelPortal } from '$lib/app-panel-portal'
  import type IdeEditorTools from './IdeEditorTools.svelte'
  import { onMount } from 'svelte'

  import {
    createFileEditor,
    type FileEditorController,
    type FileEditorHistoryState,
    type FileEditorViewport
  } from '$lib/editor/codemirror-file-editor'

  interface Props {
    projectId?: string
    scopeBucketId?: string
    threadId?: string
    ideEnabled?: boolean
    projectName?: string
    ideStatusPortal?: AppPanelPortal
    value: string
    path: string
    readonly?: boolean
    showLineNumbers?: boolean
    wrap?: boolean
    ariaLabel: string
    spellcheck?: boolean
    findQuery?: string
    findActiveIndex?: number
    findNonce?: number
    /** Bumped whenever the reader explicitly asks to visit a match. The
     *  editor navigates only on this, so a remount that still carries a stale
     *  find does not jump to a match. */
    findVisitNonce?: number
    replaceRequest?: {
      nonce: number
      action: 'one' | 'all'
      query: string
      replacement: string
    } | null
    focusCharacter?: number
    focusLine?: number | null
    focusLineRequest?: number
    /** Nonces the previous mount already revealed, so a remount does not
     *  re-center on a stale citation or Go to line. New requests carry a
     *  higher nonce and still fire exactly once. */
    handledFocusLineRequest?: number
    /** Editor command request driven by toolbar buttons (undo/redo); the
     *  nonce makes each request fire exactly once. */
    editRequest?: { nonce: number; action: 'undo' | 'redo' } | null
    onInput: (input: { currentTarget: { value: string } }) => void
    onFindMatches?: (matches: number) => void
    onReplaceDone?: (replaced: number) => void
    /** Mirror of the editor's undo/redo depth, so a toolbar can disable the
     *  actions that would do nothing. */
    onHistoryChange?: (state: FileEditorHistoryState) => void
    /** Told when a one-shot reveal was just shown, so the owner can mark it
     *  handled and a remount does not re-centre on the same stale line. */
    onFocusLineHandled?: (request: number) => void
    /** Reported whenever the caret or scroll position moves, so the owner can
     *  hand it back to the next mount of this editor. */
    onViewportChange?: (viewport: FileEditorViewport) => void
    /** Where this mount should start: the position a previous mount saved.
     *  When it is set, the editor restores it before any one-shot reveal or
     *  find run, so leaving and returning keeps the reader on their line. */
    initialViewport?: FileEditorViewport | null
    /** A managed `cio://` reference in the buffer was opened with the modifier held. */
    onSecretReference?: (name: string, secretRef: string) => void
  }

  let {
    projectId = '',
    scopeBucketId,
    threadId,
    ideEnabled = false,
    projectName = '',
    ideStatusPortal,
    value,
    path,
    readonly = false,
    showLineNumbers = true,
    wrap = false,
    ariaLabel,
    spellcheck = false,
    findQuery = '',
    findActiveIndex = 0,
    findNonce = 0,
    findVisitNonce = 0,
    replaceRequest = null,
    focusCharacter,
    focusLine = null,
    focusLineRequest = 0,
    handledFocusLineRequest: handledFocusLineRequestProp = 0,
    editRequest = null,
    onInput,
    onFindMatches = undefined,
    onReplaceDone = undefined,
    onHistoryChange,
    onFocusLineHandled,
    onViewportChange,
    initialViewport = null,
    onSecretReference = undefined
  }: Props = $props()

  let ideTools = $state<IdeEditorTools>()
  let host = $state<HTMLDivElement | null>(null)
  // The controller is a class-like object with closures; deep reactivity would
  // proxy it and break identity with the instance held by the editor module.
  let controller = $state.raw<FileEditorController | null>(null)
  // A remount starts from what the previous mount already handled, not from 0:
  // otherwise a stale one-shot reveal re-fires on the new editor and centres
  // it on a line the reader left behind. `svelte-ignore state_referenced_locally`
  // marks the intent: the seed is read once at mount, later clicks flow through
  // the reveal effect below.
  // svelte-ignore state_referenced_locally
  let handledFocusLineRequest = $state(handledFocusLineRequestProp)
  let handledReplaceNonce = 0
  let handledEditNonce = 0

  /** Project-wide searches live in the IDE tools this editor mounts, so a
   *  toolbar that has no token under the cursor reaches them through here. */
  export function searchProjectText(): boolean {
    return ideTools?.searchProjectText() ?? false
  }
  export function findProjectFile(): boolean {
    return ideTools?.findProjectFile() ?? false
  }
  /** Reformat `text` through IDE Mode, or null when no formatter answered. */
  export async function formatText(text: string): Promise<string | null> {
    return ideTools ? ideTools.formatText(text) : null
  }

  onMount(() => {
    const hostElement = host
    if (!hostElement) return
    let cancelled = false
    let created: FileEditorController | null = null
    // Snapshot the saved position before the editor exists: any report the new
    // mount makes flows back into this prop, and must not replace what we restore.
    const savedViewport = initialViewport ? { ...initialViewport } : null
    const syncDocument = (): void => created?.setRoot(hostElement.ownerDocument)
    hostElement.addEventListener('native-floating-document-change', syncDocument)
    void createFileEditor({
      host: hostElement,
      value,
      path,
      readonly,
      wrap,
      showLineNumbers,
      spellcheck,
      ariaLabel,
      onIdeHoverEnd: () => ideTools?.dismissHover(),
      isIdeEnabled: () => ideEnabled && Boolean(projectId),
      onIdeAction: (action, token) => ideTools?.handle(action, token) ?? false,
      getIdeActions: (token) => ideTools?.actions(token) ?? [],
      getIdeCompletions: (query) => ideTools?.completions(query) ?? Promise.resolve([]),
      resolveIdeCompletion: (item) =>
        ideTools ? ideTools.resolveCompletion(item) : Promise.resolve(null),
      onDocChange: (text) => onInput({ currentTarget: { value: text } }),
      onFindMatches,
      onHistoryChange,
      onViewportChange,
      // A prop is read when the gesture happens, so the owner can re-target the
      // panel without rebuilding the editor.
      onSecretReference: (name, secretRef) => onSecretReference?.(name, secretRef)
    }).then((instance) => {
      if (cancelled) {
        instance.destroy()
        return
      }
      created = instance
      syncDocument()
      controller = instance
      // The saved position lands before the find and reveal effects run, so
      // it is the state they start from rather than the top of the file. A
      // one-shot reveal that was already handled by a previous mount is
      // skipped below, so this position is not overwritten by a stale line.
      if (savedViewport) {
        const anchor = Math.max(0, Math.min(savedViewport.anchor, value.length))
        const head = Math.max(0, Math.min(savedViewport.head, value.length))
        instance.restoreViewport({ anchor, head, scrollTop: savedViewport.scrollTop })
      }
    })
    return () => {
      cancelled = true
      hostElement.removeEventListener('native-floating-document-change', syncDocument)
      controller = null
      created?.destroy()
    }
  })

  $effect(() => {
    controller?.setValue(value)
  })

  $effect(() => {
    controller?.setPath(path)
  })

  $effect(() => {
    controller?.setWrap(wrap)
  })

  $effect(() => {
    controller?.setReadonly(readonly)
  })

  $effect(() => {
    controller?.setShowLineNumbers(showLineNumbers)
  })

  $effect(() => {
    controller?.setSpellcheck(spellcheck)
  })

  // The find effect only paints the matches now. Navigating to a match (Next /
  // Prev, or the panel jumping to a match) is a separate, explicit request,
  // so a remount that still carries a stale find does not move the caret to a
  // match the reader searched for earlier.
  $effect(() => {
    controller?.setFind(findQuery, findActiveIndex)
    // findNonce lets the parent force a re-scan (e.g. after a replace).
    void findNonce
  })

  let handledFindVisitNonce = 0
  $effect(() => {
    const nonce = findVisitNonce
    if (!controller || nonce === 0 || nonce === handledFindVisitNonce) return
    if (!findQuery) return
    handledFindVisitNonce = nonce
    controller.scrollToFindMatch(findActiveIndex, findQuery)
  })

  $effect(() => {
    const request = replaceRequest
    if (!controller || !request || request.nonce === handledReplaceNonce) return
    handledReplaceNonce = request.nonce
    const replaced =
      request.action === 'all'
        ? controller.replaceAll(request.query, request.replacement)
        : controller.replaceOne(request.query, request.replacement, findActiveIndex)
          ? 1
          : 0
    onReplaceDone?.(replaced)
  })

  $effect(() => {
    const request = editRequest
    if (!controller || !request || request.nonce === handledEditNonce) return
    handledEditNonce = request.nonce
    if (request.action === 'undo') controller.undo()
    else controller.redo()
  })

  $effect(() => {
    const requestedLine = focusLine
    const request = focusLineRequest
    if (!controller || !requestedLine || request === 0 || request === handledFocusLineRequest)
      return
    handledFocusLineRequest = request
    onFocusLineHandled?.(request)
    controller.revealLine(requestedLine, focusCharacter)
  })
</script>

<div
  bind:this={host}
  class="min-h-0 min-w-0 flex-1 overflow-hidden bg-app"
  data-editor-codemirror
  data-floating-document
></div>

{#if projectId && ideEnabled}
  {#await loadCachedPanelModule('module:lib/components/files/IdeEditorTools.svelte', () => import('./IdeEditorTools.svelte')) then { default: IdeEditorTools }}
    <IdeEditorTools
      bind:this={ideTools}
      {projectId}
      {scopeBucketId}
      {threadId}
      {path}
      {value}
      enabled={ideEnabled}
      {projectName}
      statusPortal={ideStatusPortal}
      onReplaceDocument={(text) => {
        const current = controller
        if (!current) return
        current.replaceRange(0, current.getValue().length, text, 'ide.codeAction')
      }}
    />
  {/await}
{/if}
