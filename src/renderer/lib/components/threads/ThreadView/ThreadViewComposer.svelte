<script lang="ts">
  import type { ThreadView as ThreadViewBoard } from './ThreadView-board.svelte'
  import type { ComposerShoeData } from '../../chats/ComposerShoe.svelte'
  import type { ActionDefinition } from '$lib/actions'
  import { perfSpan } from '$lib/perf-trace'
  import CioAttention from '@pdslng/cio-icon/CioAttention.svelte'
  import CioChevronDown from '@pdslng/cio-icon/CioChevronDown.svelte'
  import { fly, slide } from 'svelte/transition'
  import ChatComposer from '../../chats/ChatComposer.svelte'
  import ForeignRunCard from '../ForeignRunCard.svelte'
  import LockedOrchestrationCard from '../LockedOrchestrationCard.svelte'
  import CardButton from '../../shared/CardButton.svelte'
  import CardFoot from '../../shared/CardFoot.svelte'
  import CardFrame from '../../shared/CardFrame.svelte'
  import CardHead from '../../shared/CardHead.svelte'
  import CardNotice from '../../shared/CardNotice.svelte'
  import { cardArrive, dismissSlide } from '../../shared/card-motion'
  import AgentTodoCard from '../AgentTodoCard.svelte'
  import ThreadViewBackgroundWorkChip from './ThreadViewBackgroundWorkChip.svelte'
  import { loadCachedPanelModule } from '$lib/lazy-panel'
  import { queuedResourceWait } from '$lib/stores/queued-resource-wait.svelte'
  import AgentQuestionCard from '../DeferredAgentQuestionCard.svelte'
  import AgentSecretCard from '../AgentSecretCard.svelte'
  import PermissionRequestCard from '../PermissionRequestCard.svelte'
  import ImageDescriptorErrorCard from '../ImageDescriptorErrorCard.svelte'
  import AgentProviderStatusCard from '../AgentProviderStatusCard.svelte'
  import ScopeHealthNotice from '../../scope/ScopeHealthNotice.svelte'
  import { isScopeRootFailure } from '$shared/provider-issue'
  import AiAccountSetupCard from '../AiAccountSetupCard.svelte'
  import SpecReadyCard from '../SpecReadyCard.svelte'
  import BrainstormEntryChoiceCard from '../BrainstormEntryChoiceCard.svelte'
  import BrainstormReadyCard from '../BrainstormReadyCard.svelte'
  import EngineeringRetryCard from '../EngineeringRetryCard.svelte'
  import EngineeringEntryCard from '../../chats/EngineeringEntryCard.svelte'
  import PrdReadyCard from '../PrdReadyCard.svelte'
  import AssignmentReadyCard from '../AssignmentReadyCard.svelte'
  import AuditOfferCard from '../AuditOfferCard.svelte'
  import AuditReadyCard from '../AuditReadyCard.svelte'
  import AuditGeneratedCard from '../AuditGeneratedCard.svelte'
  import { invoke } from '$lib/ipc.svelte'
  import { workspaceState } from '$lib/stores/workspace.svelte'
  import AssistantRecapCard from '$lib/components/assistant/AssistantRecapCard.svelte'
  import AssistantReadyCard from '$lib/components/assistant/AssistantReadyCard.svelte'
  import AssistantSessionQuestion from '$lib/components/assistant/AssistantSessionQuestion.svelte'
  import { rendererRecovery, publishDraftActivity } from '$lib/stores/renderer-recovery.svelte'
  import { forkOrigins } from '$lib/stores/fork-origins.svelte'
  import { modelKey } from '$lib/model-keys'
  import { dismissedTodo } from '$lib/stores/dismissed-todo.svelte'
  import { assistantIsScheduled } from '$shared/types'
  import { APP_NAME } from '$shared/brand'
  import { harnessDisplayName } from '../thread-message-presentation'

  /** The board the surface built, and the few values only it can build. */
  let {
    board,
    composerShoe,
    activeActions,
    compactionFold
  }: {
    board: ThreadViewBoard
    composerShoe: ComposerShoeData
    activeActions: ActionDefinition[]
    compactionFold: { readonly folded: boolean }
  } = $props()

  /**
   * What the composer itself costs to build.
   *
   * The composer is most of a thread's shell, and "creating a blank thread is
   * slow" is about this number: a new thread's pane cannot paint until its
   * composer exists. Timed from the component's first line to the moment its
   * root element is in the tree, so the trace can say whether the shell's cost
   * is the composer or the conversation it sits beside.
   */
  const buildSpan = perfSpan('thread.composer')

  /** The composer's root is in the tree: its build is done. */
  function composerBuilt(): void {
    buildSpan.end('ok', {
      threadId: board.handleAgentEvent.thread.id,
      centered: board.composerScope.centeredComposer
    })
  }

  /**
   * The thread this conversation was forked from, shown above the composer the
   * way an attached thread is shown. A fork's parent is not the user's
   * attachment, so it cannot be detached and it is never written into the draft:
   * the composer only draws it, and the send path itself tells the agent where
   * the copied context came from.
   */
  const forkParentReference = $derived(
    forkOrigins.referenceFor(
      board.handleAgentEvent.thread.projectId,
      board.handleAgentEvent.thread.id
    )
  )

  function ensureForkOrigin(): void {
    forkOrigins.ensure(board.handleAgentEvent.thread.projectId, board.handleAgentEvent.thread.id)
  }
  $effect(ensureForkOrigin)

  /**
   * The pawn controls the locked card carries, or undefined for any other
   * coordinated thread.
   *
   * A pawn takes no user prompt, so the card that replaces the composer is the
   * only place its failed run can be read and retried. Nothing else belongs
   * there.
   */
  const pawnControls = $derived.by(() => {
    if (board.currentWorkingTraceAttribution.coordinatedThreadKind !== 'pawn') return undefined
    const thread = board.handleAgentEvent.thread
    return {
      projectId: thread.projectId,
      // Any settle, stop, error or retry moves one of these, so the card re-reads
      // the run instead of trusting what it saw when it mounted.
      refreshKey: `${thread.status}:${thread.updatedAt}:${thread.lastErrorAt ?? ''}:${
        board.handleAgentEvent.providerStatus?.state ?? ''
      }`,
      // The retry runs on the pawn's own thread settings, and the card's picker
      // writes them: a pawn that died on a rate limit, a paused provider or the
      // wrong model is retried on the model and thinking level chosen here.
      settings: board.loadOlderMessages.settings,
      providers: board.currentWorkingTraceAttribution.providers,
      favoriteModels: rendererRecovery.favoriteModels,
      recentModels: rendererRecovery.recentModels,
      onModelChange: board.currentWorkingTraceAttribution.changeThreadModel,
      onRemoveRecent: (key: string) => rendererRecovery.removeRecentModel(key),
      onToggleFavorite: (providerId: string, modelId: string, harnessId: string) =>
        rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId)),
      onReorderFavorite: (draggedKey: string, targetKey: string, position: 'before' | 'after') =>
        rendererRecovery.reorderFavorite(draggedKey, targetKey, position)
    }
  })
</script>

