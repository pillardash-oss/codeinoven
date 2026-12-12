import type { PromptAttachment } from '../../../lib/types'
import { resolveFastModelId } from '../../../lib/fast-inference'
import type { SendPromptOptions } from '../driver.interface'
import { materializeAttachment } from '../attachment-data-url'
import {
  isDocumentAttachment,
  formatDocumentAsText,
  readDocumentText
} from '../document-attachment'
import { formatSvgAsText, isSvgAttachment, readSvgAttachmentText } from '../svg-attachment'
import { formatTextAsText, isTextAttachment, readTextAttachment } from '../text-attachment'
import { attachmentReference } from '../attachment-reference'
import { opencodePermissionTools } from './opencode-models'

/** Media families the OpenCode backend can hand to a model as a file part. */
const NATIVE_FILE_MIME_PREFIXES = ['image/', 'audio/', 'video/']

/** Whether a file part for this attachment survives the trip to the model. */
function isNativeFileAttachment(attachment: PromptAttachment): boolean {
  const mime = attachment.mime.toLowerCase().split(';', 1)[0] ?? ''
  return NATIVE_FILE_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix))
}

/**
 * Text fallback for an attachment the backend cannot carry as a file part.
 *
 * The reference names the file, its media type and where it lives, and tells
 * the model to open it with its own tools, so an opaque attachment (a SQLite
 * database, an archive, an unknown binary) is at least discoverable instead of
 * being dropped silently.
 */
async function opaqueAttachmentText(attachment: PromptAttachment): Promise<string> {
  try {
    return await attachmentReference(attachment)
  } catch {
    const name = attachment.filename ?? attachment.url
    return `Attached file: ${name}\nMIME type: ${attachment.mime}\nThe file could not be resolved for this turn.`
  }
}

/**
 * Build OpenCode prompt parts, inlining SVG, text, and document attachments as
 * text because the backend's default decoder cannot rasterize them, and naming
 * every other opaque attachment in text because the backend carries only media
 * file parts into the prompt.
 *
 * An embedded `data:` payload or a remote `http(s)` source is staged in
 * `scratchDirectory` first and dispatched as a file part: the backend resolves a
 * file part's URL with `Bun.file`, which reads the whole `data:...` or
 * `http://...` string as a filesystem path and fails with ENOENT before the
 * model ever sees the image.
 */
export async function buildOpenCodePromptParts(
  attachments: readonly PromptAttachment[],
  scratchDirectory?: string
): Promise<Array<Record<string, unknown>>> {
  const parts: Array<Record<string, unknown>> = []
  for (const attachment of attachments) {
    if (isSvgAttachment(attachment)) {
      // The opencode backend rasterizes image parts and its default decoder
      // cannot decode SVG, so inline the raw markup as text instead.
      const content = await readSvgAttachmentText(attachment)
      if (content !== null) {
        parts.push({ type: 'text', text: formatSvgAsText(attachment, content) })
        continue
      }
    }
    if (isTextAttachment(attachment)) {
      // Some providers reject file parts whose media type they do not
      // support (e.g. application/json), so inline text-ish content instead.
      const content = await readTextAttachment(attachment)
      if (content !== null) {
        parts.push({ type: 'text', text: formatTextAsText(attachment, content) })
        continue
      }
    }
    if (isDocumentAttachment(attachment)) {
      const content = await readDocumentText(attachment)
      if (content !== null) {
        parts.push({ type: 'text', text: formatDocumentAsText(attachment, content) })
        continue
      }
    }
    if (!isNativeFileAttachment(attachment)) {
      // The backend only makes image, audio and video file parts part of the
      // prompt; anything else (an `application/octet-stream` database, an
      // archive) is discarded before the model sees it, so name the file in
      // text instead. Its source is never staged: the reference reports the
      // attachment itself, and staging would relabel a `data:` payload as an
      // image it is not.
      parts.push({ type: 'text', text: await opaqueAttachmentText(attachment) })
      continue
    }
    const resolved =
      scratchDirectory === undefined
        ? attachment
        : await materializeAttachment(attachment, scratchDirectory)
    parts.push({
      type: 'file',
      mime: resolved.mime,
      url: resolved.url,
      filename: resolved.filename
    })
  }
  return parts
}

/** Assemble the OpenCode `prompt_async` request body for a turn. */
export function buildOpenCodePromptBody(
  opts: SendPromptOptions,
  parts: Array<Record<string, unknown>>
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    variant: opts.settings.thinkingLevel,
    parts
  }
  if (opts.userMessageId) {
    body['messageID'] = opts.userMessageId
  }
  const model = {
    providerId: opts.settings.providerId,
    modelId: resolveFastModelId(opts.settings.modelId, opts.settings.inferenceMode)
  }
  if (model.providerId && model.modelId) {
    body['model'] = {
      providerID: model.providerId,
      modelID: model.modelId
    }
  }
  if (opts.systemPrompt) {
    body['system'] = opts.systemPrompt
  }
  const tools = opencodePermissionTools(opts)
  if (tools !== undefined) {
    body['tools'] = tools
  }
  if (opts.agent) {
    body['agent'] = opts.agent
  }
  if (opts.structuredOutput) {
    body['format'] = {
      type: 'json_schema',
      schema: opts.structuredOutput.schema,
      retryCount: opts.structuredOutput.retryCount
    }
  }
  return body
}
