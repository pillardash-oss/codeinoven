<script lang="ts">
  import { secretsPageState } from '$lib/stores/secrets-page-state.svelte'
  import { APP_NAME } from '$shared/brand'
  import EnvFilesPanel from './secrets-settings/EnvFilesPanel.svelte'
  import ThreadEnvPanel from './secrets-settings/ThreadEnvPanel.svelte'

  /**
   * Project env files.
   *
   * The page is the editor for a project's `.env` family: names, groups and run
   * modes live here, values live in the encrypted store, and the processes the app
   * starts receive them. Its owner can read and change a file's values on demand;
   * an agent never can.
   *
   * The app's own credentials (provider tokens, capability credentials, sign-ins)
   * are owned by the surface that uses them and are not listed here.
   */
  const target = $derived(secretsPageState.target)
  const openedProjectId = $derived(target?.projectId)
  const openedDirectory = $derived(target?.directory ?? '')
  const openedThreadId = $derived(target?.threadId)
</script>

<div class="p-6 pb-24">
  <div class="mb-6">
    <h1 class="text-xl font-bold tracking-tight">Secrets</h1>
    <p class="mt-0.5 text-sm text-muted">
      Project env files, held in {APP_NAME}'s encrypted store instead of the repository. The file
      keeps a reference, its values stay encrypted until you open them here, and any process the app
      starts for that project receives them.
    </p>
  </div>

  <div class="space-y-4">
    <EnvFilesPanel projectId={openedProjectId} directory={openedDirectory} />
    {#if openedThreadId}
      {#key openedThreadId}
        <ThreadEnvPanel threadId={openedThreadId} />
      {/key}
    {/if}
  </div>
</div>
