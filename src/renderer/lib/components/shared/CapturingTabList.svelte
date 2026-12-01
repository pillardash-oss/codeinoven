<script lang="ts">
  import type { CloseConfirmationTab } from '$shared/ipc-contract'

  interface Props {
    /** Browser tabs holding a live microphone, camera or screen share. */
    tabs: readonly CloseConfirmationTab[]
    /**
     * Headline above the list. Defaults to the one phrasing both surfaces share,
     * because they are answering the same question with the same data.
     */
    title?: string
  }

  interface TabGroup {
    projectId: string
    projectName: string
    tabs: CloseConfirmationTab[]
  }

  let { tabs, title = 'These browser tabs are still in a call:' }: Props = $props()

  const VISIBLE_PROJECTS = 2
  const VISIBLE_TABS_PER_PROJECT = 3

  let groups = $derived.by(() => {
    const grouped: TabGroup[] = []
    for (const tab of tabs) {
      const group = grouped.find((candidate) => candidate.projectId === tab.projectId)
      if (group) {
        group.tabs.push(tab)
      } else {
        grouped.push({
          projectId: tab.projectId,
          projectName: tab.projectName,
          tabs: [tab]
        })
      }
    }
    return grouped
  })
  let visibleGroups = $derived(groups.slice(0, VISIBLE_PROJECTS))
  let remainingProjectCount = $derived(Math.max(0, groups.length - VISIBLE_PROJECTS))

  function visibleTabs(group: TabGroup): CloseConfirmationTab[] {
    return group.tabs.slice(0, VISIBLE_TABS_PER_PROJECT)
  }

  /** What the tab is holding open, in the order a call usually starts them. */
  function devices(tab: CloseConfirmationTab): string {
    const parts: string[] = []
    if (tab.microphone) parts.push('Microphone')
    if (tab.camera) parts.push('Camera')
    if (tab.screen) parts.push('Screen')
    return parts.join(' · ')
  }
</script>

<div class="space-y-2">
  <p class="text-sm text-muted">{title}</p>
  <ul class="space-y-2.5">
    {#each visibleGroups as group (group.projectId)}
      <li class="space-y-1">
        <div class="flex items-center gap-2 text-sm text-foreground">
          <span class="min-w-0 truncate font-medium">{group.projectName}</span>
          <span class="shrink-0 text-xs text-dimmed tabular-nums">
            {group.tabs.length}
            {group.tabs.length === 1 ? 'tab' : 'tabs'}
          </span>
        </div>
        <ul class="space-y-0.5 border-l border-border pl-3">
          {#each visibleTabs(group) as tab (tab.tabId)}
            <li class="flex items-center gap-1.5 text-xs text-muted">
              <span class="shrink-0 uppercase tracking-wide text-dimmed">{devices(tab)}</span>
              <span class="min-w-0 truncate" title={tab.title}>{tab.title}</span>
            </li>
          {/each}
          {#if group.tabs.length > VISIBLE_TABS_PER_PROJECT}
            <li class="text-xs text-dimmed">
              +{group.tabs.length - VISIBLE_TABS_PER_PROJECT} more
            </li>
          {/if}
        </ul>
      </li>
    {/each}
    {#if remainingProjectCount > 0}
      <li class="pl-4 text-sm text-muted">
        +{remainingProjectCount} more {remainingProjectCount === 1 ? 'project' : 'projects'}
      </li>
    {/if}
  </ul>
</div>
