import { describe, expect, it } from 'vitest'
import type { AgentRateLimitWindow } from '../../../src/lib/types'
import { headlineQuotaWindow, shortWindowLabel } from '../../../src/renderer/lib/format/usage'

function window(
  overrides: Partial<AgentRateLimitWindow> & Pick<AgentRateLimitWindow, 'id' | 'label'>
): AgentRateLimitWindow {
  return { usedPercent: 0, ...overrides }
}

const future = Date.now() + 60 * 60_000

function antigravityLimits(): AgentRateLimitWindow[] {
  return [
    window({
      id: 'antigravity:gemini-weekly',
      label: 'Gemini weekly limit',
      usedPercent: 34,
      windowMinutes: 10_080,
      resetsAt: future
    }),
    window({
      id: 'antigravity:3p-5h',
      label: 'Claude and GPT 5-hour limit',
      usedPercent: 0,
      windowMinutes: 300,
      resetsAt: future
    })
  ]
}

describe('headlineQuotaWindow', () => {
  it('states the shortest account-wide window by default', () => {
    const headline = headlineQuotaWindow([
      window({
        id: 'weekly',
        label: 'weekly limit',
        usedPercent: 40,
        windowMinutes: 10_080
      }),
      window({
        id: 'session',
        label: '5-hour limit',
        usedPercent: 12,
        windowMinutes: 300
      })
    ])
    expect(headline?.id).toBe('session')
    expect(shortWindowLabel(headline!)).toBe('5h')
  })

  it('lets a nearly spent longer window take over', () => {
    const headline = headlineQuotaWindow([
      window({
        id: 'session',
        label: '5-hour limit',
        usedPercent: 20,
        windowMinutes: 300
      }),
      window({
        id: 'weekly',
        label: 'weekly limit',
        usedPercent: 95,
        windowMinutes: 10_080
      })
    ])
    expect(headline?.id).toBe('weekly')
  })

  it('uses the Gemini weekly window for an Antigravity Gemini model', () => {
    const headline = headlineQuotaWindow(antigravityLimits(), {
      harnessId: 'antigravity',
      modelId: 'gemini-helium'
    })
    expect(headline?.id).toBe('antigravity:gemini-weekly')
    expect(shortWindowLabel(headline!)).toBe('Week')
  })

  it('keeps the Claude and GPT session window for an Antigravity Claude model', () => {
    const headline = headlineQuotaWindow(antigravityLimits(), {
      harnessId: 'antigravity',
      modelId: 'claude-sonnet-4-6'
    })
    expect(headline?.id).toBe('antigravity:3p-5h')
    expect(shortWindowLabel(headline!)).toBe('5h')
  })

  it('drops a Gemini 5-hour bucket in favour of its weekly window', () => {
    const headline = headlineQuotaWindow(
      [
        window({
          id: 'antigravity:gemini-5h',
          label: 'Gemini 5-hour limit',
          usedPercent: 0,
          windowMinutes: 300,
          resetsAt: future
        }),
        window({
          id: 'antigravity:gemini-weekly',
          label: 'Gemini weekly limit',
          usedPercent: 22,
          windowMinutes: 10_080,
          resetsAt: future
        })
      ],
      { harnessId: 'antigravity', modelId: 'gemini-3.6-flash' }
    )
    expect(headline?.id).toBe('antigravity:gemini-weekly')
  })
})
