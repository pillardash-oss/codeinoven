import { ASSISTANT_SPACE_ID, type Project, type Assistant, type Thread } from '$shared/types'
import { DEFAULT_HARNESS } from '$shared/harness-default'
import { assistantPrimaryModel } from '$shared/assistant-agents'
import { invoke } from '$lib/ipc.svelte'
import {
  composerBuiltInTag,
  type ComposerBuiltInTag
} from '$lib/components/chats/composer-mentions'
import { rendererRecovery } from '$lib/stores/renderer-recovery.svelte'
import { chatEffectiveSettings, threadSettings } from '$lib/stores/thread-settings.svelte'
import { workspaceState } from '$lib/stores/workspace.svelte'
import {
  settingsForNewAssistantTask,
  settingsForNewThread,
  withProjectOven
} from '$lib/thread-settings-inheritance'

/**
 * Handing a utility setup to an agent in a thread of its own.
 *
 * Setup used to run as a disposable session behind the capability modal: the
 * user picked a model, pressed Run, and waited on a spinner until the app
 * reported what had been installed. Nothing was visible, nothing could be
 * steered, a credential the agent needed had no card to arrive in, and the work
 * left no conversation to audit afterwards.
 *
 * Every assisted entry now opens a real thread instead, with the setup request
 * already in its composer and the caret at the end, so the user finishes the
 * sentence, presses send, and watches the agent work in a conversation they can
 * steer like any other.
 *
 * Three places a setup thread can live, resolved by what the user was doing:
 * the project they were last on, one of an assistant's own threads when the
 * connection is the assistant's, and a standalone chat when the user has no
 * project at all, since installing a capability needs no repository.
 */

/** The tag that grants the setup contract for the turn that carries it. */
const UTILITY_SETUP_TAG = composerBuiltInTag('cio-utility').token

/**
 * What a setup request with nothing specified yet asks for. It stays open ended
 * on purpose: the user completes it with the capability they want, wherever it
 * comes from.
 */
export const UTILITY_SETUP_REQUEST_START = 'help me setup a utility for '

/**
 * What a setup thread is called until the first turn names it. Title generation
 * replaces a thread on the default title source, so this is a readable
 * placeholder rather than a name that sticks.
 */
export const UTILITY_SETUP_THREAD_TITLE = 'Set up a utility'

/**
 * The composer draft a setup thread opens with.
 *
 * A request the authoring agent recorded for a connection it could not install
 * itself becomes the sentence after the tag, so the user only has to read it and
 * press send. Without one, the draft ends mid-sentence with a trailing space,
 * because the user is the one who knows what they want set up.
 */
export function utilitySetupDraft(request?: string | null): string {
  const recorded = request?.trim() ?? ''
  return recorded
    ? `${UTILITY_SETUP_TAG} ${recorded}`
    : `${UTILITY_SETUP_TAG} ${UTILITY_SETUP_REQUEST_START}`
}

/**
 * The project a setup thread belongs to: the one the user was last on.
 *
 * The entry points live outside any thread (the Utilities settings page, a
 * assistant's panel), so the project has to be remembered state rather than
 * anything on screen. The open thread is the most specific answer, the
 * workspace's active project covers a project opened without a thread, the
 * recovery snapshot carries the choice across a restart, and the most recent
 * thread covers a first run after cleanup. Only projects the caller passed in
 * are eligible, which is what keeps a setup thread out of the hidden containers
 * (chats, the assistant space, the global browser).
 *
 * A null answer is not a dead end: setup needs no repository, so the caller
 * opens a chat instead (`openChatUtilitySetupThread`).
 */
export function resolveUtilitySetupProject(
  projects: readonly Project[],
  threads: readonly Thread[]
): Project | null {
  const byId = new Map(projects.map((project) => [project.id, project] as const))
  const remembered = [
    workspaceState.selectedThread?.projectId,
    workspaceState.activeProject?.id,
    rendererRecovery.selectedProjectId
  ]
  for (const projectId of remembered) {
    const project = projectId ? byId.get(projectId) : undefined
    if (project) return project
  }
  const mostRecent = [...threads].sort((left, right) => right.lastActivity - left.lastActivity)[0]
  return mostRecent ? (byId.get(mostRecent.projectId) ?? null) : null
}

/**
 * Create a setup thread in a project the user was working in.
 *
 * Only a thread in this project is a sibling to inherit from: a thread from
 * another project would carry a model, a permission tier and an Oven that
 * belong to work the user is not doing here.
 */
export async function openProjectUtilitySetupThread(
  project: Project,
  request?: string | null
): Promise<Thread> {
  const selected = workspaceState.selectedThread
  const sibling = selected && selected.projectId === project.id ? selected : null
  const thread = await createSetupThread({
    project,
    title: UTILITY_SETUP_THREAD_TITLE,
    settings: withProjectOven(
      settingsForNewThread(sibling, threadSettings.lastUsed),
      project,
      sibling !== null
    ),
    scopeBucketId: workspaceState.activeScopeBucketIdFor(project.id)
  })
  openSeededSetupThread(thread, project, request)
  return thread
}

