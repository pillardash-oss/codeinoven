// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { ProviderCatalog, ProviderModel } from '$shared/types'
import { hasFreeModels, passesFreeFilter } from '$lib/components/shared/model-picker-free'

/**
 * Free models are only free when the harness says so.
 *
 * The model picker badges and filters free entries, and a harness that does not
 * publish a price must never have its models labelled free: the flag is set by
 * the driver that knows the real price (pi's `cost.input === 0`, Cline's free
 * tier), so an unset flag has to read as "unknown", not as zero.
 */

function model(id: string, free?: boolean): ProviderModel {
  return {
    id,
    providerId: 'opencode-go',
    name: id,
    reasoning: true,
    attachment: false,
    toolcall: true,
    ...(free === undefined ? {} : { free })
  }
}

function catalog(models: ProviderModel[]): ProviderCatalog {
  return { id: 'opencode-go', name: 'OpenCode Go', harnessId: 'pi', models }
}

describe('passesFreeFilter', () => {
  it('keeps every model when the filter is off', () => {
    expect(passesFreeFilter(model('beam-contributor'), false)).toBe(true)
    expect(passesFreeFilter(model('kimi-k3'), false)).toBe(true)
  })

  it('keeps only models the harness reported as free', () => {
    expect(passesFreeFilter(model('beam-contributor', true), true)).toBe(true)
    expect(passesFreeFilter(model('kimi-k3'), true)).toBe(false)
  })

  it('treats an unpublished price as not free', () => {
    expect(passesFreeFilter(model('unknown-priced'), true)).toBe(false)
  })
})

describe('hasFreeModels', () => {
  it('reports a catalog with a free entry', () => {
    expect(hasFreeModels([catalog([model('kimi-k3'), model('beam-contributor', true)])])).toBe(true)
  })

  it('reports false when no provider publishes a free entry', () => {
    expect(hasFreeModels([catalog([model('kimi-k3')])])).toBe(false)
    expect(hasFreeModels([])).toBe(false)
  })
})
