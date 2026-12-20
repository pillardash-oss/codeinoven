import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { auditReadOnlyRefusal } from '../../../src/main/permissions/audit-readonly-policy'

const projectPath = '/work/app'
const auditRoot = join(projectPath, '.cio', 'specs', 'feature', 'audit')

describe('auditor read-only policy', () => {
  it('allows reads and audit report writes only', () => {
    expect(
      auditReadOnlyRefusal({
        permission: 'read',
        paths: ['/work/app/src/index.ts'],
        projectPath,
        auditRoot
      })
    ).toBeNull()
    expect(
      auditReadOnlyRefusal({
        permission: 'write',
        paths: [join(auditRoot, 'runs', '1', 'attempt-1.json')],
        projectPath,
        auditRoot
      })
    ).toBeNull()
  })

  it('refuses any source write or edit', () => {
    for (const permission of ['write', 'edit', 'delete', 'move']) {
      const refusal = auditReadOnlyRefusal({
        permission,
        paths: [join(projectPath, 'src', 'index.ts')],
        projectPath,
        auditRoot
      })
      expect(refusal).toContain('read-only')
      expect(refusal).toContain(join('src', 'index.ts'))
    }
  })

  it('allows read-only shell checks and dev tool verifications', () => {
    for (const command of [
      'git status --short',
      'git diff --stat',
      'rg "audit" src',
      'cat src/index.ts',
      'bun run lint',
      'bun run test src/lib/a.test.ts',
      'bunx vitest run src/lib/a.test.ts',
      'bunx prettier --check src/index.ts',
      'bunx eslint src/index.ts',
      'npx tsc --noEmit'
    ]) {
      expect(
        auditReadOnlyRefusal({
          permission: 'shell',
          commands: [command],
          projectPath,
          auditRoot
        }),
        command
      ).toBeNull()
    }
  })

  it('refuses shell commands that can edit or write source files', () => {
    for (const command of [
      "python -c \"open('src/index.ts', 'w').write('x')\"",
      "node -e \"require('fs').writeFileSync('src/index.ts', 'x')\"",
      'sed -i "s/a/b/" src/index.ts',
      'echo x > src/index.ts',
      'echo x >> src/index.ts',
      'rm src/index.ts',
      'mv src/a.ts src/b.ts',
      'git add src/index.ts',
      'git commit -m "fix"',
      'git checkout -- src/index.ts',
      'bun install',
      'bun run format',
      'bunx prettier --write src/index.ts',
      'bunx eslint --fix src/index.ts',
      'bunx vitest -u',
      'bunx tsc'
    ]) {
      expect(
        auditReadOnlyRefusal({
          permission: 'shell',
          commands: [command],
          projectPath,
          auditRoot
        }),
        command
      ).toContain('read-only')
    }
  })

  it('allows redirecting a check output into the audit output directory', () => {
    expect(
      auditReadOnlyRefusal({
        permission: 'shell',
        commands: [`git diff --stat > ${join(auditRoot, 'diff.txt')}`],
        projectPath,
        auditRoot
      })
    ).toBeNull()
    expect(
      auditReadOnlyRefusal({
        permission: 'shell',
        commands: ['git diff --stat > src/diff.txt'],
        projectPath,
        auditRoot
      })
    ).toContain('read-only')
  })
})
