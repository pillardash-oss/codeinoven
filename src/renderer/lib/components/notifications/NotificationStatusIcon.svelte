<script lang="ts">
  import CioAttention from '@pdslng/cio-icon/CioAttention.svelte'
  import CioChat from '@pdslng/cio-icon/CioChat.svelte'
  import CioCheckCircle from '@pdslng/cio-icon/CioCheckCircle.svelte'
  import CioClock from '@pdslng/cio-icon/CioClock.svelte'
  import CioCrossCircle from '@pdslng/cio-icon/CioCrossCircle.svelte'
  import CioFileCheck from '@pdslng/cio-icon/CioFileCheck.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import type { ToastOverlayStatusKind } from '$shared/browser-overlay'

  interface Props {
    kind: ToastOverlayStatusKind
    size?: number
    title?: string
    class?: string
  }

  let { kind, size = 12, title, class: className = '' }: Props = $props()

  const COLORS: Record<ToastOverlayStatusKind, string> = {
    completed: 'var(--color-success)',
    'chat-completed': 'var(--color-chat-success)',
    attention: 'var(--color-warning)',
    spec: 'var(--color-thread-spec)',
    error: 'var(--color-danger)',
    working: 'var(--color-thread-working)',
    missed: 'var(--color-missed)',
    'system-error': 'var(--color-danger)',
    'system-warning': 'var(--color-warning)'
  }

  const labels: Record<ToastOverlayStatusKind, string> = {
    completed: 'Complete',
    'chat-completed': 'Chat reply ready',
    attention: 'Needs attention',
    spec: 'Spec ready',
    error: 'Error',
    working: 'Working',
    missed: 'Missed run',
    'system-error': 'Error',
    'system-warning': 'Warning'
  }

  const color = $derived(COLORS[kind])
  const label = $derived(title ?? labels[kind])
</script>

<span
  class="inline-flex shrink-0 items-center justify-center {className}"
  style="color: {color}"
  role="img"
  aria-label={label}
  title={label}
>
  {#if kind === 'completed'}
    <CioCheckCircle {size} />
  {:else if kind === 'chat-completed'}
    <CioChat {size} />
  {:else if kind === 'attention' || kind === 'system-warning'}
    <CioAttention {size} />
  {:else if kind === 'spec'}
    <CioFileCheck {size} />
  {:else if kind === 'error' || kind === 'system-error'}
    <CioCrossCircle {size} />
  {:else if kind === 'missed'}
    <CioClock {size} />
  {:else}
    <CioSpinner {size} class="motion-safe:animate-spin" />
  {/if}
</span>
