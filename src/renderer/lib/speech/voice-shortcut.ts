import { invoke } from '$lib/ipc.svelte'
import { isMacPlatform } from '$lib/keymap/keymap'
import { voicePanel } from '$lib/voice-panel.svelte'
import { ModifierTapSequenceDetector } from '$lib/focus/modifier-tap-sequence'
import {
  DEFAULT_VOICE_RECORDING_SHORTCUT,
  MODIFIER_KEY_CODES,
  normalizeVoiceRecordingShortcut,
  type VoiceRecordingShortcut
} from '../../../lib/speech/types'
import {
  armPreferredVoiceHost,
  isVoiceTakeActive,
  triggerPreferredVoiceHost
} from './voice-trigger-registry'

/** How quickly the double-tap variant must be repeated to fire. This is the
 *  forgiveness of the pair itself, never a wait the user pays: the take is
 *  released as soon as it is clear the gesture is over. */
const DOUBLE_TAP_WINDOW_MS = 500

/**
 * How long a completed pair waits for a third press before the take starts.
 *
 * The dictation pair and the free voice panel gesture share their first two
 * presses, so the take cannot start on the second one: a third press inside this
 * window opens free voice transcription instead. The window is therefore felt as
 * lag on every ordinary double tap, which is why it is deliberately short. A
 * triple press is a fast roll of the fingers, not a considered pause, and a take
 * that starts a fifth of a second late is worse than a slow third press falling
 * back to plain dictation.
 */
const VOICE_PANEL_GRACE_MS = 150

/** Taps of the dictation modifier that raise the free voice panel instead of
 *  starting another recording: the pair that starts/stops dictation, plus one
 *  more press inside the same window. */
const VOICE_PANEL_TAP_COUNT = 3

let currentBinding: VoiceRecordingShortcut = DEFAULT_VOICE_RECORDING_SHORTCUT

/**
 * The three-tap gesture, read from the same presses as the double tap.
 *
 * It runs beside `lastTapAt`/`tapSequenceDirty` rather than replacing them: two
 * presses keep their existing meaning (start, then stop, dictation), and the
 * third press inside the window is the longer gesture, so it opens the free
 * voice panel and clears the pair it just completed. That order is what keeps a
 * third press from firing dictation a second time.
 */
let tapSequence = createTapSequence()

function createTapSequence(): ModifierTapSequenceDetector {
  return new ModifierTapSequenceDetector({
    count: VOICE_PANEL_TAP_COUNT
  })
}

/**
 * Non-zero while the settings capture control is listening for a new binding —
 * the detector stands down so the keys being captured never start a recording.
 */
let captureDepth = 0

export function beginVoiceShortcutCapture(): void {
  captureDepth += 1
  // Keys pressed while the settings control is capturing never reach the
  // detector, so a half-formed sequence must not survive the capture.
  resetTapFormation()
}

export function endVoiceShortcutCapture(): void {
  captureDepth = Math.max(0, captureDepth - 1)
}

export function getVoiceRecordingShortcut(): VoiceRecordingShortcut {
  return currentBinding
}

function applyBinding(value: unknown): void {
  currentBinding = normalizeVoiceRecordingShortcut(value) ?? DEFAULT_VOICE_RECORDING_SHORTCUT
  // The binding owns which key the sequence watches, so a remap starts from a
  // clean slate instead of carrying taps of the key the user moved away from.
  tapSequence = createTapSequence()
  cancelPendingDictation()
  lastTapAt = 0
  tapSequenceDirty = false
}

async function loadInitialBinding(): Promise<void> {
  try {
    const config = await invoke('config:get')
    applyBinding(config.sound.voiceRecordingShortcut)
  } catch {
    // keep the default binding when config cannot be read yet; a later
    // cio:soundChanged event will correct it.
  }
}

function handleSoundChanged(event: Event): void {
  const detail = (event as CustomEvent<{ voiceRecordingShortcut?: unknown }>).detail
  applyBinding(detail?.voiceRecordingShortcut)
}

let lastTapAt = 0
/** Set when any other key is pressed between two taps of a bare modifier. */
let tapSequenceDirty = false
/** The dictation a completed pair is waiting to start, or null while the window
 *  is still open for the triple press that would open the voice panel instead. */
let pendingDictation: ReturnType<typeof setTimeout> | null = null

