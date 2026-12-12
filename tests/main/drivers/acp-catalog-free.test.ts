import { describe, expect, it } from 'vitest'
import { acpProviderCatalog } from '../../../src/main/drivers/acp/acp-catalog'
import type {
  AcpConfigSelectOption,
  AcpNewSessionResult
} from '../../../src/main/drivers/acp/acp-protocol'

/**
 * An ACP agent is free to publish a price, and most publish none.
 *
 * Core ACP has no pricing field at all, so the catalog reads whatever an agent
 * chose to send: a complete zero price, Kiro's zero credit multiplier, or a
 * gateway's own free-variant id tags the model free. A missing, partial or
 * non-zero signal leaves it untagged rather than claiming a paid model is free.
 */

function modelConfig(options: AcpConfigSelectOption[]): AcpNewSessionResult {
  return {
    sessionId: 'session-1',
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue: 'first',
        options
      }
    ]
  }
}

function session(models: AcpNewSessionResult['models']): AcpNewSessionResult {
  return { sessionId: 'session-1', ...(models ? { models } : {}) }
}

function model(result: AcpNewSessionResult, id: string) {
  return acpProviderCatalog(result, 'Agent', 'acp-agent')[0]?.models.find(
    (entry) => entry.id === id
  )
}

describe('acpProviderCatalog free tagging', () => {
  it('tags a zero-priced model and leaves a priced one alone', () => {
    const result = session({
      availableModels: [
        { modelId: 'free-agent', name: 'Free Agent', cost: { input: 0, output: 0 } },
        { modelId: 'paid-agent', name: 'Paid Agent', cost: { input: 3, output: 15 } }
      ]
    })
    expect(model(result, 'free-agent')?.free).toBe(true)
    expect(model(result, 'paid-agent')?.free).toBeUndefined()
  })

  it('tags a tier list that is zero throughout', () => {
    const result = session({
      availableModels: [
        {
          modelId: 'tiered-free',
          name: 'Tiered Free',
          cost: [
            { input: 0, output: 0 },
            { input: 0, output: 0 }
          ]
        }
      ]
    })
    expect(model(result, 'tiered-free')?.free).toBe(true)
  })

  it('leaves a model that only prices input at zero untagged', () => {
    const result = session({
      availableModels: [{ modelId: 'cheap-input', name: 'Cheap Input', cost: { input: 0 } }]
    })
    expect(model(result, 'cheap-input')?.free).toBeUndefined()
  })

  it('leaves an agent that publishes no price untagged', () => {
    const result = session({ availableModels: [{ modelId: 'unpriced', name: 'Unpriced' }] })
    expect(model(result, 'unpriced')?.free).toBeUndefined()
  })

  it('leaves the implicit default model untagged', () => {
    const result = session(undefined)
    expect(model(result, 'default')?.free).toBeUndefined()
  })
})

describe('acpProviderCatalog free tagging through the model config select', () => {
  it('tags a value carrying a zero price', () => {
    const result = modelConfig([
      { value: 'select-free', name: 'Select Free', cost: { input: 0, output: 0 } },
      { value: 'select-paid', name: 'Select Paid', cost: { input: 1, output: 2 } }
    ])
    expect(model(result, 'select-free')?.free).toBe(true)
    expect(model(result, 'select-paid')?.free).toBeUndefined()
  })

  it("tags Kiro's zero credit multiplier", () => {
    const result = modelConfig([
      {
        value: 'free-by-credits',
        name: 'Free By Credits',
        _meta: { kiro: { rateMultiplier: 0, rateUnit: 'Credit' } }
      },
      {
        value: 'qwen3-coder-next',
        name: 'Qwen3 Coder Next',
        _meta: { kiro: { rateMultiplier: 0.05, rateUnit: 'Credit' } }
      }
    ])
    expect(model(result, 'free-by-credits')?.free).toBe(true)
    expect(model(result, 'qwen3-coder-next')?.free).toBeUndefined()
  })

  it("reads Kilo's free-variant ids", () => {
    const result = modelConfig([
      { value: 'kilo/google/gemma-4-31b-it:free', name: 'Gemma 4 31B (free)' },
      { value: 'kilo/kilo-auto/free', name: 'Auto Free' },
      { value: 'kilo/aion-labs/aion-3.5', name: 'Aion 3.5' }
    ])
    expect(model(result, 'kilo/google/gemma-4-31b-it:free')?.free).toBe(true)
    expect(model(result, 'kilo/kilo-auto/free')?.free).toBe(true)
    expect(model(result, 'kilo/aion-labs/aion-3.5')?.free).toBeUndefined()
  })

  it('does not read a product name as a free route', () => {
    const result = modelConfig([
      { value: 'vendor/flash-free', name: 'Flash Free' },
      { value: 'vendor/freeform', name: 'Freeform' }
    ])
    expect(model(result, 'vendor/flash-free')?.free).toBeUndefined()
    expect(model(result, 'vendor/freeform')?.free).toBeUndefined()
  })
})
