import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ENGINEERING_AUDIT_PROMPT,
  DEFAULT_INDEPENDENT_AUDIT_PROMPT,
  buildIndependentAuditPrompt,
  resolveAuditorInstructions,
  resolveIndependentAuditPrompt
} from '../../../src/lib/audit/independent-audit-prompt'

describe('independent audit prompt', () => {
  it('falls back to the built-in prompt when the user cleared it', () => {
    expect(resolveIndependentAuditPrompt(undefined)).toBe(DEFAULT_INDEPENDENT_AUDIT_PROMPT)
    expect(resolveIndependentAuditPrompt('   ')).toBe(DEFAULT_INDEPENDENT_AUDIT_PROMPT)
  })

  it('sends the edited instructions with the transcript appended', () => {
    const prompt = buildIndependentAuditPrompt({
      instructions: 'Audit only the billing module.',
      transcript: 'user: ship billing\nassistant: shipped'
    })
    expect(prompt.startsWith('Audit only the billing module.')).toBe(true)
    expect(prompt).toContain('Thread transcript:\n\nuser: ship billing\nassistant: shipped')
    expect(prompt).not.toContain(DEFAULT_INDEPENDENT_AUDIT_PROMPT)
  })

  it('resolves edited instructions for engineering audits with their fallback', () => {
    expect(resolveAuditorInstructions(undefined, DEFAULT_ENGINEERING_AUDIT_PROMPT)).toBe(
      DEFAULT_ENGINEERING_AUDIT_PROMPT
    )
    expect(
      resolveAuditorInstructions('  Focus on security.  ', DEFAULT_ENGINEERING_AUDIT_PROMPT)
    ).toBe('Focus on security.')
  })

  it('keeps rework verification context after the edited instructions', () => {
    const prompt = buildIndependentAuditPrompt({
      instructions: 'Audit only the billing module.',
      transcript: 'transcript',
      previousReport: { version: 2, path: 'reports/v2.md' }
    })
    expect(prompt).toContain('rework-verification pass')
    expect(prompt).toContain('(v2)')
    expect(prompt).toContain('reports/v2.md')
  })
})
