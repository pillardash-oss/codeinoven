import type { ComposerIdentity } from '../../chats/ComposerIdentity.svelte'
import { scopeState } from '$lib/stores/scope.svelte'
import { headlineQuotaWindow } from '$lib/format/usage'
import { accountLimits, createAccountUsageCache } from '$lib/stores/account-usage.svelte'
import { getProjectIcon } from '$lib/project-icons'
import { normalizeFastInference } from '$shared/fast-inference'
import { invoke } from '$lib/ipc.svelte'
import { LOCAL_OVEN_ID } from '$shared/ovens'
import { clearIndependentAuditIntent } from '$lib/stores/lifecycle-intent'
import { normalizeChatSettings } from '$lib/stores/thread-settings.svelte'
import { workspaceState } from '$lib/stores/workspace.svelte'
import { assistants } from '$lib/stores/assistants.svelte'
import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
import {
  coordinatorDockState,
  type CoordinatorDockPanel
} from '$lib/stores/coordinator-dock.svelte'
import { rendererRecovery } from '$lib/stores/renderer-recovery.svelte'
import { modelKey } from '$lib/model-keys'
import { INDEPENDENT_AUDIT_STOPPED_MESSAGE } from '$shared/audit/audit-stop-request'
import { DEFAULT_INDEPENDENT_AUDIT_PROMPT } from '$shared/audit/independent-audit-prompt'
import { ASSISTANT_SPACE_ID, GLOBAL_BROWSER_PROJECT_ID } from '$shared/types'
import type {
  ComposerProject,
  Thread,
  ThreadSettings,
  ThreadContextUsage,
  AgentMessage,
  AgentAccountUsageOverrides,
  AgentContextUsage,
  Project,
  AuditReport
} from '$shared/types'
import { mergeContextUsage, withoutContextOccupancy } from '../thread-usage-merge'
import type { ThreadView } from './ThreadView-board.svelte'
import { DEFAULT_SETTINGS } from '$lib/stores/thread-settings.svelte'
import { BoardUnit } from '$lib/components/board-unit'
/** One concern of the ThreadView board. */
export class ThreadViewContextUsage extends BoardUnit<ThreadView> {
  constructor(root: ThreadView) {
    super(root)
  }

  /** Reads the audit settings once the board can resolve them. */
  bindAuditSettings(): void {
    this.auditSettings = this.root.sources.auditSettingsForThread()
  }
  project = $state<Project | null>(null)

  /**
   * What the composer is writing into, which the shoe names once.
   *
   * The thread's own project id already says what it is: the assistant space
   * holds assistant tasks and their runs, the hidden browser container holds one
   * conversation per browser tab, and everything else is a project thread   or a
   * plain chat, which is what a chat in the chats view is: a conversation with no
   * project, no assistant and no page behind it.
   */
  composerIdentity(target: Thread, isNewThread: boolean): ComposerIdentity {
    // A browser tab's assistant conversation is a thread of the hidden browser
    // container that happens to be opened with a controller, so its space has to
    // be read before the controller rule below: that rule describes a side chat,
    // and naming this one a temporary chat would be wrong twice over (it is
    // durable, and it is the browsing agent's own).
    if (target.projectId === GLOBAL_BROWSER_PROJECT_ID) return { kind: 'browser-agent' }
    // A temporary chat is a conversation of its own, not a thread of the project
    // it was opened from. Its thread carries that project's id only because that
    // is where its files are read from, so the space checks below would name it
    // as one of that space's assistant tasks: the assistant mark and the side
    // chat's own title in place of what it actually is.
    if (this.root.loadOlderMessages.hasController) return { kind: 'chat', temporary: true }
    if (target.projectId === ASSISTANT_SPACE_ID) {
      // A bound task works in a real checkout, so the shoe states that project's
      // branch beside the scope exactly as a project thread does.
      const boundProject = this.boundProject(target)
      // A run inherits its task's assistant, so this resolves for a task and each
      // of its runs alike; an assistant-less task is named by itself.
      const assistant = assistants.assistantForTask(target)
      if (assistant) {
        return { kind: 'assistant', assistant, ...(boundProject ? { project: boundProject } : {}) }
      }
      return { kind: 'task', task: target, ...(boundProject ? { project: boundProject } : {}) }
    }
    if (!this.root.props.chatMode && this.project) {
      return {
        kind: 'project',
        activeProjectId: target.projectId,
        project: {
          name: this.project.name,
          path: this.project.path,
          source: this.project.source,
          host: this.project.host,
          iconUrl: getProjectIcon(
            this.project,
            this.root.switchProject.projectIconUrl ?? undefined
          ),
          branch: target.branch
        },
        interactive: isNewThread,
        onSwitchProject: (pid: string) => void this.root.switchProject.switchProject(pid)
      }
    }
    return { kind: 'chat' }
  }

  /**
   * The project checkout a bound assistant task works in, shaped as the shoe's
   * project identity so the binding reads as one row rather than a second bar.
   *
   * The branch is the thread's own recorded branch, which is what the project
   * thread identity uses for the same pill.
   */
  private boundProject(target: Thread): ComposerProject | undefined {
    const bound = target.boundScope
    if (!bound) return undefined
    const project = scopeState.projectRecords.find((record) => record.id === bound.projectId)
    if (!project) return undefined
    return {
      name: project.name,
      path: project.path,
      source: project.source,
      host: project.host,
      iconUrl: getProjectIcon(project, this.root.switchProject.projectIconUrl ?? undefined),
      branch: target.branch
    }
  }

