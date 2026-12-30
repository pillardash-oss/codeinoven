export const SPEECH_HISTORY_LIMIT_MIN = 1
export const SPEECH_HISTORY_LIMIT_MAX = 500
export const DEFAULT_SPEECH_HISTORY_LIMIT = 30
export const MAX_SPEECH_CHUNK_BYTES = 512 * 1024
export const MAX_SPEECH_QUEUE_DEPTH = 8
export const TTS_SPEED_MIN = 0.5
export const TTS_SPEED_MAX = 2
export const TTS_SPEED_STEP = 0.05
export const TTS_CADENCE_MIN = 0.5
export const TTS_CADENCE_MAX = 2
export const TTS_CADENCE_STEP = 0.05
export const DEFAULT_TTS_SPEED = 1
export const DEFAULT_TTS_CADENCE = 1
export const MAX_GLOBAL_LESSONS = 500
export const MAX_CONTEXT_LESSONS = 200

export type SpeechRuntime = 'mlx' | 'sherpa-onnx' | 'gguf' | 'coreml'
export type SpeechCapability = 'asr' | 'cleanup' | 'tts'
export type SpeechPlatform = 'darwin' | 'win32' | 'linux'
export type SpeechArchitecture = 'arm64' | 'x64'
export type SpeechScope =
  | { kind: 'global' }
  | { kind: 'project'; projectId: string; threadId?: string }
  | { kind: 'inbox'; threadId?: string }

export interface SpeechPlatformTarget {
  platform: SpeechPlatform
  architecture: SpeechArchitecture
}

export const SPEECH_PLATFORM_DEFAULTS: ReadonlyArray<{
  target: SpeechPlatformTarget
  runtime: SpeechRuntime
}> = [
  { target: { platform: 'darwin', architecture: 'arm64' }, runtime: 'coreml' },
  { target: { platform: 'win32', architecture: 'x64' }, runtime: 'sherpa-onnx' },
  { target: { platform: 'linux', architecture: 'x64' }, runtime: 'sherpa-onnx' },
  { target: { platform: 'linux', architecture: 'arm64' }, runtime: 'sherpa-onnx' }
]

export interface SpeechRuntimeAvailability {
  runtime: SpeechRuntime
  available: boolean
  reason?: string
}

export interface SpeechRuntimeResolution {
  runtime: SpeechRuntime
  source: 'platform-default' | 'user-override'
  target: SpeechPlatformTarget
}

export type SpeechCompatibilityErrorCode =
  | 'runtime-unavailable'
  | 'runtime-unsupported'
  | 'model-unavailable'
  | 'model-incompatible'
  | 'model-not-qualified'
  | 'voice-unsupported'

export interface SpeechCompatibilityError {
  kind: 'compatibility-error'
  code: SpeechCompatibilityErrorCode
  message: string
  runtime?: SpeechRuntime
  artifactId?: string
  target?: SpeechPlatformTarget
}

export type SpeechRuntimeResolutionResult =
  { ok: true; value: SpeechRuntimeResolution } | { ok: false; error: SpeechCompatibilityError }

export type SpeechModelFamilyId =
  | 'whisper'
  | 'parakeet'
  | 'cohere-transcribe'
  | 'kokoro'
  | 'qwen-cleanup'
  | 's1-cleanup'
  | 'sherpa-punctuation'
export type SpeechArtifactStatus = 'candidate' | 'qualified' | 'retired'

export interface SpeechArtifactFile {
  path: string
  sourceUrl: string
  byteSize: number
  sha256: string
}

export interface SpeechArtifactBenchmark {
  status: 'pending' | 'passed' | 'failed'
  measuredAt?: number
  hardware?: string
  operatingSystem?: string
  peakMemoryBytes?: number
  latencyMs?: number
  realTimeFactor?: number
  qualityMetric?: string
  qualityScore?: number
  notes?: string
}

export interface SpeechArtifactQualification {
  status: SpeechArtifactStatus
  reviewedAt?: number
  reviewer?: string
  licenseReviewed: boolean
  compatibilityReviewed: boolean
  checksumReviewed: boolean
  benchmark: SpeechArtifactBenchmark
}

export interface SpeechModelArtifact {
  id: string
  familyId: SpeechModelFamilyId
  capability: SpeechCapability
  runtime: SpeechRuntime
  label: string
  description: string
  tier: 'lightweight' | 'balanced' | 'quality'
  version: string
  repositoryRevision: string
  platforms: SpeechPlatform[]
  architectures: SpeechArchitecture[]
  languages: string[]
  voices: string[]
  files: SpeechArtifactFile[]
  byteSize: number
  license: string
  attribution: string
  sourcePageUrl: string
  minimumMemoryBytes: number
  qualification: SpeechArtifactQualification
}

