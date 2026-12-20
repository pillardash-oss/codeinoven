// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { mount, unmount } from 'svelte'
import SeekBar from '$lib/components/ui/SeekBar.svelte'

function mountSeekBar(): {
  input: HTMLInputElement
  commits: number[]
  inputs: number[]
  destroy: () => void
} {
  const target = document.createElement('div')
  document.body.append(target)
  const commits: number[] = []
  const inputs: number[] = []
  const component = mount(SeekBar, {
    target,
    props: {
      value: 0,
      min: 0,
      max: 10,
      step: 0.1,
      label: 'Seek audio',
      onInput: (value) => inputs.push(value),
      onCommit: (value) => commits.push(value)
    }
  })
  const input = target.querySelector('input')
  if (!input) throw new Error('The seek bar did not render its track')
  return { input, commits, inputs, destroy: () => void unmount(component) }
}

function dragTrack(input: HTMLInputElement, from: number, to: number): void {
  input.value = String(from)
  input.dispatchEvent(new Event('pointerdown', { bubbles: true }))
  input.value = String(to)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('pointerup', { bubbles: true }))
}

describe('SeekBar release commit', () => {
  it('commits on pointer release even when the controlled value has already reverted', () => {
    const { input, commits, destroy } = mountSeekBar()
    try {
      dragTrack(input, 0, 6.1)
      expect(commits).toEqual([6.1])
    } finally {
      destroy()
    }
  })

  it('does not commit the same release twice when the native change arrives after it', () => {
    const { input, commits, destroy } = mountSeekBar()
    try {
      dragTrack(input, 0, 6.1)
      input.value = '0'
      input.dispatchEvent(new Event('change', { bubbles: true }))
      expect(commits).toEqual([6.1])

      dragTrack(input, 0, 2)
      input.value = '2'
      input.dispatchEvent(new Event('change', { bubbles: true }))
      expect(commits).toEqual([6.1, 2])
    } finally {
      destroy()
    }
  })

  it('still commits a keyboard move after a release whose change never arrived', () => {
    const { input, commits, destroy } = mountSeekBar()
    try {
      dragTrack(input, 0, 4)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      expect(commits).toHaveLength(2)
      expect(commits[0]).toBe(4)
      expect(commits[1]).toBeCloseTo(4.1, 5)
    } finally {
      destroy()
    }
  })
})
