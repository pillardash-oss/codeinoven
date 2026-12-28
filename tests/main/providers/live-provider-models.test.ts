// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProviderCatalog } from '../../../src/lib/types'
import {
  clearLiveProviderModelCache,
  overlayLiveProviderModels
} from '../../../src/main/providers/live-provider-models'

function catalogWithDeepSeek(): ProviderCatalog {
  return {
    id: 'opencode-go',
    name: 'opencode-go',
    harnessId: 'pi',
    models: [
      {
        id: 'deepseek-v4.1-flash',
        providerId: 'opencode-go',
        name: 'DeepSeek V4.1 Flash 1017',
        reasoning: true,
        thinkingPresets: [{ id: 'high', label: 'High' }],
        attachment: true,
        toolcall: true,
        contextWindow: 1000000,
        maxOutputTokens: 384000
      },
      {
        id: 'pi-only-model',
        providerId: 'opencode-go',
        name: 'Pi Only',
        reasoning: false,
        attachment: false,
        toolcall: true
      }
    ]
  }
}

function liveResponse(): Response {
  return new Response(
    JSON.stringify({
      object: 'list',
      data: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash 1214',
          modalities: { input: ['text', 'image/jpeg'] },
          capabilities: { reasoning: { supported: true } },
          limit: { context: 1048576, output: 131072 }
        },
        {
          id: 'new-upstream-model',
          name: 'New Upstream Model',
          limit: { context: 200000, output: 8192 }
        }
      ]
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )
}

const noKey = async (): Promise<string | undefined> => undefined

afterEach(() => {
  clearLiveProviderModelCache()
  vi.unstubAllGlobals()
})

describe('overlayLiveProviderModels', () => {
  it('updates matching models with the live OpenCodeGo display name and limits', async () => {
    const fetchMock = vi.fn(async () => liveResponse())
    vi.stubGlobal('fetch', fetchMock)
    const [catalog] = await overlayLiveProviderModels([catalogWithDeepSeek()], noKey)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://opencode.ai/zen/go/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ accept: 'application/json' })
      })
    )
    const model = catalog?.models.find((entry) => entry.id === 'deepseek-v4.1-flash')
    expect(model?.name).toBe('DeepSeek V4.1 Flash 1214')
    expect(model?.contextWindow).toBe(1048576)
    expect(model?.maxOutputTokens).toBe(131072)
    expect(model?.attachment).toBe(true)
    // A model only the live endpoint reports is not added because Pi cannot
    // dispatch an id outside its own provider configuration.
    expect(catalog?.models.some((entry) => entry.id === 'new-upstream-model')).toBe(false)
    // Models the live endpoint does not mention stay as Pi discovered them.
    expect(catalog?.models.find((entry) => entry.id === 'pi-only-model')?.name).toBe('Pi Only')
  })

  it('sends the stored provider API key when available', async () => {
    const fetchMock = vi.fn(async () => liveResponse())
    vi.stubGlobal('fetch', fetchMock)
    await overlayLiveProviderModels([catalogWithDeepSeek()], async () => 'provider-key')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://opencode.ai/zen/go/v1/models',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer provider-key' })
      })
    )
  })

  it('keeps the discovered catalog when the live endpoint fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 503 }))
    )
    const original = catalogWithDeepSeek()
    const [catalog] = await overlayLiveProviderModels([original], noKey)
    expect(catalog).toEqual(original)
  })

  it('reuses the cache until an explicit refresh clears it', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(liveResponse())
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1215' }]
          }),
          { status: 200 }
        )
      )
    vi.stubGlobal('fetch', fetchMock)
    await overlayLiveProviderModels([catalogWithDeepSeek()], noKey)
    await overlayLiveProviderModels([catalogWithDeepSeek()], noKey)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    clearLiveProviderModelCache()
    const [catalog] = await overlayLiveProviderModels([catalogWithDeepSeek()], noKey)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(catalog?.models[0]?.name).toBe('DeepSeek V4.1 Flash 1215')
  })
})