export interface SpeechModelFamily {
  id: SpeechModelFamilyId
  capability: SpeechCapability
  label: string
  description: string
  artifactIds: string[]
}

export interface SpeechModelCatalog {
  version: 1
  generatedAt: number
  families: SpeechModelFamily[]
  artifacts: SpeechModelArtifact[]
}

/**
 * What a download request does with the bytes an earlier attempt left on disk.
 * `resume` continues from them (the default), `restart` throws them away and
 * fetches the model again from zero.
 */
export type SpeechDownloadMode = 'resume' | 'restart'

export type SpeechDownloadState =
  | { state: 'idle' }
  | { state: 'queued'; position: number }
  | {
      state: 'downloading'
      bytesReceived: number
      totalBytes: number
      /** Bytes kept from an earlier attempt that this download continues from. */
      resumedFromBytes?: number
    }
  | { state: 'verifying'; bytesReceived: number; totalBytes: number }
  | { state: 'installed'; installedAt: number }
  /**
   * A download the user stopped. `bytesReceived` is what stays on disk for a
   * resume, so the row can offer resuming or starting over rather than leaving
   * the model stuck behind a state only an app restart clears.
   */
  | { state: 'cancelled'; cancelledAt: number; bytesReceived: number; totalBytes: number }
  | {
      state: 'failed'
      failedAt: number
      error: SpeechError
      bytesReceived: number
      totalBytes: number
    }

export interface SpeechInstalledArtifact {
  artifactId: string
  runtime: SpeechRuntime
  revision?: string
  installedAt: number
  byteSize?: number
  source: 'download' | 'import'
  externalReference: boolean
  available: boolean
  unavailableReason?: string
  /** For imported, user-owned models: the local folder/file the user pointed at. */
  importPath?: string
  /** Capability for user-imported models (inferred from the artifact/catalog). */
  capability?: SpeechCapability
}

export type SpeechAttemptStage =
  | 'permission'
  | 'recording'
  | 'stopping'
  | 'transcribing'
  | 'cleaning'
  | 'completed'
  | 'cancelled'
  | 'failed'

export interface SpeechAttemptError {
  stage: SpeechAttemptStage
  error: SpeechError
  occurredAt: number
}

export interface SpeechRetryRecord {
  id: string
  createdAt: number
  completedAt?: number
  runtime: SpeechRuntime
  artifactId: string
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  rawTranscript?: string
  cleanedTranscript?: string
  error?: SpeechError
}

export interface SpeechRecordingAttempt {
  id: string
  createdAt: number
  updatedAt: number
  stage: SpeechAttemptStage
  scope: SpeechScope
  runtime?: SpeechRuntime
  artifactId?: string
  audioId?: string
  audioAvailable: boolean
  durationMs?: number
  /**
   * How much audio the finished file actually holds, for recordings whose
   * capture side can report it (the native microphone worker). A take that
   * lost its microphone is far shorter than `durationMs`, and this is what
   * makes that difference visible instead of silently transcribing a fragment.
   */
  capturedMs?: number
  byteSize: number
  mimeType?: string
  rawTranscript?: string
  cleanedTranscript?: string
  finalTranscript?: string
  cleanupProvenance?: SpeechCleanupProvenance
  retries: SpeechRetryRecord[]
  errors: SpeechAttemptError[]
}

export type SpeechCaptureState =
  | { state: 'idle' }
  | { state: 'requesting-permission' }
  | { state: 'recording'; sessionId: string; attemptId: string; startedAt: number }
  | { state: 'stopping'; sessionId: string; attemptId: string }
  | { state: 'transcribing'; jobId: string; attemptId: string }
  | { state: 'cleaning'; jobId: string; attemptId: string }
  | { state: 'failed'; attemptId?: string; error: SpeechError }

export type SpeechJobState =
  | { state: 'queued'; position: number }
  | { state: 'running'; startedAt: number }
  | { state: 'succeeded'; completedAt: number }
  | { state: 'failed'; completedAt: number; error: SpeechError }
  | { state: 'cancelled'; completedAt: number }

export interface SpeechTranscriptionJob {
  id: string
  attemptId: string
  runtime: SpeechRuntime
  artifactId: string
  language: string | 'auto'
  state: SpeechJobState
}

