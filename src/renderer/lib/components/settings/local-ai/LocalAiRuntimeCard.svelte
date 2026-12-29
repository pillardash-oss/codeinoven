<script lang="ts">
  import CioCheckCircle from '@pdslng/cio-icon/CioCheckCircle.svelte'
  import CioCircle from '@pdslng/cio-icon/CioCircle.svelte'
  import CioCopy from '@pdslng/cio-icon/CioCopy.svelte'
  import CioDownload from '@pdslng/cio-icon/CioDownload.svelte'
  import CioRefresh from '@pdslng/cio-icon/CioRefresh.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import CioTrash from '@pdslng/cio-icon/CioTrash.svelte'
  import { invoke } from '$lib/ipc.svelte'
  import { localAiBrewJobs } from '$lib/stores/local-ai-brew-jobs.svelte'
  import VendorIcon from '$lib/vendor-icons/VendorIcon.svelte'
  import SettingsEntry from '../../shared/SettingsEntry.svelte'
  import SettingsStatusBadge from '../../shared/SettingsStatusBadge.svelte'
  import type { MenuItem } from '../../shared/ThreadDropdown.svelte'
  import ThreadDropdown from '../../shared/ThreadDropdown.svelte'
  import ConfirmDialog from '../../ui/ConfirmDialog.svelte'
  import {
    LOCAL_AI_BREW_ENVIRONMENT,
    localAiBrewArgs,
    localAiBrewFormula,
    localAiServerCommandName,
    type LlamaCppBrewJobKind,
    type LocalAiRuntimeId,
    type LocalAiRuntimeStatus
  } from '$shared/llama-cpp'

  interface Props {
    runtime: LocalAiRuntimeId
    /** What detection found for this engine, or null while it has not answered. */
    status: LocalAiRuntimeStatus | null
    detecting: boolean
    detectError: string
    onRefresh: () => void
    /** Called after an install, update, or uninstall finishes, so the row re-reads the machine. */
    onChanged: () => void
  }

  let { runtime, status, detecting, detectError, onRefresh, onChanged }: Props = $props()

  let copied = $state(false)
  let pendingUninstall = $state(false)

  const installed = $derived(status?.installed ?? false)
  const canManage = $derived(Boolean(status?.installerPath))
  const updateAvailable = $derived(Boolean(status?.updateAvailable))
  /** The engine's name, its command, and the mark that stands for it. */
  const label = $derived(runtime === 'mlx' ? 'MLX' : 'llama.cpp')
  const commandName = $derived(localAiServerCommandName(runtime))
  const formula = $derived(localAiBrewFormula(runtime))
  const icon = $derived(
    runtime === 'mlx' ? { name: 'Apple', id: 'apple' } : { name: 'llama.cpp', id: 'llamacpp' }
  )

  const badge = $derived.by(() => {
    if (detecting && !status) {
      return {
        Icon: CioSpinner,
        label: 'Checking…',
        classes: 'border-info/30 bg-info/10 text-info',
        spin: true
      }
    }
    if (installed) {
      return {
        Icon: CioCheckCircle,
        label: 'Installed · Native',
        classes: 'border-success/30 bg-success/10 text-success',
        spin: false
      }
    }
    return {
      Icon: CioCircle,
      label: 'Not installed',
      classes: 'border-border bg-raised text-muted',
      spin: false
    }
  })

  const jobs = $derived(localAiBrewJobs.jobs.filter((entry) => entry.runtime === runtime))
  const activeJob = $derived(jobs.find((entry) => entry.exitCode === null) ?? null)
  const job = $derived(activeJob ?? jobs[jobs.length - 1] ?? null)
  let lastFinishedJob = ''

  function runJob(kind: LlamaCppBrewJobKind): void {
    if (!status?.installerPath) return
    localAiBrewJobs.start({
      runtime,
      kind,
      command: status.installerPath,
      args: localAiBrewArgs(runtime, kind),
      environment: { ...LOCAL_AI_BREW_ENVIRONMENT }
    })
  }

  // The job panel lives at the app root, so the card watches for its exit to
  // refresh the version and update answer once the binary on disk changes.
  $effect(() => {
    if (!job || job.exitCode === null) return
    const key = `${job.id}:${job.exitCode}`
    if (key === lastFinishedJob) return
    lastFinishedJob = key
    onChanged()
  })

  async function copyPath(): Promise<void> {
    if (!status?.path) return
    await invoke('clipboard:writeText', status.path)
    copied = true
    setTimeout(() => (copied = false), 1_500)
  }

  const menuItems = $derived.by<MenuItem[]>(() => {
    const items: MenuItem[] = [
      {
        label: 'Check again',
        icon: CioRefresh,
        disabled: detecting,
        onClick: onRefresh
      }
    ]
    if (installed && canManage) {
      items.push(
        { label: 'uninstall-divider', divider: true },
        {
          label: 'Uninstall',
          icon: CioTrash,
          danger: true,
          disabled: activeJob !== null,
          onClick: () => (pendingUninstall = true)
        }
      )
    }
    return items
  })
