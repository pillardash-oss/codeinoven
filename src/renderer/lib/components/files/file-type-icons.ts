import { CIO_ICON_DATA_URI, getCioIconMarkup, isCioFolderName } from './cio-folder-icons'
import { getFileIconOverrideDataUri } from './file-icon-overrides'

type FileExtensionIcons = typeof import('@baybreezy/file-extension-icon')

let iconLibraryPromise: Promise<FileExtensionIcons> | null = null

/** The icon database is several megabytes of generated SVG mappings. Keep it
 * outside the desktop startup closure and load it only when a file/folder icon
 * is actually visible. The shared promise coalesces simultaneous tree rows. */
function loadIconLibrary(): Promise<FileExtensionIcons> {
  iconLibraryPromise ??= import('@baybreezy/file-extension-icon')
  return iconLibraryPromise
}

// Base64-encoding the resolved SVG on every render is wasteful for file trees
// with many rows, so cache resolved data-URIs keyed by the raw input.
const fileCache = new Map<string, string | null>()
const folderCache = new Map<string, string | null>()
const inlineFileCache = new Map<string, string>()
const inlineFolderCache = new Map<string, string>()

/**
 * Resolve a VSCode Icons data-URI for a file path (matched by exact filename or
 * extension), or `null` when only the generic file icon applies   letting the
 * caller fall back to a category-based Lucide icon.
 */
export async function getFileTypeIconDataUri(path: string): Promise<string | null> {
  const cached = fileCache.get(path)
  if (cached !== undefined) return cached
  const override = getFileIconOverrideDataUri(path)
  if (override) {
    fileCache.set(path, override)
    return override
  }
  const { getVSIFileIcon } = await loadIconLibrary()
  const icon = getVSIFileIcon(path)
  const generic = getVSIFileIcon('__codeinoven__no_specific_icon__')
  const result = icon === generic ? null : icon
  fileCache.set(path, result)
  return result
}

/**
 * Resolve a VSCode Icons data-URI for a folder name (matched by folder name,
 * e.g. `node_modules`, `src`, `api`), or `null` when only the generic folder
 * icon applies   letting the caller fall back to a Lucide folder icon.
 *
 * The `.cio` scratch folder carries the CodeInOven app icon instead of a folder
 * glyph: a collapsed and an expanded `.cio` folder are the same folder either
 * way, so `open` does not change the icon.
 */
export async function getFolderTypeIconDataUri(name: string, open = false): Promise<string | null> {
  if (isCioFolderName(name)) return CIO_ICON_DATA_URI
  const key = `${open ? 'open' : 'closed'}:${name}`
  const cached = folderCache.get(key)
  if (cached !== undefined) return cached
  const { getVSIFolderIcon } = await loadIconLibrary()
  const icon = getVSIFolderIcon(name, open)
  const generic = getVSIFolderIcon('__codeinoven__no_specific_icon__', open)
  const result = icon === generic ? null : icon
  folderCache.set(key, result)
  return result
}

/** Resolve the complete colored file icon used by compact inline badges. */
export async function getInlineFileTypeIconDataUri(path: string): Promise<string> {
  const cached = inlineFileCache.get(path)
  if (cached) return cached
  const override = getFileIconOverrideDataUri(path)
  if (override) {
    inlineFileCache.set(path, override)
    return override
  }
  const { getVSIFileIcon } = await loadIconLibrary()
  const icon = getVSIFileIcon(path)
  inlineFileCache.set(path, icon)
  return icon
}

/** Inline-SVG variant of `getInlineFileTypeIconDataUri` for badge renderers
 *  that must inject raw markup (e.g. theme-aware inline SVG icons). */
export async function getInlineFileTypeIconSvg(path: string): Promise<string> {
  return dataUriToSvg(await getInlineFileTypeIconDataUri(path))
}

/** Resolve the complete colored folder icon used by compact inline badges. */
export async function getInlineFolderTypeIconDataUri(name: string): Promise<string> {
  if (isCioFolderName(name)) return CIO_ICON_DATA_URI
  const cached = inlineFolderCache.get(name)
  if (cached) return cached
  const { getVSIFolderIcon } = await loadIconLibrary()
  const icon = getVSIFolderIcon(name)
  inlineFolderCache.set(name, icon)
  return icon
}

/** Inline-SVG variant of `getInlineFolderTypeIconDataUri`.
 *
 * The icon library's own entries are base64 `data:` URIs, which `dataUriToSvg`
 * decodes back to markup. The CodeInOven app icon is not one of them: it carries
 * live gradient ids, so it is built by `getCioIconMarkup` instead of being
 * decoded from a shared `data:` URI whose ids would collide across instances. */
export async function getInlineFolderTypeIconSvg(name: string): Promise<string> {
  if (isCioFolderName(name)) return getCioIconMarkup()
  return dataUriToSvg(await getInlineFolderTypeIconDataUri(name))
}

/** Decode a base64 `data:image/svg+xml` URI (the icon library's format) back
 *  to raw SVG markup, tolerating already-raw input by returning it as-is. */
function dataUriToSvg(icon: string): string {
  const base64Prefix = 'data:image/svg+xml;base64,'
  if (!icon.startsWith(base64Prefix)) return icon
  return new TextDecoder().decode(
    Uint8Array.from(atob(icon.slice(base64Prefix.length)), (c) => c.charCodeAt(0))
  )
}
