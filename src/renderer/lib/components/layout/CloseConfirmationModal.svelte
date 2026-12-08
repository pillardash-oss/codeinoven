<script lang="ts">
  import Modal from '$lib/components/ui/Modal.svelte'
  import ProjectIdentity from '$lib/components/shared/ProjectIdentity.svelte'
  import StatusPill from '$lib/components/ui/StatusPill.svelte'
  import WorkingThreadList from '$lib/components/shared/WorkingThreadList.svelte'
  import CapturingTabList from '$lib/components/shared/CapturingTabList.svelte'
  import BrowserDownloadProgress from '$lib/components/browser/BrowserDownloadProgress.svelte'
  import {
    browserDownloadDetail,
    browserDownloadStateLabel,
    browserDownloadTone
  } from '$lib/components/browser/browser-download-format'
  import type { CloseConfirmationPayload } from '$shared/ipc-contract'
  import type { Project } from '$shared/types'

  type CloseConfirmationFileProject = Pick<Project, 'id' | 'name' | 'path' | 'source' | 'host'>

  interface VisibleFileGroup {
    project: CloseConfirmationFileProject
    files: CloseConfirmationPayload['files']
  }

  interface Props {
    payload: CloseConfirmationPayload | null
    projects: readonly Project[]
    onDismiss: () => void
    onConfirm: () => void | Promise<void>
    /** Save every unsaved file, then close the app. */
    onConfirmSave?: () => void | Promise<void>
  }

  let { payload, projects, onDismiss, onConfirm, onConfirmSave = undefined }: Props = $props()

  const VISIBLE_FILES = 6
  const VISIBLE_DOWNLOADS = 4

  let visibleFiles = $derived((payload?.files ?? []).slice(0, VISIBLE_FILES))
  let visibleFileGroups = $derived.by(() => {
    const groups: VisibleFileGroup[] = []

    for (const file of visibleFiles) {
      const project = projects.find((candidate) => candidate.id === file.projectId) ?? {
        id: file.projectId,
        // Files opened straight from the operating system belong to no project.
        name: file.projectId ? `Project ${file.projectId}` : 'Opened files',
        path: '',
        source: 'local' as const
      }
      const group = groups.find((candidate) => candidate.project.id === file.projectId)
      if (group) {
        group.files.push(file)
      } else {
        groups.push({ project, files: [file] })
      }
    }

    return groups
  })
  let remainingFileCount = $derived(Math.max(0, (payload?.files.length ?? 0) - VISIBLE_FILES))
  let hasFiles = $derived((payload?.files.length ?? 0) > 0)
  let hasThreads = $derived((payload?.projects.length ?? 0) > 0)
  let tabs = $derived(payload?.tabs ?? [])
  let hasTabs = $derived(tabs.length > 0)
  let downloads = $derived(payload?.downloads ?? [])
  let visibleDownloads = $derived(downloads.slice(0, VISIBLE_DOWNLOADS))
  let remainingDownloadCount = $derived(Math.max(0, downloads.length - VISIBLE_DOWNLOADS))
  let hasDownloads = $derived(downloads.length > 0)
  let localAiDownloads = $derived(payload?.localAiDownloads ?? [])
  let visibleLocalAiDownloads = $derived(localAiDownloads.slice(0, VISIBLE_DOWNLOADS))
  let remainingLocalAiCount = $derived(Math.max(0, localAiDownloads.length - VISIBLE_DOWNLOADS))
  let hasLocalAiDownloads = $derived(localAiDownloads.length > 0)
  /** The fetches a close throws away, as opposed to the ones that carry on. */
  let lostLocalAiDownloads = $derived(localAiDownloads.filter((entry) => !entry.resumable))
  /** This close parks the window in the menu bar instead of quitting. */
  let isPark = $derived(payload?.park === true)

  /**
   * What closing now costs the user, in the order the sections above list it.
   * A download is the one pending thing a close does not cost anything: its
   * bytes stay on disk and it continues later, so on its own it reads as a
   * pause rather than a loss.
   */
  let closeCosts = $derived.by(() => {
    const costs: string[] = []
    if (hasThreads) costs.push('working threads will be interrupted')
    if (hasTabs) {
      costs.push(
        tabs.length === 1
          ? 'the browser tab in a call will be closed, ending the meeting'
          : 'the browser tabs in a call will be closed, ending the meetings'
      )
    }
    if (hasFiles) costs.push('unsaved changes will be lost')
    if (hasDownloads) {
      costs.push(
        costs.length === 0
          ? 'running downloads will pause and continue next time the app opens'
          : 'running downloads will pause'
      )
    }
    if (lostLocalAiDownloads.length > 0) {
      costs.push(
        `the ${lostLocalAiDownloads.length === 1 ? 'download' : 'downloads'} of local models will start over`
      )
    } else if (hasLocalAiDownloads) {
      costs.push(
        `the ${localAiDownloads.length === 1 ? 'local model download' : 'local model downloads'} will pause`
      )
    }
    return sentenceCase(costs.join(' and '))
  })

  function sentenceCase(text: string): string {
    return text.length === 0 ? text : `${text[0].toUpperCase()}${text.slice(1)}`
  }

  /** The closing question with what it costs appended, as one string so the
   *  spacing never depends on where the markup happens to wrap. */
  let closeSentence = $derived.by(() => {
    if (isPark) {
      return closeCosts.length === 0 ? '' : closeCosts
    }
    return closeCosts.length === 0
      ? 'Are you sure you want to close?'
      : `Are you sure you want to close? ${closeCosts}.`
  })

  /**
   * What closing does to the downloads above. It is the one consequence that is
   * not a loss, so it says where they continue rather than what the user loses,
   * and names the condition: continuing where it stopped needs a server that
   * serves ranges.
   */
  let downloadsNote = $derived.by(() => {
    const many = downloads.length > 1
    return `Closing ${many ? 'pauses them' : 'pauses it'} and keeps the bytes already downloaded. On a server that supports resuming, ${many ? 'they continue' : 'it continues'} where ${many ? 'they left' : 'it left'} off the next time you open the app.`
  })

  /**
   * What closing does to a Local AI model that is still being fetched. Unlike the
   * line above, the answer depends on the engine, because only one of them can
   * pick the file up again: llama.cpp keeps its partial file and asks the server
   * for the rest, while the MLX engine's downloader always starts from zero.
   */
  let localAiDownloadsNote = $derived.by(() => {
    const lost = lostLocalAiDownloads.length
    const kept = localAiDownloads.length - lost
    const parts: string[] = []
    if (lost > 0) {
      parts.push(
        `${lost === 1 ? 'One of them is' : `${lost} of them are`} fetched by the MLX engine, which always downloads a model file from the beginning, so ${lost === 1 ? 'it starts' : 'they start'} over when that server next starts.`
      )
    }
    if (kept > 0) {
      parts.push(
        `${kept === 1 ? 'The other one keeps' : `The other ${kept} keep`} the bytes already fetched and carr${kept === 1 ? 'ies' : 'y'} on where ${kept === 1 ? 'it left' : 'they left'} off.`
      )
    }
    return parts.join(' ')
  })

  /**
   * What a park costs, which is the whole reason this prompt is shown even when
   * nothing is pending.
   *
   * The app keeps running in the menu bar, so work continues; the window is what
   * does not survive. The renderer process is destroyed with it and the browser
   * service, the shell and every preview are released, so the surfaces that only
   * exist inside the window are gone until it is reopened.
   */
  let parkNote = $derived(
    "The app keeps running in the menu bar, so threads that are still working carry on. What lives in the window goes: the app's browser stops driving pages for the agent, previews and terminals stop with it, and open editors close. It all comes back when you open the app again from the menu bar."
  )
