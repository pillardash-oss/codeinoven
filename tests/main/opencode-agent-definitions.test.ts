import { describe, expect, it } from 'vitest'
import {
  LEAN_AGENTS,
  LEAN_AGENT_NAMES,
  leanAgentDefinition,
  leanAgentNameForMode,
  type LeanAgentMode
} from '../../src/main/opencode/opencode-agent-definitions'

/**
 * Golden coverage for the per-mode deny matrix (P2-cp1). Every lean agent must:
 * - exist for exactly the trimmed lightweight modes,
 * - allow ONLY its documented tools,
 * - explicitly deny every heavy tool it must prune from the assembled prompt.
 * No mode may grant a tool outside its documented set.
 */

/** Shorthand-allowed keys per mode (object-shaped bash/edit are scoped separately). */
const DOCUMENTED_ALLOW: Record<LeanAgentMode, string[]> = {
  'inbox-chat': ['read', 'glob', 'grep', 'list', 'skill', 'webfetch', 'websearch', 'question'],
  'file-system-chat': [
    'read',
    'glob',
    'grep',
    'list',
    'skill',
    'webfetch',
    'websearch',
    'question'
  ],
  assistant: [
    'read',
    'glob',
    'grep',
    'list',
    'todowrite',
    'webfetch',
    'websearch',
    'skill',
    'question'
  ],
  ephemeral: ['read', 'glob', 'grep', 'list', 'webfetch', 'websearch', 'question'],
  'image-description': ['read'],
  'pr-compose': [],
  'utility-setup': ['read', 'glob', 'grep', 'list', 'webfetch', 'websearch', 'question'],
  brainstorm: ['read', 'glob', 'grep', 'list', 'webfetch', 'websearch', 'question']
}

/** Keys that ask the app's permission policy instead of running un-gated. */
const DOCUMENTED_ASK: Partial<Record<LeanAgentMode, string[]>> = {
  'inbox-chat': ['edit', 'bash'],
  'file-system-chat': ['edit', 'bash'],
  assistant: ['edit', 'bash']
}

/** Scoped `edit` patterns per write-capable mode. */
const DOCUMENTED_EDIT_SCOPE: Partial<Record<LeanAgentMode, string>> = {
  brainstorm: '.cio/specs/*/versions/**'
}

const HEAVY_KEYS = [
  'read',
  'edit',
  'glob',
  'grep',
  'list',
  'bash',
  'task',
  'todowrite',
  'webfetch',
  'websearch',
  'skill',
  'lsp',
  'external_directory',
  'question'
] as const

function agentName(mode: LeanAgentMode): string {
  return leanAgentNameForMode(mode)
}

describe('lean agent definitions', () => {
  it('ships one primary agent per trimmed mode with the expected names', () => {
    expect(LEAN_AGENTS.map((agent) => agent.name)).toEqual([
      'cio-chat',
      'cio-chat-fs',
      'cio-eph',
      'cio-img-desc',
      'cio-pr-compose',
      'cio-utility-setup',
      'cio-brainstorm',
      'cio-assistant'
    ])
    expect(new Set(LEAN_AGENT_NAMES).size).toBe(LEAN_AGENTS.length)
    for (const agent of LEAN_AGENTS) {
      expect(agent.mode).toBe('primary')
      expect(agent.prompt.trim().length).toBeGreaterThan(0)
      expect(agent.description.trim().length).toBeGreaterThan(0)
    }
  })

  it.each(Object.entries(DOCUMENTED_ALLOW) as Array<[LeanAgentMode, string[]]>)(
    'pins the deny matrix for %s',
    (mode, documentedAllowed) => {
      const name = agentName(mode)
      const agent = leanAgentDefinition(name)
      if (!agent) throw new Error(`missing agent ${name}`)
      expect(agent.mode).toBe('primary')
      // Every heavy permission key is set explicitly so the harness never falls
      // through to global-config allowances for an unlisted tool.
      for (const key of HEAVY_KEYS) {
        expect(agent.permission[key], `${name}.${key}`).toBeDefined()
      }
      // Allowed keys resolve to 'allow' (shorthand) for exactly the documented
      // set; app-gated file tools resolve to 'ask'; everything else is denied.
      const askedKeys = DOCUMENTED_ASK[mode] ?? []
      for (const key of HEAVY_KEYS) {
        const value = agent.permission[key]
        if (typeof value === 'string') {
          if (documentedAllowed.includes(key)) expect(value).toBe('allow')
          else if (askedKeys.includes(key)) expect(value).toBe('ask')
          else expect(value).toBe('deny')
        }
      }
      // Object-shaped scoped permissions are pinned per mode.
      const editScope = DOCUMENTED_EDIT_SCOPE[mode]
      if (editScope !== undefined) {
        expect(agent.permission['edit']).toMatchObject({ '*': 'deny', [editScope]: 'allow' })
      }
      // Utility setup alone receives a scoped shell for the app API. PR
      // composition receives app-prepared evidence and has no tools.
      if (mode === 'utility-setup') {
        const configured = agent.permission['bash']
        expect(typeof configured === 'object' && configured !== null).toBe(true)
        const mapping = configured as Record<string, 'allow' | 'deny'>
        expect(mapping['*']).toBe('deny')
        expect(mapping['curl *']).toBe('allow')
      } else if (mode === 'assistant' || mode === 'inbox-chat' || mode === 'file-system-chat') {
        // Shell and edit ask the app instead of running pre-approved, so the
        // permission policy proves workspace confinement and cards destructive
        // or outside commands.
        expect(agent.permission['bash']).toBe('ask')
        expect(agent.permission['edit']).toBe('ask')
      } else {
        expect(agent.permission['bash']).toBe('deny')
      }
      // Nothing beyond the documented allow list leaks through as 'allow'.
      const allowedKeys = HEAVY_KEYS.filter((key) => agent.permission[key] === 'allow')
      expect([...allowedKeys].sort()).toEqual([...documentedAllowed].sort())
    }
  )

  it('maps every trimmed mode to exactly one lean agent', () => {
    const expected: Record<LeanAgentMode, string> = {
      'inbox-chat': 'cio-chat',
      'file-system-chat': 'cio-chat-fs',
      assistant: 'cio-assistant',
      ephemeral: 'cio-eph',
      'image-description': 'cio-img-desc',
      'pr-compose': 'cio-pr-compose',
      'utility-setup': 'cio-utility-setup',
      brainstorm: 'cio-brainstorm'
    }
    for (const [mode, name] of Object.entries(expected) as Array<[LeanAgentMode, string]>) {
      expect(leanAgentNameForMode(mode)).toBe(name)
      expect(leanAgentDefinition(name)).toBeDefined()
    }
  })

  it('grants no heavy tool outside the documented set', () => {
    for (const agent of LEAN_AGENTS) {
      for (const key of HEAVY_KEYS) {
        const value = agent.permission[key]
        if (typeof value === 'string' && value === 'allow') {
          const inAnyMode = Object.values(DOCUMENTED_ALLOW).some((allowed) => allowed.includes(key))
          expect(inAnyMode, `${agent.name} allows ${key}`).toBe(true)
        }
      }
    }
  })
})
