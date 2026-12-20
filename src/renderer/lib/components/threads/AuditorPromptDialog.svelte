<script lang="ts">
  import Modal from '$lib/components/ui/Modal.svelte'

  interface Props {
    title: string
    description?: string
    prompt: string
    defaultPrompt: string
    confirmLabel: string
    confirmTitle: string
    onClose: () => void
    onConfirm: (prompt: string | undefined) => void
  }

  let {
    title,
    description = '',
    prompt,
    defaultPrompt,
    confirmLabel,
    confirmTitle,
    onClose,
    onConfirm
  }: Props = $props()

  // Mounted per open, so the saved prompt seeds a fresh draft.
  // svelte-ignore state_referenced_locally
  let draft = $state(prompt)

  function confirm(): void {
    const trimmed = draft.trim()
    onConfirm(trimmed === '' || trimmed === defaultPrompt.trim() ? undefined : trimmed)
  }
</script>

<Modal open {title} size="lg" {onClose}>
  <div class="space-y-4">
    {#if description}
      <p class="text-sm leading-relaxed text-muted">{description}</p>
    {/if}
    <div>
      <label class="mb-2 block text-xs font-semibold text-foreground" for="auditor-prompt-editor"
        >Auditor prompt</label
      >
      <textarea
        id="auditor-prompt-editor"
        class="min-h-72 w-full resize-y border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-primary"
        bind:value={draft}
        spellcheck="false"></textarea>
      <p class="mt-2 text-[0.625rem] leading-relaxed text-dimmed">
        The audit context (specification, Assignment scope or thread transcript) is appended
        automatically. Clear the editor to restore the default prompt.
      </p>
    </div>
  </div>

  {#snippet footer()}
    <button
      type="button"
      class="px-3 py-2 text-sm text-muted transition-colors hover:bg-elevated"
      title="Discard the prompt changes"
      onclick={onClose}
    >
      Cancel
    </button>
    <button
      type="button"
      data-modal-primary
      class="bg-primary px-4 py-2 text-sm font-medium text-on-primary transition-colors hover:bg-primary-hover disabled:pointer-events-none disabled:opacity-60"
      title={confirmTitle}
      onclick={confirm}
    >
      {confirmLabel}
    </button>
  {/snippet}
</Modal>
