import { existsSync } from 'node:fs'
import { extname, join } from 'node:path'
import { safeBasename } from './browser-validation'

/**
 * Where a download the agent started is written, with no dialog.
 *
 * A save dialog asks the user a question in the middle of the agent's work: it
 * is a window on top of whatever they were doing, for a file the agent asked
 * for, on a page the agent is driving. So a download from an agent-driven page
 * goes straight into the conversation's own scratch pad, under `downloads/`, and
 * the record carries the path so the agent can read the file on its next call and
 * the user can open it from the download list.
 *
 * The folder is the scratch pad the agent already owns (`<workspace>/.cio/tmp`),
 * so the file is inside the directory the thread may write, appears in the file
 * tree, and is cleaned up with the rest of the scratch work when the user asks.
 */

/** Subfolder of a thread's scratch pad that receives agent downloads. */
export const AGENT_DOWNLOAD_FOLDER = 'downloads'

/**
 * The exact path one agent download is saved to.
 *
 * A second download of the same name never overwrites the first: Chrome numbers
 * the duplicates (`report.pdf`, `report (2).pdf`) and a file the agent is still
 * reading must not change under it. The name is reduced to a basename first, so
 * a `Content-Disposition` filename with a path in it can never escape the folder.
 */
export function agentDownloadPath(
  scratchDirectory: string,
  filename: string,
  exists: (path: string) => boolean = existsSync
): string {
  const folder = join(scratchDirectory, AGENT_DOWNLOAD_FOLDER)
  const safeName = safeBasename(filename)
  const base = safeName || 'download'
  const extension = extname(base)
  const stem = extension.length > 0 ? base.slice(0, -extension.length) : base
  let candidate = join(folder, base)
  if (!exists(candidate)) return candidate
  for (let copy = 2; copy <= 999; copy += 1) {
    candidate = join(folder, `${stem} (${copy})${extension}`)
    if (!exists(candidate)) return candidate
  }
  return join(folder, `${stem} (${Date.now()})${extension}`)
}