  contextUsage = $derived.by((): AgentContextUsage | undefined => {
    let latestMessage: AgentMessage | undefined
    let latestTokens: NonNullable<AgentContextUsage['tokens']> | undefined
    let latestReportedContextUsed: number | undefined
    let latestEstimatedContextUsed: number | undefined
    let latestRateLimits: AgentContextUsage['rateLimits'] | undefined
    let latestCredits: AgentContextUsage['credits'] | undefined
    let costUsd = 0
    // The harness's own session-cumulative spend (pi reports it on every usage
    // refresh). Preferred over the per-message sum when present, because the
    // loaded transcript can be a page while this covers the whole session.
    let latestSessionCostUsd: number | undefined

    const emptyTokens: NonNullable<AgentContextUsage['tokens']> = {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0
    }

    // The coarse snapshot, not the per-flush array: the meter is a header
    // value, and mid-stream updates at the snapshot cadence are indistinguishable.
    for (const message of this.root.loadOlderMessages.scanMessages) {
      if (message.role !== 'assistant') continue
      // Usage belongs to the harness/provider that reported it. Do not carry
      // cost, context, tokens, or quota across a harness switch; records with
      // unknown provenance are intentionally excluded from the live meter.
      if (
        message.harnessId !== this.root.loadOlderMessages.settings.harnessId ||
        message.providerId !== this.root.loadOlderMessages.settings.providerId
      )
        continue
      // A compaction summary rewrites the harness's context: occupancy and
      // token totals reported by earlier messages no longer describe the
      // session. Drop them here so the meter never shows a stale
      // pre-compaction reading (e.g. a stuck "≈100%")   the next reported
      // or estimated turn re-seeds the signal from the compacted context.
      if (
        message.origin === 'compaction' ||
        message.parts.some((part) => part.type === 'compaction-summary')
      ) {
        latestReportedContextUsed = undefined
        latestEstimatedContextUsed = undefined
        latestTokens = undefined
      }
      latestMessage = message
      const stepCost = message.parts.reduce(
        (total, part) => total + (part.type === 'step-finish' ? (part.cost ?? 0) : 0),
        0
      )
      costUsd += message.cost ?? stepCost
      if (message.sessionCostUsd !== undefined) latestSessionCostUsd = message.sessionCostUsd
      // Prefer the message-level (whole-turn) usage the harness reports; while
      // a turn is still streaming, sum every completed step so the indicator
      // grows monotonically instead of bouncing between per-step token counts
      // on each tool call.
      const cumulativeSteps = message.parts.reduce(
        (total, part): NonNullable<AgentContextUsage['tokens']> => {
          if (part.type !== 'step-finish' || !part.tokens) return total
          return {
            input: total.input + part.tokens.input,
            output: total.output + part.tokens.output,
            reasoning: total.reasoning + part.tokens.reasoning,
            cacheRead: total.cacheRead + part.tokens.cacheRead,
            cacheWrite: total.cacheWrite + part.tokens.cacheWrite,
            total: total.total + part.tokens.total
          }
        },
        emptyTokens
      )
      const tokens =
        message.tokens && message.tokens.total > 0
          ? message.tokens
          : cumulativeSteps.total > 0
            ? cumulativeSteps
            : undefined
      const hasUsageSnapshot =
        tokens !== undefined ||
        message.contextUsed !== undefined ||
        (message.rateLimits?.length ?? 0) > 0 ||
        message.credits !== undefined
      if (hasUsageSnapshot) {
        // Token, context, and account quota telemetry arrive independently.
        // Preserve each latest snapshot so a token-only update cannot erase a
        // previously reported quota status when the user reveals live usage.
        // Context occupancy is kept in two tracks: a provider-reported reading
        // always wins over an estimated one, so a late estimate (or an older
        // transcript where the estimate flag was lost) can never drag the
        // meter down from the real occupancy the provider reported.
        if (tokens) latestTokens = tokens
        if (message.contextUsed !== undefined) {
          if (message.contextEstimated === true) {
            if (latestReportedContextUsed === undefined) {
              latestEstimatedContextUsed = message.contextUsed
            }
          } else {
            latestReportedContextUsed = message.contextUsed
            latestEstimatedContextUsed = undefined
          }
        }
        if (message.rateLimits?.length) latestRateLimits = message.rateLimits
        if (message.credits) latestCredits = message.credits
      }
    }

    if (!latestMessage) return undefined
    // The selected model's account-accurate window outranks whatever the latest
    // turn reported: a live harness session keeps reporting the window it
    // started with, so a model (or account) switch would otherwise keep driving
    // the meter with the previous window.
    const contextWindow =
      this.root.currentWorkingTraceAttribution.configuredContextWindow ??
      latestMessage.contextWindow
    // Only the explicit composed-request estimate is an estimate. Falling back
    // to the harness's own reported token total is a provider reading   the
    // last request's prompt plus completion is the occupancy the provider
    // actually processed   so it must never wear the "this harness does not
    // report context telemetry" caveat while the turn is still running.
    const contextEstimated =
      latestReportedContextUsed === undefined && latestEstimatedContextUsed !== undefined
    const contextUsed =
      latestReportedContextUsed ?? latestEstimatedContextUsed ?? latestTokens?.total
    const displayCostUsd = latestSessionCostUsd ?? costUsd
    if (
      contextWindow === undefined &&
      contextUsed === undefined &&
      latestTokens === undefined &&
      latestRateLimits === undefined &&
      latestCredits === undefined &&
      displayCostUsd <= 0
    ) {
      return undefined
    }
    return {
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(contextUsed === undefined ? {} : { contextUsed }),
      ...(contextUsed !== undefined && contextEstimated ? { contextEstimated: true } : {}),
      ...(contextWindow !== undefined && contextUsed !== undefined
        ? { contextPercent: Math.min(100, (contextUsed / contextWindow) * 100) }
        : {}),
      costUsd: displayCostUsd,
      ...(latestTokens ? { tokens: latestTokens } : {}),
      rateLimits: latestRateLimits ?? [],
      ...(latestCredits ? { credits: latestCredits } : {})
    }
  })

