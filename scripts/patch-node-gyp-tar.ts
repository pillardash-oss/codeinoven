#!/usr/bin/env bun
/**
 * Patch node-gyp's tarball extraction for tar 8.
 *
 * This repo overrides `tar` to 8.1.3 because every tar 7.x release is covered by
 * unpatched high-severity advisories, and the audit gate rejects them. node-gyp
 * 12.4.0 (pulled in by @electron/rebuild) still expects tar 7: its header
 * download does
 *
 *   await pipeline(res.body, new ShaSum(...), tar.extract({ strip: 1, ... }))
 *
 * where `tar.extract()` returned a writable stream. tar 8 replaced that with a
 * promise that consumes `input` or `file`, so the pipeline call throws
 * `TypeError: extract needs input or file` and the better-sqlite3 rebuild fails.
 * Cached headers hide it on a developer machine, but a fresh runner has no cache,
 * so CI dies in postinstall.
 *
 * The file-based branch further down (`tar.extract({ file: tarPath, ... })`) still
 * works in tar 8 and is left untouched. This patch rewrites only the streaming
 * branch: extract from a PassThrough fed by the checksum pipeline, so the content
 * checksum is still recorded while the headers are unpacked.
 *
 * Remove this patch once node-gyp depends on tar 8 and handles the new API.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'

const projectRoot = resolve(import.meta.dirname ?? '.', '..')

const installPaths = [
  resolve(projectRoot, 'node_modules/node-gyp/lib/install.js'),
  resolve(projectRoot, 'node_modules/@electron/rebuild/node_modules/node-gyp/lib/install.js')
].filter((installPath) => existsSync(installPath))

if (installPaths.length === 0) {
  process.stdout.write('[patch-node-gyp-tar] node-gyp not installed; skipping\n')
  process.exit(0)
}

const importTarget = "const { Transform, promises: { pipeline } } = require('stream')"
const importReplacement =
  "const { Transform, PassThrough, promises: { pipeline } } = require('stream')"

const extractTarget = `            await pipeline(
              res.body,
              // content checksum
              new ShaSum((_, checksum) => {
                const filename = path.basename(release.tarballUrl).trim()
                contentShasums[filename] = checksum
                log.verbose('content checksum', filename, checksum)
              }),
              tar.extract({
                strip: 1,
                cwd: tarExtractDir,
                filter: isValid,
                onwarn
              })
            )`

const extractReplacement = `            const tarInput = new PassThrough()
            const extracting = tar.extract({
              input: tarInput,
              strip: 1,
              cwd: tarExtractDir,
              filter: isValid,
              onwarn
            })
            try {
              await pipeline(
                res.body,
                // content checksum
                new ShaSum((_, checksum) => {
                  const filename = path.basename(release.tarballUrl).trim()
                  contentShasums[filename] = checksum
                  log.verbose('content checksum', filename, checksum)
                }),
                tarInput
              )
              await extracting
            } catch (err) {
              tarInput.destroy()
              await extracting.catch(() => {})
              throw err
            }`

for (const installPath of installPaths) {
  const location = relative(projectRoot, installPath)
  const original = readFileSync(installPath, 'utf8')

  if (original.includes('input: tarInput')) {
    process.stdout.write(`[patch-node-gyp-tar] ${location} already patched\n`)
    continue
  }

  if (!original.includes(importTarget) || !original.includes(extractTarget)) {
    process.stdout.write(
      `[patch-node-gyp-tar] ${location} target code not found (upstream may have fixed it); no changes made\n`
    )
    continue
  }

  const patched = original
    .replace(importTarget, importReplacement)
    .replace(extractTarget, extractReplacement)
  writeFileSync(installPath, patched, 'utf8')
  process.stdout.write(`[patch-node-gyp-tar] ${location} patched for tar 8\n`)
}