/**
 * Create an assistant's own setup thread for one of its connections.
 *
 * The thread belongs to the assistant rather than to whichever project the user
 * happens to be in. A connection is the assistant's, so its setup inherits the
 * assistant task in focus (or falls back to the assistant's configured primary
 * model when no task of that assistant is open), sits beside the assistant's
 * other tasks where the assistant's panel reports on it, and starts off the
 * assistant's clock: a thread the user opened to configure something must never
 * become a quiet recurring job of the assistant.
 */
export async function openAssistantUtilitySetupThread(input: {
  project: Project
  assistant: Assistant
  label: string
  request?: string | null
}): Promise<Thread> {
  const focused =
    workspaceState.selectedThread?.projectId === input.project.id &&
    workspaceState.selectedThread.assistantId === input.assistant.id
      ? workspaceState.selectedThread
      : null
  const settings = settingsForNewAssistantTask(
    input.project.id === ASSISTANT_SPACE_ID ? focused : null,
    threadSettings.lastUsed,
    input.assistant.execution,
    assistantPrimaryModel(input.assistant.agents)
  )
  const label = input.label.trim()
  const thread = await createSetupThread({
    project: input.project,
    title: label ? `Set up ${label}` : UTILITY_SETUP_THREAD_TITLE,
    settings,
    assistantId: input.assistant.id
  })
  openSeededSetupThread(thread, input.project, input.request)
  return thread
}

/**
 * Create a setup thread as a standalone chat, for a user who has no project.
 *
 * A capability is installed into the app's own library, so setup needs no
 * repository and a chat is a complete home for it. The chat carries the chat
 * family's own settings (its model and permission tier, never the project
 * view's), exactly as the app's own New chat does, and `project:ensureInbox`
 * covers the first chat of a launch that has never held one.
 */
export async function openChatUtilitySetupThread(request?: string | null): Promise<Thread> {
  const inbox = await invoke('project:ensureInbox')
  const thread = await invoke('thread:create', {
    projectId: inbox.id,
    providerId: DEFAULT_HARNESS,
    title: UTILITY_SETUP_THREAD_TITLE,
    workingDirectory: '',
    settings: chatEffectiveSettings(threadSettings.lastUsed)
  })
  openSeededSetupThread(thread, inbox, request)
  return thread
}

/** One `thread:create` for all three contexts: the differences are the fields. */
async function createSetupThread(input: {
  project: Project
  title: string
  settings: ReturnType<typeof settingsForNewThread>
  assistantId?: string
  scopeBucketId?: string
}): Promise<Thread> {
  return invoke('thread:create', {
    projectId: input.project.id,
    providerId: input.settings.harnessId,
    title: input.title,
    workingDirectory: input.project.path,
    settings: input.settings,
    ...(input.assistantId ? { assistantId: input.assistantId, scheduled: false } : {}),
    ...(input.scopeBucketId ? { scopeBucketId: input.scopeBucketId } : {})
  })
}

/**
 * Seed the request and open the thread ready to type into.
 *
 * The seed lands in the draft store before the conversation mounts, because the
 * composer reads its draft once at construction. Opening in the owning view is
 * what puts the caret at the end: it remounts the composer, whose autofocus
 * focuses the editor and places the caret after the seeded text.
 */
function openSeededSetupThread(thread: Thread, project: Project, request?: string | null): void {
  rendererRecovery.setDraft(thread.projectId, thread.id, utilitySetupDraft(request))
  workspaceState.openThreadInOwningView(thread, project)
}

/**
 * Open a reviewable setup draft without utility-specific tags or auto-sending.
 *
 * `tag` names a built-in composer tag the setup cannot work without: driving the
 * app's own settings needs the app-control tools, and those reach a turn only
 * through the workstation-control tag (or full access). The tag leads the draft
 * so the request still reads as one sentence the user can edit before sending.
 */
export async function openSetupConversation(
  project: Project | null,
  title: string,
  draft: string,
  tag?: ComposerBuiltInTag['id']
): Promise<Thread> {
  let target = project
  let thread: Thread
  if (target) {
    const selected = workspaceState.selectedThread
    const sibling = selected?.projectId === target.id ? selected : null
    thread = await createSetupThread({
      project: target,
      title,
      settings: withProjectOven(
        settingsForNewThread(sibling, threadSettings.lastUsed),
        target,
        sibling !== null
      ),
      scopeBucketId: workspaceState.activeScopeBucketIdFor(target.id)
    })
  } else {
    target = await invoke('project:ensureInbox')
    thread = await invoke('thread:create', {
      projectId: target.id,
      providerId: DEFAULT_HARNESS,
      title,
      workingDirectory: '',
      settings: chatEffectiveSettings(threadSettings.lastUsed)
    })
  }
  rendererRecovery.setDraft(
    thread.projectId,
    thread.id,
    tag ? `${composerBuiltInTag(tag).token} ${draft}` : draft
  )
  workspaceState.openThreadInOwningView(thread, target)
  return thread
}
