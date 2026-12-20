<script lang="ts">
  import CioArrowLeft from '@pdslng/cio-icon/CioArrowLeft.svelte'
  import CioArrowUpRight from '@pdslng/cio-icon/CioArrowUpRight.svelte'
  import CioFilePen from '@pdslng/cio-icon/CioFilePen.svelte'
  import CioPlay from '@pdslng/cio-icon/CioPlay.svelte'
  import CioShieldCheck from '@pdslng/cio-icon/CioShieldCheck.svelte'
  import CioTarget from '@pdslng/cio-icon/CioTarget.svelte'
  import ModelPicker from '../shared/ModelPicker.svelte'
  import ThreadRow from './ThreadRow.svelte'
  import CoordinatorRunTimer from './CoordinatorRunTimer.svelte'
  import AuditorPromptDialog from './AuditorPromptDialog.svelte'
  import type { AchievementCoordinatorPanelProps, ThinkingLevel } from '$shared/types'
  import { DEFAULT_ENGINEERING_AUDIT_PROMPT } from '$shared/audit/independent-audit-prompt'

  let {
    mode = 'achievement',
    specTitle,
    specSummary,
    auditThread,
    auditState,
    reportAvailable = false,
    achievementReached = false,
    runStartedAt,
    selectedThreadId,
    auditorSettings,
    providers,
    projectId = null,
    favoriteModels = [],
    recentModels = [],
    coordinatorWorking,
    onOpenAudit,
    onViewReport,
    onOpenThread,
    onResume,
    onModelChange,
    onPromptChange,
    onToggleFavorite,
    onRemoveRecent,
    onReorderFavorite,
    onBackToCoordinator
  }: AchievementCoordinatorPanelProps = $props()

  let selectedAuditor = $derived.by(() => {
    const provider =
      providers.find(
        (candidate) =>
          candidate.id === auditorSettings.providerId &&
          candidate.harnessId === auditorSettings.harnessId
      ) ?? providers.find((candidate) => candidate.id === auditorSettings.providerId)
    const model = provider?.models.find((candidate) => candidate.id === auditorSettings.modelId)
    return { provider, model }
  })

  let auditRunning = $derived(auditState === 'running')
  let promptDialogOpen = $state(false)
  let savedPrompt = $derived(
    auditorSettings.auditorPrompt?.trim() || DEFAULT_ENGINEERING_AUDIT_PROMPT
  )
  let loopComplete = $derived(mode === 'achievement' && achievementReached)
  /** Live while the Sr. Engineer, the auditor or the rework turn is working. A
   *  paused or settled run freezes the number at its last real activity. */
  let runLive = $derived(
    !loopComplete && (coordinatorWorking || auditRunning || auditState === 'reworking')
  )
  let runEndedAt = $derived(
    loopComplete
      ? (auditThread?.lastSuccessAt ?? auditThread?.updatedAt)
      : runLive || auditThread === undefined
        ? undefined
        : auditThread.updatedAt
  )
  let coordinatorLabel = $derived(
    mode === 'achievement' ? 'Achievement coordinator' : 'Audit coordinator'
  )
  let modelLocked = $derived(auditRunning)
  let progress = $derived.by(() => {
    if (loopComplete) {
      return {
        label: 'Achievement reached',
        description: 'The auditor verified the goal. The achievement loop is complete.',
        tone: 'text-success'
      }
    }
    if (auditState === 'report_ready') {
      return {
        label: 'Audit report ready',
        description: 'Read the auditor findings and continue the feedback loop if needed.',
        tone: 'text-success'
      }
    }
    if (auditState === 'running') {
      return {
        label: 'Audit in progress',
        description: 'The dedicated auditor is checking the implementation against the spec.',
        tone: 'text-info'
      }
    }
    if (auditState === 'reworking') {
      return {
        label: 'Rework in progress',
        description: 'The Sr. Engineer is applying auditor feedback before the next audit.',
        tone: 'text-warning'
      }
    }
    if (auditState === 'offered') {
      return {
        label: 'Ready for audit',
        description: 'Implementation is ready. Confirm the auditor model and start the audit.',
        tone: 'text-warning'
      }
    }
    if (coordinatorWorking) {
      return {
        label: 'Implementation in progress',
        description: 'The Sr. Engineer is working toward the Achievement goal.',
        tone: 'text-info'
      }
    }
    return mode === 'achievement'
      ? {
          label: 'Coordination paused',
          description:
            'Resume the Sr. Engineer to continue implementation or evaluate the next audit.',
          tone: 'text-muted'
        }
      : {
          label: 'Audit coordinator ready',
          description: 'Choose the auditor model and start the durable implementation audit.',
          tone: 'text-muted'
        }
  })

  function chooseModel(
    providerId: string,
    modelId: string,
    harnessId: string,
    accountId?: string
  ): void {
    onModelChange({ ...auditorSettings, harnessId, accountId, providerId, modelId })
  }

  function chooseThinking(level: ThinkingLevel): void {
    onModelChange({ ...auditorSettings, thinkingLevel: level })
  }

  function chooseRuntime(runtime: import('$shared/types').ModelRuntimeSettings): void {
    onModelChange({ ...auditorSettings, ...runtime })
  }