<!-- One queued-message card, rendered in two places: over the bottom chrome in
     every layout, and inside the composer's own column in the centered one.
     A card only exists once the user has queued something, so its chunk loads at
     that moment instead of riding the first screen; the wait is one cached file
     read behind an already-visible card slot. -->
{#snippet queuedMessageCard()}
  {#await loadCachedPanelModule('module:lib/components/threads/ComposerQueuedCard.svelte', () => import('../ComposerQueuedCard.svelte')) then { default: ComposerQueuedCard }}
    <ComposerQueuedCard
      text={board.steerQueuedMessage.queuedMessage}
      hasContent={board.steerQueuedMessage.queuedHasContent}
      attachments={board.steerQueuedMessage.queuedAttachments}
      previewUrls={board.studioTemporaryChatContext.attachmentPreview.urls}
      queue={board.unmirroredTraceStartTime.queuedRows}
      promptReferences={board.steerQueuedMessage.queuedPromptReferences}
      presentation={board.steerQueuedMessage.queuedPresentation}
      startAfterThreads={board.steerQueuedMessage.queuedStartAfterThreads}
      resourceWait={queuedResourceWait.for(
        board.handleAgentEvent.thread.projectId,
        board.handleAgentEvent.thread.id
      )?.decision ?? null}
      delivering={board.steerQueuedMessage.queuedDelivering}
      resourceWaitTarget={queuedResourceWait.for(
        board.handleAgentEvent.thread.projectId,
        board.handleAgentEvent.thread.id
      )?.target ?? null}
      steerModifierLabel={board.state.steerModifierLabel}
      threadId={board.handleAgentEvent.thread.id}
      stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('queued')}
      onPreviewAttachment={board.studioTemporaryChatContext.openQueuedAttachment}
      onSteer={() => void board.steerQueuedMessage.steerQueuedMessage()}
      onSendQueued={(id) => void board.steerQueuedMessage.steerQueuedMessage(id)}
      onEdit={board.steerQueuedMessage.editQueuedMessage}
      onEditQueued={board.steerQueuedMessage.editQueuedMessage}
      onDelete={board.steerQueuedMessage.deleteQueuedMessage}
      onDeleteQueued={board.steerQueuedMessage.deleteQueuedMessage}
      onDeleteAll={board.steerQueuedMessage.deleteAllQueuedMessages}
      onReorder={board.steerQueuedMessage.moveQueuedMessage}
      onAddStartAfter={() => (board.state.queuedStartAfterPickerOpen = true)}
      onRemoveStartAfter={(dependency) =>
        (board.steerQueuedMessage.queuedStartAfterPendingRemoval = dependency)}
      onOpenStartAfter={(id) => void board.unmirroredTraceStartTime.openStartAfterThread(id)}
      onPreloadStartAfter={board.unmirroredTraceStartTime.preloadStartAfterThread}
    />
  {/await}
{/snippet}

<!-- The bottom chrome takes the composer's own rung (z-40). A card here answers
     for the conversation below it, so it paints over what the transcript draws
     across this band, including the comment bubbles pinned to annotated
     passages: a bubble fixed at z-40 without this rung floated over an assistant
     summary that covers the passage it belongs to. -->
<div
  class="bottom-chrome relative z-40 {board.composerScope.centeredComposer
    ? 'flex min-h-0 flex-1 flex-col justify-center'
    : 'shrink-0'}"
  {@attach composerBuilt}
