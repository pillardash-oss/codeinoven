<script lang="ts">
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import { ICON_SIZE } from '$lib/components/icons/cio/scale'

  /**
   * Work the thread handed to its harness and is still waiting on.
   *
   * Opencode promises the model that a backgrounded command "resumes you
   * automatically when the command finishes", then resumes the session itself.
   * Between those two moments the thread's turn is over while a build or a test
   * run is still going, and nothing else on screen would say so: the row reads
   * idle and the shell call it came from is already marked completed. This says
   * it plainly and stops saying it the moment the wake turn starts.
   */
  interface Props {
    count: number
  }

  let { count }: Props = $props()

  const label = $derived(
    count === 1 ? '1 background command running' : `${count} background commands running`
  )
</script>

{#if count > 0}
  <div
    class="mx-auto flex w-full min-w-0 max-w-3xl items-center gap-2 px-4 pb-1.5 text-[0.6875rem] text-muted"
    role="status"
    aria-label={label}
    title="The harness resumes this thread on its own when the command finishes."
  >
    <CioSpinner size={ICON_SIZE.row} class="shrink-0 animate-spin text-primary" />
    <span class="truncate">{label}</span>
    <span class="shrink-0 text-dimmed">· the agent resumes when it finishes</span>
  </div>
{/if}
