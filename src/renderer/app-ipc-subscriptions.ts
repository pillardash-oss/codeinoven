import { toast } from 'svelte-sonner'
import { appConfirm } from '$lib/stores/app-confirm.svelte'
import { invoke, subscribeGuarded } from '$lib/ipc.svelte'
import { scheduleDeferredWork } from '$lib/deferred-work'
import { playInAppAlert } from '$lib/notification-sound'
import { agentRuns } from '$lib/stores/agent-runs.svelte'
import { assistants } from '$lib/stores/assistants.svelte'
import { threadMessages } from '$lib/stores/thread-messages.svelte'
import { deletedThreadLanding } from '$shared/thread-deletion-landing'
import { isThreadExecutionActiveStatus } from '$shared/thread-status-policy'
import {
  appErrorState,
  captureError,
  errorHeadline,
  showToastError,
  showToastWarning
} from '$lib/stores/app-errors.svelte'
import { clearDraftLabelCookie } from '$lib/stores/draft-label'
import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
import { logRendererDev, logRendererError } from '$lib/system/renderer-logger'
import { notificationPanelState } from '$lib/stores/notification-panel.svelte'
import { isWorkspaceCovered } from '$lib/stores/page-surface.svelte'
import { viewShowsThread } from '$lib/content-view-threads'
import { rendererRecovery } from '$lib/stores/renderer-recovery.svelte'
import { pipState } from '$lib/stores/pip.svelte'
import { displayAvailability } from '$lib/stores/display-availability.svelte'
import { projectFilesWorkspace } from '$lib/stores/project-files.svelte'
import { scopeConfirmations } from '$lib/stores/scope-confirmations.svelte'
import { scopeJobs } from '$lib/stores/scope-jobs.svelte'
import { cioCleanupStore } from '$lib/stores/cio-cleanup.svelte'
import { scopeState } from '$lib/stores/scope.svelte'
import { skillUpdateState } from '$lib/stores/skill-updates.svelte'
import { standaloneFiles } from '$lib/stores/standalone-files.svelte'
import { temporaryChatUnread } from '$lib/stores/temporary-chat-unread.svelte'
import { threadNotesState } from '$lib/stores/thread-notes.svelte'
import { browserAgentClaims } from '$lib/stores/browser-agent-claims.svelte'
import { followUpsState } from '$lib/stores/follow-ups.svelte'
import { updaterState } from '$lib/stores/updater.svelte'
import { updateBlockers } from '$lib/stores/update-blockers.svelte'
import { workspaceState } from '$lib/stores/workspace.svelte'
import { browserStore } from '$lib/stores/browser-access.svelte'
import { browserAssistant } from '$lib/stores/browser-assistant.svelte'
import { openThreadById } from '$lib/threads/open-thread-by-id'
import {
  DEFAULT_THREAD_TITLE,
  type InstanceRole,
  type OpenedPath,
  type Project,
  type Thread,
  type ThreadSearchResult
} from '$shared/types'
import { APP_NAME } from '$shared/brand'
import { GLOBAL_BROWSER_PROJECT_ID, notificationSoundKind } from '$shared/ipc-contract'
import type {
  AgentNotificationPayload,
  AuthoredWorkKind,
  CloseConfirmationPayload,
  SystemNotificationPermissionStatus,
  ThreadClickedPayload
} from '$shared/ipc-contract'

export interface AppIpcSubscriptionDeps {
  openThreadFromNotification: (
    thread: Thread,
    project: Project | null,
    temporaryChatId?: string
  ) => Promise<void>
  setCloseConfirmation: (payload: CloseConfirmationPayload | null) => void
  confirmForceClose: () => Promise<void>
  setInstanceRole: (role: InstanceRole) => void
  /** Raise the one-time start-at-login offer (raised after an assistant's first knowledge). */
  showStartAtLoginOffer: () => void
  settleCloseConfirmationThread: (thread: Thread) => void
  handleCloseShortcut: () => void
  handleNewTerminalShortcut: () => void
  /** A native menu asked for Settings; the shell owns the navigation. */
  openSettings: () => void
  goBack: () => Promise<void>
  goForward: () => Promise<void>
  handleOpenedPaths: (paths: OpenedPath[]) => Promise<void>
  /**
   * Fold the semantic half of a spotlight thread search into the panel that
   * asked for it. Delivered after the keyword rows so the panel replaces rows
   * instead of waiting on the local embedding model.
   */
  applyThreadSearchIntent: (payload: {
    query: string
    requestId: number
    results: ThreadSearchResult[]
  }) => void
}