export type SpeechCleanupMode =
  | { kind: 'disabled' }
  | { kind: 'local'; artifactId?: string; flags?: SpeechRefinementFlags }
  | {
      kind: 'remote'
      selection: 'fixed' | 'conversation'
      modelId?: string
      flags?: SpeechRefinementFlags
    }

export interface SpeechCleanupRequest {
  attemptId: string
  transcript: string
  mode: SpeechCleanupMode
  scope: SpeechScope
  context: SpeechCleanupContext
}

export interface SpeechCleanupContext {
  view: 'project' | 'inbox'
  projectLabel?: string
  threadLabel?: string
  branch?: string
  glossary: string[]
}

export interface SpeechCleanupProvenance {
  mode: 'none' | 'local' | 'remote'
  runtime?: SpeechRuntime
  artifactId?: string
  modelId?: string
  /** Lessons the cleanup LLM was asked to apply for this transcript. */
  appliedLessonIds: string[]
  failed: boolean
  /** True when no qualified instruct cleanup model is installed and raw text was used. */
  modelMissing?: boolean
  error?: SpeechError
}

export type SpeechLessonKind = 'vocabulary' | 'punctuation' | 'phrasing' | 'formatting' | 'style'

export interface SpeechLessonExample {
  from: string
  to: string
}

/**
 * A structured lesson derived by the local instruct LLM from comparing the raw
 * ASR transcript with the text the user actually sent. Lessons are natural
 * instructions with examples   never regex patterns   and are applied by the
 * LLM itself during future cleanup.
 */
export interface SpeechLesson {
  id: string
  kind: SpeechLessonKind
  scope: SpeechScope
  instruction: string
  examples: SpeechLessonExample[]
  confidence: number
  evidenceCount: number
  enabled: boolean
  createdAt: number
  updatedAt: number
  lastReinforcedAt: number
}

export interface SpeechDictationSpan {
  id: string
  attemptId: string
  editorId: string
  insertedText: string
  insertedAt: number
  scope: SpeechScope
}

export interface SpeechLearningObservation {
  insertedText: string
  sentText: string
  scope: SpeechScope
  sentAt: number
}

/**
 * User-facing cleanup behavior toggles. The cleanup system prompt is assembled
 * from these plus the user's learned lessons.
 */
export interface SpeechRefinementFlags {
  smartCleanup: boolean
  selfCorrection: boolean
  preserveTechnical: boolean
}

export const DEFAULT_REFINEMENT_FLAGS: SpeechRefinementFlags = {
  smartCleanup: true,
  selfCorrection: true,
  preserveTechnical: true
}

/**
 * How the cleanup backend must talk to the loaded model. `instruct` models
 * accept free-form lesson context; `normalizer` models like S1 mini follow a
 * fixed control-line protocol and can never receive lessons.
 */
export type SpeechCleanupProfile = 'instruct' | 'normalizer'

/** A lesson proposed by the instruct model from one observed correction. */
export interface SpeechExtractedLesson {
  kind: SpeechLessonKind
  instruction: string
  examples: SpeechLessonExample[]
}

export type SpeechLlamaRuntimeSource = 'environment' | 'managed' | 'canonical' | 'homebrew' | 'path'

export interface SpeechLlamaRuntimeInstallation {
  path: string
  realPath: string
  source: SpeechLlamaRuntimeSource
  version?: string
}

/**
 * Discover-or-download status of the pinned llama.cpp runtime that serves the
 * instruct cleanup model. Nothing is bundled; existing installs are reused.
 */
export interface SpeechLlamaRuntimeStatus {
  available: boolean
  version?: string
  selectedPath?: string
  /** llama.cpp build number of the selected runtime, when it could be read. */
  selectedBuild?: number
  installations: SpeechLlamaRuntimeInstallation[]
  managedDir: string
  releaseTag: string
  downloadRequired: boolean
  downloadName?: string
  downloadByteSize?: number
}

/**
 * Where the MLX Metal library in use came from.
 *
 * `environment` is an explicit override, `managed` is the copy this app
 * downloaded, `development` is the build output sitting beside the worker in a
 * development checkout, and `python` is an MLX package another tool installed on
 * this machine.
 */
export type SpeechMlxMetalRuntimeSource = 'environment' | 'managed' | 'development' | 'python'

