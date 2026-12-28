<script lang="ts">
  import CodeBlock from '../markdown/CodeBlock.svelte'
  import JsonTreeView from './JsonTreeView.svelte'
  import { parseJsonTree } from './json-preview'

  interface Props {
    path: string
    content: string
  }

  let { path, content }: Props = $props()

  const parsed = $derived(parseJsonTree(content))
</script>

{#if parsed.error}
  <div class="min-h-0 flex-1 overflow-auto p-3">
    <p class="mb-2 text-[0.625rem] text-warning" role="status">
      Showing raw content: {parsed.error}
    </p>
    <CodeBlock code={content} lang="json" />
  </div>
{:else if !parsed.root}
  <div
    class="flex min-h-0 flex-1 items-center justify-center px-6 text-xs text-dimmed"
    role="status"
  >
    This file has no JSON value to preview.
  </div>
{:else}
  {#key parsed}
    <JsonTreeView root={parsed.root} containerIds={parsed.containerIds} {path} {content} />
  {/key}
{/if}
