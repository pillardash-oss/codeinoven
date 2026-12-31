import type { CustomVendorIconSet } from '../custom-vendor-icon'
import type { VideoEditorGesture } from '../video/edit'
import type { IdeProgress } from '../editor-ide'
import type {
  NativeDockAck,
  NativeDockCommit,
  NativeDockKey,
  NativeDockInteraction,
  NativeDockRequest
} from '../native-dock'
import type {
  ComputerUseActivity,
  ComputerUsePipFrame,
  ComputerUsePipState,
  CuaUpdateProgress,
  ProviderConnectionInfo,
  ScreenshotCapture,
  Thread,
  TypesafeStatus
} from '../types'
import type {
  BrowserDevToolsState,
  BrowserDownload,
  BrowserExtension,
  BrowserExtensionActivityUpdate,
  BrowserExtensionCompanionSilent,
  BrowserExtensionProgress,
  BrowserExtensionSidePanel,
  BrowserFindResult,
  BrowserInspectorEvent,
  BrowserOpenRequestContext,
  BrowserPageKey,
  BrowserAgentTabClaim,
  BrowserPageState,
  BrowserPanelShortcutAction,
  BrowserPermissionRequest,
  BrowserPopupWindow,
  BrowserScreenSharePrompt,
  BrowserSitePermissionsPrompt,
  BrowserSwitcherKey
} from './browser'
import type {
  AgentNotificationPayload,
  CloseConfirmationPayload,
  NotificationSoundKind,
  SystemNotificationPermissionStatus,
  ThreadClickedPayload
} from './notifications'
import type { UpdaterStatus } from './updater'
import type {
  DisplayCaptureState,
  DisplayFrame,
  DisplayTargetOffer,
  DisplayThreadActivity
} from './display'
import type { SkillUpdateStatus } from '../types/utility'
import type {
  BrowserOverlayAck,
  BrowserStatusOverlay,
  BrowserStripOverlayInteraction,
  BrowserStripOverlayRequest,
  ToastOverlayInteractionReport,
  ToastOverlayRequestStack
} from '../browser-overlay'
import type { AppControlRequest } from '../app-control'

