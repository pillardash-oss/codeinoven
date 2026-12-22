import { attachmentPreviewKind } from '$lib/mime'
import type { AgentMessage } from '$shared/types'
import type { PreviewableFilePart } from './ThreadView-types'

/**
 * Every file part of `msg` that the fullscreen preview can render, in the
 * order the message shows them. A part with no preview is left out, so
 * navigation never lands on an empty frame.
 */
export function previewableFilePartsOfMessage(msg: AgentMessage): PreviewableFilePart[] {
  const items: PreviewableFilePart[] = []
  for (const part of msg.parts) {
    if (part.type !== 'file') continue
    const filename = part.filename ?? part.url.split('/').pop() ?? 'file'
    const kind = attachmentPreviewKind(part.mime, filename)
    if (!kind) continue
    items.push({
      url: part.url,
      filename,
      mime: part.mime,
      media: kind === 'image' || kind === 'video' || kind === 'audio',
      messageId: msg.id,
      annotatable: msg.inlineArtifact === true
    })
  }
  return items
}

/**
 * Every previewable file part in the thread, across all turns, in transcript
 * order. This is the walk the fullscreen viewer steps through: the message the
 * user opened is one stop in the conversation, not the whole list. Raw
 * HTML/SVG artifacts are text parts, not file parts, so they never enter it.
 */
export function previewableThreadFileParts(
  messages: readonly AgentMessage[]
): PreviewableFilePart[] {
  return messages.flatMap((message) => previewableFilePartsOfMessage(message))
}
