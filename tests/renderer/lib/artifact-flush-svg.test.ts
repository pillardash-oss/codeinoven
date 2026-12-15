// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import {
  flushSvgViewBox,
  parseSvgViewBox,
  svgContentBox
} from '$lib/components/markdown/artifact-flush-svg'

describe('parseSvgViewBox', () => {
  it('reads the four numbers of a viewBox in either separator', () => {
    expect(parseSvgViewBox('0 0 240 72')).toEqual({ x: 0, y: 0, width: 240, height: 72 })
    expect(parseSvgViewBox('11,0,128,72')).toEqual({ x: 11, y: 0, width: 128, height: 72 })
  })

  it('refuses missing or degenerate boxes', () => {
    expect(parseSvgViewBox(null)).toBeNull()
    expect(parseSvgViewBox('0 0 0 72')).toBeNull()
    expect(parseSvgViewBox('not a viewbox')).toBeNull()
  })
})

vi.stubGlobal('SVGGraphicsElement', SVGElement)

const identity = {
  a: 1,
  b: 0,
  c: 0,
  d: 1,
  e: 0,
  f: 0,
  multiply: () => identity
}

function fakeSvg(viewBox: string, drawing: { x: number; width: number }): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg') as SVGSVGElement
  svg.setAttribute('viewBox', viewBox)
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
  Object.defineProperty(rect, 'getBBox', {
    value: () => ({ x: drawing.x, y: 0, width: drawing.width, height: 72 })
  })
  Object.defineProperty(rect, 'getScreenCTM', { value: () => identity })
  Object.defineProperty(svg, 'getScreenCTM', {
    value: () => ({ ...identity, inverse: () => identity })
  })
  svg.append(rect)
  return svg
}

describe('flushSvgViewBox', () => {
  it('trims the canvas to the drawing against the authored viewBox', () => {
    const svg = fakeSvg('0 0 240 72', { x: 12, width: 128 })
    flushSvgViewBox(svg, '0 0 240 72')
    expect(svg.getAttribute('viewBox')).toBe('11 0 130 72')
  })

  it('re-measures a trimmed picture against the authored canvas, not itself', () => {
    const svg = fakeSvg('11 0 130 72', { x: 12, width: 128 })
    expect(svgContentBox(svg, '0 0 240 72')).toEqual({ x: 11, y: 0, width: 130, height: 72 })
    flushSvgViewBox(svg, '0 0 240 72')
    expect(svg.getAttribute('viewBox')).toBe('11 0 130 72')
  })

  it('restores the authored canvas when nothing needs trimming', () => {
    const svg = fakeSvg('0 0 240 72', { x: 0, width: 240 })
    flushSvgViewBox(svg, '0 0 240 72')
    expect(svg.getAttribute('viewBox')).toBe('0 0 240 72')
  })
})