</script>

<SettingsEntry>
  <!-- The name and the controls it acts on share one line at every width; only
       the machine details below reflow. -->
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
    <div class="flex min-w-0 flex-1 basis-48 items-center gap-3">
      <div
        class="flex h-9 w-9 shrink-0 items-center justify-center border border-border bg-elevated"
      >
        <VendorIcon name={icon.name} id={icon.id} size={20} />
      </div>
      <div class="min-w-0">
        <p class="truncate text-sm font-medium">{label}</p>
        <p class="truncate font-mono text-[0.625rem] text-dimmed">
          {status?.version || (installed ? 'Version unknown' : commandName)}
        </p>
      </div>
    </div>

    <div class="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2">
      {#if !updateAvailable}
        <!-- An available update is carried by the controls themselves, so the
             row never says "update" twice. -->
        {#key badge.label}
          <SettingsStatusBadge label={badge.label} classes={badge.classes}>
            <badge.Icon size={12} class="shrink-0 {badge.spin ? 'animate-spin' : ''}" />
          </SettingsStatusBadge>
        {/key}
      {/if}

      {#if updateAvailable && canManage}
        <button
          class="flex shrink-0 items-center gap-1.5 whitespace-nowrap border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs font-medium text-warning transition-colors hover:bg-warning/15 disabled:opacity-50"
          title="Update {label} to {status?.latestVersion || 'the latest build'}"
          disabled={detecting || activeJob !== null}
          onclick={() => runJob('update')}
        >
          {#if detecting}
            <CioSpinner size={13} class="animate-spin" />
          {:else}
            <CioDownload size={13} />
          {/if}
          {status?.latestVersion ? `Update to ${status.latestVersion}` : 'Update'}
        </button>
      {:else if !installed && canManage}
        <button
          class="flex shrink-0 items-center gap-1.5 whitespace-nowrap border border-primary/30 bg-primary/10 px-2.5 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary/15 disabled:opacity-50"
          title="Install {label} with Homebrew in an embedded terminal"
          disabled={detecting || activeJob !== null}
          onclick={() => runJob('install')}
        >
          {#if detecting}
            <CioSpinner size={13} class="animate-spin" />
          {:else}
            <CioDownload size={13} />
          {/if}
          Install
        </button>
      {/if}

      <ThreadDropdown items={menuItems} title="{label} actions" ariaLabel="{label} actions" />
    </div>
  </div>

  <div class="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 @2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
    <div class="min-w-0">
      <p class="truncate text-[0.625rem] font-medium uppercase tracking-wide text-dimmed">Path</p>
      <div class="mt-0.5 flex items-center gap-1.5">
        <span class="min-w-0 truncate font-mono text-xs text-muted" title={status?.path}>
          {status?.path ||
            (detectError ? detectError : installed ? 'Not available' : 'Not found on PATH')}
        </span>
        {#if status?.path}
          <button
            type="button"
            class="flex h-5 w-5 shrink-0 items-center justify-center text-dimmed transition-colors hover:bg-elevated hover:text-foreground"
            title="Copy path"
            aria-label="Copy {label} server path"
            onclick={() => void copyPath()}
          >
            {#if copied}
              <CioCheckCircle size={11} class="text-success" />
            {:else}
              <CioCopy size={11} />
            {/if}
          </button>
        {/if}
      </div>
    </div>

    <div class="min-w-0">
      <p class="truncate text-[0.625rem] font-medium uppercase tracking-wide text-dimmed">
        Installer
      </p>
      <p class="mt-0.5 truncate text-xs text-muted">
        {status?.installer === 'homebrew'
          ? 'Homebrew'
          : installed
            ? 'Managed outside the app'
            : 'None detected'}
      </p>
    </div>
  </div>

  {#if status && !installed && !canManage}
    <p class="mt-3 border-t border-border pt-3 text-xs leading-relaxed text-dimmed">
      Automatic install runs through Homebrew on macOS only.
      {#if runtime === 'mlx'}
        Install the MLX server with <span class="font-mono">brew install mlx-lm</span>, then check
        again.
      {:else}
        Install llama.cpp from
        <span class="font-mono">ggml-org/llama.cpp</span> releases, make
        <span class="font-mono">llama-server</span> available on PATH, then check again.
      {/if}
    </p>
  {/if}
</SettingsEntry>

<ConfirmDialog
  open={pendingUninstall}
  title="Uninstall {label}"
  confirmLabel="Uninstall"
  variant="danger"
  note="Homebrew removes the package from this machine. Server entries stay saved."
  onCancel={() => (pendingUninstall = false)}
  onConfirm={() => {
    pendingUninstall = false
    runJob('uninstall')
  }}
>
  <p class="text-sm leading-relaxed text-muted">
    This runs <span class="font-mono">brew uninstall {formula}</span> in the docked terminal. Until
    it is installed again, no {label} server can start.
  </p>
</ConfirmDialog>
