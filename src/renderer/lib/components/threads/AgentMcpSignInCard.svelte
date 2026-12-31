<script lang="ts">
  import CioEnter from '@pdslng/cio-icon/CioEnter.svelte'
  import CioLogIn from '@pdslng/cio-icon/CioLogIn.svelte'
  import CioPlug from '@pdslng/cio-icon/CioPlug.svelte'
  import { onDestroy } from 'svelte'
  import { createSubscriber } from 'svelte/reactivity'
  import { fly, slide } from 'svelte/transition'
  import DeferredMarkdownView from '../markdown/DeferredMarkdownView.svelte'
  import CardButton from '../shared/CardButton.svelte'
  import CardCloseButton from '../shared/CardCloseButton.svelte'
  import CardFoot from '../shared/CardFoot.svelte'
  import CardHead from '../shared/CardHead.svelte'
  import { cardFrameClass } from '../shared/card-frame'
  import { dismissSlide, foldSlide, rowArrive } from '../shared/card-motion'
  import { formatRemaining } from '../shared/card-timer'
  import RichMarkdownEditor from '../shared/RichMarkdownEditor.svelte'
  import VoiceInputButton from '../speech/VoiceInputButton.svelte'
  import { McpOAuthController } from '../settings/utility-editor-modal-mcp-oauth.svelte'
  import type { SpeechScope } from '../../../../lib/speech/types'
  import { openInBrowser } from '$lib/open-in-browser'
  import { faviconState } from '$lib/stores/favicons.svelte'
  import { isMcpOAuthRegistrationRefusal, mcpOAuthRedirectUri } from '$shared/mcp-oauth'
  import { MCP_SIGN_IN_COMPLETED_ANSWER } from '$shared/mcp-sign-in'
  import type { PendingAgentQuestionRequest } from '$shared/types'

  interface Props {
    request: PendingAgentQuestionRequest
    /** Tells the main process the sign-in finished, which settles the waiting tool call. */
    onSubmit: (requestId: string, answer: string) => Promise<void>
    /** Declines the sign-in, so the agent continues without this server. */
    onDismiss: (requestId: string) => Promise<void>
    /** Holds the countdown while the browser flow runs; the user is elsewhere. */
    onPause?: (requestId: string, questionIndex: number) => Promise<void>
    scope: SpeechScope
  }

  let { request, onSubmit, onDismiss, onPause, scope }: Props = $props()

  // The parent keys this component by request id, so the target below belongs to
  // one authoritative pending request for the lifetime of the component.
  // svelte-ignore state_referenced_locally
  const target = request.questions[0]?.mcpSignIn
  const iconHost = target?.iconHost
  // A server's own icon is the fastest way to recognise it, and it is resolved
  // through main because the renderer may not load remote images. Asked for once,
  // for the one host this card is about; a server without an icon simply has none.
  if (iconHost) faviconState.ensureResolved([`https://${iconHost}`])

  let working = $state(false)
  let actionError = $state('')
  let folded = $state(false)
  /** The request is settled; the card is on its way out and takes no more clicks. */
  let settling = $state(false)
  /** The browser flow is starting, as opposed to a decline or alternative settling. */
  let browserFlowStarting = $state(false)
  let showingAlternative = $state(false)
  let alternative = $state('')
  let alternativeEditor = $state<RichMarkdownEditor>()
  /** The server refused automatic client registration, so its client fields are shown. */
  let registrationBlocked = $state(false)
  const redirectUri = mcpOAuthRedirectUri()

  // The sign-in runs through the same controller the Utilities page uses, so
  // there is one authorization path in the app and one grant behind it.
  const oauth = new McpOAuthController({
    utility: () => null,
    onChanged: () => undefined,
    // A grant that exists is the answer this card was asking for, no matter which
    // surface produced it: the Utilities modal, a previous click, or a flow this
    // renderer only saw the end of. Settling here is what keeps an already
    // authorized server from leaving a sign-in prompt up, which is also what made
    // a second click ask for a flow that was no longer needed.
    onConnected: (status) => {
      if (status.state === 'connected') void settleAsSignedIn()
    }
  })
  // The controller holds the server it is authorizing, so it is told which one the
  // moment the card appears: signing in is a single click and must not depend on a
  // later read having landed first. Once the grant is read and still missing, the
  // flow is prepared silently so the Sign in button already carries a real link
  // for the user to open in whichever browser they choose.
  if (target) {
    void oauth.load(target.utilityId).then(() => {
      if (!settling && oauth.status?.state !== 'connected') void oauth.prepare()
    })
  }
  onDestroy(() => oauth.dispose())

  let iconUrl = $derived(iconHost ? faviconState.faviconFor(`https://${iconHost}`) : null)
  // The prompt and the explanation are the question's own body, so the card reads
  // exactly what the main process asked and nothing is retyped here.
  let prompt = $derived(request.questions[0]?.prompt ?? 'Sign in')
  let description = $derived(request.questions[0]?.description ?? '')
  let progress = $derived(oauth.progress)
  let failure = $derived(actionError || oauth.error || '')
  // A flow can be running without this card having started it, so the waiting
  // state is the controller's, not this component's own click. Declining or
  // sending an alternative is settled work, never a browser flow. A prepared
  // flow is running in main but has not been opened yet, so the card keeps its
  // choice state and the link menu available until the user clicks Sign in.
  let waiting = $derived(
    browserFlowStarting || (oauth.status?.state === 'authorizing' && !oauth.prepared)
  )
  let canSubmitAlternative = $derived(alternative.trim().length > 0 && !working && !settling)
  const alternativeTargetId = $derived(`mcp-signin-alternative-${request.requestId}`)

  // The request carries its own deadline, so the countdown is the same one the
  // main process runs. Time is an external system, so it is subscribed to rather
  // than tracked in an effect.
  const subscribeToClock = createSubscriber((update) => {
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  })
  // Paused is read from the server's own deadline, exactly like the question
  // card: the main process holds the countdown while the user is active and
  // hands back a fresh window once they stop.
  let timerPaused = $derived(request.expiresAt === undefined)
  let remainingMs = $derived.by(() => {
    if (timerPaused || request.expiresAt === undefined) return null
    subscribeToClock()
    return Math.max(0, request.expiresAt - Date.now())
  })
  let remainingLabel = $derived(remainingMs === null ? 'Paused' : formatRemaining(remainingMs))
  let timerTone = $derived<'default' | 'paused' | 'urgent'>(
    timerPaused ? 'paused' : remainingMs !== null && remainingMs <= 60_000 ? 'urgent' : 'default'
  )
  let timerTitle = $derived(
    timerPaused
      ? 'The countdown is paused while you sign in or write an alternative'
      : 'The card closes when the time runs out; the agent will continue without this server'
  )

  /**
   * Hold the countdown before the browser flow starts: the authorization page,
   * the account chooser and the provider's own redirect all happen outside this
   * app, and a card that expired in the middle would report a decline the user
   * never made. Best-effort, exactly like the secret card, so the sign-in always
   * starts.
   */
  let pausedDeadline: number | null = null

  function pauseCountdown(): void {
    const deadline = request.expiresAt
    if (!onPause || working || deadline === undefined || pausedDeadline === deadline) return
    pausedDeadline = deadline
    void onPause(request.requestId, 0).catch(() => {
      if (pausedDeadline === deadline) pausedDeadline = null
    })
  }

  function alternativeSpeechTarget() {
    return alternativeEditor?.speechEditorTarget(alternativeTargetId) ?? null
  }

  function showAlternative(): void {
    if (working || settling || waiting) return
    pauseCountdown()
    showingAlternative = true
  }

  /**
   * Settle the card with the user's own instruction instead of a sign-in.
   *
   * The instruction is the answer the waiting tool call carries back to the
   * agent, exactly like every other alternative, and this server stays
   * unauthorized for the rest of the turn.
   */
  async function submitAlternative(): Promise<void> {
    const instruction = alternative.trim()
    if (!instruction || working || settling) return
    pauseCountdown()
    oauth.cancelPrepared()
    working = true
    actionError = ''
    try {
      await onSubmit(request.requestId, instruction)
    } catch (error) {
      working = false
      actionError =
        error instanceof Error ? error.message : 'The alternative instruction could not be sent.'
    }
  }

  /**
   * Sign in through the shared OAuth flow and report the result.
   *
   * The authorization page opens in whichever browser the user's link routing
   * says (`openSignInPage`), the grant lands in the encrypted vault, and only a
   * grant the server actually accepted settles the waiting tool call. Anything
   * else leaves the card up with the reason, so the user can retry or decline.
   */
  async function signIn(): Promise<void> {
    if (waiting || working || !target) return
    pauseCountdown()
    browserFlowStarting = true
    working = true
    actionError = ''
    try {
      // A flow another surface already started is joined, not duplicated, so this
      // resolves with the same grant and settles through `onConnected`.
      await oauth.authorize()
      if (settling) {
        browserFlowStarting = false
        return
      }
      const signInError =
        oauth.error ?? 'The sign-in did not finish. Try again, or continue without this server.'
      if (isMcpOAuthRegistrationRefusal(signInError)) registrationBlocked = true
      actionError = signInError
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The sign-in could not be completed.'
      if (isMcpOAuthRegistrationRefusal(message)) registrationBlocked = true
      actionError = message
    }
    browserFlowStarting = false
    working = false
  }

  /**
   * Report the grant that exists as this card's answer, exactly once.
   *
   * The waiting tool call retries the server with that grant, so a card whose
   * server is already signed in has nothing left to ask.
   */
  async function settleAsSignedIn(): Promise<void> {
    if (settling) return
    settling = true
    working = true
    actionError = ''
    try {
      await onSubmit(request.requestId, MCP_SIGN_IN_COMPLETED_ANSWER)
    } catch (error) {
      settling = false
      working = false
      actionError = error instanceof Error ? error.message : 'The sign-in could not be reported.'
    }
  }

  /** Stop a running browser flow; the card stays up for another attempt. */
  async function cancelSignIn(): Promise<void> {
    if (!waiting) return
    await oauth.cancel()
    browserFlowStarting = false
    working = false
  }

  /**
   * Re-open the authorization page of the flow that is already running.
   *
   * While the card waits, the sign-in button keeps the page as its address and
   * stays clickable: a browser that never opened, or the wrong browser, is one
   * click away from being fixed rather than a flow that has to be restarted.
   */
  function reopenAuthPage(): void {
    const url = oauth.authUrl
    if (!url) return
    void openInBrowser(url)
  }

  /** The sign-in button is the page opener while waiting, and the flow starter before. */
  function startOrReopen(): void {
    if (waiting) {
      reopenAuthPage()
      return
    }
    void signIn()
  }

  /**
   * Open the authorization page again, where the user's link routing says.
   *
   * The anchor exists so the address can be read, copied and handed to another
   * browser; a plain click still follows the app's own link routing instead of
   * navigating this window away from the thread.
   */
  function openAuthPage(event: MouseEvent): void {
    const url = oauth.authUrl
    if (!url) return
    event.preventDefault()
    void openInBrowser(url)
  }

  async function decline(): Promise<void> {
    if (working) return
    oauth.cancelPrepared()
    working = true
    actionError = ''
    try {
      await onDismiss(request.requestId)
    } catch (error) {
      working = false
      actionError = error instanceof Error ? error.message : 'The request could not be discarded.'
    }
  }