  /** Snapshot of usage actually rendered   it settles at the end of a turn or
   *  after a quiet period, and flushes to the latest value on hover. */
  contextUsageDisplay = $state<AgentContextUsage | undefined>(undefined)

  commitContextUsage(usage: AgentContextUsage): void {
    // A thread with no assistant turn holds no conversation, so it has nothing
    // to persist about occupancy. Persisting one (a probe's system-prompt
    // baseline, or a snapshot written before this rule existed) is what let an
    // empty thread restore a 17% meter on the next mount.
    const committed = this.describesConversation() ? usage : withoutContextOccupancy(usage)
    this.contextUsageDisplay = committed
    this.root.unmirroredTraceStartTime.contextUsageCommittedAt = Date.now()
    const snapshot: ThreadContextUsage = {
      ...committed,
      harnessId: this.root.loadOlderMessages.settings.harnessId,
      providerId: this.root.loadOlderMessages.settings.providerId,
      modelId: this.root.loadOlderMessages.settings.modelId,
      ...(this.root.handleAgentEvent.thread.sessionId
        ? { sessionId: this.root.handleAgentEvent.thread.sessionId }
        : {})
    }
    // Persist with the thread so the next mount restores instantly. Fire and
    // forget   the live value is already displayed; a failed write only delays
    // the next seed.
    void invoke(
      'thread:setContextUsage',
      this.root.handleAgentEvent.thread.projectId,
      this.root.handleAgentEvent.thread.id,
      snapshot
    ).catch(() => {})
  }

  /** Live quota fetched from the harnesses; layered over message data so old
   *  threads (or threads whose turns predate quota capture) still show current
   *  rate-limit windows and credits in the battery popover. One entry per
   *  harness used on the thread. */
  accountUsageCache = createAccountUsageCache()

  /** The account the composer is set to send on. */
  selectedAccount = $derived.by((): AgentAccountUsageOverrides => {
    const { harnessId, providerId, accountId, ovenId } = this.root.loadOlderMessages.settings
    // The Oven this thread runs on answers only when this machine has no such
    // harness installed; a local reading always wins over it, and a thread on
    // this device asks no other machine at all.
    return { harnessId, providerId, accountId, ovenId: ovenId ?? LOCAL_OVEN_ID }
  })

  selectedAccountLimits = $derived(accountLimits(this.selectedAccount))

  /**
   * Turn progress as a primitive, so a republished transcript that reports the same
   * occupancy does not keep postponing the shoe's pending read.
   */
  usageActivity = $derived(this.contextUsage?.contextUsed)

  /** The window the shoe states beside the context meter. */
  shoeLimit = $derived(
    headlineQuotaWindow(this.selectedAccountLimits ?? [], {
      harnessId: this.root.loadOlderMessages.settings.harnessId,
      modelId: this.root.loadOlderMessages.settings.modelId
    })
  )

  /**
   * Update the shoe without committing the thread's usage snapshot: that write
   * belongs to turns and hovers, not to opening a thread.
   */
  refreshShoeLimit(): void {
    const { projectId, id: threadId } = this.root.handleAgentEvent.thread
    void this.accountUsageCache.refresh({ ...this.selectedAccount, projectId, threadId })
  }

  revealContextUsage(): void {
    if (this.contextUsage) this.commitContextUsage(this.contextUsage)
    void this.root.studioTemporaryChatContext.refreshEfficiencyKpis()
    // Fetch live quota only when the battery is revealed (hover), and only if
    // the cached copy is stale   never on thread open.
    if (this.accountUsageCache.isStale()) void this.refreshAccountUsageOnDemand()
  }

  /**
   * Whether the thread holds a conversation a usage reading could describe.
   *
   * Occupancy belongs to a conversation, so a thread with no assistant turn has
   * nothing to report and nothing to seed: an empty thread's meter must stay
   * empty rather than adopt a live session's system-prompt baseline.
   */
  private describesConversation(): boolean {
    return this.root.loadOlderMessages.scanMessages.some((message) => message.role === 'assistant')
  }