</script>

<Modal
  open={payload !== null}
  title={isPark ? 'Close the window?' : 'Close application?'}
  onClose={onDismiss}
>
  {#if payload}
    <div class="space-y-4">
      {#if isPark}
        <p class="text-sm leading-relaxed text-muted">{parkNote}</p>
      {/if}

      {#if hasThreads}
        <WorkingThreadList projects={payload.projects} />
      {/if}

      {#if hasTabs}
        <CapturingTabList {tabs} />
      {/if}

      {#if hasFiles}
        <div class="space-y-2">
          <p class="text-sm text-muted">These files have unsaved changes:</p>
          <ul class="space-y-2.5">
            {#each visibleFileGroups as group (group.project.id)}
              <li class="space-y-1">
                <ProjectIdentity
                  project={group.project}
                  class="pl-3"
                  nameClass="text-xs font-medium text-foreground"
                  locationClass="text-[0.625rem] text-dimmed"
                  showLocation
                />
                <ul class="space-y-0.5 border-l border-border pl-3">
                  {#each group.files as file (`${file.projectId}:${file.path}`)}
                    <li class="flex items-center gap-1.5 text-xs text-muted">
                      <span class="h-1.5 w-1.5 shrink-0 bg-accent"></span>
                      <span class="min-w-0 truncate font-mono" title={file.path}>{file.path}</span>
                    </li>
                  {/each}
                </ul>
              </li>
            {/each}
            {#if remainingFileCount > 0}
              <li class="pl-3 text-xs text-dimmed">
                +{remainingFileCount} more {remainingFileCount === 1 ? 'file' : 'files'}
              </li>
            {/if}
          </ul>
        </div>
      {/if}

      {#if hasLocalAiDownloads}
        <div class="space-y-2">
          <p class="text-sm text-muted">These models are still downloading:</p>
          <ul class="space-y-2">
            {#each visibleLocalAiDownloads as download (download.entryId)}
              <li class="flex min-w-0 items-center gap-2 text-xs">
                <span
                  class="min-w-0 flex-1 truncate font-mono text-foreground"
                  title={download.reference}
                >
                  {download.reference}
                </span>
                <StatusPill tone={download.resumable ? 'info' : 'danger'} dot>
                  {download.resumable ? 'Resumes' : 'Starts over'}
                </StatusPill>
              </li>
            {/each}
            {#if remainingLocalAiCount > 0}
              <li class="text-xs text-dimmed">
                +{remainingLocalAiCount} more
                {remainingLocalAiCount === 1 ? 'model' : 'models'}
              </li>
            {/if}
          </ul>
          <p class="text-xs leading-relaxed text-dimmed">{localAiDownloadsNote}</p>
        </div>
      {/if}

      {#if hasDownloads}
        <div class="space-y-2">
          <p class="text-sm text-muted">These downloads have not finished:</p>
          <ul class="space-y-2.5">
            {#each visibleDownloads as download (download.id)}
              <li class="space-y-1">
                <div class="flex min-w-0 items-center gap-2 text-xs">
                  <span class="min-w-0 flex-1 truncate text-foreground" title={download.fileName}>
                    {download.fileName}
                  </span>
                  <span class="shrink-0 text-dimmed">{browserDownloadDetail(download)}</span>
                  <StatusPill tone={browserDownloadTone(download)} dot>
                    {browserDownloadStateLabel(download)}
                  </StatusPill>
                </div>
                <BrowserDownloadProgress
                  percent={download.progress}
                  fileName={download.fileName}
                  class="pl-3"
                />
              </li>
            {/each}
            {#if remainingDownloadCount > 0}
              <li class="pl-3 text-xs text-dimmed">
                +{remainingDownloadCount} more
                {remainingDownloadCount === 1 ? 'download' : 'downloads'}
              </li>
            {/if}
          </ul>
          <p class="text-xs leading-relaxed text-dimmed">{downloadsNote}</p>
        </div>
      {/if}

      <p class="text-sm leading-relaxed text-muted">{closeSentence}</p>
    </div>
  {/if}

  {#snippet footer()}
    <button
      type="button"
      data-modal-dismiss
      class="shrink-0 whitespace-nowrap px-3 py-2 text-sm text-muted transition-colors hover:bg-elevated"
      title={isPark ? 'Keep the window open' : 'Keep the app open'}
      onclick={onDismiss}
    >
      Dismiss
    </button>
    {#if onConfirmSave && hasFiles}
      <button
        type="button"
        class="shrink-0 whitespace-nowrap bg-primary px-4 py-2 text-sm font-medium text-on-primary transition-colors hover:bg-primary-hover"
        title={isPark
          ? 'Save all unsaved files and close the window'
          : 'Save all unsaved files and close the application'}
        onclick={() => void onConfirmSave()}
      >
        Save &amp; close
      </button>
    {/if}
    {#if isPark}
      <button
        type="button"
        class="shrink-0 whitespace-nowrap bg-primary px-4 py-2 text-sm font-medium text-on-primary transition-colors hover:bg-primary-hover"
        title="Close the window and keep the app running in the menu bar"
        onclick={() => void onConfirm()}
      >
        Close window
      </button>
    {:else}
      <button
        type="button"
        class="shrink-0 whitespace-nowrap bg-danger px-4 py-2 text-sm font-medium text-on-danger transition-colors hover:bg-danger/90"
        title="Close the application and interrupt working threads"
        onclick={() => void onConfirm()}
      >
        Close application
      </button>
    {/if}
  {/snippet}
</Modal>