</script>

<section
  out:slide={dismissSlide()}
  class={cardFrameClass('replace', 'overflow-hidden')}
  aria-label="MCP server sign-in request"
  data-voice-trigger-root
>
  <!-- The card that takes the composer's place while an MCP server waits for the
     user to authorize it: which server asked, why, and the ways to answer it. -->
  <CardHead
    icon={CioPlug}
    title="MCP authorization"
    chip={{
      text: remainingLabel,
      tone: timerTone,
      title: timerTitle,
      label: timerPaused ? 'The countdown is paused' : `Time remaining: ${remainingLabel}`
    }}
    foldLabel="sign-in request"
    bind:folded
  >
    {#snippet controls()}
      <CardCloseButton
        title="Dismiss this sign-in request"
        disabled={working || waiting || settling}
        onclick={() => void decline()}
      />
    {/snippet}
  </CardHead>

  {#if !folded}
    <div transition:slide={foldSlide()}>
      <div class="space-y-3 p-4">
        <div class="flex items-start gap-2">
          {#if iconUrl}
            <img
              src={iconUrl}
              alt=""
              aria-hidden="true"
              class="mt-0.5 h-5 w-5 shrink-0 object-contain"
            />
          {:else}
            <CioPlug size={16} class="mt-0.5 shrink-0 text-muted" />
          {/if}
          <div class="min-w-0 space-y-0.5">
            <p class="truncate text-sm font-semibold text-foreground" title={target?.name}>
              {target?.name ?? 'MCP server'}
            </p>
            {#if target?.endpoint}
              <p class="truncate font-mono text-xs text-muted" title={target.endpoint}>
                {target.endpoint}
              </p>
            {/if}
          </div>
        </div>

        <div class="space-y-1">
          <p class="text-sm text-foreground">{prompt}</p>
          {#if description}
            <div class="text-xs text-muted">
              <DeferredMarkdownView text={description} class="markdown-body-card" />
            </div>
          {/if}
        </div>

        {#if waiting && progress}
          <p class="text-xs text-muted" aria-live="polite">{progress}</p>
        {/if}

        {#if waiting && oauth.authUrl}
          <!-- The address only exists once the flow has registered this app, so
             it appears here rather than on the button. As a real link it carries
             the app's link menu: Right-click copies it or hands it to any browser,
             which is the escape hatch for a browser that never opened. -->
          <p class="text-xs text-muted">
            Waiting for the browser to finish. If the page did not open, right-click
            <a
              href={oauth.authUrl}
              data-external-url={oauth.authUrl}
              title="Right-click to copy this link, or open it in another browser"
              class="text-foreground underline decoration-dimmed underline-offset-2 hover:decoration-foreground"
              onclick={openAuthPage}>the authorization page</a
            > to copy its link or open it somewhere else.
          </p>
        {/if}

        {#if showingAlternative}
          <div class="space-y-1.5">
            <label class="block text-xs font-medium text-muted" for={alternativeTargetId}>
              Alternative instruction
            </label>
            <div class="flex items-start gap-2">
              <RichMarkdownEditor
                bind:this={alternativeEditor}
                id={alternativeTargetId}
                bind:value={alternative}
                autofocus
                disabled={working}
                placeholder="Describe what the agent should do instead of signing in…"
                onValueChange={pauseCountdown}
                class="w-full resize-y border bg-elevated px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-dimmed focus:border-primary disabled:opacity-50"
                containerClass="min-w-0 flex-1"
                ariaLabel="Alternative instruction"
                onSubmit={() => void submitAlternative()}
              />
              <VoiceInputButton
                targetId={alternativeTargetId}
                getTarget={alternativeSpeechTarget}
                {scope}
                disabled={working}
              />
            </div>
            <p class="text-xs text-dimmed">
              The sign-in will be skipped and this instruction will steer the current run without
              this server.
            </p>
          </div>
        {/if}

        {#if failure}
          <p
            class="bg-danger/10 px-3 py-2 text-xs text-danger"
            role="alert"
            transition:fly={rowArrive()}
          >
            {failure}
          </p>
        {/if}

        {#if registrationBlocked}
          <div class="space-y-2 border bg-surface p-3">
            <p class="text-xs font-semibold text-foreground">Use your own OAuth client</p>
            <p class="text-xs text-muted">
              This server declined automatic client registration. Add the redirect URI below to an
              OAuth client you create with the server, enter its client ID, and sign in again.
            </p>
            <div class="grid gap-3 sm:grid-cols-2">
              <label class="space-y-1 text-xs font-medium text-muted">
                <span>Client ID</span>
                <input
                  class="h-8 w-full border bg-elevated px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary disabled:opacity-50"
                  autocomplete="off"
                  spellcheck="false"
                  disabled={working}
                  bind:value={oauth.clientId}
                />
              </label>
              <label class="space-y-1 text-xs font-medium text-muted">
                <span>Client secret</span>
                <input
                  class="h-8 w-full border bg-elevated px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary disabled:opacity-50"
                  type="password"
                  autocomplete="off"
                  placeholder="Only if the server issued one"
                  disabled={working}
                  bind:value={oauth.clientSecret}
                />
              </label>
            </div>
            <label class="block space-y-1 text-xs font-medium text-muted">
              <span>Redirect URI</span>
              <input
                class="h-8 w-full border bg-elevated px-2.5 font-mono text-xs text-foreground outline-none focus:border-primary"
                readonly
                value={redirectUri}
                title="Register this redirect URI with your OAuth client"
                onfocus={(event) => event.currentTarget.select()}
              />
            </label>
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <CardFoot>
    {#snippet left()}
      {#if waiting}
        <!-- Stopping the flow is the falsy action, so it sits where every card's
             falsy action sits. Declining while the browser is open is the same
             decision one step later, so it is not offered beside it. -->
        <CardButton
          label="Cancel"
          title="Stop waiting for the browser and keep this server unauthorized"
          variant="secondary"
          disabled={working && !browserFlowStarting}
          onclick={() => void cancelSignIn()}
        />
      {:else}
        <CardButton
          label="Not now"
          title="Continue without this server and skip the sign-in"
          variant="ghost"
          disabled={working || settling}
          onclick={() => void decline()}
        />
      {/if}
    {/snippet}
    {#snippet right()}
      {#if showingAlternative}
        <CardButton
          label="Cancel"
          title="Go back to the sign-in choices"
          variant="secondary"
          disabled={working}
          onclick={() => (showingAlternative = false)}
        />
        <CardButton
          label="Send alternative"
          title="Skip the sign-in and steer the current run with this instruction"
          icon={CioEnter}
          variant="primary"
          disabled={!canSubmitAlternative}
          onclick={() => void submitAlternative()}
        />
      {:else}
        {#if !waiting}
          <CardButton
            label="Provide alternative"
            title="Provide an alternative instead"
            variant="secondary"
            disabled={working || settling}
            onclick={showAlternative}
          />
        {/if}
        <CardButton
          label={waiting ? 'Waiting for browser…' : 'Sign in'}
          title={waiting
            ? 'Waiting for the browser. Right-click to copy the sign-in link, or open it in another browser'
            : oauth.authUrl
              ? 'Open the authorization page and sign this server in. Right-click to copy the sign-in link, or open it in another browser'
              : 'Open the authorization page and sign this server in'}
          icon={CioLogIn}
          variant="primary"
          loading={waiting}
          disabled={settling || (working && !browserFlowStarting)}
          externalUrl={oauth.authUrl ?? undefined}
          onclick={startOrReopen}
        />
      {/if}
    {/snippet}
  </CardFoot>
</section>
