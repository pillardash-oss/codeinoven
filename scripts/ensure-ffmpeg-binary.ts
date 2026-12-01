/**
 * Ensure the FFmpeg binary `ffmpeg-static` depends on is in node_modules.
 *
 * `ffmpeg-static` fetches its binary from a GitHub release asset inside its own
 * `install` script, and that script has no retry: the first dropped connection
 * aborts the whole `bun install`. Nightly #265 lost its Windows (x64) leg that
 * way — release-assets.githubusercontent.com answered with status 618, the
 * script exited 1, and every build step in the job was skipped before anything
 * could be compiled.
 *
 * The package is therefore deliberately absent from `trustedDependencies`, so
 * `bun install` never runs that download and a network blip can no longer fail
 * the dependency install itself. This script runs from `postinstall` instead
 * and downloads the same pinned release through the package's own installer,
 * with the retry-and-backoff treatment `ensure-electron-binary.ts` already gives
 * the Electron download. `install.js` exits immediately when the binary is
 * already in place, so the call costs nothing on a warm node_modules.
 */
import { execFileSync } from 'node:child_process'
import { rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Logger } from '../src/main/system/logger'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const packageDir = join(root, 'node_modules', 'ffmpeg-static')
const installScript = join(packageDir, 'install.js')
const executableName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
const binaryPath = join(packageDir, executableName)

const DOWNLOAD_ATTEMPTS = 4
const RETRY_DELAY_MS = 5000

/** A binary that reports its own version is complete; a partial one cannot. */
function binaryWorks(): boolean {
  try {
    if (!statSync(binaryPath).isFile()) return false
  } catch {
    return false
  }
  try {
    execFileSync(binaryPath, ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

if (!binaryWorks()) {
  // install.js exits as soon as *any* file sits at the destination, so a
  // truncated binary from an earlier failed download has to go first —
  // otherwise every attempt reports success and nothing is repaired.
  rmSync(binaryPath, { force: true })
  Logger.dev('[ensure-ffmpeg-binary] FFmpeg binary missing — downloading pinned release…')
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      execFileSync(process.execPath, [installScript], { stdio: 'inherit' })
      break
    } catch (error) {
      // install.js treats any file at the destination as "installed already",
      // so a truncated download from a dropped connection would be accepted on
      // the next attempt. Remove it before retrying.
      rmSync(binaryPath, { force: true })
      if (attempt === DOWNLOAD_ATTEMPTS) throw error
      Logger.dev(
        `[ensure-ffmpeg-binary] FFmpeg download attempt ${attempt}/${DOWNLOAD_ATTEMPTS} failed; retrying in ${RETRY_DELAY_MS}ms…`,
        error
      )
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS))
    }
  }
  if (!binaryWorks()) {
    throw new Error(
      `[ensure-ffmpeg-binary] The FFmpeg download finished but ${binaryPath} is not a working binary.`
    )
  }
  Logger.dev('[ensure-ffmpeg-binary] FFmpeg binary restored.')
}
