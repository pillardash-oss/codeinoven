<script lang="ts">
  import CioAlertCircle from '@pdslng/cio-icon/CioAlertCircle.svelte'
  import CioMaximize from '@pdslng/cio-icon/CioMaximize.svelte'
  import CioPause from '@pdslng/cio-icon/CioPause.svelte'
  import CioPlay from '@pdslng/cio-icon/CioPlay.svelte'
  import CioSkipBack from '@pdslng/cio-icon/CioSkipBack.svelte'
  import CioSkipForward from '@pdslng/cio-icon/CioSkipForward.svelte'
  import CioVolume from '@pdslng/cio-icon/CioVolume.svelte'
  import CioVolumeX from '@pdslng/cio-icon/CioVolumeX.svelte'
  import type { Snippet } from 'svelte'
  import { onDestroy } from 'svelte'
  import { on } from 'svelte/events'
  import SeekBar from './SeekBar.svelte'
  import PlaybackRate from './PlaybackRate.svelte'
  import { SvelteMap } from 'svelte/reactivity'
  import {
    mediaPlayheadState,
    type MediaPlayheadCheckpoint
  } from '$lib/stores/media-playhead.svelte'
  import { playbackRateState } from '$lib/stores/playback-rate.svelte'
  import { preloadNearViewport } from './preload-near-viewport'
  import { ARROW_FRAME_STEP } from '$shared/video/frame-grid'

  /**
   * The shape of a picture this session has already measured, keyed by source.
   *
   * A video's own dimensions only arrive with its metadata, and until then the
   * element falls back to the browser's 300x150 box. Measured in the running app
   * while scrolling a long conversation, that fallback is what makes reaching a
   * recording feel like a stumble: the box grew from 150px to 360px at the
   * moment metadata landed, and the document shifted under the reader (three
   * layout shifts, 0.07 and 0.06 of the viewport, in the same frame). Reserving
   * the box at the ratio we already know keeps that frame still, and remembering
   * the ratio means the second visit to a video never has to guess.
   */
  const measuredRatios = new SvelteMap<string, number>()
  /** What an unmeasured video reserves: the shape nearly every recording has. */
  const FALLBACK_RATIO = 16 / 9
  /**
   * The tallest a picture taller than it is wide is drawn in the conversation.
   *
   * A portrait recording has no width to fill: filling the column would make it
   * taller than the window. It is capped at this height (in `rem`, so it follows
   * the reader's font size setting) and takes only the width that height needs.
   */
  const INLINE_MAX_HEIGHT_REM = 24

  /** The part of a painted-frame report this player reads. */
  interface PaintedFrame {
    /** The media time of the frame just presented, in seconds. */
    mediaTime: number
  }

  /** One square, icon-only control on the transport row. */
  const CONTROL_BUTTON =
    'flex size-7 shrink-0 items-center justify-center text-white/85 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-default disabled:text-white/35 disabled:hover:bg-transparent'

  /** The frame rates a recording is almost certainly one of. */
  const FRAME_RATES = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60]

  /**
   * The frame interval a measured one is within a percent of, or the measurement.
   *
   * The gap between two painted frames is what a callback measures, and it
   * jitters by a millisecond or two. Snapping it to the rate it is that close to
   * keeps stepping on the recording's own grid instead of drifting off it.
   */
  function snapFrameRate(measured: number): number {
    let best = measured
    let error = measured * 0.02
    for (const fps of FRAME_RATES) {
      const interval = 1 / fps
      const distance = Math.abs(interval - measured)
      if (distance < error) {
        error = distance
        best = interval
      }
    }
    return best
  }

  /**
   * The app's video player.
   *
   * A video is played by the app's own controls rather than by the browser's
   * media bar. The native bar belongs to the platform: it brings its own shape,
   * its own type, its own fullscreen control (which leaves the app for a bare
   * element fullscreen instead of opening the viewer) and, when the source cannot
   * be decoded, no statement of what went wrong. The player here is drawn from
   * the app's tokens and the shared seek track, so it reads as part of the
   * application in the conversation and in the fullscreen viewer alike, and a
   * source that fails says so and offers the retry.
   */
  interface Props {
    src: string
    /** The file's name, which names every control here. */
    label: string
    /**
     * The media's own url, when it is not the url the element loads.
     *
     * A local file is resolved to a streaming url part way through a mount, so
     * the element's source is not a stable name for the recording. The same
     * recording is drawn by two players (the conversation and the viewer), and
     * the frame one leaves for the other is filed under this key, which is the
     * url both of them know it by.
     */
    sourceKey?: string
    /**
     * Where playback starts, in seconds.
     *
     * The inline player hands over the frame it had reached, so opening the
     * video big resumes the recording instead of restarting it.
     */
    startAt?: number
    /**
     * Opens the file in the fullscreen surface, when the caller has one.
     *
     * It hands over the second the inline player had reached and whether it was
     * running at that moment. The picture in the conversation stays mounted behind
     * the fullscreen surface   the conversation is not unmounted while a viewer is
     * open   so a player that kept running here would play on, and its sound would
     * keep coming from a player nobody can see while the one on screen sat paused.
     * Reporting the state is what lets the surface that takes over continue the
     * recording instead of starting it again.
     */
    onExpand?: (startAt: number, playing: boolean) => void
    /**
     * Whether the picture starts running as soon as it has metadata.
     *
     * The fullscreen viewer adopts a recording that was already playing, so it
     * picks up both the frame and the fact that the user was watching it move.
     */
    autoPlay?: boolean
    /** Reports a source that cannot be played, with the element that failed. */
    onError?: (element: HTMLVideoElement) => void
    /** `fill` takes the whole viewer; `inline` is capped so a message stays readable. */
    fit?: 'inline' | 'fill'
    /**
     * Drawn over the picture, for a surface that answers the video rather than
     * only watching it: the artifact video's mark layer lands here.
     */
    overlay?: Snippet
    /**
     * Whether pressing the picture plays it.
     *
     * Off when an overlay owns the pointer, because a surface that draws on the
     * picture cannot also treat every press as play, and a mark layer inside a
     * play button is neither valid markup nor a working gesture.
     */
    interactive?: boolean
    /** The media element, so a caller can drive it (pause, seek) of its own accord. */
    onElement?: (element: HTMLVideoElement) => void
    /** The playhead, in seconds, on every update. */
    onTime?: (seconds: number) => void
    /** Metadata arrived: duration and intrinsic picture size are known. */
    onMetadata?: (element: HTMLVideoElement) => void
    /**
     * Whether the picture carries the centred play/pause mark.
     *
     * It is the player's own statement that this is a picture that plays, and it
     * is drawn in the conversation and in the viewer alike. A surface that has
     * armed a pen over the picture turns it off while the pen is in hand.
     */
    showCenterControl?: boolean
    /** Layout classes from the caller. */
    class?: string
  }

  let {
    src,
    label,
    sourceKey,
    startAt,
    onExpand,
    onError,
    fit = 'inline',
    overlay,
    interactive = true,
    onElement,
    onTime,
    onMetadata,
    showCenterControl = true,
    autoPlay = false,
    class: layout = ''
  }: Props = $props()

  let video = $state<HTMLVideoElement | null>(null)
  /** The player's own box, for telling a press in this picture from any other. */
  let figure: HTMLElement | undefined
  /**
   * The second this element should land on once it can seek.
   *
   * The element's metadata can arrive more than once, because a local file's
   * source is swapped to a streaming url mid-mount and because a read that failed
   * is repaired in place. Each of those reloads the element and resets its clock,
   * so a position applied only on the first `loadedmetadata` is lost on the
   * second, and the recording jumps back to where it was handed over. The value
   * here is the newest second this player knows about, so a reload restores the
   * reader's own place instead of the hand-over one.
   */
  let lastKnownSeconds: number | null = null
  /** Intrinsic width/height, as soon as this element's metadata reports it. */
  let measuredRatio = $state<number | null>(null)
  let playing = $state(false)
  let started = $state(false)
  let muted = $state(false)
  let currentTime = $state(0)
  let duration = $state(0)
  let failed = $state(false)
  let scrubbing = $state(false)
  let scrubValue = $state(0)
  /**
   * How long one frame of this recording lasts, in seconds.
   *
   * Media metadata carries no frame rate, so it starts at the rate nearly every
   * recording uses and is corrected from the frames the element reports painting
   * while it plays. It is the grid both a single step and the track's arrow keys
   * land on.
   */
  let frameDuration = $state(1 / 30)
  /** The newest frame the element reported painting, in seconds. */
  let paintedAt = -1
  /**
   * Whether a seek in progress is holding the sound down.
   *
   * Dragging the head or holding an arrow key runs the decoder through a stretch
   * of the recording, and the audio that comes with it is nothing but noise. The
   * sound is therefore kept off for the length of the gesture and let back in
   * once the head has settled, which is the moment the reader is listening again.
   */
  let seekSilent = $state(false)
  let seekSilenceTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * How long a seek holds the sound down after its last move.
   *
   * A held arrow repeats every few tens of milliseconds and a drag reports every
   * position it crosses, so the silence has to outlast the gap between two moves;
   * releasing it any sooner makes the audio stutter back in mid-scrub.
   */
  const SEEK_SILENCE_MS = 300

  /** The box the picture reserves, so metadata can land without moving it. */
  const ratio = $derived(measuredRatio ?? measuredRatios.get(src) ?? FALLBACK_RATIO)

  /**
   * The width an inline figure takes, at the recording's own shape.
   *
   * A recording wider than it is tall fills the conversation column, so no black
   * edge ever frames it. A recording taller than it is wide has no width to fill,
   * so it is capped at a readable height and takes only the width that height
   * needs, which is what makes it sit at the column's left edge as a picture
   * rather than float inside a band of black it does not fill.
   */
  const inlineFigureStyle = $derived.by(() => {
    if (fit === 'fill' || ratio >= 1) return undefined
    return `width: calc(${INLINE_MAX_HEIGHT_REM}rem * ${ratio}); max-width: 100%`
  })

  /**
   * The box the picture reserves.
   *
   * It is always the recording's own shape and never a clamped one: clamping the
   * height of an aspect-ratio box leaves a box of a different shape than the
   * picture it holds, and the leftover is exactly the black bar the reader sees.
   * The height is therefore whatever the width implies.
   */
  const inlineBoxStyle = $derived(
    fit === 'fill' ? undefined : `aspect-ratio: ${ratio}; width: 100%`
  )

  /** The recording this player is drawing, which both of its surfaces agree on. */
  const playheadKey = $derived(sourceKey ?? src)

  /**
   * The speed this recording runs at, read from the one record every player of it
   * shares, so the full screen surface continues at the speed set inline and both
   * of them move together when either one is changed.
   *
   * It is keyed by the source this element plays rather than by the handover key:
   * the surface that opens full screen is handed a reveal path alongside the source,
   * and the two players still play the same bytes.
   */
  const rate = $derived(playbackRateState.rateFor(src))

  /**
   * Leave this player's frame for the surface that draws the same recording.
   *
   * Only the fullscreen surface publishes. It is the one the reader is looking at
   * while the conversation's own player sits paused behind it, so its clock is
   * the authority for as long as it is open, and the player left behind takes the
   * frame up when that surface goes away.
   */
  function publishPlayhead(): void {
    if (fit !== 'fill') return
    const element = video
    if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return
    mediaPlayheadState.handBack(playheadKey, element.currentTime, !element.paused && !element.ended)
  }

  onDestroy(() => {
    clearTimeout(seekTimer)
    clearTimeout(seekSilenceTimer)
    publishPlayhead()
  })

  /**
   * Take up the frame the fullscreen surface was closed on.
   *
   * The checkpoint is applied once per record, so the reader's own presses stay
   * authoritative afterwards. Playback is only continued when this player was
   * already in use: a recording mounted for the first time and merely carrying an
   * old frame must not start playing in a conversation the reader is scrolling.
   */
  let adoptedCheckpoint: MediaPlayheadCheckpoint | null = null
  $effect(() => {
    if (fit === 'fill') return
    const checkpoint = mediaPlayheadState.checkpoint(playheadKey)
    const element = video
    const known = duration
    if (!checkpoint || !element || known <= 0 || adoptedCheckpoint === checkpoint) return
    adoptedCheckpoint = checkpoint
    const target = Math.min(checkpoint.seconds, Math.max(0, known - 0.05))
    // A whole second of drift is worth a seek; a frame or two is not, and the
    // element's own clock is the better authority when the two nearly agree.
    if (Math.abs(target - element.currentTime) > 1) {
      element.currentTime = target
      currentTime = target
      lastKnownSeconds = target
    }
    if (checkpoint.playing && started && element.paused) void element.play().catch(() => {})
  })

  /** `m:ss.cc`: hundredths, so moving one frame is visible in the readout. */
  function timecode(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00.00'
    const hundredths = Math.round(seconds * 100)
    const hours = Math.floor(hundredths / 360_000)
    const minutes = Math.floor((hundredths % 360_000) / 6000)
    const tail = ((hundredths % 6000) / 100).toFixed(2).padStart(5, '0')
    return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${tail}` : `${minutes}:${tail}`
  }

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
    const element = video
    if (!element || failed) return
    if (element.paused) {
      // Playback at the end of the recording starts again from the top: neither
      // browser nor platform agrees on whether play() rewinds a finished track.
      if (
        element.ended ||
        (Number.isFinite(element.duration) && element.currentTime >= element.duration)
      ) {
        element.currentTime = 0
        currentTime = 0
        lastKnownSeconds = 0
      }
      try {
        await element.play()
        playing = true
      } catch {
        // A refused play is not a silent no-op: the element's own error event
        // (or the next one) draws the failure state below.
        playing = false
      }
      return
    }
    element.pause()
    playing = false
  }

  function toggleMute(): void {
    muted = !muted
  }

  // The element's own mute flag is the reader's toggle or a seek in flight,
  // whichever is holding it down, so the two never fight over it.
  $effect(() => {
    const element = video
    if (!element) return
    element.muted = muted || seekSilent
  })

  // The rate belongs to the element, and a source that is reloaded in place is a
  // new element, so it is written wherever there is one to write it to.
  $effect(() => {
    const element = video
    if (!element) return
    element.playbackRate = rate
  })

  /** Hold the recording silent for the length of a seek. */
  function silenceForSeek(): void {
    seekSilent = true
    clearTimeout(seekSilenceTimer)
    seekSilenceTimer = setTimeout(() => {
      seekSilent = false
    }, SEEK_SILENCE_MS)
  }

  /** The head has settled: let the sound back in now rather than on the timer. */
  function resumeAfterSeek(): void {
    clearTimeout(seekSilenceTimer)
    seekSilent = false
  }

  /** The newest position a scrub has asked for, while a seek is still resolving. */
  let previewTarget: number | null = null
  let seekInFlight = false
  let seekTimer: ReturnType<typeof setTimeout> | undefined

  /**
   * Move the picture while the thumb is still down.
   *
   * A range input reports every position the pointer crosses, and assigning each
   * of them to `currentTime` while the previous one is still resolving makes the
   * decoder drop its work and start again: measured in the app's browser against
   * a 30fps recording, a drag across two seconds presented three frames that way,
   * so the picture sat still and jumped only when the pointer was released. One
   * seek at a time, each one taking the newest position reached, presented 31
   * frames for that same gesture, which is what makes a still frame reachable
   * without ever pressing play.
   */
  function previewSeek(value: number): void {
    silenceForSeek()
    scrubValue = value
    if (duration === 0) return
    previewTarget = value
    pumpPreview()
  }

  function pumpPreview(): void {
    if (seekInFlight || previewTarget === null) return
    const element = video
    if (!element) return
    const next = previewTarget
    previewTarget = null
    startSeek()
    element.currentTime = next
  }

  /**
   * Mark a seek as running, and release it if the element never reports it.
   *
   * A read that stalls never fires `seeked`, and a flag stuck on would end the
   * scrub there, so the bound is what keeps the newest position still applied.
   */
  function startSeek(): void {
    seekInFlight = true
    clearTimeout(seekTimer)
    seekTimer = setTimeout(() => {
      seekInFlight = false
      pumpPreview()
    }, 1_000)
  }

  /** The element finished the seek it was given: ask it for the next position. */
  function settleSeek(): void {
    seekInFlight = false
    clearTimeout(seekTimer)
    pumpPreview()
  }

  function seekTo(value: number): void {
    previewTarget = null
    const element = video
    if (!element) return
    startSeek()
    element.currentTime = value
    currentTime = value
  }

  /**
   * Land on the frame beside the one on screen, still.
   *
   * Stepping stops the recording first, because the point of the gesture is to
   * study a still. The element reports the newest frame it painted, and a forward
   * step that would land inside that same frame is pushed a hair past it: seeking
   * from a still that the decoder has already presented is otherwise the press
   * that appears to do nothing.
   */
  function stepFrame(direction: 1 | -1): void {
    const element = video
    if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return
    if (!element.paused) {
      element.pause()
      playing = false
    }
    started = true
    silenceForSeek()
    const step = frameDuration
    let next = element.currentTime + direction * step
    if (direction > 0 && paintedAt >= 0 && next <= paintedAt + step / 2) next = paintedAt + step
    const last = Math.max(0, element.duration - step / 2)
    seekTo(Math.min(last, Math.max(0, next)))
  }

  /**
   * The arrows scrub the picture, wherever inside the player the focus is.
   *
   * The track answers its own arrows, but a reader who has just clicked the picture
   * has the player's play control under the caret, not the track, and a press there
   * would otherwise do nothing at all. The picture is what the press is about, so it
   * is answered for the whole player: five frames a press, and the frame beside the
   * one on screen under Shift.
   */
  function stepKey(event: KeyboardEvent): void {
    if (event.defaultPrevented) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    const box = figure
    const focused = document.activeElement
    if (!box || !(focused instanceof Node) || !box.contains(focused)) return
    if (focused instanceof HTMLElement && focused.closest('textarea,select,[contenteditable]'))
      return
    event.preventDefault()
    event.stopPropagation()
    nudgeFrames((event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 1 : ARROW_FRAME_STEP))
  }

  /** Move the head by whole frames, as a step of the track would. */
  function nudgeFrames(frames: number): void {
    const element = video
    if (!element || !Number.isFinite(element.duration) || element.duration <= 0) return
    started = true
    silenceForSeek()
    const reach = frames * frameDuration
    const last = Math.max(0, element.duration - frameDuration / 2)
    seekTo(Math.min(last, Math.max(0, element.currentTime + reach)))
  }

  // Registered while the picture exists, and answered only by a press that lands
  // inside this player: a conversation holds several of them at once.
  $effect(() => {
    if (!video) return
    return on(window, 'keydown', stepKey, { capture: true })
  })

  // The element reports every frame it paints, which is the only place a
  // recording's frame rate can be read: a step that lands on exactly one frame,
  // and a track whose arrow keys move that same frame, both need it.
  $effect(() => {
    const element = video
    if (!element) return
    let handle = 0
    let stopped = false
    let previous = -1
    const observe = (_now: number, metadata: PaintedFrame): void => {
      if (stopped) return
      paintedAt = metadata.mediaTime
      if (previous >= 0 && !element.paused) {
        // A rate other than 1× runs more or less media time past each painted frame,
        // and the grid a step lands on is the recording's, not the player's: the gap
        // is read back at 1× before it is measured.
        const gap = (metadata.mediaTime - previous) / (element.playbackRate || 1)
        if (gap > 0.008 && gap < 0.06) {
          const measured = snapFrameRate(gap)
          if (Math.abs(measured - frameDuration) > 1e-4) frameDuration = measured
        }
      }
      previous = metadata.mediaTime
      handle = element.requestVideoFrameCallback(observe)
    }
    handle = element.requestVideoFrameCallback(observe)
    return () => {
      stopped = true
      if (handle !== 0) element.cancelVideoFrameCallback(handle)
    }
  })

  function retry(): void {
    failed = false
    playing = false
    started = false
    duration = 0
    currentTime = 0
    lastKnownSeconds = 0
    video?.load()
  }

  /**
   * Hand this picture over to the surface that is taking it.
   *
   * The element is stopped first, because the two players are mounted at once for
   * as long as the fullscreen surface is open: leaving this one running would play
   * the recording twice, once silently behind the viewer. Its frame and whether it
   * was running travel with the hand-off, so the viewer continues the recording
   * rather than restarting it at a still.
   */
  function handOver(): void {
    if (!onExpand) return
    const element = video
    const seconds = element ? element.currentTime : currentTime
    const wasPlaying = element !== null && !element.paused && !element.ended && !failed
    element?.pause()
    playing = false
    onExpand(seconds, wasPlaying)
  }
</script>

{#snippet picture()}
  <!-- The picture fetches its metadata when it comes into view rather than when
       the message mounts (see `preload-near-viewport`), and it is drawn inside a
       box reserved at its own shape, so the frame that measures it does not also
       move the document under the reader. -->
  <div
    class={['relative w-full overflow-hidden bg-black', fit === 'fill' && 'h-full']}
    style={inlineBoxStyle}
  >
    <video
      bind:this={video}
      class="block size-full object-contain"
      {src}
      playsinline
      preload="none"
      use:preloadNearViewport
      onloadedmetadata={(event) => {
        const element = event.currentTarget
        onElement?.(element)
        onMetadata?.(element)
        if (element.videoWidth > 0 && element.videoHeight > 0) {
          measuredRatio = element.videoWidth / element.videoHeight
          measuredRatios.set(src, measuredRatio)
        }
        duration = element.duration
        // The frame to land on: the second this player already knows (its own, on
        // a reload, or the hand-over one on the first metadata), so a source that
        // was repaired in place does not throw the reader back to where the
        // recording was opened.
        const resume = lastKnownSeconds ?? (startAt !== undefined && startAt > 0 ? startAt : null)
        if (resume !== null && resume > 0 && resume < element.duration) {
          element.currentTime = resume
          currentTime = resume
          onTime?.(resume)
        }
        lastKnownSeconds = resume
        if (autoPlay) void element.play().catch(() => {})
      }}
      ondurationchange={(event) => {
        const value = event.currentTarget.duration
        if (Number.isFinite(value)) duration = value
      }}
      ontimeupdate={(event) => {
        if (scrubbing) return
        currentTime = event.currentTarget.currentTime
        lastKnownSeconds = currentTime
        onTime?.(currentTime)
      }}
      onseeked={(event) => {
        settleSeek()
        if (scrubbing) return
        currentTime = event.currentTarget.currentTime
        lastKnownSeconds = currentTime
        onTime?.(currentTime)
      }}
      onplay={() => {
        playing = true
        started = true
      }}
      onpause={() => {
        playing = false
        // A pause is where the reader leaves the recording, so it is the frame the
        // conversation's own player takes up as soon as this surface closes.
        if (!scrubbing) publishPlayhead()
      }}
      onended={() => {
        playing = false
        currentTime = duration
        publishPlayhead()
      }}
      onerror={(event) => {
        seekInFlight = false
        clearTimeout(seekTimer)
        failed = true
        playing = false
        const element = event.currentTarget
        if (element instanceof HTMLVideoElement) onError?.(element)
      }}
    >
      <track kind="captions" />
    </video>
  </div>

  {#if overlay}
    {@render overlay()}
  {/if}

  {#if showCenterControl && !failed}
    <!-- The centre of the picture states the one thing a still frame cannot: that
         it plays. It is a play mark at rest, a pause mark while the picture runs
         and the pointer is over it, and it is drawn wherever the player is drawn:
         the conversation and the fullscreen viewer behave the same way. A picture
         whose pointer belongs to an overlay (the artifact mark layer) gets a real
         button here instead, so a press in the middle still plays it. -->
    {#if interactive}
      <span
        class={[
          'pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-150',
          playing ? 'opacity-0 group-hover/md-video:opacity-100' : 'opacity-100'
        ]}
        aria-hidden="true"
      >
        <span class="flex size-11 items-center justify-center bg-black/55 text-white shadow-lg">
          {#if playing}
            <CioPause size={18} />
          {:else}
            <CioPlay size={18} />
          {/if}
        </span>
      </span>
    {:else}
      <button
        type="button"
        class={[
          'absolute inset-0 flex items-center justify-center transition-opacity duration-150',
          playing
            ? 'opacity-0 focus-visible:opacity-100 group-hover/md-video:opacity-100'
            : 'opacity-100'
        ]}
        aria-label={playing ? `Pause ${label}` : `Play ${label}`}
        title={playing ? `Pause ${label}` : `Play ${label}`}
        onclick={() => void togglePlay()}
      >
        <span class="flex size-11 items-center justify-center bg-black/55 text-white shadow-lg">
          {#if playing}
            <CioPause size={18} />
          {:else}
            <CioPlay size={18} />
          {/if}
        </span>
      </button>
    {/if}
  {/if}
{/snippet}

<figure
  bind:this={figure}
  class={[
    'video-player group/md-video @container relative min-w-0 max-w-full self-start overflow-hidden bg-black',
    fit === 'fill' ? 'flex h-full w-full flex-col' : 'w-full',
    layout
  ]}
  style={inlineFigureStyle}
>
  <!-- The picture answers a press with play/pause and a double press with the big
       view, which is what every player does; the controls carry the same actions
       for keyboard and for anyone who does not think to press the picture. A
       surface with an overlay draws on the picture instead of playing it, so the
       picture is a plain box there and the overlay owns the pointer. -->
  {#if interactive}
    <button
      type="button"
      class="relative block min-h-0 w-full cursor-pointer"
      class:h-full={fit === 'fill'}
      aria-label={playing ? `Pause ${label}` : `Play ${label}`}
      title={playing ? `Pause ${label}` : `Play ${label}`}
      onclick={() => void togglePlay()}
      ondblclick={handOver}
    >
      {@render picture()}
    </button>
  {:else}
    <div class="relative block min-h-0 w-full" class:h-full={fit === 'fill'}>
      {@render picture()}
    </div>
  {/if}

  {#if failed}
    <div class="flex items-center gap-2 border-t border-border bg-surface px-2 py-1.5" role="alert">
      <CioAlertCircle size={12} class="shrink-0 text-danger" aria-hidden="true" />
      <span class="min-w-0 truncate text-[0.75rem] font-medium text-danger">
        This video could not be played
      </span>
      <button
        type="button"
        class="ml-auto shrink-0 px-1.5 py-0.5 text-[0.6875rem] font-medium text-muted transition-colors hover:bg-elevated hover:text-foreground"
        aria-label="Try playing {label} again"
        title="Try playing {label} again"
        onclick={retry}
      >
        Try again
      </button>
    </div>
  {:else}
    <!-- The control row rides on the picture. It is out of the way while the
         video plays over it, appears on hover or focus, and stays put whenever
         the video is not playing, because that is when the reader is looking
         for a control. -->
    <div
      class={[
        'video-controls absolute inset-x-0 bottom-0 bg-black/70 px-2 py-1.5 transition-opacity duration-150',
        playing && started
          ? 'opacity-0 focus-within:opacity-100 group-hover/md-video:opacity-100'
          : 'opacity-100'
      ]}
      role="group"
      aria-label="{label} playback controls"
    >
      <div class="video-transport">
        <button
          type="button"
          class={CONTROL_BUTTON}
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

        <!-- One frame at a time, in both directions: the recording can be studied
             still, without playing it, which is what a scrub track alone does not
             give. -->
        <button
          type="button"
          class={CONTROL_BUTTON}
          disabled={duration === 0}
          aria-label="Previous frame of {label}"
          title="Previous frame of {label}"
          onclick={() => stepFrame(-1)}
        >
          <CioSkipBack size={13} aria-hidden="true" />
        </button>

        <button
          type="button"
          class={CONTROL_BUTTON}
          disabled={duration === 0}
          aria-label="Next frame of {label}"
          title="Next frame of {label}"
          onclick={() => stepFrame(1)}
        >
          <CioSkipForward size={13} aria-hidden="true" />
        </button>
      </div>

      <div class="video-timeline">
        <span class="shrink-0 font-mono text-[0.6875rem] tabular-nums text-white/85">
          {timecode(scrubbing ? scrubValue : currentTime)}
        </span>

        <SeekBar
          class="block min-w-0 flex-1"
          value={scrubbing ? scrubValue : currentTime}
          min={0}
          max={Math.max(duration, 0.1)}
          step={frameDuration}
          arrowStep={frameDuration * ARROW_FRAME_STEP}
          fineStep={frameDuration}
          label="Seek {label}"
          disabled={duration === 0}
          onScrubStart={(value) => {
            scrubbing = true
            scrubValue = value
            silenceForSeek()
          }}
          onScrubEnd={() => {
            scrubbing = false
            resumeAfterSeek()
          }}
          onInput={previewSeek}
          onKeyStep={silenceForSeek}
          onCommit={() => {
            // The release is the one signal a missed pointerup cannot swallow:
            // settling here is what returns the readout to the element's own clock.
            const dragged = scrubbing
            scrubbing = false
            seekTo(scrubValue)
            // A keyboard step commits too, and it must keep the silence its next
            // press is about to ask for; only a released drag resumes the sound.
            if (dragged) resumeAfterSeek()
          }}
        />

        <span class="shrink-0 font-mono text-[0.6875rem] tabular-nums text-white/70">
          {clock(duration)}
        </span>
      </div>

      <div class="video-options">
        <!-- The speed sits beside the sound, which is the pair a reader reaches for
             once the picture is already playing. -->
        <PlaybackRate
          {label}
          {rate}
          onRate={(next) => playbackRateState.setRate(src, next)}
          class="text-white/85 hover:bg-white/10 hover:text-white"
        />

        <button
          type="button"
          class={CONTROL_BUTTON}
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
            class={CONTROL_BUTTON}
            aria-label="Open {label} full screen"
            title="Open {label} full screen"
            onclick={handOver}
          >
            <CioMaximize size={13} aria-hidden="true" />
          </button>
        {/if}
      </div>
    </div>
  {/if}
</figure>

<style>
  .video-controls {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .video-transport,
  .video-timeline,
  .video-options {
    display: contents;
  }

  /* A narrow inline recording (a portrait cut in the conversation) has no room
     for the whole row: the fixed transport and settings pushed the seek track
     down to nothing and the controls spilled past the picture. The track gets
     its own full-width row and the buttons share the row below it, so every
     control stays visible and inside the figure. */
  @container (max-width: 420px) {
    .video-controls {
      flex-wrap: wrap;
      gap: 0.25rem 0.375rem;
      padding: 0.375rem 0.5rem;
    }
    .video-transport,
    .video-timeline,
    .video-options {
      display: flex;
      align-items: center;
    }
    .video-transport {
      gap: 0;
    }
    .video-timeline {
      order: -1;
      flex: 1 1 100%;
      min-width: 0;
      gap: 0.5rem;
    }
    .video-options {
      margin-left: auto;
      gap: 0;
    }
    .video-controls :global(button) {
      width: 1.5rem;
      height: 1.5rem;
    }
  }
</style>