export const IPC_EVENT_CONTRACT = {
  'video:gesture': [] as unknown as [
    projectId: string,
    threadId: string,
    directory: string,
    gesture: VideoEditorGesture
  ],
  'oven:hostTrust:request': [] as unknown as [request: { requestId: string; prompt: string }],
  'oven:hostTrust:closed': [] as unknown as [requestId: string],
  'archive:changed': [] as unknown as [
    kind: import('../archives').ArchiveKind,
    id: string,
    archived: boolean
  ],
  'customVendors:iconChanged': [] as unknown as [
    payload: { providerId: string; icons: CustomVendorIconSet }
  ],
  'design:historyChanged': [] as unknown as [projectId: string, directory: string],
  'design:relocated': [] as unknown as [
    projectId: string,
    moves: Array<{ from: string; to: string }>
  ],
  /** One design or composition folder was deleted, with every record naming it. */
  'design:workDeleted': [] as unknown as [
    projectId: string,
    kind: import('./design').AuthoredWorkKind,
    directory: string
  ],
  /**
   * A project's design or video grouping changed, from this window or another.
   *
   * The record is shared, so every surface drawing it has to be told rather than
   * trusting what it read when it painted, and the stamp is what a reader compares
   * against the answer it already holds.
   */
  'design:workGroupsChanged': [] as unknown as [
    projectId: string,
    kind: import('./design').AuthoredWorkKind,
    updatedAt: number
  ],
  /** One design's screens were arranged, folded or regrouped somewhere. */
  'design:screenBoardChanged': [] as unknown as [
    projectId: string,
    directory: string,
    updatedAt: number
  ],
  /** One app call for the renderer to perform on the agent's behalf. The
   *  renderer answers on the `appControl:respond` invoke with the request id. */
  'appControl:request': [] as unknown as [request: AppControlRequest],
  'browser:overlay:docks': [] as unknown as [docks: NativeDockRequest[]],
  'browser:overlay:dockEvent': [] as unknown as [report: NativeDockInteraction],
  'browser:overlay:dockDrawn': [] as unknown as [ack: NativeDockAck],
  'browser:overlay:dockCommit': [] as unknown as [request: NativeDockCommit],
  'browser:overlay:dockKey': [] as unknown as [input: NativeDockKey],
  /** The shared overlay document died, so nothing projected into it can draw. */
  'browser:overlay:failed': [] as [],
  /** Post-paint feature IPC, chat, and harness registration completed. */
  'app:featuresReady': [] as [],
  /**
   * Whether the whole app still holds the keyboard, as main reads it.
   *
   * A renderer's own `document.hasFocus()` is false whenever an embedded view
   * (the global browser, a side panel) owns the keyboard, even though the app is
   * very much in front, and it is the only focus verdict a window can read for
   * itself. Main answers this one verdict for every window, so a surface can tell
   * "the user left the app" apart from "the user is in the app's browser".
   */
  'app:focusChanged': [] as unknown as [focused: boolean],
  /**
   * A region capture finished and is waiting to be attached to a prompt.
   *
   * The chord is claimed by main, so the window cannot be the thing that takes
   * the picture; it receives the finished, agent-sized file instead and puts it
   * in the active composer. Captures taken while no window exists are held by
   * main and read with `screenshot:pending` when one opens.
   */
  'screenshot:captured': [] as unknown as [capture: ScreenshotCapture],
  /**
   * Terminal sessions the app is ending on purpose (an update install stopping
   * work, or a kill from the task manager). Sent before the shell is killed so
   * the renderer stops respawning that session: a shell that exited on its own
   * is restarted like a desktop terminal, one the app stopped stays stopped.
   */
  'pty:sessionsClosed': [] as unknown as [ids: string[]],
  /**
   * The one-time start-at-login offer, raised right after an assistant gets its
   * first knowledge: the app asks whether it should start at login so a scheduled
   * run can fire after a restart. Sent at most once in an install's life, and
   * only while `launchAtLoginPrompted` is still false, so nothing has to guard
   * against a second prompt arriving.
   */
  'app:startAtLoginPrompt': [] as [],
  'agent:processesChanged': [] as unknown as [projectId: string, threadId: string],
  /**
   * How many commands a harness is still running in the background for a thread.
   *
   * A backgrounded command outlives its thread's turn, so the row reads settled
   * while real work continues; the thread row draws a terminal glyph from this
   * count. Sparse events keep a busy list cheap: one per change, not per row.
   */
  'agent:backgroundWork': [] as unknown as [projectId: string, threadId: string, count: number],
  /** Whether one thread's live turn is currently blocked on a sub-agent wait. */
  'agent:subagentWait': [] as unknown as [projectId: string, threadId: string, waiting: boolean],
  /** Live agent lifecycle/stream event broadcast to every window. */
  'agent:event': [] as unknown as [event: import('../types').AgentEvent],
  /**
   * A stream event another CodeInOven instance produced for a shared thread.
   *
   * The owning process forwards the observations of its run over the
   * cross-instance bus, so a window here renders the same conversation the
   * owning window renders instead of polling the shared durable log for it.
   * Separate from `agent:event` on purpose: only the process that owns the
   * harness process can act on a run, and every action wired to the local
   * channel is therefore out of reach for this one.
   */
  'agent:remoteEvent': [] as unknown as [payload: import('../types').RemoteAgentEventPayload],
  'taskManager:processesChanged': [] as [],
  'agent:temporaryChatExpired': [] as unknown as [temporaryChatId: string],
  'thread:deleted': [] as unknown as [projectId: string, threadId: string],
  /**
   * One stage of a project deletion running in the background: started,
   * per-phase progress, finished, or failed. The row stays greyed and inert
   * while this says `started`/`progress`, leaves the sidebar on `deleted`, and
   * comes back on `failed`.
   */
  'project:deletion': [] as unknown as [event: import('../project-deletion').ProjectDeletionEvent],
  /** Live thread snapshot push so sidebar indicators react without polling. */
  'thread:updated': [] as unknown as [thread: Thread],
  /**
   * Another CodeInOven instance wrote this thread's mirrored conversation.
   *
   * The mirror lives in the database both instances share, so the rows are
   * already there and a window only has to re-read the tail it is showing. Kept
   * separate from `thread:updated` on purpose: a message write is not a row
   * change, and routing it through the row push would re-run the whole reconcile
   * (working state, notices, draft label) for every batch.
   */
  'thread:messagesChanged': [] as unknown as [projectId: string, threadId: string],
  /** Lightweight draft-state push (flag + committed draft content). Kept
   *  separate from `thread:updated` so commits land while the user is typing
   *  without triggering the full-transcript reconcile. */
  'thread:draftUpdated': [] as unknown as [
    projectId: string,
    threadId: string,
    drafting: boolean,
    draftJson: string | null
  ],
  /** Branch association changed for a thread. */
  'thread:branchUpdated': [] as unknown as [projectId: string, threadId: string, branch: string],
  /** Authored-work sessions changed for a thread (its design/video markers). */
  'thread:authoredWorkUpdated': [] as unknown as [
    projectId: string,
    threadId: string,
    kind: import('./design').AuthoredWorkKind,
    kinds: import('./design').AuthoredWorkKind[]
  ],
  /** Note presence changed for a thread (saved or deleted). */
  'note:changed': [] as unknown as [projectId: string, threadId: string, hasNote: boolean],
  /** The armed set of agent-scheduled thread wakes changed. */
  'followUps:changed': [] as unknown as [notices: import('../follow-up').FollowUpNotice[]],
  /**
   * Threads another live CodeInOven instance is running right now, pushed
   * whenever that set changes. A second window has no harness for those turns
   * and receives none of their stream, so without this it can only show a
   * working spinner with no live output.
   */
  'thread:foreignRuns': [] as unknown as [notices: import('../types').ForeignRunNotice[]],
  /**
   * The persisted config was written. Broadcast so a surface that did not make
   * the change still shows the value that was saved, which matters when the
   * design board changes the work folders and Settings is open behind it.
   */
  'config:changed': [] as unknown as [config: import('../types').AppConfig],
  /**
   * A project's actions were written by someone other than the panel showing
   * them: another window, or an agent driving `projectActions:*` through app
   * control. The full ordered list travels, because a save can also land one
   * entry at a chosen position and a reader that only re-read the file would
   * still be guessing when to do it.
   */
  'projectActions:changed': [] as unknown as [
    projectId: string,
    actions: import('../project-actions').ProjectAction[]
  ],
  /** Assistants changed (created, updated, deleted, reordered). */
  'assistant:changed': [] as unknown as [assistants: import('../types').Assistant[]],
  /**
   * An assistant's Getting started checkpoint was saved. Only the assistant id
   * travels: the checkpoint itself is read on demand by the panel that shows it.
   */
  'assistant:checkpointChanged': [] as unknown as [assistantId: string],
  /** The set of pending missed scheduled runs changed. */
  'assistant:missedRunsChanged': [] as unknown as [runs: import('../types').MissedRun[]],
  /** The durable record of unattended runs changed (a run started or settled). */
  'assistant:backgroundRunsChanged': [] as unknown as [runs: import('../types').BackgroundRun[]],
  /** User-skipped scheduled slots changed, so next-run labels can refresh. */
  'assistant:skippedAssistantRunsChanged': [] as unknown as [runs: import('../types').SkippedRun[]],
  /**
   * The set of gates the app resolved without the user changed: one settled, or
   * the user dismissed one or all. Drives the amber attention rail item and its
   * panel.
   */
  'assistant:autoAnswersChanged': [] as unknown as [items: import('../types').AutoAnswerItem[]],
  /** The off-app audible alert for a notification, dispatched by the main
   *  process to a live renderer while the app is in the background. The in-app
   *  alert for a focused toast is played by the renderer itself, at the moment
   *  it shows that toast (see src/renderer/lib/notification-sound.ts). */
  'notification:playSound': [] as unknown as [kind: NotificationSoundKind],
  /** The payload for the notification card, plus the main process's verdict on
   *  whether the app is in focus. The renderer illustrates the card and plays
   *  its in-app alert, and it decides that alert solely from `appFocused`: main
   *  is the one authority on focus, because only it can see focus held by an
   *  embedded view or an auxiliary window that the top-level document's own
   *  `document.hasFocus()` cannot. */
  'notification:show': [] as unknown as [payload: AgentNotificationPayload, appFocused: boolean],
  /** One exception recorded by the main process, mirrored into every renderer's
   *  Exceptions tab so a failure the user never saw still has a visual record. */
  'app:error': [] as unknown as [entry: import('./app-errors').AppErrorRecord],
  /** Transient in-app toast (error/info, optional navigation action). An error
   *  toast keeps `details` behind its Copy action and is also filed in the App
   *  Errors panel. `id` lets the process that raised a condition withdraw the
   *  notice when the condition no longer holds. */
  'app:toast': [] as unknown as [
    payload: {
      id?: string
      message: string
      type: 'error' | 'info'
      details?: string
      projectId?: string
      threadId?: string
      action?: { label: string; projectId: string; threadId: string }
    }
  ],
  /** Withdraw one still-visible toast, because what it warned about was resolved. */
  'app:toast:dismiss': [] as unknown as [id: string],
  'notification:threadClicked': [] as unknown as [payload: ThreadClickedPayload],
  /** macOS notification authorization changed (delivery outcome or re-verification). */
  'notification:permissionStatus': [] as unknown as [status: SystemNotificationPermissionStatus],
  /** Emitted before the main process begins its shutdown disposal chain.
   *  The renderer should unsubscribe from IPC events and release resources. */
  'window:beforeQuit': [] as [],
  /**
   * Folders/files the operating system asked CodeInOven to open while the app
   * was already running (Finder/Explorer "Open in CodeInOven", a drop on the
   * Dock/taskbar icon, or a relayed launch argument). The renderer adds folders
   * as projects (deduplicated) and opens single files in the standalone viewer.
   */
  'openWith:paths': [] as unknown as [paths: import('../types').OpenedPath[]],
  /** Emitted when the app is asked to close while threads are still working or
   *  files have unsaved edits. The renderer populates `files` from its editor
   *  state and either confirms the close or shows the confirmation modal. */
  'window:confirmClose': [] as unknown as [payload: CloseConfirmationPayload],
  /**
   * Emitted just before the window is destroyed to keep running in the
   * background (park, not quit). The renderer gets a short grace window to
   * persist anything only it holds   the durable browser tab lists, editor
   * drafts it wants to keep   before the renderer process goes away.
   */
  'window:beforePark': [] as [],
  /**
   * This process's role against the shared backend, pushed on mount and
   * whenever the running instance set changes. A secondary shows the
   * "running in another instance" notice; the push is what clears it when
   * this instance is promoted after the owner exits.
   */
  'app:instanceRole': [] as unknown as [role: import('../types').InstanceRole],
  /**
   * Emitted when the user presses Cmd/Ctrl+W. The main process intercepts the
   * key (so the macOS "Close Window" menu accelerator never fires) and asks the
   * renderer to close the active in-app surface: modal, settings page, sidebar
   * panel, or thread. The shortcut never closes the native application window.
   */
  'window:closeShortcut': [] as [],
  /**
   * Emitted when the user presses Cmd/Ctrl+T while a terminal holds focus. The
   * main process intercepts the key (so ghostty-web never feeds it to the
   * shell) and asks the renderer to open a new terminal tab in the terminal
   * panel: right sidebar or bottom dock, whichever is active.
   */
  'window:newTerminalShortcut': [] as [],
  /**
   * Emitted when the user presses the mouse's back side button. Windows and
   * Linux surface it as the `browser-backward` app command in the main process;
   * the main process forwards it here so the renderer can route it to the
   * focused browser page's native history, or the app's history when the
   * browser does not own focus.
   * On macOS the renderer may see a raw `mousedown`/`auxclick` with button 3;
   * App.svelte sends it through the same focus-aware routing.
   */
  'window:historyBack': [] as [],
  /** Emitted when the user presses the mouse's forward side button. */
  'window:historyForward': [] as [],
  /**
   * The user asked for Settings from a native menu (the application menu, or the
   * menu bar icon's context menu on a platform without one). The renderer owns
   * the navigation, so main only names what to open.
   */
  'window:openSettings': [] as [],
  'updater:status': [] as unknown as [status: UpdaterStatus],
  /**
   * What a pending update install is still waiting on: working sessions first,
   * then browser downloads whose bytes are still arriving, then voice recordings
   * that have not been transcribed and pasted. Pushed on every deferred
   * decision, so a rail button, an open Settings card and the blockers modal all
   * read the same answer. A live terminal is never part of it: only threads,
   * downloads and dictation hold an update back. A browser tab in a call is
   * counted for the same reason: the restart ends its microphone or camera.
   *
   * Separate numbers rather than one payload object on purpose: the event
   * contract is one large union, and an object payload here pushes TypeScript's
   * representation of it past its complexity limit in the preload bridge.
   */
  'updater:waiting-for-work': [] as unknown as [
    threads: number,
    downloads: number,
    speech: number,
    calls: number
  ],
  /**
   * State of the app-owned TypeSafe (Jev) capability, pushed after any change
   * to the key or after a connection check, so an open Settings card never
   * shows a state the app has already moved past.
   */
  'typesafe:status': [] as unknown as [status: TypesafeStatus],
  /** Background pass over the skills CodeInOven installed (progress and result). */
  'utilities:skillUpdates': [] as unknown as [status: SkillUpdateStatus],
  /**
   * Live stages of one MCP OAuth authorization: the URL the browser has to
   * open, what it is waiting for, and how it ended. Pushed so an editor that
   * started the flow can follow it without polling, and so any other surface
   * showing the same utility never reports a stale grant.
   */
  'utilities:mcpOAuthEvent': [] as unknown as [payload: import('../types').McpOAuthEventPayload],
  /**
   * A language server's own work-done progress for IDE Mode.
   *
   * Servers report project loading as a notification, never as the answer to a
   * request, so this is the only channel that can carry it: the IDE panel shows
   * the percentage when the server sends one and its message otherwise, and the
   * entry clears when the server ends the work item.
   */
  'projectFiles:ideProgress': [] as unknown as [progress: IdeProgress],
  'computerUse:pipFrame': [] as unknown as [frame: ComputerUsePipFrame],
  'computerUse:pipState': [] as unknown as [state: ComputerUsePipState],
  /**
   * One preview frame for the display panel, already downscaled and encoded.
   *
   * Pushed rather than polled: a session only produces frames while its stage is
   * on screen, so the stream stopping is itself the signal that nothing is being
   * captured. `tabId` rides along so a frame that lands after its tab closed is
   * dropped instead of painted into another tab's stage.
   */
  'display:frame': [] as unknown as [frame: DisplayFrame],
  /** Where one display session is: starting, live, retrying, or failed. */
  'display:captureState': [] as unknown as [state: DisplayCaptureState],
  /** An agent started or attached to a display target, so the rail item appears. */
  'display:available': [] as unknown as [available: boolean],
  /** A thread started or stopped driving a display target, for its row's mark. */
  'display:activity': [] as unknown as [activity: DisplayThreadActivity],
  /**
   * A device the panel should mirror: a simulator or emulator that just came up,
   * or one an agent moved to. The renderer opens (or focuses) that target's tab, so
   * the panel shows the device being worked on rather than the last one opened.
   */
  'display:target': [] as unknown as [offer: DisplayTargetOffer],
  /**
   * Progress of an in-app Cua Driver update. The update itself answers over
   * `computerUse:updateCua`; this stream carries the installer's milestones so a
   * multi-minute download never looks like a hang.
   */
  'computerUse:cuaUpdate': [] as unknown as [progress: CuaUpdateProgress],
  /**
   * Emitted for every computer-use operation an agent performs, and again with
   * `active: false` when that thread's turn ends. Thread rows use this (not the
   * PiP state) so a row still signals desktop-scoped computer use, which has no
   * tracked window and therefore no PiP.
   */
  'computerUse:activity': [] as unknown as [activity: ComputerUseActivity],
  'browser:state': [] as unknown as [state: BrowserPageState],
  /** The set of browser tabs agents are working on changed. */
  'browser:agentTabClaimsChanged': [] as unknown as [claims: BrowserAgentTabClaim[]],
  /**
   * Agent pages main is letting go of, so the strip drops their rows.
   *
   * Main decides when a conversation's page has been idle long enough to release,
   * but the row lives in the browser strip. A destroy that only happened in main
   * would leave a row that opens nothing, which is the same clutter it was meant to
   * remove, so the close travels through the strip's own path: it removes the row and
   * destroys the tab.
   */
  'browser:releaseTabs': [] as unknown as [tabIds: string[]],
  /** Live provider connection health/status snapshot. */
  'providers:status': [] as unknown as [payload: ProviderConnectionInfo[]],
  /** DevTools open state changed for a browser tab (open/closed). */
  'browser:devToolsChanged': [] as unknown as [state: BrowserDevToolsState],
  /** One event from a tab's injected design inspector: a pick, a finished
   *  comment, a removed pin, or inspect mode ending on its own. */
  'browser:inspector': [] as unknown as [tabId: string, event: BrowserInspectorEvent],
  /**
   * A browser shortcut the renderer has to carry out, because it owns the tab
   * strip: focusing the address bar of a tab, closing or opening a tab.
   */
  'browser:panelShortcut': [] as unknown as [tabId: string, action: BrowserPanelShortcutAction],
  /**
   * What Chromium's find reported for a tab's page. The page is a native view, so
   * this is the only place a match count can come from; the find bar draws it and
   * nothing else.
   */
  'browser:findResult': [] as unknown as [result: BrowserFindResult],
  /**
   * A Ctrl+Tab switcher gesture pressed while a native page held the keyboard.
   * Main claimed the chord and handed this renderer the keyboard, so the switcher
   * opens from inside a page exactly as it does from the app's own chrome.
   */
  'browser:switcherKey': [] as unknown as [key: BrowserSwitcherKey],
  /**
   * An app shortcut a page did not handle, replayed so the app's own keymap
   * handlers run. Main offered the chord to the page first, so this is only sent
   * for a chord the page left alone; the renderer rebuilds a `keydown` from it and
   * dispatches it, which is what makes every existing binding work unchanged.
   */
  'browser:pageKey': [] as unknown as [key: BrowserPageKey],
  'browser:openRequested': [] as unknown as [url: string, context?: BrowserOpenRequestContext],
  /**
   * Every popup window the browser holds, whole, after any change to one of
   * them: one opened, closed itself, or moved on to another address. The rail
   * draws one tab per entry, and the list is short, so it is published whole
   * rather than as add/remove/update deltas.
   */
  'browser:popupWindowAction': [] as unknown as [
    popupId: string,
    action: 'open' | 'duplicate' | 'moveBox' | 'duplicateBox' | 'fullscreen',
    boxId: string | null
  ],
  'browser:popupWindows': [] as unknown as [popups: BrowserPopupWindow[]],
  /**
   * Every extension side panel the rail is hosting, whole, after any change to
   * one of them: an extension asked for one, it closed, or the tab it belonged to
   * went away. Like the popup list, it is short enough to publish whole rather
   * than as deltas.
   *
   * `chrome.sidePanel` is compiled out of this runtime, so this is the record an
   * extension declared through the compatibility shim rather than a surface the
   * runtime provided.
   */
  'browser:extensionSidePanels': [] as unknown as [panels: BrowserExtensionSidePanel[]],
  /**
   * Delivered to the native permission-prompt popup window (not the main
   * renderer): the page permission awaiting a decision, plus how many requests
   * are queued behind it.
   */
  'browser:popup:permission': [] as unknown as [
    request: BrowserPermissionRequest,
    context: { queueSize: number; projectLabel: string | null; systemAccessDenied: boolean }
  ],
  /**
   * The toast stack the native overlay should draw, delivered to the overlay
   * document rather than to the app renderer. The app window keeps its own copy
   * of the same state and draws nothing while the overlay is up. Null takes the
   * stack down without touching the rest of the window.
   */
  'browser:overlay:stack': [] as unknown as [stack: ToastOverlayRequestStack | null],
  /**
   * The browser's floating tab strip the native overlay should draw, delivered
   * to the overlay document. Null takes it down; the window itself stays for the
   * next surface that needs it.
   */
  'browser:overlay:strip': [] as unknown as [strip: BrowserStripOverlayRequest | null],
  /**
   * The link preview the native overlay should draw at the page's bottom-left,
   * delivered to the overlay document. Null takes it down. It is paint-only, so
   * unlike the stack and the strip it never carries a handler or a revision.
   */
  'browser:overlay:status': [] as unknown as [status: BrowserStatusOverlay | null],
  /**
   * One interaction with a toast the overlay drew, delivered back to the app
   * renderer, which runs the handler that toast holds (open the thread, copy the
   * details, and so on) and then drops the toast from its own state.
   */
  'browser:overlay:event': [] as unknown as [report: ToastOverlayInteractionReport],
  /**
   * One interaction with the floating tab strip the overlay drew: a tab picked, a
   * tab closed, or the pointer entering or leaving the strip's own rectangle
   * (which is what keeps the floating panel open while it is the overlay's to
   * draw). The app renderer owns what each one means.
   */
  'browser:overlay:stripEvent': [] as unknown as [report: BrowserStripOverlayInteraction],
  /**
   * The overlay has drawn what it was given, confirming that a press on a card or
   * a tab row can still reach the app renderer that owns the handler. The app
   * renderer holds the content in its own window until this arrives.
   */
  'browser:overlay:drawn': [] as unknown as [ack: BrowserOverlayAck],
  /** The native site-settings menu was closed; the panel resets its expanded state. */
  'browser:siteMenuClosed': [] as unknown as [],
  /** Open the Site Permissions modal for one origin, with every permission's
   *  remembered state so the modal draws without a round trip. */
  'browser:sitePermissions': [] as unknown as [prompt: BrowserSitePermissionsPrompt],
  /** A page asked to share the screen and no system picker is available, so the
   *  in-app source picker should be shown. */
  'browser:screenShareSources': [] as unknown as [prompt: BrowserScreenSharePrompt],
  /**
   * The browser's installed extensions, whole, after any change to them: one
   * installed, removed, or its enablement edited. The list is short, so it is
   * published whole rather than as deltas, and the rail redraws from it.
   */
  'browser:extensions': [] as unknown as [extensions: BrowserExtension[]],
  /** One step of the install currently running, so a fetch and an unpack report
   *  where they are instead of the surface freezing on a spinner. */
  'browser:extensionProgress': [] as unknown as [progress: BrowserExtensionProgress],
  /**
   * One extension's action state (badge, icon, title) for one box: for one tab,
   * or for every tab of the box when `tabId` is null. A `reset` means the
   * worker restarted and holds none of what it recorded before.
   */
  'browser:extensionActivity': [] as unknown as [update: BrowserExtensionActivityUpdate],
  /**
   * One extension wrote to its companion's native messaging host and the host
   * never wrote back, which is what a frozen desktop helper looks like from the
   * extension's side. The renderer tells the user to restart that program, since
   * the app cannot answer on its behalf and the extension waits forever.
   */
  'browser:extensionCompanionSilent': [] as unknown as [report: BrowserExtensionCompanionSilent],
  'browser:download': [] as unknown as [download: BrowserDownload],
  /**
   * A download the browser dropped from its own list (removed by the user, or
   * forgotten with the project). It carries no replacement record, so without
   * this the renderer's mirror of the list keeps a row main no longer has and
   * nothing can make it go away short of reopening the surface.
   */
  'browser:downloadRemoved': [] as unknown as [downloadId: string],
  'speech:progress': [] as unknown as [progress: import('../speech/types').SpeechProgressEvent],
  /**
   * Intent-search model download and index status. The Search settings page
   * mirrors this so a long download and a background reindex both report live.
   */
  'search:progress': [] as unknown as [progress: import('../search/types').SearchProgressEvent],
  /**
   * The semantic half of a spotlight thread search, delivered after its keyword
   * rows so the panel replaces them instead of waiting on the local model. The
   * `requestId` and `query` are the ones the invoke carried, and a panel that has
   * moved on drops the payload.
   */
  'threads:searchIntent': [] as unknown as [
    payload: {
      query: string
      requestId: number
      results: import('../types').ThreadSearchResult[]
    }
  ],
  /**
   * One live stage of a managed-worktree creation/adoption job. The renderer
   * keeps its docked job panel on these so the user sees real progress while
   * git, the environment copy and the setup commands run.
   */
  'scope:worktree:progress': [] as unknown as [
    progress: import('../types').ScopeWorktreeProgressEvent
  ],
  /**
   * An agent changed scope state (created, renamed, archived, deleted, synced
   * or merged a scope). The board reloads so agent-made scopes never hide
   * behind a stale snapshot.
   */
  'scope:boardChanged': [] as unknown as [event: import('../types').ScopeBoardChangedEvent],
  /**
   * A destructive scope action an agent asked for, awaiting the user's decision
   * in the app. Rendered as a confirmation dialog; the agent's tool call blocks
   * until it is answered or expires.
   */
  'scope:agentConfirmation': [] as unknown as [
    request: import('../types').ScopeAgentConfirmationRequest
  ],
  /** Live progress/prompt/completion updates for an in-app Pi OAuth sign-in. */
  'providerAccounts:oauthEvent': [] as unknown as [
    payload:
      | { loginId: string; kind: 'event'; event: import('../types').PiOAuthUiEvent }
      | {
          loginId: string
          kind: 'prompt'
          promptId: string
          prompt: import('../types').PiOAuthUiPrompt
        }
      | { loginId: string; kind: 'complete'; providerId: string }
      | { loginId: string; kind: 'failed'; error: string }
  ],
  /**
   * One live stage of a manual CIO Cleanup run. Only a run the user started
   * reports here: the daily sweep is silent, so a background pass can never
   * open a dockable panel the user did not ask for.
   */
  'cioCleanup:progress': [] as unknown as [
    progress: import('../types/cio-cleanup').CioCleanupProgress
  ],
  /**
   * CIO Cleanup state moved (a run started or finished, the retention setting
   * changed, or the user excluded or included a path). Surfaces re-read their
   * own view of the state rather than inferring it from a progress event, so a
   * scheduled run that shows no panel still updates the settings page.
   */
  'cioCleanup:stateChanged': [] as unknown as [
    state: import('../types/cio-cleanup').CioCleanupState
  ],
  /**
   * A thread's dispatched-run count moved: it just started work in another
   * project. Every thread row of that thread reads this so its orchestrator mark
   * appears without the sidebar re-reading anything.
   */
  'orchestration:changed': [] as unknown as [
    change: import('../types/orchestration').OrchestrationDispatchChange
  ],
  /**
   * One live stage of a push in flight, as git reports it. A push is a single
   * long round trip, so this is the only signal that a large one is moving; the
   * panel shows the percentage and nothing else depends on it.
   */
  'git:pushProgress': [] as unknown as [progress: import('../types/git').GitPushProgress]
}
