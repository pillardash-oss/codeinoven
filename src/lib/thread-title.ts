/**
 * The text a thread's title is derived from when the user has not named it.
 *
 * A first message is not always words. It can carry an annotation the user
 * marked on a document, a response selection or an element comment, and it can
 * carry files, images, audio or video with no text at all. Deriving the title
 * from the message text alone left every such thread reading "New Thread", and
 * several of them were indistinguishable in the sidebar.
 *
 * The order is the user's own: words first, then the attached annotation, then
 * an attachment. An annotation is named by its comment when it has one, because
 * that is the user's own words, and by the marked passage otherwise.
 */
export interface ThreadTitleSource {
  /** What the user typed. */
  text?: string | null
  /** Annotations attached to the message (a selection, a document passage, an element). */
  references?:
    | readonly {
        comment?: string | null
        text?: string | null
      }[]
    | null
  /** Files, images, audio or video attached to the message. */
  attachments?:
    | readonly {
        filename?: string | null
        mime?: string | null
      }[]
    | null
}

/** Media types whose attachment is a picture, a sound or a film rather than a document. */
const MEDIA_MIME = /^(?:image|audio|video)\//iu

/** The label a named attachment contributes: its filename as the user sees it. */
function attachmentLabel(attachment: {
  filename?: string | null
  mime?: string | null
}): string | null {
  const filename = attachment.filename?.trim()
  if (filename) return filename
  if (MEDIA_MIME.test(attachment.mime ?? '')) return 'Attached media'
  return null
}

/**
 * The best title seed for a message, or the empty string when it carries
 * nothing nameable. Callers apply their own truncation: the sidebar caps a
 * label at 48 characters while a stored title keeps 200.
 */
export function threadTitleSeed(source: ThreadTitleSource): string {
  const text = source.text?.trim() ?? ''
  if (text) return text
  for (const reference of source.references ?? []) {
    const annotation = reference.comment?.trim() || reference.text?.trim()
    if (annotation) return annotation
  }
  const attachments = source.attachments ?? []
  for (const attachment of attachments) {
    const label = attachmentLabel(attachment)
    if (label) return label
  }
  if (attachments.length > 0) return 'Attached file'
  return ''
}
