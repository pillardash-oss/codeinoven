<script lang="ts">
  import { invoke } from '$lib/ipc.svelte'
  import { threadChangesState } from '$lib/stores/thread-changes.svelte'
  import InlineToolDiff from './InlineToolDiff.svelte'
  import { checkpointToolDiff } from './tool-diff'
  let { projectId, threadId }: { projectId: string; threadId: string } = $props()
  const live = $derived(threadChangesState.live)
  const current = $derived(
    live?.projectId === projectId && live.threadId === threadId ? live : null
  )
  let expanded = $state(true)
  const previews = $derived(
    current && expanded
      ? current.changes
          .filter((file) => !file.binary)
          .slice(-3)
          .map((file) => ({ path: file.path, content: load(current.id, file.path) }))
      : []
  )
  async function load(id: string, path: string) {
    const diff = await invoke('checkpoint:liveDiff', projectId, threadId, id, path)
    return checkpointToolDiff(diff)
  }
</script>

{#if current?.changes.length}
  <button
    type="button"
    aria-expanded={expanded}
    class="py-1 text-xs text-muted hover:text-foreground"
    onclick={() => (expanded = !expanded)}
    >Changes this turn ({current.changes.length}) · {expanded ? 'Hide' : 'Show'}</button
  >
  {#if expanded}
    <div class="max-h-64 overflow-auto">
      {#each previews as preview (preview.path)}
        {#await preview.content then diff}
          {#if diff}<InlineToolDiff diffs={[diff]} />{:else}<p class="text-xs text-muted">
              {preview.path} · No preview
            </p>{/if}
        {:catch}<p class="text-xs text-muted">{preview.path} · Preview unavailable</p>{/await}
      {/each}
      {#if current.changes.length > previews.length}<p class="text-xs text-muted">
          See all files in Changes.
        </p>{/if}
    </div>
  {/if}
{/if}
