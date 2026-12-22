import { toPosixPath } from '$shared/paths'

const EXTENSION_MIME_MAP: Record<string, string> = {
  // Images
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  // Documents
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  md: 'text/markdown',
  xml: 'application/xml',
  yaml: 'application/x-yaml',
  yml: 'application/x-yaml',
  // Videos
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  ogv: 'video/ogg',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  // Audio
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  flac: 'audio/flac',
  aac: 'audio/aac',
  opus: 'audio/opus',
  weba: 'audio/webm',
  // Archives
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  // Code
  js: 'application/javascript',
  ts: 'application/typescript',
  jsx: 'application/javascript',
  tsx: 'application/typescript',
  css: 'text/css',
  html: 'text/html',
  htm: 'text/html',
  py: 'text/x-python',
  rb: 'text/x-ruby',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  sh: 'application/x-sh',
  bash: 'application/x-sh',
  // Fonts
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf'
}

export function mimeFromPath(filePath: string, fallback = 'application/octet-stream'): string {
  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  return EXTENSION_MIME_MAP[ext] ?? fallback
}

export function isImageMime(mime: string): boolean {
  return mime.startsWith('image/')
}

/** SVG is `image/svg+xml`. It streams through `appfile://` like any other image
 *  and is only ever mounted in an `<img>`, which never runs its scripts; the
 *  response also carries a `default-src 'none'` CSP. */
export function isSvgMime(mime: string): boolean {
  return mime === 'image/svg+xml'
}

/** Convert an absolute local file path into a `file://` URL for renderer use.
 *  Segments are percent-encoded so `#`, `?`, `%`, and spaces survive. UNC
 *  paths (rare for local attachments) keep their leading slashes; a fully
 *  WHATWG-correct UNC `file://host/share` form would need host-aware
 *  decoding in `fileUrlToPath` and is out of scope here. */
export function pathToFileUrl(path: string): string {
  const normalized = toPosixPath(path)
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`
  const encoded = withLeadingSlash
    .split('/')
    .map((segment) => (segment ? encodeURIComponent(segment) : segment))
    .join('/')
  return `file://${encoded}`
}

/** Convert a `file://` URL back into an absolute local file path. */
export function fileUrlToPath(url: string): string {
  // `file:///Users/…` is `file://` + `/Users/…`   the path's leading slash
  // starts at index 7, so slice(7) keeps it. Slicing 8 (`file:///`) would
  // drop the leading slash and turn the absolute path into a broken relative
  // path that readFile() cannot resolve.
  const encodedPath = url.startsWith('file://') ? url.slice('file://'.length) : url
  try {
    return decodeURIComponent(encodedPath)
  } catch {
    return encodedPath
  }
}

export function isVideoMime(mime: string): boolean {
  return mime.startsWith('video/')
}

export function isAudioMime(mime: string): boolean {
  return mime.startsWith('audio/')
}

export function isPdfMime(mime: string): boolean {
  return mime === 'application/pdf'
}

export function isMarkdownMime(mime: string): boolean {
  return mime === 'text/markdown' || mime === 'text/x-markdown'
}

export function isPlainTextMime(mime: string): boolean {
  return mime === 'text/plain'
}

const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|m4v|webm|mov|avi|mkv|mpeg|mpg|ogv)$/iu
const AUDIO_EXTENSION_PATTERN = /\.(?:mp3|wav|ogg|oga|m4a|flac|aac|opus|weba)$/iu

/** Filename extensions treated as readable text/raw attachments. Mirrors the
 *  extensions the harness drivers inline as text so the preview and the model
 *  stay consistent. */
const TEXT_EXTENSION_PATTERN =
  /\.(?:txt|text|log|md|mdown|markdown|json|jsonc|jsonl|js|mjs|cjs|jsx|ts|tsx|css|scss|html|htm|py|rb|go|rs|java|sh|bash|zsh|yaml|yml|toml|xml|sql|ini|cfg|conf|properties|env|svelte|vue)$/iu
const CSV_EXTENSION_PATTERN = /\.(?:csv|tsv)$/iu

/** The kind of inline preview a chat attachment supports, or `null` when the
 *  file type has no renderer (images render as `<img>`, PDF and converted
 *  document content (DOCX, DOC, ODT, PPTX, XLSX, XLS, ODS, CSV/TSV) in
 *  isolated frames, video/audio via the native media elements, markdown via
 *  `MarkdownView`, plain text raw). Filename extensions provide a fallback for
 *  files whose reported mime is `application/octet-stream` or empty. */
