<script lang="ts">
  import CioCheck from '@pdslng/cio-icon/CioCheck.svelte'
  import CioChevronDown from '@pdslng/cio-icon/CioChevronDown.svelte'
  import CioChevronsDown from '@pdslng/cio-icon/CioChevronsDown.svelte'
  import CioChevronsUp from '@pdslng/cio-icon/CioChevronsUp.svelte'
  import CioCopy from '@pdslng/cio-icon/CioCopy.svelte'
  import { SvelteSet } from 'svelte/reactivity'
  import { copyText } from '$lib/copy-text'
  import { beautifyFileContent } from '$lib/file-beautify'
  import {
    flattenJsonTree,
    jsonCountSummary,
    jsonRootSummary,
    type JsonTreeNode
  } from './json-preview'

  interface Props {
    root: JsonTreeNode
    containerIds: string[]
    path: string
    content: string
  }

  let { root, containerIds, path, content }: Props = $props()

  const expanded = new SvelteSet<string>()
  const rows = $derived(flattenJsonTree(root, expanded))
  const allExpanded = $derived(
    containerIds.length > 0 && containerIds.every((id) => expanded.has(id))
  )
  const anyExpanded = $derived(containerIds.some((id) => expanded.has(id)))

  let copied = $state(false)
  let copyResetTimer: ReturnType<typeof setTimeout> | undefined

  $effect(() => () => clearTimeout(copyResetTimer))

  function toggle(id: string): void {
    if (expanded.has(id)) expanded.delete(id)
    else expanded.add(id)
  }

  function expandAll(): void {
    for (const id of containerIds) expanded.add(id)
  }

  function collapseAll(): void {
    expanded.clear()
  }

  async function copy(): Promise<void> {
    try {
      const outcome = beautifyFileContent(path, content)
      const text = outcome.status === 'formatted' ? outcome.text : content
      await copyText(text, null)
      copied = true
      clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => (copied = false), 1500)
    } catch {
      // Clipboard unavailable: the button simply stays idle.
    }
  }

  function labelClass(kind: 'key' | 'index' | null): string {
    return kind === 'key' ? 'json-key' : 'text-dimmed'
  }

  function valueClass(type: string): string {
    if (type === 'string') return 'json-string'
    if (type === 'number') return 'json-number'
    return 'json-literal'
  }

  function containerHasChildren(type: string, count: number): boolean {
    return (type === 'object' || type === 'array') && count > 0
  }
</script>

<div class="flex min-h-0 flex-1 flex-col bg-surface">
  <div class="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
    <div class="flex min-w-0 items-center gap-2">
      <span class="font-mono text-[0.625rem] uppercase tracking-wide text-dimmed">JSON</span>
      <span class="truncate text-[0.625rem] text-muted">{jsonRootSummary(root)}</span>
    </div>
    <div class="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        class="flex h-6 w-6 items-center justify-center text-dimmed transition-colors hover:bg-elevated hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-dimmed"
        aria-label="Expand all JSON nodes"
        title="Expand all"
        disabled={allExpanded || containerIds.length === 0}
        onclick={expandAll}
      >
        <CioChevronsDown size={12} />
      </button>
      <button
        type="button"
        class="flex h-6 w-6 items-center justify-center text-dimmed transition-colors hover:bg-elevated hover:text-foreground disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-dimmed"
        aria-label="Collapse all JSON nodes"
        title="Collapse all"
        disabled={!anyExpanded}
        onclick={collapseAll}
      >
        <CioChevronsUp size={12} />
      </button>
      <button
        type="button"
        class="flex h-6 w-6 items-center justify-center text-dimmed transition-colors hover:bg-elevated hover:text-foreground"
        aria-label="Copy formatted JSON"
        title="Copy formatted JSON"
        onclick={() => void copy()}
      >
        {#if copied}
          <CioCheck size={12} class="text-success" />
        {:else}
          <CioCopy size={12} />
        {/if}
      </button>
    </div>
  </div>

  <div class="min-h-0 flex-1 overflow-auto py-1.5" role="tree" aria-label="JSON structure">
    {#each rows as entry (entry.id)}
      {#if containerHasChildren(entry.type, entry.count)}
        {@const isExpanded = expanded.has(entry.id)}
        <button
          type="button"
          role="treeitem"
          aria-level={entry.depth + 1}
          aria-selected="false"
          aria-expanded={isExpanded}
          class="flex w-full min-w-0 items-center gap-1.5 py-[3px] pr-3 text-left font-mono text-xs leading-5 transition-colors hover:bg-elevated"
          style={`padding-left: ${12 + entry.depth * 18}px`}
          title={`${isExpanded ? 'Collapse' : 'Expand'} ${entry.label ?? 'value'}`}
          onclick={() => toggle(entry.id)}
        >
          <CioChevronDown
            size={11}
            class={['shrink-0 text-dimmed transition-transform', !isExpanded && '-rotate-90']}
          />
          {#if entry.label !== null}
            <span class={['shrink-0', labelClass(entry.labelKind)]}>{entry.label}</span>
            <span class="shrink-0 text-dimmed">:</span>
          {/if}
          <span class="shrink-0 text-muted">{entry.type === 'object' ? 'Object' : 'Array'}</span>
          <span class="truncate text-dimmed">· {jsonCountSummary(entry)}</span>
        </button>
      {:else}
        <div
          role="treeitem"
          aria-level={entry.depth + 1}
          aria-selected="false"
          class="flex min-w-0 items-start gap-1.5 py-[3px] pr-3 font-mono text-xs leading-5"
          style={`padding-left: ${12 + entry.depth * 18}px`}
        >
          <span class="h-5 w-[11px] shrink-0" aria-hidden="true"></span>
          {#if entry.label !== null}
            <span class={['shrink-0', labelClass(entry.labelKind)]}>{entry.label}</span>
            <span class="shrink-0 text-dimmed">:</span>
          {/if}
          {#if entry.type === 'object' || entry.type === 'array'}
            <span class="text-muted">{entry.type === 'object' ? '{}' : '[]'}</span>
          {:else}
            <span class={['min-w-0 flex-1 break-words whitespace-pre-wrap', valueClass(entry.type)]}
              >{entry.text}</span
            >
          {/if}
        </div>
      {/if}
    {/each}
  </div>
</div>

<style>
  .json-key {
    color: var(--syntax-attr);
  }

  .json-string {
    color: var(--syntax-string);
  }

  .json-number {
    color: var(--syntax-number);
  }

  .json-literal {
    color: var(--syntax-keyword);
  }
</style>
