<script lang="ts">
  import CioCheckCircle from '@pdslng/cio-icon/CioCheckCircle.svelte'
  import CioClose from '@pdslng/cio-icon/CioClose.svelte'
  import CioKey from '@pdslng/cio-icon/CioKey.svelte'
  import CioRefresh from '@pdslng/cio-icon/CioRefresh.svelte'
  import CioSearch from '@pdslng/cio-icon/CioSearch.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import CioUnplug from '@pdslng/cio-icon/CioUnplug.svelte'
  import type {
    HarnessAccount,
    OfferedProvider,
    ProviderAccountAuthEntry,
    ProviderAccountAuthStatus,
    ProviderAccountLoginHandoff,
    ProviderConnectionInfo
  } from '$shared/types'
  import ProviderLoginTerminal from './ProviderLoginTerminal.svelte'
  import ProviderSignInProgress from './ProviderSignInProgress.svelte'
  import Switch from '../ui/Switch.svelte'
  import type { ProviderSignInController } from './provider-sign-in.svelte'
  import { shellCommand, stateLabel, type ConnectStep } from './add-provider-modal-helpers'
  import AddProviderConnectAction from './AddProviderConnectAction.svelte'

  interface Props {
    harness: ProviderConnectionInfo
    step: ConnectStep
    authStatus: ProviderAccountAuthStatus | null
    checkingAuth: boolean
    actionError: string
    actionWarning: string
    notice: string
    /**
     * Progress the user has to act on but which is not a result, such as the
     * agent opening its browser to sign in. Rendered neutrally so it is never
     * mistaken for the confirmation that follows it.
     */
    info: string
    authenticatedProvider: { id: string; name: string } | null
    accountLabel: string
    loginHandoff: ProviderAccountLoginHandoff | null
    terminalId: string
    search: string
    offered: OfferedProvider[]
    offeredLoading: boolean
    offeredError: string
    filteredOffered: OfferedProvider[]
    selectedProvider: OfferedProvider | null
    apiKey: string
    apiKeyEntry: boolean
    pickerLogin: boolean
    canSignIn: boolean
    storingKey: boolean
    oauthLoginId: string | null
    /** Provider ids the harness currently hides from its own model picker. */
    hiddenIds: string[]
    /** Whether this harness exposes a config-file mechanism to hide providers. */
    supportsHide: boolean
    togglingHide: boolean
    oauth: ProviderSignInController
    accountForConnected: (connected: ProviderAccountAuthEntry) => HarnessAccount | undefined
    onOpenPicker: () => void
    onCheckAuth: () => void
    onSaveAuthenticatedAccount: () => void
    onBackToList: () => void
    onConnectWithKey: () => void
    onStartConnect: (provider: OfferedProvider | null) => void
    onLoginExit: (exitCode: number, output: string) => void
    onRequestDisconnect: (account: HarnessAccount | null) => void
    onToggleHidden: (providerId: string, hidden: boolean) => void
  }

  let {
    harness,
    step,
    authStatus,
    checkingAuth,
    actionError,
    actionWarning,
    notice,
    info,
    authenticatedProvider,
    accountLabel = $bindable(),
    loginHandoff,
    terminalId,
    search = $bindable(),
    offered,
    offeredLoading,
    offeredError,
    filteredOffered,
    selectedProvider = $bindable(),
    apiKey = $bindable(),
    apiKeyEntry,
    pickerLogin,
    canSignIn,
    storingKey,
    oauthLoginId,
    hiddenIds,
    supportsHide,
    togglingHide,
    oauth,
    accountForConnected,
    onOpenPicker,
    onCheckAuth,
    onSaveAuthenticatedAccount,
    onBackToList,
    onConnectWithKey,
    onStartConnect,
    onLoginExit,
    onRequestDisconnect,
    onToggleHidden
  }: Props = $props()

  const selectedProviderIsOauth = $derived(selectedProvider?.oauth === true)

  /**
   * Whether this harness already holds a provider. The connect action lives in
   * the empty state until it does, so the screen never shows the same button
   * twice and the body carries the call to action while there is nothing else
   * to look at.
   */
  const hasConnectedProviders = $derived(
    (authStatus?.accounts ?? []).some((account) => account.active !== false)
  )

  /**
   * Hiding is a provider-level action, so the toggle renders once per provider
   * even when V2 holds several connections (accounts) for it.
   */
  let hideableAccountIds = $derived.by(() => {
    const seen: Record<string, true> = {}
    const firstForProvider: string[] = []
    for (const account of authStatus?.accounts ?? []) {
      if (account.active === false || seen[account.providerId]) continue
      seen[account.providerId] = true
      firstForProvider.push(account.id)
    }
    return firstForProvider
  })
