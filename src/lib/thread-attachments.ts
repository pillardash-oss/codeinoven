import type { AgentMessage, ThreadAttachmentSummary } from './types'

/**
 * Every file part carried by the given messages, flattened in transcript order.
 * Only `file` parts are collected: raw HTML/SVG artifacts are markdown text
 * parts and therefore never enter attachment navigation.
 */
export function summarizeThreadAttachments(
  messages: readonly AgentMessage[]
): ThreadAttachmentSummary[] {
  const attachments: ThreadAttachmentSummary[] = []
  for (const message of messages) {
    const annotatable = message.inlineArtifact === true
    for (const part of message.parts) {
      if (part.type !== 'file') continue
      attachments.push({
        messageId: message.id,
        url: part.url,
        filename: part.filename ?? part.url.split('/').pop() ?? 'file',
        mime: part.mime,
        annotatable
      })
    }
  }
  return attachments
}
