<script lang="ts">
  import { loadCachedPanelModule } from '$lib/lazy-panel'
  import AssistantKnowledgeIcon from '$lib/components/icons/cio/AssistantKnowledgeIcon.svelte'
  import CioActions from '@pdslng/cio-icon/CioActions.svelte'
  import CioAttention from '@pdslng/cio-icon/CioAttention.svelte'
  import CioCloud from '@pdslng/cio-icon/CioCloud.svelte'
  import CioDebugger from '@pdslng/cio-icon/CioDebugger.svelte'
  import CioDiff from '@pdslng/cio-icon/CioDiff.svelte'
  import CioFiles from '@pdslng/cio-icon/CioFiles.svelte'
  import CioHistory from '@pdslng/cio-icon/CioHistory.svelte'
  import CioMemory from '@pdslng/cio-icon/CioMemory.svelte'
  import CioPencil from '@pdslng/cio-icon/CioPencil.svelte'
  import CioPlus from '@pdslng/cio-icon/CioPlus.svelte'
  import CioSubagent from '@pdslng/cio-icon/CioSubagent.svelte'
  import CioTabInfo from '@pdslng/cio-icon/CioTabInfo.svelte'
  import CioTemporaryChat from '@pdslng/cio-icon/CioTemporaryChat.svelte'
  import CioTerminal from '@pdslng/cio-icon/CioTerminal.svelte'
  import CioThreadBrowser from '@pdslng/cio-icon/CioThreadBrowser.svelte'
  import { feature } from '$lib/feature-registry'
  import { motionDuration } from '$lib/motion'
  import { assistantHeaderTabs } from '$lib/stores/assistant-header-tabs.svelte'
  import { rememberAssistantThread } from '$lib/stores/assistant-last-viewed.svelte'
  import { attentionState } from '$lib/stores/attention.svelte'
  import { browserStore } from '$lib/stores/browser-access.svelte'
  import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
  import { designCoordinatorState } from '$lib/stores/design-coordinator.svelte'
  import { displayAvailability } from '$lib/stores/display-availability.svelte'
  import { captureActivities } from '$shared/media-activity'
  import { browserAudio } from '$lib/stores/browser-audio.svelte'
  import { projectWorkState } from '$lib/stores/project-work.svelte'
  import {
    AUTHORED_WORK_ICON_BY_KIND,
    AUTHORED_WORK_NAME_BY_KIND,
    authoredWorkOwnerLabel
  } from '$lib/authored-work-presentation'
  import { memoryProposalState } from '$lib/stores/memory-proposals.svelte'
  import { ovens } from '$lib/stores/ovens.svelte'
  import { projectActionsState } from '$lib/stores/project-actions.svelte'
  import { threadChangesState } from '$lib/stores/thread-changes.svelte'
  import { threadNotesState } from '$lib/stores/thread-notes.svelte'
  import { workspaceState } from '$lib/stores/workspace.svelte'
  import type { Assistant, AutoAnswerThreadScope, Project } from '$shared/types'
  import { activeThreadRowId, ASSISTANT_SPACE_ID, INBOX_PROJECT_ID } from '$shared/types'
  import { cubicOut } from 'svelte/easing'
  import { SvelteSet } from 'svelte/reactivity'
  import { fly } from 'svelte/transition'
  import AssistantOwnerPicker from '../assistant/AssistantOwnerPicker.svelte'
  import ContextDock, { type ContextDockItem } from '../layout/ContextDock.svelte'
  import ChangeSummaryFlyout from '../layout/ChangeSummaryFlyout.svelte'
  import ContextSidebar from '../layout/ContextSidebar.svelte'
  import { fullscreenFileChatHost } from '$lib/fullscreen-file-chat-portal'
  import ThreadSwitcher from '../threads/ThreadSwitcher.svelte'
  import ContinueInProjectModal from '../threads/ContinueInProjectModal.svelte'
  import WorkspaceContextPanelContent from './WorkspaceContextPanelContent.svelte'
  import WorkspaceConversationPane from './WorkspaceConversationPane.svelte'
  import WorkspaceEditProjectModal from './WorkspaceEditProjectModal.svelte'
  import WorkspaceHistoryMenu from './WorkspaceHistoryMenu.svelte'
  import WorkspaceRemoveProjectModals from './WorkspaceRemoveProjectModals.svelte'
  import WorkspaceSidebar from './WorkspaceSidebar.svelte'
  import type { SidebarPanelAction } from '$lib/components/layout/SidebarActionStack.svelte'
  import ProjectCreateControl from '../shared/ProjectCreateControl.svelte'
  import { keymapState } from '$lib/keymap/keymap-state.svelte'
  import { canHostProjectThread } from './Workspace/Workspace-new-thread-project-picker.svelte'
  import WorkspaceTerminalDockContent from './WorkspaceTerminalDockContent.svelte'
  import WorkspaceUnsavedChangesDialog from './WorkspaceUnsavedChangesDialog.svelte'
  import { createWorkspace } from './Workspace/Workspace-board.svelte'
  import type { Props } from './Workspace/Workspace-types'

  let {
    mode,
    active = true,
    scopeViewActive = false,
    navigate,
    lastProjectViewLanding = () => 'projects',
    config,
    updateConfig
  }: Props = $props()
  const board = createWorkspace(() => ({
    mode,
    active,
    scopeViewActive,
    navigate,
    lastProjectViewLanding,
    config,
    updateConfig
  }))
  /**
   * The assistant view's thread tabs live in the app header, which this component
   * does not paint. The board publishes what the strip draws (its assistant-space
   * threads) and what it can do (open, delete, remove), so the header never owns a
   * second thread list or a second delete path.
   */
  assistantHeaderTabs.publishActions({
    openThread: board.markThreadReadAndApply.openAssistantTask,
    deleteThread: board.switcherPanelTabs.handleDelete,
    renameThread: board.switcherPanelTabs.handleRename,
    togglePinThread: (thread) => void board.openThreadFromSwitcher.togglePin(thread),
    forkThread: (thread) => void board.switcherPanelTabs.forkThread(thread),
    openThreadNotes: board.switcherPanelTabs.openAssistantTaskNotes,
    hideKnowledgeThread: (thread) => void board.switcherPanelTabs.hideAssistantKnowledge(thread),
    openAssistantBehaviour: (assistant: Assistant) => {
      void board.markThreadReadAndApply.openAssistantKnowledgeFor(assistant)
    },
    createTask: (assistant: Assistant) => {
      void board.mergeThreadsInList.createTaskInAssistant(assistant)
    },
    createDonConversation: (assistant: Assistant) => {
      void board.mergeThreadsInList.createDonConversation(assistant)
    },
    deleteAssistant: board.mergeThreadsInList.deleteAssistant
  })
  $effect(() => {
    assistantHeaderTabs.publishThreads(board.mergeThreadsInList.assistantThreads)
  })
  /**
   * Dock contents, grouped: history (which also carries the thread note and, on
   * an assistant task, the assistant's behavior), then workspace tools, then
   * session tools. Every entry is a toggle   the rail itself is always visible,
   * only the panel (or, for history, the floating jump menu) comes and goes.
   */
  board.switcherPanelTabs.setContextGroups(() => dockGroups)
  let dockGroups = $derived.by((): ContextDockItem[][] => {
    if (!selectedThread) return []

    // Chats are pure conversations: their rail only carries session tools
    // (sources, memory, debugger in dev)   never project, terminal or cloud tools.
    const isChatThread = selectedThread.projectId === INBOX_PROJECT_ID
    // Assistant tasks are conversations too: their rail adds the knowledge panel
    // and mounts the file tree on the task's own working directory, but it still
    // carries no terminal, actions or cloud tools.
    const isAssistantThread = selectedThread.projectId === ASSISTANT_SPACE_ID
    const isConversation = isChatThread || isAssistantThread

    // The message-history counter leads the rail so it reads first, like a
    // running tally of the conversation   click to jump to any past message.
    // Before the first message it falls back to a plain history icon: there's
    // no count worth showing yet, and "0" reads as a stuck/broken badge.
    const hasMessages = workspaceState.messageCount > 0

    // The thread note rides in history's own group, right after it (and after
    // an assistant task's behavior, which sits closest to history): the two are
    // always reached together, so they read as one pair instead of the note
    // sitting far down the rail behind its own hairline. It is always present
    //   not just once a note exists   so it also doubles as the "add a note"
    // entry point; the amber tone only kicks in once there is something written
    // to draw attention to.
    const hasThreadNote = threadNotesState.has(selectedThread.id)
    const threadNoteOpen = board.switcherPanelTabs.dockKindActive('thread-note')
    const threadNoteEntry: ContextDockItem = {
      id: 'note',
      label: hasThreadNote
        ? `${feature('thread-note').name} available`
        : `Add a ${feature('thread-note').name.toLowerCase()}`,
      icon: feature('thread-note').icon,
      active: threadNoteOpen,
      tone: hasThreadNote ? 'warning' : undefined,
      // Waits in More until there is a note to come back to, or until the note
      // is open right now: an open panel always has its own icon on the rail,
      // where it can be seen and closed again.
      overflow: !hasThreadNote && !threadNoteOpen,
      emerges: true,
      onSelect: () =>
        board.switcherPanelTabs.toggleDockPanel('thread-note', () =>
          contextSidebarState.openThreadNote(
            selectedThread.projectId,
            selectedThread.id,
            selectedThread.title
          )
        )
    }

    // An assistant task's own authoring surface rides the same group, directly
    // after history: the assistant's behavior is how this task is steered, so
    // it belongs on the rail rather than folded behind More. It sits beside the
    // note because history, the behavior and the note are the three panels of
    // one thread's identity.
    const assistantBehaviorEntry: ContextDockItem | null = isAssistantThread
      ? {
          id: 'assistant-knowledge',
          label: 'Assistant behavior',
          icon: AssistantKnowledgeIcon,
          active: board.switcherPanelTabs.dockKindActive('assistant-knowledge'),
          onSelect: () =>
            board.switcherPanelTabs.toggleDockPanel('assistant-knowledge', () =>
              board.mergeThreadsInList.openAssistantKnowledgeForTask(selectedThread)
            )
        }
      : null

    const history: ContextDockItem[] = [
      {
        id: 'history',
        label: hasMessages
          ? `Message history (${workspaceState.messageCount} messages you sent)`
          : 'Message history',
        icon: hasMessages ? undefined : CioHistory,
        countLabel: hasMessages ? String(workspaceState.messageCount) : undefined,
        active: board.jumpToHistoryMessage.showHistoryMenu,
        menu: board.jumpToHistoryMessage.showHistoryMenu ? historyMenu : undefined,
        onSelect: () =>
          (board.jumpToHistoryMessage.showHistoryMenu = !board.jumpToHistoryMessage.showHistoryMenu)
      },
      ...(assistantBehaviorEntry ? [assistantBehaviorEntry] : []),
      threadNoteEntry
    ]

    const workspaceTools: ContextDockItem[] = []
    if (selectedThread.settings?.ovenId && selectedThread.settings.ovenId !== 'local') {
      // The Oven's tool stands for the Oven itself: its own mark and colour ride
      // the rail, and its name is what the tooltip and the accessible name say.
      const identity = ovens.identity(selectedThread.settings.ovenId)
      workspaceTools.push({
        id: 'oven',
        label: identity?.name ?? 'Oven',
        icon: CioTerminal,
        ...(identity && !identity.local
          ? { appearance: { color: identity.color, iconUrl: identity.iconUrl } }
          : {}),
        active: board.switcherPanelTabs.dockKindActive('oven'),
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel('oven', () =>
            contextSidebarState.openOven(selectedThread.projectId, selectedThread.id)
          )
      })
    }

    // Conversations surface their own app-owned workspace directory as the file
    // tree: a chat's artifact directory, or an assistant task's working
    // directory (the assistant's root).
    if (isConversation) {
      workspaceTools.push({
        id: 'files',
        label: isChatThread ? 'Artifacts' : 'Workspace files',
        icon: CioFiles,
        active: board.switcherPanelTabs.dockKindActive('files'),
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel(
            'files',
            () => void board.openThreadFromSwitcher.openFiles()
          )
      })
    }
    if (!isConversation && board.openThreadFromSwitcher.projectToolsAvailable) {
      const changeFileCount = threadChangesState.fileCount
      const changeTotals = threadChangesState.totals
      const hasRecordedChanges = threadChangesState.current !== null && changeFileCount > 0
      // The label doubles as the rail's tooltip and accessible name. The line
      // changes live in the hover flyout, so repeating them here would show the
      // same numbers twice on one hover.
      const changeLabel = 'Changes'
      // While the turn runs, the icon itself carries the running insertions and
      // deletions as plain, colour-coded text on one line ("+128/-24"), so the
      // change is visible without a hover and without a badge frame.
      const changeText =
        threadChangesState.working && changeTotals
          ? [
              ...(changeTotals.additions > 0
                ? [{ text: `+${changeTotals.additions}`, tone: 'success' as const }]
                : []),
              ...(changeTotals.additions > 0 && changeTotals.deletions > 0
                ? [{ text: '/', tone: 'neutral' as const }]
                : []),
              ...(changeTotals.deletions > 0
                ? [{ text: `-${changeTotals.deletions}`, tone: 'danger' as const }]
                : [])
            ]
          : []
      workspaceTools.push(
        {
          id: 'files',
          label: 'Files',
          icon: CioFiles,
          active: board.switcherPanelTabs.dockKindActive('files'),
          onSelect: () =>
            board.switcherPanelTabs.toggleDockPanel(
              'files',
              () => void board.openThreadFromSwitcher.openFiles()
            )
        },
        {
          id: 'diff',
          label: changeLabel,
          icon: CioDiff,
          active: board.switcherPanelTabs.dockKindActive('diff'),
          ...(hasRecordedChanges ? { flyout: changeSummaryFlyout } : {}),
          ...(changeText.length > 0 ? { countText: changeText } : {}),
          onSelect: () =>
            board.switcherPanelTabs.toggleDockPanel('diff', board.openThreadFromSwitcher.openDiff)
        }
      )
    }
    if (!isConversation && workspaceState.terminalAvailable) {
      if (!selectedThread.settings?.ovenId || selectedThread.settings.ovenId === 'local')
        workspaceTools.push({
          id: 'terminal',
          label: board.state.terminalOpen ? 'Hide terminal' : 'Show terminal',
          icon: CioTerminal,
          active: board.state.terminalOpen,
          onSelect: board.openThreadFromSwitcher.toggleTerminal
        })
      const runningActions = projectActionsState.runningCount(selectedThread.projectId)
      workspaceTools.push({
        id: 'actions',
        label: runningActions > 0 ? `Actions (${runningActions} running)` : 'Actions',
        icon: CioActions,
        active: board.switcherPanelTabs.dockKindActive('actions'),
        countBadge: runningActions > 0 ? String(runningActions) : undefined,
        countBadgeTone: runningActions > 0 ? 'working' : undefined,
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel(
            'actions',
            board.openThreadFromSwitcher.openActionsTab
          )
      })
    }

    const sessionTools: ContextDockItem[] = [
      {
        id: 'sources',
        label:
          workspaceState.sourceProcessCount > 0
            ? `Sources (${workspaceState.sourceProcessCount} ${workspaceState.sourceProcessCount === 1 ? 'process' : 'processes'} running)`
            : 'Sources',
        icon: CioTabInfo,
        active: board.switcherPanelTabs.dockKindActive('sources'),
        overflow: workspaceState.sourceProcessCount === 0,
        countBadge:
          workspaceState.sourceProcessCount > 0
            ? String(workspaceState.sourceProcessCount)
            : undefined,
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel(
            'sources',
            board.openThreadFromSwitcher.openSourcesTab
          )
      },
      {
        id: 'memory',
        label: 'Memory',
        icon: CioMemory,
        active: board.switcherPanelTabs.dockKindActive('memory'),
        badge: memoryProposalState.hasPending ? 'attention' : undefined,
        // On the rail only while a suggestion waits for review.
        overflow: !memoryProposalState.hasPending,
        badgeTitle: `${memoryProposalState.pendingCount} memory proposals need attention`,
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel(
            'memory',
            board.openThreadFromSwitcher.openMemoryTab
          )
      }
    ]
    if (!isConversation) {
      sessionTools.push({
        id: 'cloud-deployment',
        label: 'Cloud deployments',
        icon: CioCloud,
        active: board.switcherPanelTabs.dockKindActive('cloud-deployment'),
        overflow: true,
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel(
            'cloud-deployment',
            board.openThreadFromSwitcher.openCloudDeploymentsTab
          )
      })
    }
    if (import.meta.env.DEV) {
      sessionTools.push({
        id: 'debugger',
        label: 'Debugger',
        icon: CioDebugger,
        active: board.switcherPanelTabs.dockKindActive('debugger'),
        overflow: true,
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel(
            'debugger',
            board.openThreadFromSwitcher.openDebugger
          )
      })
    }

    // Temporary chats get their own hairline-separated slot: they are ephemeral
    // side conversations, not standing tools, and one button toggles the whole
    // set because the panel tabs them. The dashed mark names the tool; the mark
    // it carries is the set's own unread state, because a response that landed
    // while the panel was closed or parked on another tab has nowhere else to
    // surface.
    const temporaryChats: ContextDockItem[] = []
    if (board.temporaryChatTabs.temporaryChatTabs.length > 0) {
      const name =
        board.temporaryChatTabs.temporaryChatTabs.length === 1
          ? (board.temporaryChatTabs.temporaryChatTabs.at(-1)?.title ?? 'Quick chat')
          : `${board.temporaryChatTabs.temporaryChatTabs.length} quick chats`
      const unreadChats = board.temporaryChatTabs.unreadTemporaryChats.length
      temporaryChats.push({
        id: 'temporary-chat',
        label: board.switcherPanelTabs.dockKindActive('temporary-chat')
          ? `Hide ${name}`
          : `Show ${name}`,
        icon: CioTemporaryChat,
        active: board.switcherPanelTabs.dockKindActive('temporary-chat'),
        ...(unreadChats > 0
          ? {
              badgeColor: 'var(--color-thread-unread)',
              badgeTitle:
                unreadChats === 1
                  ? '1 quick chat has a response you have not read'
                  : `${unreadChats} quick chats have responses you have not read`
            }
          : {}),
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel(
            'temporary-chat',
            board.temporaryChatTabs.focusTemporaryChat
          )
      })
    }

    // The coordinator sits alone at the bottom, below its own hairline: it is
    // the thread's own supervision surface, not a general workspace tool.
    //
    // A thread with no session still offers the project's own designs and videos.
    // The work belongs to the project, not to the thread the user happens to be
    // on, so the entry is there whether or not a session is open and opens the
    // board for the kind it names.
    const authoredWork: ContextDockItem[] = []
    if (selectedThread) {
      const work = projectWorkState.stateFor(selectedThread.projectId, selectedThread.id)
      for (const kind of ['design', 'video'] as const) {
        const session = designCoordinatorState.stateFor(selectedThread.projectId, selectedThread.id)
        const sessionKind = session?.active ? session.kind : undefined
        if ((work?.[kind].length ?? 0) === 0 && sessionKind !== kind) continue
        // The project's work waits in More; work this thread made (or a session it
        // has open) slides out onto the rail so the thread shows it holds some.
        const threadOwns =
          sessionKind === kind ||
          (work?.[kind].some((entry) => entry.creatorThreadId === selectedThread.id) ?? false)
        authoredWork.push({
          id: `authored-work-${kind}`,
          label: `${AUTHORED_WORK_NAME_BY_KIND[kind]}s in ${authoredWorkOwnerLabel(selectedThread.projectId)}`,
          icon: AUTHORED_WORK_ICON_BY_KIND[kind],
          active: board.openThreadFromSwitcher.authoredWorkActive(kind),
          media: browserAudio.boardActivities(selectedThread.id, kind),
          overflow: !threadOwns,
          emerges: true,
          onSelect: () => board.openThreadFromSwitcher.openAuthoredWork(kind)
        })
      }
    }
    const coordination: ContextDockItem[] =
      board.openThreadFromSwitcher.coordinator &&
      board.openThreadFromSwitcher.coordinator.panel.component !== 'design'
        ? [
            {
              id: 'coordinator',
              label: board.openThreadFromSwitcher.coordinator.label,
              icon: board.openThreadFromSwitcher.coordinator.icon,
              active: board.switcherPanelTabs.dockKindActive('coordinator'),
              badge: board.openThreadFromSwitcher.coordinatorRailBadge,
              badgeColor: board.openThreadFromSwitcher.coordinatorRailBadgeColor,
              badgeTitle: board.switcherPanelTabs.coordinatorRailBadgeTitle,
              onSelect: () =>
                board.switcherPanelTabs.toggleDockPanel(
                  'coordinator',
                  board.openThreadFromSwitcher.openCoordinatorTab
                )
            },
            ...authoredWork
          ]
        : authoredWork

    // The display panel is not a tool to browse to: it exists because an agent
    // started or attached to a device (an emulator it launched, a simulator it
    // booted, a phone it drives over adb, wired or wireless). So the item appears
    // once that has happened, and an open tab keeps it there for as long as the
    // tab lives. Nothing here loads a capture until a device is actually being
    // worked on.
    const showsDisplay =
      displayAvailability.available ||
      contextSidebarState.tabs.some((tab) => tab.kind === 'display')
    if (showsDisplay) {
      coordination.push({
        id: 'display',
        label: board.switcherPanelTabs.dockKindActive('display')
          ? `Hide ${feature('display').name}`
          : `Show ${feature('display').name}`,
        icon: feature('display').icon,
        active: board.switcherPanelTabs.dockKindActive('display'),
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel('display', () =>
            contextSidebarState.openDisplayChooser(selectedThread.projectId, selectedThread.id)
          )
      })
    }

    // Browser tabs keep their own hairline-separated group: they are live pages,
    // not a written aside, so they do not ride with history.
    const browserTabs: ContextDockItem[] = []
    if (board.state.browserTabs.length > 0) {
      const name =
        board.state.browserTabs.length === 1
          ? (board.state.browserTabs.at(-1)?.title ?? 'Browser')
          : `${board.state.browserTabs.length} browser tabs`
      browserTabs.push({
        id: 'browser',
        label: board.switcherPanelTabs.dockKindActive('browser') ? `Hide ${name}` : `Show ${name}`,
        icon: CioThreadBrowser,
        active: board.switcherPanelTabs.dockKindActive('browser'),
        media: [
          ...new SvelteSet(
            board.state.browserTabs.flatMap((tab) => {
              const runtime = contextSidebarState.browserRuntime(tab.id)
              return [
                ...captureActivities(runtime),
                ...(runtime.audible && !runtime.muted ? ['audio' as const] : [])
              ]
            })
          )
        ],
        playing: board.state.browserTabs.some((tab) => {
          const runtime = contextSidebarState.browserRuntime(tab.id)
          return runtime.audible && !runtime.muted
        }),
        countBadge:
          board.switcherPanelTabs.browser.unfinishedDownloadCount > 0
            ? String(board.switcherPanelTabs.browser.unfinishedDownloadCount)
            : undefined,
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel('browser', board.state.focusBrowser),
        // Wrapped rather than passed by reference: the controller's handler reads
        // `this`, and the dock calls whatever it was given without a receiver, so a
        // bare method reference threw before it could open the menu.
        onContextMenu: (event: MouseEvent) =>
          void board.switcherPanelTabs.browser.openContextMenu(event)
      })
    }

    // Sub-agents appear only after the first one is opened. The group shares
    // one toggle, while the sidebar keeps each sub-agent in its own tab. The Bot
    // glyph is what marks a sub-agent; no rail colour does.
    const subagents: ContextDockItem[] = []
    if (board.focusSubagent.subagentTabs.length > 0) {
      const name =
        board.focusSubagent.subagentTabs.length === 1
          ? (board.focusSubagent.subagentTabs.at(-1)?.title ?? 'Sub-agent')
          : `${board.focusSubagent.subagentTabs.length} sub-agents`
      subagents.push({
        id: 'subagent',
        label: board.switcherPanelTabs.dockKindActive('subagent') ? `Hide ${name}` : `Show ${name}`,
        icon: CioSubagent,
        active: board.switcherPanelTabs.dockKindActive('subagent'),
        onSelect: () =>
          board.switcherPanelTabs.toggleDockPanel('subagent', board.focusSubagent.focusSubagent)
      })
    }

    // Auto-resolved gates sit at the very bottom of the rail: they are the
    // app's own record of what it decided while the user was away, not a
    // workspace tool. The item is keyed to the open conversation, so it appears
    // only on the thread a decision concerns (or on the task it ran for), and
    // disappears once that scope has nothing unread.
    const attentionScope: AutoAnswerThreadScope | null = selectedThread
      ? { id: selectedThread.id, projectId: selectedThread.projectId }
      : null
    const attentionItems = attentionScope ? attentionState.unreadFor(attentionScope) : []
    const autoAnswerTools: ContextDockItem[] =
      selectedThread && attentionItems.length > 0
        ? [
            {
              id: 'attention',
              label: 'Decisions made for you',
              icon: CioAttention,
              tone: 'warning',
              countBadge: String(attentionItems.length),
              active: board.switcherPanelTabs.dockKindActive('attention'),
              onSelect: () =>
                board.switcherPanelTabs.toggleDockPanel('attention', () =>
                  contextSidebarState.openAttention(selectedThread.projectId, selectedThread.id)
                )
            }
          ]
        : []

    return [
      history,
      workspaceTools,
      sessionTools,
      temporaryChats,
      coordination,
      browserTabs,
      subagents,
      autoAnswerTools
    ]
  })

  /**
   * Open the device an agent asked to mirror, on the thread that owns it.
   *
   * The offer names the thread whose work started the device, so the panel is
   * docked in that thread's project rather than in whichever thread the person
   * happens to be reading: the mirror, and the row that wears its mark, belong to
   * the thread driving the device. Focusing it is only right when that thread is
   * the one on screen; a device opened by work elsewhere is docked silently so it
   * never pulls the surface the person is looking at out from under them.
   */
  $effect(() => {
    const offer = displayAvailability.pendingTarget
    const thread = selectedThread
    if (!offer) return
    const ownerThreadId = offer.threadId ?? thread?.id
    const ownerProjectId = offer.projectId ?? thread?.projectId
    if (!ownerThreadId || !ownerProjectId) return
    displayAvailability.clearPendingTarget(offer.at)
    // A device another project is already mirroring stays in that project's dock:
    // this thread's row wears its own mark from the request, and a second capture
    // of the same device would cost the machine another stream for one picture.
    const mirroringProject = contextSidebarState.displayTabProjectFor(
      offer.target.kind,
      offer.target.sourceId
    )
    if (mirroringProject !== null && mirroringProject !== ownerProjectId) return
    contextSidebarState.openDisplayTarget(ownerProjectId, ownerThreadId, offer.target, {
      focus: ownerThreadId === thread?.id
    })
  })

  /**
   * Report every mirrored device and the thread that owns it, so the watch stops
   * looking for a device and each driving thread's row says its screen is on
   * display.
   *
   * Every dock is reported, not just the one on screen: a display tab belongs to
   * the project that owns the mirror, and closing it is what ends that project's
   * mirror. Reading only the active dock reported `null` whenever the person
   * switched project, and main then cleared the marks of every thread that was
   * driving a device even though those tabs were still mirroring them elsewhere.
   */
  $effect(() => {
    displayAvailability.notePanelTargets(contextSidebarState.mirroredDisplayTabs())
  })

  /**
   * The selected thread and project, held locally because the markup narrows them
   * inside an `{#if}` and a narrowed property access does not survive the callback
   * Svelte compiles that branch into.
   */
  /**
   * What the conversation shows, and what everything else reacts to.
   *
   * The pane reads the selection the click made (`paneThread`), which exists
   * immediately, and so does the list's own highlight: painting which row is open
   * is the click, not work that follows it. Every other surface in this view reads
   * `selectedThread`, which the store publishes one task later: Svelte applies
   * every reaction to a state change in one flush in component order, so a
   * selection published to the whole app at once made the dock, the git panel and
   * the board all re-derive and fire their own reads before the pane could mount.
   * Measured on the real app, that flush took 1.4 s for a blank thread - a six
   * millisecond template behind a second of unrelated reactions.
   */
  const paneThread = $derived(workspaceState.paneThread)
  const selectedThread = $derived(board.openThreadFromSwitcher.selectedThread)
  const activeProject = $derived(board.openThreadFromSwitcher.activeProject)

  // Opening an assistant later returns to the conversation the user was last in,
  // so the assistant view's own navigation is remembered as it happens, whoever
  // opened the thread (a tab, the sidebar, a notification, or a shortcut).
  $effect(() => rememberAssistantThread(selectedThread))

  /** The list's own actions, drawn at the foot of its panel. */
  function sidebarPanelActions(pane: 'folders' | 'threads' | 'chats'): SidebarPanelAction[] {
    if (pane === 'chats') {
      return [
        {
          id: 'new-chat',
          label: 'New chat',
          icon: CioPencil,
          shortcut: keymapState.keysFor('nav-new-thread'),
          run: () => board.markThreadReadAndApply.startNewChat()
        }
      ]
    }
    return [
      {
        id: 'new-project',
        label: 'New project',
        component: ProjectCreateControl as unknown as SidebarPanelAction['component'],
        props: {
          title: 'New project',
          label: 'New project',
          onProjectCreated: board.switcherPanelTabs.handleProjectCreated,
          onExisting: board.switcherPanelTabs.handleExistingProject
        }
      },
      {
        id: 'new-thread',
        label: 'New thread',
        icon: CioPlus,
        shortcut: keymapState.keysFor('nav-new-thread'),
        run: () => {
          const project = canHostProjectThread(board.openThreadFromSwitcher.activeProject)
            ? board.openThreadFromSwitcher.activeProject
            : null
          if (project) void board.createThreadInProject.createThreadInProject(project)
          else board.newThreadPicker.request()
        }
      }
    ]
  }
