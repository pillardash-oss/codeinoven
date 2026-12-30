import type { SpeechCapability, SpeechRuntime } from '../../lib/speech/types'
import type {
  SpeechCleanupProfile,
  SpeechRefinementFlags,
  SpeechLesson
} from '../../lib/speech/types'

export interface SpeechBackendArtifact {
  id: string
  directory: string
  modelFamily?: 'whisper' | 'parakeet'
  /** Cleanup prompt protocol the artifact requires. Defaults to instruct. */
  cleanupProfile?: SpeechCleanupProfile
}

export interface SpeechTranscribeInput {
  artifact: SpeechBackendArtifact
  audioPath: string
  language: string | 'auto'
}

export interface SpeechTimedTranscript {
  text: string
  words?: { text: string; start: number; end: number }[]
}

export interface SpeechSynthesisInput {
  artifact: SpeechBackendArtifact
  text: string
  voiceId: string
  /** Resolved integer speaker id for runtimes that address voices by index. */
  speakerId?: number
  /** Synthesis rate multiplier; 1 is the model default. */
  speed: number
  /** Sentence-pause scale; 1 is the model default. Runtimes without pause control ignore it. */
  cadence: number
  outputPath: string
}

/** Learned style lessons and behavior toggles for an instruct cleanup run. */
export interface SpeechCleanupLessonContext {
  lessons: SpeechLesson[]
  flags: SpeechRefinementFlags
}

export interface SpeechBackend {
  readonly runtime: SpeechRuntime
  capabilities(): Promise<SpeechCapability[]>
  /**
   * Why `capabilities()` returned nothing, when the backend knows. A runtime
   * whose engine is provisioned at runtime (MLX) reports the engine state here
   * so the failure reads as a download offer instead of a broken install.
   */
  unavailableReason?(): string | null
  /**
   * Whether this runtime currently holds a live native worker process, and so
   * occupies memory that only `dispose()` releases. The eviction service counts
   * these to keep the resident set inside its cap.
   */
  isResident(): boolean
  warmup?(artifact: SpeechBackendArtifact, signal: AbortSignal): Promise<void>
  transcribe(input: SpeechTranscribeInput, signal: AbortSignal): Promise<string>
  transcribeTimed?(
    input: SpeechTranscribeInput,
    signal: AbortSignal
  ): Promise<SpeechTimedTranscript>
  cleanup(
    transcript: string,
    artifact: SpeechBackendArtifact,
    signal: AbortSignal,
    context?: SpeechCleanupLessonContext
  ): Promise<string>
  synthesize(input: SpeechSynthesisInput, signal: AbortSignal): Promise<void>
  dispose(): Promise<void>
}