async function openNotificationThread(
  payload: ThreadClickedPayload,
  deps: AppIpcSubscriptionDeps
): Promise<void> {
  const { projectId, threadId } = payload
  try {
    const [project, thread] = await Promise.all([
      invoke('project:get', projectId),
      invoke('thread:get', projectId, threadId)
    ])
    if (!project || !thread) {
      // This is the one outcome a user cannot tell apart from a broken button:
      // the card said "Open thread" and the window did nothing. Say which half
      // of the thread is gone so a report of that click is answerable.
      logRendererDev(
        `A notification click could not open thread ${threadId}: ${project ? 'the thread' : 'the project'} is gone`
      )
      return
    }
    // Opening retires the thread's notices, except a needs-attention one whose
    // thread is still parked on the user: going to the card to answer it is not
    // answering it, so that entry stays until the status itself changes.
    notificationPanelState.reconcileThread(thread)
    await deps.openThreadFromNotification(thread, project, payload.temporaryChatId)
    logRendererDev(`A notification click opened thread ${threadId} in project ${projectId}`)
  } catch (error) {
    // A thread that was deleted before the click lands here and is expected,
    // but so is every real failure in the open path. Both used to be swallowed
    // whole, which left a click that did nothing with no record of why.
    logRendererError(`A notification click could not open thread ${threadId}`, error)
  }
}