</script>

<!--
  Docked into the context sidebar: the sidebar owns the width, the visibility,
  and the tab chrome, so this panel is just a column that fills whatever space
  it is given.
-->
<div
  class="achievement-coordinator-panel flex h-full min-h-0 flex-col"
  aria-label={coordinatorLabel}
>
  <header class="shrink-0 border-b border-border p-4">
    <div class="flex min-w-0 items-center gap-2 text-primary">
      {#if mode === 'achievement'}
        <CioTarget size={15} class="shrink-0" />
      {:else}
        <CioShieldCheck size={15} class="shrink-0" />
      {/if}
      <h2 class="text-xs font-semibold uppercase tracking-wide">{coordinatorLabel}</h2>
    </div>
    <p class="mt-3 text-[0.625rem] font-semibold uppercase tracking-wide text-dimmed">Goal</p>
    <h3 class="mt-1 text-sm font-semibold text-foreground">{specTitle}</h3>
    <p class="mt-1 line-clamp-4 text-xs leading-relaxed text-muted">{specSummary}</p>
    <div class="mt-3 flex gap-2">
      {#if auditState === 'offered' && onOpenAudit}
        <button
          type="button"
          class="flex flex-1 items-center justify-center gap-2 bg-primary px-3 py-2 text-xs font-semibold text-on-primary hover:bg-primary-hover"
          title="Start an audit of the current implementation"
          onclick={onOpenAudit}
        >
          Audit work
          <CioShieldCheck size={13} />
        </button>
      {/if}
      {#if reportAvailable && onViewReport}
        <button
          type="button"
          class="flex flex-1 items-center justify-center gap-2 border border-border bg-elevated px-3 py-2 text-xs font-semibold text-foreground hover:bg-overlay"
          title="Open the latest report in Audit Studio"
          onclick={onViewReport}
        >
          View report
          <CioArrowUpRight size={13} />
        </button>
      {/if}
    </div>
    {#if onPromptChange}
      <button
        type="button"
        class="mt-2 flex w-full items-center justify-center gap-2 border border-border bg-elevated px-3 py-2 text-xs font-semibold text-muted hover:bg-overlay hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
        disabled={auditRunning}
        title={auditRunning
          ? 'Stop the running audit before editing its prompt.'
          : 'Edit the instructions sent to the auditor for this coordination'}
        onclick={() => (promptDialogOpen = true)}
      >
        Edit auditor's prompt
        <CioFilePen size={13} />
      </button>
    {/if}
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto">
    <section class="border-b border-border p-4" aria-label={`${coordinatorLabel} progress`}>
      <div class="flex items-baseline justify-between gap-2">
        <p class="text-[0.625rem] font-semibold uppercase tracking-wide text-dimmed">
          Current state
        </p>
        <CoordinatorRunTimer
          startedAt={runStartedAt}
          endedAt={runEndedAt}
          live={runLive}
          label="Total run time of this coordination"
        />
      </div>
      <div class="mt-2 flex items-start gap-2">
        <span class="mt-1.5 h-2 w-2 shrink-0 bg-current {progress.tone}" aria-hidden="true"></span>
        <div class="min-w-0">
          <p class="text-xs font-semibold {progress.tone}">{progress.label}</p>
          <p class="mt-1 text-xs leading-relaxed text-muted">{progress.description}</p>
        </div>
      </div>
      {#if onResume && !loopComplete && !coordinatorWorking && !auditRunning && auditState !== 'report_ready'}
        <button
          type="button"
          class="mt-3 flex h-8 w-full items-center justify-center gap-2 border border-border bg-elevated px-3 text-xs font-semibold text-foreground hover:bg-overlay"
          title="Ask the Sr. Engineer to continue working toward the achievement"
          onclick={onResume}
        >
          <CioPlay size={12} />
          Resume coordination
        </button>
      {/if}
    </section>

    <section class="border-b border-border p-4" aria-label={`${coordinatorLabel} auditor model`}>
      <div class="flex items-start gap-3">
        <div class="bg-primary/10 p-2 text-primary">
          <CioShieldCheck size={16} />
        </div>
        <div class="min-w-0 flex-1">
          <h3 class="text-xs font-semibold text-foreground">Auditor model</h3>
          <p class="mt-1 truncate text-xs text-muted">
            {selectedAuditor.model?.name ?? auditorSettings.modelId}
          </p>
          <p class="mt-0.5 truncate text-[0.625rem] text-dimmed">
            {selectedAuditor.provider?.name ?? auditorSettings.providerId}
          </p>
        </div>
      </div>
      <div class="mt-3">
        <ModelPicker
          {providers}
          {projectId}
          harnessId={auditorSettings.harnessId}
          providerId={auditorSettings.providerId}
          modelId={auditorSettings.modelId}
          accountId={auditorSettings.accountId}
          {favoriteModels}
          {recentModels}
          {onRemoveRecent}
          side="bottom"
          fullWidth
          disabled={modelLocked}
          label="Change model"
          variant="action"
          onSelect={chooseModel}
          thinkingLevel={auditorSettings.thinkingLevel}
          runtimeSettings={auditorSettings}
          onSelectThinking={chooseThinking}
          onSelectRuntime={chooseRuntime}
          {onToggleFavorite}
          {onReorderFavorite}
        />
      </div>
      {#if modelLocked}
        <p class="mt-2 text-[0.625rem] leading-relaxed text-dimmed">
          The auditor model can be changed before the next audit starts.
        </p>
      {/if}
    </section>

    <section class="py-3" aria-label={`${coordinatorLabel} audit thread`}>
      <h3 class="px-4 pb-2 text-[0.625rem] font-semibold uppercase tracking-wide text-dimmed">
        Audit thread
      </h3>
      {#if auditThread}
        <div class="px-2">
          <ThreadRow
            thread={auditThread}
            compact
            selected={auditThread.id === selectedThreadId}
            showChangeScope={false}
            onOpen={onOpenThread}
          />
        </div>
      {:else}
        <p class="px-4 py-2 text-xs leading-relaxed text-muted">
          A durable audit thread will appear here when the first audit starts.
        </p>
      {/if}
    </section>
  </div>

  {#if onBackToCoordinator}
    <footer class="shrink-0 border-t border-border p-3">
      <button
        type="button"
        class="flex w-full items-center justify-center gap-1.5 whitespace-nowrap border border-border bg-elevated px-3 py-2 text-xs font-semibold text-foreground transition-colors hover:bg-overlay"
        title="Back to the Sr. Engineer thread that owns this coordination"
        aria-label="Back to the Sr. Engineer thread that owns this coordination"
        onclick={onBackToCoordinator}
      >
        <CioArrowLeft size={13} aria-hidden="true" />
        Back to Sr. Engineer
      </button>
    </footer>
  {/if}
</div>

{#if promptDialogOpen}
  <AuditorPromptDialog
    title="Edit auditor's prompt"
    description="These instructions lead the prompt for this coordination's audit. The specification, goal and thread transcript are still supplied with it."
    prompt={savedPrompt}
    defaultPrompt={DEFAULT_ENGINEERING_AUDIT_PROMPT}
    confirmLabel="Save prompt"
    confirmTitle="Save this prompt for the auditor"
    onClose={() => (promptDialogOpen = false)}
    onConfirm={(prompt) => {
      promptDialogOpen = false
      onPromptChange?.(prompt)
    }}
  />
{/if}

<style>
  .achievement-coordinator-panel {
    container-type: inline-size;
  }
</style>