  async refreshAccountUsageOnDemand(): Promise<void> {
    // Drop a response for a harness selection the user already moved away
    // from   an out-of-order resolve must not clobber the current selection.
    const refreshKey = `${this.root.loadOlderMessages.settings.harnessId}:${this.root.loadOlderMessages.settings.accountId ?? ''}:${this.root.loadOlderMessages.settings.providerId}:${this.root.loadOlderMessages.settings.ovenId ?? ''}`
    const usageList = await this.accountUsageCache.refresh(
      {
        ...this.selectedAccount,
        // Name the thread so the reading can only be answered by this thread's
        // own session. Account quota ignores it; context occupancy must never
        // come from another conversation's live process.
        projectId: this.root.handleAgentEvent.thread.projectId,
        threadId: this.root.handleAgentEvent.thread.id
      },
      () =>
        refreshKey !==
        `${this.root.loadOlderMessages.settings.harnessId}:${this.root.loadOlderMessages.settings.accountId ?? ''}:${this.root.loadOlderMessages.settings.providerId}:${this.root.loadOlderMessages.settings.ovenId ?? ''}`
    )
    // The main process resolves the account, and its id differs from the saved
    // selection whenever a provider has a single account or none was pinned.
    const currentUsage = usageList.find(
      (usage) =>
        usage.harnessId === this.root.loadOlderMessages.settings.harnessId &&
        usage.providerId === this.root.loadOlderMessages.settings.providerId
    )
    if (currentUsage) {
      // Fold the fresh quota over whatever the meter already shows so an empty
      // rate-limit list or missing credits can never erase the bars the user is
      // viewing   it can only replace them with newer, richer data.
      const merged = mergeContextUsage(this.contextUsageDisplay, {
        ...(this.contextUsageDisplay ?? {
          costUsd: 0,
          rateLimits: []
        }),
        rateLimits: currentUsage.rateLimits,
        // A harness reading only supplies the window when the app has none for
        // this model   a live session's stale window must never replace the
        // window the user just configured.
        ...(this.root.currentWorkingTraceAttribution.configuredContextWindow === undefined &&
        this.contextUsage?.contextWindow === undefined &&
        currentUsage.contextWindow !== undefined
          ? { contextWindow: currentUsage.contextWindow }
          : {}),
        // A live reading only SEEDS occupancy the thread never reported (an
        // old thread whose turns predate capture). The thread's own reported
        // occupancy always wins: a probe answers for whichever session it
        // reached, and letting it overwrite a real reading is what made the
        // meter drop from 33% to 1% the moment the indicator was hovered.
        // A thread with no assistant turn holds no conversation at all, so
        // nothing may state its occupancy: a hover on an empty thread used to
        // paint another session's system prompt as 17% of the window.
        ...(currentUsage.contextUsed !== undefined &&
        this.contextUsage?.contextUsed === undefined &&
        this.describesConversation()
          ? { contextUsed: currentUsage.contextUsed }
          : {}),
        ...(currentUsage.credits ? { credits: currentUsage.credits } : {})
      })
      // Persist the fresh quota with the current context snapshot so it
      // restores on the next mount without another harness round-trip.
      this.commitContextUsage(merged)
    }
  }

  durableAuditThread = $state<Thread | undefined>()

  auditReport = $state<AuditReport | null>(null)

  /** Set by `bind()`: the settings the audit card reads. */
  auditSettings = $state<ThreadSettings>(DEFAULT_SETTINGS)

