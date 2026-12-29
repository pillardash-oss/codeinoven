/// <reference types="vite/client" />

import bloodFileIcon from './blood-file-icon.svg?raw'

/**
 * File-type icons for languages the shared icon library does not know yet.
 *
 * The Blood icon is the official mark from the Blood language project
 * (https://github.com/anomalyco/blood, site/public/favicon.svg), kept here
 * instead of forking the generated `@baybreezy/file-extension-icon` bundle.
 * Vite's `?raw` import keeps the SVG as its source of truth and inlines it into
 * the renderer chunk, so no extra runtime request is made.
 */
function svgToDataUri(svg: string): string {
  let binary = ''
  for (const byte of new TextEncoder().encode(svg)) binary += String.fromCharCode(byte)
  return `data:image/svg+xml;base64,${btoa(binary)}`
}

const BLOOD_ICON_DATA_URI = svgToDataUri(bloodFileIcon.trimEnd())

const FILE_ICON_OVERRIDES: Readonly<Record<string, string>> = {
  blood: BLOOD_ICON_DATA_URI
}

/** Resolve a custom icon for a file extension missing from the icon library. */
export function getFileIconOverrideDataUri(path: string): string | null {
  const name = path.split(/[\\/]/).at(-1) ?? path
  const dotIndex = name.lastIndexOf('.')
  if (dotIndex < 0) return null
  const extension = name.slice(dotIndex + 1).toLocaleLowerCase()
  return FILE_ICON_OVERRIDES[extension] ?? null
}
