import type { NotificationSource } from '$shared/ipc-contract'
import type { ToastOverlaySubject } from '$shared/browser-overlay'
import { assistantAccentColor, getAssistantIcon } from './assistant-icons'
import { assistants } from './stores/assistants.svelte'
import { scopeState } from './stores/scope.svelte'

/** The fields a notification needs to resolve the mark and name it wears. */
export interface NotificationSubjectInput {
  source: NotificationSource
  projectId: string
  projectName: string
  assistantId?: string
}

const ASSISTANT_FALLBACK_NAME = 'Assistant'

function projectSubject(input: NotificationSubjectInput): ToastOverlaySubject {
  const record = scopeState.projectRecords.find((project) => project.id === input.projectId)
  const hasOwnIcon =
    record !== undefined && Boolean(record.icon || record.iconType || record.customSvg)
  const iconUrl = hasOwnIcon
    ? (scopeState.projects.find((project) => project.id === input.projectId)?.iconUrl ?? null)
    : null
  return {
    kind: 'project',
    name: input.projectName || record?.name || 'Project',
    iconUrl
  }
}

function assistantSubject(input: NotificationSubjectInput): ToastOverlaySubject {
  const assistant = input.assistantId
    ? (assistants.assistants.find((candidate) => candidate.id === input.assistantId) ?? null)
    : null
  return {
    kind: 'assistant',
    name: assistant?.name?.trim() || input.projectName || ASSISTANT_FALLBACK_NAME,
    iconUrl: assistant
      ? getAssistantIcon(assistant, assistants.iconUrls.get(assistant.id) ?? null)
      : null,
    ...(assistant ? { color: assistantAccentColor(assistant) } : {})
  }
}

/**
 * Resolve the mark and name a notification wears at its bottom edge.
 *
 * Projects use their real icon when they have one and fall back to the plain
 * folder mark otherwise. Assistants use their own icon or the app's assistant
 * mark tinted with the assistant colour. Chats and browser conversations wear
 * the app's monochrome handles, and a temporary chat names itself rather than
 * pretending to be its parent project.
 */
export function notificationSubjectFor(input: NotificationSubjectInput): ToastOverlaySubject {
  if (input.source === 'assistant') return assistantSubject(input)
  if (input.source === 'browser') {
    return { kind: 'browser', name: input.projectName || 'Browser' }
  }
  if (input.source === 'temporary-chat') {
    return { kind: 'chat', name: 'Temporary chat' }
  }
  if (input.source === 'chat') {
    return { kind: 'chat', name: input.projectName || 'Chat' }
  }
  return projectSubject(input)
}
