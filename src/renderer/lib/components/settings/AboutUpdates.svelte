<script lang="ts">
  import CioAlertCircle from '@pdslng/cio-icon/CioAlertCircle.svelte'
  import CioCheckCircle from '@pdslng/cio-icon/CioCheckCircle.svelte'
  import CioClock from '@pdslng/cio-icon/CioClock.svelte'
  import CioDownload from '@pdslng/cio-icon/CioDownload.svelte'
  import CioRefresh from '@pdslng/cio-icon/CioRefresh.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import { updaterState } from '$lib/stores/updater.svelte'
  import {
    updateAppliedLabel,
    updateAppliedTooltip,
    updateCheckedLabel,
    updateCheckedTooltip
  } from '$lib/update-timeline-copy'
  import { describeWaitingWork } from '$lib/update-waiting-copy'
  import { APP_NAME } from '$shared/brand'
  import type { AppConfig, AppConfigPatch } from '$shared/types'
  import { onMount } from 'svelte'
  import DownloadProgress from '../ui/DownloadProgress.svelte'
  import Switch from '../ui/Switch.svelte'

  interface Props {
    config: AppConfig
    settingsReady: boolean
    updateConfig: (patch: AppConfigPatch) => Promise<void>
    /** Whether the nightly channel is the saved preference. */
    isNightlyChannel: boolean
    /** Enabling nightly asks first; the owning view owns that confirmation. */
    onNightlyToggleRequested: (enabled: boolean) => void
    /** True while a channel change is being saved and re-checked. */
    channelBusy: boolean
    /** Opens the modal that lists what a pending install is waiting on. */
    onReviewBlockers: () => void
  }

  let {
    config,
    settingsReady,
    updateConfig,
    isNightlyChannel,
    onNightlyToggleRequested,
    channelBusy,
    onReviewBlockers
  }: Props = $props()

  /** How often the relative stamps are recomputed while About stays open. */
  const TIMELINE_TICK_MS = 20_000

  let now = $state(Date.now())

  const checkedLabel = $derived(updateCheckedLabel(updaterState.status.lastCheckedAt, now))
  const checkedTitle = $derived(updateCheckedTooltip(updaterState.status.lastCheckedAt))
  const appliedLabel = $derived(
    updateAppliedLabel(
      updaterState.status.lastUpdatedAt,
      updaterState.status.lastUpdatedFromVersion,
      now
    )
  )
  const appliedTitle = $derived(
    updateAppliedTooltip(
      updaterState.status.lastUpdatedAt,
      updaterState.status.lastUpdatedFromVersion
    )
  )

  // The two stamps are persistable facts, not live measurements, so the only
  // reason to re-read them is the phrasing ("12m ago" -> "13m ago").
  onMount(() => {
    const interval = setInterval(() => {
      now = Date.now()
    }, TIMELINE_TICK_MS)
    return () => clearInterval(interval)
  })
</script>

