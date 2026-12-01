/**
 * The page an inline artifact becomes when it is opened in a browser.
 *
 * In the conversation an artifact is mounted in the app's own document (a
 * shadow root or a sandboxed frame), so nothing in it can reach a real page.
 * "Open in browser" hands the artifact to the thread browser, where it is a
 * document of its own with its own scripts and styles, exactly as its author
 * wrote them. This module is the one place that turns artifact source into
 * that document, so the source stays whole instead of being sanitized twice.
 *
 * Two kinds arrive here:
 *
 * - an HTML artifact is usually a fragment of markup, so a fragment is wrapped
 *   in the smallest document that gives it a `head` and a `body`; a source that
 *   already states its own document is served untouched.
 * - an SVG artifact is a picture with no page around it, so it is wrapped in a
 *   document that fills the window and centres it, the way the conversation
 *   draws it.
 */

/** The artifact kinds that can be opened as a browser page. */
export type ArtifactPreviewKind = 'html' | 'svg'

/**
 * Whether artifact source already states a whole document.
 *
 * A doctype or an `<html>` root is the author saying "this is the page"; every
 * other HTML artifact is a fragment. The test reads the first markup rather
 * than the whole source, so a commented-out `<html>` never counts.
 */
function isCompleteDocument(source: string): boolean {
  const leading = source
    .replace(/^\s+/u, '')
    .replace(/^<!--[\s\S]*?-->\s*/u, '')
    .replace(/^\s+/u, '')
  return /^(?:<!doctype\s+html\b[^>]*>\s*)?<html\b/iu.test(leading)
}

/** The document head shared by both wrappers. */
function wrapperHead(title: string, style: string): string {
  return [
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    style === '' ? '' : `<style>${style}</style>`,
    '</head>'
  ]
    .filter((line) => line !== '')
    .join('\n')
}

/**
 * The page for one artifact, as the browser should show it.
 *
 * The source is never escaped or rewritten: an artifact that opens in a browser
 * opens as the thing its author wrote.
 */
export function artifactPreviewPage(kind: ArtifactPreviewKind, code: string): string {
  const source = code.trim()
  if (isCompleteDocument(source)) return source
  if (kind === 'html') {
    return [
      '<!doctype html>',
      '<html lang="en">',
      wrapperHead('HTML artifact', ''),
      '<body>',
      source,
      '</body>',
      '</html>',
      ''
    ].join('\n')
  }
  return [
    '<!doctype html>',
    '<html lang="en">',
    wrapperHead(
      'SVG artifact',
      'html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center}svg{max-width:100%;max-height:100%}'
    ),
    '<body>',
    source,
    '</body>',
    '</html>',
    ''
  ].join('\n')
}