</script>

<div class={step === 'picking' ? 'flex h-full min-h-0 flex-col gap-3' : 'space-y-4'}>
  {#if step === 'idle'}
    <div class="flex items-center justify-between gap-3 border bg-surface px-3 py-2.5">
      <div class="flex min-w-0 items-center gap-2">
        {#if authStatus?.state === 'authenticated'}
          <CioCheckCircle size={15} class="shrink-0 text-success" />
        {:else}
          <CioKey size={15} class="shrink-0 text-dimmed" />
        {/if}
        <p class="truncate text-xs font-medium">{stateLabel(authStatus)}</p>
      </div>
      <button
        class="flex h-7 items-center gap-1 border bg-elevated px-2 text-[0.6875rem] font-medium hover:bg-overlay disabled:opacity-50"
        title="Re-check {harness.name} sign-in status"
        disabled={checkingAuth}
        onclick={onCheckAuth}
      >
        <CioRefresh size={11} class={checkingAuth ? 'animate-spin' : ''} />
        Check
      </button>
    </div>
    {#if authStatus?.accounts.length}
      <div class="overflow-hidden border bg-surface">
        <div
          class="border-b bg-elevated px-3 py-2 text-[0.625rem] font-medium uppercase tracking-wide text-dimmed"
        >
          Connected providers
        </div>
        {#each authStatus.accounts.filter((account) => account.active !== false) as connected (connected.id)}
          <div class="flex items-center gap-3 border-b px-3 py-2.5 last:border-b-0">
            <CioCheckCircle size={14} class="shrink-0 text-success" />
            <div class="min-w-0 flex-1">
              <p class="flex items-center gap-1.5 truncate text-xs font-medium text-foreground">
                <span
                  class="truncate"
                  title={accountForConnected(connected)?.label || connected.label}
                  >{accountForConnected(connected)?.label || connected.label}</span
                >
                {#if hiddenIds.includes(connected.providerId)}
                  <span
                    class="shrink-0 border border-border bg-raised px-1.5 py-0.5 text-[0.625rem] font-medium text-dimmed"
                    title="Hidden from the {harness.name} model picker by its own config"
                  >
                    Hidden
                  </span>
                {/if}
              </p>
              <p class="truncate font-mono text-[0.625rem] text-dimmed">
                {connected.providerId}{#if connected.method}
                  · {connected.method}{/if}
              </p>
            </div>
            {#if supportsHide && hideableAccountIds.includes(connected.id)}
              <Switch
                checked={hiddenIds.includes(connected.providerId)}
                disabled={togglingHide}
                label="Hide"
                title="Hide {connected.providerId} from the {harness.name} model picker using its own config"
                aria-label="Hide {connected.providerId} from the {harness.name} model picker"
                onchange={() =>
                  onToggleHidden(connected.providerId, !hiddenIds.includes(connected.providerId))}
              />
            {/if}
            {#if accountForConnected(connected)}
              <button
                type="button"
                class="flex h-7 items-center gap-1 px-2 text-[0.6875rem] font-medium text-dimmed transition-colors hover:bg-danger/10 hover:text-danger"
                title={`Disconnect ${accountForConnected(connected)?.label || connected.label}`}
                onclick={() => onRequestDisconnect(accountForConnected(connected) ?? null)}
              >
                <CioUnplug size={11} /> Disconnect
              </button>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  {/if}

  {#if actionError}
    <p class="border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger" role="alert">
      {actionError}
    </p>
  {/if}

  {#if actionWarning}
    <p class="border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning" role="alert">
      {actionWarning}
    </p>
  {/if}
  {#if info}
    <p class="border bg-surface px-3 py-2 text-xs text-muted" role="status">
      {info}
    </p>
  {/if}
  {#if notice}
    <p class="border border-success/30 bg-success/10 px-3 py-2 text-xs text-success" role="status">
      {notice}
    </p>
  {/if}

  {#if step === 'labeling' && authenticatedProvider}
    <div class="space-y-3 border bg-surface p-4">
      <div class="flex items-start gap-2">
        <CioCheckCircle size={16} class="mt-0.5 shrink-0 text-success" />
        <div>
          <p class="text-sm font-medium text-foreground">
            Label your newly logged in {authenticatedProvider.name} account
          </p>
          <p class="mt-0.5 text-xs text-muted">
            Leave the label blank to use {authenticatedProvider.name}-N automatically.
          </p>
        </div>
      </div>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        class="h-9 w-full border bg-elevated px-3 text-sm outline-none focus:border-primary"
        placeholder={`${authenticatedProvider.name}-N`}
        maxlength="80"
        autocomplete="off"
        bind:value={accountLabel}
        autofocus
        onkeydown={(event: KeyboardEvent) => {
          if (event.key === 'Enter') onSaveAuthenticatedAccount()
        }}
      />
    </div>
  {:else if step === 'running' && loginHandoff}
    <div class="space-y-2">
      <div class="h-60 overflow-hidden border bg-app">
        <ProviderLoginTerminal
          {terminalId}
          command={loginHandoff.command}
          args={loginHandoff.args}
          environment={loginHandoff.environment}
          startingLabel="Starting sign-in…"
          onExit={(exitCode, output) => onLoginExit(exitCode, output)}
        />
      </div>
      <p class="font-mono text-[0.625rem] text-dimmed">
        $ {shellCommand(loginHandoff)}
      </p>
    </div>
  {:else if step === 'verifying'}
    <div
      class="flex h-60 flex-col items-center justify-center gap-3 border bg-surface"
      role="status"
      aria-live="polite"
    >
      <CioSpinner size={18} class="animate-spin text-dimmed" />
      <p class="text-xs font-medium text-foreground">Finishing sign-in…</p>
      <p class="text-[0.6875rem] text-dimmed">Reading the new credential into this account.</p>
    </div>
  {:else if step === 'picking'}
    <div class="flex min-h-0 flex-1 flex-col gap-2">
      <div class="flex items-center justify-between gap-2">
        <p class="text-[0.6875rem] font-medium text-dimmed">Providers {harness.name} offers</p>
        <button
          class="flex h-7 items-center gap-1 border bg-elevated px-2 text-[0.6875rem] font-medium hover:bg-overlay"
          type="button"
          onclick={onBackToList}
        >
          <CioClose size={11} /> Back
        </button>
      </div>
      <div class="relative">
        <CioSearch
          size={13}
          class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-dimmed"
        />
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="h-9 w-full border bg-elevated pl-8 pr-3 text-sm outline-none focus:border-primary"
          placeholder="Search providers"
          autocomplete="off"
          spellcheck="false"
          bind:value={search}
          autofocus
        />
      </div>

      {#if offeredLoading && offered.length === 0}
        <div class="flex h-24 items-center justify-center">
          <CioSpinner size={17} class="animate-spin text-dimmed" />
        </div>
      {:else if offeredError}
        <p class="border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger" role="alert">
          {offeredError}
        </p>
      {:else if filteredOffered.length === 0}
        <div class="border border-dashed p-4 text-center">
          <p class="text-xs text-muted">
            {offered.length === 0
              ? 'No connectable providers were found for this harness.'
              : 'No providers match your search.'}
          </p>
        </div>
      {:else}
        <div class="grid min-h-0 flex-1 grid-cols-2 content-start gap-2 overflow-y-auto pr-0.5">
          {#each filteredOffered as provider (provider.id)}
            <button
              type="button"
              class="flex items-center justify-between gap-2 border px-3 py-2 text-left transition-colors {selectedProvider?.id ===
              provider.id
                ? 'border-primary bg-primary text-on-primary'
                : 'bg-surface text-foreground hover:bg-overlay'}"
              aria-pressed={selectedProvider?.id === provider.id}
              onclick={() => {
                if (oauth.loginId !== null) void oauth.cancel()
                selectedProvider = provider
              }}
            >
              <span class="min-w-0">
                <span class="block truncate text-xs font-medium">{provider.name}</span>
                <span
                  class="block truncate font-mono text-[0.625rem] {selectedProvider?.id ===
                  provider.id
                    ? 'text-on-primary/70'
                    : 'text-dimmed'}"
                >
                  {provider.id}
                </span>
              </span>
              {#if provider.authenticated}
                <span
                  class="shrink-0 border border-border bg-success/10 px-1.5 py-0.5 text-[0.625rem] font-medium text-success"
                >
                  Connected
                </span>
              {/if}
            </button>
          {/each}
        </div>
      {/if}

      {#snippet apiKeyField(providerName: string)}
        <label
          class="block text-[0.6875rem] font-medium text-foreground"
          for="provider-api-key-input"
        >
          API key for {providerName}
        </label>
        <!-- svelte-ignore a11y_autofocus -->
        <input
          id="provider-api-key-input"
          type="password"
          autocomplete="off"
          spellcheck="false"
          class="h-9 w-full border bg-elevated px-3 text-sm outline-none focus:border-primary"
          placeholder="Paste the API key"
          bind:value={apiKey}
          autofocus
          onkeydown={(event: KeyboardEvent) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              onConnectWithKey()
            }
          }}
        />
        <p class="text-[0.625rem] text-dimmed">
          Stored by CodeInOven in {harness.name}’s own credential file never sent anywhere else.
        </p>
      {/snippet}

      {#if apiKeyEntry && selectedProvider}
        <div class="space-y-1.5 border border-primary/30 bg-primary/5 p-3">
          {#if oauth.loginId !== null}
            <ProviderSignInProgress {oauth} />
          {:else if selectedProviderIsOauth}
            <p class="text-[0.6875rem] font-medium text-foreground">
              Sign in to {selectedProvider.name}
            </p>
            <p class="text-[0.625rem] text-dimmed">
              A browser window opens, you approve access, and this app finishes the rest no key
              pasting needed.
            </p>
            <button
              class="flex h-9 items-center justify-center gap-1.5 bg-primary px-4 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
              type="button"
              title="Sign in to {selectedProvider.name} in your browser"
              onclick={() => void oauth.start()}
            >
              <CioKey size={13} /> Sign in with browser
            </button>
            <p class="text-center text-[0.625rem] text-dimmed">or paste an API key</p>
            {@render apiKeyField(selectedProvider.name)}
          {:else}
            <div class="text-[0.6875rem] font-medium text-foreground text-center">
              Connect to {selectedProvider.name}
              <button
                class="flex h-9 mx-auto mt-2 items-center justify-center gap-1.5 bg-primary px-4 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
                type="button"
                title="Connect to {selectedProvider.name}"
                onclick={() => void oauth.start()}
              >
                <CioKey size={13} /> Connect
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {:else}
    {#if !hasConnectedProviders}
      <div class="flex min-h-56 flex-col items-center justify-center gap-4 px-4 py-8 text-center">
        <p class="text-sm text-muted">Connect your first provider to {harness.name}.</p>
        {#if canSignIn}
          <AddProviderConnectAction
            prominent
            step="idle"
            {apiKeyEntry}
            {pickerLogin}
            {storingKey}
            {oauthLoginId}
            selectedProvider={null}
            {onOpenPicker}
            {onStartConnect}
            {onConnectWithKey}
          />
        {/if}
        {#if apiKeyEntry}
          <p class="max-w-80 text-[0.6875rem] leading-relaxed text-muted">
            Browse {harness.name}’s full provider catalog, then sign in or paste an API key to
            connect.
          </p>
        {:else if pickerLogin}
          <p class="max-w-80 text-[0.6875rem] leading-relaxed text-muted">
            {harness.name} opens its own provider picker in the built-in terminal.
          </p>
        {:else}
          <p class="max-w-80 text-[0.6875rem] leading-relaxed text-muted">
            Pick a provider and sign in from here no copying commands.
          </p>
        {/if}
      </div>
    {:else if apiKeyEntry}
      <div class="border border-dashed px-3 py-2.5">
        <p class="text-[0.6875rem] text-muted">
          Click <strong class="font-medium text-foreground">Search providers</strong> below to
          browse
          {harness.name}’s full provider catalog, then sign in or paste an API key to connect.
        </p>
      </div>
    {:else if pickerLogin}
      <div class="border border-dashed px-3 py-2.5">
        <p class="text-[0.6875rem] text-muted">
          Click <strong class="font-medium text-foreground">Connect provider</strong> below to open
          {harness.name}’s own provider picker in the built-in terminal choose the provider you want
          there.
        </p>
      </div>
    {:else}
      <div class="border border-dashed px-3 py-2.5">
        <p class="text-[0.6875rem] text-muted">
          Click <strong class="font-medium text-foreground">Connect provider</strong> below to pick a
          provider and sign in from here no copying commands.
        </p>
      </div>
    {/if}
  {/if}
</div>
