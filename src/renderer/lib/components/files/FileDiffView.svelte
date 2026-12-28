<script lang="ts">
  import type { TurnCheckpointFileDiff } from '$shared/types'
  import { FileDiffState } from './file-diff-state.svelte'
  import DiffHunkList from './DiffHunkList.svelte'
  import type { DiffDetails } from './file-diff'
  import { appConfigState } from '$lib/stores/app-config.svelte'

  interface Props {
    diff: TurnCheckpointFileDiff
    /** Reuse worker results supplied by the owning panel. */
    preparedDetails?: DiffDetails | null
    /** Caps the height of the scrollable diff area (e.g. "24rem"). */
    maxHeight?: string
  }

  let { diff, preparedDetails = null, maxHeight = undefined }: Props = $props()
  const computation = new FileDiffState(() =>
    diff.binary || preparedDetails
      ? null
      : {
          before: diff.before,
          after: diff.after,
          beforeStartLine: diff.beforeStartLine,
          afterStartLine: diff.afterStartLine
        }
  )
  const emptyDetails: DiffDetails = { lines: [], hunks: [], additions: 0, deletions: 0 }
  let details = $derived(preparedDetails ?? computation.details ?? emptyDetails)
  let maxDiffLines = $derived(appConfigState.maxDiffLines)
</script>

{#if diff.contentUnavailable}
  <div class="flex h-full items-center justify-center px-6 text-center">
    <p class="text-xs text-dimmed" role="note">
      The checkpoint no longer holds this file's content, so its diff cannot be shown.
    </p>
  </div>
{:else if diff.binary}
  <div class="flex h-full items-center justify-center px-6 text-center">
    <p class="text-xs text-dimmed">Binary file · content preview unavailable.</p>
  </div>
{:else}
  <div
    class="flex h-full min-h-0 min-w-0 flex-col bg-app"
    style={maxHeight ? `max-height:${maxHeight}` : undefined}
  >
    <div
      class="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto py-1 font-mono text-[0.6875rem] leading-5"
    >
      {#if !preparedDetails && computation.error}
        <p class="px-3 py-4 text-center text-muted" role="note">{computation.error}</p>
      {:else if !preparedDetails && !computation.details}
        <p class="px-3 py-4 text-center text-dimmed" role="status">Computing diff…</p>
      {:else if details.hunks.length === 0}
        <p class="px-3 py-4 text-center text-dimmed">No textual changes.</p>
      {:else}
        <DiffHunkList {details} {maxDiffLines} />
      {/if}
    </div>
  </div>
{/if}
