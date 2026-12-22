import {
  isAudioMime,
  isDocumentPreviewPath,
  isHtmlPreviewPath,
  isImageMime,
  isJsonPreviewPath,
  isMarkdownPreviewPath,
  isSvgMime,
  isVideoMime,
  mimeFromPath
} from '$lib/mime'

export interface FilePreviewFlags {
  markdown: boolean
  html: boolean
  json: boolean
  pdf: boolean
  image: boolean
  svg: boolean
  video: boolean
  audio: boolean
  document: boolean
}

const NO_PREVIEW: FilePreviewFlags = {
  markdown: false,
  html: false,
  json: false,
  pdf: false,
  image: false,
  svg: false,
  video: false,
  audio: false,
  document: false
}

export function filePreviewFlags(path: string | null): FilePreviewFlags {
  if (!path) return NO_PREVIEW
  const mime = mimeFromPath(path)
  return {
    markdown: isMarkdownPreviewPath(path),
    html: isHtmlPreviewPath(path),
    json: isJsonPreviewPath(path),
    pdf: /\.pdf$/iu.test(path),
    image: isImageMime(mime),
    svg: isSvgMime(mime),
    video: isVideoMime(mime),
    audio: isAudioMime(mime),
    document: isDocumentPreviewPath(path)
  }
}

/** Name of the preview renderer for the active file; keeps the Eye toggle's
 *  labels identical in the inline and fullscreen toolbars. */
export function previewKindLabel(flags: FilePreviewFlags): string {
  if (flags.pdf) return 'PDF'
  if (flags.video) return 'Video'
  if (flags.audio) return 'Audio'
  if (flags.document) return 'Document'
  if (flags.html) return 'HTML'
  if (flags.json) return 'JSON'
  if (flags.image) return 'Image'
  return 'Markdown'
}

export function hasAnyPreview(flags: FilePreviewFlags): boolean {
  return (
    flags.markdown ||
    flags.html ||
    flags.json ||
    flags.pdf ||
    flags.image ||
    flags.video ||
    flags.audio ||
    flags.document
  )
}

/**
 * Whether the preview can carry annotations. Only rendered Markdown can: it is
 * the one preview whose content lives in the reader's own DOM with the document
 * it annotates. JSON is rendered text too, but it is a formatted view of the
 * file's data rather than a prose document a note is anchored to.
 */
export function canAnnotateDocument(flags: FilePreviewFlags): boolean {
  return flags.markdown
}
