<script lang="ts">
  import DiffHunkList from '../files/DiffHunkList.svelte'
  import DiffRows from '../files/DiffRows.svelte'
  import FileTypeIcon from '../files/FileTypeIcon.svelte'
  import DiffLayoutToggle from '../ui/DiffLayoutToggle.svelte'
  import { diffDetailsFromLines } from '../files/file-diff'
  import { appConfigState } from '$lib/stores/app-config.svelte'
  import { diffLayoutState, diffLayoutToggleLabel } from '$lib/stores/diff-layout.svelte'
  import type { ToolFileDiff } from './tool-diff'

  interface Props {
    diffs: ToolFileDiff[]
    /** True while the call is still in flight, so the preview is clamped to 120 lines. */
    ongoing?: boolean
  }

  let { diffs, ongoing = false }: Props = $props()

  const ONGOING_PREVIEW_LINES = 120

  const maxDiffLines = $derived(appConfigState.maxDiffLines)
  const files = $derived(
    diffs.map((diff, index) => ({
      key: `${diff.path}:${index}`,
      diff,
      additions: diff.lines.filter((line) => line.kind === 'added').length,
      deletions: diff.lines.filter((line) => line.kind === 'deleted').length,
      details: ongoing ? null : diffDetailsFromLines(diff.lines)
    }))
  )
</script>

<div class="space-y-2">
  {#each files as file (file.key)}
    {@const diff = file.diff}
    <section class="overflow-hidden border border-border bg-app">
      <div class="flex h-8 items-center gap-2 border-b border-border px-2.5">
        <FileTypeIcon path={diff.path} size={13} />
        <span class="min-w-0 flex-1 truncate font-mono text-[0.625rem] text-muted">{diff.path}</span
        >
        <span class="font-mono text-[0.625rem] tabular-nums text-success">+{file.additions}</span>
        <span class="font-mono text-[0.625rem] tabular-nums text-danger">−{file.deletions}</span>
        <DiffLayoutToggle title={diffLayoutToggleLabel(diffLayoutState.layout)} size={12} />
      </div>
      <div
        class="max-h-72 overflow-x-hidden overflow-y-auto py-1 font-mono text-[0.6875rem] leading-5"
      >
        {#if file.details}
          <DiffHunkList details={file.details} {maxDiffLines} />
        {:else}
          <DiffRows lines={diff.lines.slice(0, ONGOING_PREVIEW_LINES)} paneLabels />
        {/if}
      </div>
      {#if ongoing && diff.lines.length > ONGOING_PREVIEW_LINES}
        <p class="border-t border-border px-2.5 py-1.5 text-[0.5625rem] text-warning">
          Diff preview limited to {ONGOING_PREVIEW_LINES} lines while the tool is running
        </p>
      {:else if diff.truncated}
        <p class="border-t border-border px-2.5 py-1.5 text-[0.5625rem] text-warning">
          Diff preview truncated — the recorded change is too large to show in full
        </p>
      {/if}
    </section>
  {/each}
</div>