/**
 * Discover-or-download status of the MLX engine the MLX speech worker needs.
 *
 * The engine is `mlx.metallib`, the precompiled Metal kernel library MLX loads
 * beside its executable. It is not a model and not the worker: it is about
 * 102 MB of GPU kernels, so it is provisioned at runtime (reused from an MLX
 * installation already on the machine, else downloaded) instead of shipping in
 * every Apple Silicon build. The worker binary itself stays in the bundle.
 */
export interface SpeechMlxMetalRuntimeStatus {
  /** Whether this machine can run the MLX engine at all (macOS, Apple silicon). */
  supported: boolean
  /** Whether a Metal library was found or installed on this machine. */
  available: boolean
  /** Whether the runtime directory already holds a worker and library ready to spawn. */
  prepared: boolean
  source?: SpeechMlxMetalRuntimeSource
  selectedPath?: string
  workerPath?: string
  runtimeDirectory: string
  /** Pinned `mlx_metal` release the bundled worker was built against. */
  metallibVersion: string
  metallibSha256: string
  downloadRequired: boolean
  downloadName?: string
  downloadByteSize?: number
  /** Why the engine could not be prepared on the last attempt, when it failed. */
  unavailableReason?: string
}

/**
 * Discover-or-download status of the sherpa-onnx engine: the native addon plus
 * onnxruntime that the portable speech runtime loads. It is not shipped with the
 * app; it is downloaded the first time a sherpa-onnx model is chosen.
 */
export interface SpeechSherpaRuntimeStatus {
  supported: boolean
  available: boolean
  prepared: boolean
  packageName?: string
  runtimeDirectory: string
  version: string
  downloadRequired: boolean
  downloadName?: string
  downloadByteSize?: number
  unavailableReason?: string
}

export interface SpeechSegment {
  id: string
  index: number
  text: string
  kind: 'heading' | 'prose' | 'list-item' | 'link' | 'code'
}

export type SpeechPlaybackState =
  | { state: 'idle' }
  | { state: 'preparing'; sessionId: string; messageId: string }
  | { state: 'playing'; sessionId: string; messageId: string; segmentIndex: number }
  | { state: 'paused'; sessionId: string; messageId: string; segmentIndex: number }
  | { state: 'completed'; messageId: string }
  | { state: 'failed'; messageId: string; error: SpeechError }

export interface SpeechPlaybackSession {
  id: string
  messageId: string
  runtime: SpeechRuntime
  artifactId: string
  voiceId: string
  segments: SpeechSegment[]
  state: SpeechPlaybackState
  createdAt: number
}

export interface SpeechPreparedPlayback {
  sessionId: string
  messageId: string
  segments: SpeechSegment[]
}

export interface SpeechSynthesizedSegment {
  sessionId: string
  segmentIndex: number
  audio: Uint8Array<ArrayBuffer>
}

export interface SpeechCueSettings {
  listeningStarted: boolean
  recordingStopped: boolean
  transcriptReady: boolean
  volume: number
}

/** How long a subsystem model stays resident before it is unloaded. */
export type SpeechUnloadOption = '5m' | '10m' | '20m' | '30m' | 'keep'

export interface SpeechDictionaryEntry {
  id: string
  phrase: string
  isAction: boolean
  variant?: string
  createdAt: number
  updatedAt: number
}

/**
 * A user-configurable keyboard binding that starts voice recording in
 * whichever mic input is on view. `code` is a `KeyboardEvent.code` value and
 * the modifier flags must match exactly when the key is pressed. When
 * `doubleTap` is true the binding targets a bare modifier key and only fires
 * when that exact physical key is pressed twice in quick succession with no
 * other key pressed in between (the default: double-press Left Alt / Option).
 */
export interface VoiceRecordingShortcut {
  code: string
  ctrl: boolean
  meta: boolean
  alt: boolean
  shift: boolean
  doubleTap: boolean
}

/** Keys produced purely by holding a single modifier   the only legal double-tap targets. */
export const MODIFIER_KEY_CODES: ReadonlySet<string> = new Set([
  'AltLeft',
  'AltRight',
  'ControlLeft',
  'ControlRight',
  'MetaLeft',
  'MetaRight',
  'ShiftLeft',
  'ShiftRight'
])

export const DEFAULT_VOICE_RECORDING_SHORTCUT: VoiceRecordingShortcut = {
  code: 'AltLeft',
  ctrl: false,
  meta: false,
  alt: false,
  shift: false,
  doubleTap: true
}

const VOICE_SHORTCUT_CODE_PATTERN = /^[A-Z][A-Za-z0-9]{0,31}$/