function showAgentNotification(
  payload: AgentNotificationPayload,
  appFocused: boolean,
  deps: AppIpcSubscriptionDeps
): void {
  // The user is only "on" a thread while the workspace shell is actually showing
  // it. A full-page surface (the global browser, the Scope view, a Settings page)
  // keeps the shell mounted but hidden, so a thread left behind there must still
  // announce itself rather than being treated as already on screen. The view has
  // to belong to the thread's family as well: a selected assistant run stays
  // selected while the user reads the Projects or Chats view, and it is not on
  // screen there.
  const selected = workspaceState.selectedThread
  const onSelectedThread =
    !isWorkspaceCovered() &&
    selected?.id === payload.threadId &&
    selected.projectId === payload.projectId &&
    viewShowsThread(rendererRecovery.activeView, selected)
  // A side chat is read only while its own panel is the one on screen: the
  // thread being on screen is not enough, because the sidebar may be showing
  // another tab, be closed, or hold the chat behind a panel the user walked
  // away from. Anything short of that leaves the response unread.
  const readingTemporaryChat =
    !isWorkspaceCovered() &&
    payload.temporaryChatId !== undefined &&
    contextSidebarState.isTemporaryChatOnScreen(
      payload.projectId,
      payload.threadId,
      payload.temporaryChatId
    )
  if (payload.source === 'temporary-chat' && payload.temporaryChatId) {
    // A side-chat notification is only raised after the turn settled (completed
    // or failed), so any run state still marked busy is stale. Clear it as the
    // notice arrives, before the reader opens the chat from the toast or the
    // panel, so an already-answered response never reads as still working.
    agentRuns.completeSession(payload.projectId, payload.temporaryChatId)
    threadMessages.setWaitingIssue(payload.projectId, payload.temporaryChatId, null)
  }
  if (
    payload.source === 'temporary-chat' &&
    payload.kind === 'chat-completed' &&
    payload.temporaryChatId
  ) {
    if (readingTemporaryChat) {
      // The response landed in the panel the user is reading, so it is read on
      // arrival: a mark left over from a turn that finished while the panel was
      // away must not keep the row and rail dots lit over a response that is on
      // screen right now.
      temporaryChatUnread.clear(payload.projectId, payload.threadId, payload.temporaryChatId)
    } else {
      // The side chat finished while the user was not reading it: flag it so the
      // response is discoverable from the thread list and the context rail's own
      // icon. Cleared when the side-chat panel is focused.
      temporaryChatUnread.markUnread(payload.projectId, payload.threadId, payload.temporaryChatId)
    }
  }
  // A browser tab's assistant conversation is on screen only while the browser
  // view shows that tab with its agent sidebar open and that conversation
  // selected. Treat it as read in place, exactly like a selected workspace
  // thread, so a finished turn never toasts over the answer the user is looking
  // at and never stays unread behind the browser rail.
  const browser = browserStore()
  const readingBrowserChat =
    payload.projectId === GLOBAL_BROWSER_PROJECT_ID &&
    rendererRecovery.activeView === 'browser' &&
    browser !== null &&
    browser.agentSidebarShown &&
    browser.activeTab !== null &&
    browserAssistant.chatForTab(browser.activeTab.id)?.threadId === payload.threadId
  if (readingBrowserChat && appFocused) {
    browserAssistant.markChatRead(payload.threadId)
  }
  if (onSelectedThread || readingBrowserChat) {
    return
  }
  // The toast is shown from here, so this is the only place the in-app alert is
  // played: the cue exists exactly when the card does, and a suppressed toast
  // (the user is already on this thread) stays silent. Focus is main's verdict,
  // carried with the payload: this window never reads focus for itself, because
  // its own `document.hasFocus()` is false whenever an embedded view or an
  // auxiliary window holds the keyboard.
  playInAppAlert(notificationSoundKind(payload.kind, payload.projectId), appFocused)
  notificationPanelState.add(payload)
  // No `onDismiss`: a toast is a transient announcement that expires on its own,
  // so letting its expiry retire the panel entry would drop exactly the
  // notifications the user walked away from. The panel is the durable inbox and
  // a toast is not; the two are retired separately, the panel entry only by
  // opening its thread (see `reconcileThread`) or by the user dismissing it.
  const options = {
    id: payload.id,
    description: payload.body,
    duration: 8_000,
    action: {
      label: 'Open thread',
      onClick: (): void => {
        void openNotificationThread(payload, deps)
      }
    }
  }

  // A temporary (side) chat completion is a chat response that landed, so its
  // toast wears the chat-completion tone: `chat-completed` is raised only by a
  // side chat, and the branded toast stylesheet derives its border, wash, title
  // and icon from `--status`, so overriding it here recolours the whole card.
  const chatCompletedToastStyle = '--status: var(--color-chat-success);'
  // The assistant surface carries its own accent colour (the assistant space's
  // colour, on every assistant payload), so a completed run brands its toast
  // with that colour instead of reading as a generic success. The branded toast
  // stylesheet derives its border, wash, title and icon from `--status`, so
  // overriding it here recolours the whole card.
  const assistantToastStyle = `--status: ${payload.projectColor ?? 'var(--color-dimmed)'};`

  if (payload.source === 'assistant' && payload.kind === 'completed') {
    toast.success(payload.title, { ...options, style: assistantToastStyle })
  } else if (payload.kind === 'completed') {
    toast.success(payload.title, options)
  } else if (payload.kind === 'chat-completed') {
    toast.success(payload.title, { ...options, style: chatCompletedToastStyle })
  } else if (payload.kind === 'attention') {
    // A thread waiting for input is a status notice owned by the panel's
    // Attention tab, never an app error/warning entry.
    showToastWarning(payload.title, options)
  } else if (payload.kind === 'spec') {
    toast.info(payload.title, options)
  } else {
    // Record the real failure (message plus raw detail/stack) for the app
    // errors panel, then toast the generic title directly so the wrapper does
    // not re-capture a details-less duplicate entry.
    const detail = payload.errorDetail?.trim()
    captureError(detail ? errorHeadline(detail) : payload.title, {
      ...(detail ? { details: detail } : {}),
      thread: { projectId: payload.projectId, threadId: payload.threadId }
    })
    showToastError(payload.title, options)
  }
}

