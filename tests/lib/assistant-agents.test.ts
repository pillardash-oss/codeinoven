import { describe, expect, it } from 'vitest'
import { settingsWithAssistantModel } from '../../src/lib/assistant-agents'
import type { ThreadSettings } from '../../src/lib/types'

const baseSettings = {
  harnessId: 'opencode',
  providerId: 'opencode',
  modelId: 'big-pickle',
  permissionLevel: 'auto_review'
} as unknown as ThreadSettings

describe('settingsWithAssistantModel', () => {
  it('defaults the thinking level to low when neither the selection nor the thread sets one', () => {
    const next = settingsWithAssistantModel(baseSettings, {
      harnessId: 'antigravity',
      providerId: 'google',
      modelId: 'gemini-helium'
    })
    expect(next.thinkingLevel).toBe('low')
  })

  it('keeps the thread thinking level when the selection does not set one', () => {
    const next = settingsWithAssistantModel(
      { ...baseSettings, thinkingLevel: 'high' },
      {
        harnessId: 'antigravity',
        providerId: 'google',
        modelId: 'gemini-helium'
      }
    )
    expect(next.thinkingLevel).toBe('high')
  })

  it('uses the selection thinking level when it sets one', () => {
    const next = settingsWithAssistantModel(
      { ...baseSettings, thinkingLevel: 'high' },
      {
        harnessId: 'antigravity',
        providerId: 'google',
        modelId: 'gemini-helium',
        thinkingLevel: 'medium'
      }
    )
    expect(next.thinkingLevel).toBe('medium')
  })

  it('drops the previous account when the selection names none', () => {
    const next = settingsWithAssistantModel(
      {
        ...baseSettings,
        accountId: 'pending-stale-opencode-account'
      },
      {
        harnessId: 'antigravity',
        providerId: 'google',
        modelId: 'gemini-helium'
      }
    )
    expect(next.accountId).toBeUndefined()
    expect('accountId' in next).toBe(false)
  })

  it('uses the account the selection names', () => {
    const next = settingsWithAssistantModel(
      { ...baseSettings, accountId: 'pending-stale-opencode-account' },
      {
        harnessId: 'antigravity',
        providerId: 'google',
        modelId: 'gemini-helium',
        accountId: 'antigravity.default'
      }
    )
    expect(next.accountId).toBe('antigravity.default')
  })
})
