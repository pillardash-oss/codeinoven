import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Signature of the model catalogs Pi keeps for one account.
 *
 * Pi stores the catalog it last fetched from upstream in the account's
 * `models-store.json` (`{ provider: { models, lastModified, etag, checkedAt } }`).
 * Without this in the provider-catalog fingerprint, a catalog Pi already knows
 * about looks like no change at all: the picker keeps offering the model list it
 * cached until the long TTL expires, even though `pi` would answer with the new
 * models right now. That is how a model released after the bundled catalog was
 * generated stayed invisible in the Pi harness while the same provider's live
 * catalog showed it.
 *
 * `lastModified` and `etag` are the upstream catalog's identity and only move
 * when the remote list really changed. `checkedAt` is deliberately excluded: Pi
 * rewrites it on every refresh pass, so including it would invalidate the picker
 * on every check even when nothing about the catalog moved.
 *
 * Best-effort by contract: an account with no store yet, an unreadable file or a
 * malformed document yields an empty signature rather than a thrown error, so a
 * cheap staleness probe never takes discovery down with it.
 */
export async function piModelStoreSignature(agentDirectory: string | undefined): Promise<string> {
  if (!agentDirectory) return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(join(agentDirectory, 'models-store.json'), 'utf8'))
  } catch {
    return ''
  }
  const store = recordValue(parsed)
  if (!store) return ''
  return Object.entries(store)
    .flatMap(([providerId, value]) => {
      const entry = recordValue(value)
      if (!entry) return []
      const lastModified = numberValue(entry['lastModified'])
      const etag = stringValue(entry['etag'])
      return [`${providerId}:${lastModified ?? ''}:${etag ?? ''}`]
    })
    .sort()
    .join('|')
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
