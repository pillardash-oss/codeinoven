<script lang="ts">
  import CioCheck from '@pdslng/cio-icon/CioCheck.svelte'
  import CioCheckCheck from '@pdslng/cio-icon/CioCheckCheck.svelte'
  import CioEnter from '@pdslng/cio-icon/CioEnter.svelte'
  import CioShieldAlert from '@pdslng/cio-icon/CioShieldAlert.svelte'
  import { slide } from 'svelte/transition'
  import { createSubscriber } from 'svelte/reactivity'
  import CardButton from '../shared/CardButton.svelte'
  import CardFoot from '../shared/CardFoot.svelte'
  import CardHead from '../shared/CardHead.svelte'
  import CardTag from '../shared/CardTag.svelte'
  import { cardFrameClass } from '../shared/card-frame'
  import { dismissSlide, foldSlide } from '../shared/card-motion'
  import { formatRemaining } from '../shared/card-timer'
  import RichMarkdownEditor from '../shared/RichMarkdownEditor.svelte'
  import DeferredMarkdownView from '../markdown/DeferredMarkdownView.svelte'
  import VoiceInputButton from '../speech/VoiceInputButton.svelte'
  import AgentCardChatActions from './AgentCardChatActions.svelte'
  import type { SpeechScope } from '../../../../lib/speech/types'
  import type { PermissionRequest } from '$shared/types'

  interface Props {
    request: PermissionRequest
    onAllowOnce: (requestId: string) => Promise<void>
    onAllowAlways: (requestId: string) => Promise<void>
    onReject: (requestId: string) => Promise<void>
    onAlternative: (requestId: string, alternative: string) => Promise<void>
    scope: SpeechScope
    /** Opens the explain side chat for this permission request. */
    onExplain?: (requestId: string, request: PermissionRequest) => void
    /** Opens a quick chat for this permission request. */
    onQuickChat?: (requestId: string, request: PermissionRequest) => void
  }

  let {
    request,
    onAllowOnce,
    onAllowAlways,
    onReject,
    onAlternative,
    scope,
    onExplain,
    onQuickChat
  }: Props = $props()

  let folded = $state(false)
  let showingAlternative = $state(false)
  let alternative = $state('')
  let working = $state(false)
  let actionError = $state('')
  let alternativeEditor = $state<RichMarkdownEditor>()
  const alternativeSpeechTargetId = $derived(`permission-alternative-${request.id}`)

  let metadataEntries = $derived(
    Object.entries(request.metadata).filter(
      ([key]) => key !== 'matchedPatterns' && key !== 'justification'
    )
  )
  // A permission whose name is an implementation word still has to read as what
  // the user is being asked. Anything unlisted keeps the name the harness sent.
  const PERMISSION_LABELS: Record<string, string> = {
    'browser-upload': 'Upload files to a site'
  }
  let permissionLabel = $derived(PERMISSION_LABELS[request.permission] ?? request.permission)
  // The agent states why it needs a protected file before this card appears, so
  // the decision carries its argument instead of a bare path.
  let justification = $derived(
    typeof request.metadata['justification'] === 'string' ? request.metadata['justification'] : ''
  )
  // The gate reports which block-list entries caught the call, so the card
  // answers why a path is protected instead of only naming it.
  let matchedPatterns = $derived.by((): string[] => {
    const value = request.metadata['matchedPatterns']
    if (!Array.isArray(value)) return []
    return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  })
  let canSubmitAlternative = $derived(alternative.trim().length > 0 && !working)
  // The main process refuses a permanent grant for a critical permission, so the
  // card must not offer one: leaving it clickable only fails after the click.
  let permanentGrantBlocked = $derived(request.policy?.risk === 'critical')
  // The deadline is the main process's own timer, delivered on the request: it
  // is held while the user is active anywhere in the app, so an absent deadline
  // is the hold, not a stopped clock. Time is an external system, so the
  // countdown subscribes to it instead of tracking it in an effect, and the
  // interval only runs while the timer is live.
  let timerPaused = $derived(request.expiresAt === undefined)
  const subscribeToClock = createSubscriber((update) => {
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  })
  let remainingMs = $derived.by(() => {
    const deadline = request.expiresAt
    if (deadline === undefined) return null
    subscribeToClock()
    return Math.max(0, deadline - Date.now())
  })
  let remainingLabel = $derived(remainingMs === null ? 'Paused' : formatRemaining(remainingMs))
  // The chip only claims urgency while the clock is actually running and the
  // window is nearly gone; a paused timer is a state, not a warning.
  let timerTone = $derived<'default' | 'paused' | 'urgent'>(
    timerPaused ? 'paused' : remainingMs !== null && remainingMs <= 60_000 ? 'urgent' : 'default'
  )
  let timerTitle = $derived(
    timerPaused
      ? 'The countdown is paused while you work in the app'
      : 'The request is automatically rejected when the time runs out'
  )

  function alternativeSpeechTarget() {
    return alternativeEditor?.speechEditorTarget(alternativeSpeechTargetId) ?? null
  }

  function riskTone(
    risk: NonNullable<PermissionRequest['policy']>['risk']
  ): 'ok' | 'info' | 'warn' | 'err' {
    if (risk === 'critical') return 'err'
    if (risk === 'high') return 'warn'
    if (risk === 'medium') return 'info'
    return 'ok'
  }

  function formatMetadata(value: unknown): string {
    if (typeof value === 'string') return value
    if (value === undefined) return 'undefined'
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return String(value)
    }
  }

  function showAlternative(): void {
    showingAlternative = true
  }

  function openPermissionChat(
    onOpen: ((requestId: string, request: PermissionRequest) => void) | undefined
  ): void {
    if (working || !onOpen) return
    onOpen(request.id, request)
  }

  async function allowOnce(): Promise<void> {
    if (working) return
    await runAction(() => onAllowOnce(request.id), 'The permission could not be allowed once.')
  }

  async function allowAlways(): Promise<void> {
    if (working) return
    await runAction(() => onAllowAlways(request.id), 'The permission could not be allowed always.')
  }

  async function reject(): Promise<void> {
    if (working) return
    await runAction(() => onReject(request.id), 'The permission could not be rejected.')
  }

  async function submitAlternative(): Promise<void> {
    const instruction = alternative.trim()
    if (!instruction || working) return
    await runAction(
      () => onAlternative(request.id, instruction),
      'The alternative instruction could not be sent.'
    )
  }

  async function runAction(action: () => Promise<void>, fallback: string): Promise<void> {
    working = true
    actionError = ''
    try {
      await action()
    } catch (error) {
      working = false
      actionError = error instanceof Error ? error.message : fallback
    }
  }
