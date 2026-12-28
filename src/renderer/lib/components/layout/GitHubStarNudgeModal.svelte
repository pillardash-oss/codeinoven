<script lang="ts">
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import CioStar from '@pdslng/cio-icon/CioStar.svelte'
  import Modal from '$lib/components/ui/Modal.svelte'
  import { openInBrowser } from '$lib/open-in-browser'
  import { githubStarNudge } from '$lib/stores/github-star-nudge.svelte'
  import { GITHUB_URL } from '$shared/brand'
  import { toast } from 'svelte-sonner'

  let opening = $state(false)
  const open = $derived(githubStarNudge.open)

  function remindLater(): void {
    githubStarNudge.remindLater()
  }

  async function leaveStar(): Promise<void> {
    if (opening) return
    opening = true
    try {
      await openInBrowser(GITHUB_URL, 'global')
      githubStarNudge.markStarred()
    } catch {
      toast.error('Could not open GitHub')
    } finally {
      opening = false
    }
  }
</script>

<Modal
  {open}
  title="Star CodeInOven on GitHub"
  description="Support the open-source project with a star on GitHub"
  onClose={remindLater}
  contentClass="overflow-y-auto p-0"
>
  <div class="relative overflow-hidden border-b border-border bg-app px-6 py-8">
    <div class="pointer-events-none absolute inset-0" aria-hidden="true">
      <CioStar size={10} class="absolute left-[14%] top-[24%] text-accent/40" />
      <CioStar size={14} class="absolute right-[15%] top-[17%] text-accent/25" />
      <CioStar size={8} class="absolute bottom-[20%] left-[22%] text-muted/35" />
      <CioStar size={11} class="absolute bottom-[25%] right-[23%] text-muted/35" />
    </div>

    <div class="relative flex flex-col items-center text-center">
      <div
        class="flex h-16 w-16 items-center justify-center border border-accent/60 bg-surface shadow-sm"
      >
        <CioStar size={30} class="fill-current text-accent" />
      </div>

      <p class="mt-5 max-w-sm text-sm leading-relaxed text-muted">
        CodeInOven is free and open source. If it is helping with your work, a star on GitHub helps
        more developers find it and supports what we build next.
      </p>

      <div
        class="mt-4 inline-flex max-w-full items-center gap-2 border border-border bg-surface px-3 py-1.5"
      >
        <svg
          viewBox="0 0 16 16"
          class="h-3.5 w-3.5 shrink-0 fill-current text-foreground"
          aria-hidden="true"
        >
          <path
            d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
          />
        </svg>
        <span class="truncate text-xs font-medium text-muted">pillardash-oss/codeinoven</span>
      </div>
    </div>
  </div>

  {#snippet footer()}
    <button
      type="button"
      data-modal-dismiss
      class="border bg-elevated px-3 py-2 text-sm font-medium hover:bg-overlay"
      onclick={remindLater}
    >
      Remind me in 2 days
    </button>
    <button
      type="button"
      data-modal-primary
      class="inline-flex items-center gap-2 bg-primary px-3 py-2 text-sm font-semibold text-on-primary hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
      disabled={opening}
      onclick={() => void leaveStar()}
    >
      {#if opening}
        <CioSpinner size={14} class="animate-spin" />
      {:else}
        <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 fill-current" aria-hidden="true">
          <path
            d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
          />
        </svg>
      {/if}
      <span>Leave a star</span>
    </button>
  {/snippet}
</Modal>