/** Validates an unknown value into a `VoiceRecordingShortcut`, or returns null. */
export function normalizeVoiceRecordingShortcut(value: unknown): VoiceRecordingShortcut | null {
  if (typeof value !== 'object' || value === null) return null
  const candidate = value as Record<string, unknown>
  if (
    typeof candidate.code !== 'string' ||
    !VOICE_SHORTCUT_CODE_PATTERN.test(candidate.code) ||
    typeof candidate.ctrl !== 'boolean' ||
    typeof candidate.meta !== 'boolean' ||
    typeof candidate.alt !== 'boolean' ||
    typeof candidate.shift !== 'boolean' ||
    typeof candidate.doubleTap !== 'boolean'
  ) {
    return null
  }
  if (candidate.doubleTap) {
    // Double-tap bindings are bare modifiers: no extra flags, and the key itself
    // must be a modifier so a plain letter key can never hijack typing.
    if (
      !MODIFIER_KEY_CODES.has(candidate.code) ||
      candidate.ctrl ||
      candidate.meta ||
      candidate.alt ||
      candidate.shift
    ) {
      return null
    }
    return {
      code: candidate.code,
      ctrl: false,
      meta: false,
      alt: false,
      shift: false,
      doubleTap: true
    }
  }
  if (
    !candidate.ctrl &&
    !candidate.meta &&
    !candidate.alt &&
    !MODIFIER_KEY_CODES.has(candidate.code)
  ) {
    // Guard against re-binding a printable key alone (letters/digits), which
    // would make ordinary typing trigger recordings.
    return null
  }
  return {
    code: candidate.code,
    ctrl: candidate.ctrl,
    meta: candidate.meta,
    alt: candidate.alt,
    shift: candidate.shift,
    doubleTap: false
  }
}

export interface SpeechSettings {
  asrArtifactId?: string
  cleanupArtifactId?: string
  ttsArtifactId?: string
  ttsVoiceId?: string
  /** Synthesis rate multiplier (1 is the model default). */
  ttsSpeed: number
  /** Sentence-pause scale for runtimes that expose pause pacing (1 is default). */
  ttsCadence: number
  preferredLanguages: string[]
  localCleanupEnabled: boolean
  refinementFlags: SpeechRefinementFlags
  remoteCleanupEnabled: boolean
  remoteCleanupSelection: 'fixed' | 'conversation'
  remoteCleanupModelId?: string
  includeCodeBlocksInSpeech: boolean
  historyLimit: number
  cues: SpeechCueSettings
  voiceRecordingEnabled: boolean
  voiceRecordingShortcut: VoiceRecordingShortcut
  asrUnload: SpeechUnloadOption
  cleanupUnload: SpeechUnloadOption
  ttsUnload: SpeechUnloadOption
}

export const DEFAULT_SPEECH_SETTINGS: SpeechSettings = {
  ttsSpeed: DEFAULT_TTS_SPEED,
  ttsCadence: DEFAULT_TTS_CADENCE,
  preferredLanguages: [],
  localCleanupEnabled: true,
  refinementFlags: { ...DEFAULT_REFINEMENT_FLAGS },
  remoteCleanupEnabled: false,
  remoteCleanupSelection: 'conversation',
  includeCodeBlocksInSpeech: false,
  historyLimit: DEFAULT_SPEECH_HISTORY_LIMIT,
  cues: {
    listeningStarted: true,
    recordingStopped: true,
    transcriptReady: true,
    volume: 0.7
  },
  voiceRecordingEnabled: false,
  voiceRecordingShortcut: DEFAULT_VOICE_RECORDING_SHORTCUT,
  asrUnload: '30m',
  cleanupUnload: '30m',
  ttsUnload: '30m'
}

export type SpeechErrorCode =
  | SpeechCompatibilityErrorCode
  | 'permission-denied'
  | 'permission-revoked'
  | 'capture-device-lost'
  | 'capture-session-stale'
  | 'invalid-request'
  | 'chunk-too-large'
  | 'queue-full'
  | 'cancelled'
  | 'insufficient-disk'
  | 'download-failed'
  | 'checksum-mismatch'
  | 'storage-failed'
  | 'backend-failed'
  | 'transcription-failed'
  | 'cleanup-failed'
  | 'synthesis-failed'
  | 'not-found'
  | 'audio-llm-unavailable'
  | 'confirmation-required'
  | 'confirmation-stale'

