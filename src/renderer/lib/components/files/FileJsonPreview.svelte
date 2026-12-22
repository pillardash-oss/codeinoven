<script lang="ts">
  import { beautifyFileContent } from '$lib/file-beautify'
  import CodeBlock from '../markdown/CodeBlock.svelte'

  interface Props {
    path: string
    content: string
  }

  let { path, content }: Props = $props()

  /**
   * Lay the document out for reading without rewriting what it says. The
   * formatter preserves object key order, comments and string escapes; a file
   * that does not parse still shows its raw content with the parser's reason.
   */
  const preview = $derived.by(() => {
    const outcome = beautifyFileContent(path, content)
    if (outcome.status === 'formatted') return { text: outcome.text, error: null }
    if (outcome.status === 'invalid') return { text: content, error: outcome.message }
    return { text: content, error: null }
  })
</script>

<div class="min-h-0 flex-1 overflow-auto p-3" data-region="json-preview">
  {#if preview.error}
    <p class="mb-2 flex items-start gap-1.5 text-[0.625rem] text-warning" role="status">
      <span>Showing raw content: {preview.error}</span>
    </p>
  {/if}
  <CodeBlock code={preview.text} lang="json" />
</div>