  // The coordinator is a sidebar tool, not a floating panel: the thread owns the
  // data and the callbacks, so it publishes the panel as a snippet and the
  // context dock renders it. Only the coordination kind is tracked here, so a
  // task update never re-mounts the panel.
  // The coordinator is a sidebar tool, not a floating panel: the thread owns the
  // data and the callbacks, so it publishes the panel data and the context dock
  // renders the matching component. The sidebar picks the component from the
  // registration, so a task update or a worker/auditor switch updates props
  // instead of remounting the panel.
  coordinatorPanel(kind: 'assignment' | 'achievement' | 'audit'): CoordinatorDockPanel | null {
    // Only an orchestration child carries the way back to the Sr. Engineer.
    const onBackToCoordinator = this.root.currentWorkingTraceAttribution.coordinatorParentId
      ? this.root.currentWorkingTraceAttribution.openCoordinatorParent
      : undefined
    if (kind === 'assignment') {
      const activeAssignment = this.root.submitSpecDecision.assignment
      if (!activeAssignment) return null
      return {
        component: 'assignment',
        props: {
          assignment: activeAssignment,
          threads: this.root.currentWorkingTraceAttribution.assignmentThreads,
          auditThread: this.root.buildSpecActionPrompt.liveAssignmentAuditThread,
          auditState: this.root.buildSpecActionPrompt.assignmentAuditState,
          finalComplete: this.root.unmirroredTraceStartTime.assignmentFinalComplete,
          reportAvailable: this.root.unmirroredTraceStartTime.assignmentReportAvailable,
          selectedThreadId: this.root.handleAgentEvent.thread.id,
          auditorSettings: this.auditSettings,
          coordinatorWorking:
            this.root.switchProject.busy || this.root.buildSpecActionPrompt.delegatedWorkBusy,
          onOpenAssignment: () => {
            if (!this.root.currentWorkingTraceAttribution.openOwnerStudio('assignment'))
              this.root.submitSpecDecision.openAssignmentStudio()
          },
          onOpenAuditWork: this.root.buildSpecActionPrompt.openAssignmentAuditWork,
          onPromptChange: (prompt) => this.changeAuditPrompt(prompt),
          onViewReport: () => {
            if (!this.root.currentWorkingTraceAttribution.openOwnerStudio('audit'))
              this.openAuditStudio()
          },
          onOpenThread: (worker) => workspaceState.openThread(worker, this.project),
          onOpenTask: this.root.currentWorkingTraceAttribution.openAssignmentTask,
          onResume: this.root.submitSpecDecision.resumeAssignmentCoordination,
          onStop: this.root.submitSpecDecision.stopAssignment,
          onResumeAssignment: this.root.submitSpecDecision.resumeStoppedAssignment,
          onBackToCoordinator,
          onReportToCoordinator: this.root.currentWorkingTraceAttribution
            .workerCanReportToCoordinator
            ? this.root.submitBrainstormDecision.reportWorkerToCoordinator
            : undefined
        }
      }
    }
    if (kind === 'achievement') {
      const activeSpec = this.root.submitBrainstormDecision.spec
      const coordinator = this.root.handleAgentEvent.thread
      // Without a specification the contract is the goal captured when Achievement
      // was enabled, and the board reports that goal exactly as it reports an
      // approved specification. Requiring the specification here left a running
      // Achievement with no coordinator docked at all.
      const capturedGoal = (coordinator.achievementGoal ?? '').trim()
      if (!activeSpec && !capturedGoal) return null
      return {
        component: 'achievement',
        props: {
          specTitle: coordinator.title,
          runStartedAt: activeSpec?.approvedAt ?? this.durableAuditThread?.createdAt,
          specSummary: activeSpec ? activeSpec.content.resolutionSummary : capturedGoal,
          auditThread: this.durableAuditThread,
          auditState: this.root.submitSpecDecision.auditState,
          reportAvailable: this.auditReport !== null,
          achievementReached:
            coordinator.status === 'completed' && (coordinator.loopIteration ?? 0) > 0,
          selectedThreadId: coordinator.id,
          auditorSettings: this.auditSettings,
          providers: this.root.currentWorkingTraceAttribution.providers,
          projectId: this.root.handleAgentEvent.thread.projectId,
          favoriteModels: rendererRecovery.favoriteModels,
          recentModels: rendererRecovery.recentModels,
          onRemoveRecent: (key) => rendererRecovery.removeRecentModel(key),
          coordinatorWorking:
            this.root.switchProject.busy || this.root.buildSpecActionPrompt.delegatedWorkBusy,
          onOpenAudit: () => void this.root.buildSpecActionPrompt.generateAudit(this.auditSettings),
          onPromptChange: (prompt) => this.changeAuditPrompt(prompt),
          onViewReport: this.openAuditStudio,
          onOpenThread: (auditor) => workspaceState.openThread(auditor, this.project),
          onResume: this.root.composerScope.resumeAchievementCoordination,
          onModelChange: this.changeAuditModel,
          onToggleFavorite: (providerId, modelId, harnessId) =>
            rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId)),
          onReorderFavorite: (draggedKey, targetKey, position) =>
            rendererRecovery.reorderFavorite(draggedKey, targetKey, position),
          onBackToCoordinator
        }
      }
    }
    if (this.root.currentWorkingTraceAttribution.independentAuditPanelActive) {
      return {
        component: 'independent-audit',
        props: {
          running: this.root.currentWorkingTraceAttribution.independentAuditRunning,
          // On the auditor's own thread, that thread is the audit: showing the
          // coordinator's copy left this view claiming no audit existed while
          // the user was looking straight at the run.
          auditThread: this.root.currentWorkingTraceAttribution.independentAuditorChild
            ? this.root.handleAgentEvent.thread
            : this.durableAuditThread,
          reportAvailable: this.auditReport !== null,
          partialReport: this.auditReport?.evidenceValidation === 'partial',
          selectedThreadId: this.root.handleAgentEvent.thread.id,
          auditorSettings: this.auditSettings,
          providers: this.root.currentWorkingTraceAttribution.providers,
          projectId: this.root.handleAgentEvent.thread.projectId,
          favoriteModels: rendererRecovery.favoriteModels,
          recentModels: rendererRecovery.recentModels,
          onRemoveRecent: (key) => rendererRecovery.removeRecentModel(key),
          onOpenAudit: () => void this.generateIndependentAudit(this.auditSettings),
          onStopAudit: () => this.stopIndependentAudit(),
          onViewReport: this.openAuditStudio,
          onPromptChange: (prompt) => this.changeAuditPrompt(prompt),
          onNewAudit: (prompt) => {
            const next = this.auditSettingsWithPrompt(prompt)
            return this.root.buildSpecActionPrompt.startFreshIndependentAudit(next)
          },
          onDeleteThread: this.root.unmirroredTraceStartTime.deleteAuditorThread,
          onOpenThread: (auditor) => workspaceState.openThread(auditor, this.project),
          onModelChange: this.changeAuditModel,
          onToggleFavorite: (providerId, modelId, harnessId) =>
            rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId)),
          onReorderFavorite: (draggedKey, targetKey, position) =>
            rendererRecovery.reorderFavorite(draggedKey, targetKey, position),
          onBackToCoordinator
        }
      }
    }
    const auditSpec = this.root.submitBrainstormDecision.spec
    if (
      !auditSpec &&
      !this.root.submitBrainstormDecision.brainstormWorkflow?.finalizedBrainstormVersion
    )
      return null
    return {
      component: 'achievement',
      props: {
        mode: 'audit',
        // On an auditor's own view the board still belongs to the Sr. Engineer's
        // row, so its title, audit state and duration come from that coordination:
        // this is what keeps the panel (and its way back) truthful without asking
        // the user to return to the parent first.
        specTitle:
          this.root.currentWorkingTraceAttribution.orchestrationChild &&
          this.root.currentWorkingTraceAttribution.coordinatorParentThread
            ? this.root.currentWorkingTraceAttribution.coordinatorParentThread.title
            : this.root.handleAgentEvent.thread.title,
        runStartedAt: this.root.currentWorkingTraceAttribution.orchestrationChild
          ? this.root.handleAgentEvent.thread.createdAt
          : this.durableAuditThread?.createdAt,
        specSummary:
          auditSpec?.content.resolutionSummary ??
          this.root.editVideoNote.brainstorm?.content.summary ??
          '',
        auditThread: this.root.currentWorkingTraceAttribution.orchestrationChild
          ? undefined
          : this.durableAuditThread,
        auditState: this.root.currentWorkingTraceAttribution.orchestrationChild
          ? this.root.currentWorkingTraceAttribution.coordinatorParentThread?.auditState
          : this.root.submitSpecDecision.auditState,
        reportAvailable: this.auditReport !== null,
        selectedThreadId: this.root.handleAgentEvent.thread.id,
        auditorSettings: this.auditSettings,
        providers: this.root.currentWorkingTraceAttribution.providers,
        projectId: this.root.handleAgentEvent.thread.projectId,
        favoriteModels: rendererRecovery.favoriteModels,
        recentModels: rendererRecovery.recentModels,
        onRemoveRecent: (key) => rendererRecovery.removeRecentModel(key),
        coordinatorWorking: this.root.submitSpecDecision.auditBusy,
        onOpenAudit: () =>
          void this.generateDurableImplementationAudit(
            this.auditSettings,
            this.root.handleAgentEvent.thread.coordinatorThreadId ??
              this.root.handleAgentEvent.thread.id
          ),
        onViewReport: this.openAuditStudio,
        onPromptChange: (prompt) => this.changeAuditPrompt(prompt),
        onOpenThread: (auditor) => workspaceState.openThread(auditor, this.project),
        onModelChange: this.changeAuditModel,
        onToggleFavorite: (providerId, modelId, harnessId) =>
          rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId)),
        onReorderFavorite: (draggedKey, targetKey, position) =>
          rendererRecovery.reorderFavorite(draggedKey, targetKey, position),
        onBackToCoordinator
      }
    }
  }

  async activateBankedReset(): Promise<void> {
    const { projectId, id } = this.root.handleAgentEvent.thread
    const result = await invoke('agent:activateBankedReset', projectId, id)
    if (!result) return
    this.accountUsageCache.replaceUsage(
      this.accountUsageCache.usage.map((usage) =>
        usage.harnessId === result.harnessId && usage.providerId === result.providerId
          ? result
          : usage
      ),
      this.selectedAccount
    )
    if (
      result.harnessId === this.root.loadOlderMessages.settings.harnessId &&
      result.providerId === this.root.loadOlderMessages.settings.providerId
    ) {
      this.commitContextUsage(
        mergeContextUsage(this.contextUsageDisplay, {
          ...(this.contextUsageDisplay ?? { costUsd: 0, rateLimits: [] }),
          rateLimits: result.rateLimits,
          credits: result.credits,
          bankedResets: result.bankedResets
        })
      )
    }
  }

  openAuditStudio(): void {
    this.root.harnessUsage.studioDocument = 'audit'
    this.root.submitSpecDecision.showSpecStudio = true
  }

  async generateDurableImplementationAudit(
    selected: ThreadSettings,
    coordinatorThreadId = this.root.handleAgentEvent.thread.id
  ): Promise<void> {
    this.root.submitSpecDecision.auditBusy = true
    this.root.buildSpecActionPrompt.auditError = ''
    this.root.handleAgentEvent.errorMessage = ''
    this.root.submitSpecDecision.auditState = 'running'
    this.auditSettings = selected
    rendererRecovery.addRecentModel(
      modelKey(selected.harnessId, selected.providerId, selected.modelId)
    )
    try {
      this.durableAuditThread = await invoke(
        'agent:ensureImplementationAuditorThread',
        this.root.handleAgentEvent.thread.projectId,
        coordinatorThreadId,
        selected
      )
      if (this.root.handleAgentEvent.thread.id === coordinatorThreadId) {
        coordinatorDockState.restore(
          this.root.handleAgentEvent.thread.projectId,
          this.root.handleAgentEvent.thread.id
        )
        contextSidebarState.openCoordinator(
          this.root.handleAgentEvent.thread.projectId,
          this.root.handleAgentEvent.thread.id,
          'Audit coordinator'
        )
      }
      this.auditReport = await invoke(
        'agent:generateAudit',
        this.root.handleAgentEvent.thread.projectId,
        coordinatorThreadId,
        {
          settings: selected
        }
      )
      this.root.buildSpecActionPrompt.auditVersions = await invoke(
        'audit:listVersions',
        this.root.handleAgentEvent.thread.projectId,
        coordinatorThreadId,
        this.auditReport.id
      )
      this.root.submitSpecDecision.auditState = 'report_ready'
    } catch (error) {
      this.root.submitSpecDecision.auditState = 'offered'
      const rawError = error instanceof Error ? error.message : 'The implementation audit failed.'
      this.root.handleAgentEvent.errorMessage = rawError.replace(
        /^Error invoking remote method '[^']+': Error:\s*/u,
        ''
      )
      this.root.buildSpecActionPrompt.auditError = this.root.handleAgentEvent.errorMessage
    } finally {
      this.root.submitSpecDecision.auditBusy = false
    }
  }

  /** Run an independent (spec-less) audit from the audit coordinator. The
   *  report joins the thread's existing report versions in Spec Studio.
   *  Clicking "Run audit" is the commit: the staged switch becomes durable
   *  here, which is what locks Engineering out for the thread's lifetime. */
  async generateIndependentAudit(selected: ThreadSettings): Promise<void> {
    this.root.submitSpecDecision.auditBusy = true
    this.root.buildSpecActionPrompt.auditError = ''
    this.root.submitSpecDecision.auditFailed = false
    this.root.submitSpecDecision.auditState = 'running'
    this.auditSettings = selected
    rendererRecovery.addRecentModel(
      modelKey(selected.harnessId, selected.providerId, selected.modelId)
    )
    try {
      if (!this.root.currentWorkingTraceAttribution.independentAuditEnabled) {
        await invoke(
          'thread:setIndependentAudit',
          this.root.handleAgentEvent.thread.projectId,
          this.root.submitSpecDecision.auditWorkflowThreadId(),
          true
        )
        this.root.currentWorkingTraceAttribution.pendingIndependentAudit = null
        clearIndependentAuditIntent(
          this.root.handleAgentEvent.thread.projectId,
          this.root.submitSpecDecision.auditWorkflowThreadId()
        )
      }
      this.durableAuditThread = await invoke(
        'agent:ensureIndependentAuditorThread',
        this.root.handleAgentEvent.thread.projectId,
        this.root.submitSpecDecision.auditWorkflowThreadId(),
        selected
      )
      coordinatorDockState.restore(
        this.root.handleAgentEvent.thread.projectId,
        this.root.submitSpecDecision.auditWorkflowThreadId()
      )
      contextSidebarState.openCoordinator(
        this.root.handleAgentEvent.thread.projectId,
        this.root.submitSpecDecision.auditWorkflowThreadId(),
        'Audit coordinator'
      )
      const result = await invoke(
        'agent:generateIndependentAudit',
        this.root.handleAgentEvent.thread.projectId,
        this.root.submitSpecDecision.auditWorkflowThreadId(),
        {
          settings: selected
        }
      )
      this.auditReport = result.report
      this.durableAuditThread = result.auditorThread
      // The main process persists `report_ready`; mirror it locally so the
      // studio's Review / Complete actions light up without waiting for the
      // thread-update broadcast.
      this.root.submitSpecDecision.auditState = 'report_ready'
      this.root.buildSpecActionPrompt.auditVersions = await invoke(
        'audit:listVersions',
        this.root.handleAgentEvent.thread.projectId,
        this.root.submitSpecDecision.auditWorkflowThreadId(),
        this.auditReport.id
      )
    } catch (error) {
      const rawError = error instanceof Error ? error.message : 'The independent audit failed.'
      const message = rawError.replace(/^Error invoking remote method '[^']+': Error:\s*/u, '')
      // A deliberate stop is not a failure: the run ends without a report, so
      // the coordinator goes back to offering the audit instead of showing the
      // failure card that asks the user to change the auditor's model.
      if (message.includes(INDEPENDENT_AUDIT_STOPPED_MESSAGE)) {
        this.root.submitSpecDecision.auditFailed = false
        this.root.buildSpecActionPrompt.auditError = ''
        this.root.submitSpecDecision.auditState =
          this.root.handleAgentEvent.thread.auditState ?? 'offered'
      } else {
        // The audit card owns this failure: it carries the error and the model
        // picker the user needs to change the auditor's account. Pushing it into
        // the composer's error slot instead put a card over the composer that can
        // neither explain which audit failed nor offer the fix.
        this.root.buildSpecActionPrompt.auditError = message
        this.root.submitSpecDecision.auditFailed = true
        this.root.submitSpecDecision.auditState = 'offered'
      }
    } finally {
      this.root.submitSpecDecision.auditBusy = false
    }
  }

  /**
   * Stop the independent audit that is running for this thread.
   *
   * The auditor runs on its own durable child thread, so the composer's Stop
   * (which aborts the open thread's session) never reached it. This only asks
   * the main process to end the run: the run's own settlement clears `auditBusy`
   * and restores the coordinator.
   */
  async stopIndependentAudit(): Promise<void> {
    try {
      await invoke(
        'agent:stopIndependentAudit',
        this.root.handleAgentEvent.thread.projectId,
        this.root.submitSpecDecision.auditWorkflowThreadId()
      )
    } catch (error) {
      this.root.buildSpecActionPrompt.auditError =
        error instanceof Error ? error.message : 'The audit could not be stopped.'
    }
  }

  /** The audit settings with the edited prompt applied, or the default when
   *  the user cleared the editor. */
  auditSettingsWithPrompt(prompt: string | undefined): ThreadSettings {
    const next: ThreadSettings = { ...this.auditSettings }
    const trimmed = prompt?.trim()
    if (!trimmed || trimmed === DEFAULT_INDEPENDENT_AUDIT_PROMPT.trim()) delete next.auditorPrompt
    else next.auditorPrompt = trimmed
    return next
  }

  changeAuditPrompt(prompt: string | undefined): void {
    const next = this.auditSettingsWithPrompt(prompt)
    this.auditSettings = next
    const current: ThreadSettings = { ...this.root.loadOlderMessages.settings }
    if (next.auditorPrompt) current.auditorPrompt = next.auditorPrompt
    else delete current.auditorPrompt
    this.updateSettings(current)
    // The panel can be open on the auditor's own thread; the prompt belongs to
    // the coordinator that owns the audits, so persist it there as well.
    const projectId = this.root.handleAgentEvent.thread.projectId
    const currentThreadId = this.root.handleAgentEvent.thread.id
    const workflowThreadId = this.root.submitSpecDecision.auditWorkflowThreadId()
    if (workflowThreadId === currentThreadId) return
    void invoke('thread:get', projectId, workflowThreadId)
      .then((coordinator) => {
        if (!coordinator?.settings) return undefined
        const updated: ThreadSettings = { ...coordinator.settings }
        if (next.auditorPrompt) updated.auditorPrompt = next.auditorPrompt
        else delete updated.auditorPrompt
        return invoke('thread:updateSettings', projectId, workflowThreadId, updated)
      })
      .catch(() => undefined)
  }

  changeAuditModel(selected: ThreadSettings): void {
    const normalized = normalizeFastInference(
      selected,
      selected.harnessId,
      selected.providerId,
      selected.modelId,
      this.root.currentWorkingTraceAttribution.fastSupportedFor(
        selected.harnessId,
        selected.providerId,
        selected.modelId
      ),
      this.root.currentWorkingTraceAttribution.ultrafastSupportedFor(
        selected.harnessId,
        selected.providerId,
        selected.modelId
      )
    )
    this.auditSettings = normalized
    const auditor = {
      harnessId: normalized.harnessId,
      providerId: normalized.providerId,
      modelId: normalized.modelId,
      accountId: normalized.accountId,
      thinkingLevel: normalized.thinkingLevel,
      inferenceMode: normalized.inferenceMode,
      contextWindow: normalized.contextWindow
    }
    rendererRecovery.setAuditModel(
      modelKey(normalized.harnessId, normalized.providerId, normalized.modelId),
      normalized.accountId
    )
    if (this.root.unmirroredTraceStartTime.isAssignmentAuditorThread) {
      this.updateSettings({
        ...this.root.loadOlderMessages.settings,
        ...normalized,
        permissionLevel: 'auto_review',
        assignmentMode: false,
        loopMode: false,
        loopAuditor: undefined
      })
      return
    }
    this.updateSettings({ ...this.root.loadOlderMessages.settings, loopAuditor: auditor })
  }

  updateSettings(updated: ThreadSettings): void {
    // Chats never change the permission level or the engineering workflow.
    const incoming = this.root.props.chatMode ? normalizeChatSettings(updated) : updated
    const seniorModelChanged =
      this.root.loadOlderMessages.settings.harnessId !== incoming.harnessId ||
      this.root.loadOlderMessages.settings.providerId !== incoming.providerId ||
      this.root.loadOlderMessages.settings.modelId !== incoming.modelId
    const loopJustEnabled =
      this.root.loadOlderMessages.settings.loopMode !== true && incoming.loopMode === true
    const loopAuditor =
      this.auditSettings.harnessId && this.auditSettings.providerId && this.auditSettings.modelId
        ? {
            harnessId: this.auditSettings.harnessId,
            providerId: this.auditSettings.providerId,
            modelId: this.auditSettings.modelId,
            accountId: this.auditSettings.accountId,
            thinkingLevel: this.auditSettings.thinkingLevel,
            inferenceMode: this.auditSettings.inferenceMode,
            contextWindow: this.auditSettings.contextWindow
          }
        : undefined
    // Fast inference only exists for models that actually support it. A model
    // switch must never carry a `fast` mode into a model (or harness) without
    // a fast tier   the resolved `*-fast` id would target a nonexistent model.
    const effectiveIncoming = seniorModelChanged
      ? normalizeFastInference(
          incoming,
          incoming.harnessId,
          incoming.providerId,
          incoming.modelId,
          incoming.inferenceMode === 'fast'
            ? this.root.currentWorkingTraceAttribution.fastSupportedFor(
                incoming.harnessId,
                incoming.providerId,
                incoming.modelId
              )
            : undefined
        )
      : incoming
    const normalized: ThreadSettings = {
      ...effectiveIncoming,
      ...(loopJustEnabled && loopAuditor ? { loopAuditor } : {})
    }
    const harnessChanged = this.root.loadOlderMessages.settings.harnessId !== normalized.harnessId
    const providerChanged =
      this.root.loadOlderMessages.settings.providerId !== normalized.providerId
    this.root.loadOlderMessages.settings = normalized
    if (this.root.props.controller) {
      this.root.sources.commitSettings(normalized)
      this.root.props.controller.updateSettings(normalized)
      // Side chats pick their harness in the composer before the first turn, so
      // the slash menu must follow the same switch logic threads have.
      if (harnessChanged) {
        void this.root.switchProject.refreshCommands()
        void this.root.studioTemporaryChatContext.refreshCapabilitySkills()
      }
      return
    }
    if (harnessChanged || providerChanged) {
      // Reset only the single-harness context meter so the battery reflects
      // the newly selected configuration. Preserve the live per-harness quota
      // overlay: quota already fetched for harnesses used in this conversation
      // stays visible and refreshes on the next hover. Force that hover to
      // refetch so the newly selected harness's quota is current.
      this.contextUsageDisplay = undefined
      this.accountUsageCache.markStale()
      // The provider card survives the switch. Picking another model or harness
      // is the user's fix for the failure, and Retry is the action that carries
      // it out: it re-sends the unanswered request through the current settings
      // on a fresh session, exactly as a "continue" message would. Dropping the
      // card here used to hide that button the instant the pick landed, forcing
      // the user to type the continuation by hand. The card keeps attributing
      // the issue to the harness that reported it (`statusCardProviderName`),
      // while its picker mirrors the newly selected configuration.
    }
    // Persist immediately so the choice survives navigation away from this view.
    this.root.sources.commitSettings(normalized)
    const persistence = invoke(
      'thread:updateSettings',
      this.root.handleAgentEvent.thread.projectId,
      this.root.handleAgentEvent.thread.id,
      normalized
    )
    if (harnessChanged) {
      void persistence
        .then(() => {
          this.root.switchProject.refreshCommands()
          this.root.studioTemporaryChatContext.refreshCapabilitySkills()
        })
        .catch(() => {
          this.root.switchProject.commands = []
          this.root.studioTemporaryChatContext.capabilitySkills = []
        })
    } else {
      persistence.catch(() => {
        // Non-fatal   the send path persists the settings again.
      })
    }
    if (loopJustEnabled && normalized.assignmentMode !== true) {
      void persistence
        .then(() =>
          invoke(
            'agent:ensureAchievementScope',
            this.root.handleAgentEvent.thread.projectId,
            this.root.handleAgentEvent.thread.id
          )
        )
        .then((updatedThread) => {
          scopeState.updateThread(updatedThread)
          return scopeState.ensureBoardLoaded(this.root.handleAgentEvent.thread.projectId)
        })
        .catch((error) => {
          this.root.handleAgentEvent.errorMessage =
            error instanceof Error ? error.message : 'The Achievement scope could not be created.'
        })
    }
  }
}
