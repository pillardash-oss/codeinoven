<script lang="ts">
  import CioAlertCircle from '@pdslng/cio-icon/CioAlertCircle.svelte'
  import CioNetwork from '@pdslng/cio-icon/CioNetwork.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import type { SvelteMap } from 'svelte/reactivity'
  import { ovenRootKey } from '$lib/oven-root-target'
  import { fly } from 'svelte/transition'
  import { delegationSpawnerRow, type Thread } from '$shared/types'
  import { panelReveal } from '$lib/components/layout/page-reveal'
  import { appPanelSlot } from '$lib/app-panel-portal'
  import { projectFilesWorkspace } from '$lib/stores/project-files.svelte'
  import { loadCachedPanelModule, PANEL_KEYS, resetPanelModule } from '$lib/lazy-panel'
  import { logRendererError } from '$lib/system/renderer-logger'
  // BrowserPanel is a dynamic import: terminal and browser panels are the dock's
  // two heaviest residents, and the browser one drags the browser's whole model
  // with it. A browser panel can only appear once a browser tab exists, which is
  // also when its chunk is warmed, so nothing on the first paint waits for it.
  import EmptyState from '$lib/components/ui/EmptyState.svelte'

  import { getProjectIcon } from '$lib/project-icons'
  import { getAssistantIcon, assistantAccentColor } from '$lib/assistant-icons'
  import { assistants } from '$lib/stores/assistants.svelte'
  import {
    contextSidebarState,
    type FilesContextTab,
    type TemporaryChatContextTab
  } from '$lib/stores/context-sidebar.svelte'
  import {
    coordinatorDockState,
    type CoordinatorDockRegistration
  } from '$lib/stores/coordinator-dock.svelte'
  import { LastKnown } from '$lib/last-known'
  import type { MainView } from '$lib/stores/renderer-recovery.svelte'
  import type { ConnectionSetupRequest } from '$lib/components/assistant/assistant-view'
  import { isDockedTabOnScreen } from './context-panel-tab-guard'
  import { workspaceState } from '$lib/stores/workspace.svelte'
  import { scopeState } from '$lib/stores/scope.svelte'
  import {
    INBOX_PROJECT_ID,
    usesThreadWorkspaceMount,
    type AgentPart,
    type Project
  } from '$shared/types'
  import { threadEvidenceProjectId } from '$shared/bound-scope'
  import type { WorkspaceBrowserController } from './WorkspaceBrowserController.svelte'

  interface Props {
    active: boolean
    gitPanelProjectId: string | null
    gitPanelScopeBucketId: string
    /** Whether the keep-mounted Git panel is the visible surface right now. */
    gitPanelVisible: boolean
    terminalFullscreenTabId: string | null
    browserFullscreenTabId: string | null
    /** The display tab currently shown full screen, so the dock does not mirror
     *  the same target twice. */
    displayFullscreenTabId: string | null
    activeProject: Project | null
    selectedThread?: Thread | null
    projectIcons: SvelteMap<string, string>
    browser: WorkspaceBrowserController
    /** Close the active coordinator tab, used when no coordinator is published
     *  for it so the panel can never trap the user on a blank body. */
    onDismissCoordinator: () => void
    onContinueInThread: (tab: TemporaryChatContextTab) => Promise<void>
    /** Make a side chat durable and attach it to the chat it was opened from. */
    onAttachToParent: (tab: TemporaryChatContextTab) => Promise<void>
    onOpenSubagent: (part: Extract<AgentPart, { type: 'subagent' }>) => void
    /** Navigate to another top-level view (e.g. the Utilities page). */
    navigate: (view: MainView) => void
    /** Open an assistant task, so the workspace owns the selection. */
    onOpenAssistantTask: (task: Thread) => void
    /** Open one assistant connection's setup as a new thread of that assistant. */
    onSetupAssistantConnection: (input: ConnectionSetupRequest) => void
    /** Move a task that belongs to no assistant into one the user picks. */
    onAdoptAssistantTask: (task: Thread) => void
  }

  let {
    active,
    gitPanelProjectId,
    gitPanelScopeBucketId,
    gitPanelVisible,
    terminalFullscreenTabId,
    browserFullscreenTabId,
    displayFullscreenTabId,
    activeProject,
    selectedThread = null,
    projectIcons,
    browser,
    onDismissCoordinator,
    onContinueInThread,
    onAttachToParent,
    onOpenSubagent,
    navigate,
    onOpenAssistantTask,
    onSetupAssistantConnection,
    onAdoptAssistantTask
  }: Props = $props()

  /**
   * The project whose checkout holds this conversation's evidence.
   *
   * A project thread's evidence lives in its own project. A bound assistant task
   * lives on the Assistant view but works in a real checkout, so its Changes,
   * Git, Files and terminal all read that checkout. Resolving both through the
   * shared bound-scope resolver is what lets one rail serve every view without a
   * second surface: the tab's project simply has to match this id.
   */
  let evidenceProjectId = $derived(
    (selectedThread ? threadEvidenceProjectId(selectedThread) : null) ?? activeProject?.id ?? null
  )
  /** The bound scope a bound task's rail reads, so its panels resolve that scope. */
  let evidenceScopeBucketId = $derived(
    selectedThread?.boundScope?.scopeBucketId ?? gitPanelScopeBucketId
  )

  /** The row that created the open thread, when this view was opened on a pawn or
   *  a dispatched run. A coordinator board belongs to that row, not to the project
   *  on screen, so it is the reason a foreign board may be shown here. */
  let spawnerRow = $derived(selectedThread ? delegationSpawnerRow(selectedThread) : null)

  let activeContextTab = $derived.by(() => {
    const tab = contextSidebarState.sidebarActiveTab
    if (!tab) return null
    // The context sidebar is scoped to the project it is docked on, so a tab is
    // only ever rendered for that project. A mismatch means the sidebar has not
    // followed the thread on screen yet (see `ensureDockedThread`), and drawing
    // the older project's panel in the meantime is what put another project's
    // coordinator board on screen. The shared guard is what refuses that tab, and
    // it keeps a mirrored device that its own dock owns: dropping a display tab
    // for the wrong project left the person a highlighted tab and an empty body.
    if (!('projectId' in tab)) return tab
    const allowed = isDockedTabOnScreen(
      {
        kind: tab.kind,
        projectId: tab.projectId,
        threadId: 'threadId' in tab ? tab.threadId : undefined
      },
      {
        dockedProjectId: contextSidebarState.dockedProjectId,
        evidenceProjectId,
        activeProjectId: activeProject?.id ?? null,
        spawner: spawnerRow
      }
    )
    return allowed ? tab : null
  })

  /**
   * Configuration a delegated worker inherited from the thread that spawned it.
   *
   * A nested worker runs inside its parent's session, so it inherits the
   * harness and the reasoning effort unless the spawn named its own. Only the
   * parent thread on screen can answer that: the tab carries the parent's ids
   * but no settings, and the sidebar holds no thread rows.
   */
  let subagentInherited = $derived.by(() => {
    const tab = activeContextTab
    const settings = selectedThread?.settings
    if (tab?.kind !== 'subagent' || selectedThread?.id !== tab.threadId) {
      return { harnessId: null, providerId: null, thinkingLevel: null }
    }
    return {
      harnessId: settings?.harnessId ?? null,
      providerId: settings?.providerId ?? null,
      thinkingLevel: settings?.thinkingLevel ?? null
    }
  })

  /**
   * The coordinator the active tab belongs to.
   *
   * Read from the tab's own row rather than from the on-screen thread's, because
   * the panel body *is* that row's board: the thread selection is null while a
   * switch or another top-level view keeps it that way, and reading through it
   * dropped a board the user still had open. A row that stops coordinating still
   * answers null here, which is what drops the board to its own empty state.
   */
  let tabCoordinator = $derived.by(() => {
    const tab = activeContextTab
    return tab?.kind === 'coordinator'
      ? coordinatorDockState.forThread(tab.projectId, tab.threadId)
      : null
  })

  /**
   * The registration a coordinator panel reads its own props from: the live one,
   * or the last one this panel rendered.
   *
   * A child's props are getters that re-read their source for as long as the child
   * is mounted, including the frame it unmounts on, so the board must never find a
   * null there. It did: the throw came out of the board's own cleanup and aborted
   * the keyed swap below, which left the pane blank and the board's poll running.
   * Whether a board is shown at all is still `tabCoordinator`'s answer.
   */
  const boardRegistrations = new LastKnown<CoordinatorDockRegistration>()
  let boardRegistration = $derived.by(() => {
    const known = boardRegistrations.get(tabCoordinator)
    if (!known) return null
    // A board belongs to the project it was published for, so it is refused when
    // the workspace is showing another one. The exception is the board of the row
    // that created the open thread: that row may live anywhere, and the tab in
    // front is what says so.
    if (activeProject && known.projectId !== activeProject.id) {
      const tab = activeContextTab
      const ownedBySpawner =
        tab?.kind === 'coordinator' &&
        spawnerRow !== null &&
        spawnerRow.projectId === known.projectId &&
        spawnerRow.threadId === known.threadId
      if (!ownedBySpawner) return null
    }
    return known
  })

  /**
   * The design board the rail is on right now, with its own prop record.
   *
   * Read from the registration rather than the tab so the props stay narrowed to
   * the design board: this is what the held board below is keyed and driven by.
   */
  let designBoardInFront = $derived.by(() => {
    const tab = activeContextTab
    const registration = boardRegistration
    if (tab?.kind !== 'coordinator' || registration === null) return null
    if (registration.panel.component !== 'design') return null
    return { registration, props: registration.panel.props }
  })

  /**
   * The design board that stays mounted, whether or not it is the tab in front.
   *
   * Opening a screen opens it in a browser tab, and that tab becomes the rail's
   * active tab in the same frame. Every other tool here is destroyed when its tab
   * goes away, which is right for a browser (its native view has to be released)
   * and wrong for this board: its mount discards the cached work listing, re-reads
   * the thread's work, re-captures every screen and re-reads the canvas, so the
   * user paid a full "Capturing…" wait for looking at one screen and coming back.
   * Held here, it returns exactly as it was left; the board's own `active` prop is
   * what stops it working while it is hidden.
   */
  const lastDesignBoard = new LastKnown<{
    registration: CoordinatorDockRegistration
    props: Extract<CoordinatorDockRegistration['panel'], { component: 'design' }>['props']
  }>()
  let designBoard = $derived(lastDesignBoard.get(designBoardInFront))
  /** Whether the held board is the tab in front, rather than parked behind one. */
  let designBoardVisible = $derived(designBoardInFront !== null)

  /**
   * Identity of the surface the active sidebar tab mounts.
   *
   * Every other kind is keyed by its own tab id, so selecting another tab of the
   * same kind starts that panel fresh. A files panel is keyed by what its body
   * actually depends on instead: the project, and the thread whose own workspace
   * the tree mounts for a chat or an assistant task. Its sidebar tab changes on
   * every file the user opens, so keying it by the tab id unmounted and remounted
   * the whole panel on each file switch, and the full screen file viewer it owns
   * went with it. The entire surface then flashed, its file tree lost its scroll
   * position, and the editor it was showing was rebuilt from scratch.
   */
  let activePanelKey = $derived.by(() => {
    const tab = activeContextTab
    if (!tab) return ''
    // A design board is mounted by the held block above, keyed by the work it
    // shows, so this rail never keys one.
    if (tab.kind !== 'files') return tab.id
    const mountThreadId =
      usesThreadWorkspaceMount(tab.projectId) ||
      (selectedThread?.settings?.ovenId && selectedThread.settings.ovenId !== 'local')
        ? `${tab.threadId}:${selectedThread?.settings?.ovenId}`
        : 'project'
    return `files:${tab.projectId}:${mountThreadId}`
  })

  let gitPanelThreadId = $derived(
    activeContextTab && 'threadId' in activeContextTab ? activeContextTab.threadId : ''
  )

  /**
   * Bumped by any panel's Retry so its `{#key}` rebuilds and the `{#await}`
   * re-runs. The boot warm (`sidebar-panel-preload.ts`) already fetched the
   * warmed chunks, so those panels normally render from an already-resolved
   * promise and neither the loading nor the failure state is seen.
   */
  let panelReloadNonce = $state(0)

  function retryPanel(key: string): void {
    resetPanelModule(key)
    panelReloadNonce += 1
  }

  /**
   * The browser panel is a native `WebContentsView` floating above the DOM, so it
   * cannot ride a translate: the box it reports as the view's bounds would move
   * with the transform. It fades instead, which leaves its geometry alone.
   */
  let remoteThread = $derived(
    selectedThread?.settings?.ovenId &&
      selectedThread.settings.ovenId !== 'local' &&
      activeContextTab &&
      'projectId' in activeContextTab &&
      activeContextTab.projectId === selectedThread.projectId
      ? selectedThread
      : null
  )

  const lastFilesTab = new LastKnown<FilesContextTab>()
  let filesTab = $derived(
    lastFilesTab.get(activeContextTab?.kind === 'files' ? activeContextTab : null)
  )
  /** The same key `activePanelKey` builds for a files tab, taken from the tab
   *  this panel stays mounted on rather than the one in front: the file reader
   *  outlives its own tab while its temporary chat is the active one. */
  let filesPanelKey = $derived.by(() => {
    if (!filesTab) return ''
    const mount =
      usesThreadWorkspaceMount(filesTab.projectId) ||
      (selectedThread?.settings?.ovenId && selectedThread.settings.ovenId !== 'local')
        ? `${filesTab.threadId}:${selectedThread?.settings?.ovenId}`
        : 'project'
    return `files:${filesTab.projectId}:${mount}`
  })
  let filesVisible = $derived(activeContextTab?.kind === 'files')
  let keepFilesMounted = $derived(
    filesVisible ||
      Boolean(filesTab && projectFilesWorkspace.getState(filesTab.projectId).fullscreenActive)
  )

  let activePanelIsBrowser = $derived(activeContextTab?.kind === 'browser')

  /** The thread whose own workspace the file tree mounts. Only a chat or an
   *  assistant task has one; a real project always reads the project root. */
  let filesThreadId = $derived(
    activeContextTab && 'threadId' in activeContextTab ? activeContextTab.threadId : null
  )

  /**
   * Identity of the file tree's root: its name, the label shown beside its icon,
   * its icon, and its accent colour. An assistant behaves like a project, and an
   * assistant task's tree mounts on the assistant's own workspace, so the assistant's
   * edited icon and colour stand in for the hidden assistant space's everywhere
   * the root is drawn. An assistant's name is often a whole sentence, so an assistant
   * root shows no label at all: the icon carries it, and the name is the icon's
   * tooltip.
   */
  let filesRootIdentity = $derived.by(() => {
    const assistant = assistants.assistantForTask(
      filesThreadId === null
        ? null
        : (scopeState.allScopeThreads.find((candidate) => candidate.id === filesThreadId) ?? null)
    )
    if (assistant) {
      return {
        name: assistant.name,
        label: '',
        assistant: true,
        iconUrl: getAssistantIcon(assistant, assistants.iconUrls.get(assistant.id) ?? null),
        accentColor: assistantAccentColor(assistant)
      }
    }
    // The notifications tab carries no project, so the fallback name reads the
    // project id only from a tab that has one.
    const tabProjectId =
      activeContextTab && 'projectId' in activeContextTab ? activeContextTab.projectId : null
    const name =
      tabProjectId === INBOX_PROJECT_ID
        ? 'Chat artifacts'
        : (activeProject?.name ?? 'Project files')
    return {
      name,
      label: name,
      assistant: false,
      iconUrl: activeProject
        ? getProjectIcon(activeProject, projectIcons.get(activeProject.id))
        : null,
      accentColor: null
    }
  })
