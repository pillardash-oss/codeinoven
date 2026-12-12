/**
 * Reading the price a provider publishes for a model.
 *
 * Every harness states pricing in its own shape: models.dev and OpenCode V1
 * publish one `{ input, output, cache: { read, write } }` object per model,
 * OpenCode V2 publishes an array of tiers, and Pi republishes the provider's
 * object. The app needs exactly one fact from all of them — whether that price
 * is zero — so the rule lives here instead of being re-guessed per driver.
 *
 * Zero means free only when the provider said zero for both input and output:
 * a model that reads free but bills its completion is not free to use. An
 * absent cost, a payload with no numeric `input`/`output`, or one unpriced tier
 * leaves the price unknown, and an unknown price is never treated as free.
 */

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** The pricing tiers a provider published, in publish order. Empty when it published none. */
export function modelCostTiers(value: unknown): Record<string, unknown>[] {
  const listed = Array.isArray(value) ? value : [value]
  const tiers: Record<string, unknown>[] = []
  for (const entry of listed) {
    const tier = recordValue(entry)
    if (tier) tiers.push(tier)
  }
  return tiers
}

/**
 * True when the provider priced every tier's input and output at zero.
 *
 * Both halves matter: input alone would call a model free while its completions
 * still bill, which is the expensive half of a coding turn. Every tier has to
 * be zero too, because a model that is free up to a context threshold and paid
 * past it is a paid model with a free introduction, not a free model.
 */
export function isFreeModelCost(value: unknown): boolean {
  const tiers = modelCostTiers(value)
  if (tiers.length === 0) return false
  return tiers.every((tier) => pricedAtZero(tier['input']) && pricedAtZero(tier['output']))
}

/** A published rate that is a real, finite zero rather than a missing field. */
function pricedAtZero(rate: unknown): boolean {
  return typeof rate === 'number' && Number.isFinite(rate) && rate === 0
}

/**
 * True when a model id names a gateway's own zero-price variant.
 *
 * OpenRouter-lineage gateways (Kilo, OpenRouter, and routers built the same way)
 * publish the free variant of a model as a route of its own: `...:free` after
 * the id, or a `free` path segment (`kilo/kilo-auto/free`,
 * `kilo/openrouter/free`). That suffix is a price statement in id form — the
 * gateway's marker for the variant it bills nothing for — not a marketing name,
 * which is why it is read here and not by matching display names.
 *
 * A segment has to be exactly `free`: an id like `flash-free` or `freeform`
 * names a product, not this gateway convention, and stays unknown.
 */
export function isFreeModelId(modelId: string): boolean {
  const segments = modelId.toLowerCase().split(/[:/]/u)
  return segments[segments.length - 1] === 'free'
}
