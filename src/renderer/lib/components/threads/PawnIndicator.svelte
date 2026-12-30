<script lang="ts">
  import AssistantIcon from '../icons/cio/AssistantIcon.svelte'

  interface Props {
    /** Action-specific description, used for both `title` and `aria-label`. */
    label: string
    size?: number
  }

  let { label, size = 13 }: Props = $props()
</script>

<!-- The pawn mark shares the thread row's indicator slot but wears the distinct
     assistant/pawn glyph rather than the nested sub-agent glyph. -->
<span
  class="flex h-3.5 w-3.5 shrink-0 items-center justify-center"
  role="status"
  aria-label={label}
  title={label}
>
  <AssistantIcon mark="agent" {size} class="text-muted" aria-hidden="true" />
</span>
