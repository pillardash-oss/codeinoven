<script lang="ts">
  /**
   * Global dock for Local AI Homebrew jobs.
   *
   * Mounted at the app root so an install, update or uninstall keeps its panel
   * and PTY alive when the user navigates away from the settings page.
   */
  import LocalAiBrewPanel from './LocalAiBrewPanel.svelte'
  import { localAiBrewJobs } from '$lib/stores/local-ai-brew-jobs.svelte'
</script>

{#each localAiBrewJobs.jobs as job (job.id)}
  <LocalAiBrewPanel
    {job}
    storageKey={localAiBrewJobs.storageKeyFor(job.id)}
    minimized={job.minimized}
    jobExitCode={job.exitCode}
    jobCancelled={job.cancelled}
    jobStopping={job.stopping}
    onMinimize={() => localAiBrewJobs.minimize(job.id)}
    onExpand={() => localAiBrewJobs.expand(job.id)}
    onClose={() => localAiBrewJobs.close(job.id)}
    onStop={() => localAiBrewJobs.stop(job.id)}
    onExit={(exitCode) => localAiBrewJobs.finish(job.id, exitCode)}
  />
{/each}