</script>

<section
  out:slide={dismissSlide()}
  class={cardFrameClass('replace', 'overflow-hidden')}
  aria-label="Permission requested"
  data-voice-trigger-root
>
  <!-- The card that takes the composer's place while the agent waits for a
     decision: what it wants to do, the risk it carries, and the three answers. -->
  <CardHead
    icon={CioShieldAlert}
    title="Permission requested"
    chip={{
      text: remainingLabel,
      tone: timerTone,
      title: timerTitle,
      label: timerPaused ? 'The countdown is paused' : `Time remaining: ${remainingLabel}`
    }}
    foldLabel="permission request"
    bind:folded
  >
    {#snippet actions()}
      <AgentCardChatActions
        onExplain={onExplain ? () => openPermissionChat(onExplain) : undefined}
        onQuickChat={onQuickChat ? () => openPermissionChat(onQuickChat) : undefined}
        subject="permission request"
        disabled={working}
      />
    {/snippet}
    {#snippet meta()}
      {#if request.policy}
        <CardTag text={request.policy.risk} tone={riskTone(request.policy.risk)} />
      {/if}
      <!-- Folded, the header carries what is being asked for, like the task card. -->
      {#if folded}
        <span class="min-w-0 truncate text-[0.6875rem] text-muted">{permissionLabel}</span>
      {/if}
    {/snippet}
  </CardHead>

  {#if !folded}
    <div transition:slide={foldSlide()}>
      <div class="max-h-80 space-y-4 overflow-y-auto p-4">
        <div>
          <p class="text-sm font-semibold text-foreground">{permissionLabel}</p>
          {#if request.policy}
            <div class="mt-1 text-xs leading-relaxed text-muted">
              <DeferredMarkdownView text={request.policy.reason} class="markdown-body-card" />
            </div>
          {/if}
        </div>

        {#if justification}
          <div>
            <p class="mb-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-dimmed">
              Why the agent needs it
            </p>
            <p class="bg-elevated px-2.5 py-1.5 text-xs leading-relaxed text-foreground">
              {justification}
            </p>
          </div>
        {/if}

        {#if request.patterns.length > 0}
          <div>
            <p class="mb-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-dimmed">
              Requested resources
            </p>
            <div class="space-y-1">
              {#each request.patterns as pattern, index (`${pattern}-${index}`)}
                <p
                  class="break-all bg-elevated px-2.5 py-1.5 font-mono text-[0.6875rem] text-foreground"
                >
                  {pattern}
                </p>
              {/each}
            </div>
          </div>
        {/if}

        {#if matchedPatterns.length > 0}
          <div>
            <p class="mb-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-dimmed">
              Blocked by
            </p>
            <div class="flex flex-wrap gap-1.5">
              {#each matchedPatterns as pattern (pattern)}
                <code
                  class="break-all bg-elevated px-2 py-1 font-mono text-[0.6875rem] text-foreground"
                  >{pattern}</code
                >
              {/each}
            </div>
          </div>
        {/if}

        {#if request.policy && request.policy.scopedPaths.length > 0}
          <div>
            <p class="mb-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-dimmed">
              Resolved scope
            </p>
            <div class="space-y-1">
              {#each request.policy.scopedPaths as path, index (`${path}-${index}`)}
                <p class="break-all font-mono text-[0.6875rem] text-muted">{path}</p>
              {/each}
            </div>
          </div>
        {/if}

        {#if metadataEntries.length > 0}
          <div>
            <p class="mb-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-dimmed">
              Request details
            </p>
            <dl class="space-y-2">
              {#each metadataEntries as [key, value] (key)}
                <div class="grid gap-1">
                  <dt class="text-[0.6875rem] font-semibold text-muted">{key}</dt>
                  <dd
                    class="whitespace-pre-wrap break-all bg-elevated px-2.5 py-1.5 font-mono text-[0.6875rem] text-foreground"
                  >
                    {formatMetadata(value)}
                  </dd>
                </div>
              {/each}
            </dl>
          </div>
        {/if}

        {#if showingAlternative}
          <div>
            <label for={alternativeSpeechTargetId} class="text-xs font-semibold text-foreground">
              Alternative instruction
            </label>
            <div class="mt-1.5 flex items-start gap-2">
              <RichMarkdownEditor
                bind:this={alternativeEditor}
                id={alternativeSpeechTargetId}
                bind:value={alternative}
                autofocus
                disabled={working}
                placeholder="Describe what the agent should do instead…"
                class="w-full resize-y  border bg-app px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-dimmed focus:border-primary disabled:opacity-50"
                containerClass="min-w-0 flex-1"
                ariaLabel="Alternative instruction"
                onSubmit={() => void submitAlternative()}
              />
              <VoiceInputButton
                targetId={alternativeSpeechTargetId}
                getTarget={alternativeSpeechTarget}
                {scope}
                disabled={working}
              />
            </div>
            <p class="mt-1 text-[0.6875rem] text-dimmed">
              The requested action will be rejected and this instruction will steer the current run.
            </p>
          </div>
        {/if}

        {#if actionError}
          <p class="text-xs text-danger" role="alert">{actionError}</p>
        {/if}
      </div>

      <!-- Reject and the alternative are the answers that refuse or redirect the
         request, so they sit together on the falsy side; the two grants sit on
         the truthy side, least privilege last-to-first as the primary slot.
         Splitting them this way keeps the row short enough that no button is
         ever squeezed over another. -->
      <CardFoot>
        {#snippet left()}
          <CardButton
            label="Reject"
            title="Reject this permission"
            variant="ghost-danger"
            disabled={working}
            onclick={() => void reject()}
          />
          {#if !showingAlternative}
            <CardButton
              label="Provide alternative"
              title="Provide an alternative instead"
              variant="ghost"
              disabled={working}
              onclick={showAlternative}
            />
          {/if}
        {/snippet}
        {#snippet right()}
          {#if showingAlternative}
            <CardButton
              label="Cancel"
              title="Go back to the permission choices"
              variant="secondary"
              disabled={working}
              onclick={() => (showingAlternative = false)}
            />
            <CardButton
              label="Send alternative"
              title="Reject the request and steer the run with this instruction"
              icon={CioEnter}
              variant="primary"
              disabled={!canSubmitAlternative}
              onclick={() => void submitAlternative()}
            />
          {:else}
            <CardButton
              label="Allow always"
              title={permanentGrantBlocked
                ? 'Critical permissions cannot be allowed permanently; allow this one once'
                : 'Allow this kind of request always'}
              icon={CioCheckCheck}
              variant="secondary"
              disabled={working || permanentGrantBlocked}
              onclick={() => void allowAlways()}
            />
            <CardButton
              label="Allow once"
              title="Allow this request once"
              icon={CioCheck}
              variant="primary"
              disabled={working}
              onclick={() => void allowOnce()}
            />
          {/if}
        {/snippet}
      </CardFoot>
    </div>
  {/if}
</section>
