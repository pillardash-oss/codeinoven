<script lang="ts">
  import CioBrowser from '@pdslng/cio-icon/CioBrowser.svelte'
  import CioChat from '@pdslng/cio-icon/CioChat.svelte'
  import CioDebugger from '@pdslng/cio-icon/CioDebugger.svelte'
  import CioFolder from '@pdslng/cio-icon/CioFolder.svelte'
  import CioMemory from '@pdslng/cio-icon/CioMemory.svelte'
  import type { ToastOverlaySubject } from '$shared/browser-overlay'
  import { ASSISTANT_ICON_FALLBACK_COLOR, AssistantDefaultIcon } from '$lib/assistant-icons'

  interface Props {
    subject: ToastOverlaySubject
    size?: number
    class?: string
  }

  let { subject, size = 12, class: className = '' }: Props = $props()
</script>

<span class="inline-flex shrink-0 items-center justify-center {className}" aria-hidden="true">
  {#if subject.iconUrl}
    <img
      src={subject.iconUrl}
      alt=""
      width={size}
      height={size}
      class="object-contain"
      draggable="false"
    />
  {:else if subject.kind === 'assistant'}
    <AssistantDefaultIcon {size} style="color: {subject.color ?? ASSISTANT_ICON_FALLBACK_COLOR}" />
  {:else if subject.kind === 'chat'}
    <CioChat {size} class="text-muted" />
  {:else if subject.kind === 'browser'}
    <CioBrowser {size} class="text-muted" />
  {:else if subject.kind === 'memory'}
    <CioMemory {size} class="text-muted" />
  {:else if subject.kind === 'system'}
    <CioDebugger {size} class="text-muted" />
  {:else}
    <CioFolder {size} class="text-muted" />
  {/if}
</span>
