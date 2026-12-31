<script lang="ts">
  import CioKey from '@pdslng/cio-icon/CioKey.svelte'
  import CioLockOpen from '@pdslng/cio-icon/CioLockOpen.svelte'
  import CioSpinner from '@pdslng/cio-icon/CioSpinner.svelte'
  import { invoke } from '$lib/ipc.svelte'
  import { formatDateTimeCompact } from '$shared/date-time-format'
  import type { AgentSecretSummary } from '$shared/agent-secrets'
  import { SvelteMap, SvelteSet } from 'svelte/reactivity'
  import { onMount } from 'svelte'
  import SecretVisibilityButton from '../../shared/SecretVisibilityButton.svelte'
  import ConfirmDialog from '../../ui/ConfirmDialog.svelte'
  import EnvKeyModal from './EnvKeyModal.svelte'

  /**
   * Secrets a thread collected through a `cio_ask_secret` card.
   *
   * The values live in the same encrypted vault as project env values. This panel
   * lists the free-standing thread secrets, lets their owner reveal, roll or
   * delete one, and explains that capability-bound credentials stay under
   * Utilities where they belong.
   */
  let entries = $state<AgentSecretSummary[]>([])
  let loading = $state(true)
  let busy = $state(false)
  let error = $state('')

  const values = new SvelteMap<string, string>()
  const revealed = new SvelteSet<string>()
  const valueLoading = new SvelteSet<string>()

  let editTarget = $state<{ entry: AgentSecretSummary; value: string } | null>(null)
  let deleteTarget = $state<AgentSecretSummary | null>(null)

  function report(cause: unknown, fallback: string): void {
    error = cause instanceof Error ? cause.message : fallback
  }

  function entryKey(entry: AgentSecretSummary): string {
    return `${entry.threadId}\u0000${entry.environmentVariable}`
  }

  function threadLabel(entry: AgentSecretSummary): string {
    const thread = entry.threadTitle ?? `Thread …${entry.threadId.slice(-8)}`
    return entry.projectName ? `${entry.projectName} · ${thread}` : thread
  }

  async function load(): Promise<void> {
    loading = true
    error = ''
    try {
      entries = await invoke('secrets:agentList')
    } catch (cause) {
      report(cause, 'Could not read the secrets collected by agents')
    } finally {
      loading = false
    }
  }

  async function loadValue(entry: AgentSecretSummary): Promise<void> {
    const key = entryKey(entry)
    if (values.has(key) || valueLoading.has(key)) return
    valueLoading.add(key)
    try {
      const value = await invoke('secrets:agentValue', {
        threadId: entry.threadId,
        environmentVariable: entry.environmentVariable
      })
      values.set(key, value ?? '')
    } catch (cause) {
      report(cause, 'Could not read this stored value')
    } finally {
      valueLoading.delete(key)
    }
  }

  async function toggleReveal(entry: AgentSecretSummary): Promise<void> {
    const key = entryKey(entry)
    if (revealed.has(key)) {
      revealed.delete(key)
      return
    }
    await loadValue(entry)
    if (values.has(key)) revealed.add(key)
  }

  async function startEdit(entry: AgentSecretSummary): Promise<void> {
    error = ''
    await loadValue(entry)
    editTarget = { entry, value: values.get(entryKey(entry)) ?? '' }
  }

  async function saveValue(input: { name: string; value: string }): Promise<void> {
    const target = editTarget
    if (!target) return
    busy = true
    error = ''
    try {
      entries = await invoke('secrets:agentSetValue', {
        threadId: target.entry.threadId,
        environmentVariable: target.entry.environmentVariable,
        value: input.value
      })
      values.set(entryKey(target.entry), input.value)
      editTarget = null
    } catch (cause) {
      report(cause, 'Could not roll this stored value')
    } finally {
      busy = false
    }
  }

  async function removeEntry(): Promise<void> {
    const target = deleteTarget
    if (!target) return
    busy = true
    error = ''
    try {
      entries = await invoke('secrets:agentRemove', {
        threadId: target.threadId,
        environmentVariable: target.environmentVariable
      })
      const key = entryKey(target)
      values.delete(key)
      revealed.delete(key)
      deleteTarget = null
    } catch (cause) {
      report(cause, 'Could not delete this collected secret')
    } finally {
      busy = false
    }
  }

  onMount(() => {
    void load()
  })
</script>

