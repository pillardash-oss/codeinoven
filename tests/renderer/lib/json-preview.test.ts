import { describe, expect, it } from 'vitest'
import { flattenJsonTree, jsonRootSummary, parseJsonTree } from '$lib/components/files/json-preview'

const SAMPLE = JSON.stringify(
  [
    { kind: 'journal', at: 1780424117672, deleted: false, content: 'first' },
    { kind: 'gratitude', at: 1781460474512, deleted: false, content: 'second' }
  ],
  null,
  2
)

describe('parseJsonTree', () => {
  it('parses the root summary and nested containers', () => {
    const parsed = parseJsonTree(SAMPLE)
    expect(parsed.error).toBeNull()
    expect(parsed.root?.type).toBe('array')
    expect(parsed.root?.count).toBe(2)
    expect(jsonRootSummary(parsed.root!)).toBe('Array · 2 items')
    expect(parsed.containerIds).toHaveLength(2)
  })

  it('keeps large number tokens exact instead of rounding through JS numbers', () => {
    const parsed = parseJsonTree('{"id":1780424117672123456}')
    const id = parsed.root?.children[0]
    expect(id?.text).toBe('1780424117672123456')
  })

  it('shows escaped newlines as real lines inside the string token', () => {
    const parsed = parseJsonTree('{"content":"first\\nsecond"}')
    expect(parsed.root?.children[0].text).toBe('"first\nsecond"')
  })

  it('keeps a literal backslash-n and escaped quotes escaped', () => {
    const parsed = parseJsonTree('{"content":"literal\\\\n and \\"quote\\""}')
    expect(parsed.root?.children[0].text).toBe('"literal\\\\n and \\"quote\\""')
  })

  it('accepts JSONC comments and trailing commas', () => {
    const parsed = parseJsonTree('{\n  // note\n  "a": 1,\n}')
    expect(parsed.error).toBeNull()
    expect(parsed.root?.count).toBe(1)
  })

  it('treats a comments-only document as having no value', () => {
    const parsed = parseJsonTree('// just a note\n')
    expect(parsed).toEqual({ root: null, containerIds: [], error: null })
  })

  it('reports a parse error with line and column', () => {
    const parsed = parseJsonTree('{\n  "a": }\n}')
    expect(parsed.root).toBeNull()
    expect(parsed.error).toMatch(/line 2, column/)
  })
})

describe('flattenJsonTree', () => {
  it('shows top-level entries collapsed by default', () => {
    const parsed = parseJsonTree(SAMPLE)
    const rows = flattenJsonTree(parsed.root!, new Set())
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ label: '[0]', type: 'object', count: 4, depth: 0 })
  })

  it('shows children of an expanded container', () => {
    const parsed = parseJsonTree(SAMPLE)
    const first = parsed.root!.children[0]
    const rows = flattenJsonTree(parsed.root!, new Set([first.id]))
    expect(rows.slice(0, 5).map((row) => row.label)).toEqual([
      '[0]',
      'kind',
      'at',
      'deleted',
      'content'
    ])
    expect(rows[1]).toMatchObject({
      type: 'string',
      text: '"journal"',
      depth: 1
    })
    expect(rows[2]).toMatchObject({ type: 'number', text: '1780424117672', depth: 1 })
  })
})
