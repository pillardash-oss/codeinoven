<script lang="ts">
  import type { Attachment } from 'svelte/attachments'
  import { loadCachedPanelModule } from '$lib/lazy-panel'
  import { getAnnotationToolbarHost, hasAnnotationToolbarHost } from '$lib/annotation-toolbar'
  import CioCheck from '@pdslng/cio-icon/CioCheck.svelte'
  import CioMessage from '@pdslng/cio-icon/CioMessage.svelte'
  import CioPencil from '@pdslng/cio-icon/CioPencil.svelte'
  import AnnotationIndicator from '../shared/AnnotationIndicator.svelte'
  import ResponseAnnotationComment from '../chats/ResponseAnnotationComment.svelte'
  import { annotationIndicatorElement } from '$lib/annotation-indicator.svelte'
  import { audioNoteDescriptor } from '$lib/annotation-marks'
  import { mediaMarkChatContext, openAnnotationChat } from '$lib/annotation-chat'
  import { referenceLabelNumber } from '$lib/reference-labels'
  import {
    responseReferencesState,
    type ResponseReferenceAnchor
  } from '$lib/stores/response-references.svelte'
  import { videoTimecode } from '$shared/video/timeline'

  /**
   * The timestamp annotation surface for one artifact audio recording.
   *
   * An audio recording has no picture to draw on, so the annotation is a note
   * placed at the second the user picked. The player and its transport stay
   * plain until the user enters annotation mode from the toolbar, just as image
   * and video annotations wait for the pen: only then does the timestamp rail
   * appear. Clicking the rail, or the button that comments at the playhead,
   * records that moment as an `audio` reference and opens the same comment
   * bubble every other annotation uses. Every note is a numbered pin on the
   * rail, so its comment can be reopened or removed like any other reference.
   */
  interface Props {
    projectId: string
    threadId: string
    /** The artifact's own url, which is what a note names. */
    url: string
    /** The resolved source the player loads, which may be a scoped blob url. */
    src: string
    filename: string
    /** The message the recording arrived in, so a note can be jumped back to. */
    messageId?: string
    /** Notes already written on this recording, in composer order. */
    marks: ResponseReferenceAnchor[]
    /** A note whose comment the user asked to edit from elsewhere. */
    editingId: string | null
    /** The comment editor closed, so the caller can clear its request. */
    onEditClosed: () => void
    /** Repair hook for a source that failed to load (a blob not ready yet). */
    onLoadError?: (element: HTMLMediaElement) => void
  }

  let {
    projectId,
    threadId,
    url,
    src,
    filename,
    messageId,
    marks,
    editingId,
    onEditClosed,
    onLoadError
  }: Props = $props()

  const toolbarHost = hasAnnotationToolbarHost() ? getAnnotationToolbarHost() : undefined

  let audio = $state<HTMLAudioElement | null>(null)
  let currentTime = $state(0)
  let duration = $state(0)
  /** Whether the user has entered annotation mode from the toolbar. */
  let armed = $state(false)
  /** Bumped whenever the open comment must re-measure against the layout. */
  let indicatorVersion = $state(0)
  let surfaceBox: HTMLDivElement | undefined
  /** The note whose editor this surface opened by itself. */
  let localEditingId = $state<string | null>(null)

  const indicatorSurface = $derived(`mark:${threadId}`)

  /** The badges register after render, so their arrival bumps the measurement. */
  const badgeAttachment: Attachment<HTMLButtonElement> = () => {
    indicatorVersion += 1
  }

  const captureSurface: Attachment<HTMLDivElement> = (node) => {
    surfaceBox = node
    return () => {
      if (surfaceBox === node) surfaceBox = undefined
    }
  }

  const toolbarAttachment: Attachment<HTMLDivElement> = (node) => {
    const target = toolbarHost?.target()
    if (!target) return
    target.appendChild(node)
    return () => node.remove()
  }

  /** The editor an external jump asked for wins over one opened here. */
  const activeEditingId = $derived(editingId ?? localEditingId)
  const editingMark = $derived(
    activeEditingId ? (marks.find((entry) => entry.id === activeEditingId) ?? null) : null
  )
  /** A note opened from the composer needs the rail on screen to anchor to. */
  const surfaceArmed = $derived(armed || activeEditingId !== null)

  /** The second of the note being edited, so the player can move there first. */
  const editingMarkSeconds = $derived.by(() => {
    if (!activeEditingId) return null
    return marks.find((entry) => entry.id === activeEditingId)?.markSeconds ?? null
  })

  $effect(() => {
    const seconds = editingMarkSeconds
    const element = audio
    if (seconds === null || !element) return
    const delta = element.currentTime - seconds
    if (delta > 0.02 || delta < -0.02) element.currentTime = seconds
  })

  const editingAnchor = $derived.by(() => {
    void indicatorVersion
    const mark = editingMark
    if (!mark) return null
    const badge = annotationIndicatorElement(indicatorSurface, mark.id)
    if (!badge) return null
    const rect = badge.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.bottom }
  })

  const progressPercent = $derived(
    duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0
  )

  function remeasure(): void {
    if (!activeEditingId) return
    indicatorVersion += 1
  }

  /** `m:ss`, or `h:mm:ss` once a recording runs past an hour. */
  function formatClock(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
    const total = Math.floor(seconds)
    const hours = Math.floor(total / 3600)
    const minutes = Math.floor((total % 3600) / 60)
    const rest = total % 60
    const padded = String(rest).padStart(2, '0')
    return hours > 0
      ? `${hours}:${String(minutes).padStart(2, '0')}:${padded}`
      : `${minutes}:${padded}`
  }

  function markPercent(mark: ResponseReferenceAnchor): number {
    if (!(duration > 0)) return 0
    const seconds = mark.markSeconds ?? 0
    return Math.min(100, Math.max(0, (seconds / duration) * 100))
  }

  function handleAudioElement(element: HTMLAudioElement): void {
    audio = element
    currentTime = 0
    duration = 0
    localEditingId = null
  }

  function handleAudioTime(seconds: number): void {
    currentTime = seconds
  }

  function handleAudioDuration(seconds: number): void {
    duration = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  }

  function handleAudioError(element: HTMLAudioElement): void {
    onLoadError?.(element)
  }

  function seek(seconds: number): void {
    const element = audio
    if (!element || !Number.isFinite(seconds)) return
    const next = Math.max(0, seconds)
    element.currentTime = next
    currentTime = next
  }

  function createNote(seconds: number): string | null {
    const id = crypto.randomUUID()
    const current = responseReferencesState.forThread(projectId, threadId)
    const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
    responseReferencesState.setForThread(projectId, threadId, [
      ...current,
      {
        id,
        label: '',
        text: audioNoteDescriptor(filename, safe),
        kind: 'audio',
        mediaUrl: url,
        markSeconds: safe,
        ...(messageId ? { messageId } : {})
      }
    ])
    return responseReferencesState.forThread(projectId, threadId).some((entry) => entry.id === id)
      ? id
      : null
  }

  function addCommentAt(rawSeconds: number): void {
    if (!Number.isFinite(rawSeconds)) return
    const bounded =
      duration > 0 ? Math.min(duration, Math.max(0, rawSeconds)) : Math.max(0, rawSeconds)
    const seconds = Math.round(bounded * 100) / 100
    audio?.pause()
    const id = createNote(seconds)
    if (!id) return
    seek(seconds)
    localEditingId = id
  }

  function commentAtCurrentTime(): void {
    addCommentAt(currentTime)
  }

  function handleRailClick(event: MouseEvent): void {
    const element = event.currentTarget
    if (!(element instanceof HTMLElement) || !(duration > 0)) return
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
    addCommentAt(ratio * duration)
  }

  function requestEdit(id: string): void {
    const mark = marks.find((entry) => entry.id === id)
    if (!mark) return
    if (mark.markSeconds !== undefined) {
      audio?.pause()
      seek(mark.markSeconds)
    }
    localEditingId = id
  }

  function closeEditor(): void {
    localEditingId = null
    onEditClosed()
    surfaceBox?.focus()
  }

  function saveComment(id: string, comment: string): void {
    responseReferencesState.updateComment(projectId, threadId, id, comment)
    closeEditor()
  }

  function draftComment(id: string, comment: string): void {
    responseReferencesState.updateCommentDraft(projectId, threadId, id, comment)
  }

  function removeMark(id: string): void {
    const current = responseReferencesState.forThread(projectId, threadId)
    responseReferencesState.setForThread(
      projectId,
      threadId,
      current.filter((reference) => reference.id !== id)
    )
    closeEditor()
  }

  function openChatAboutEditingMark(mode: 'elaborate' | 'quick'): void {
    const mark = editingMark
    if (!mark) return
    openAnnotationChat({
      projectId,
      threadId,
      mode,
      selection: mark.text,
      context: mediaMarkChatContext('audio recording')
    })
    closeEditor()
  }

  function markTitle(mark: ResponseReferenceAnchor, number: number): string {
    const at = mark.markSeconds === undefined ? '' : ` at ${videoTimecode(mark.markSeconds)}`
    return mark.comment
      ? `Edit note ${number}${at}: ${mark.comment}`
      : `Comment on note ${number}${at}`
  }

  function toggleArmed(): void {
    if (surfaceArmed) {
      armed = false
      localEditingId = null
      onEditClosed()
      audio?.pause()
      surfaceBox?.focus()
      return
    }
    armed = true
    audio?.pause()
    surfaceBox?.focus()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || !surfaceArmed || activeEditingId) return
    armed = false
    surfaceBox?.focus()
  }
