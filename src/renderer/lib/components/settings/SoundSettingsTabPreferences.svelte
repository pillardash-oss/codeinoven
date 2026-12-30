<script lang="ts">
  import { onDestroy } from 'svelte'
  import CioPlay from '@pdslng/cio-icon/CioPlay.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import CioStop from '@pdslng/cio-icon/CioStop.svelte'
  import SeekBar from '../ui/SeekBar.svelte'
  import { invoke } from '$lib/ipc.svelte'
  import EnumSelect from '$lib/components/ui/EnumSelect.svelte'
  import { speechSettingsStore as speech } from '$lib/stores/speech.svelte'
  import {
    TTS_CADENCE_MAX,
    TTS_CADENCE_MIN,
    TTS_CADENCE_STEP,
    TTS_SPEED_MAX,
    TTS_SPEED_MIN,
    TTS_SPEED_STEP,
    type SpeechSettings
  } from '../../../../lib/speech/types'
  import { ttsControlSupport } from '../../../../lib/speech/tts-controls'
  import Switch from '../ui/Switch.svelte'
  import VoiceShortcutInput from './VoiceShortcutInput.svelte'
  import { installedCapability, unloadItems, unloadOptions } from './sound-settings-helpers'

  interface Props {
    settings: SpeechSettings
    patch: (next: Partial<SpeechSettings>) => void
  }

  let { settings, patch }: Props = $props()

  const DEFAULT_SAMPLE_SENTENCE = 'Hello! This is how your spoken responses will sound.'
  let sampleSentence = $state(DEFAULT_SAMPLE_SENTENCE)
  let previewAudio = $state<HTMLAudioElement | null>(null)
  let previewUrl: string | null = null
  let previewState = $state<'idle' | 'preparing' | 'playing'>('idle')
  let previewError = $state('')

  function stopPreview(): void {
    previewAudio?.pause()
    previewAudio = null
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl)
      previewUrl = null
    }
    previewState = 'idle'
  }

  async function testVoice(): Promise<void> {
    if (previewState !== 'idle') {
      stopPreview()
      return
    }
    const model = activeTts
    const voiceId = selectedVoice
    const text = sampleSentence.trim()
    if (!model || !voiceId || !text) return
    previewError = ''
    previewState = 'preparing'
    let sessionId: string | null = null
    try {
      const prepared = await invoke(
        'speech:preparePlayback',
        `tts-sample-${Date.now()}`,
        text,
        false
      )
      if (!prepared.ok) throw new Error(prepared.error.message)
      sessionId = prepared.value.sessionId
      const synthesized = await invoke(
        'speech:synthesizePlaybackSegment',
        sessionId,
        0,
        model.runtime,
        model.artifactId,
        voiceId,
        settings.ttsSpeed,
        settings.ttsCadence
      )
      if (!synthesized.ok) throw new Error(synthesized.error.message)
      const url = URL.createObjectURL(new Blob([synthesized.value.audio], { type: 'audio/wav' }))
      previewUrl = url
      const audio = new Audio(url)
      previewAudio = audio
      audio.addEventListener(
        'ended',
        () => {
          if (previewAudio === audio) stopPreview()
        },
        { once: true }
      )
      audio.addEventListener(
        'error',
        () => {
          if (previewAudio !== audio) return
          previewError = 'The voice preview could not be played.'
          stopPreview()
        },
        { once: true }
      )
      await audio.play()
      if (previewAudio === audio) previewState = 'playing'
    } catch (cause) {
      if (sessionId) await invoke('speech:cancelPlayback', sessionId).catch(() => undefined)
      previewError = cause instanceof Error ? cause.message : String(cause)
      stopPreview()
    }
  }

  onDestroy(stopPreview)

  function patchCues(next: Partial<SpeechSettings['cues']>): void {
    patch({ cues: { ...settings.cues, ...next } })
  }

  const catalogArtifacts = $derived(speech.catalog?.artifacts ?? [])
  const activeTts = $derived.by(() => {
    const installed = (speech.capabilities?.installedArtifacts ?? []).filter(
      (item) => item.available
    )
    const isTts = (item: (typeof installed)[number]) =>
      installedCapability(item, catalogArtifacts) === 'tts'
    const chosen = settings.ttsArtifactId
      ? installed.find((item) => item.artifactId === settings.ttsArtifactId && isTts(item))
      : undefined
    const model = chosen ?? installed.find(isTts)
    if (!model) return null
    const artifact = catalogArtifacts.find((candidate) => candidate.id === model.artifactId)
    return { runtime: model.runtime, artifactId: model.artifactId, voices: artifact?.voices ?? [] }
  })
  const mlxEngineInstalled = $derived(
    Boolean(speech.mlxRuntime?.available || speech.mlxRuntime?.prepared)
  )
  const ttsSupport = $derived(
    ttsControlSupport(activeTts?.runtime, activeTts?.voices ?? [], mlxEngineInstalled)
  )
  const voiceOptions = $derived(
    (activeTts?.voices ?? []).map((id) => ({ id, label: voiceLabel(id) }))
  )
  const selectedVoice = $derived.by(() => {
    const voices = activeTts?.voices ?? []
    return settings.ttsVoiceId && voices.includes(settings.ttsVoiceId)
      ? settings.ttsVoiceId
      : (voices[0] ?? null)
  })

  function voiceLabel(id: string): string {
    return id.replaceAll('_', ' ')
  }

  function formatMultiplier(value: number): string {
    return `${value.toFixed(2)}×`
  }
