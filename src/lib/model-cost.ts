/**
 * Reading the price a provider publishes for a model.
 *
 * Every harness states pricing in its own shape: models.dev and OpenCode V1
 * publish one `{ input, output, cache: { read, write } }` object per model,
 * OpenCode V2 publishes an array of tiers, and Pi republishes the provider's
 * object. The app needs exactly one fact from all of them — whether that price
 * is zero — so the rule lives here instead of being re-guessed per driver.
 *
 * Zero means free only when the provider actually said zero. An absent cost,
 * a payload with no numeric `input`, or one unpriced tier leaves the price
 * unknown, and an unknown price is never treated as free.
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
 * True when the provider priced every tier's input at zero.
 *
 * Input is the price that decides whether a model costs its user anything to
 * try, which is the same definition OpenCode publishes for its free models.
 * Every tier has to be zero: a model that is free up to a context threshold
 * and paid past it is a paid model with a free introduction, not a free model.
 */
export function isFreeModelCost(value: unknown): boolean {
  const tiers = modelCostTiers(value)
  if (tiers.length === 0) return false
  return tiers.every((tier) => {
    const input = tier['input']
    return typeof input === 'number' && Number.isFinite(input) && input === 0
  })
}