</script>

<svelte:window onkeydown={handleKeydown} onresize={remeasure} onscrollcapture={remeasure} />

{#snippet toolbar()}
  <div
    class={['flex items-center gap-1', toolbarHost ? 'relative' : 'absolute top-3 right-4 z-40']}
    {@attach toolbarAttachment}
  >
    {#if surfaceArmed}
      <span
        class="hidden bg-black/60 px-1.5 py-0.5 text-[0.625rem] font-medium text-white sm:inline"
        aria-live="polite"
      >
        Click the timeline to comment · Esc to finish
      </span>
    {/if}
    <button
      type="button"
      class={[
        'flex h-7 w-7 items-center justify-center border border-black/10 bg-white/85 text-black shadow-sm transition-all hover:bg-white',
        surfaceArmed ? 'opacity-100' : 'opacity-60 hover:opacity-100'
      ]}
      aria-pressed={surfaceArmed}
      title={surfaceArmed ? 'Finish annotating' : 'Annotate: add a comment at a timestamp'}
      aria-label={surfaceArmed ? 'Finish annotating' : 'Annotate this recording'}
      onclick={toggleArmed}
    >
      {#if surfaceArmed}
        <CioCheck size={13} />
      {:else}
        <CioPencil size={13} />
      {/if}
    </button>
  </div>
{/snippet}

<div
  class="relative flex h-full min-h-0 w-full items-center justify-center p-5 outline-none"
  {@attach captureSurface}
  tabindex="-1"
>
  {@render toolbar()}
  <div class="w-full max-w-3xl">
    <div
      class={[
        'border border-border bg-surface p-5 text-foreground',
        surfaceArmed ? 'shadow-xl' : 'mx-auto max-w-xl'
      ]}
    >
      {#key src}
        {#await loadCachedPanelModule('module:lib/components/ui/AudioPlayer.svelte', () => import('../ui/AudioPlayer.svelte')) then { default: AudioPlayer }}
          <AudioPlayer
            {src}
            label={filename}
            preload="metadata"
            class="w-full"
            onElement={handleAudioElement}
            onTime={handleAudioTime}
            onDuration={handleAudioDuration}
            onError={handleAudioError}
          />
        {/await}
      {/key}

      {#if surfaceArmed}
        <div class="mt-4 flex flex-wrap items-center justify-between gap-2">
          <p class="flex items-center gap-1.5 text-[0.6875rem] text-muted">
            <CioMessage size={11} class="shrink-0 text-accent" />
            <span>Click the timeline to comment at a timestamp</span>
          </p>
          <div class="flex items-center gap-2">
            <span class="font-mono text-[0.6875rem] tabular-nums text-dimmed">
              {formatClock(currentTime)} / {formatClock(duration)}
            </span>
            <button
              type="button"
              class="flex items-center gap-1.5 border border-border bg-elevated px-2 py-1 text-[0.6875rem] font-medium text-foreground transition-colors hover:bg-overlay"
              title={`Add a comment at ${videoTimecode(currentTime)}`}
              aria-label={`Add a comment at ${videoTimecode(currentTime)}`}
              onclick={commentAtCurrentTime}
            >
              <CioMessage size={11} class="shrink-0 text-accent" />
              <span>Comment at {formatClock(currentTime)}</span>
            </button>
          </div>
        </div>

        <div
          class="relative mt-2 h-20 w-full cursor-pointer border border-border bg-elevated"
          role="presentation"
          title="Click a timestamp to add a comment"
          onclick={handleRailClick}
        >
          <div
            class="pointer-events-none absolute inset-y-0 left-0 bg-accent/10"
            style:width={`${progressPercent}%`}
          ></div>
          <div
            class="pointer-events-none absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-border"
          ></div>
          <div
            class="pointer-events-none absolute inset-y-0 w-px bg-primary"
            style:left={`${progressPercent}%`}
          ></div>
          {#each marks as mark, index (mark.id)}
            {#if mark.markSeconds !== undefined}
              {@const number = referenceLabelNumber(mark.label, index)}
              <AnnotationIndicator
                id={mark.id}
                surface={indicatorSurface}
                left={`${markPercent(mark)}%`}
                top="50%"
                centre
                {number}
                hasComment={Boolean(mark.comment)}
                active={activeEditingId === mark.id}
                title={markTitle(mark, number)}
                class="z-40"
                attach={badgeAttachment}
                onOpen={() => requestEdit(mark.id)}
              />
            {/if}
          {/each}
        </div>
        <div class="mt-1 flex justify-between font-mono text-[0.625rem] tabular-nums text-dimmed">
          <span>0:00</span>
          <span>{formatClock(duration)}</span>
        </div>
      {/if}
    </div>
  </div>
</div>

{#if surfaceArmed && editingMark && editingAnchor}
  <ResponseAnnotationComment
    x={editingAnchor.x}
    y={editingAnchor.y}
    title={editingMark.markSeconds === undefined
      ? 'Comment on timestamp'
      : `Comment at ${videoTimecode(editingMark.markSeconds)}`}
    dragHandleTitle="Move timestamp comment"
    closeLabel="Close timestamp comment"
    removeTitle="Remove this timestamp comment"
    initialComment={editingMark.comment ?? ''}
    targetId={`audio-comment-${threadId}-${editingMark.id}`}
    scope={{ kind: 'project', projectId }}
    onDraftChange={(comment) => draftComment(editingMark.id, comment)}
    onDone={(comment) => saveComment(editingMark.id, comment)}
    onRemove={() => removeMark(editingMark.id)}
    onClose={closeEditor}
    chatSubject="timestamp note"
    onExplain={() => openChatAboutEditingMark('elaborate')}
    onQuickChat={() => openChatAboutEditingMark('quick')}
  />
{/if}
