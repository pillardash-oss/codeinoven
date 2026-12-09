import { describe, expect, it } from 'vitest'
import { isFreeModelCost, isFreeModelId, modelCostTiers } from '../../src/lib/model-cost'

/**
 * A model is free only when the provider priced its input at zero.
 *
 * The drivers hand this helper whatever price object their harness published
 * (Pi republishes the provider's, OpenCode V2 sends a list of tiers), so these
 * tests pin the shapes that must read as free and the ones that must stay
 * unknown: claiming free on a missing or partial price would badge a paid model
 * as free.
 */

describe('modelCostTiers', () => {
  it('reads one published object as a single tier', () => {
    expect(modelCostTiers({ input: 3, output: 15 })).toEqual([{ input: 3, output: 15 }])
  })

  it('reads a published list of tiers in order', () => {
    expect(modelCostTiers([{ input: 0 }, { input: 0.5 }])).toEqual([{ input: 0 }, { input: 0.5 }])
  })

  it('reports no tiers for a missing or non-object price', () => {
    expect(modelCostTiers(undefined)).toEqual([])
    expect(modelCostTiers(null)).toEqual([])
    expect(modelCostTiers(0)).toEqual([])
    expect(modelCostTiers(['free'])).toEqual([])
  })
})

describe('isFreeModelCost', () => {
  it('accepts a zero input and output price', () => {
    expect(isFreeModelCost({ input: 0, output: 0, cache: { read: 0, write: 0 } })).toBe(true)
  })

  it('accepts a single tier published as a list', () => {
    expect(isFreeModelCost([{ input: 0, output: 0, cache: { read: 0, write: 0 } }])).toBe(true)
  })

  it('accepts every tier of a tiered free model', () => {
    expect(
      isFreeModelCost([
        { input: 0, output: 0 },
        { input: 0, output: 0 }
      ])
    ).toBe(true)
  })

  it('rejects a model that bills its output', () => {
    expect(isFreeModelCost({ input: 0, output: 15 })).toBe(false)
  })

  it('rejects a model with no published output rate', () => {
    expect(isFreeModelCost({ input: 0 })).toBe(false)
  })

  it('rejects a priced model', () => {
    expect(isFreeModelCost({ input: 0.1, output: 0.5 })).toBe(false)
  })

  it('rejects a model that is only free up to a tier', () => {
    expect(
      isFreeModelCost([
        { input: 0, output: 0 },
        { input: 0.2, output: 0.75 }
      ])
    ).toBe(false)
  })

  it('rejects a tier that only bills output', () => {
    expect(
      isFreeModelCost([
        { input: 0, output: 0 },
        { input: 0, output: 0.75 }
      ])
    ).toBe(false)
  })

  it('rejects an unknown price', () => {
    expect(isFreeModelCost(undefined)).toBe(false)
    expect(isFreeModelCost(null)).toBe(false)
    expect(isFreeModelCost([])).toBe(false)
    expect(isFreeModelCost({})).toBe(false)
    expect(isFreeModelCost({ input: null })).toBe(false)
    expect(isFreeModelCost({ input: '0' })).toBe(false)
    expect(isFreeModelCost({ output: 0 })).toBe(false)
  })
})

describe('isFreeModelId', () => {
  it('reads a gateway free variant suffix', () => {
    expect(isFreeModelId('kilo/google/gemma-4-31b-it:free')).toBe(true)
    expect(isFreeModelId('openrouter/meta/muse-ember-1.1:free')).toBe(true)
  })

  it('reads a dedicated free route', () => {
    expect(isFreeModelId('kilo/kilo-auto/free')).toBe(true)
    expect(isFreeModelId('kilo/openrouter/free')).toBe(true)
    expect(isFreeModelId('free')).toBe(true)
  })

  it('ignores a product name that merely contains free', () => {
    expect(isFreeModelId('deepseek-v4.1-flash-free')).toBe(false)
    expect(isFreeModelId('kilo/vendor/freeform')).toBe(false)
    expect(isFreeModelId('kilo/vendor/free-tier')).toBe(false)
    expect(isFreeModelId('')).toBe(false)
  })
})
