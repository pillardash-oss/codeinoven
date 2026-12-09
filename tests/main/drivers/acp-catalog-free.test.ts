import { describe, expect, it } from 'vitest'
import { acpProviderCatalog } from '../../../src/main/drivers/acp/acp-catalog'
import type { AcpNewSessionResult } from '../../../src/main/drivers/acp/acp-protocol'

/**
 * An ACP agent is free to publish a price, and most publish none.
 *
 * Core ACP has no pricing field at all, so the catalog must read whatever an
 * agent chose to send: a complete zero tags the model free, while a missing,
 * partial or non-zero price leaves it untagged rather than claiming a paid
 * model is free.
 */

function session(models: AcpNewSessionResult['models']): AcpNewSessionResult {
  return { sessionId: 'session-1', ...(models ? { models } : {}) }
}

function modelIds(result: AcpNewSessionResult): string[] {
  return acpProviderCatalog(result, 'Kilo', 'acp-kilo')[0]?.models.map((model) => model.id) ?? []
}

function model(result: AcpNewSessionResult, id: string) {
  return acpProviderCatalog(result, 'Kilo', 'acp-kilo')[0]?.models.find((entry) => entry.id === id)
}

describe('acpProviderCatalog free tagging', () => {
  it('tags a zero-priced model', () => {
    const result = session({
      availableModels: [
        { modelId: 'free-agent', name: 'Free Agent', cost: { input: 0, output: 0 } },
        { modelId: 'paid-agent', name: 'Paid Agent', cost: { input: 3, output: 15 } }
      ]
    })
    expect(modelIds(result)).toEqual(['free-agent', 'paid-agent'])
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

  it('leaves a priced output untagged', () => {
    const result = session({
      availableModels: [{ modelId: 'cheap-input', name: 'Cheap Input', cost: { input: 0 } }]
    })
    expect(model(result, 'cheap-input')?.free).toBeUndefined()
  })

  it('leaves an agent that publishes no price untagged', () => {
    const result = session({ availableModels: [{ modelId: 'unpriced', name: 'Unpriced' }] })
    expect(model(result, 'unpriced')?.free).toBeUndefined()
  })

  it('tags a priced model reported through the model config select', () => {
    const result: AcpNewSessionResult = {
      sessionId: 'session-1',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          currentValue: 'select-free',
          options: [
            { value: 'select-free', name: 'Select Free', cost: { input: 0, output: 0 } },
            { value: 'select-paid', name: 'Select Paid', cost: { input: 1, output: 2 } }
          ]
        }
      ]
    }
    expect(model(result, 'select-free')?.free).toBe(true)
    expect(model(result, 'select-paid')?.free).toBeUndefined()
  })

  it('leaves the implicit default model untagged', () => {
    const result = session(undefined)
    expect(modelIds(result)).toEqual(['default'])
    expect(model(result, 'default')?.free).toBeUndefined()
  })
})
