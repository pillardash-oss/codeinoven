import { invoke } from '$lib/ipc.svelte'
import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
import {
  isEscapeClaimed,
  isInlineEscapeClaimed,
  ownsEscapeForRecording
} from '$lib/stores/page-surface.svelte'
import { workspaceState } from '$lib/stores/workspace.svelte'
import { rendererRecovery } from '$lib/stores/renderer-recovery.svelte'
import { commitDraftStateNow, scheduleDraftCommit } from '$lib/stores/draft-activity.svelte'
import { reportErrorWithDetails } from '$lib/stores/app-errors.svelte'
import { toast } from 'svelte-sonner'
import { deliverTranscriptHeadless, voiceScopeTarget } from './voice-send'
import { logRendererError } from '../system/renderer-logger'
import type {
  SpeechDictationSpan,
  SpeechPlaybackState,
  SpeechRecordingAttempt,
  SpeechScope
} from '../../../lib/speech/types'
import { DEFAULT_SPEECH_SETTINGS } from '../../../lib/speech/types'
import type {
  SpeechEditorApplyResult,
  SpeechEditorSnapshot,
  SpeechEditorTarget
} from './editor-target'
import {
  CAPTURE_START_TIMEOUT_MS,
  CAPTURE_STOP_TIMEOUT_MS,
  CAPTURE_TIMESLICE_MS,
  CAPTURE_UPLOAD_DRAIN_TIMEOUT_MS,
  PAUSE_UPLOAD_DEPTH,
  SHORT_CAPTURE_WARNING_MS,
  errorMessage,
  formatSpeechDuration,
  recordingToastMessage,
  selectedMimeType,
  type RecordingFailurePhase
} from './speech-controller-capture'
import {
  selectAsrArtifact,
  transcribeCapture,
  type SpeechArtifactSelection
} from './speech-controller-artifacts'
import { endSpeechCues, playSpeechCue, prepareSpeechCues } from './speech-controller-cues'
import { SpeechPlaybackEngine } from './speech-controller-playback.svelte'
import {
  nextVoiceSendLevel,
  selectVoiceSendCandidate,
  stageForLevel
} from './speech-controller-voice-send'
import type {
  ActiveCapture,
  RendererSpeechState,
  SpeechPendingDelivery,
  VoiceSendIntent,
  VoiceSendStage,
  VoiceTranscriptionRecord
} from './speech-controller-types'

export type { RendererSpeechState, VoiceSendStage } from './speech-controller-types'

/**
 * Most waiting transcripts to hold at once.
 *
 * The cap only exists so a long session of abandoned fields cannot pin an
 * unbounded number of strings: the oldest wait is dropped first, and the
 * transcript is always on the clipboard as well.
 */
const MAX_PENDING_DELIVERIES = 12

/**
 * How long after an Escape press a second one still belongs to the same
 * gesture.
 *
 * One press ends the recording and starts its transcript; two presses inside
 * this window throw the dictation away instead. Long enough for a comfortable
 * double press, short enough that a later Escape keeps its normal meaning.
 */
const CANCEL_DOUBLE_PRESS_MS = 500

/** One transcript held for a field that was not on screen when it landed. */
interface PendingDeliveryRecord {
  transcript: string
  attemptId: string
  scope: SpeechScope
}

class SpeechController {
  state = $state<RendererSpeechState>({ state: 'idle' })

  /**
   * Read-aloud state lives in its own engine; every public playback member
   * below delegates to it so the capture machine here stays independent.
   */
  private readonly playbackEngine = new SpeechPlaybackEngine({
    getSound: () => this.sound,
    loadSettings: () => this.loadSettings(),
    stopRecordingIfNeeded: async () => {
      // TTS and the recorder cannot run together; whoever started last wins.
      if (this.state.state === 'recording') await this.stop()
    },
    claimThreadSlot: (scope) => this.claimThreadSlot(scope)
  })

  get playback(): SpeechPlaybackState {
    return this.playbackEngine.playback
  }

  get activeSegments() {
    return this.playbackEngine.segments
  }

  /** Read-along border visibility: playing, or paused within the linger window. */
  get readingOverlayActive(): boolean {
    return this.playbackEngine.readAlong
  }

  /** Seek slider visibility mirrors the read-along overlay (same linger timer). */
  get seekControlsActive(): boolean {
    return this.playbackEngine.seekControlsActive
  }

  /** Index of the line to highlight while the overlay is up; -1 hides it. */
  get visibleSegmentIndex(): number {
    return this.playbackEngine.visibleSegmentIndex
  }

  get elapsedPlaybackSeconds(): number {
    return this.playbackEngine.elapsedPlaybackSeconds
  }

  get knownPlaybackDurationSeconds(): number {
    return this.playbackEngine.knownPlaybackDurationSeconds
  }

  /**
   * Fraction (0..1) of the active block already spoken, for word-level
   * read-along highlighting.
   */
  get activeSegmentProgress(): number {
    return this.playbackEngine.activeSegmentProgress
  }

  /** Estimated duration of the entire readable block; the slider's full range. */
  get estimatedTotalDurationSeconds(): number {
    return this.playbackEngine.estimatedTotalDurationSeconds
  }

  /** Seconds of audio already generated (filled part of the seek track). */
  get generatedFrontierSeconds(): number {
    return this.playbackEngine.generatedFrontierSeconds
  }

  private active: ActiveCapture | null = null
  /** Scope captured when `start()` begins so the capture is attributable to
   *  its thread even before permission resolves (no ActiveCapture yet). */
  private captureScope: SpeechScope | null = null
  /**
   * Cancels the start currently opening the microphone. The mic can take an
   * unbounded time to open (a wedged device, a stalled permission prompt), and
   * while it does there is no `ActiveCapture` for `stop()` to finish, so this
   * is the only handle that lets a stop or Escape interrupt the attempt.
   */
  private startToken: AbortController | null = null
  private elapsedTimer: ReturnType<typeof setInterval> | null = null
  private preloadTimer: ReturnType<typeof setTimeout> | null = null
  private preloadFired = false
  /** In-flight background transcription jobs, keyed by attempt id. */
  private readonly transcriptions = new Map<string, Promise<void>>()
  /**
   * Detached transcriptions whose transcript has not landed yet, with the
   * editor and thread they belong to. Rows, mic buttons and the armed-send
   * shortcut read this to know which dictation is still in flight.
   *
   * Entries are removed by attempt id, never by object identity, which is
   * unreliable here: Svelte 5 deep-proxies $state array elements, so a raw
   * scope object never matches its proxied copy and an identity filter would
   * keep the entry forever.
   */
  private transcribing = $state<VoiceTranscriptionRecord[]>([])
  /** Dictations the user armed to deliver themselves (see `armVoiceSend`). */
  private voiceSends = $state<VoiceSendIntent[]>([])
  private readonly spans = new Map<string, SpeechDictationSpan[]>()
  /**
   * Transcripts still waiting for the field they were recorded for.
   *
   * A dictation whose editor was destroyed before the transcript landed, and
   * whose target has no stored value to mirror into, is held here by target id.
   * The field asks for it the moment it mounts again, so leaving a view while
   * the model is still transcribing cannot lose the recording: the text lands
   * in the field it belongs to as soon as that field is back on screen.
   */
  private readonly pendingDeliveries = new Map<string, PendingDeliveryRecord>()
  private stopPromise: Promise<void> | null = null
  /** When Escape last ended a recording, so the press after it can cancel. */
  private lastEscapeAt = 0
  /**
   * The dictation the last stop started, while it is still in flight. It is
   * what a double press throws away: the attempt and the thread it belongs to,
   * so the cancel is gated exactly like the stop that produced it.
   */
  private lastStopped: { attemptId: string; targetId: string; scope: SpeechScope } | null = null
  /**
   * Attempts the user cancelled outright. The controller checks this where a
   * transcript would otherwise land, so a transcript the model produced anyway
   * is dropped instead of inserted, sent, or written to the clipboard.
   */
  private readonly cancelledAttempts = new Set<string>()
  private sound = structuredClone(DEFAULT_SPEECH_SETTINGS)
  /** Whether `sound` has been loaded from config at least once. Until then a
   *  `start()` still pays one `config:get`; afterwards the mirror below keeps
   *  it fresh without any disk round trip on the recording hot path. */
  private soundReady = false
  /**
   * Wall-clock time the speech action currently occupying a thread row's single
   * indicator slot began, and the thread it belongs to. Rows arbitrate that slot
   * across speech and computer use by "last action wins", and this controller is
   * the only place that knows when a speech action started. Claimed at each
   * start point (mic opens, mic closes into transcription, playback begins).
   * A stale claim is harmless: rows only read it while one of the
   * `is*Thread` flags is true for that thread.
   */
  private slotClaim = $state<{ threadId: string; at: number } | null>(null)

