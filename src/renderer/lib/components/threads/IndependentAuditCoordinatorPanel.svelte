<script lang="ts">
  import CioArrowLeft from '@pdslng/cio-icon/CioArrowLeft.svelte'
  import CioArrowUpRight from '@pdslng/cio-icon/CioArrowUpRight.svelte'
  import CioFilePen from '@pdslng/cio-icon/CioFilePen.svelte'
  import CioFind from '@pdslng/cio-icon/CioFind.svelte'
  import CioShieldCheck from '@pdslng/cio-icon/CioShieldCheck.svelte'
  import CioStop from '@pdslng/cio-icon/CioStop.svelte'
  import CioUndo from '@pdslng/cio-icon/CioUndo.svelte'
  import Modal from '$lib/components/ui/Modal.svelte'
  import ModelPicker from '../shared/ModelPicker.svelte'
  import ThreadRow from './ThreadRow.svelte'
  import CoordinatorRunTimer from './CoordinatorRunTimer.svelte'
  import { DEFAULT_INDEPENDENT_AUDIT_PROMPT } from '$shared/audit/independent-audit-prompt'
  import type { IndependentAuditCoordinatorPanelProps, ThinkingLevel } from '$shared/types'

  let {
    running = false,
    auditThread,
    reportAvailable = false,
    partialReport = false,
    selectedThreadId,
    auditorSettings,
    providers,
    projectId = null,
    favoriteModels = [],
    recentModels = [],
    onOpenAudit,
    onStopAudit,
    onViewReport,
    onPromptChange,
    onNewAudit,
    onDeleteThread,
    onOpenThread,
    onModelChange,
    onToggleFavorite,
    onRemoveRecent,
    onReorderFavorite,
    onBackToCoordinator
  }: IndependentAuditCoordinatorPanelProps = $props()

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

  /** The durable auditor records the failure on its own thread, so a failed
   *  run stays visible here until the next run starts. */
  let auditFailed = $derived(!running && auditThread?.status === 'failed')
  /** The auditor is gone, not failed: the stop ended the run before a report,
   *  and the same auditor session picks it up on the next run. */
  let auditStopped = $derived(!running && auditThread?.status === 'interrupted')
  /** The auditor thread is the run: it is created for the first audit and keeps
   *  the report lineage, so its own clock is the run's clock. */
  let runStartedAt = $derived(auditThread?.createdAt)
  let runLive = $derived(running)
  let runEndedAt = $derived(
    !running && auditThread !== undefined ? auditThread.updatedAt : undefined
  )

  let progress = $derived.by(() => {
    if (running) {
      return {
        label: 'Independent audit in progress',
        description:
          'The auditor is judging the thread work against its transcript and verifying it in the repository.',
        tone: 'text-info'
      }
    }
    if (auditFailed) {
      return {
        label: 'Audit failed',
        description:
          auditThread?.lastError?.split('\n', 1)[0]?.trim() ||
          'The auditor stopped before delivering a report. Resume to continue from where it stopped.',
        tone: 'text-danger'
      }
    }
    if (auditStopped) {
      return {
        label: 'Audit stopped',
        description:
          'The auditor was stopped before delivering a report. Run the audit again when you are ready; it resumes the same auditor session from where it stopped.',
        tone: 'text-warning'
      }
    }
    if (reportAvailable && partialReport) {
      return {
        label: 'Report ready, evidence incomplete',
        description:
          'The auditor generated a report, but some verification facts could not be matched to executed commands in its transcript. View it, ask the auditor to validate its facts, or change the model.',
        tone: 'text-warning'
      }
    }
    if (reportAvailable) {
      return {
        label: 'Audit report ready',
        description: 'Read the auditor findings in Spec Studio or run another audit.',
        tone: 'text-success'
      }
    }
    return {
      label: 'Audit coordinator ready',
      description: 'Choose the auditor model and start the independent audit.',
      tone: 'text-muted'
    }
  })

  let promptDialogMode = $state<'edit' | 'new' | null>(null)
  let promptDraft = $state('')
  /** A stop is in flight: the abort has not settled yet, so a second press
   *  must not fire another one. */
  let stopping = $state(false)

  let savedPrompt = $derived(
    auditorSettings.auditorPrompt?.trim() || DEFAULT_INDEPENDENT_AUDIT_PROMPT
  )

  function openPromptDialog(mode: 'edit' | 'new'): void {
    promptDraft = savedPrompt
    promptDialogMode = mode
  }

  function closePromptDialog(): void {
    promptDialogMode = null
  }

  /** undefined means "use the default", so resetting the editor restores the
   *  built-in instructions rather than sending an empty prompt. */
  function normalizedPromptDraft(): string | undefined {
    const trimmed = promptDraft.trim()
    return trimmed === '' || trimmed === DEFAULT_INDEPENDENT_AUDIT_PROMPT.trim()
      ? undefined
      : trimmed
  }

  async function stopAudit(): Promise<void> {
    if (stopping || !onStopAudit) return
    stopping = true
    try {
      await onStopAudit()
    } finally {
      stopping = false
    }
  }

  /** A fresh auditor thread only makes sense once one exists: the first audit is
   *  started by "Run audit", and "New audit" replaces the thread after that,
   *  including one that failed. */
  let canStartFreshAudit = $derived(Boolean(auditThread) || reportAvailable)

  /** Save the edited prompt, and for a new audit close the dialog and let the
   *  run proceed in the background: the audit itself takes minutes, so the
   *  dialog must not hold it open. */
  function confirmPromptDialog(): void {
    const mode = promptDialogMode
    if (!mode) return
    const prompt = normalizedPromptDraft()
    promptDialogMode = null
    onPromptChange?.(prompt)
    if (mode === 'new') void onNewAudit?.(prompt)
  }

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
<div class="independent-audit-panel flex h-full min-h-0 flex-col" aria-label="Audit coordinator">
  <header class="shrink-0 border-b border-border p-4">
    <div class="flex min-w-0 items-center gap-2 text-primary">
      <CioShieldCheck size={15} class="shrink-0" />
      <h2 class="text-xs font-semibold uppercase tracking-wide">Audit coordinator</h2>
    </div>
    <p class="mt-3 text-[0.625rem] font-semibold uppercase tracking-wide text-dimmed">Scope</p>
    <h3 class="mt-1 text-sm font-semibold text-foreground">Independent audit</h3>
    <p class="mt-1 text-xs leading-relaxed text-muted">
      The auditor judges the work from this thread's requests and outputs, then verifies it against
      the repository with read-only checks.
    </p>
    <div class="mt-3 flex gap-2">
      {#if running && onStopAudit}
        <button
          type="button"
          class="flex flex-1 items-center justify-center gap-2 border border-danger/40 bg-danger/10 px-3 py-2 text-xs font-semibold text-danger hover:bg-danger/20 disabled:pointer-events-none disabled:opacity-60"
          disabled={stopping}
          title="Stop the running audit. No report is saved and the auditor is left where it stopped."
          onclick={stopAudit}
        >
          {stopping ? 'Stopping…' : 'Stop audit'}
          <CioStop size={13} />
        </button>
      {/if}
      {#if !running && onOpenAudit}
        <button
          type="button"
          class="flex flex-1 items-center justify-center gap-2 bg-primary px-3 py-2 text-xs font-semibold text-on-primary hover:bg-primary-hover"
          title={partialReport && reportAvailable
            ? 'Ask the auditor to re-run the unvalidated verification facts and update the report'
            : auditFailed
              ? 'Continue the audit from where the auditor stopped, without restarting from scratch'
              : 'Start an independent audit of the current thread work'}
          onclick={onOpenAudit}
        >
          {partialReport && reportAvailable
            ? 'Validate facts'
            : auditFailed
              ? 'Resume audit'
              : 'Run audit'}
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
    {#if canStartFreshAudit && onNewAudit}
      <button
        type="button"
        class="mt-2 flex w-full items-center justify-center gap-2 border border-border bg-elevated px-3 py-2 text-xs font-semibold text-muted hover:bg-overlay hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
        disabled={running}
        title={running
          ? 'Stop the running audit before starting a new one.'
          : 'Delete this auditor thread and start a fresh audit session'}
        onclick={() => openPromptDialog('new')}
      >
        New audit
        <CioUndo size={13} />
      </button>
    {/if}
    {#if !canStartFreshAudit && !running && onPromptChange}
      <button
        type="button"
        class="mt-2 flex w-full items-center justify-center gap-2 border border-border bg-elevated px-3 py-2 text-xs font-semibold text-muted hover:bg-overlay hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
        title="Edit the instructions sent to the auditor before the first audit"
        onclick={() => openPromptDialog('edit')}
      >
        Edit auditor's prompt
        <CioFilePen size={13} />
      </button>
    {/if}
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto">
    <section class="border-b border-border p-4" aria-label="Independent audit progress">
      <div class="flex items-baseline justify-between gap-2">
        <p class="text-[0.625rem] font-semibold uppercase tracking-wide text-dimmed">
          Current state
        </p>
        <CoordinatorRunTimer
          startedAt={runStartedAt}
          endedAt={runEndedAt}
          live={runLive}
          label="Total run time of this audit"
        />
      </div>
      <div class="mt-2 flex items-start gap-2">
        <span class="mt-1.5 h-2 w-2 shrink-0 bg-current {progress.tone}" aria-hidden="true"></span>
        <div class="min-w-0">
          <p class="text-xs font-semibold {progress.tone}">{progress.label}</p>
          <p class="mt-1 text-xs leading-relaxed text-muted">{progress.description}</p>
        </div>
      </div>
    </section>

    <section class="border-b border-border p-4" aria-label="Independent auditor model">
      <div class="flex items-start gap-3">
        <div class="bg-primary/10 p-2 text-primary">
          <CioFind size={16} />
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
          disabled={running}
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
      {#if running}
        <p class="mt-2 text-[0.625rem] leading-relaxed text-dimmed">
          The auditor model can be changed before the next audit starts.
        </p>
      {/if}
    </section>

    <section class="py-3" aria-label="Independent audit thread">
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
            onDelete={onDeleteThread}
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
        title="Back to the thread that owns this audit"
        aria-label="Back to the thread that owns this audit"
        onclick={onBackToCoordinator}
      >
        <CioArrowLeft size={13} aria-hidden="true" />
        Back to Sr. Engineer
      </button>
    </footer>
  {/if}
</div>

<Modal
  open={promptDialogMode !== null}
  title={promptDialogMode === 'new' ? 'Start a new audit' : "Edit auditor's prompt"}
  size="lg"
  onClose={closePromptDialog}
>
  <div class="space-y-4">
    {#if promptDialogMode === 'new'}
      <p class="text-sm leading-relaxed text-muted">
        This deletes the current auditor thread, including its session and history, and starts a
        fresh independent audit with a new auditor session. The audit report and its version history
        are kept, so the new auditor still verifies rework against the previous report.
      </p>
      <p class="text-xs leading-relaxed text-dimmed">
        Use this when the auditor thread is stuck, keeps failing, or has drifted too far to trust.
      </p>
    {/if}
    <div>
      <label
        class="mb-2 block text-xs font-semibold text-foreground"
        for="independent-auditor-prompt">Auditor prompt</label
      >
      <textarea
        id="independent-auditor-prompt"
        class="min-h-72 w-full resize-y border bg-surface p-3 font-mono text-xs leading-relaxed text-foreground outline-none focus:border-primary"
        bind:value={promptDraft}
        spellcheck="false"></textarea>
      <p class="mt-2 text-[0.625rem] leading-relaxed text-dimmed">
        The thread transcript is appended automatically, along with the rework context when a
        previous report exists. Clear the editor to restore the default prompt.
      </p>
    </div>
  </div>

  {#snippet footer()}
    <button
      type="button"
      class="px-3 py-2 text-sm text-muted transition-colors hover:bg-elevated"
      title={promptDialogMode === 'new'
        ? 'Keep the current auditor thread'
        : 'Discard the prompt changes'}
      onclick={closePromptDialog}
    >
      Cancel
    </button>
    <button
      type="button"
      data-modal-primary
      class="px-4 py-2 text-sm font-medium transition-colors disabled:pointer-events-none disabled:opacity-60 {promptDialogMode ===
      'new'
        ? 'bg-danger text-on-danger hover:bg-danger/90'
        : 'bg-primary text-on-primary hover:bg-primary-hover'}"
      title={promptDialogMode === 'new'
        ? 'Delete the auditor thread and start a fresh audit with this prompt'
        : 'Save this prompt for the auditor'}
      onclick={confirmPromptDialog}
    >
      {promptDialogMode === 'new' ? 'Proceed' : 'Save prompt'}
    </button>
  {/snippet}
</Modal>

<style>
  .independent-audit-panel {
    container-type: inline-size;
  }
</style>
