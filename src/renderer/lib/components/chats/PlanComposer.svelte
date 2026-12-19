<script lang="ts">
  import { invoke } from '$lib/ipc.svelte'
  import type { ThreadSettings } from '$shared/types'
  import ComposerModePicker from './ComposerModePicker.svelte'
  let {
    projectId,
    threadId,
    settings,
    disabled,
    onChange,
    implement
  }: {
    projectId: string
    threadId: string
    settings: ThreadSettings
    disabled: boolean
    onChange: (plan: boolean) => void
    implement: (text: string) => void
  } = $props()
  const id = `plan-${crypto.randomUUID()}`
  let draft = $state('')
  let pending = $state(false)
  let error = $state('')
  let answer = $state('')
  let question = $state('')
  async function ask() {
    if (pending || disabled || !draft.trim()) return
    pending = true
    error = ''
    try {
      const reply = await invoke(
        'agent:sendTemporaryPrompt',
        projectId,
        threadId,
        id,
        $state.snapshot(settings),
        draft,
        [],
        [],
        undefined,
        undefined,
        undefined
      )
      const text = reply.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n\n')
        .trim()
      if (!text) throw new Error('No plan returned. Try again.')
      answer = text
      question = draft
      draft = ''
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason)
    } finally {
      pending = false
    }
  }
</script>

<div class="chat-composer relative z-40 border bg-surface text-xs">
  {#if answer}<div class="max-h-[38vh] overflow-auto border-b p-3 whitespace-pre-wrap select-text">
      <p class="mb-2 text-muted">{question}</p>
      {answer}
    </div>{/if}
  {#if error}<p role="alert" class="p-2 text-danger">{error}</p>{/if}
  <textarea
    class="w-full resize-y bg-transparent p-3 text-sm"
    aria-label="Plan request"
    placeholder={answer ? 'Ask for a revision…' : 'What should CIO plan?'}
    bind:value={draft}
    disabled={disabled || pending}
    onkeydown={(event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault()
        void ask()
      }
    }}></textarea>
  <div class="flex flex-wrap items-center gap-2 p-1">
    <ComposerModePicker planning disabled={pending || disabled} {onChange} />
    <span class="mr-auto text-muted" role="status">{pending ? 'Planning…' : 'Read only'}</span>
    {#if answer && !draft.trim() && !error}
      <button
        class="bg-primary px-3 py-1.5 text-on-primary"
        disabled={pending || disabled}
        onclick={() => implement(answer)}>Implement plan</button
      >
    {:else}
      <button
        class="px-3 py-1.5 hover:bg-elevated disabled:text-muted"
        disabled={disabled || pending || !draft.trim()}
        onclick={ask}>{answer ? 'Revise plan' : 'Send'}</button
      >
    {/if}
  </div>
</div>
