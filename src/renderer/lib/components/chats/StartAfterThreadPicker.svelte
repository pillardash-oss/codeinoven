<script lang="ts">
  import { loadCachedPanelModule } from '$lib/lazy-panel'
  import CioChat from '@pdslng/cio-icon/CioChat.svelte'
  import CioClock from '@pdslng/cio-icon/CioClock.svelte'
  import type { Thread } from '$shared/types'
  import { isOrchestrationChildThread } from '$shared/types'
  import { invoke } from '$lib/ipc.svelte'
  import { isThreadLiveWorking, statusBadgeForThread } from '$lib/thread-status-badge'
  import { effectiveThreadTitle } from '$lib/stores/draft-label'
  import type { ActionDefinition, ActionSelection } from '$lib/actions'

  interface Props {
    open: boolean
    projectId: string | null
    currentThreadId: string
    /** Threads already selected   hidden/disabled so the user can keep adding. */
    selectedIds?: string[]
    onSelect: (thread: Thread) => void
    onClose: () => void
  }

  let { open, projectId, currentThreadId, selectedIds = [], onSelect, onClose }: Props = $props()

  let threads = $state<Thread[]>([])
  let loading = $state(false)
  let requestId = 0

  /** The one live-working rule, so a thread parked on the user reads as
   *  "Needs attention" here instead of as work in progress. */
  function isLiveWorking(thread: Thread): boolean {
    return isThreadLiveWorking(thread)
  }

  function isCandidate(thread: Thread): boolean {
    if (thread.id === currentThreadId || thread.archived || isOrchestrationChildThread(thread)) {
      return false
    }
    if (isLiveWorking(thread)) return true
    if (thread.status === 'completed' && !thread.read) return true
    // The picker intentionally includes every non-draft, non-completed state,
    // plus unread completions: working threads and anything needing attention.
    return thread.status !== 'created' && thread.status !== 'completed'
  }

  function stageLabel(thread: Thread): string {
    if (isLiveWorking(thread)) {
      if (thread.status === 'planning') return 'Working · planning'
      return 'Working'
    }
    if (thread.status === 'spec') return 'Spec ready'
    if (thread.status === 'working-paused') return 'Working paused · retry scheduled'
    if (thread.status === 'awaiting_approval') return 'Needs attention · approval'
    if (thread.status === 'failed') return 'Needs attention · error'
    if (thread.status === 'interrupted') return 'Needs attention · interrupted'
    return 'Needs attention'
  }

  $effect(() => {
    if (!open || !projectId) return
    const activeRequest = ++requestId
    loading = true
    void invoke('thread:list', projectId)
      .then((result) => {
        if (activeRequest !== requestId) return
        threads = result.filter(isCandidate).sort((left, right) => {
          const leftWorking = isLiveWorking(left)
          const rightWorking = isLiveWorking(right)
          if (leftWorking !== rightWorking) return leftWorking ? -1 : 1
          return right.lastActivity - left.lastActivity
        })
        loading = false
      })
      .catch(() => {
        if (activeRequest !== requestId) return
        threads = []
        loading = false
      })
  })

  let actions = $derived<ActionDefinition[]>(
    threads.map((thread) => {
      const liveWorking = isLiveWorking(thread)
      const status = statusBadgeForThread(thread, liveWorking)
      // A fresh thread with a draft or a queued message reads by that label,
      // the same title the sidebar shows, instead of "New Thread".
      const title = effectiveThreadTitle(thread)
      return {
        id: `start-after:${thread.id}`,
        title,
        description: stageLabel(thread),
        category: 'thread',
        source: {
          id: `project:${thread.projectId}`,
          label: 'This project',
          kind: 'app'
        },
        icon: liveWorking ? CioChat : CioClock,
        ...(status ? { status } : {}),
        keywords: [
          stageLabel(thread),
          thread.title,
          ...(title !== thread.title ? [title] : []),
          'working',
          'attention',
          'start after'
        ],
        disabledReason: selectedIds.includes(thread.id) ? 'Already selected' : undefined
      }
    })
  )

  function selectThread(selection: ActionSelection): void {
    const threadId = selection.action.id.slice('start-after:'.length)
    const thread = threads.find((candidate) => candidate.id === threadId)
    if (thread) onSelect(thread)
  }
</script>

<!-- The picker is a dialog palette, so its module is only needed once it is
     open. Deferring the import is what keeps CommandPalette out of the
     first-paint chunk: this component is reachable from the composer and the
     thread view, both of which render on the first screen. -->
{#if open}
  {#await loadCachedPanelModule('module:lib/components/actions/CommandPalette.svelte', () => import('../actions/CommandPalette.svelte')) then { default: CommandPalette }}
    <CommandPalette
      {open}
      {actions}
      title="Start after threads"
      placeholder="Search working or attention threads…"
      emptyLabel={loading ? 'Loading active threads…' : 'No working or attention threads'}
      headerIcon={CioClock}
      headerIconBadge
      headerIconBadgeClass="border-info/25 bg-info/10 text-info"
      closeOnSelect={false}
      onSelect={selectThread}
      {onClose}
      shortcutLabel="ESC"
    />
  {/await}
{/if}