export interface SpeechError {
  code: SpeechErrorCode
  message: string
  retryable: boolean
  detail?: string
}

export interface SpeechHistoryPage {
  items: SpeechRecordingAttempt[]
  nextCursor?: string
  total: number
}

export type SpeechDestructiveAction =
  'history-item' | 'all-history' | 'recording' | 'lesson' | 'model'

export interface SpeechConfirmation {
  token: string
  action: SpeechDestructiveAction
  targetId: string
  expiresAt: number
}

export type ModelPathValidationCode =
  | 'empty'
  | 'not-found'
  | 'permission-denied'
  | 'unsupported-format'
  | 'platform-unsupported'
  | 'valid'

export interface ParsedModelIdentity {
  rawBasename: string
  baseWithoutExtension: string
  displayName: string
  family?: string
  variant?: string
  size?: string
  version?: string
  quantization?: string
  languageHint?: string
  runtimeHint?: SpeechRuntime
  confidence: 'high' | 'medium' | 'low'
  tokens: string[]
  details: Array<{ label: string; value: string }>
}

export interface ModelPathValidationResult {
  ok: boolean
  capability?: SpeechCapability
  normalizedPath: string
  wasNormalized: boolean
  runtime?: SpeechRuntime
  code: ModelPathValidationCode
  reason: string
  detectedExtension?: string
  parsedIdentity?: ParsedModelIdentity | null
}

export type SpeechResult<T> = { ok: true; value: T } | { ok: false; error: SpeechError }

/**
 * The host's answer to a microphone access request. It carries its own message
 * so a denial can be shown as a recording failure instead of being re-derived
 * from an error string.
 */
export interface SpeechMicrophoneAccess {
  granted: boolean
  /** Present only when access was refused, phrased for the user. */
  message?: string
}

/** Audio bytes together with the media type they were captured or imported as. */
export interface SpeechAudioBytes {
  bytes: Uint8Array<ArrayBuffer>
  mimeType: string
}

/**
 * A stored recording prepared for a renderer media element. `bytes` are
 * guaranteed to be a container Chromium can demux (the macOS capture worker
 * stores Core Audio Format, which it cannot), so `mimeType` and `extension`
 * always describe the bytes actually returned.
 */
export interface SpeechPlaybackAudio extends SpeechAudioBytes {
  extension: string
}

export interface SpeechCaptureSessionInfo {
  sessionId: string
  attemptId: string
  startedAt: number
}

export interface SpeechTranscriptionResult {
  attemptId: string
  jobId: string
  rawTranscript: string
  finalTranscript: string
}

export interface SpeechDownloadRequest {
  artifactId: string
}

export interface SpeechCapabilitySnapshot {
  target: SpeechPlatformTarget
  runtimes: SpeechRuntimeAvailability[]
  recommendedRuntime: SpeechRuntime
  selectedRuntime?: SpeechRuntime
  installedArtifacts: SpeechInstalledArtifact[]
}

export type SpeechProgressEvent =
  | { kind: 'capture'; capture: SpeechCaptureState }
  | { kind: 'download'; artifactId: string; download: SpeechDownloadState }
  | { kind: 'transcription'; job: SpeechTranscriptionJob }
  | { kind: 'playback'; playback: SpeechPlaybackState }
  | { kind: 'history'; attemptId: string; stage: SpeechAttemptStage }

export function recommendedSpeechRuntime(target: SpeechPlatformTarget): SpeechRuntime {
  return target.platform === 'darwin' && target.architecture === 'arm64' ? 'coreml' : 'sherpa-onnx'
}

export function resolveSpeechRuntime(
  target: SpeechPlatformTarget,
  availability: SpeechRuntimeAvailability[],
  override?: SpeechRuntime
): SpeechRuntimeResolutionResult {
  const runtime = override ?? recommendedSpeechRuntime(target)
  const runtimeStatus = availability.find((item) => item.runtime === runtime)
  if (!runtimeStatus?.available) {
    return {
      ok: false,
      error: {
        kind: 'compatibility-error',
        code:
          runtime === 'mlx' && target.platform !== 'darwin'
            ? 'runtime-unsupported'
            : 'runtime-unavailable',
        message:
          runtimeStatus?.reason ??
          `${runtime === 'mlx' ? 'MLX' : 'sherpa-onnx'} is not available on this device.`,
        runtime,
        target
      }
    }
  }
  return {
    ok: true,
    value: {
      runtime,
      source: override === undefined ? 'platform-default' : 'user-override',
      target
    }
  }
}
