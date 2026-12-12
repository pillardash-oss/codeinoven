<script lang="ts">
  import CioTerminal from '@pdslng/cio-icon/CioTerminal.svelte'
  import MediaActivityIndicator from '$lib/components/speech/MediaActivityIndicator.svelte'
  import RecordingIndicator from '$lib/components/speech/RecordingIndicator.svelte'
  import SpeakingIndicator from '$lib/components/speech/SpeakingIndicator.svelte'
  import VoiceSendIndicator from '$lib/components/speech/VoiceSendIndicator.svelte'
  import WaveBars from '$lib/components/speech/WaveBars.svelte'
  import ComputerUseIndicator from './ComputerUseIndicator.svelte'
  import DisplayIndicator from './DisplayIndicator.svelte'
  import EngineeringIndicator from './EngineeringIndicator.svelte'
  import OrchestrationIndicator from './OrchestrationIndicator.svelte'
  import PawnIndicator from './PawnIndicator.svelte'
  import type { ThreadIndicator } from './thread-indicator'

  interface Props {
    /** Which action owns the row's indicator slot right now. */
    indicator: ThreadIndicator
  }

  let { indicator }: Props = $props()
</script>

{#if indicator === 'background'}
  <!-- The thread's turn is over; its harness is still running a command it
       backgrounded and will wake the thread when it finishes. -->
  <span
    class="flex shrink-0 items-center text-muted"
    title="Running a background command: this thread resumes when it finishes"
    aria-label="Running a background command"
  >
    <CioTerminal size={12} />
  </span>
{:else if indicator === 'display'}
  <DisplayIndicator label="This thread has a device on mirror" />
{:else if indicator === 'recording'}
  <RecordingIndicator label="Listening" />
{:else if indicator === 'speaking'}
  <SpeakingIndicator label="Playing audio" />
{:else if indicator === 'transcribing'}
  <WaveBars label="Transcribing" />
{:else if indicator === 'transcribing-send'}
  <VoiceSendIndicator stage="send" label="Transcribing: will send when ready" />
{:else if indicator === 'transcribing-steer'}
  <VoiceSendIndicator stage="steer" label="Transcribing: will steer the running turn" />
{:else if indicator === 'browser-audio'}
  <SpeakingIndicator label="A browser tab on this thread is playing sound" />
{:else if indicator === 'browser-microphone' || indicator === 'browser-camera' || indicator === 'browser-screen'}
  <MediaActivityIndicator
    kind={indicator === 'browser-microphone'
      ? 'microphone'
      : indicator === 'browser-camera'
        ? 'camera'
        : 'screen'}
  />
{:else if indicator === 'engineering'}
  <EngineeringIndicator label="Engineering thread" />
{:else if indicator === 'orchestrator'}
  <OrchestrationIndicator label="Orchestrator: dispatched runs in other projects" />
{:else if indicator === 'pawn'}
  <PawnIndicator label="Pawn agents: this thread spawned worker threads of its own" />
{:else}
  <ComputerUseIndicator label="Agent using the computer" />
{/if}
