<script lang="ts">
  import CioArrowUp from '@pdslng/cio-icon/CioArrowUp.svelte'
  import CioShield from '@pdslng/cio-icon/CioShield.svelte'
  import Switch from '../ui/Switch.svelte'
  import { inlineEdits } from '../threads/inline-edits.svelte'
  let {
    canPlan,
    planning,
    disabled,
    onChange
  }: {
    canPlan: boolean
    planning: boolean
    disabled: boolean
    onChange: (plan: boolean) => void
  } = $props()
  let open = $state(false)
  const triggerId = $props.id()
  function close() {
    open = false
    document.getElementById(triggerId)?.focus()
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (open && event.key === 'Escape') close()
  }}
/>
<div class="relative shrink-0">
  <button
    type="button"
    id={triggerId}
    class="flex h-8 items-center gap-1 px-2 text-[0.6875rem] text-muted hover:bg-elevated hover:text-foreground"
    aria-expanded={open}
    title={canPlan ? 'Thread mode' : 'Edit display options'}
    onclick={() => (open = !open)}
  >
    {#if !canPlan}Edits{:else if planning}<CioShield size={12} />Read-only{:else}<CioArrowUp
        size={12}
      />Write{/if}
  </button>
  {#if open}
    <button
      type="button"
      class="fixed inset-0 z-30 cursor-default"
      tabindex="-1"
      title="Close mode menu"
      aria-label="Close mode menu"
      onclick={close}
    ></button>
    <div class="absolute bottom-9 left-0 z-40 w-48 border bg-surface p-1 text-xs shadow-lg">
      {#each canPlan ? [true, false] : [] as readOnly (readOnly)}
        <button
          type="button"
          {disabled}
          aria-pressed={planning === readOnly}
          class="flex w-full items-center gap-2 px-2 py-1.5 text-muted hover:bg-elevated aria-pressed:font-medium aria-pressed:text-foreground disabled:opacity-50"
          onclick={() => {
            close()
            onChange(readOnly)
          }}
        >
          {#if readOnly}<CioShield size={12} />Read-only{:else}<CioArrowUp size={12} />Write{/if}
        </button>
      {/each}
      {#if canPlan && disabled}<p class="px-2 py-1 text-dimmed">
          Finish the turn to switch modes.
        </p>{/if}
      <div class="border-t p-2">
        <Switch
          label="Show edits inline"
          checked={inlineEdits.enabled}
          onchange={inlineEdits.set}
        />
      </div>
    </div>
  {/if}
</div>