>
  {#if board.loadOlderMessages.userScrolledAway}
    <!-- Bottom-anchored chrome, so it exists only while the reader is away
             from the tail. Squared and bordered like every other control, and it
             names what it does instead of showing a bare chevron in a pill.

             Its rung is deliberate: above everything the transcript paints, which
             reaches z-20 on a working trace's sticky header, and below the
             composer (z-40), whose own menus and popovers open upward across this
             spot so they must never be cut off by it. The click-away scrims sit
             below it inside the composer, which is what a scrim should do to a
             control above the surface it guards. -->
    <button
      type="button"
      class="group absolute left-1/2 z-30 inline-flex h-7 -translate-x-1/2 items-center gap-1 border border-border-strong bg-surface px-2 text-[0.6875rem] font-medium whitespace-nowrap text-foreground shadow-md transition-colors hover:bg-elevated focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none"
      style:top={board.unmirroredTraceStartTime.scrollButtonTop}
      title="Scroll to latest message"
      aria-label="Scroll to latest message"
      onclick={board.loadOlderMessages.scrollToLatest}
      transition:fly={{ y: -8, duration: 140 }}
    >
      <CioChevronDown
        size={12}
        class="shrink-0 text-muted transition-colors group-hover:text-foreground"
      />
      Latest
    </button>
  {/if}
  <div class="flex min-w-0 flex-col">
    <!-- Work the harness is still running after this thread's turn ended. It
         sits directly above the composer because that is where the reader looks
         to know whether the thread is finished or waiting on something. -->
    <ThreadViewBackgroundWorkChip count={workspaceState.backgroundCommandCount} />
    <!-- A failed Assignment draft stays on the thread that asked for it: the
         retry continues the draft's own session, and the model can be changed
         here before retrying. -->
    {#if board.sources.assignmentDraftFailure}
      <div class="conversation-gutter shrink-0 px-6">
        <div class="mx-auto max-w-3xl">
          <AgentProviderStatusCard
            status={{
              state: 'error',
              issue: {
                kind: 'unknown',
                message: board.sources.assignmentDraftFailure,
                rawError: board.sources.assignmentDraftFailure,
                harnessId: board.loadOlderMessages.settings.harnessId,
                retryable: true
              }
            }}
            providerName={harnessDisplayName(board.loadOlderMessages.settings.harnessId)}
            settings={board.loadOlderMessages.settings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            sourceLabel="Assignment draft"
            sourceKind="draft"
            sourceDetail={board.handleAgentEvent.thread.title}
            retryLabel="Retry draft"
            retrying={board.sources.assignmentDraftRetrying}
            threadId={board.handleAgentEvent.thread.id}
            foldKey="assignment-draft"
            joinsBelow
            onDismiss={board.sources.dismissAssignmentDraftFailure}
            onModelChange={(selected) => board.contextUsage.updateSettings(selected)}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onRetry={() => void board.sources.retryAssignmentDraft()}
          />
        </div>
      </div>
    {/if}
    <!-- Assignment worker failures stay visible on the coordinator, but their
         actions target the owning durable worker rather than this thread. -->
    {#each board.submitBrainstormDecision.assignmentWorkerAttentionItems as item, index (item.task.id)}
      <div class="conversation-gutter shrink-0 px-6">
        <div class="mx-auto max-w-3xl">
          <AgentProviderStatusCard
            status={board.state.assignmentWorkerAttentionStatus(item.task, item.worker)}
            providerName={harnessDisplayName(item.worker.settings?.harnessId ?? 'unknown')}
            settings={item.worker.settings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            sourceLabel={item.task.workerName ?? item.worker.title}
            sourceDetail={item.task.title}
            retryLabel="Retry worker"
            retrying={board.submitBrainstormDecision.assignmentWorkerRetryingIds.has(
              item.worker.id
            )}
            stackedAbove={index > 0}
            joinsBelow
            threadId={board.handleAgentEvent.thread.id}
            foldKey={`worker:${item.worker.id}`}
            onModelChange={(selected) =>
              void board.currentWorkingTraceAttribution.changeAssignmentWorkerModel(
                item.worker,
                selected
              )}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onRetry={() => void board.submitBrainstormDecision.retryAssignmentWorker(item.worker)}
          />
        </div>
      </div>
    {/each}

    <!-- Provider status   between messages and composer, always visible. A
         matching bubbled worker error is replaced by the attributed card above,
         and a pawn's failure is read by the coordinated-thread card that takes
         its composer's place, so its own event must not raise a second one. -->
    {#if board.submitBrainstormDecision.visibleProviderStatus && !board.submitBrainstormDecision.coordinatorErrorMatchesAssignmentWorker && !board.currentWorkingTraceAttribution.independentAuditorChild && !board.currentWorkingTraceAttribution.pawnCardReportsFailure}
      {@const brokenScopeId = isScopeRootFailure(
        board.submitBrainstormDecision.visibleProviderStatus.issue.message
      )
        ? board.handleAgentEvent.thread.scopeBucketId
        : undefined}
      <div class="conversation-gutter shrink-0 px-6">
        <div class="mx-auto max-w-3xl">
          {#if brokenScopeId}
            <!-- A missing checkout is not a provider failure, so it gets the
                 worktree's own strip with the repair as its action. -->
            <ScopeHealthNotice
              projectId={board.handleAgentEvent.thread.projectId}
              scopeBucketId={brokenScopeId}
              variant="inline"
            />
          {:else}
            <AgentProviderStatusCard
              status={board.submitBrainstormDecision.visibleProviderStatus}
              stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('provider')}
              joinsBelow
              threadId={board.handleAgentEvent.thread.id}
              providerName={board.submitBrainstormDecision.statusCardProviderName}
              settings={board.composerScope.statusCardSettings ??
                (board.props.chatMode
                  ? {
                      ...board.loadOlderMessages.settings,
                      assignmentMode: false,
                      loopMode: false
                    }
                  : board.loadOlderMessages.settings)}
              providers={board.currentWorkingTraceAttribution.providers}
              projectId={board.handleAgentEvent.thread.projectId}
              favoriteModels={rendererRecovery.modelFavoritesFor(board.sources.modelScope())}
              recentModels={rendererRecovery.modelRecentsFor(board.sources.modelScope())}
              onRemoveRecent={(key) =>
                rendererRecovery.removeModelRecentFor(board.sources.modelScope(), key)}
              onModelChange={board.currentWorkingTraceAttribution.changeThreadModel}
              onToggleFavorite={(providerId, modelId, harnessId) =>
                rendererRecovery.toggleModelFavoriteFor(
                  board.sources.modelScope(),
                  modelKey(harnessId, providerId, modelId)
                )}
              onReorderFavorite={(draggedKey, targetKey, position) =>
                rendererRecovery.reorderModelFavoriteFor(
                  board.sources.modelScope(),
                  draggedKey,
                  targetKey,
                  position
                )}
              onStop={board.abortRun.abortRun}
              onRetry={board.abortRun.retryConnection}
              retrying={board.abortRun.providerRetrying}
              onSignedIn={board.submitBrainstormDecision.proactiveAuthVisible
                ? () => void board.studioTemporaryChatContext.refreshAfterProactiveSignIn()
                : undefined}
              autoRetryEnabled={board.unmirroredTraceStartTime.autoRetryAfterReset}
              onDismiss={() => {
                board.handleAgentEvent.errorMessage = ''
                board.handleAgentEvent.providerStatus = null
                board.submitBrainstormDecision.proactiveAuthIssue = null
                if (board.props.controller) {
                  // Controller conversations own their error state in the
                  // controller's store key   clearing the thread-scoped
                  // backend error would leave the card stuck on screen.
                  board.props.controller.clearStatus()
                } else {
                  void board.composerScope.dismissSessionError()
                }
              }}
            />
          {/if}
        </div>
      </div>
    {/if}

    <!-- Compaction interrupted   the auto-compaction ate the last turn and was
       stopped before it saved a summary. A top-of-thread card: it reports, it
       never blocks the composer. -->
    {#if board.unmirroredTraceStartTime.compactionInterruptedNotice}
      <div class="conversation-gutter shrink-0 px-6">
        <div class="mx-auto max-w-3xl">
          <div out:slide={dismissSlide()} role="status" aria-live="polite">
            <CardFrame
              placement="top"
              label="Compaction interrupted"
              stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('compaction')}
              joinsBelow
            >
              <CardHead
                icon={CioAttention}
                title="Compaction interrupted"
                chip={{
                  text: 'Stopped',
                  tone: 'urgent',
                  title: 'The summary was never saved'
                }}
                bind:folded={compactionFold.folded}
                foldLabel="compaction notice"
              />
              {#if !compactionFold.folded}
                <div class="space-y-2 px-3 py-2.5">
                  <CardNotice icon={CioAttention} tone="warn">
                    {board.unmirroredTraceStartTime.compactionInterruptedNotice}
                  </CardNotice>
                </div>
                <CardFoot>
                  {#snippet left()}
                    <CardButton
                      label="Dismiss"
                      title="Dismiss the compaction notice"
                      variant="ghost"
                      onclick={() =>
                        (board.unmirroredTraceStartTime.compactionInterruptedNotice = '')}
                    />
                  {/snippet}
                </CardFoot>
              {/if}
            </CardFrame>
          </div>
        </div>
      </div>
    {/if}

    <!-- Queued message card   attached to the top of the composer. It stacks on the
       edge of whatever the composer slot shows, so its own bottom rule is dropped
       and the surface below carries the join: a broken line when a card is what
       follows, the composer's dashed top rule when the composer is. It opens the
       way it closes, on the slot rather than the card: the space grows out of the
       composer's edge (`cardArrive`) exactly as the card's own dismissal collapses
       it, so parking a message never snaps the transcript up by a card's height.
       The head names what waits, and Send now (the steer key) is a head control.

       The centered composer is the one state where this block is not the card's
       home: there the hero heading sits between the composer and anything stacked
       over the bottom chrome, so a card parked here would float above the title
       instead of on the composer it belongs to. The centered card therefore
       renders inside the composer's own column, at the composer's width, right
       above the slot it is attached to. -->
    {#if board.steerQueuedMessage.queuedCardVisible && !board.composerScope.centeredComposer}
      <div class="conversation-gutter shrink-0 px-6" in:slide={cardArrive()}>
        <div class="mx-auto max-w-3xl">
          {@render queuedMessageCard()}
        </div>
      </div>
    {/if}

    <!-- Composer   always anchored at the bottom. Blocking permission and question
       tools replace it until the user responds. The queued card sits directly on
       whatever this slot shows, so it keeps its own top spacing and gives up the
       padding here rather than opening a gap in the middle of the stack. -->
    <div
      class="conversation-gutter composer-gutter relative shrink-0 px-6 pb-5 {board
        .unmirroredTraceStartTime.composerStackedAbove
        ? 'pt-0'
        : 'pt-2'}"
    >
      <div
        class="mx-auto w-full {board.composerScope.centeredComposer ? 'max-w-4xl' : 'max-w-3xl'}"
      >
        {#if board.composerScope.centeredComposer}
          {#if board.props.assistantMode}
            <div class="mb-5 text-center">
              <h1 class="text-[1.25rem] font-semibold tracking-tight text-foreground">
                {board.props.assistantName ?? board.handleAgentEvent.thread.title}
              </h1>
              <p class="mx-auto mt-1.5 max-w-2xl text-[0.875rem] leading-relaxed text-muted">
                {#if board.props.assistantName && board.state.assistantUnnamed && !board.props.assistantKnowledgeComplete}
                  Your new board.abortRun.assistant is getting to know you. Answer its first
                  question and it takes it from there.
                {:else if board.props.assistantName && !board.props.assistantKnowledgeComplete}
                  Tell {board.props.assistantName} what you want it to handle. It asks what it needs,
                  and writes down what it learns so every run follows it.
                {:else if board.props.assistantName && board.abortRun.assistantSetupThread}
                  This conversation is where you teach {board.props.assistantName} and change its behavior.
                  To give it a task, start a new one with the New task button in the header, or press
                  {board.state.assistantNewTaskShortcut}.
                {:else if board.props.assistantName}
                  This task runs on <span class="text-foreground">{board.props.assistantName}</span
                  >'s behavior. Send a message to run it now, or change anything in Assistant
                  behavior.
                {:else}
                  Describe what this task should do and the agent will take it from there.
                {/if}
              </p>
            </div>
          {:else if board.props.emptyStateHeading}
            <div class="mb-5 text-center">
              {@render board.props.emptyStateHeading()}
            </div>
          {:else}
            <div class="mb-5 text-center">
              <h1
                class="flex items-center justify-center gap-2.5 text-[1.375rem] font-semibold tracking-tight text-foreground"
              >
                {#if board.switchProject.centeredProjectIconUrl}
                  <img
                    src={board.switchProject.centeredProjectIconUrl}
                    alt=""
                    aria-hidden="true"
                    class="size-7 object-cover"
                  />
                {/if}
                {board.props.chatMode
                  ? 'Start a new chat'
                  : (board.contextUsage.project?.name ?? 'New thread')}
              </h1>
              <p class="mt-1 text-[0.875rem] text-muted">
                {board.props.chatMode
                  ? 'Send a message to begin no project needed'
                  : board.currentWorkingTraceAttribution.centeredModelName
                    ? `What should ${board.currentWorkingTraceAttribution.centeredModelName} work on using CodeInOven?`
                    : 'How can CodeInOven serve you today?'}
              </p>
            </div>
          {/if}
        {/if}
        {#if board.unmirroredTraceStartTime.aiAccountPromptVisible}
          <div>
            <AiAccountSetupCard
              harnessName={harnessDisplayName(board.loadOlderMessages.settings.harnessId)}
              providers={board.currentWorkingTraceAttribution.providers}
              settings={board.loadOlderMessages.settings}
              projectId={board.handleAgentEvent.thread.projectId}
              stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('account')}
              joinsBelow
              threadId={board.handleAgentEvent.thread.id}
              favoriteModels={rendererRecovery.modelFavoritesFor(board.sources.modelScope())}
              recentModels={rendererRecovery.modelRecentsFor(board.sources.modelScope())}
              onRemoveRecent={(key) =>
                rendererRecovery.removeModelRecentFor(board.sources.modelScope(), key)}
              onToggleFavorite={(providerId, modelId, harnessId) =>
                rendererRecovery.toggleModelFavoriteFor(
                  board.sources.modelScope(),
                  modelKey(harnessId, providerId, modelId)
                )}
              onReorderFavorite={(draggedKey, targetKey, position) =>
                rendererRecovery.reorderModelFavoriteFor(
                  board.sources.modelScope(),
                  draggedKey,
                  targetKey,
                  position
                )}
              onModelChange={board.contextUsage.updateSettings}
              onConnect={board.composerScope.openAiAccountSetup}
              onDismiss={() => (board.unmirroredTraceStartTime.aiAccountPromptOpen = false)}
            />
          </div>
        {/if}
        {#if board.props.assistantForeignRunThreadId}
          <div>
            <ForeignRunCard
              projectId={board.handleAgentEvent.thread.projectId}
              threadId={board.props.assistantForeignRunThreadId}
              stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('foreign-run')}
              joinsBelow
            />
          </div>
        {/if}
        {#if board.sources.pendingImageDescriptorError && !board.submitBrainstormDecision.achievementAutonomous}
          {#key board.sources.pendingImageDescriptorError.id}
            <ImageDescriptorErrorCard
              request={board.sources.pendingImageDescriptorError}
              providers={board.currentWorkingTraceAttribution.providers}
              projectId={board.handleAgentEvent.thread.projectId}
              favoriteModels={rendererRecovery.favoriteModels}
              recentModels={rendererRecovery.recentModels}
              onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
              onRetry={async (requestId, selection, remember) => {
                if (remember) {
                  board.sources.agentDefaults = {
                    ...board.sources.agentDefaults,
                    imageDescriptor: selection
                  }
                  board.unmirroredTraceStartTime.imageDescriptorAskAgain = true
                  await invoke('config:update', {
                    agentDefaults: board.sources.agentDefaults,
                    imageDescriptorAskAgain: true
                  })
                }
                await board.sources.replyImageDescriptor(requestId, 'retry', selection)
              }}
              onIgnore={(requestId) => board.sources.replyImageDescriptor(requestId, 'ignore')}
              onPickImage={(requestId) => board.sources.pickImageDescriptorReplacement(requestId)}
              onFalsePositive={(requestId) =>
                board.sources.reportImageDescriptorFalsePositive(requestId)}
              onToggleFavorite={(providerId, modelId, harnessId) =>
                rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
              onReorderFavorite={(draggedKey, targetKey, position) =>
                rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
              stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('image-descriptor')}
              joinsBelow
              threadId={board.handleAgentEvent.thread.id}
            />
          {/key}
        {/if}
        {#if board.submitBrainstormDecision.failureRetryVisible && board.handleAgentEvent.engineeringLifecycle}
          <EngineeringRetryCard
            stage={board.handleAgentEvent.engineeringLifecycle.activeStage}
            failure={board.handleAgentEvent.engineeringLifecycle.failure}
            busy={board.submitBrainstormDecision.engineeringLifecycleRetrying}
            settings={board.loadOlderMessages.settings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            onRetry={() => void board.submitBrainstormDecision.retryEngineeringLifecycle()}
            onCancel={() => void board.studioTemporaryChatContext.cancelEngineeringFailure()}
            onModelChange={board.currentWorkingTraceAttribution.changeThreadModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {/if}
        {#if board.currentWorkingTraceAttribution.independentAuditorChild && board.buildSpecActionPrompt.auditorThreadCardState !== undefined}
          <AuditGeneratedCard
            state={board.buildSpecActionPrompt.auditorThreadCardState}
            version={board.contextUsage.auditReport?.version}
            error={board.buildSpecActionPrompt.auditorThreadCardError}
            settings={board.loadOlderMessages.settings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy || board.switchProject.visibleBusy}
            onRetry={board.buildSpecActionPrompt.startFreshIndependentAudit}
            onStop={() => board.contextUsage.stopIndependentAudit()}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onViewReport={board.contextUsage.openAuditStudio}
          />
        {:else if board.unmirroredTraceStartTime.isAssignmentAuditorThread && board.currentWorkingTraceAttribution.assignmentAuditorCardApplies}
          <AuditGeneratedCard
            state={board.buildSpecActionPrompt.assignmentAuditState}
            version={board.buildSpecActionPrompt.assignmentAuditState === 'running'
              ? undefined
              : board.contextUsage.auditReport?.version}
            error={board.unmirroredTraceStartTime.assignmentAuditFailure ||
              board.handleAgentEvent.errorMessage}
            startedAt={board.unmirroredTraceStartTime.assignmentAuditStartedAt}
            finishedAt={board.unmirroredTraceStartTime.assignmentAuditFinishedAt}
            reworkCycle={board.unmirroredTraceStartTime.assignmentReworkCycle}
            settings={board.contextUsage.auditSettings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy || board.switchProject.visibleBusy}
            onRetry={board.buildSpecActionPrompt.retryAssignmentAuditFromAuditor}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onViewReport={board.currentWorkingTraceAttribution.openCoordinatorAuditReport}
          />
        {:else if (board.editVideoNote.pendingEngineeringEntry === 'prd' || board.editVideoNote.pendingEngineeringEntry === 'spec') && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.failureRetryVisible}
          <EngineeringEntryCard
            target={board.editVideoNote.pendingEngineeringEntry}
            busy={board.harnessUsage.prdBusy || board.harnessUsage.brainstormBusy}
            onBrainstormFirst={() => board.editVideoNote.chooseEngineeringEntry('brainstorm_first')}
            onJumpIn={() => board.editVideoNote.chooseEngineeringEntry('jump_in')}
            settings={board.loadOlderMessages.settings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            onModelChange={board.currentWorkingTraceAttribution.changeThreadModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else if board.submitBrainstormDecision.brainstormWorkflow?.entryChoice && !board.editVideoNote.brainstorm && !board.submitBrainstormDecision.spec && board.submitBrainstormDecision.brainstormGenerationFailed && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.failureRetryVisible}
          <BrainstormEntryChoiceCard
            busy={board.harnessUsage.brainstormBusy}
            retryChoice={board.submitBrainstormDecision.brainstormWorkflow.entryChoice}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            settings={board.loadOlderMessages.settings}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            onStartBrainstorm={() =>
              board.submitBrainstormDecision.chooseBrainstormEntry('brainstorm')}
            onJumpToSpec={() => board.submitBrainstormDecision.chooseBrainstormEntry('spec')}
            onModelChange={board.currentWorkingTraceAttribution.changeSpecModel}
            onCancel={board.submitBrainstormDecision.cancelBrainstormEntryRetry}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else if board.submitBrainstormDecision.brainstormWorkflow?.stage === 'choice_pending' && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.failureRetryVisible}
          <BrainstormEntryChoiceCard
            busy={board.harnessUsage.brainstormBusy}
            onStartBrainstorm={() =>
              board.submitBrainstormDecision.chooseBrainstormEntry('brainstorm')}
            onJumpToSpec={() => board.submitBrainstormDecision.chooseBrainstormEntry('spec')}
            onClose={board.submitBrainstormDecision.revertEngineeringEntryChoice}
          />
        {:else if board.composerScope.visiblePermissions.length > 0 && !board.submitBrainstormDecision.achievementAutonomous}
          {@const pendingPermission = board.composerScope.visiblePermissions[0]}
          {#key pendingPermission.id}
            <PermissionRequestCard
              request={pendingPermission}
              scope={{
                kind: 'project',
                projectId: board.handleAgentEvent.thread.projectId,
                threadId: board.handleAgentEvent.thread.id
              }}
              onAllowOnce={board.abortRun.allowPermissionOnce}
              onAllowAlways={board.abortRun.allowPermissionAlways}
              onReject={board.abortRun.rejectPermission}
              onAlternative={board.abortRun.providePermissionAlternative}
              onExplain={board.sources.handlePermissionExplain}
              onQuickChat={board.sources.handlePermissionQuickChat}
            />
          {/key}
        {:else if board.handleAgentEvent.pendingQuestionRequests.length > 0 && !board.composerScope.assistantRecapSupersedesQuestion && (!board.submitBrainstormDecision.achievementAutonomous || board.handleAgentEvent.pendingQuestionRequests[0].questions.some((question) => question.secretRequest === true))}
          {@const pendingRequest = board.handleAgentEvent.pendingQuestionRequests[0]}
          {#key pendingRequest.requestId}
            {#if pendingRequest.questions.some((question) => question.mcpSignIn !== undefined)}
              {#await loadCachedPanelModule('module:lib/components/threads/AgentMcpSignInCard.svelte', () => import('../AgentMcpSignInCard.svelte')) then { default: AgentMcpSignInCard }}
                <AgentMcpSignInCard
                  request={pendingRequest}
                  scope={{
                    kind: 'project',
                    projectId: board.handleAgentEvent.thread.projectId,
                    threadId: board.handleAgentEvent.thread.id
                  }}
                  onSubmit={board.composerScope.handleMcpSignInSubmit}
                  onDismiss={board.unmirroredTraceStartTime.handleQuestionDismiss}
                  onPause={board.composerScope.handleSecretPause}
                />
              {/await}
            {:else if pendingRequest.questions.some((question) => question.secretRequest === true)}
              <AgentSecretCard
                request={pendingRequest}
                scope={{
                  kind: 'project',
                  projectId: board.handleAgentEvent.thread.projectId,
                  threadId: board.handleAgentEvent.thread.id
                }}
                onSubmit={board.composerScope.handleSecretSubmit}
                onDismiss={board.unmirroredTraceStartTime.handleQuestionDismiss}
                onExplain={board.sources.handleSecretExplain}
                onQuickChat={board.sources.handleSecretQuickChat}
                onPause={board.composerScope.handleSecretPause}
                onDraft={board.composerScope.handleSecretDraft}
              />
            {:else}
              <AgentQuestionCard
                request={pendingRequest}
                scope={{
                  kind: 'project',
                  projectId: board.handleAgentEvent.thread.projectId,
                  threadId: board.handleAgentEvent.thread.id
                }}
                onAnswer={board.unmirroredTraceStartTime.handleQuestionAnswer}
                onDismiss={board.unmirroredTraceStartTime.handleQuestionDismiss}
                onUpdate={board.sources.handleQuestionUpdate}
                onExplain={board.sources.handleQuestionExplain}
                onQuickChat={board.sources.handleQuestionQuickChat}
                settings={board.loadOlderMessages.settings}
                providers={board.currentWorkingTraceAttribution.providers}
                projectId={board.handleAgentEvent.thread.projectId}
                favoriteModels={rendererRecovery.favoriteModels}
                recentModels={rendererRecovery.recentModels}
                onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
                onModelChange={board.currentWorkingTraceAttribution.changeThreadModel}
                onToggleFavorite={(providerId, modelId, harnessId) =>
                  rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
                onReorderFavorite={(draggedKey, targetKey, position) =>
                  rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
              />
            {/if}
          {/key}
        {:else if board.buildSpecActionPrompt.assignmentAuditState === 'running' && board.unmirroredTraceStartTime.assignmentAuditOwner && !board.submitBrainstormDecision.achievementAutonomous && !board.submitBrainstormDecision.failureRetryVisible}
          <AuditGeneratedCard
            state="running"
            reworkCycle={board.unmirroredTraceStartTime.assignmentReworkCycle}
            settings={board.contextUsage.auditSettings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy}
            onRetry={() => void board.buildSpecActionPrompt.openAssignmentAuditWork()}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onViewReport={board.contextUsage.openAuditStudio}
          />
        {:else if board.unmirroredTraceStartTime.plainEngineeringAuditRunning && !board.submitBrainstormDecision.achievementAutonomous && !board.submitBrainstormDecision.failureRetryVisible}
          <AuditGeneratedCard
            state="running"
            settings={board.contextUsage.auditSettings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            onRetry={board.buildSpecActionPrompt.generateAudit}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onViewTrace={() => void board.currentWorkingTraceAttribution.openDurableAuditWork()}
            onViewReport={board.contextUsage.openAuditStudio}
          />
        {:else if board.submitSpecDecision.auditFailed && board.currentWorkingTraceAttribution.independentAuditPanelActive && !board.currentWorkingTraceAttribution.orchestrationChild && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.failureRetryVisible}
          <AuditGeneratedCard
            state="failed"
            error={board.buildSpecActionPrompt.auditError}
            settings={board.contextUsage.auditSettings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy}
            retryLabel="Retry audit"
            onRetry={board.buildSpecActionPrompt.startFreshIndependentAudit}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onViewReport={board.contextUsage.openAuditStudio}
          />
        {:else if board.buildSpecActionPrompt.assignmentAuditState === 'failed' && board.unmirroredTraceStartTime.assignmentAuditOwner && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.achievementAutonomous && !board.submitBrainstormDecision.failureRetryVisible}
          <AuditGeneratedCard
            state="failed"
            error={board.unmirroredTraceStartTime.assignmentAuditFailure}
            startedAt={board.unmirroredTraceStartTime.assignmentAuditStartedAt}
            finishedAt={board.unmirroredTraceStartTime.assignmentAuditFinishedAt}
            retryLabel="Retry audit"
            reworkCycle={board.unmirroredTraceStartTime.assignmentReworkCycle}
            settings={board.contextUsage.auditSettings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy}
            onRetry={board.buildSpecActionPrompt.generateDurableAssignmentAudit}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onViewReport={board.contextUsage.openAuditStudio}
          />
        {:else if board.buildSpecActionPrompt.assignmentAuditState === 'partial' && board.contextUsage.auditReport && !board.currentWorkingTraceAttribution.orchestrationChild && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.achievementAutonomous && !board.unmirroredTraceStartTime.studioOnlyAuditWorkflow && !board.submitBrainstormDecision.failureRetryVisible}
          <AuditGeneratedCard
            state="partial"
            version={board.contextUsage.auditReport.version}
            validationIssues={board.contextUsage.auditReport.evidenceIssues ?? []}
            retryLabel="Ask auditor to validate facts"
            settings={board.contextUsage.auditSettings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy}
            onRetry={board.currentWorkingTraceAttribution.independentAuditPanelActive
              ? board.contextUsage.generateIndependentAudit
              : board.buildSpecActionPrompt.generateDurableAssignmentAudit}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            onViewReport={board.contextUsage.openAuditStudio}
          />
        {:else if board.buildSpecActionPrompt.assignmentAuditState === 'offered' && board.unmirroredTraceStartTime.assignmentAuditOwner && !board.buildSpecActionPrompt.assignmentAuditOfferDismissed && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.achievementAutonomous && !board.unmirroredTraceStartTime.studioOnlyAuditWorkflow && !board.submitBrainstormDecision.failureRetryVisible}
          <AuditOfferCard
            threadTitle={board.handleAgentEvent.thread.title}
            reworkCycle={board.unmirroredTraceStartTime.assignmentReworkCycle}
            settings={board.contextUsage.auditSettings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy}
            onCancel={() => void board.submitSpecDecision.completeAudit('dismiss')}
            onAudit={board.buildSpecActionPrompt.generateAudit}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else if board.buildSpecActionPrompt.assignmentAuditState === 'report_ready' && board.contextUsage.auditReport && board.unmirroredTraceStartTime.assignmentAuditOwner && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.achievementAutonomous && !board.unmirroredTraceStartTime.studioOnlyAuditWorkflow && !board.submitBrainstormDecision.failureRetryVisible}
          <AuditReadyCard
            report={board.contextUsage.auditReport}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            settings={board.contextUsage.auditSettings}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.auditBusy}
            onViewReport={board.contextUsage.openAuditStudio}
            onComplete={board.submitSpecDecision.completeAudit}
            onCancel={() => void board.submitSpecDecision.completeAudit('dismiss')}
            onReaudit={board.buildSpecActionPrompt.reaudit}
            onModelChange={board.contextUsage.changeAuditModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else if board.harnessUsage.prd?.status === 'draft' && !board.switchProject.visibleBusy && !board.harnessUsage.specFormulating && !board.submitBrainstormDecision.failureRetryVisible}
          <PrdReadyCard
            busy={board.harnessUsage.prdBusy}
            onReview={board.unmirroredTraceStartTime.openPrdStudio}
            onFinalize={board.harnessUsage.finalizePrd}
            settings={board.loadOlderMessages.settings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            onModelChange={board.currentWorkingTraceAttribution.changeThreadModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else if board.submitBrainstormDecision.brainstormWorkflow?.stage === 'drafting' && board.editVideoNote.brainstorm && !board.switchProject.visibleBusy && !board.harnessUsage.specFormulating && !board.submitBrainstormDecision.failureRetryVisible}
          {@const readyBrainstorm = board.editVideoNote.brainstorm}
          <BrainstormReadyCard
            version={readyBrainstorm.version}
            prototypes={readyBrainstorm.content.prototypes ?? []}
            busy={board.harnessUsage.brainstormBusy}
            onReview={board.editVideoNote.openBrainstormStudio}
            onOpenPrototype={board.unmirroredTraceStartTime.openPrototypePreview}
            onNextStep={(step) => board.harnessUsage.brainstormNextStep(step, readyBrainstorm)}
            settings={board.loadOlderMessages.settings}
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            onModelChange={board.currentWorkingTraceAttribution.changeThreadModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else if board.submitSpecDecision.assignment?.status === 'draft' && !board.switchProject.visibleBusy && !board.harnessUsage.specFormulating && !board.submitBrainstormDecision.failureRetryVisible}
          {#key board.submitSpecDecision.assignment.version}
            <AssignmentReadyCard
              assignment={board.submitSpecDecision.assignment}
              providers={board.currentWorkingTraceAttribution.providers}
              projectId={board.handleAgentEvent.thread.projectId}
              harnessId={board.loadOlderMessages.settings.harnessId}
              fallbackModel={board.sources.workerModelForThread()}
              seniorModel={board.composerScope.seniorModelForThread()}
              favoriteModels={rendererRecovery.favoriteModels}
              recentModels={rendererRecovery.recentModels}
              onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
              busy={board.submitSpecDecision.assignmentBusy}
              error={board.submitSpecDecision.assignmentError}
              onSave={(content) => void board.submitSpecDecision.saveAssignment(content)}
              onApprove={(content) => void board.submitSpecDecision.approveAssignment(content)}
              onOpenFullscreen={board.submitSpecDecision.openAssignmentStudio}
              onSeniorModelChange={board.sources.updateAssignmentSeniorModel}
              onTaskScopeChange={board.submitSpecDecision.updateAssignmentTaskScope}
              onWorkerScopeChange={board.submitSpecDecision.updateAssignmentWorkerScope}
              assignmentScopeBucketId={board.unmirroredTraceStartTime.assignmentScopeBucketId}
              onOpenTaskThread={(threadId) =>
                void board.currentWorkingTraceAttribution.openAssignmentTaskThread(threadId)}
              resolveTaskThread={board.currentWorkingTraceAttribution.resolveAssignmentTaskThread}
              onToggleFavorite={(providerId, modelId, harnessId) =>
                rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
              onReorderFavorite={(draggedKey, targetKey, position) =>
                rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
            />
          {/key}
        {:else if board.composerScope.conversationAssignmentVisible && !board.switchProject.visibleBusy && !board.submitBrainstormDecision.failureRetryVisible}
          <SpecReadyCard
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            settings={board.loadOlderMessages.settings}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.submitSpecDecision.assignmentBusy}
            specless
            assignmentMode
            error={board.submitSpecDecision.assignmentError}
            onCancel={board.composerScope.dismissConversationAssignment}
            onReview={board.abortRun.reviewReadySpec}
            onProceed={board.studioTemporaryChatContext.proceedWithReadySpec}
            onGenerateAssignment={() => void board.submitSpecDecision.generateAssignmentDraft()}
            onOpenAssignment={board.submitSpecDecision.openAssignmentStudio}
            onModelChange={board.currentWorkingTraceAttribution.changeThreadModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else if (board.studioTemporaryChatContext.specReadyToolVisible || (board.loadOlderMessages.settings.assignmentMode && board.submitBrainstormDecision.spec && !board.submitSpecDecision.assignment)) && board.submitBrainstormDecision.spec && !board.switchProject.visibleBusy && !board.harnessUsage.specFormulating && !board.submitBrainstormDecision.failureRetryVisible}
          <SpecReadyCard
            providers={board.currentWorkingTraceAttribution.providers}
            projectId={board.handleAgentEvent.thread.projectId}
            settings={board.loadOlderMessages.settings}
            favoriteModels={rendererRecovery.favoriteModels}
            recentModels={rendererRecovery.recentModels}
            onRemoveRecent={(key) => rendererRecovery.removeRecentModel(key)}
            busy={board.switchProject.visibleBusy || board.abortRun.specBusy}
            assignmentMode={board.loadOlderMessages.settings.assignmentMode === true}
            assignmentAvailable={board.submitSpecDecision.assignment !== null}
            onCancel={board.studioTemporaryChatContext.cancelSpecReadyTool}
            onReview={board.abortRun.reviewReadySpec}
            onProceed={board.studioTemporaryChatContext.proceedWithReadySpec}
            onGenerateAssignment={() => void board.submitSpecDecision.generateAssignmentDraft()}
            onOpenAssignment={board.submitSpecDecision.openAssignmentStudio}
            onModelChange={board.currentWorkingTraceAttribution.changeSpecModel}
            onToggleFavorite={(providerId, modelId, harnessId) =>
              rendererRecovery.toggleFavorite(modelKey(harnessId, providerId, modelId))}
            onReorderFavorite={(draggedKey, targetKey, position) =>
              rendererRecovery.reorderFavorite(draggedKey, targetKey, position)}
          />
        {:else}
          {#if !board.submitBrainstormDecision.failureRetryVisible}
            {#if board.composerScope.visibleTodo}
              <AgentTodoCard
                items={board.composerScope.visibleTodo.items}
                signature={board.composerScope.visibleTodo.signature}
                busy={board.switchProject.visibleBusy}
                stopped={board.composerScope.todoRunStopped}
                foreign={board.composerScope.foreignRunActive}
                stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('todo')}
                threadId={board.handleAgentEvent.thread.id}
                onClose={() =>
                  dismissedTodo.dismiss(
                    board.handleAgentEvent.thread.id,
                    board.composerScope.visibleTodo?.signature ?? ''
                  )}
              />
            {/if}
            <!-- The centered composer's queued card: on the composer's own top edge,
                 at the composer's width, under the hero heading rather than above
                 it. Everything below this point is the composer slot the card is
                 attached to. -->
            {#if board.composerScope.centeredComposer && board.steerQueuedMessage.queuedCardVisible}
              <div class="w-full" in:slide={cardArrive()}>
                {@render queuedMessageCard()}
              </div>
            {/if}
            {#if board.composerScope.foreignRunActive}
              <ForeignRunCard
                projectId={board.handleAgentEvent.thread.projectId}
                threadId={board.handleAgentEvent.thread.id}
              />
            {:else if board.currentWorkingTraceAttribution.inputLockedForComposer}
              <LockedOrchestrationCard
                kind={board.currentWorkingTraceAttribution.coordinatedThreadKind}
                threadId={board.handleAgentEvent.thread.id}
                coordinatorTitle={board.currentWorkingTraceAttribution.coordinatorParentThread
                  ?.title}
                stackedAbove={board.unmirroredTraceStartTime.stackedAboveSlot('locked')}
                pawn={pawnControls}
                onOpenCoordinator={board.currentWorkingTraceAttribution.openCoordinatorParent}
              />
            {:else if board.switchProject.assistantRecapInComposer && board.switchProject.assistantDraft}
              <!-- The recap card takes the composer's place rather than sitting on
                       top of it: it is asking for the one answer the composer would
                       otherwise collect, and a draft under review is not something to
                       type into. Keep editing puts the composer back. -->
              <AssistantRecapCard
                assistantName={board.abortRun.assistant?.name ??
                  board.props.assistantName ??
                  board.handleAgentEvent.thread.title}
                knowledge={board.switchProject.assistantDraft.knowledge}
                plan={board.switchProject.assistantDraft.plan}
                update={board.props.assistantKnowledgeComplete}
                previousKnowledge={board.abortRun.assistant?.knowledge ?? ''}
                scheduled={board.abortRun.assistant
                  ? assistantIsScheduled(board.abortRun.assistant)
                  : true}
                existingConnections={board.abortRun.existingAssistantConnections}
                saving={board.switchProject.assistantSaving}
                onSave={() => void board.switchProject.confirmAssistantSave()}
                onKeepEditing={board.unmirroredTraceStartTime.keepEditingAssistant}
                canDiscard={board.switchProject.canDiscardAssistantDraft}
                onDiscard={() => void board.switchProject.discardAssistantDraft()}
                threadId={board.handleAgentEvent.thread.id}
              />
            {:else if board.switchProject.assistantComposerCovered}
              {#if board.switchProject.assistantBehaviorSession && !board.switchProject.assistantBehaviorSession.saved && board.props.active}
                {#key `${board.handleAgentEvent.thread.id}:${board.switchProject.assistantBehaviorSession.startedAt}:${board.switchProject.assistantBehaviorSession.dismissals}`}
                  <AssistantSessionQuestion
                    projectId={board.handleAgentEvent.thread.projectId}
                    threadId={board.handleAgentEvent.thread.id}
                    repeated={board.switchProject.assistantBehaviorSession.dismissals > 0}
                    onDone={board.unmirroredTraceStartTime.finishAssistantBehaviorSession}
                    onContinue={board.unmirroredTraceStartTime.modifyAssistantBehavior}
                    onDismiss={board.switchProject.dismissAssistantSessionQuestion}
                  />
                {/key}
              {:else}
                <AssistantReadyCard
                  threadId={board.handleAgentEvent.thread.id}
                  active={board.props.active}
                  scheduled={board.abortRun.assistantScheduled}
                  nextRunAt={board.abortRun.assistantSetupNextRunAt}
                  running={board.abortRun.assistantRunStarting}
                  onModify={board.unmirroredTraceStartTime.modifyAssistantBehavior}
                  onStartTask={() => workspaceState.requestAssistantTask()}
                  onRunNow={() => void board.abortRun.runAssistantNow()}
                />
              {/if}
            {:else}
              {#key board.currentWorkingTraceAttribution.composerRestoreKey}
                <ChatComposer
                  bind:this={board.state.composer}
                  placeholder={board.props.assistantMode &&
                  board.props.assistantName &&
                  !board.props.assistantKnowledgeComplete
                    ? `Tell ${board.props.assistantName} what you want it to do…`
                    : board.abortRun.assistantSetupThread && board.props.assistantKnowledgeComplete
                      ? 'Change its behavior, its times, or a connection…'
                      : board.submitBrainstormDecision.activePlanningEntry === 'brainstorm'
                        ? 'Add details to the Brainstorm discussion…'
                        : board.submitBrainstormDecision.activePlanningEntry === 'spec'
                          ? 'Sr. Engineer is preparing the specification…'
                          : board.composerScope.assignmentFormulating
                            ? 'Sr. Engineer is preparing the Assignment…'
                            : board.harnessUsage.specFormulating
                              ? 'Formulating specification…'
                              : board.buildSpecActionPrompt.delegatedWorkBusy
                                ? `${board.switchProject.delegatedActivityLabel} · message the Sr. Engineer`
                                : board.switchProject.visibleBusy
                                  ? `${APP_NAME} is working · type to queue a message`
                                  : (board.props.composerPlaceholder ?? 'Send a message...')}
                  disabled={board.harnessUsage.specFormulating}
                  directReply={board.directReply.target}
                  directReplyBusy={board.directReply.sending}
                  directReplyError={board.directReply.error}
                  onClearDirectReply={() => board.directReply.clear()}
                  onOpenDirectReply={() => {
                    const target = board.directReply.target
                    if (target) void board.directReply.reveal(target.messageId)
                  }}
                  working={board.switchProject.visibleBusy}
                  onStop={board.abortRun.abortRun}
                  autofocus
                  showEngineeringMode={!board.props.chatMode &&
                    !board.currentWorkingTraceAttribution.orchestrationChild}
                  independentAuditAvailable={board.currentWorkingTraceAttribution
                    .independentAuditAvailable}
                  independentAuditEnabled={board.currentWorkingTraceAttribution
                    .independentAuditDisplayEnabled}
                  onIndependentAuditToggle={board.currentWorkingTraceAttribution
                    .toggleIndependentAudit}
                  showChatModes={board.props.chatMode}
                  settings={board.loadOlderMessages.settings}
                  onSettingsChange={board.contextUsage.updateSettings}
                  onAccountSelected={board.currentWorkingTraceAttribution.rememberSelectedAccount}
                  providers={board.currentWorkingTraceAttribution.providers}
                  harnessId={board.loadOlderMessages.settings.harnessId}
                  actions={activeActions}
                  onActionSelect={board.switchProject.handleActionSelection}
                  onSlashCommand={board.switchProject.executeHarnessCommand}
                  usageCreditsCommandId={board.unmirroredTraceStartTime.usageCreditsCommand?.id}
                  contextUsage={board.currentWorkingTraceAttribution.composerUsage}
                  generationRate={board.switchProject.composerGenerationRate}
                  generationDetails={board.switchProject.composerGenerationDetails}
                  efficiencyKpis={board.studioTemporaryChatContext.storedEfficiencyKpis}
                  onRevealUsage={board.contextUsage.revealContextUsage}
                  onHideUsage={board.unmirroredTraceStartTime.hideContextUsage}
                  usageRefreshing={board.contextUsage.accountUsageCache.refreshing}
                  harnessUsage={board.harnessUsage.harnessUsage}
                  accountLimit={board.contextUsage.shoeLimit}
                  canCompact={!board.switchProject.visibleBusy}
                  compacting={board.switchProject.compacting}
                  onCompact={() => void board.switchProject.checkpointWork()}
                  onActivateBankedReset={() => {
                    board.state.showBankedResetConfirm = true
                  }}
                  projectId={board.handleAgentEvent.thread.projectId}
                  threadId={board.handleAgentEvent.thread.id}
                  shoe={composerShoe}
                  stackedAbove={board.unmirroredTraceStartTime.composerStackedAbove}
                  attachmentStorage={{
                    kind: board.props.chatMode ? 'chat' : 'project',
                    projectId: board.handleAgentEvent.thread.projectId,
                    threadId: board.handleAgentEvent.thread.id
                  }}
                  fileTagProjectId={board.contextUsage.project?.source === 'local' &&
                  board.contextUsage.project.path
                    ? board.handleAgentEvent.thread.projectId
                    : undefined}
                  assignmentId={board.submitSpecDecision.assignment?.id}
                  assignmentTasks={board.submitSpecDecision.assignment?.content.tasks ?? []}
                  assistantTags={board.studioTemporaryChatContext.assistantTagCandidates}
                  onOpenAssistantTag={(tag) =>
                    board.state.openAssistantTag(`${tag.kind}:${tag.id}`)}
                  initialValue={rendererRecovery.draftFor(
                    board.handleAgentEvent.thread.projectId,
                    board.handleAgentEvent.thread.id
                  )}
                  initialAttachments={rendererRecovery.attachmentsFor(
                    board.handleAgentEvent.thread.projectId,
                    board.handleAgentEvent.thread.id
                  )}
                  initialProjectReferences={rendererRecovery.projectReferencesFor(
                    board.handleAgentEvent.thread.projectId,
                    board.handleAgentEvent.thread.id
                  )}
                  initialTaskReferences={rendererRecovery.taskReferencesFor(
                    board.handleAgentEvent.thread.projectId,
                    board.handleAgentEvent.thread.id
                  )}
                  initialStartAfterThreads={rendererRecovery.startAfterThreadsFor(
                    board.handleAgentEvent.thread.projectId,
                    board.handleAgentEvent.thread.id
                  )}
                  initialThreadReferences={rendererRecovery.threadReferencesFor(
                    board.handleAgentEvent.thread.projectId,
                    board.handleAgentEvent.thread.id
                  )}
                  {forkParentReference}
                  onValueChange={(value) => {
                    rendererRecovery.setDraft(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      value
                    )
                    publishDraftActivity(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.hasDraftContent(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      )
                    )
                  }}
                  onAttachmentsChange={(files) => {
                    rendererRecovery.setDraft(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.draftFor(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      ),
                      files
                    )
                    publishDraftActivity(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.hasDraftContent(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      )
                    )
                  }}
                  onProjectReferencesChange={(projectReferences) => {
                    rendererRecovery.setDraft(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.draftFor(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      ),
                      rendererRecovery.attachmentsFor(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      ),
                      projectReferences
                    )
                    publishDraftActivity(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.hasDraftContent(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      )
                    )
                  }}
                  onTaskReferencesChange={(taskReferences) => {
                    rendererRecovery.setDraft(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.draftFor(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      ),
                      rendererRecovery.attachmentsFor(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      ),
                      rendererRecovery.projectReferencesFor(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      ),
                      taskReferences
                    )
                    publishDraftActivity(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.hasDraftContent(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      )
                    )
                  }}
                  onStartAfterThreadsChange={(startAfterThreads) => {
                    rendererRecovery.setStartAfterThreads(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      startAfterThreads
                    )
                    publishDraftActivity(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      rendererRecovery.hasDraftContent(
                        board.handleAgentEvent.thread.projectId,
                        board.handleAgentEvent.thread.id
                      )
                    )
                  }}
                  onOpenStartAfterThread={(threadId) =>
                    void board.unmirroredTraceStartTime.openStartAfterThread(threadId)}
                  onThreadReferencesChange={(threadReferences) => {
                    rendererRecovery.setThreadReferences(
                      board.handleAgentEvent.thread.projectId,
                      board.handleAgentEvent.thread.id,
                      threadReferences
                    )
                  }}
                  onRelocateItem={board.composerScope.relocationAvailable
                    ? board.composerScope.requestComposerRelocation
                    : undefined}
                  references={board.unmirroredTraceStartTime.composerReferences}
                  onRemoveReference={board.steerQueuedMessage.removeComposerReference}
                  onRemoveAllReferences={board.steerQueuedMessage.clearComposerReferences}
                  onEditReference={board.steerQueuedMessage.editResponseReference}
                  onSend={board.harnessUsage.sendComposerMessage}
                  onNeedsAiAccount={() =>
                    (board.unmirroredTraceStartTime.aiAccountPromptOpen = true)}
                  historyMessages={board.editVideoNote.composerHistoryTexts}
                  onHistoryNavigateStart={() =>
                    void board.editVideoNote.refreshUserMessageHistory()}
                  hidePermissionSelector={board.props.chatMode}
                  favoriteModels={rendererRecovery.modelFavoritesFor(board.sources.modelScope())}
                  onToggleFavorite={(providerId, modelId, harnessId) =>
                    rendererRecovery.toggleModelFavoriteFor(
                      board.sources.modelScope(),
                      modelKey(harnessId, providerId, modelId)
                    )}
                  onReorderFavorite={(draggedKey, targetKey, position) =>
                    rendererRecovery.reorderModelFavoriteFor(
                      board.sources.modelScope(),
                      draggedKey,
                      targetKey,
                      position
                    )}
                  recentModels={rendererRecovery.modelRecentsFor(board.sources.modelScope())}
                  onRemoveRecent={(key) =>
                    rendererRecovery.removeModelRecentFor(board.sources.modelScope(), key)}
                  onModelUsed={(modelKey) =>
                    rendererRecovery.addModelRecentFor(board.sources.modelScope(), modelKey)}
                  imageDescriptorDefault={board.sources.agentDefaults.imageDescriptor}
                  imageDescriptorAskAgain={board.unmirroredTraceStartTime.imageDescriptorAskAgain}
                  onImageDescriptorDefaultChange={board.sources.setImageDescriptorDefault}
                  onImageDescriptorAskAgainChange={board.unmirroredTraceStartTime
                    .setImageDescriptorAskAgain}
                />
                {#if board.composerScope.centeredComposer && !board.props.assistantMode}
                  <div class="mt-4 flex flex-wrap items-center justify-center gap-2">
                    {#each board.projectSuggestedPrompts.suggestedPrompts as prompt (prompt)}
                      <button
                        type="button"
                        class="border border-border bg-surface px-3.5 py-1.5 text-[0.75rem] text-muted transition-colors hover:bg-elevated hover:text-foreground"
                        onclick={() => board.state.composer?.setComposerText(prompt)}
                      >
                        {prompt}
                      </button>
                    {/each}
                  </div>
                {/if}
              {/key}
            {/if}
          {/if}
        {/if}
      </div>
    </div>
  </div>
</div>
