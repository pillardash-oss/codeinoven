<script lang="ts">
  import type { Attachment } from 'svelte/attachments'
  import CioAlertCircle from '@pdslng/cio-icon/CioAlertCircle.svelte'
  import CioMaximize from '@pdslng/cio-icon/CioMaximize.svelte'
  import CioPause from '@pdslng/cio-icon/CioPause.svelte'
  import CioPlay from '@pdslng/cio-icon/CioPlay.svelte'
  import CioVolume from '@pdslng/cio-icon/CioVolume.svelte'
  import CioVolumeX from '@pdslng/cio-icon/CioVolumeX.svelte'
  import SeekBar from './SeekBar.svelte'
  import PlaybackRate from './PlaybackRate.svelte'
  import { playbackRateState } from '$lib/stores/playback-rate.svelte'
  import { preloadNearViewport } from './preload-near-viewport'

  /**
   * The app's audio player.
   *
   * A file in a conversation or in the fullsize viewer is played by the app's own
   * controls rather than by the browser's audio element: the native player is a
   * platform widget with its own shape, its own type and its own idea of a
   * playhead, and it is the one surface in the app that no token can reach. This
   * one is a row of the app's own controls on the app's own surface, built from
   * the shared seek track, so it reads as part of the application in both places
   * it appears.
   */
  interface Props {
    /** The media source. */
    src: string
    /** The file's name, which names every control here. */
    label: string
    /**
     * Opens the file in the fullscreen surface, when the caller has one.
     *
     * The control sits in the player's own row of controls: the player is the
     * app's own surface, so the action belongs beside play and mute rather than
     * appearing over the content on hover.
     */
    onExpand?: () => void
    /** Reports a source that cannot be decoded, with the element that failed. */
    onError?: (element: HTMLAudioElement) => void
    /**
     * The media element, as soon as it exists.
     *
     * The player owns the controls, so a caller that has to coordinate playback
     * (the recording history holds the app's single-playback rule) listens to the
     * element rather than drawing a player of its own beside this one.
     */
    onElement?: (element: HTMLAudioElement) => void
    /** The playhead, reported whenever the element's current time changes. */
    onTime?: (seconds: number) => void
    /** The recording length, reported as soon as metadata gives one. */
    onDuration?: (seconds: number) => void
    /** How eagerly the element fetches its media. Annotation timelines need metadata. */
    preload?: 'none' | 'metadata' | 'auto'
    /** Layout classes from the caller: a column width, or a centered card. */
    class?: string
  }

  let {
    src,
    label,
    onExpand,
    onError,
    onElement,
    onTime,
    onDuration,
    preload = 'none',
    class: layout = ''
  }: Props = $props()

  let audio = $state<HTMLAudioElement | null>(null)
  let playing = $state(false)
  let muted = $state(false)
  let currentTime = $state(0)
  let duration = $state(0)
  let failed = $state(false)
  let scrubbing = $state(false)
  let scrubValue = $state(0)
  /**
   * The speed this track runs at, read from the one record every player of this
   * source shares, so the full screen surface continues at the speed set inline and
   * both of them move together when either one is changed.
   */
  const rate = $derived(playbackRateState.rateFor(src))

  // The rate belongs to the element, and a source that is reloaded in place is a
  // new element, so it is written wherever there is one to write it to.
  $effect(() => {
    const element = audio
    if (!element) return
    element.playbackRate = rate
  })

  /** `m:ss`, or `h:mm:ss` once a recording runs past an hour. */
  function clock(seconds: number): string {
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

  async function togglePlay(): Promise<void> {
    const element = audio
    if (!element) return
    if (element.paused) {
      // Playback at the end of the recording starts again from the top: neither
      // browser nor platform agrees on whether play() rewinds a finished track.
      if (
        element.ended ||
        (Number.isFinite(element.duration) && element.currentTime >= element.duration)
      ) {
        element.currentTime = 0
        currentTime = 0
      }
      try {
        await element.play()
        playing = true
      } catch {
        // A refused play (no decodable stream, or a policy refusal) is reported
        // through the element's own error event; the button simply stays idle.
        playing = false
      }
      return
    }
    element.pause()
    playing = false
  }

  function toggleMute(): void {
    const element = audio
    if (!element) return
    element.muted = !element.muted
    muted = element.muted
  }

  function seekTo(value: number): void {
    const element = audio
    if (!element) return
    element.currentTime = value
    currentTime = value
    onTime?.(value)
  }

  function resetPlayback(): void {
    playing = false
    currentTime = 0
    duration = 0
    failed = false
    scrubbing = false
    scrubValue = 0
    onTime?.(0)
    onDuration?.(0)
  }

  /**
   * Hand this track over to the fullscreen surface.
   *
   * The inline player stays mounted behind that surface, so a track left running
   * here would be heard from a player nobody can see while the one on screen sat at
   * its start.
   */
  function handOver(): void {
    audio?.pause()
    onExpand?.()
  }

  /**
   * Hand the element to the caller once, when it mounts.
   *
   * The attachment has to keep one identity: an inline attachment is rebuilt on
   * every render of this component, and re-running the hand-over on each update
   * makes a caller that mirrors the element into its own state re-render us back
   * into the same pass forever.
   */
  const attachAudio: Attachment<HTMLAudioElement> = (element) => {
    audio = element
    onElement?.(element)
    return () => {
      audio = null
    }
  }
</script>

<div
  class={['flex min-w-0 items-center gap-2 border border-border bg-surface px-2 py-1.5', layout]}
  use:preloadNearViewport={{ media: () => audio }}
>
  <audio
    {@attach attachAudio}
    class="hidden"
    {src}
    {preload}
    onloadedmetadata={(event) => {
      duration = event.currentTarget.duration
      onDuration?.(duration)
    }}
    ondurationchange={(event) => {
      const value = event.currentTarget.duration
      if (Number.isFinite(value)) {
        duration = value
        onDuration?.(value)
      }
    }}
    ontimeupdate={(event) => {
      if (scrubbing) return
      currentTime = event.currentTarget.currentTime
      onTime?.(currentTime)
    }}
    onplay={() => (playing = true)}
    onpause={() => (playing = false)}
    onended={() => {
      playing = false
      currentTime = duration
      onTime?.(duration)
    }}
    onerror={(event) => {
      failed = true
      playing = false
      const element = event.currentTarget
      if (element instanceof HTMLAudioElement) onError?.(element)
    }}
  ></audio>

  {#if failed}
    <p class="flex min-w-0 items-center gap-1.5 text-[0.75rem] font-medium text-danger">
      <CioAlertCircle size={12} aria-hidden="true" />
      <span class="truncate">This audio file could not be loaded</span>
    </p>
    <button
      type="button"
      class="ml-auto shrink-0 px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted transition-colors hover:bg-elevated hover:text-foreground"
      aria-label="Try playing {label} again"
      title="Try playing {label} again"
      onclick={() => {
        resetPlayback()
        audio?.load()
      }}
    >
      Try again
    </button>
  {:else}
    <button
      type="button"
      class="flex size-7 shrink-0 items-center justify-center text-foreground transition-colors hover:bg-elevated"
      aria-label={playing ? `Pause ${label}` : `Play ${label}`}
      title={playing ? `Pause ${label}` : `Play ${label}`}
      onclick={() => void togglePlay()}
    >
      {#if playing}
        <CioPause size={13} aria-hidden="true" />
      {:else}
        <CioPlay size={13} aria-hidden="true" />
      {/if}
    </button>

    <span class="shrink-0 font-mono text-[0.6875rem] tabular-nums text-muted">
      {clock(scrubbing ? scrubValue : currentTime)}
    </span>

    <SeekBar
      class="block min-w-0 flex-1"
      value={scrubbing ? scrubValue : currentTime}
      min={0}
      max={Math.max(duration, 0.1)}
      step={0.1}
      label="Seek {label}"
      disabled={duration === 0}
      onScrubStart={(value) => {
        scrubbing = true
        scrubValue = value
      }}
      onScrubEnd={() => {
        scrubbing = false
      }}
      onInput={(value) => (scrubValue = value)}
      onCommit={() => {
        scrubbing = false
        seekTo(scrubValue)
      }}
    />

    <span class="shrink-0 font-mono text-[0.6875rem] tabular-nums text-dimmed">
      {clock(duration)}
    </span>

    <PlaybackRate
      {label}
      {rate}
      onRate={(next) => playbackRateState.setRate(src, next)}
      disabled={duration === 0}
      class="text-dimmed hover:bg-elevated hover:text-foreground"
    />

    <button
      type="button"
      class="flex size-7 shrink-0 items-center justify-center text-dimmed transition-colors hover:bg-elevated hover:text-foreground"
      aria-label={muted ? `Unmute ${label}` : `Mute ${label}`}
      title={muted ? `Unmute ${label}` : `Mute ${label}`}
      aria-pressed={muted}
      onclick={toggleMute}
    >
      {#if muted}
        <CioVolumeX size={13} aria-hidden="true" />
      {:else}
        <CioVolume size={13} aria-hidden="true" />
      {/if}
    </button>

    {#if onExpand}
      <button
        type="button"
        class="flex size-7 shrink-0 items-center justify-center text-dimmed transition-colors hover:bg-elevated hover:text-foreground"
        aria-label="Open {label} full screen"
        title="Open {label} full screen"
        onclick={handOver}
      >
        <CioMaximize size={13} aria-hidden="true" />
      </button>
    {/if}
  {/if}
</div>
