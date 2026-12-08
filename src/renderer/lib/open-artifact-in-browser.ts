import { invoke } from '$lib/ipc.svelte'
import { contextSidebarState } from '$lib/stores/context-sidebar.svelte'
import type { ArtifactPreviewKind } from '$shared/artifact-preview-page'

/**
 * Open one inline artifact in the browser of the conversation it was drawn in.
 *
 * The artifact has no file and no address of its own, so main writes the page it
 * should be and serves that page on a loopback origin; this hands that origin to
 * the thread browser as a tab. The conversation is named explicitly rather than
 * taken from whatever thread is active, because a message can sit in a thread the
 * user has scrolled away from and its artifact must still open where it belongs.
 *
 * Reports whether a tab was opened: an artifact opened with no thread browser to
 * hold it is a caller's error to show, not a silent no-op.
 */
export async function openArtifactInThreadBrowser(
  kind: ArtifactPreviewKind,
  code: string,
  scope: { projectId: string; threadId: string }
): Promise<boolean> {
  if (!scope.projectId || !scope.threadId) return false
  const { url } = await invoke('artifactPreview:open', kind, code)
  const tabId = contextSidebarState.openBrowserForContext(
    url,
    scope.projectId,
    scope.threadId,
    undefined,
    true
  )
  return tabId !== ''
}