  constructor() {
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this.handleGlobalKeydown, true)
      window.addEventListener('cio:soundChanged', this.handleSoundChanged)
      // The cue output used to be opened here, which held an audio output
      // stream for the whole process lifetime even when speech was never used.
      // It is opened per session in `start()` now, before the microphone comes
      // up, and released once that session ends (see the cue module).
      void this.loadSettings()
    }
  }

  private readonly handleSoundChanged = (event: Event): void => {
    const detail = (event as CustomEvent<unknown>).detail
    if (!detail || typeof detail !== 'object') return
    // The event carries the app's live sound settings, which are `$state`, and a
    // state proxy (or any object holding one) cannot be structured-cloned: doing
    // that raised an uncaught DataCloneError here and left this mirror on the
    // old settings for every change. Snapshot it into plain data first   that is
    // exactly what `$state.snapshot` is for   then take the private copy.
    this.sound = structuredClone($state.snapshot(detail as typeof this.sound))
    this.soundReady = true
  }

  private readonly handleGlobalKeydown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return
    if (event.key === 'Escape') {
      // A key held down repeats every few milliseconds, and a repeat is never a
      // second press: holding Escape must stop the recording, not cancel it.
      if (event.repeat) return
      const meaning = this.escapeMeaning()
      if (meaning === 'none') return
      event.preventDefault()
      event.stopPropagation()
      if (meaning === 'cancel') void this.cancel()
      else void this.stop()
      return
    }
    if (!this.isVoiceSendShortcut(event)) return
    // A surface above the thread owns the keyboard (a modal, a sheet, a palette,
    // or a full-page Settings/Scope view): its own chord meaning must win, the
    // same way Escape there never reaches the recording behind it.
    if (isEscapeClaimed(event)) return
    if (!this.voiceSendCandidate()) return
    event.preventDefault()
    event.stopPropagation()
    this.armVoiceSend()
  }

  /** Cmd/Ctrl+Shift+Enter, the send chord, re-aimed at a dictation in flight. */
  private isVoiceSendShortcut(event: KeyboardEvent): boolean {
    return (
      event.key === 'Enter' && event.shiftKey && (event.metaKey || event.ctrlKey) && !event.repeat
    )
  }

  /**
   * What an Escape press means right now.
   *
   * One press ends the recording it belongs to and its transcript follows. A
   * second press inside the same gesture throws that dictation away instead: it
   * is never transcribed, never inserted, never sent, and its audio is deleted.
   */
  private escapeMeaning(): 'stop' | 'cancel' | 'none' {
    const now = performance.now()
    const doublePress = now - this.lastEscapeAt <= CANCEL_DOUBLE_PRESS_MS
    if (this.state.state === 'recording') {
      if (!this.escapeStopsRecording()) return 'none'
      // Only a press that reaches a recording counts towards the gesture, so an
      // Escape that closed a modal a moment ago can never turn the next one into
      // a cancel.
      this.lastEscapeAt = now
      // Two presses while the microphone is still open cancel the take itself.
      return doublePress ? 'cancel' : 'stop'
    }
    if (!doublePress) return 'none'
    const stopped = this.lastStopped
    if (!stopped) return 'none'
    // Only a dictation that is still being produced can be thrown away: once
    // its transcript has settled there is nothing left to cancel.
    if (!this.transcribing.some((entry) => entry.attemptId === stopped.attemptId)) return 'none'
    if (!this.escapeReachesScope(stopped.scope, stopped.targetId)) return 'none'
    this.lastEscapeAt = now
    return 'cancel'
  }

  /**
   * Escape may end a recording only while the user is viewing the surface that
   * is recording. A thread-scoped capture keeps running when the user navigates
   * to another thread, so Escape pressed there must keep its normal meaning
   * (stop that thread's run, close an overlay) instead of killing a recording
   * happening elsewhere, the user returns to the recording thread to stop it.
   * Recordings without a thread (global overlays like the switcher) stay
   * Escapable from anywhere because their owning surface remains on screen.
   */
  private escapeStopsRecording(): boolean {
    const active = this.active
    if (!active) return false
    return this.escapeReachesScope(active.scope, active.target.id)
  }

  /** The surface gate above, for the scope of the recording or dictation. */
  private escapeReachesScope(scope: SpeechScope, targetId: string): boolean {
    // A surface above the recording owns Escape, a full-page surface (a
    // Settings page or the Scope view) covering the shell, or an open modal or
    // palette (spotlight). Escape there closes the surface on top and must
    // never kill a recording happening underneath. The exception is the surface
    // that hosts the recording itself, a dockable panel or full screen surface
    // with its own microphone: there Escape stops the microphone, because that
    // is what the key means while a take is running.
    if (isEscapeClaimed() && !ownsEscapeForRecording(targetId)) return false
    // A tag is being named, not a recording ended: the composer's `@` menu
    // closes on Escape and this listener runs before it (capture phase), so
    // without this the menu would swallow the key and the dictation behind it
    // would stop anyway.
    if (isInlineEscapeClaimed()) return false
    if (scope.kind === 'global' || scope.threadId === undefined) return true
    // Temporary side chats render a synthetic thread that is never the
    // selected workspace thread, they live in the context sidebar. When a
    // temporary chat is the active sidebar tab, the user "is on" that chat,
    // so Escape must reach its own recording. A recording belonging to any
    // other thread must not be gated by the sidebar tab; it falls through to
    // the viewed-thread check below.
    const sidebarTab = contextSidebarState.activeTab
    if (sidebarTab?.kind === 'temporary-chat') {
      if (sidebarTab.temporaryChatId === scope.threadId) {
        return scope.kind !== 'project' || sidebarTab.projectId === scope.projectId
      }
    }
    // A browser tab's assistant chat is a real thread the workspace is not
    // showing, and its rail tab is the surface the recording belongs to: a
    // recording started there answers Escape like any other conversation's.
    if (sidebarTab?.kind === 'browser-agent') {
      if (sidebarTab.threadId === scope.threadId) {
        return scope.kind !== 'project' || sidebarTab.projectId === scope.projectId
      }
    }
    const viewed = workspaceState.selectedThread
    if (!viewed || viewed.id !== scope.threadId) return false
    if (scope.kind === 'project') return viewed.projectId === scope.projectId
    return true
  }

  isActiveTarget(targetId: string): boolean {
    return 'targetId' in this.state && this.state.targetId === targetId
  }

  /**
   * Swaps the active capture's editor target for a live one with the same id.
   * The editor that started a recording can be destroyed by navigation while
   * the capture is still running (the controller outlives the view); when an
   * equivalent editor mounts again, e.g. the user returned to the thread
   * before the transcript landed, the transcript must insert into the visible
   * editor instead of falling back to the draft store behind its back. Returns
   * true when the reattach happened.
   */
  reattachTarget(target: SpeechEditorTarget): boolean {
    const active = this.active
    if (!active || active.target.id !== target.id) return false
    active.target = target
    return true
  }

  get recordingScope(): SpeechScope | null {
    if (this.state.state === 'recording' || this.state.state === 'starting')
      return this.active?.scope ?? this.captureScope
    return null
  }

  /** The scope of whichever editor is dictating across every live phase,
   *  starting to recording to stopping. Unlike `recordingScope`
   *  this stays non-null after the mic closes until the transcript lands or
   *  the capture fails, so consumers that represent in-progress drafting
   *  (thread rows) never flash back mid-pipeline. */
  get capturingScope(): SpeechScope | null {
    if (this.state.state === 'idle' || this.state.state === 'failed') return null
    return this.captureScope ?? this.active?.scope ?? null
  }

  isRecordingThread(threadId: string): boolean {
    const scope = this.recordingScope
    return scope !== null && scope.kind !== 'global' && scope.threadId === threadId
  }

  /**
   * When the speech action this thread's row slot is showing began (wall
   * clock), or null when the thread has no speech action in that slot. Callers
   * compare it against computer-use activity to apply the row's last-action-wins
   * rule; a live action with no recorded claim reports 0 so it ranks as oldest.
   */
  threadIndicatorActionAt(threadId: string): number | null {
    const active =
      this.isRecordingThread(threadId) ||
      this.isTranscribingThread(threadId) ||
      this.isSpeakingThread(threadId)
    if (!active) return null
    return this.slotClaim?.threadId === threadId ? this.slotClaim.at : 0
  }

  /** Record that a speech action for this scope just started. */
  private claimThreadSlot(scope: SpeechScope | null | undefined): void {
    if (!scope || scope.kind === 'global' || !scope.threadId) return
    this.slotClaim = { threadId: scope.threadId, at: Date.now() }
  }

  isCapturingThread(threadId: string): boolean {
    const scope = this.capturingScope
    return scope !== null && scope.kind !== 'global' && scope.threadId === threadId
  }

  /** Whether a detached background transcription is still running for this
   *  editor target, the transcript will land in the field when it settles. */
  isTranscribingTarget(targetId: string): boolean {
    return this.transcribing.some((entry) => entry.targetId === targetId)
  }

  /** Whether a background transcription is still running inside this thread,
   *  the mic has closed but the transcript has not landed yet. This spans the
   *  whole post-recording pipeline, from the moment the recorder is stopped
   *  (finalize, upload, ASR selection) through the detached transcription job. */
  isTranscribingThread(threadId: string): boolean {
    const matches = (scope: SpeechScope | null): boolean =>
      scope !== null && scope.kind !== 'global' && scope.threadId === threadId
    if (this.transcribing.some((entry) => matches(entry.scope))) return true
    // The mic has closed but the capture is still finishing, the transcript
    // job has not been registered yet, so the capture scope is the only signal.
    return this.state.state === 'stopping' && matches(this.capturingScope)
  }

  /**
   * Whether the dictation in flight for this editor target can send itself when
   * the transcript lands. False for every editor that is not a message surface
   * (spec fields, comment boxes), where the transcript can only be pasted.
   */
  canAutoSendVoice(targetId: string): boolean {
    return this.transcribing.some((entry) => entry.targetId === targetId && entry.autoSend)
  }

  /** Stage of the armed voice send for an editor target, or null when off. */
  voiceSendStageForTarget(targetId: string): VoiceSendStage | null {
    const intent = this.armedVoiceSend((entry) => entry.targetId === targetId)
    return intent ? stageForLevel(intent.level) : null
  }

  /** Stage of the armed voice send belonging to a thread's row, or null. */
  voiceSendStageForThread(threadId: string): VoiceSendStage | null {
    const intent = this.armedVoiceSend(
      (entry) => entry.scope.kind !== 'global' && entry.scope.threadId === threadId
    )
    return intent ? stageForLevel(intent.level) : null
  }

  /**
   * An armed intent is only meaningful while its transcription is still in
   * flight. Reading through the live transcription list keeps an intent that
   * outlived its delivery invisible instead of leaving an armed icon behind.
   */
  private armedVoiceSend(match: (intent: VoiceSendIntent) => boolean): VoiceSendIntent | null {
    return (
      this.voiceSends.find(
        (intent) =>
          this.transcribing.some((entry) => entry.attemptId === intent.attemptId) && match(intent)
      ) ?? null
    )
  }

  /**
   * Arm, or escalate, the automatic delivery of the transcription in flight.
   *
   * The mic button (double-click) and Cmd/Ctrl+Shift+Enter both land here while
   * a transcript is still being produced, and every press advances one step of
   * a ladder that cycles back to where it started:
   *
   * 1. the transcript is sent when it lands, together with whatever the
   *    composer already held, which waits for it instead of being sent alone;
   * 2. the transcript itself is steered, interrupting the running turn;
   * 3. the intent is cleared again, so the transcript goes back to being pasted
   *    into its editor (and written to the clipboard) with nothing sent, and
   *    the next press arms a fresh send.
   *
   * The ladder only ever steers the transcript. What the composer already held
   * is never handed over on its own behalf: the page content stays where it is
   * until the transcript lands, and even then it only leaves as part of the
   * message the transcript is sent with.
   *
   * Returns false when nothing is armable: a dictation on a plain editor, or
   * no dictation at all, so callers can leave the event to its normal meaning.
   */
  armVoiceSend(options: { targetId?: string } = {}): boolean {
    const record = this.voiceSendCandidate(options.targetId)
    if (!record) return false
    const existing = this.voiceSends.find((entry) => entry.attemptId === record.attemptId)
    // The press after "steer the transcript" ends the ladder instead of
    // escalating it: the intent goes away and the cycle starts over.
    const cleared = existing?.level === 2
    const level = nextVoiceSendLevel(existing?.level)
    this.voiceSends = [
      // Prune intents whose transcription already settled: only the dictation
      // in flight may carry an armed state, and a cleared one is dropped so the
      // transcript keeps only its plain paste behaviour.
      ...this.voiceSends.filter(
        (entry) =>
          entry.attemptId !== record.attemptId &&
          this.transcribing.some((live) => live.attemptId === entry.attemptId)
      ),
      ...(cleared
        ? []
        : [
            {
              attemptId: record.attemptId,
              targetId: record.targetId,
              target: record.target,
              scope: record.scope,
              level
            }
          ])
    ]
    // Arming is a user action on the transcription's thread, so the row's
    // single indicator slot is claimed now, as any other speech action does:
    // the armed state is then the most recent claim, which is what the row's
    // last-action-wins rule compares against computer-use activity.
    this.claimThreadSlot(record.scope)
    return true
  }

  /** The dictation an arming gesture applies to (see the selector module). */
  private voiceSendCandidate(targetId?: string): VoiceTranscriptionRecord | null {
    const viewed = workspaceState.selectedThread
    return selectVoiceSendCandidate(this.transcribing, this.voiceSends, targetId, viewed)
  }

  /** Scope of the thread whose response is currently being spoken aloud. */
  get speakingScope(): SpeechScope | null {
    return this.playbackEngine.speakingScope
  }

  isSpeakingThread(threadId: string): boolean {
    const scope = this.speakingScope
    return scope !== null && scope.kind !== 'global' && scope.threadId === threadId
  }

  /** The thread target of a dictation scope, when it dictates into a thread
   *  composer. Global scope and thread-less scopes have no draft surface. */
  private draftTargetFromScope(scope: SpeechScope): { projectId: string; threadId: string } | null {
    return voiceScopeTarget(scope)
  }

  /** Flag the thread as drafting in the DB the moment a capture starts, so a
   *  thread being dictated survives every bounded DB listing (and other
   *  instances see it) even before any transcript lands. */
  private flagCaptureDrafting(scope: SpeechScope): void {
    const target = this.draftTargetFromScope(scope)
    if (!target) return
    scheduleDraftCommit(
      target.projectId,
      target.threadId,
      true,
      rendererRecovery.composerDraftJson(target.projectId, target.threadId)
    )
  }

  /** After a capture fully settles, transcript landed in the composer, or the
   *  pipeline failed/cancelled with nothing inserted, commit the thread's
   *  authoritative draft state so the DB flag never outlives the dictation. */
  private settleCaptureDraft(scope: SpeechScope): void {
    const target = this.draftTargetFromScope(scope)
    if (!target) return
    if (rendererRecovery.hasDraftContent(target.projectId, target.threadId)) {
      scheduleDraftCommit(
        target.projectId,
        target.threadId,
        true,
        rendererRecovery.composerDraftJson(target.projectId, target.threadId)
      )
    } else {
      commitDraftStateNow(target.projectId, target.threadId, false, null)
    }
  }

  /**
   * Release the cue output once a dictation is fully over.
   *
   * Guarded on `active` because a detached transcription outlives its own
   * capture: the user may already be recording the next dictation while the
   * previous transcript settles, and arming a close then would take the live
   * capture's output stream down underneath it. `prepareSpeechCues` on the new
   * session cancels any release armed before it, so this guard is what keeps a
   * close from landing on a live microphone.
   */
  private endSpeechCuesIfIdle(): void {
    if (this.active) return
    endSpeechCues()
  }

  async start(
    target: SpeechEditorTarget,
    scope: SpeechScope,
    preparedSnapshot?: SpeechEditorSnapshot | null,
    pressedAt?: number
  ): Promise<void> {
    if (this.active || !['idle', 'failed'].includes(this.state.state)) return
    // A new take replaces the one a double press could have cancelled: only the
    // dictation this recording supersedes may still be discarded.
    this.lastStopped = null
    // TTS and the recorder cannot run together; whoever started last wins.
    if (this.playbackEngine.hasActivePlayback()) await this.cancelPlayback()
    this.captureScope = scope
    // The mic opening is a new speech action for the thread's row slot.
    this.claimThreadSlot(scope)
    if (!this.soundReady) await this.loadSettings()
    const snapshot = preparedSnapshot ?? target.capture()
    if (!snapshot) {
      this.surfaceFailure(target.id, 'prepare', new Error('Focus the editor before recording.'))
      return
    }
    // The user's intent to record is known and no capture IPC has run yet: open
    // the cue output now, so the first blip never opens an audio device while
    // the microphone is coming up. `endSpeechCuesIfIdle` below settles every
    // path that does not end in a live recording.
    prepareSpeechCues()
    // Flip the surface to recording immediately: the double-press shortcut and
    // the mic button must respond in the same frame they are pressed. Every
    // async pipeline step below has a failure path that settles into `failed`.
    this.state = { state: 'starting', targetId: target.id }
    const startToken = new AbortController()
    this.startToken = startToken
    try {
      // The system microphone prompt belongs to this gesture: the user pressed
      // record, so this is the moment to ask. Nothing asks at launch, which is
      // why a fresh install is not prompted until the first recording.
      const access = await invoke('speech:ensureMicrophoneAccess')
      if (startToken.signal.aborted) {
        this.state = { state: 'idle' }
        return
      }
      if (!access.ok) {
        this.surfaceFailure(target.id, 'permission', new Error(access.error.message))
        return
      }
      if (!access.value.granted) {
        const message = access.value.message ?? 'Microphone access is unavailable.'
        await invoke('speech:recordPermissionFailure', scope, message).catch(() => undefined)
        // A `NotAllowedError` keeps the toast on the permission message instead
        // of the generic recording failure.
        this.surfaceFailure(target.id, 'permission', new DOMException(message, 'NotAllowedError'))
        return
      }
      const nativeStarted = await invoke('speech:beginNativeCapture', scope, pressedAt).catch(
        (cause: unknown) => {
          // Falling back to the browser recorder is expected on a device without
          // the native worker, but a failure with the worker present is the real
          // reason a recording is lost or sounds different, so it is recorded
          // instead of being swallowed.
          logRendererError('Native voice capture did not start; using the browser recorder.', cause)
          return null
        }
      )
      if (startToken.signal.aborted) {
        // The user stopped (or hit Escape) while the native capture was starting:
        // end the session on the way out so a cancelled attempt never lingers in
        // main, and settle quietly instead of raising a failure toast.
        if (nativeStarted?.ok) {
          await invoke(
            'speech:failNativeCapture',
            nativeStarted.value.sessionId,
            'Recording was cancelled.'
          ).catch(() => undefined)
        }
        this.state = { state: 'idle' }
        return
      }
      if (nativeStarted?.ok) {
        const capture: ActiveCapture = {
          target,
          snapshot,
          scope,
          recorder: null,
          stream: null,
          native: true,
          sessionId: nativeStarted.value.sessionId,
          attemptId: nativeStarted.value.attemptId,
          startedAt: performance.now(),
          uploadTail: Promise.resolve(),
          queuedChunks: 0,
          uploadError: null
        }
        this.active = capture
        this.state = {
          state: 'recording',
          targetId: target.id,
          attemptId: capture.attemptId,
          startedAt: Date.now(),
          elapsedMs: 0
        }
        this.startElapsedTimer(capture)
        this.scheduleAsrPreload(capture)
        this.flagCaptureDrafting(capture.scope)
        playSpeechCue(this.sound, 'started')
        return
      }

      let stream: MediaStream
      try {
        if (typeof MediaRecorder === 'undefined') {
          throw new Error('Audio recording is unavailable in this environment.')
        }
        stream = await this.openMicrophone(startToken.signal)
      } catch (cause) {
        // A cancelled start is not a permission failure: the user asked for it to
        // end, so it settles quietly instead of raising a toast.
        if (startToken.signal.aborted) {
          this.state = { state: 'idle' }
          return
        }
        const message = errorMessage(cause)
        await invoke('speech:recordPermissionFailure', scope, message).catch(() => undefined)
        this.surfaceFailure(target.id, 'permission', cause)
        return
      }
      if (startToken.signal.aborted) {
        for (const track of stream.getTracks()) track.stop()
        this.state = { state: 'idle' }
        return
      }

      let recorder: MediaRecorder
      let pendingSessionId: string | null = null
      let active: ActiveCapture | null = null
      try {
        const mimeType = selectedMimeType()
        recorder = new MediaRecorder(stream, {
          ...(mimeType ? { mimeType } : {}),
          audioBitsPerSecond: 64_000
        })
        const started = await invoke(
          'speech:beginCapture',
          scope,
          recorder.mimeType || mimeType || 'audio/webm'
        )
        if (!started.ok) throw new Error(started.error.message)
        pendingSessionId = started.value.sessionId
        const capture: ActiveCapture = {
          target,
          snapshot,
          scope,
          recorder,
          stream,
          native: false,
          sessionId: started.value.sessionId,
          attemptId: started.value.attemptId,
          startedAt: performance.now(),
          uploadTail: Promise.resolve(),
          queuedChunks: 0,
          uploadError: null
        }
        active = capture
        this.active = capture
        recorder.ondataavailable = (event) => this.queueChunk(capture, event.data)
        recorder.onerror = () => {
          capture.uploadError ??= new Error('The recording device stopped unexpectedly.')
          void this.stop()
        }
        for (const track of stream.getAudioTracks()) {
          track.addEventListener(
            'ended',
            () => {
              if (this.active !== capture || recorder.state === 'inactive') return
              capture.uploadError ??= new Error(
                'Microphone access was revoked or the device was disconnected.'
              )
              void this.stop()
            },
            { once: true }
          )
        }
        recorder.start(CAPTURE_TIMESLICE_MS)
        pendingSessionId = null
        this.state = {
          state: 'recording',
          targetId: target.id,
          attemptId: capture.attemptId,
          startedAt: Date.now(),
          elapsedMs: 0
        }
        this.startElapsedTimer(capture)
        this.scheduleAsrPreload(capture)
        this.flagCaptureDrafting(capture.scope)
        playSpeechCue(this.sound, 'started')
      } catch (cause) {
        this.clearElapsedTimer()
        this.clearPreloadTimer()
        if (active) {
          active.uploadError ??= cause instanceof Error ? cause : new Error(errorMessage(cause))
          if (active.recorder) await this.stopRecorder(active.recorder).catch(() => undefined)
          if (active.stream) for (const track of active.stream.getTracks()) track.stop()
          await active.uploadTail.catch(() => undefined)
          await invoke('speech:failCapture', active.sessionId, errorMessage(cause)).catch(
            () => undefined
          )
        } else if (pendingSessionId) {
          await invoke('speech:failCapture', pendingSessionId, errorMessage(cause)).catch(
            () => undefined
          )
        }
        for (const track of stream.getTracks()) track.stop()
        this.active = null
        this.settleCaptureDraft(scope)
        this.surfaceFailure(target.id, 'capture', cause)
      }
    } finally {
      if (this.startToken === startToken) this.startToken = null
      // A start that did not reach a live recording (aborted, refused, or
      // failed) must not leave the output stream armed forever. On success
      // `active` is set, so the guard leaves the live session's context alone.
      this.endSpeechCuesIfIdle()
    }
  }

  /**
   * Open the microphone, bounded in time.
   *
   * `getUserMedia` can hang for good: a wedged device, a permission prompt the
   * user never answers, a platform audio service that stopped responding. The
   * surface has already flipped to `starting` at that point and no
   * `ActiveCapture` exists, so an unbounded await is a permanent wedge. The
   * timeout settles the attempt as a failure, and the abort settles it as a
   * cancellation. A stream that resolves after the race is lost is stopped so a
   * live mic is never leaked.
   */
  private async openMicrophone(signal: AbortSignal): Promise<MediaStream> {
    if (typeof navigator.mediaDevices?.getUserMedia !== 'function') {
      throw new Error('Microphone recording is unavailable in this environment.')
    }
    let settled = false
    const pending = navigator.mediaDevices
      .getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        },
        video: false
      })
      .then((stream) => {
        if (settled) {
          for (const track of stream.getTracks()) track.stop()
          throw new Error('The microphone opened after the recording was cancelled.')
        }
        return stream
      })
    const interruption = new Promise<never>((_resolve, rejectPromise) => {
      const timer = setTimeout(
        () => rejectPromise(new Error('The microphone did not open in time.')),
        CAPTURE_START_TIMEOUT_MS
      )
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          rejectPromise(new Error('The recording was cancelled before the microphone opened.'))
        },
        { once: true }
      )
    })
    try {
      return await Promise.race([pending, interruption])
    } finally {
      settled = true
      // A losing `pending` must not surface as an unhandled rejection.
      void pending.catch(() => undefined)
    }
  }

  /**
   * Drain the serialized chunk-upload chain, bounded in time. Returning instead
   * of hanging keeps the stop path able to settle: the caller checks
   * `uploadError` and fails the capture, which is far better than a surface
   * pinned in `stopping` with every later stop blocked behind it.
   */
  private async drainUploads(active: ActiveCapture): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        active.uploadTail,
        new Promise<never>((_resolve, rejectPromise) => {
          timer = setTimeout(
            () => rejectPromise(new Error('The recording upload did not finish in time.')),
            CAPTURE_UPLOAD_DRAIN_TIMEOUT_MS
          )
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async stop(): Promise<void> {
    const active = this.active
    if (!active) {
      // No capture exists yet: the microphone is still opening. Cancelling the
      // in-flight start is what makes stop (and Escape) work in `starting`
      // instead of silently doing nothing while the attempt pins the surface.
      if (this.state.state === 'starting') this.startToken?.abort()
      return
    }
    if (this.stopPromise) return this.stopPromise
    const pending = this.finishStop(active)
    this.stopPromise = pending
    try {
      await pending
    } finally {
      if (this.stopPromise === pending) this.stopPromise = null
    }
  }

  /**
   * Throw the dictation away instead of transcribing it.
   *
   * This is what the second Escape of a double press does. The microphone is
   * closed like any stop, and then the take is abandoned: nothing is
   * transcribed, nothing is inserted, nothing is sent, and the recording is
   * deleted with its audio, so it never reaches the history either.
   */
  async cancel(): Promise<void> {
    const active = this.active
    if (active) {
      // The capture is still open: flag it, then let the ordinary stop close the
      // recorder and the microphone. `finishStop` discards instead of starting
      // a transcription when it sees the flag.
      this.cancelledAttempts.add(active.attemptId)
      await this.stop()
      // The stop may have moved past its own check while this press landed, so
      // the dictation is only cancelled once it is really gone.
      if (this.transcribing.some((entry) => entry.attemptId === active.attemptId)) {
        await this.discardDictation(active.attemptId, active.scope)
      }
      return
    }
    if (this.state.state === 'starting') {
      // Nothing has been captured yet, so aborting the start is the whole
      // cancel: `start()` fails the native session on its way out.
      this.startToken?.abort()
      this.state = { state: 'idle' }
      return
    }
    const stopped = this.lastStopped
    if (!stopped) return
    if (!this.transcribing.some((entry) => entry.attemptId === stopped.attemptId)) return
    this.cancelledAttempts.add(stopped.attemptId)
    // The mic returns to idle at once instead of showing a transcription the
    // user just cancelled, and the running job is cancelled with the attempt.
    this.endTranscription(stopped.attemptId)
    if (this.state.state === 'stopping' && this.state.attemptId === stopped.attemptId) {
      this.state = { state: 'idle' }
    }
    await this.discardDictation(stopped.attemptId, stopped.scope)
  }

  /**
   * Delete a cancelled dictation: its job is cancelled, its attempt and audio
   * are removed from the history, and anything still waiting to deliver it is
   * dropped. Never throws: a cancel gesture must always leave the mic usable.
   */
  private async discardDictation(attemptId: string, scope: SpeechScope): Promise<void> {
    this.endTranscription(attemptId)
    for (const [targetId, pending] of this.pendingDeliveries) {
      if (pending.attemptId === attemptId) this.pendingDeliveries.delete(targetId)
    }
    await invoke('speech:discardCapture', attemptId).catch((cause: unknown) => {
      logRendererError('The cancelled voice recording could not be deleted.', cause)
    })
    this.settleCaptureDraft(scope)
  }

  private async finishStop(active: ActiveCapture): Promise<void> {
    this.clearElapsedTimer()
    this.clearPreloadTimer()
    this.state = { state: 'stopping', targetId: active.target.id, attemptId: active.attemptId }
    // The mic is closed and the transcript is on its way: that transition is a
    // new speech action for the thread's row slot.
    this.claimThreadSlot(this.capturingScope)
    // Capture the target's current value and caret when the user stops, not
    // only when recording started. This lets users type and reposition the
    // caret while the mic is active without losing the intended insertion point.
    const insertionSnapshot = active.target.capture() ?? active.snapshot
    // The transcript is on its way from this instant, not from the moment ASR
    // answers. Registering the job here is what makes the dictation armable
    // while the capture is still finalising, instead of only afterwards.
    this.beginTranscription(active)
    // The press after this stop belongs to the same gesture, and a second one
    // throws this dictation away (see `escapeMeaning`).
    this.lastStopped = {
      attemptId: active.attemptId,
      targetId: active.target.id,
      scope: structuredClone(active.scope)
    }

    try {
      const durationMs = Math.max(0, performance.now() - active.startedAt)
      let finishedCapture: SpeechRecordingAttempt | null = null
      if (active.native) {
        const finished = await invoke(
          'speech:finishNativeCapture',
          active.sessionId,
          Math.round(durationMs)
        )
        if (!finished.ok) throw new Error(finished.error.message)
        finishedCapture = finished.value
      } else {
        if (!active.recorder || !active.stream) throw new Error('Browser capture is unavailable.')
        await this.stopRecorder(active.recorder)
        for (const track of active.stream.getTracks()) track.stop()
        await this.drainUploads(active)
        if (active.uploadError) throw active.uploadError
        const finished = await invoke(
          'speech:finishCapture',
          active.sessionId,
          Math.round(durationMs)
        )
        if (!finished.ok) throw new Error(finished.error.message)
      }
      if (this.cancelledAttempts.delete(active.attemptId)) {
        // Escape was pressed twice: the microphone is closed, so the take goes
        // now instead of being transcribed and kept.
        await this.discardDictation(active.attemptId, active.scope)
        return
      }
      // Only a take that is actually being transcribed is worth warning about.
      if (finishedCapture) this.warnShortNativeCapture(finishedCapture)
      playSpeechCue(this.sound, 'stopped')
      const transcription = this.deliverTranscript(active, insertionSnapshot)
      this.transcriptions.set(active.attemptId, transcription)
      void transcription.finally(() => {
        const current = this.transcriptions.get(active.attemptId)
        if (current === transcription) this.transcriptions.delete(active.attemptId)
      })
    } catch (cause) {
      // No transcript will ever land for this attempt, so its job and any
      // intent armed for it are over before the failure surfaces.
      const cancelled = this.cancelledAttempts.delete(active.attemptId)
      this.endTranscription(active.attemptId)
      const message = errorMessage(cause)
      await (
        active.native
          ? invoke('speech:failNativeCapture', active.sessionId, message)
          : invoke('speech:failCapture', active.sessionId, message)
      ).catch(() => undefined)
      if (cancelled) {
        await this.discardDictation(active.attemptId, active.scope)
      } else {
        this.surfaceFailure(active.target.id, 'capture', cause)
        this.settleCaptureDraft(active.scope)
      }
    } finally {
      if (active.stream) for (const track of active.stream.getTracks()) track.stop()
      this.active = null
      if (this.state.state === 'stopping') this.state = { state: 'idle' }
      // The capture is over: the 'stopped' cue has played (or the finalize
      // failed), so the output stream may be released once the idle window
      // passes. `active` is null here, so the guard cannot block it.
      this.endSpeechCuesIfIdle()
    }
  }

  /** Start tracking a dictation whose transcript has not landed yet. Called the
   *  moment the recorder is told to stop, so a transcript is armable across the
   *  whole post-recording pipeline and not only once ASR has answered. */
  private beginTranscription(active: ActiveCapture): void {
    this.transcribing = [
      ...this.transcribing,
      {
        attemptId: active.attemptId,
        targetId: active.target.id,
        target: active.target,
        scope: structuredClone(active.scope),
        autoSend: active.target.autoSend !== undefined
      }
    ]
  }

  /** Stop tracking a dictation and drop any intent armed for it. */
  private endTranscription(attemptId: string): void {
    this.transcribing = this.transcribing.filter((entry) => entry.attemptId !== attemptId)
    this.voiceSends = this.voiceSends.filter((entry) => entry.attemptId !== attemptId)
  }

  /**
   * Detached per-attempt transcription job. Runs in the background so the
   * microphone and the shared state machine free up for a new recording while
   * ASR is still processing. Never rejects: every failure path is settled here.
   */
  private async deliverTranscript(
    active: ActiveCapture,
    insertionSnapshot: SpeechEditorSnapshot
  ): Promise<void> {
    const transcribingScope = structuredClone(active.scope)
    try {
      const transcript = await transcribeCapture(active, this.sound, () => this.selectAsrArtifact())
      // The user cancelled this dictation while the model was working: the words
      // are discarded rather than pasted, held, copied, or sent.
      if (this.cancelledAttempts.has(active.attemptId)) return
      if (transcript.trim().length === 0) {
        try {
          toast.info('No speech detected', {
            id: 'voice-no-speech',
            description: 'The recording was silent, so nothing was inserted.',
            closeButton: true,
            duration: 5000
          })
        } catch (cause) {
          logRendererError('Could not show the empty voice recording notice.', cause)
        }
        return
      }
      await invoke('clipboard:writeText', transcript)
      const inserted = active.target.apply(insertionSnapshot, transcript)
      let applied: SpeechEditorApplyResult = inserted
      let landedInStoredDraft = false
      if (!applied.ok && applied.reason !== 'destroyed') {
        // The field is still on screen but no longer holds what the recording
        // was measured against: the user kept typing while the model worked, or
        // the editor re-rendered and normalised its content. Inserting against
        // its value as it is now is what the user asked for when they pressed
        // the mic, so it happens before anything is written to the store the
        // field mirrors: a store write while the editor is live put the words
        // where only the next visit could show them, leaving the composer the
        // user was looking at empty.
        const fresh = active.target.capture()
        if (fresh) applied = active.target.apply(fresh, transcript)
      }
      if (!applied.ok && active.target.fallbackApply) {
        // Nothing on screen could take it, so every failed insertion still has a
        // home: the target's store-level fallback appends the transcript to the
        // value it mirrors. That covers a destroyed editor, and a box an armed
        // level-2 steer has already emptied, which is exactly the case an armed
        // transcript has to survive.
        applied = active.target.fallbackApply(insertionSnapshot, transcript)
        landedInStoredDraft = applied.ok
      }
      if (!applied.ok) {
        // Nothing on screen can take it. Hold the transcript for its field
        // instead of dropping it: the same field asks for it when it mounts
        // again, which is what makes leaving a view mid-transcription safe.
        this.holdPendingDelivery(active, transcript)
        const insertionNotice = 'Voice recording kept for its field'
        try {
          toast.info(insertionNotice, {
            id: 'voice-recording-pending',
            description:
              'The field was closed while the model was transcribing. The transcript is on the clipboard, and it will be inserted into that field when you reopen it.',
            closeButton: true,
            duration: 8000
          })
        } catch (cause) {
          logRendererError('Could not show the voice recording clipboard notice.', cause)
        }
        return
      }
      this.recordDictationSpan(active.attemptId, active.target.id, transcript, active.scope)
      playSpeechCue(this.sound, 'completed')
      // Armed dictation: the transcript has landed, so hand it over now. The
      // composer drives its own send path whenever the transcript reached the
      // live editor; otherwise the mirrored draft is delivered headlessly,
      // which is what makes this work from another thread entirely.
      // Only an insertion the mounted editor accepted counts as landed live: a
      // transcript that survived in the stored draft instead still has to be
      // handed over headlessly, from the mirror that now holds it.
      const intent = this.voiceSends.find((entry) => entry.attemptId === active.attemptId)
      if (intent) await this.deliverArmedVoiceSend(intent, applied.ok && !landedInStoredDraft)
    } catch (cause) {
      // A cancelled dictation is not a failure: it never reaches the user as an
      // error, and its attempt is already being deleted.
      if (this.cancelledAttempts.has(active.attemptId)) return
      await invoke('speech:markAttemptFailure', active.attemptId, errorMessage(cause)).catch(
        () => undefined
      )
      logRendererError(
        `Voice transcription failed for attempt ${active.attemptId}: ${errorMessage(cause)}`
      )
      try {
        reportErrorWithDetails('Voice transcription failed.', { details: errorMessage(cause) })
      } catch {
        // Toast failures must never break the detached job.
      }
    } finally {
      this.cancelledAttempts.delete(active.attemptId)
      this.endTranscription(active.attemptId)
      this.settleCaptureDraft(transcribingScope)
      // The transcript settled (landed, held for its field, or failed), which
      // is the last thing this session's output stream is needed for. A new
      // recording already running makes the guard skip, so no close lands on
      // its live microphone.
      this.endSpeechCuesIfIdle()
    }
  }

  /**
   * Hold a transcript whose field was not there to take it, and keep the last
   * `MAX_PENDING_DELIVERIES` of them.
   */
  private holdPendingDelivery(active: ActiveCapture, transcript: string): void {
    if (this.pendingDeliveries.size >= MAX_PENDING_DELIVERIES) {
      const oldest = this.pendingDeliveries.keys().next().value
      if (oldest !== undefined) this.pendingDeliveries.delete(oldest)
    }
    this.pendingDeliveries.set(active.target.id, {
      transcript,
      attemptId: active.attemptId,
      scope: structuredClone(active.scope)
    })
  }

  /** Whether this field is still owed a transcript its recording produced. */
  hasPendingDelivery(targetId: string): boolean {
    return this.pendingDeliveries.has(targetId)
  }

  /**
   * Insert a transcript that is still waiting for its field.
   *
   * Called by the mic of a field that has just mounted. The insertion is
   * measured against the value the field holds at this instant, so it lands at
   * the caret the user is about to see rather than at an offset captured before
   * the field was destroyed.
   */
  deliverPending(target: SpeechEditorTarget): SpeechPendingDelivery {
    const pending = this.pendingDeliveries.get(target.id)
    if (!pending) return 'none'
    const snapshot = target.capture()
    if (!snapshot) return 'waiting'
    const applied = target.apply(snapshot, pending.transcript)
    if (!applied.ok) return 'waiting'
    this.pendingDeliveries.delete(target.id)
    this.recordDictationSpan(pending.attemptId, target.id, pending.transcript, pending.scope)
    playSpeechCue(this.sound, 'completed')
    // This is the last cue of the held dictation, so its output stream can go
    // once the idle window passes (unless another recording is live).
    this.endSpeechCuesIfIdle()
    try {
      toast.success('Voice recording inserted into its field', {
        id: 'voice-recording-delivered',
        description: 'It was recorded before that field was reopened.',
        duration: 4000
      })
    } catch (cause) {
      logRendererError('Could not show the voice recording delivery notice.', cause)
    }
    return 'inserted'
  }

  /**
   * Remember one landed dictation so a later send of the same field can be
   * compared against what the model produced.
   */
  private recordDictationSpan(
    attemptId: string,
    editorId: string,
    transcript: string,
    scope: SpeechScope
  ): void {
    const span: SpeechDictationSpan = {
      id: crypto.randomUUID(),
      attemptId,
      editorId,
      insertedText: transcript,
      insertedAt: Date.now(),
      scope: structuredClone(scope)
    }
    const current = this.spans.get(editorId) ?? []
    this.spans.set(editorId, [...current.slice(-7), span])
  }

  /**
   * Delivery of an armed dictation once its transcript has landed. `landedLive`
   * reports whether the transcript was inserted into the mounted editor: only
   * then may the composer dispatch itself, because its buffer is the only copy
   * that then holds the transcript.
   */
  private async deliverArmedVoiceSend(intent: VoiceSendIntent, landedLive: boolean): Promise<void> {
    const direct = intent.level >= 2
    if (landedLive) {
      const autoSend = intent.target.autoSend
      if (autoSend?.isLive()) {
        // The composer's own send path already reports the dictation for
        // correction learning, so this branch is complete on its own.
        autoSend.submit(direct)
        return
      }
    }
    const deliveredText = await deliverTranscriptHeadless(intent.scope, direct)
    // A headless delivery bypasses the composer, which is where a dictation is
    // normally reported for correction learning. Report it here instead, so a
    // voice message sent from another thread teaches the model exactly like one
    // sent by hand.
    if (deliveredText !== null) this.observeSent(intent.targetId, deliveredText)
  }

  /**
   * Tell the user when a finished take holds clearly less audio than it ran
   * for. The microphone can die mid-take (a device switch the system never
   * announced, a recorder process that exited), and the transcript that
   * follows only covers what was actually saved: saying so is the difference
   * between a short transcript and a silent one.
   */
  private warnShortNativeCapture(attempt: SpeechRecordingAttempt): void {
    const capturedMs = attempt.capturedMs
    const recordedMs = attempt.durationMs
    if (capturedMs === undefined || recordedMs === undefined) return
    if (recordedMs - capturedMs <= SHORT_CAPTURE_WARNING_MS) return
    logRendererError(`Voice recording saved ${capturedMs} ms of a ${recordedMs} ms take.`)
    try {
      toast.warning('Part of that recording was not captured', {
        id: 'voice-recording-short',
        description: `${formatSpeechDuration(capturedMs)} of the ${formatSpeechDuration(recordedMs)} take was saved, so the transcript covers only that part.`,
        closeButton: true,
        duration: 8000
      })
    } catch (cause) {
      logRendererError('Could not show the short recording notice.', cause)
    }
  }

  private stopRecorder(recorder: MediaRecorder): Promise<void> {
    if (recorder.state === 'inactive') return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | null = null
      const cleanup = (): void => {
        if (timeout) clearTimeout(timeout)
        timeout = null
        recorder.removeEventListener('stop', onStop)
      }
      const onStop = (): void => {
        cleanup()
        resolve()
      }
      recorder.addEventListener('stop', onStop, { once: true })
      timeout = setTimeout(() => {
        cleanup()
        reject(new Error('The recording device did not stop cleanly.'))
      }, CAPTURE_STOP_TIMEOUT_MS)
      try {
        recorder.stop()
      } catch (cause) {
        cleanup()
        reject(cause)
      }
    })
  }

  private surfaceFailure(targetId: string, phase: RecordingFailurePhase, cause: unknown): void {
    const detail = errorMessage(cause)
    logRendererError(`Voice recording ${phase} failed: ${detail}`, cause)
    try {
      reportErrorWithDetails(recordingToastMessage(cause, phase), { details: detail })
    } catch (toastCause) {
      logRendererError('Could not show the voice recording error toast.', toastCause)
    }
    this.state = { state: 'failed', targetId, message: detail }
  }

  resetFailure(targetId: string): void {
    if (this.state.state === 'failed' && this.state.targetId === targetId)
      this.state = { state: 'idle' }
  }

  /**
   * Open the microphone ahead of the press.
   *
   * Called the moment the pointer is over a mic. Opening CoreAudio's input
   * device takes 150-800 ms, so a press that opened it lost everything said in
   * that window, which is exactly the first few words of a dictation. With the
   * device already open the press only opens the take's file, and the audio the
   * microphone buffered from the press onwards is kept.
   */
  armCapture(): void {
    if (this.active || !['idle', 'failed'].includes(this.state.state)) return
    void invoke('speech:armNativeCapture').catch((cause: unknown) => {
      logRendererError('Could not open the microphone ahead of the press.', cause)
    })
  }

  /** Release a microphone that was armed but never pressed. */
  disarmCapture(): void {
    if (this.active || this.state.state === 'starting') return
    void invoke('speech:disarmNativeCapture').catch(() => undefined)
  }

  observeSent(targetId: string, sentText: string): void {
    const spans = this.spans.get(targetId)
    if (!spans?.length) return
    this.spans.delete(targetId)
    const sentAt = Date.now()
    for (const span of spans) {
      void invoke('speech:observeCorrection', {
        insertedText: span.insertedText,
        sentText,
        scope: span.scope,
        sentAt
      })
    }
  }

  async togglePlayback(messageId: string, markdown: string, scope?: SpeechScope): Promise<void> {
    await this.playbackEngine.togglePlayback(messageId, markdown, scope)
  }

  async cancelPlayback(): Promise<void> {
    await this.playbackEngine.cancelPlayback()
  }

  async seekPlayback(seconds: number): Promise<void> {
    await this.playbackEngine.seekPlayback(seconds)
  }

  private queueChunk(active: ActiveCapture, blob: Blob): void {
    if (blob.size === 0) return
    const recorder = active.recorder
    if (!recorder) return
    active.queuedChunks += 1
    if (active.queuedChunks >= PAUSE_UPLOAD_DEPTH && recorder.state === 'recording') {
      recorder.pause()
    }
    active.uploadTail = active.uploadTail
      .then(async () => {
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const appended = await invoke('speech:appendCapture', active.sessionId, bytes)
        if (!appended.ok) throw new Error(appended.error.message)
      })
      .catch((cause: unknown) => {
        active.uploadError = cause instanceof Error ? cause : new Error(String(cause))
        void this.stop()
      })
      .finally(() => {
        active.queuedChunks -= 1
        if (
          active.queuedChunks < PAUSE_UPLOAD_DEPTH &&
          recorder.state === 'paused' &&
          !active.uploadError
        ) {
          recorder.resume()
        }
      })
  }

  private startElapsedTimer(active: ActiveCapture): void {
    this.clearElapsedTimer()
    this.elapsedTimer = setInterval(() => {
      if (this.active !== active || this.state.state !== 'recording') return
      this.state.elapsedMs = Math.max(0, performance.now() - active.startedAt)
    }, 250)
  }

  private clearElapsedTimer(): void {
    if (this.elapsedTimer) clearInterval(this.elapsedTimer)
    this.elapsedTimer = null
  }

  private clearPreloadTimer(): void {
    if (this.preloadTimer) clearTimeout(this.preloadTimer)
    this.preloadTimer = null
  }

  private scheduleAsrPreload(active: ActiveCapture): void {
    this.clearPreloadTimer()
    this.preloadFired = false
    this.preloadTimer = setTimeout(() => {
      if (this.active !== active || this.state.state !== 'recording') return
      if (this.preloadFired) return
      this.preloadFired = true
      void this.preloadAsr()
    }, 2000)
  }

  private async preloadAsr(): Promise<void> {
    try {
      const selection = await this.selectAsrArtifact()
      await invoke('speech:preloadAsr', selection.runtime, selection.artifact.id)
    } catch {
      // Best-effort warmup; errors surface at transcription time.
    }
  }

  private selectAsrArtifact(): Promise<SpeechArtifactSelection> {
    return selectAsrArtifact(this.sound, (artifactId) =>
      this.forgetUnavailableAsrSelection(artifactId)
    )
  }

  private forgetUnavailableAsrSelection(artifactId: string): void {
    if (this.sound.asrArtifactId !== artifactId) return
    const nextSound = { ...this.sound, asrArtifactId: undefined }
    this.sound = nextSound
    void invoke('config:update', { sound: nextSound }).catch((cause: unknown) => {
      logRendererError('Could not clear the unavailable speech-to-text model selection.', cause)
    })
  }

  private async loadSettings(): Promise<void> {
    try {
      const config = await invoke('config:get')
      this.sound = structuredClone(config.sound)
    } catch {
      this.sound = structuredClone(DEFAULT_SPEECH_SETTINGS)
    } finally {
      this.soundReady = true
    }
  }
}

export const speechController = new SpeechController()