</script>

<section id="settings-block-sound-cleanup" class="border bg-surface p-4">
  <h2
    class="mb-3 border-b border-border pb-2 text-[0.625rem] font-semibold tracking-wide text-dimmed uppercase"
  >
    Transcript cleanup
  </h2>
  <div class="space-y-4">
    <div class="flex items-center justify-between gap-4">
      <div>
        <p class="text-sm font-medium">Local cleanup</p>
        <p class="text-xs text-dimmed">
          The local instruct cleanup model applies punctuation and your learned style lessons.
          Everything stays on this device.
        </p>
      </div>
      <Switch
        checked={settings.localCleanupEnabled}
        onchange={(checked) => patch({ localCleanupEnabled: checked })}
        aria-label="Toggle local transcript cleanup"
      />
    </div>
    <div class="space-y-3 border bg-elevated/40 p-3">
      <p class="text-xs font-medium text-muted">Cleanup behavior</p>
      <div class="flex items-center justify-between gap-4">
        <p class="text-xs text-dimmed">
          Smart cleanup remove “um, uh” disfluencies and add punctuation
        </p>
        <Switch
          checked={settings.refinementFlags.smartCleanup}
          onchange={(checked) =>
            patch({
              refinementFlags: { ...settings.refinementFlags, smartCleanup: checked }
            })}
          aria-label="Toggle smart cleanup"
        />
      </div>
      <div class="flex items-center justify-between gap-4">
        <p class="text-xs text-dimmed">
          Self-correction drop “no wait / scratch that” retracts, keep final intent
        </p>
        <Switch
          checked={settings.refinementFlags.selfCorrection}
          onchange={(checked) =>
            patch({
              refinementFlags: { ...settings.refinementFlags, selfCorrection: checked }
            })}
          aria-label="Toggle self-correction removal"
        />
      </div>
      <div class="flex items-center justify-between gap-4">
        <p class="text-xs text-dimmed">
          Preserve technical keep code identifiers exact; “index dot tsx” → “index.tsx”
        </p>
        <Switch
          checked={settings.refinementFlags.preserveTechnical}
          onchange={(checked) =>
            patch({
              refinementFlags: { ...settings.refinementFlags, preserveTechnical: checked }
            })}
          aria-label="Toggle technical term preservation"
        />
      </div>
    </div>
    <div class="flex items-center justify-between gap-4">
      <div>
        <p class="text-sm font-medium">Remote cleanup</p>
        <p class="text-xs text-dimmed">
          Send transcript text and minimal context only. Audio never leaves the device.
        </p>
      </div>
      <Switch
        checked={settings.remoteCleanupEnabled}
        onchange={(checked) => patch({ remoteCleanupEnabled: checked })}
        aria-label="Toggle remote transcript cleanup"
      />
    </div>
    <EnumSelect
      options={[
        { id: 'conversation', label: 'Current conversation model' },
        { id: 'fixed', label: 'Selected fixed model' }
      ]}
      value={settings.remoteCleanupSelection}
      disabled={!settings.remoteCleanupEnabled}
      ariaLabel="Remote cleanup model source"
      title="Remote cleanup model source"
      placeholder="Choose a source"
      class="w-full"
      onChange={(id) => patch({ remoteCleanupSelection: id })}
    />
    {#if settings.remoteCleanupSelection === 'fixed'}
      <label class="block text-xs text-muted">
        Fixed model ID
        <input
          class="mt-1 w-full border bg-elevated px-2.5 py-2 text-xs outline-none focus:border-primary disabled:opacity-50"
          type="text"
          value={settings.remoteCleanupModelId ?? ''}
          disabled={!settings.remoteCleanupEnabled}
          placeholder="Model ID from the current harness"
          autocomplete="off"
          oninput={(event) =>
            patch({
              remoteCleanupModelId: event.currentTarget.value.trim() || undefined
            })}
        />
      </label>
    {/if}
  </div>
</section>

<section id="settings-block-sound-tts" class="border bg-surface p-4">
  <h2
    class="mb-3 border-b border-border pb-2 text-[0.625rem] font-semibold tracking-wide text-dimmed uppercase"
  >
    Spoken responses
  </h2>
  {#if !activeTts}
    <p class="text-xs text-dimmed">
      Install a text-to-speech model in the Models tab to adjust its voice, cadence, and speed.
    </p>
  {:else}
    <div class="space-y-3">
      {#if ttsSupport.voice}
        <label class="flex items-center justify-between gap-3 text-xs text-muted">
          Voice
          <div class="w-48 shrink-0">
            <EnumSelect
              options={voiceOptions}
              value={selectedVoice}
              ariaLabel="Text-to-speech voice"
              title="Text-to-speech voice"
              placeholder="Choose a voice"
              onChange={(id) => {
                stopPreview()
                patch({ ttsVoiceId: id })
              }}
            />
          </div>
        </label>
      {/if}
      {#if ttsSupport.speed}
        <label class="flex items-center justify-between gap-3 text-xs text-muted">
          <span class="flex items-center gap-2">
            Speed
            <span class="tabular-nums text-dimmed">{formatMultiplier(settings.ttsSpeed)}</span>
          </span>
          <SeekBar
            class="w-36"
            min={TTS_SPEED_MIN}
            max={TTS_SPEED_MAX}
            step={TTS_SPEED_STEP}
            value={settings.ttsSpeed}
            label="Speech speed"
            title="Speech speed"
            onInput={(speed) => {
              stopPreview()
              patch({ ttsSpeed: speed })
            }}
          />
        </label>
      {/if}
      {#if ttsSupport.cadence}
        <label class="flex items-center justify-between gap-3 text-xs text-muted">
          <span class="flex items-center gap-2">
            Cadence
            <span class="tabular-nums text-dimmed">{formatMultiplier(settings.ttsCadence)}</span>
          </span>
          <SeekBar
            class="w-36"
            min={TTS_CADENCE_MIN}
            max={TTS_CADENCE_MAX}
            step={TTS_CADENCE_STEP}
            value={settings.ttsCadence}
            label="Speech cadence"
            title="Pause length between sentences"
            onInput={(cadence) => {
              stopPreview()
              patch({ ttsCadence: cadence })
            }}
          />
        </label>
        <p class="text-[0.6875rem] text-dimmed">
          Cadence scales the pauses between sentences; speed changes how fast each sentence is
          spoken.
        </p>
      {/if}
      <div class="space-y-3 border-t border-border pt-3">
        <label class="block text-xs text-muted">
          Sample sentence
          <textarea
            class="mt-1 min-h-16 w-full resize-y border bg-elevated px-2.5 py-2 text-xs text-foreground outline-none focus:border-primary"
            rows="2"
            value={sampleSentence}
            aria-label="Sample sentence"
            spellcheck="false"
            oninput={(event) => {
              stopPreview()
              sampleSentence = event.currentTarget.value
            }}></textarea>
        </label>
        <div class="flex items-center justify-between gap-3">
          <p class="min-w-0 text-[0.6875rem] text-dimmed" role={previewError ? 'alert' : undefined}>
            {#if previewError}
              {previewError}
            {:else}
              Speaks the sample with the selected voice and speed.
            {/if}
          </p>
          <button
            type="button"
            class="flex shrink-0 items-center gap-1.5 bg-primary px-3 py-1.5 text-xs font-medium text-on-primary hover:opacity-90 disabled:opacity-50"
            data-preview-state={previewState}
            disabled={previewState === 'preparing' || !sampleSentence.trim()}
            title={previewState === 'playing'
              ? 'Stop the voice preview'
              : 'Test the selected voice'}
            aria-label={previewState === 'playing'
              ? 'Stop the voice preview'
              : 'Test the selected voice'}
            onclick={() => void testVoice()}
          >
            {#if previewState === 'preparing'}
              <CioSpinner size={12} class="animate-spin" aria-hidden="true" />
              Preparing…
            {:else if previewState === 'playing'}
              <CioStop size={12} aria-hidden="true" />
              Stop preview
            {:else}
              <CioPlay size={12} aria-hidden="true" />
              Test voice
            {/if}
          </button>
        </div>
      </div>
    </div>
  {/if}
</section>

<section id="settings-block-sound-voice-shortcut" class="border bg-surface p-4">
  <div class="flex items-center justify-between gap-4">
    <div class="min-w-0">
      <p class="text-sm font-medium">Voice recording shortcut</p>
      <p class="text-xs text-dimmed">
        Starts dictation in whichever input with a microphone is on view the chat composer, a
        selection comment, the temporary chat, or an open editor. Press the modifier three times to
        open free voice transcription anywhere in the app. While recording, Escape stops it.
      </p>
    </div>
    <VoiceShortcutInput
      value={settings.voiceRecordingShortcut}
      onchange={(shortcut) => patch({ voiceRecordingShortcut: shortcut })}
    />
  </div>
</section>

<section id="settings-block-sound-voice-recording" class="border bg-surface p-4">
  <div class="flex items-center justify-between gap-4">
    <div>
      <p class="text-sm font-medium">Enable voice recording</p>
      <p class="text-xs text-dimmed">
        When no local speech-to-text model is installed, dictation can send audio to an
        audio-capable conversation model. Audio never leaves this device unless you turn this on.
        Off by default.
      </p>
    </div>
    <Switch
      checked={settings.voiceRecordingEnabled}
      onchange={(checked) => patch({ voiceRecordingEnabled: checked })}
      aria-label="Toggle voice recording via the conversation model"
    />
  </div>
</section>

<section id="settings-block-sound-memory" class="border bg-surface p-4">
  <h2
    class="mb-3 border-b border-border pb-2 text-[0.625rem] font-semibold tracking-wide text-dimmed uppercase"
  >
    Model memory
  </h2>
  <div class="space-y-3">
    {#each unloadItems as item (item.key)}
      <label class="flex items-center justify-between gap-3 text-xs text-muted">
        {item.label}
        <div class="w-36 shrink-0">
          <EnumSelect
            options={unloadOptions.map((option) => ({ id: option.value, label: option.label }))}
            value={settings[item.key]}
            ariaLabel={`${item.label} unload delay`}
            title={`${item.label} unload delay`}
            placeholder="Choose a delay"
            onChange={(id) => patch({ [item.key]: id })}
          />
        </div>
      </label>
    {/each}
  </div>
</section>

<section id="settings-block-sound-cues" class="border bg-surface p-4">
  <h2
    class="mb-3 border-b border-border pb-2 text-[0.625rem] font-semibold tracking-wide text-dimmed uppercase"
  >
    Cues and playback
  </h2>
  <div class="grid gap-3 sm:grid-cols-2">
    <Switch
      checked={settings.cues.listeningStarted}
      onchange={(checked) => patchCues({ listeningStarted: checked })}
      label="Listening started"
      aria-label="Toggle listening-start cue"
    />
    <Switch
      checked={settings.cues.recordingStopped}
      onchange={(checked) => patchCues({ recordingStopped: checked })}
      label="Recording stopped"
      aria-label="Toggle recording-stop cue"
    />
    <Switch
      checked={settings.cues.transcriptReady}
      onchange={(checked) => patchCues({ transcriptReady: checked })}
      label="Transcript ready"
      aria-label="Toggle transcript-ready cue"
    />
    <Switch
      checked={settings.includeCodeBlocksInSpeech}
      onchange={(checked) => patch({ includeCodeBlocksInSpeech: checked })}
      label="Read code blocks"
      aria-label="Toggle code blocks in spoken responses"
    />
  </div>
  <label class="mt-4 flex items-center gap-3 text-xs text-muted">
    Cue volume
    <SeekBar
      class="w-32"
      min={0}
      max={1}
      step={0.05}
      value={settings.cues.volume}
      label="Speech cue volume"
      onInput={(volume) => patchCues({ volume })}
    />
  </label>
</section>