<div id="settings-block-about-updates" class="mt-4 border bg-surface p-4">
  <h3
    class="mb-3 border-b border-border pb-2 text-[0.625rem] font-semibold tracking-wide text-dimmed uppercase"
  >
    Updates
  </h3>

  <!-- Update status -->
  {#if updaterState.status.state === 'checking'}
    <div class="mb-3 flex items-center gap-2 text-xs text-muted">
      <CioSpinner size={13} class="animate-spin" />
      Checking for updates…
    </div>
  {:else if updaterState.status.state === 'available'}
    <div class="mb-3 flex items-center gap-2 text-xs text-primary">
      <CioDownload size={13} />
      <span>
        Update <strong>{updaterState.status.availableVersion}</strong> available
      </span>
    </div>
  {:else if updaterState.status.state === 'downloading'}
    <div class="mb-3">
      <DownloadProgress
        percent={updaterState.status.downloadProgress}
        label="Downloading update…"
        detail={updaterState.status.downloadProgress !== undefined
          ? `${updaterState.status.downloadProgress}%`
          : undefined}
        ariaLabel="Update download progress"
      />
    </div>
  {:else if updaterState.status.state === 'downloaded'}
    <div class="mb-3 flex items-center gap-2 text-xs text-primary">
      <CioCheckCircle size={13} />
      <span>
        Update <strong>{updaterState.status.availableVersion}</strong> ready to install
      </span>
    </div>
    {#if updaterState.status.blockedReason}
      <div class="mb-3 flex items-center gap-2 text-xs text-dimmed">
        <CioAlertCircle size={13} class="shrink-0" />
        <span>{updaterState.status.blockedReason}</span>
      </div>
    {/if}
  {:else if updaterState.status.state === 'waiting'}
    <div class="mb-3 flex items-center gap-2 text-xs text-accent">
      <CioClock size={13} class="shrink-0" />
      <span>
        Waiting for {describeWaitingWork(updaterState.waitingFor)} to finish before installing…
      </span>
      <button
        type="button"
        class="shrink-0 whitespace-nowrap border border-accent/40 px-2 py-1 font-medium text-accent transition-colors hover:bg-accent/10"
        title="Show what the update is waiting on, and offer to stop it and install now"
        onclick={onReviewBlockers}
      >
        Review…
      </button>
    </div>
  {:else if updaterState.status.state === 'error'}
    <div class="mb-3 flex items-center gap-2 text-xs text-danger">
      <CioAlertCircle size={13} class="shrink-0" />
      <span>{updaterState.status.errorMessage ?? 'Update check failed'}</span>
      {#if updaterState.status.installRetryable}
        <button
          type="button"
          class="shrink-0 whitespace-nowrap border border-danger/40 px-2 py-1 font-medium text-danger transition-colors hover:bg-danger/10"
          title="Install the cached update again without downloading it"
          onclick={() => void updaterState.installUpdate()}
        >
          Retry install
        </button>
      {/if}
    </div>
  {:else if updaterState.status.state === 'idle' && updaterState.status.canAutoUpdate}
    <div class="mb-3 flex items-center gap-2 text-xs text-dimmed">
      <CioCheckCircle size={13} />
      <span>{APP_NAME} is up to date</span>
    </div>
  {/if}

  <!-- Update controls, one row per setting with the control on the right -->
  <div class="mt-1 divide-y">
    <!-- Nightly builds enrollment -->
    <div class="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0">
      <div class="min-w-0">
        <p class="text-sm font-medium">Nightly builds</p>
        <p class="mt-0.5 text-xs leading-relaxed text-dimmed">
          Over-the-air updates from the nightly channel
        </p>
      </div>
      <Switch
        checked={isNightlyChannel}
        onchange={onNightlyToggleRequested}
        aria-label="Toggle nightly builds"
        disabled={!settingsReady || channelBusy}
        title="Opt into nightly prerelease builds"
      />
    </div>

    <!-- Auto-download toggle -->
    <div class="flex flex-wrap items-center justify-between gap-3 py-3">
      <div class="min-w-0">
        <p class="text-sm font-medium">Auto-download</p>
        <p class="mt-0.5 text-xs leading-relaxed text-dimmed">
          Download updates as soon as they are available
        </p>
      </div>
      <Switch
        checked={config.autoDownloadUpdates}
        onchange={() => void updateConfig({ autoDownloadUpdates: !config.autoDownloadUpdates })}
        aria-label="Toggle auto-download"
        disabled={!settingsReady}
      />
    </div>

    <!-- Auto-install toggle -->
    <div class="flex flex-wrap items-center justify-between gap-3 py-3">
      <div class="min-w-0">
        <p class="text-sm font-medium">Auto-install</p>
        <p class="mt-0.5 text-xs leading-relaxed text-dimmed">
          Restart and install after an update downloads
        </p>
      </div>
      <Switch
        checked={config.autoInstallUpdates}
        onchange={() => void updateConfig({ autoInstallUpdates: !config.autoInstallUpdates })}
        aria-label="Toggle auto-install"
        disabled={!settingsReady}
      />
    </div>

    <!-- Check for updates -->
    <div class="flex flex-wrap items-center justify-between gap-3 py-3 last:pb-0">
      <div class="min-w-0">
        <p class="text-sm font-medium">Check for updates</p>
        <!-- The row's own history replaces the generic "look for a release"
             hint: it says what a click would do and when it last happened. -->
        <p
          class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-relaxed text-dimmed"
        >
          <span title={checkedTitle}>{checkedLabel}</span>
          {#if appliedLabel}
            <span aria-hidden="true">·</span>
            <span title={appliedTitle}>{appliedLabel}</span>
          {/if}
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button
          class="flex items-center gap-1.5 border bg-elevated px-3 py-1.5 text-xs font-medium hover:bg-overlay disabled:opacity-50"
          disabled={updaterState.status.state === 'checking' || !settingsReady}
          title="Check for updates now"
          onclick={() => void updaterState.checkForUpdates()}
        >
          <CioRefresh
            size={13}
            class={updaterState.status.state === 'checking' ? 'animate-spin' : ''}
          />
          Check
        </button>

        {#if updaterState.status.state === 'available'}
          <button
            class="flex items-center gap-1.5 border bg-elevated px-3 py-1.5 text-xs font-medium hover:bg-overlay disabled:opacity-50"
            title="Download update"
            onclick={() => void updaterState.downloadUpdate()}
          >
            <CioDownload size={13} />
            Download
          </button>
        {/if}

        {#if updaterState.status.state === 'downloaded'}
          <button
            class="flex items-center gap-1.5 bg-primary px-3 py-1.5 text-xs font-medium text-on-primary hover:opacity-90 disabled:opacity-50"
            title="Restart and install update"
            onclick={() => void updaterState.installUpdate()}
          >
            <CioRefresh size={13} />
            Restart &amp; install
          </button>
        {/if}
      </div>
    </div>
  </div>
</div>
