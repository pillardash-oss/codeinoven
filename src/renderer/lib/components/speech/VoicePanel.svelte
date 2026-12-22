<script lang="ts">
  import CioAudioLines from '@pdslng/cio-icon/CioAudioLines.svelte'
  import { APP_SLUG } from '$shared/brand'
  import type { SpeechScope } from '$shared/speech/types'
  import RichMarkdownEditor from '$lib/components/shared/RichMarkdownEditor.svelte'
  import VoiceInputButton from '$lib/components/speech/VoiceInputButton.svelte'
  import DockRow from '$lib/components/ui/DockRow.svelte'
  import DockableModal from '$lib/components/ui/DockableModal.svelte'
  import { speechController } from '$lib/speech/speech-controller.svelte'
  import { triggerVoiceHost } from '$lib/speech/voice-trigger-registry'
  import type { SpeechEditorTarget } from '$lib/speech/editor-target'
  import { voicePanel } from '$lib/voice-panel.svelte'

  /**
   * The surface the three-tap dictation gesture raises: free voice recording and
   * transcription.
   *
   * The gesture can be made anywhere in the window, so it needs a place to put
   * what the user says that is not the composer of whichever thread happens to
   * be open: this panel is that place. Dictation lands in its markdown editor,
   * and the mic in its footer records straight into it. Nothing is sent anywhere
   * automatically; the transcript stays on screen and on the clipboard so the
   * user can use it wherever they want.
   *
   * It is a dockable panel rather than a dialog because the user may want to
   * look at something else while dictating, and because the app stays usable
   * behind it. It is mounted at the app root (see `App.svelte`), so it outlives
   * every view the gesture reaches from.
   */
  const STORAGE_KEY = `${APP_SLUG}.voice.transcription`
  const EDITOR_ID = 'voice-transcription-editor'
  /** Names this panel's editor to the speech controller, so a recording it owns
   *  is recognised as its own and a transcript lands here, not somewhere behind. */
  const SPEECH_TARGET_ID = 'voice-transcription'
  /**
   * The panel is a floating surface over whatever the user was doing, so its mic
   * outranks the surfaces behind it when the global dictation shortcut picks a
   * recorder.
   */
  const VOICE_PRIORITY = 9

  /** The panel is not a persistent dock: it is raised by a gesture and lives only
   *  while the user works in it, so its collapse state is local. */
  let minimized = $state(false)
  let value = $state('')
  let richEditor = $state<RichMarkdownEditor>()

  /** The live state of this panel's own recording, in plain words. */
  const speakingHere = $derived(speechController.isActiveTarget(SPEECH_TARGET_ID))
  const transcribingHere = $derived(speechController.isTranscribingTarget(SPEECH_TARGET_ID))
  const voiceState = $derived.by((): string => {
    const speech = speechController.state
    if (speakingHere) {
      if (speech.state === 'starting') return 'Opening the microphone'
      if (speech.state === 'recording') return 'Recording'
      if (speech.state === 'stopping') return 'Finishing the recording'
      if (speech.state === 'failed') return speech.message
    }
    if (transcribingHere) return 'Transcribing'
    return 'Ready to record'
  })

  /** A panel that belongs to no thread: its dictation has no thread scope. */
  const speechScope: SpeechScope = { kind: 'global' }

  function getSpeechTarget(): SpeechEditorTarget | null {
    return richEditor?.speechEditorTarget(SPEECH_TARGET_ID) ?? null
  }

  /**
   * Close the panel, ending the take it owns first.
   *
   * The microphone is app-owned and outlives this panel: closing the surface
   * while it records would leave a live take with no button on screen to stop
   * it. Cancel means "close without keeping", so the take is thrown away with
   * the draft around it, and only when it is this panel's own: a recording
   * started in a thread behind the panel belongs to that surface and is left
   * alone.
   */
  function close(): void {
    const speech = speechController.state
    const ownsTake =
      speech.state === 'starting' || speech.state === 'recording' || speech.state === 'stopping'
    if (ownsTake && speechController.isActiveTarget(SPEECH_TARGET_ID)) {
      void speechController.cancel()
    }
    voicePanel.close()
  }

  /**
   * The triple press opens this panel to record, not just to look at it: the
   * take begins as soon as this panel's own mic has registered. The request is
   * consumed by the panel, so reopening it from the dock never steals the
   * microphone from whatever the user was doing.
   */
  let handledRecordRequest = 0
  $effect(() => {
    const request = voicePanel.recordRequest
    if (!voicePanel.isOpen || request === 0 || request === handledRecordRequest) return
    handledRecordRequest = request
    let frames = 24
    const startTake = (): void => {
      if (!voicePanel.isOpen) return
      if (triggerVoiceHost(SPEECH_TARGET_ID)) return
      frames -= 1
      if (frames > 0) requestAnimationFrame(startTake)
    }
    requestAnimationFrame(startTake)
  })
</script>

<DockableModal
  open={voicePanel.isOpen}
  title="Voice transcription"
  {minimized}
  closable
  onMinimize={() => (minimized = true)}
  onClose={close}
  storageKey={STORAGE_KEY}
  layer="top"
  recordingTargets={() => [SPEECH_TARGET_ID]}
  flushBody
  defaultHeight={460}
  dragLabel="Drag to move the voice transcription panel"
>
  {#snippet headerActions()}
    <span class="mr-1 text-xs text-muted" role="status">{voiceState}</span>
  {/snippet}

  {#snippet dock()}
    <DockRow storageKey={STORAGE_KEY} layer="top" label="Move the docked voice transcription panel">
      <div class="flex items-center gap-1 border bg-surface p-1.5 shadow-xl">
        <button
          type="button"
          class="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-elevated"
          title="Show voice transcription again"
          aria-label="Show voice transcription again"
          onclick={() => (minimized = false)}
        >
          <CioAudioLines size={13} class="shrink-0 text-dimmed" aria-hidden="true" />
          <span class="flex min-w-0 flex-col">
            <span class="text-xs font-medium leading-tight text-foreground">Voice</span>
            <span class="max-w-40 truncate text-xs leading-tight text-muted">Transcription</span>
          </span>
        </button>
      </div>
    </DockRow>
  {/snippet}

  {#snippet footer()}
    <!-- Close first: the shell hands the first dismiss affordance `mr-auto`, so
         it holds the far bottom left while the mic stays on the right. -->
    <button
      type="button"
      class="px-3 py-1.5 text-xs text-muted transition-colors hover:bg-elevated hover:text-foreground"
      data-modal-dismiss
      title="Close voice transcription"
      onclick={close}
    >
      Close
    </button>
    <VoiceInputButton
      targetId={SPEECH_TARGET_ID}
      getTarget={getSpeechTarget}
      scope={speechScope}
      triggerPriority={VOICE_PRIORITY}
      class="h-7 w-7 text-dimmed"
    />
  {/snippet}

  <!-- `data-voice-trigger-root` makes this panel one voice region: the mic in the
       footer and the editor it records into are the same surface, so a recording
       started from the shortcut belongs here while the caret is here. -->
  <div class="flex min-h-0 flex-1 flex-col" data-voice-trigger-root>
    <RichMarkdownEditor
      bind:this={richEditor}
      id={EDITOR_ID}
      bind:value
      containerClass="flex min-h-0 flex-1 flex-col"
      class="min-h-0 flex-1 overflow-y-auto px-3.5 pt-3 pb-3 text-sm leading-5 text-foreground outline-none"
      placeholder="Record your voice to transcribe it here"
      ariaLabel="Voice transcription"
      autofocus
    />
  </div>
</DockableModal>