</script>

{#snippet panelLoading(label: string)}
  <div
    class="flex h-full items-center justify-center gap-2 text-xs text-dimmed"
    role="status"
    aria-label={`Loading ${label}`}
  >
    <CioSpinner size={14} class="animate-spin" aria-hidden="true" />
    Loading {label}
  </div>
{/snippet}

{#snippet panelLoadFailed(key: string, label: string, error: unknown)}
  {logRendererError(`The ${label} panel could not be loaded`, error)}
  <div class="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
    <CioAlertCircle size={18} class="text-warning" aria-hidden="true" />
    <p class="text-xs font-medium text-foreground">{label} could not load</p>
    <p class="max-w-[34ch] text-[0.625rem] leading-relaxed text-muted">
      Loading it was interrupted. Try again.
    </p>
    <button
      class="mt-1 bg-primary px-2 py-1 text-[0.625rem] text-on-primary transition-colors hover:bg-primary-hover"
      title={`Try loading the ${label} panel again`}
      aria-label={`Try loading the ${label} panel again`}
      onclick={() => retryPanel(key)}
    >
      Retry
    </button>
  </div>
{/snippet}

{#if gitPanelProjectId}
  {#key `${gitPanelProjectId}:${panelReloadNonce}`}
    {#await loadCachedPanelModule(PANEL_KEYS.gitStatus, () => import('../git/GitStatusPanel.svelte'))}
      <div class="h-full" style:display={gitPanelVisible ? 'block' : 'none'}>
        {@render panelLoading('Git')}
      </div>
    {:then { default: GitStatusPanel }}
      <div class="h-full" style:display={gitPanelVisible ? 'block' : 'none'}>
        <GitStatusPanel
          projectId={gitPanelProjectId}
          threadId={gitPanelThreadId}
          scopeBucketId={ovenRootKey(gitPanelProjectId) ?? evidenceScopeBucketId}
        />
      </div>
    {:catch error}
      <div class="h-full" style:display={gitPanelVisible ? 'block' : 'none'}>
        {@render panelLoadFailed(PANEL_KEYS.gitStatus, 'Git', error)}
      </div>
    {/await}
  {/key}
{/if}
{#if keepFilesMounted && filesTab}
  <div class="h-full" style:display={filesVisible ? 'block' : 'none'}>
    {#key `${filesPanelKey}:${panelReloadNonce}`}
      {#await loadCachedPanelModule(PANEL_KEYS.projectFiles, () => import('../files/ProjectFilesPanel.svelte'))}
        {@render panelLoading('Files')}
      {:then { default: ProjectFilesPanel }}
        <ProjectFilesPanel
          projectId={filesTab.projectId}
          projectName={filesRootIdentity.name}
          projectLabel={filesRootIdentity.label}
          assistantRoot={filesRootIdentity.assistant}
          projectIconUrl={filesRootIdentity.iconUrl}
          projectAccentColor={filesRootIdentity.accentColor}
        />
      {:catch error}
        {@render panelLoadFailed(PANEL_KEYS.projectFiles, 'Files', error)}
      {/await}
    {/key}
  </div>
{/if}
{#if designBoard && (!activeProject || designBoard.props.projectId === activeProject.id)}
  <!-- The design board is held across a tab switch. A screen opens in a browser
       tab, which is the rail's active tab from that frame on, so rebuilding the
       board on the way back would re-read the thread's work and re-capture every
       screen. It is keyed by the work it shows, so another thread's board is
       still a fresh mount, and `display` parks it without destroying it. A board
       of another project is dropped from the mount, exactly as the registration
       it reads is refused; the memory keeps it for when the user comes back. -->
  <div class="h-full" style:display={designBoardVisible ? 'block' : 'none'}>
    {#key `${designBoard.props.projectId}:${designBoard.props.threadId}:${designBoard.props.kind ?? 'session'}:${panelReloadNonce}`}
      {#await loadCachedPanelModule(PANEL_KEYS.designCoordinator, () => import('../design/DesignCoordinatorPanel.svelte'))}
        {@render panelLoading('Design')}
      {:then { default: DesignCoordinatorPanel }}
        <DesignCoordinatorPanel
          {...designBoard.props}
          viewingThreadId={selectedThread?.id ?? designBoard.registration.threadId}
          active={active && contextSidebarState.sidebarVisible && designBoardVisible}
        />
      {:catch error}
        {@render panelLoadFailed(PANEL_KEYS.designCoordinator, 'Design', error)}
      {/await}
    {/key}
  </div>
{/if}
{#if activeContextTab && !filesVisible && !designBoardVisible}
  <!-- Arrival only, deliberately: no `out:` on the panel being replaced.

       Every panel here is absolutely placed in one cell, so the arriving tool
       is drawn UNDER the one it replaces. A Svelte `out:` transition pauses the
       outgoing block until its transition reports done, which is what lets one
       panel cover the next   and the reason the sidebar could sit showing the
       previous tool (the project tree, say) with the rail's active mark already
       moved, until the whole region was closed and reopened to remount it. The
       outgoing tool is now destroyed in the same frame, so no panel can outlive
       its turn as the active tab. It also releases a browser panel's native
       `WebContentsView` claim on that frame.

       Only the arriving panel moves, and a browser-backed one fades without the
       rise: its native view floats above the DOM and a translate would move the
       box it reports as the view's bounds. -->
  <div class="relative h-full">
    {#key `${activePanelKey}:${panelReloadNonce}`}
      <div
        class="absolute inset-0"
        data-panel-kind={activeContextTab.kind}
        in:fly={panelReveal(activePanelIsBrowser)}
      >
        {#if activeContextTab.kind === 'oven'}
          {#await loadCachedPanelModule(PANEL_KEYS.oven, () => import('../threads/OvenSidebarPanel.svelte'))}
            {@render panelLoading('Oven')}
          {:then { default: OvenSidebarPanel }}
            {#if remoteThread}<OvenSidebarPanel thread={remoteThread} />{/if}
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.oven, 'Oven', error)}
          {/await}
        {:else if remoteThread && activeContextTab.kind === 'diff'}
          <!-- Rendered by the persistent, keep-mounted Git panel above: an Oven
               thread has no local turn checkpoints to diff. -->
        {:else if activeContextTab.kind === 'files'}
          <!-- The file reader stays mounted above while its chat is active. -->
        {:else if activeContextTab.kind === 'diff'}
          {#await loadCachedPanelModule(PANEL_KEYS.diffSidebar, () => import('../files/DiffSidebarPanel.svelte'))}
            {@render panelLoading('Changes')}
          {:then { default: DiffSidebarPanel }}
            <DiffSidebarPanel
              projectId={activeContextTab.projectId}
              threadId={activeContextTab.threadId}
              checkpointId={activeContextTab.checkpointId}
              revealPath={activeContextTab.revealPath}
              revealNonce={activeContextTab.revealNonce}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.diffSidebar, 'Changes', error)}
          {/await}
        {:else if activeContextTab.kind === 'terminal'}
          {#if terminalFullscreenTabId === activeContextTab.id}
            <div class="flex h-full items-center justify-center text-xs text-muted">
              Terminal is open in fullscreen
            </div>
          {:else}
            {#await loadCachedPanelModule(PANEL_KEYS.terminal, () => import('$lib/components/terminal/TerminalPanel.svelte'))}
              {@render panelLoading('Terminal')}
            {:then { default: TerminalPanel }}
              <TerminalPanel
                terminalId={activeContextTab.terminalId}
                projectId={activeContextTab.projectId}
                threadId={activeContextTab.threadId}
                scopeBucketId={workspaceState.activeScopeBucketIdFor(activeContextTab.projectId)}
                directory={activeContextTab.startingDirectory}
              />
            {:catch error}
              {@render panelLoadFailed(PANEL_KEYS.terminal, 'Terminal', error)}
            {/await}
          {/if}
        {:else if activeContextTab.kind === 'actions'}
          {#await loadCachedPanelModule(PANEL_KEYS.actions, () => import('../actions/ActionsPanel.svelte'))}
            {@render panelLoading('Actions')}
          {:then { default: ActionsPanel }}
            <ActionsPanel
              projectId={activeContextTab.projectId}
              threadId={activeContextTab.threadId}
              scopeBucketId={workspaceState.activeScopeBucketIdFor(activeContextTab.projectId)}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.actions, 'Actions', error)}
          {/await}
        {:else if activeContextTab.kind === 'browser'}
          {#if browserFullscreenTabId === activeContextTab.id}
            <div class="flex h-full items-center justify-center text-xs text-muted">
              Browser is open in fullscreen
            </div>
          {:else if browser.clearDataConfirmOpen && browser.clearDataProjectId === activeContextTab.projectId}
            <div class="h-full bg-app" aria-hidden="true"></div>
          {:else}
            {#await loadCachedPanelModule(PANEL_KEYS.browser, () => import('$lib/components/browser/BrowserPanel.svelte'))}
              {@render panelLoading('Browser')}
            {:then { default: BrowserPanel }}
              <!-- BrowserPanel captures its tab identity at construction. Key
                   the lazy panel directly to browser selection on every revisit. -->
              {#key contextSidebarState.activeBrowserTabId}
                {@const browserTab = contextSidebarState.sidebarActiveTab}
                {#if browserTab?.kind === 'browser'}
                  <BrowserPanel tab={browserTab} />
                {/if}
              {/key}
            {:catch error}
              {@render panelLoadFailed(PANEL_KEYS.browser, 'Browser', error)}
            {/await}
          {/if}
        {:else if activeContextTab.kind === 'debugger'}
          {#await loadCachedPanelModule(PANEL_KEYS.debugger, () => import('../debug/AgentDebugPanel.svelte'))}
            {@render panelLoading('Debugger')}
          {:then { default: AgentDebugPanel }}
            <AgentDebugPanel />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.debugger, 'Debugger', error)}
          {/await}
        {:else if activeContextTab.kind === 'sources'}
          {#await loadCachedPanelModule(PANEL_KEYS.sources, () => import('../threads/SourcesPanel.svelte'))}
            {@render panelLoading('Sources')}
          {:then { default: SourcesPanel }}
            <SourcesPanel
              sources={workspaceState.sources}
              projectId={activeContextTab.projectId}
              threadId={activeContextTab.threadId}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.sources, 'Sources', error)}
          {/await}
        {:else if activeContextTab.kind === 'git'}
          <!-- Rendered by the persistent, keep-mounted block above. -->
        {:else if activeContextTab.kind === 'cloud-deployment'}
          {#await loadCachedPanelModule(PANEL_KEYS.cloudDeployment, () => import('../cloud/CloudDeploymentPanel.svelte'))}
            {@render panelLoading('Cloud deployment')}
          {:then { default: CloudDeploymentPanel }}
            <CloudDeploymentPanel
              projectId={activeContextTab.projectId}
              threadId={activeContextTab.threadId}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.cloudDeployment, 'Cloud deployment', error)}
          {/await}
        {:else if activeContextTab.kind === 'display'}
          {#if displayFullscreenTabId === activeContextTab.id}
            <div class="flex h-full items-center justify-center text-[0.6875rem] text-muted">
              Display is open in fullscreen
            </div>
          {:else}
            {#await loadCachedPanelModule(PANEL_KEYS.display, () => import('../display/DisplayPanel.svelte'))}
              {@render panelLoading('Display')}
            {:then { default: DisplayPanel }}
              <DisplayPanel tab={activeContextTab} />
            {:catch error}
              {@render panelLoadFailed(PANEL_KEYS.display, 'Display', error)}
            {/await}
          {/if}
        {:else if activeContextTab.kind === 'temporary-chat'}
          {#await loadCachedPanelModule(PANEL_KEYS.temporaryChat, () => import('../chats/TemporaryChatView.svelte'))}
            {@render panelLoading('Chat')}
          {:then { default: TemporaryChatView }}
            <TemporaryChatView
              tabId={activeContextTab.id}
              {onContinueInThread}
              {onAttachToParent}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.temporaryChat, 'Chat', error)}
          {/await}
        {:else if activeContextTab.kind === 'notifications' || activeContextTab.kind === 'sticky-notes'}
          <!-- The app's global panels are mounted once by `AppPanelHost`; this
               rail only offers the body slot it fills. The slot is dropped
               while the workspace is not the view on screen, so the panel can
               never be parked in a hidden rail behind Scope or Settings. -->
          {#if active}
            <div class="h-full" {@attach appPanelSlot}></div>
          {/if}
        {:else if activeContextTab.kind === 'assistant-knowledge'}
          {#await loadCachedPanelModule(PANEL_KEYS.assistantKnowledge, () => import('../assistant/AssistantPanel.svelte'))}
            {@render panelLoading('Knowledge')}
          {:then { default: KnowledgePanel }}
            <KnowledgePanel
              projectId={activeContextTab.projectId}
              threadId={activeContextTab.threadId}
              assistantId={activeContextTab.assistantId}
              bind:panelTab={activeContextTab.panelTab}
              {navigate}
              onOpenTask={onOpenAssistantTask}
              onSetupConnection={onSetupAssistantConnection}
              onAdoptTask={onAdoptAssistantTask}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.assistantKnowledge, 'Knowledge', error)}
          {/await}
        {:else if activeContextTab.kind === 'coordinator'}
          <!-- Keep outgoing child props tied to their own row during teardown. -->
          {#each tabCoordinator && boardRegistration ? [boardRegistration] : [] as board (`${board.projectId}:${board.threadId}:${board.panel.component}`)}
            {#if board.panel.component === 'assignment'}
              {#await loadCachedPanelModule(PANEL_KEYS.assignmentCoordinator, () => import('../threads/AssignmentCoordinatorPanel.svelte'))}
                {@render panelLoading('Assignment')}
              {:then { default: AssignmentCoordinatorPanel }}
                <AssignmentCoordinatorPanel {...board.panel.props} />
              {:catch error}
                {@render panelLoadFailed(PANEL_KEYS.assignmentCoordinator, 'Assignment', error)}
              {/await}
            {:else if board.panel.component === 'achievement'}
              {#await loadCachedPanelModule(PANEL_KEYS.achievementCoordinator, () => import('../threads/AchievementCoordinatorPanel.svelte'))}
                {@render panelLoading('Achievement')}
              {:then { default: AchievementCoordinatorPanel }}
                <AchievementCoordinatorPanel {...board.panel.props} />
              {:catch error}
                {@render panelLoadFailed(PANEL_KEYS.achievementCoordinator, 'Achievement', error)}
              {/await}
            {:else if board.panel.component === 'delegation'}
              {#await loadCachedPanelModule(PANEL_KEYS.delegationCoordinator, () => import('../threads/DelegationCoordinatorPanel.svelte'))}
                {@render panelLoading('Spawned agents')}
              {:then { default: DelegationCoordinatorPanel }}
                <DelegationCoordinatorPanel {...board.panel.props} />
              {:catch error}
                {@render panelLoadFailed(PANEL_KEYS.delegationCoordinator, 'Spawned agents', error)}
              {/await}
            {:else if board.panel.component === 'design'}
              <!-- Rendered by the held design block above, which survives a tab
                   switch instead of reloading the board's work. -->
            {:else}
              {#await loadCachedPanelModule(PANEL_KEYS.independentAuditCoordinator, () => import('../threads/IndependentAuditCoordinatorPanel.svelte'))}
                {@render panelLoading('Audit')}
              {:then { default: IndependentAuditCoordinatorPanel }}
                <IndependentAuditCoordinatorPanel {...board.panel.props} />
              {:catch error}
                {@render panelLoadFailed(PANEL_KEYS.independentAuditCoordinator, 'Audit', error)}
              {/await}
            {/if}
          {:else}
            <EmptyState
              icon={CioNetwork}
              title="Coordinator unavailable"
              description="The coordinator for this thread is not open right now. Close this panel and reopen the coordinator from the rail."
            >
              {#snippet action()}
                <button
                  type="button"
                  class="border border-border bg-elevated px-3 py-1.5 text-xs font-semibold text-foreground transition-colors hover:bg-overlay"
                  onclick={onDismissCoordinator}
                >
                  Close panel
                </button>
              {/snippet}
            </EmptyState>
          {/each}
        {:else if activeContextTab.kind === 'memory'}
          {#await loadCachedPanelModule(PANEL_KEYS.memory, () => import('../memory/MemoryPanel.svelte'))}
            {@render panelLoading('Memory')}
          {:then { default: MemoryPanel }}
            <MemoryPanel
              variant="sidebar"
              projectId={activeContextTab.projectId}
              threadId={activeContextTab.threadId}
              assistantId={activeContextTab.assistantId}
              bind:activeSection={activeContextTab.memorySection}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.memory, 'Memory', error)}
          {/await}
        {:else if activeContextTab.kind === 'thread-note'}
          {#await loadCachedPanelModule(PANEL_KEYS.threadNote, () => import('../threads/ThreadNotePanel.svelte'))}
            {@render panelLoading('Note')}
          {:then { default: ThreadNotePanel }}
            <ThreadNotePanel tab={activeContextTab} />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.threadNote, 'Note', error)}
          {/await}
        {:else if activeContextTab.kind === 'attention'}
          {#await loadCachedPanelModule(PANEL_KEYS.attention, () => import('../notifications/AttentionPanel.svelte'))}
            {@render panelLoading('Attention')}
          {:then { default: AttentionPanel }}
            <AttentionPanel
              projectId={activeContextTab.projectId}
              threadId={activeContextTab.threadId}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.attention, 'Attention', error)}
          {/await}
        {:else if activeContextTab.kind === 'subagent'}
          <!-- The sub-agent transcript is the only tab kind left after the branches
            above, so it is named explicitly instead of being an `{:else}`: the
            browser rail's downloads and popup-window tabs share the tab union but
            are never in this sidebar's tab list, and rendering them in
            SubagentSessionView would be wrong. -->
          {#await loadCachedPanelModule(PANEL_KEYS.subagent, () => import('../threads/SubagentSessionView.svelte'))}
            {@render panelLoading('Sub-agent')}
          {:then { default: SubagentSessionView }}
            <SubagentSessionView
              tab={activeContextTab}
              {onOpenSubagent}
              inherited={subagentInherited}
            />
          {:catch error}
            {@render panelLoadFailed(PANEL_KEYS.subagent, 'Sub-agent', error)}
          {/await}
        {/if}
      </div>
    {/key}
  </div>
{/if}
