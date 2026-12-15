import type { ProviderCatalog, ProviderModel } from '../../lib/types'
import { PI_THINKING_PRESETS } from '../../lib/pi-thinking-presets'
import { numberValue, record, stringValue } from '../drivers/pi/pi-values'

/**
 * Provider endpoints that publish a model list fresher than Pi's own catalog.
 *
 * Pi ships a generated snapshot for these providers and only overlays it with
 * the catalog published on pi.dev, which can lag behind the provider's live
 * `/models` response (for example a renamed DeepSeek release). The model ids
 * stay the same, so updating the display metadata from the provider restores
 * the real release name without touching Pi's provider configuration.
 */
const LIVE_PROVIDER_MODELS_URLS: Readonly<Record<string, string>> = {
  opencode: 'https://opencode.ai/zen/v1/models',
  'opencode-go': 'https://opencode.ai/zen/go/v1/models'
}

const FETCH_TIMEOUT_MS = 8_000
const CACHE_TTL_MS = 5 * 60 * 1000

interface LiveModelInfo {
  id: string
  name?: string
  reasoning?: boolean
  attachment?: boolean
  contextWindow?: number
  maxOutputTokens?: number
}

interface CacheEntry {
  fetchedAt: number
  models: Map<string, LiveModelInfo>
}

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<Map<string, LiveModelInfo>>>()

/** Drop the in-memory live catalogs so the next read refetches every provider. */
export function clearLiveProviderModelCache(): void {
  cache.clear()
  inflight.clear()
}

/**
 * Return a copy of `catalogs` with matching models updated from the provider's
 * own live `/models` list. Models that only the live endpoint reports are not
 * added: Pi must know a model id before a turn can use it. A failed or empty
 * fetch leaves the discovered catalog untouched.
 */
export async function overlayLiveProviderModels(
  catalogs: ProviderCatalog[],
  apiKeyFor: (providerId: string) => Promise<string | undefined>
): Promise<ProviderCatalog[]> {
  const targets = catalogs.filter((catalog) => LIVE_PROVIDER_MODELS_URLS[catalog.id] !== undefined)
  if (targets.length === 0) return catalogs
  const liveByProvider = new Map<string, Map<string, LiveModelInfo>>()
  await Promise.all(
    targets.map(async (catalog) => {
      const apiKey = await apiKeyFor(catalog.id).catch(() => undefined)
      const models = await liveProviderModels(catalog.id, apiKey, false).catch(
        () => new Map<string, LiveModelInfo>()
      )
      if (models.size > 0) liveByProvider.set(catalog.id, models)
    })
  )
  if (liveByProvider.size === 0) return catalogs
  return catalogs.map((catalog) => {
    const live = liveByProvider.get(catalog.id)
    if (!live) return catalog
    const models = catalog.models.map((model) => overlayModel(model, live.get(model.id)))
    return { ...catalog, models }
  })
}

function overlayModel(model: ProviderModel, live: LiveModelInfo | undefined): ProviderModel {
  if (!live) return model
  const name = live.name?.trim() || model.name
  const reasoning = live.reasoning ?? model.reasoning
  const next: ProviderModel = {
    ...model,
    name,
    reasoning,
    attachment: live.attachment ?? model.attachment,
    ...(reasoning ? { thinkingPresets: model.thinkingPresets ?? PI_THINKING_PRESETS } : {}),
    ...(live.contextWindow ? { contextWindow: live.contextWindow } : {}),
    ...(live.maxOutputTokens ? { maxOutputTokens: live.maxOutputTokens } : {})
  }
  if (!reasoning) delete next.thinkingPresets
  return next
}

async function liveProviderModels(
  providerId: string,
  apiKey: string | undefined,
  force: boolean
): Promise<Map<string, LiveModelInfo>> {
  const url = LIVE_PROVIDER_MODELS_URLS[providerId]
  if (!url) return new Map()
  const cached = cache.get(providerId)
  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.models
  const running = inflight.get(providerId)
  if (running) return running
  const request = fetchLiveProviderModels(url, apiKey)
    .then((models) => {
      cache.set(providerId, { fetchedAt: Date.now(), models })
      return models
    })
    .finally(() => {
      if (inflight.get(providerId) === request) inflight.delete(providerId)
    })
  inflight.set(providerId, request)
  return request
}

async function fetchLiveProviderModels(
  url: string,
  apiKey: string | undefined
): Promise<Map<string, LiveModelInfo>> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
      }
    })
    if (!response.ok) throw new Error(`Live model catalog failed: ${response.status}`)
    return parseLiveModels(await response.json())
  } finally {
    clearTimeout(timeout)
  }
}

function parseLiveModels(body: unknown): Map<string, LiveModelInfo> {
  const root = record(body)
  const entries = Array.isArray(body)
    ? body
    : Array.isArray(root?.['data'])
      ? (root['data'] as unknown[])
      : []
  const models = new Map<string, LiveModelInfo>()
  for (const entry of entries) {
    const raw = record(entry)
    const id = stringValue(raw?.['id'])?.trim()
    if (!raw || !id) continue
    const name = stringValue(raw['name'])?.trim()
    const reasoning = reasoningSupported(raw)
    const attachment = imageInputSupported(raw)
    const contextWindow = contextWindowOf(raw)
    const maxOutputTokens = maxOutputTokensOf(raw)
    models.set(id, {
      id,
      ...(name ? { name } : {}),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(attachment === undefined ? {} : { attachment }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens })
    })
  }
  return models
}

function reasoningSupported(model: Record<string, unknown>): boolean | undefined {
  const capabilities = record(model['capabilities'])
  const reasoning = record(capabilities?.['reasoning'])
  const supported = reasoning?.['supported']
  if (typeof supported === 'boolean') return supported
  const flag = model['reasoning']
  return typeof flag === 'boolean' ? flag : undefined
}

function imageInputSupported(model: Record<string, unknown>): boolean | undefined {
  const modalities = record(model['modalities'])
  const input = modalities?.['input']
  if (!Array.isArray(input)) return undefined
  return input.some((entry) => typeof entry === 'string' && /^image(?:\/|$)/iu.test(entry))
}

function contextWindowOf(model: Record<string, unknown>): number | undefined {
  const limit = record(model['limit'])
  const value =
    numberValue(limit?.['context']) ??
    numberValue(model['contextWindow']) ??
    numberValue(model['context_window']) ??
    numberValue(limit?.['contextWindow'])
  return value !== undefined && value > 0 ? value : undefined
}

function maxOutputTokensOf(model: Record<string, unknown>): number | undefined {
  const limit = record(model['limit'])
  const value =
    numberValue(limit?.['output']) ??
    numberValue(model['maxTokens']) ??
    numberValue(model['maxOutputTokens']) ??
    numberValue(limit?.['maxTokens'])
  return value !== undefined && value > 0 ? value : undefined
}
