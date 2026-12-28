import { describe, expect, it } from 'vitest'
import {
  AuditReportValidationError,
  validateAuditReportContent
} from '../../../src/lib/audit/audit-validation'

const base = {
  executiveSummary: 'Summary',
  resolutionRecommendation: 'Fix the issue',
  conclusion: 'Conclusion'
}

describe('validateAuditReportContent', () => {
  it('normalizes finding/finding aliases and string audited files', () => {
    const content = validateAuditReportContent({
      ...base,
      findings: [
        {
          id: 'F1',
          severity: 'high',
          finding: 'Share links dropped the referral code',
          evidence: 'Commit 49a7c27bf removed appendReferralCode.'
        }
      ],
      auditedFiles: ['src/lib/shareApp.ts', 'src/hooks.client.ts']
    })

    expect(content.findings[0]).toMatchObject({
      id: 'F1',
      title: 'Share links dropped the referral code',
      description: 'Commit 49a7c27bf removed appendReferralCode.',
      evidence: 'Commit 49a7c27bf removed appendReferralCode.'
    })
    expect(content.auditedFiles).toEqual([
      { path: 'src/lib/shareApp.ts', reason: 'Inspected during the audit' },
      { path: 'src/hooks.client.ts', reason: 'Inspected during the audit' }
    ])
  })

  it('normalizes method/observations verification into required evidence shape', () => {
    const content = validateAuditReportContent(
      {
        ...base,
        findings: [
          {
            id: 'F1',
            title: 'Missing test coverage',
            severity: 'medium',
            description: 'The change has no regression test.',
            evidence: 'No test file changed.'
          }
        ],
        auditedFiles: [{ path: 'src/lib/shareApp.ts', reason: 'Changed file' }],
        verification: {
          method:
            'Read-only repository inspection and git history review; no test suite was executed.',
          commits_reviewed: ['49a7c27bf', '0a1b2c3d'],
          observations: ['No test files were changed.']
        }
      },
      { requireVerification: true }
    )

    expect(content.verification?.repositoryRevision).toBe('49a7c27bf, 0a1b2c3d')
    expect(content.verification?.scope).toBe(
      'Read-only repository inspection and git history review; no test suite was executed.'
    )
    expect(content.verification?.checks.map((check) => check.kind)).toEqual([
      'format',
      'lint',
      'typecheck',
      'test'
    ])
    expect(content.verification?.checks.every((check) => check.status === 'not_applicable')).toBe(
      true
    )
    expect(content.verification?.utilities).toEqual([
      {
        name: 'MCP/skills',
        status: 'unavailable',
        evidence:
          'Read-only repository inspection and git history review; no test suite was executed.'
      }
    ])
  })

  it('unwraps an envelope content object', () => {
    const content = validateAuditReportContent({
      schemaVersion: 1,
      content: {
        ...base,
        findings: [
          {
            id: 'F1',
            title: 'Issue',
            severity: 'low',
            description: 'Description',
            evidence: 'Evidence'
          }
        ]
      }
    })

    expect(content.findings).toHaveLength(1)
  })

  it('still rejects genuinely missing finding titles', () => {
    expect(() =>
      validateAuditReportContent({
        ...base,
        findings: [{ id: 'F1', severity: 'high', description: 'Description', evidence: 'Evidence' }]
      })
    ).toThrow(AuditReportValidationError)
  })
})
