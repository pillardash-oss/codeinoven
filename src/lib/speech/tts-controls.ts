import type { SpeechRuntime } from './types'

export interface TtsControlSupport {
  /** More than one installed voice exists to choose from. */
  voice: boolean
  /** The runtime supports changing the synthesis rate. */
  speed: boolean
  /** The runtime supports scaling pauses between sentences. */
  cadence: boolean
}

/**
 * Which text-to-speech playback controls are meaningful for a runtime and its
 * installed voices. The UI only renders the controls the selected model can
 * actually honor, and callers pass the settings through uniformly.
 */
export function ttsControlSupport(
  runtime: SpeechRuntime | undefined,
  voices: readonly string[]
): TtsControlSupport {
  if (runtime === 'mlx') {
    return { voice: voices.length > 1, speed: false, cadence: false }
  }
  if (runtime === 'sherpa-onnx') {
    return { voice: voices.length > 1, speed: true, cadence: true }
  }
  return { voice: false, speed: false, cadence: false }
}