/** Which KeyboardEvent flag each modifier code sets for its own keydown. A
 *  modifier key's keydown always reports its own flag as true, so that flag
 *  must be exempted when matching (a bare left-Alt press has altKey=true). */
const OWN_MODIFIER_FLAG: ReadonlyMap<string, 'ctrl' | 'meta' | 'alt' | 'shift'> = new Map([
  ['AltLeft', 'alt'],
  ['AltRight', 'alt'],
  ['ControlLeft', 'ctrl'],
  ['ControlRight', 'ctrl'],
  ['MetaLeft', 'meta'],
  ['MetaRight', 'meta'],
  ['ShiftLeft', 'shift'],
  ['ShiftRight', 'shift']
])

function matchesBinding(event: KeyboardEvent, binding: VoiceRecordingShortcut): boolean {
  if (event.code !== binding.code) return false
  const ownFlag = OWN_MODIFIER_FLAG.get(binding.code) ?? null
  return (
    (ownFlag === 'ctrl' || event.ctrlKey === binding.ctrl) &&
    (ownFlag === 'meta' || event.metaKey === binding.meta) &&
    (ownFlag === 'alt' || event.altKey === binding.alt) &&
    (ownFlag === 'shift' || event.shiftKey === binding.shift)
  )
}

/** Cancel a forming tap sequence. A pointer press and a lost window are the two
 *  things a keydown can never report, and both end a gesture. */
function resetTapFormation(): void {
  tapSequence.reset()
  cancelPendingDictation()
  lastTapAt = 0
  tapSequenceDirty = true
}

const handleKeydown = (event: KeyboardEvent): void => {
  // Auto-repeat never fires the shortcut nor invalidates a forming double-tap:
  // the original non-repeat keydown already decided the tap state.
  if (captureDepth > 0 || event.repeat) return
  const binding = currentBinding
  const matches = matchesBinding(event, binding)
  if (!matches) {
    if (binding.doubleTap) {
      // Any other key cancels a forming double-tap pair (e.g. Alt+Tab), and the
      // same stray press cancels the three-tap sequence with it.
      tapSequenceDirty = true
      tapSequence.reset()
      cancelPendingDictation()
    }
    return
  }

  if (binding.doubleTap && MODIFIER_KEY_CODES.has(binding.code)) {
    // Keep a lone modifier press from moving focus (menu bar on Windows/Linux).
    event.preventDefault()
    // A take is already running, so this gesture can only stop it: no second
    // recording can start while one is live, which means there is no longer
    // gesture behind it and the free voice panel is never reachable from here.
    // The detector is dropped rather than fed, so a third press cannot open the
    // panel over a running take.
    const takeActive = isVoiceTakeActive()
    if (takeActive) tapSequence.reset()
    // The detector answers the third press of the same gesture. It is fed every
    // press the pair logic sees, so the two count exactly the same taps.
    const opensVoicePanel = takeActive ? false : tapSequence.handleKeydown(event, binding)
    const now = performance.now()
    if (opensVoicePanel) {
      // The third press means free voice transcription, not dictation. Nothing
      // has been armed by the first two presses, so the pair that would have
      // started another take is dropped and the panel starts its own microphone
      // instead.
      cancelPendingDictation()
      lastTapAt = 0
      tapSequenceDirty = false
      voicePanel.open({ record: true })
      return
    }
    if (!tapSequenceDirty && now - lastTapAt <= DOUBLE_TAP_WINDOW_MS) {
      lastTapAt = 0
      tapSequenceDirty = false
      if (takeActive) {
        // The pair is a stop, and it is unambiguous, so it lands now instead of
        // waiting out a window that only exists to tell a new take from the
        // free voice panel gesture.
        cancelPendingDictation()
        triggerPreferredVoiceHost()
        return
      }
      // Idle, and the pair may still become the free voice panel gesture: the
      // take is asked for once the short grace, not the whole tap window, has
      // passed.
      scheduleDictation()
      return
    }
    lastTapAt = now
    tapSequenceDirty = false
    return
  }

  if (binding.doubleTap) return
  // A single-chord binding has no longer gesture to wait for, so the press is
  // the whole gesture: open the device early, then run the take.
  armPreferredVoiceHost()
  event.preventDefault()
  event.stopPropagation()
  triggerPreferredVoiceHost()
}