export type AttachmentPreviewKind =
  'image' | 'pdf' | 'document' | 'video' | 'audio' | 'markdown' | 'text'

export function attachmentPreviewKind(
  mime: string,
  filename: string
): AttachmentPreviewKind | null {
  if (isImageMime(mime)) return 'image'
  if (isVideoMime(mime) || VIDEO_EXTENSION_PATTERN.test(filename)) return 'video'
  if (isAudioMime(mime) || AUDIO_EXTENSION_PATTERN.test(filename)) return 'audio'
  if (isPdfMime(mime) || /\.pdf$/iu.test(filename)) return 'pdf'
  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime === 'application/msword' ||
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    mime === 'application/vnd.oasis.opendocument.text' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.oasis.opendocument.spreadsheet' ||
    /\.(?:docx|doc|odt|pptx|xlsx|xls|ods)$/iu.test(filename)
  ) {
    return 'document'
  }
  if (
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values' ||
    CSV_EXTENSION_PATTERN.test(filename)
  ) {
    return 'document'
  }
  if (isMarkdownMime(mime) || /\.(?:md|mdown|markdown)$/iu.test(filename)) return 'markdown'
  if (isPlainTextMime(mime) || TEXT_EXTENSION_PATTERN.test(filename)) return 'text'
  return null
}

export function isDocMime(mime: string): boolean {
  return (
    mime.startsWith('application/vnd.openxmlformats-officedocument') ||
    mime === 'application/msword'
  )
}

const DOCUMENT_PREVIEW_EXTENSION_PATTERN = /\.(?:docx|doc|odt|pptx|xlsx|xls|ods|csv|tsv)$/iu

/** True when the mime is one of the converted-document preview types (Office
 *  documents and delimited data). Such files must never be loaded as text. */
export function isDocumentPreviewMime(mime: string): boolean {
  return (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    mime === 'application/msword' ||
    mime === 'application/vnd.oasis.opendocument.text' ||
    mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation' ||
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    mime === 'application/vnd.ms-excel' ||
    mime === 'application/vnd.oasis.opendocument.spreadsheet' ||
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values'
  )
}

/** True when the project-relative path can be rendered as converted document
 *  HTML in the files panel (Office documents and delimited data). Conversion
 *  runs in the main process via `file:readDocumentPreview`. */
export function isDocumentPreviewPath(path: string): boolean {
  return DOCUMENT_PREVIEW_EXTENSION_PATTERN.test(path)
}

const MARKDOWN_PREVIEW_EXTENSION_PATTERN = /\.(?:md|mdown|markdown)$/iu
const HTML_PREVIEW_EXTENSION_PATTERN = /\.(?:html|htm)$/iu
const JSON_PREVIEW_EXTENSION_PATTERN = /\.(?:json|jsonc)$/iu

/** True when the files panel renders this path as Markdown. Such a file is the
 *  only preview that can carry annotations: it is rendered as selectable text in
 *  the panel, while every other preview is a sandboxed frame or a media surface.
 *  Used to keep a document view sticky while navigating file lists. */
export function isMarkdownPreviewPath(path: string): boolean {
  return MARKDOWN_PREVIEW_EXTENSION_PATTERN.test(path)
}

/** True when the files panel can render this path as a sanitized HTML document.
 *  HTML files are never loaded as real documents (they are project-controlled
 *  active content); the panel mounts `htmlPreviewFrame()` output in a frame
 *  with `sandbox=""`. */
export function isHtmlPreviewPath(path: string): boolean {
  return HTML_PREVIEW_EXTENSION_PATTERN.test(path)
}

/** True when the files panel can render this path as beautified JSON. JSONC is
 *  included because the formatter preserves comments while laying the document
 *  out like JSON. */
export function isJsonPreviewPath(path: string): boolean {
  return JSON_PREVIEW_EXTENSION_PATTERN.test(path)
}

/** True when the files panel can render this path in preview mode (image or
 *  SVG, PDF, video, audio, converted Office/CSV document, Markdown, HTML or
 *  JSON).
 *  Used to keep the viewer's preview mode sticky while navigating file lists. */
export function supportsFilePreview(path: string): boolean {
  const mime = mimeFromPath(path)
  return (
    isImageMime(mime) ||
    isPdfMime(mime) ||
    isVideoMime(mime) ||
    isAudioMime(mime) ||
    isDocumentPreviewPath(path) ||
    isMarkdownPreviewPath(path) ||
    isHtmlPreviewPath(path) ||
    isJsonPreviewPath(path)
  )
}
