import { describe, expect, it } from 'vitest'
import {
  artifactElementDescriptor,
  artifactElementReference,
  artifactKeyFor,
  type ArtifactInspectorTarget
} from '$lib/artifact-element-reference'

function target(overrides: Partial<ArtifactInspectorTarget> = {}): ArtifactInspectorTarget {
  return {
    selector: 'svg',
    tag: 'svg',
    id: null,
    classes: [],
    text: '',
    ancestors: [],
    rect: { x: 0, y: 0, width: 1024, height: 1024 },
    ...overrides
  }
}

const tealCover = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <linearGradient id="deep"><stop stop-color="#0a1c1a"/></linearGradient>
  <circle cx="512" cy="512" r="210"/>
</svg>`

describe('artifact element references', () => {
  it('names the artifact by key, place in its message and source opening', () => {
    const key = artifactKeyFor('svg', tealCover)
    const reference = artifactElementReference('pick-1', target(), key, 'svg', {
      source: tealCover,
      position: { ordinal: 2, total: 2 }
    })

    expect(reference.kind).toBe('svg')
    expect(reference.label).toBe('Artifact element')
    expect(reference.artifactKey).toBe(key)
    expect(reference.text).toContain(
      `artifact: inline SVG artifact key ${key} (2 of 2 in its message)`
    )
    expect(reference.text).toContain('artifact source:')
    expect(reference.text).toContain('linearGradient id=\\"deep\\"')
  })

  it('keeps a long artifact distinguishable by retaining its tail too', () => {
    const source = `${'<svg>'.concat('a'.repeat(600))}<unique-tail/></svg>`
    const descriptor = artifactElementDescriptor(target(), 'svg', {
      key: artifactKeyFor('svg', source),
      source
    })

    expect(descriptor).toContain('...')
    expect(descriptor).toContain('<unique-tail/></svg>')
    expect(descriptor.length).toBeLessThanOrEqual(4000)
  })

  it('still describes a pick when no artifact context is supplied', () => {
    const descriptor = artifactElementDescriptor(target(), 'svg')

    expect(descriptor).toContain('SVG artifact element: svg')
    expect(descriptor).toContain('rendered in: an inline SVG artifact in this conversation')
    expect(descriptor).not.toContain('artifact source:')
  })
})