/**
 * Ask for dictation once the grace passes with no third press.
 *
 * The dictation gesture and the free voice panel gesture share their first two
 * presses, so the pair cannot act on the second tap: doing so started a recording
 * before the user had finished asking for free voice transcription. The take is
 * therefore held for {@link VOICE_PANEL_GRACE_MS} only, which is short enough
 * that an ordinary double tap still feels immediate.
 */
function scheduleDictation(): void {
  cancelPendingDictation()
  pendingDictation = setTimeout(() => {
    pendingDictation = null
    lastTapAt = 0
    tapSequenceDirty = false
    // The grace is spent, so the pair is dictation and the sequence that would
    // have opened the voice panel is over: a later press starts a new gesture
    // instead of completing one the take already answered.
    tapSequence.reset()
    triggerPreferredVoiceHost()
  }, VOICE_PANEL_GRACE_MS)
}

/** Drop a dictation that a third press, a stray key, or a pointer press cancelled. */
function cancelPendingDictation(): void {
  if (pendingDictation === null) return
  clearTimeout(pendingDictation)
  pendingDictation = null
}

export function initVoiceShortcutListener(): () => void {
  void loadInitialBinding()
  const handleKeyup = (event: KeyboardEvent): void => tapSequence.handleKeyup(event)
  // The held-modifier latch is fed by keyup, and a pointer press or a lost window
  // ends a forming sequence the way a stray keydown does.
  const handleReset = (): void => resetTapFormation()
  window.addEventListener('cio:soundChanged', handleSoundChanged)
  window.addEventListener('keydown', handleKeydown, true)
  window.addEventListener('keyup', handleKeyup, true)
  window.addEventListener('pointerdown', handleReset, true)
  window.addEventListener('blur', handleReset)
  return () => {
    window.removeEventListener('cio:soundChanged', handleSoundChanged)
    window.removeEventListener('keydown', handleKeydown, true)
    window.removeEventListener('keyup', handleKeyup, true)
    window.removeEventListener('pointerdown', handleReset, true)
    window.removeEventListener('blur', handleReset)
  }
}

// ─── Display helpers ────────────────────────────────────────────────────────

const CODE_LABELS: Record<string, string> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Backquote: '`',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Equal: '=',
  Minus: '-',
  Period: '.',
  Quote: "'",
  Semicolon: ';',
  Slash: '/',
  Space: 'Space',
  Tab: 'Tab',
  Enter: 'Enter',
  Escape: 'Esc',
  Backspace: 'Backspace',
  Delete: 'Del',
  Insert: 'Ins',
  Home: 'Home',
  End: 'End',
  PageUp: 'PgUp',
  PageDown: 'PgDn'
}

function keyLabelFromCode(code: string): string {
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter) return letter[1]
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(code)
  if (digit) return digit[1]
  if (/^F\d{1,2}$/.test(code)) return code
  return CODE_LABELS[code] ?? code.replace(/^([A-Za-z]+)/, '$1 ')
}

function modifierLabel(code: string): string {
  switch (code) {
    case 'AltLeft':
      return isMacPlatform() ? '⌥ Option' : 'Left Alt'
    case 'AltRight':
      return isMacPlatform() ? '⌥ Option' : 'Right Alt'
    case 'ControlLeft':
      return isMacPlatform() ? '⌃ Control' : 'Left Ctrl'
    case 'ControlRight':
      return isMacPlatform() ? '⌃ Control' : 'Right Ctrl'
    case 'MetaLeft':
      return isMacPlatform() ? '⌘ Command' : 'Left Win'
    case 'MetaRight':
      return isMacPlatform() ? '⌘ Command' : 'Right Win'
    default:
      return 'Shift'
  }
}

/** Human-readable label for a binding, e.g. "Double-press Left Alt" or "Ctrl + R". */
export function describeVoiceRecordingShortcut(
  binding: VoiceRecordingShortcut = currentBinding
): string {
  if (binding.doubleTap) return `Double-press ${modifierLabel(binding.code)}`
  const mac = isMacPlatform()
  const modifiers: string[] = []
  if (binding.meta) modifiers.push(mac ? '⌘' : 'Super')
  if (binding.ctrl) modifiers.push(mac ? '⌃' : 'Ctrl')
  if (binding.alt) modifiers.push(mac ? '⌥' : 'Alt')
  if (binding.shift) modifiers.push(mac ? '⇧' : 'Shift')
  modifiers.push(keyLabelFromCode(binding.code))
  return modifiers.join(mac ? '' : ' + ')
}