</script>

<!-- Welcome actions need a single listener even before the sidebar exists. -->
{#if board.props.mode === 'projects' || board.props.mode === 'threads'}
  <ProjectCreateControl
    mode="spotlight"
    onProjectCreated={board.switcherPanelTabs.handleProjectCreated}
    onExisting={board.switcherPanelTabs.handleExistingProject}
    triggerAddProject={board.state.projectCreateTrigger}
    triggerKind={board.state.projectCreateTriggerKind}
  />
{/if}

<svelte:document
  onpointerdowncapture={board.switcherPanelTabs.handleComposerPointerDown}
  onbeforeinputcapture={board.switcherPanelTabs.handleComposerTyping}
/>

<div class="flex h-full">
  <!-- Shared board.switcherPanelTabs.sidebar   Projects/Chats/Threads use WorkspaceSidebar; Assistant has its own.
       A view with nothing in its board.switcherPanelTabs.sidebar paints no board.switcherPanelTabs.sidebar at all, so an empty
       panel is never put in front of the user. -->
  {#if board.markThreadReadAndApply.workspaceSidebarVisible && board.props.mode === 'assistant'}
    {#await loadCachedPanelModule('module:lib/components/assistant/AssistantSidebar.svelte', () => import('../assistant/AssistantSidebar.svelte')) then { default: AssistantSidebar }}
      <AssistantSidebar
        bind:scroller={board.switcherPanelTabs.sidebarScroller}
        assistants={board.mergeThreadsInList.assistantList}
        tasks={board.markThreadReadAndApply.assistantTasks}
        runs={board.mergeThreadsInList.assistantRuns}
        runsByAssistant={board.mergeThreadsInList.runsByAssistant}
        selectedThreadId={activeThreadRowId(paneThread)}
        onOpenTask={board.markThreadReadAndApply.openAssistantTask}
        onOpenAssistantKnowledge={(assistant) =>
          void board.markThreadReadAndApply.openAssistantKnowledgeFor(assistant)}
        onMoveAssistant={(draggedId, targetId, position) =>
          void board.state.moveAssistant(draggedId, targetId, position)}
        onAssignTask={(taskId, assistantId) =>
          void board.mergeThreadsInList.assignAssistantTask(taskId, assistantId)}
        onCreateAssistant={board.markThreadReadAndApply.createAssistant}
        onCreateAssistantViaChat={board.markThreadReadAndApply.createAssistantViaChat}
        assistantCreateTrigger={board.mergeThreadsInList.assistantCreateTrigger}
      />
    {/await}
  {:else if board.markThreadReadAndApply.workspaceSidebarVisible}
    <WorkspaceSidebar
      bind:scroller={board.switcherPanelTabs.sidebarScroller}
      mode={board.props.mode}
      active={board.props.active}
      onSelectMode={(next) => navigate(next)}
      panelActions={sidebarPanelActions}
      projects={board.createThreadInProject.projects}
      visibleProjects={board.mergeThreadsInList.visibleProjects}
      projectIcons={board.createThreadInProject.projectIcons}
      loading={board.switcherPanelTabs.loading}
      activeThreadId={activeThreadRowId(paneThread)}
      threadsByProject={board.markThreadReadAndApply.threadsByProject}
      pinnedThreads={board.markThreadReadAndApply.pinnedThreads}
      pinnedProjects={board.markThreadReadAndApply.pinnedProjects}
      regularProjects={board.mergeThreadsInList.regularProjects}
      pinnedInboxThreads={board.markThreadReadAndApply.pinnedInboxThreads}
      standaloneThreads={board.markThreadReadAndApply.standaloneThreads}
      pinnedTimelineThreads={board.mergeThreadsInList.pinnedTimelineThreads}
      unpinnedTimelineThreads={board.switcherPanelTabs.unpinnedTimelineThreads}
      draftThreadKeys={board.markThreadReadAndApply.draftThreadKeys}
      typingThreadKeys={board.markThreadReadAndApply.typingThreadKeys}
      hasMoreHistory={board.mergeThreadsInList.hasMoreHistory}
      historyLoading={board.switcherPanelTabs.historyLoading}
      projectPageLoading={board.switcherPanelTabs.projectPageLoading}
      sidebar={board.switcherPanelTabs.sidebar}
      projectDialogs={board.createThreadInProject.projectDialogs}
      scopeActions={board.state.scopeActions}
      projectHasMoreInDb={board.switcherPanelTabs.projectHasMoreInDb}
      onLoadProjectThreadsPage={board.createThreadInProject.loadProjectThreadsPage}
      onLoadHistoryPage={board.createThreadInProject.loadHistoryPage}
      onSetProjects={(next: Project[]) => (board.createThreadInProject.projects = next)}
      onOpenThread={board.openThreadFromSwitcher.openThread}
      onRename={board.switcherPanelTabs.handleRename}
      onTogglePin={board.openThreadFromSwitcher.togglePin}
      onDelete={board.switcherPanelTabs.handleDelete}
      onFork={board.switcherPanelTabs.forkThread}
      onThreadDrop={board.mergeThreadsInList.handleThreadDrop}
      onPinnedThreadMove={board.markThreadReadAndApply.handlePinnedThreadMove}
      onTimelinePinnedMove={board.mergeThreadsInList.handleTimelinePinnedMove}
      onProjectMove={board.mergeThreadsInList.handleProjectMove}
      onCreateThread={async (project, scopeBucketId) => {
        await board.createThreadInProject.createThreadInProject(project, scopeBucketId)
      }}
      onOpenScopedThread={board.switcherPanelTabs.openScopedThread}
      onSwitchScopedProject={board.mergeThreadsInList.switchScopedProject}
    />
  {/if}

  <!-- Main Content. `overflow-clip`, not `overflow-hidden`: hidden is still a
       scroll container, and a panel sliding in on `fly` translates past this
       box, which grows the scrollable area. A focused control inside the
       arriving panel (the terminal is the one that focuses itself) then
       scrolls the whole shell down and the scroll clamps back as the slide
       settles, so the thread visibly dropped and rose. Clip makes this box
       never scrollable, so nothing can move it. -->
  <section class="flex min-w-0 flex-1 overflow-clip">
    <div
      class="grid h-full min-h-0 min-w-0 flex-1"
      style:grid-template-columns={board.contextPanelColumns.contextPanelColumns}
      style:grid-template-rows={board.contextPanelRows.contextPanelRows}
      style:--context-rail-width={board.panelExitMs.railTrackWidth}
      style:transition-property="--context-rail-width"
      style:transition-timing-function="cubic-bezier(0.215, 0.61, 0.355, 1)"
      style:transition-duration={board.panelExitMs.railTrackDuration}
    >
      <WorkspaceConversationPane
        mode={board.props.mode}
        active={board.props.active}
        selectedThread={paneThread}
        visibleProjects={board.mergeThreadsInList.visibleProjects}
        projectIcons={board.createThreadInProject.projectIcons}
        threadsByProject={board.markThreadReadAndApply.threadsByProject}
        config={board.props.config}
        updateConfig={board.props.updateConfig}
        restoreKey={board.markThreadReadAndApply.chatsComposerRestoreKey}
        sidebarHasContent={board.markThreadReadAndApply.workspaceSidebarHasContent}
        assistantForeignRunThreadId={board.mergeThreadsInList.selectedAssistantForeignRunThreadId}
        onNavigate={board.props.navigate}
        onForked={board.switcherPanelTabs.handleForkedThread}
        onContinueInProject={board.switcherPanelTabs.handleContinuedInProject}
        onProjectCreated={board.switcherPanelTabs.handleChatProjectCreated}
        onOpenScopeView={(thread) => void board.openThreadScopeView.openThreadScopeView(thread)}
        onOpenAssistantThread={board.markThreadReadAndApply.openAssistantTask}
        onSendChat={board.markThreadReadAndApply.createStandaloneChat}
        onStartChatDraft={board.markThreadReadAndApply.startChatDraft}
        onRequestAddProject={(kind) => {
          board.state.projectCreateTriggerKind = kind
          workspaceState.requestAddProject()
        }}
      />

      {#if board.panelExitMs.sidebarVisible || board.state.sidebarHostsFullscreenEditor}
        {#snippet contextSidebarContent()}
          <WorkspaceContextPanelContent
            active={board.props.active}
            gitPanelProjectId={board.state.gitPanelProjectId}
            gitPanelScopeBucketId={board.state.gitPanelScopeBucketId}
            gitPanelVisible={board.openThreadFromSwitcher.gitPanelVisible}
            terminalFullscreenTabId={board.openThreadFromSwitcher.terminalFullscreenTabId}
            browserFullscreenTabId={board.openThreadFromSwitcher.browserFullscreenTabId}
            displayFullscreenTabId={board.openThreadFromSwitcher.displayFullscreenTabId}
            {activeProject}
            {selectedThread}
            projectIcons={board.createThreadInProject.projectIcons}
            browser={board.switcherPanelTabs.browser}
            onDismissCoordinator={() => {
              const tab = contextSidebarState.sidebarActiveTab
              if (tab?.kind === 'coordinator') board.openThreadFromSwitcher.closeContextTab(tab.id)
            }}
            onContinueInThread={board.switcherPanelTabs.handleContinueInThread}
            onAttachToParent={board.switcherPanelTabs.handleAttachToParentChat}
            onOpenSubagent={board.openThreadFromSwitcher.openNestedSubagent}
            navigate={board.props.navigate}
            onOpenAssistantTask={board.markThreadReadAndApply.openAssistantTask}
            onSetupAssistantConnection={board.mergeThreadsInList.openAssistantConnectionSetup}
            onAdoptAssistantTask={board.mergeThreadsInList.requestTaskOwnerForTask}
          />
        {/snippet}

        <!-- Arrival only, deliberately: no `out:` on the closing sidebar.

             An `out:` transition makes Svelte pause the whole region until the
             transition reports done, and everything inside it stops updating
             while it is paused. If the region is reopened before that outro
             ends, Svelte resumes the very same subtree, and a resumed sidebar
             could then paint the panel it was paused on instead of the tool the
             rail had just selected, until the region was closed and opened
             again. Destroying the region on the frame it closes removes that
             state entirely; the column beside it still collapses over
             `railTrackDuration`, so the shell keeps its motion. -->
        <div
          class="min-h-0 min-w-0 {board.appBackgroundPanelKinds.rightSidebarFlushes
            ? 'border-l border-border'
            : ''}"
          style:grid-column="2"
          style:grid-row="1"
          style:visibility={board.panelExitMs.guideHidesToolPanel ? 'hidden' : 'visible'}
          in:fly={{ x: contextSidebarState.width, duration: motionDuration(200), easing: cubicOut }}
        >
          <div
            class="h-full min-h-0"
            {@attach board.props.active &&
            contextSidebarState.sidebarActiveTab?.kind === 'temporary-chat'
              ? fullscreenFileChatHost
              : undefined}
          >
            <ContextSidebar
              tabs={contextSidebarState.sidebarTabs}
              activeTabId={contextSidebarState.sidebarActiveTabId}
              width={contextSidebarState.width}
              height={contextSidebarState.terminalHeight}
              placement="right"
              content={contextSidebarContent}
              tabPresentation={board.mergeThreadsInList.tabPresentation}
              onSelect={(id) => contextSidebarState.focus(id)}
              onClose={board.openThreadFromSwitcher.closeContextTab}
              onFullscreenTab={board.openThreadFromSwitcher.openTabFullscreen}
              onMoveTab={(id, targetId, position) =>
                contextSidebarState.reorder(id, targetId, position)}
              onWidthChange={(width) => board.panelExitMs.handleRailWidthChange(width)}
              onHeightChange={(height) => contextSidebarState.setTerminalHeight(height)}
              onTerminalPlacementChange={(placement) =>
                contextSidebarState.setTerminalPlacement(placement)}
              onNewTerminal={board.openThreadFromSwitcher.openNewTerminal}
              onNewBrowser={() => board.openThreadFromSwitcher.openNewBrowserTab()}
              onNewDisplay={board.openThreadFromSwitcher.openDisplayChooser}
              onTabContextMenu={(id, event) =>
                void board.switcherPanelTabs.browser.openTabMenu(
                  id,
                  event,
                  board.openThreadFromSwitcher.closeContextTab
                )}
            />
          </div>
        </div>
      {/if}
      {#if board.state.terminalDockVisible}
        {#snippet terminalDockContent()}
          <WorkspaceTerminalDockContent
            terminalFullscreenTabId={board.openThreadFromSwitcher.terminalFullscreenTabId}
          />
        {/snippet}
        <div
          class="min-h-0 min-w-0"
          style:grid-column="1 / -1"
          style:grid-row="2"
          in:fly={{
            y: contextSidebarState.terminalHeight,
            duration: motionDuration(200),
            easing: cubicOut
          }}
          out:fly={{
            y: contextSidebarState.terminalHeight,
            duration: motionDuration(board.panelExitMs.PANEL_EXIT_MS),
            easing: cubicOut
          }}
        >
          <ContextSidebar
            tabs={contextSidebarState.terminalTabs}
            activeTabId={contextSidebarState.terminalActiveTabId}
            width={contextSidebarState.width}
            height={contextSidebarState.terminalHeight}
            placement="bottom"
            content={terminalDockContent}
            onSelect={(id) => contextSidebarState.focus(id)}
            onClose={board.openThreadFromSwitcher.closeContextTab}
            onFullscreenTab={board.openThreadFromSwitcher.openTabFullscreen}
            onMoveTab={(id, targetId, position) =>
              contextSidebarState.reorder(id, targetId, position)}
            onWidthChange={(width) => contextSidebarState.setWidth(width)}
            onHeightChange={(height) => contextSidebarState.setTerminalHeight(height)}
            onTerminalPlacementChange={(placement) =>
              contextSidebarState.setTerminalPlacement(placement)}
            onTerminalDockToggle={() => contextSidebarState.toggleTerminalDock()}
            onNewTerminal={board.openThreadFromSwitcher.openNewTerminal}
            onNewDisplay={board.openThreadFromSwitcher.openDisplayChooser}
          />
        </div>
      {/if}
    </div>
    {#if dockGroups.some((group) => group.length > 0)}
      <ContextDock groups={dockGroups} />
    {/if}
  </section>
</div>

{#snippet historyMenu()}
  <WorkspaceHistoryMenu
    onClose={() => (board.jumpToHistoryMessage.showHistoryMenu = false)}
    onSelect={board.jumpToHistoryMessage.jumpToHistoryMessage}
  />
{/snippet}

<!-- The Changes rail item's hover preview: the current change set's line totals
     and file count. The store tracked for the on-screen thread feeds it. -->
{#snippet changeSummaryFlyout()}
  <ChangeSummaryFlyout />
{/snippet}

<!-- Global-board.switcherPanelTabs.browser surfaces wait for `browserStore()` so their chunks are not
     fetched on a launch that never reaches the board.switcherPanelTabs.browser. Thread-board.switcherPanelTabs.browser
     fullscreen is loaded separately below when a thread tab asks for it. -->
{#if browserStore()}
  {#await loadCachedPanelModule('module:lib/components/workspace/WorkspaceBrowserDataModal.svelte', () => import('./WorkspaceBrowserDataModal.svelte')) then { default: WorkspaceBrowserDataModal }}
    <WorkspaceBrowserDataModal
      browser={board.switcherPanelTabs.browser}
      projects={board.createThreadInProject.projects}
    />
  {/await}

  {#await loadCachedPanelModule('module:lib/components/workspace/WorkspaceBrowserDownloadsModal.svelte', () => import('./WorkspaceBrowserDownloadsModal.svelte')) then { default: WorkspaceBrowserDownloadsModal }}
    <WorkspaceBrowserDownloadsModal browser={board.switcherPanelTabs.browser} />
  {/await}
{/if}

<!-- A new thread with no project open has no project to belong to yet, so the
     header's new-thread action (and Cmd/Ctrl+N) asks with the same project
     selector the chat hand-off uses. The chosen project mints the empty thread. -->
<ContinueInProjectModal
  open={board.newThreadPicker.open}
  title="New thread in a project"
  description="Choose the project this thread belongs to. It opens empty, ready for your first message."
  confirmLabel="Create thread"
  projects={board.newThreadPicker.projects}
  projectIcons={board.newThreadPicker.projectIcons}
  busy={board.newThreadPicker.busy}
  onClose={board.newThreadPicker.close}
  onContinue={(project) => void board.newThreadPicker.pick(project)}
  onProjectCreated={(project) => void board.newThreadPicker.projectCreated(project)}
/>

<WorkspaceRemoveProjectModals dialogs={board.createThreadInProject.projectDialogs} />

<WorkspaceEditProjectModal
  dialogs={board.createThreadInProject.projectDialogs}
  projectIcons={board.createThreadInProject.projectIcons}
/>

<ThreadSwitcher
  entries={board.switcherPanelTabs.recentSwitcherEntries}
  projects={board.mergeThreadsInList.visibleProjects}
  projectIconUrls={board.createThreadInProject.projectIcons}
  selectedKey={board.switcherPanelTabs.switcherSelectedKey}
  onSelect={board.openThreadFromSwitcher.openSwitcherEntry}
/>

{#if board.switcherPanelTabs.terminalFullscreenTab}
  {#await loadCachedPanelModule('module:lib/components/workspace/WorkspaceFullscreenTerminal.svelte', () => import('./WorkspaceFullscreenTerminal.svelte')) then { default: WorkspaceFullscreenTerminal }}
    <WorkspaceFullscreenTerminal
      tabId={board.openThreadFromSwitcher.terminalFullscreenTabId}
      onTabIdChange={(id) => (board.openThreadFromSwitcher.terminalFullscreenTabId = id)}
      onNewTerminal={board.openThreadFromSwitcher.openNewTerminal}
      onCloseTab={(id) => board.openThreadFromSwitcher.closeFullscreenTab('terminal', id)}
    />
  {/await}
{/if}
{#if board.openThreadFromSwitcher.displayFullscreenTabId}
  {#await loadCachedPanelModule('module:lib/components/workspace/WorkspaceFullscreenDisplay.svelte', () => import('./WorkspaceFullscreenDisplay.svelte')) then { default: WorkspaceFullscreenDisplay }}
    <WorkspaceFullscreenDisplay
      tabId={board.openThreadFromSwitcher.displayFullscreenTabId}
      onTabIdChange={(id) => (board.openThreadFromSwitcher.displayFullscreenTabId = id)}
      onNewTarget={() => board.openThreadFromSwitcher.openDisplayChooser()}
      onCloseTab={(id) => board.openThreadFromSwitcher.closeFullscreenTab('display', id)}
    />
  {/await}
{/if}
{#if board.openThreadFromSwitcher.browserFullscreenTabId}
  {#await loadCachedPanelModule('module:lib/components/workspace/WorkspaceFullscreenBrowser.svelte', () => import('./WorkspaceFullscreenBrowser.svelte')) then { default: WorkspaceFullscreenBrowser }}
    <WorkspaceFullscreenBrowser
      tabId={board.openThreadFromSwitcher.browserFullscreenTabId}
      onTabIdChange={(id) => (board.openThreadFromSwitcher.browserFullscreenTabId = id)}
      onNewBrowser={() => board.openThreadFromSwitcher.openNewBrowserTab()}
      onTabContextMenu={(id, event) =>
        void board.switcherPanelTabs.browser.openTabMenu(
          id,
          event,
          board.openThreadFromSwitcher.closeContextTab
        )}
      onCloseTab={(id) => board.openThreadFromSwitcher.closeFullscreenTab('browser', id)}
    />
  {/await}
{/if}

<!-- Closing a files tab with unsaved changes -->
<WorkspaceUnsavedChangesDialog
  target={board.switcherPanelTabs.closeTabTarget}
  onCancel={() => (board.switcherPanelTabs.closeTabTarget = null)}
  onDiscard={board.switcherPanelTabs.discardCloseTab}
  onSave={board.switcherPanelTabs.saveAndCloseTab}
/>

<!-- Which assistant takes on a task. Nothing in the Assistant view runs without
     one, so this is the question every task with no owner is answered with. -->
<AssistantOwnerPicker
  open={board.mergeThreadsInList.taskOwnerRequest !== null}
  assistants={board.mergeThreadsInList.assistantList}
  question={board.mergeThreadsInList.taskOwnerRequest?.mode === 'assign'
    ? `Who should take on “${board.mergeThreadsInList.taskOwnerRequest.taskLabel ?? 'this task'}”?`
    : 'Which assistant should this task belong to?'}
  onPick={(assistantId) => void board.mergeThreadsInList.pickTaskOwner(assistantId)}
  onNewAssistant={() => {
    board.mergeThreadsInList.taskOwnerRequest = null
    board.mergeThreadsInList.assistantCreateTrigger++
  }}
  onClose={() => (board.mergeThreadsInList.taskOwnerRequest = null)}
/>
