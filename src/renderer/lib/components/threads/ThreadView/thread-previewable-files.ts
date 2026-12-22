import { attachmentPreviewKind } from '$lib/mime'
import type { AgentMessage, ThreadAttachmentSummary } from '$shared/types'
import type { PreviewableFilePart } from './ThreadView-types'

function previewableItem(summary: ThreadAttachmentSummary): PreviewableFilePart | null {
  const kind = attachmentPreviewKind(summary.mime, summary.filename)
  if (!kind) return null
  return {
    url: summary.url,
    filename: summary.filename,
    mime: summary.mime,
    media: kind === 'image' || kind === 'video' || kind === 'audio',
    messageId: summary.messageId,
    annotatable: summary.annotatable
  }
}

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
    const item = previewableItem({
      messageId: msg.id,
      url: part.url,
      filename,
      mime: part.mime,
      annotatable: msg.inlineArtifact === true
    })
    if (item) items.push(item)
  }
  return items
}

/** Keep only the persisted file parts that have a fullscreen preview. */
export function previewableFilePartsFromSummaries(
  summaries: readonly ThreadAttachmentSummary[]
): PreviewableFilePart[] {
  const items: PreviewableFilePart[] = []
  for (const summary of summaries) {
    const item = previewableItem(summary)
    if (item) items.push(item)
  }
  return items
}

/** Combine persisted history with live/loaded items, persisted order first and
 *  live-only attachments (still pending in the renderer) appended at the end. */
export function mergePreviewableFileParts(
  persisted: readonly PreviewableFilePart[],
  live: readonly PreviewableFilePart[]
): PreviewableFilePart[] {
  const seen = new Set<string>()
  const merged: PreviewableFilePart[] = []
  for (const item of [...persisted, ...live]) {
    const key = `${item.messageId}\u0000${item.url}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(item)
  }
  return merged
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