/**
 * Wire every renderer-side IPC push subscription App owns and return the
 * cleanup that unsubscribes them all.
 */
export function installAppIpcSubscriptions(deps: AppIpcSubscriptionDeps): () => void {
  // Main records its own exceptions and keeps a bounded snapshot, so a failure
  // raised before this renderer attached still lands in the Exceptions tab.
  const unsubscribeAppError = subscribeGuarded('app:error', (entry) => {
    appErrorState.ingest(entry)
  })
  void invoke('app:errors')
    .then((entries) => appErrorState.ingestMany(entries))
    .catch(() => undefined)
  const unsubscribeClick = subscribeGuarded('notification:threadClicked', (payload) => {
    void openNotificationThread(payload, deps)
  })
  const unsubscribeShow = subscribeGuarded('notification:show', (payload, appFocused) =>
    showAgentNotification(payload, appFocused, deps)
  )
  // A refused OS delivery is the only thing macOS tells the app about its
  // notification authorization. Surface it when it happens, with the one action
  // that resolves it, instead of leaving it buried in Settings where nobody
  // looks until they have already missed a card.
  let notificationPermissionWarned = false
  const handleNotificationPermission = (status: SystemNotificationPermissionStatus): void => {
    if (status.platform !== 'darwin') return
    if (status.status !== 'denied') {
      notificationPermissionWarned = false
      return
    }
    if (notificationPermissionWarned) return
    notificationPermissionWarned = true
    // A build whose signature identity does not match its bundle identifier is
    // refused by macOS before any setting is read, so pointing the user at
    // System Settings would send them to a pane with nothing to switch on.
    if (status.reason === 'signing-identity-mismatch') {
      showToastWarning(`${APP_NAME} cannot show system notifications in this build`, {
        id: 'notification-permission-blocked',
        description:
          'macOS refuses every notification this build asks for, so no System Settings toggle can fix it. Update the app to a build with the corrected packaging.',
        duration: 12_000
      })
      return
    }
    showToastWarning(`${APP_NAME} notifications are blocked`, {
      id: 'notification-permission-blocked',
      description:
        'macOS is not showing notification cards. Allow notifications so they reach you again.',
      duration: 12_000,
      action: {
        label: 'Open settings',
        onClick: (): void => {
          void invoke('notification:openSettings')
        }
      }
    })
  }
  const unsubscribeNotificationPermission = subscribeGuarded(
    'notification:permissionStatus',
    handleNotificationPermission
  )
  // A block recorded in an earlier session has no push to announce it, so read
  // the state once at startup. On macOS the main process answers by re-checking
  // the OS, which clears the state again as soon as the user allows
  // notifications back.
  void invoke('notification:getPermissionStatus')
    .then(handleNotificationPermission)
    .catch(() => undefined)
  const unsubscribeConfirmClose = subscribeGuarded('window:confirmClose', (payload) => {
    // The renderer owns the unsaved-file editor state, so it computes the
    // pending files here. Downloads arrive with the payload: main is the one
    // download owner, and its list is already the truth. With nothing pending
    // a quit proceeds right away.
    //
    // A park is never answered here. Parking tears the window down while the
    // backend keeps running, so it owes the user a message even when nothing is
    // pending: the app's browser, its previews, its terminals and its editors go
    // with the window and only come back when it is reopened. That is the user's
    // call to make, so the prompt is always shown.
    const files = [...projectFilesWorkspace.getUnsavedFiles(), ...standaloneFiles.getUnsavedFiles()]
    const park = payload.park === true
    if (
      !park &&
      payload.projects.length === 0 &&
      payload.tabs.length === 0 &&
      files.length === 0 &&
      payload.downloads.length === 0 &&
      payload.localAiDownloads.length === 0
    ) {
      void deps.confirmForceClose()
      return
    }
    deps.setCloseConfirmation({
      projects: payload.projects,
      tabs: payload.tabs,
      files,
      downloads: payload.downloads,
      localAiDownloads: payload.localAiDownloads,
      park
    })
  })
  const unsubscribeInstanceRole = subscribeGuarded('app:instanceRole', (role) => {
    deps.setInstanceRole(role)
  })
  // The one-time start-at-login offer. Main raises it once in an install's life,
  // right after an assistant gets its first knowledge, and only while
  // `launchAtLoginPrompted` is unanswered, so this only ever asks once.
  const unsubscribeStartAtLoginOffer = subscribeGuarded('app:startAtLoginPrompt', () => {
    deps.showStartAtLoginOffer()
  })
  const unsubscribeThreadUpdated = subscribeGuarded('thread:updated', (...args: unknown[]) => {
    const thread = args[0] as Thread
    // Once a real title exists the draft-derived label is no longer needed.
    if (thread.title !== DEFAULT_THREAD_TITLE) {
      clearDraftLabelCookie(thread.id)
    }
    scopeState.updateThread(thread)
    // A persisted status that no longer means a turn in flight is the one fact
    // that settles this window's run entry: the turn finalizer writes it when
    // the turn ends, so an idle event this window never received (a rebound or
    // replaced session id, a background step that owned the entry, a part that
    // re-armed busy after the terminal event) must not leave a finished turn
    // reading as work in progress on the row, the header and the rail. A parked
    // retry keeps its own entry so its clock survives, and `completeSession`
    // still yields the entry to a background workflow that owns it.
    // A turn this window just dispatched is the exception, and it is why a
    // provider or harness switch flickered: binding the new session publishes a
    // thread update while the row still carries the previous turn's settled
    // status, so this repair cleared a run that had not started yet and the
    // status read working, idle, then working again seconds later when the new
    // harness finally reported. An unconfirmed dispatch keeps its entry until a
    // live session states the run (or the send fails and settles it).
    if (
      thread.status !== 'working-paused' &&
      !isThreadExecutionActiveStatus(thread.status) &&
      agentRuns.isBusy(thread.projectId, thread.id) &&
      !agentRuns.isAwaitingDispatch(thread.projectId, thread.id)
    ) {
      agentRuns.completeSession(thread.projectId, thread.id)
    }
    const selected = workspaceState.selectedThread
    const onScreen = selected?.projectId === thread.projectId && selected.id === thread.id
    if (onScreen) {
      workspaceState.updateThread(thread)
      // The thread is the one the user is looking at, so whatever this update
      // announced has already been read in the conversation itself. Its notice
      // leaves the panel with it instead of waiting to be dismissed by hand.
      notificationPanelState.acknowledgeOpenThread(thread)
    }
    // Reconcile the thread's notices on every status update: a needs-attention
    // notice stays while the thread is parked (reading it answers nothing) and
    // leaves the moment the park ends, a failure or completion leaves once read.
    // The store returns immediately when no entry belongs to this thread, so a
    // status tick with nothing on the panel costs one scan of a short list.
    notificationPanelState.reconcileThread(thread)
    deps.settleCloseConfirmationThread(thread)
  })
  // The authored-work markers are pushed on their own light event (see
  // `broadcastThreadAuthoredWorkUpdated`) so the design-capability path can open
  // a session without the full `thread:updated` reconcile. Patch the fields in
  // place on the scope threads and the open thread, exactly as the branch update
  // does, so the row's markers appear the moment the agent enters a session. The
  // set is what the row draws, so it travels with the session kind and never
  // without it.
  const unsubscribeThreadAuthoredWorkUpdated = subscribeGuarded(
    'thread:authoredWorkUpdated',
    (...args: unknown[]) => {
      const [projectId, threadId, kind, kinds] = args as [
        string,
        string,
        AuthoredWorkKind,
        AuthoredWorkKind[]
      ]
      scopeState.patchAuthoredWorkKind(projectId, threadId, kind, kinds)
      const selected = workspaceState.selectedThread
      if (selected?.projectId === projectId && selected.id === threadId) {
        selected.authoredWorkKind = kind
        selected.authoredWorkKinds = [...kinds]
      }
    }
  )
  const unsubscribeThreadDeleted = subscribeGuarded('thread:deleted', (projectId, threadId) => {
    // An auditor is a child of the Sr. Engineer thread it audits, so closing it
    // (New Audit deletes and recreates it, retry does the same, a manual delete
    // takes it away) must land on the thread that owns the work. Only the open
    // thread matters here: a background deletion never moves the user. The
    // coordinator id is read before the row is removed, because removal drops
    // the only local copy of it.
    const deleted =
      workspaceState.selectedThread?.id === threadId ? workspaceState.selectedThread : null
    scopeState.removeThread(threadId)
    notificationPanelState.dismissForThread(projectId, threadId)
    temporaryChatUnread.clearThread(projectId, threadId)
    if (!deleted) return
    const landing = deletedThreadLanding(deleted)
    // Move to the coordinator first, without clearing the selection: clearing it
    // deactivates the context sidebar, which is the panel that holds the way
    // back to the Sr. Engineer, so the user came back to an auditor thread with
    // its coordinator panel gone. Only a reveal that could not happen hands the
    // shell back to the empty state it would have shown anyway.
    if (landing.kind === 'coordinator') {
      void openThreadById(projectId, landing.threadId).then((opened) => {
        if (!opened && workspaceState.selectedThread?.id === threadId) {
          workspaceState.clearThread()
        }
      })
      return
    }
    // A task owns the runs it produced, so deleting it sweeps them too: removing a
    // job from an assistant's clock also takes away the run the user was reading.
    // Land on that assistant's Getting started thread instead of the empty shell,
    // which also keeps the assistant's panel (where the job was removed) on screen.
    if (landing.kind === 'assistant') {
      const assistantId = landing.assistantId
      void assistants
        .knowledgeThread(assistantId)
        .then((setup) =>
          setup && setup.id !== threadId ? openThreadById(projectId, setup.id) : false
        )
        .then((opened) => {
          if (!opened && workspaceState.selectedThread?.id === threadId) {
            workspaceState.clearThread()
          }
        })
        .catch(() => {
          if (workspaceState.selectedThread?.id === threadId) workspaceState.clearThread()
        })
      return
    }
    workspaceState.clearThread()
  })
  // The spotlight's ranking by meaning is computed after its keyword rows land;
  // the open panel takes the merged ranking from here.
  const unsubscribeThreadSearchIntent = subscribeGuarded('threads:searchIntent', (payload) => {
    deps.applyThreadSearchIntent(payload)
  })
  // An agent created, renamed, archived, deleted, synced or merged a scope:
  // reload the board it changed so the user sees the worktree it made instead
  // of a stale snapshot.
  const unsubscribeScopeBoardChanged = subscribeGuarded('scope:boardChanged', (event) => {
    void scopeState.handleBoardChangedEvent(event)
  })
  // A destructive scope action an agent asked for waits on this dialog; its
  // answer is what releases the agent's parked tool call.
  const unsubscribeScopeConfirmation = subscribeGuarded('scope:agentConfirmation', (request) => {
    scopeConfirmations.enqueue(request)
  })
  const hostTrustPrompts = new Map<string, AbortController>()
  const unsubscribeHostTrust = subscribeGuarded('oven:hostTrust:request', (request) => {
    const controller = new AbortController()
    hostTrustPrompts.set(request.requestId, controller)
    void appConfirm
      .request(
        {
          title: 'Trust this Oven host?',
          body: [
            request.prompt,
            'Compare this fingerprint with the machine before accepting. OpenSSH will remember the approved key on this computer.'
          ],
          confirmLabel: 'Yes, trust host',
          cancelLabel: 'No, cancel',
          tone: 'primary'
        },
        controller.signal
      )
      .then(async (approved) => {
        hostTrustPrompts.delete(request.requestId)
        if (!controller.signal.aborted)
          await invoke('oven:hostTrust:respond', request.requestId, approved)
      })
      .catch((error: unknown) => logRendererError('Oven host verification response failed', error))
  })
  const unsubscribeHostTrustClosed = subscribeGuarded('oven:hostTrust:closed', (requestId) => {
    hostTrustPrompts.get(requestId)?.abort()
    hostTrustPrompts.delete(requestId)
  })
  // Listen from app start (not from the first local job): an agent-run
  // worktree has no renderer-owned job until its first progress event.
  scopeJobs.listen()
  // Same reason: the settings page and the file tree's exclusion menu read this
  // store's state, and neither of them owns the subscription that fills it.
  cioCleanupStore.listen()
  const unsubscribeCloseShortcut = subscribeGuarded('window:closeShortcut', () => {
    deps.handleCloseShortcut()
  })
  const unsubscribeNewTerminalShortcut = subscribeGuarded('window:newTerminalShortcut', () => {
    deps.handleNewTerminalShortcut()
  })
  const unsubscribeHistoryBack = subscribeGuarded('window:historyBack', () => {
    void deps.goBack()
  })
  const unsubscribeHistoryForward = subscribeGuarded('window:historyForward', () => {
    void deps.goForward()
  })
  const unsubscribeOpenSettings = subscribeGuarded('window:openSettings', () => {
    deps.openSettings()
  })
  // OS hand-offs that arrive after mount; the queue drain below covers the
  // paths that were already waiting when the renderer started.
  const unsubscribeOpenedPaths = subscribeGuarded('openWith:paths', (paths: OpenedPath[]) => {
    void deps.handleOpenedPaths(paths)
  })
  void invoke('openWith:consumePending')
    .then((paths: OpenedPath[]) => deps.handleOpenedPaths(paths))
    .catch(() => undefined)
  // The updater and the skill-update badge describe surfaces nobody has opened
  // yet (the rail's update control, the Utilities page), so they are read after
  // the first frame has painted instead of competing with the thread list for
  // the main process. Deferring `init` also defers its two push subscriptions;
  // both stores read the current status, so a push that lands in the gap is
  // recovered by that read rather than lost.
  scheduleDeferredWork('updater:init', () => {
    updaterState.init()
    updateBlockers.init()
  })
  scheduleDeferredWork('skillUpdates:init', () => skillUpdateState.init())
  // The PiP overlay subscribes to `computerUse:pipFrame`/`pipState` events;
  // initialise the store here so the overlay's dynamic import can be gated on
  // `pipState.active` without ever missing a frame.
  pipState.init()
  // Presence only: this is what turns the display rail item on when an agent
  // starts a device. The panel's own module (and its capture code) loads when the
  // item is actually opened.
  displayAvailability.init()
  // Load which threads carry a user note so sidebar rows and the right-dock
  // indicator can react; the store keeps itself in sync via `note:changed`.
  threadNotesState.init()
  // Which tabs agents are on, so a tab row can name the thread using it.
  browserAgentClaims.init()
  // Load which threads have an agent-scheduled wake so their rows can show it;
  // the store keeps itself in sync via `followUps:changed`.
  followUpsState.init()
  return () => {
    unsubscribeAppError()
    unsubscribeClick()
    unsubscribeShow()
    unsubscribeNotificationPermission()
    unsubscribeConfirmClose()
    unsubscribeInstanceRole()
    unsubscribeStartAtLoginOffer()
    unsubscribeThreadUpdated()
    unsubscribeThreadAuthoredWorkUpdated()
    unsubscribeThreadDeleted()
    unsubscribeThreadSearchIntent()
    unsubscribeScopeBoardChanged()
    unsubscribeScopeConfirmation()
    unsubscribeHostTrust()
    unsubscribeHostTrustClosed()
    for (const controller of hostTrustPrompts.values()) controller.abort()
    hostTrustPrompts.clear()
    unsubscribeCloseShortcut()
    unsubscribeNewTerminalShortcut()
    unsubscribeHistoryBack()
    unsubscribeHistoryForward()
    unsubscribeOpenSettings()
    unsubscribeOpenedPaths()
    updaterState.destroy()
    updateBlockers.destroy()
    skillUpdateState.destroy()
  }
}