<section class="border bg-surface" aria-label="Secrets collected by agents">
  <div class="flex items-center justify-between gap-2 border-b px-4 py-2">
    <div>
      <h2 class="text-[0.625rem] font-semibold tracking-wide text-dimmed uppercase">
        Collected by agents
      </h2>
      <p class="mt-0.5 text-[0.6875rem] text-muted">
        Accepted through secret request cards and held in the same encrypted vault. Roll a value
        here when it changes at the provider; credentials bound to a capability stay under
        Utilities.
      </p>
    </div>
    <span class="shrink-0 text-xs tabular-nums text-dimmed">{entries.length}</span>
  </div>

  {#if error}
    <p class="px-4 py-2 text-[0.6875rem] text-danger" role="alert">{error}</p>
  {/if}

  {#if loading}
    <div class="flex items-center gap-2 px-4 py-3 text-xs text-muted">
      <CioSpinner size={14} class="animate-spin" /> Reading collected secrets...
    </div>
  {:else if entries.length === 0}
    <p class="px-4 py-3 text-xs text-muted">
      No secrets collected by agents yet. A secret request accepted in a thread will appear here.
    </p>
  {:else}
    <div class="divide-y">
      {#each entries as entry (`${entry.threadId}:${entry.environmentVariable}`)}
        {@const key = entryKey(entry)}
        <div class="flex items-start gap-3 px-4 py-2.5">
          <div class="mt-0.5 bg-raised p-1.5 text-muted">
            <CioKey size={13} />
          </div>
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium text-foreground" title={entry.label}>
              {entry.label}
            </p>
            <p class="mt-0.5 flex flex-wrap items-center gap-x-3 text-[0.6875rem] text-muted">
              <span class="font-mono" title={entry.environmentVariable}
                >{entry.environmentVariable}</span
              >
              <span class="truncate" title={threadLabel(entry)}>{threadLabel(entry)}</span>
              {#if entry.updatedAt > 0}
                <span class="tabular-nums text-dimmed">
                  Updated {formatDateTimeCompact(entry.updatedAt)}
                </span>
              {/if}
              {#if entry.missing}
                <span class="text-danger">Value is gone, roll it again</span>
              {/if}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <div
              class="flex h-7 w-40 min-w-0 items-center border bg-elevated pl-2"
              title={entry.environmentVariable}
            >
              <span class="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                {#if entry.missing}
                  <span class="font-sans text-muted">Missing</span>
                {:else if valueLoading.has(key)}
                  <span class="font-sans text-muted">Reading...</span>
                {:else if revealed.has(key)}
                  {values.get(key) ?? ''}
                {:else}
                  {'•'.repeat(8)}
                {/if}
              </span>
              <SecretVisibilityButton
                revealed={revealed.has(key)}
                title={revealed.has(key)
                  ? `Hide the value of ${entry.environmentVariable}`
                  : `Show the value of ${entry.environmentVariable}`}
                disabled={busy || entry.missing === true || valueLoading.has(key)}
                onclick={() => void toggleReveal(entry)}
              />
            </div>
            <button
              type="button"
              class="flex h-7 items-center gap-1.5 border px-2 text-xs text-muted hover:bg-elevated hover:text-foreground disabled:opacity-40"
              disabled={busy || valueLoading.has(key)}
              title="Roll the stored value for {entry.environmentVariable}"
              aria-label="Roll the stored value for {entry.environmentVariable}"
              onclick={() => void startEdit(entry)}
            >
              <CioLockOpen size={12} /> Roll
            </button>
            <button
              type="button"
              class="h-7 border px-2 text-xs text-danger hover:bg-danger/10 disabled:opacity-40"
              disabled={busy}
              title="Delete {entry.environmentVariable} collected by {threadLabel(entry)}"
              onclick={() => (deleteTarget = entry)}
            >
              Delete
            </button>
          </div>
        </div>
      {/each}
    </div>
  {/if}
</section>

{#if editTarget}
  <EnvKeyModal
    existing={{ name: editTarget.entry.environmentVariable }}
    initialValue={editTarget.value}
    group=""
    fileName=""
    description={`Stored by a secret request as ${editTarget.entry.label} for ${threadLabel(editTarget.entry)}. A new value replaces the encrypted one in the vault.`}
    {busy}
    {error}
    onSubmit={saveValue}
    onClose={() => {
      if (!busy) editTarget = null
    }}
  />
{/if}

<ConfirmDialog
  open={deleteTarget !== null}
  title="Delete this collected secret?"
  confirmLabel="Delete secret"
  note="The value is removed from the vault and cannot be recovered."
  {busy}
  onCancel={() => (deleteTarget = null)}
  onConfirm={removeEntry}
>
  <p>
    <span class="font-mono text-foreground">{deleteTarget?.environmentVariable ?? ''}</span>
    stops being stored for
    <span class="font-medium text-foreground">{deleteTarget ? threadLabel(deleteTarget) : ''}</span
    >.
  </p>
</ConfirmDialog>
