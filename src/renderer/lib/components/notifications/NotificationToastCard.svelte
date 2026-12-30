<script lang="ts">
  import CioClose from '@pdslng/cio-icon/CioClose.svelte'
  import type { ToastOverlayNotification } from '$shared/browser-overlay'
  import NotificationStatusIcon from '$lib/components/notifications/NotificationStatusIcon.svelte'
  import NotificationSubjectMark from '$lib/components/notifications/NotificationSubjectMark.svelte'

  interface Props {
    notification: ToastOverlayNotification
    actionLabel?: string
    onAction?: () => void
    onDismiss?: () => void
    closeToast?: () => void
  }

  let { notification, actionLabel, onAction, onDismiss, closeToast }: Props = $props()
</script>

<div
  class="relative flex max-h-36 w-full flex-col overflow-hidden border border-border bg-surface p-2.5 text-foreground shadow-lg"
  role="status"
>
  <div class="flex min-h-0 flex-1 items-start gap-2 overflow-hidden">
    <NotificationStatusIcon kind={notification.status} size={16} class="mt-0.5" />
    <div class="min-h-0 min-w-0 flex-1 overflow-hidden">
      <div class="flex min-w-0 items-center gap-1.5 pr-5">
        <span class="truncate text-xs leading-snug font-semibold">{notification.title}</span>
      </div>
      <p class="mt-0.5 line-clamp-2 text-[0.6875rem] leading-relaxed text-muted">
        {notification.body}
      </p>
      {#if notification.details?.trim()}
        <p
          class="mt-1 line-clamp-2 border border-border bg-app px-1.5 py-1 text-[0.625rem] leading-relaxed whitespace-pre-wrap text-muted"
        >
          {notification.details}
        </p>
      {/if}
    </div>
  </div>
  <div class="mt-1.5 flex shrink-0 items-center justify-between gap-2">
    <span class="flex min-w-0 items-center gap-1.5 text-[0.625rem] text-dimmed">
      <NotificationSubjectMark subject={notification.subject} size={12} />
      <span class="truncate">{notification.subject.name}</span>
    </span>
    {#if actionLabel}
      <button
        type="button"
        class="shrink-0 bg-primary px-2 py-1 text-[0.6875rem] font-medium text-on-primary transition-colors hover:bg-primary-hover"
        onclick={() => onAction?.()}
      >
        {actionLabel}
      </button>
    {/if}
  </div>
  <button
    type="button"
    class="absolute top-1.5 right-1.5 flex h-5 w-5 items-center justify-center text-dimmed transition-colors hover:bg-elevated hover:text-foreground"
    aria-label="Dismiss notification"
    title="Dismiss notification"
    onclick={() => {
      onDismiss?.()
      closeToast?.()
    }}
  >
    <CioClose size={11} />
  </button>
</div>
