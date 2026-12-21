// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import AudioPlayer from '$lib/components/ui/AudioPlayer.svelte'
import VideoPlayer from '$lib/components/ui/VideoPlayer.svelte'

interface MediaStub {
  element: HTMLMediaElement
  play: ReturnType<typeof vi.fn>
}

function stubMedia(element: HTMLMediaElement, duration: number): MediaStub {
  const play = vi.fn(async () => {
    define(element, 'paused', false)
  })
  define(element, 'duration', duration)
  define(element, 'currentTime', duration)
  define(element, 'paused', true)
  define(element, 'ended', true)
  define(element, 'play', play)
  define(element, 'load', vi.fn())
  return { element, play }
}

function define(element: HTMLElement, key: string, value: unknown): void {
  Object.defineProperty(element, key, { configurable: true, writable: true, value })
}

function clickButton(target: HTMLElement, label: string): void {
  const button = Array.from(target.querySelectorAll<HTMLButtonElement>('button')).find(
    (candidate) => candidate.getAttribute('aria-label') === label
  )
  if (!button) throw new Error(`Expected a "${label}" button`)
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

let mountTarget: HTMLElement

beforeEach(() => {
  mountTarget = document.createElement('div')
  document.body.append(mountTarget)
  HTMLMediaElement.prototype.load = vi.fn()
  HTMLVideoElement.prototype.requestVideoFrameCallback = vi.fn(() => 1)
  HTMLVideoElement.prototype.cancelVideoFrameCallback = vi.fn()
})

afterEach(() => {
  mountTarget.remove()
})

describe('media playback after the end', () => {
  it('restarts an ended audio recording from the beginning when play is pressed', async () => {
    const component = mount(AudioPlayer, {
      target: mountTarget,
      props: { src: 'audio.webm', label: 'Test audio' }
    })
    const audio = mountTarget.querySelector('audio')
    if (!audio) throw new Error('Expected an audio element')
    const media = stubMedia(audio, 8)
    media.element.dispatchEvent(new Event('ended'))
    await tick()

    clickButton(mountTarget, 'Play Test audio')
    await tick()

    expect(media.element.currentTime).toBe(0)
    expect(media.play).toHaveBeenCalledTimes(1)
    void unmount(component)
  })

  it('restarts an ended video recording from the beginning when play is pressed', async () => {
    const component = mount(VideoPlayer, {
      target: mountTarget,
      props: { src: 'video.webm', label: 'Test video' }
    })
    const video = mountTarget.querySelector('video')
    if (!video) throw new Error('Expected a video element')
    const media = stubMedia(video, 8)
    media.element.dispatchEvent(new Event('ended'))
    await tick()

    clickButton(mountTarget, 'Play Test video')
    await tick()

    expect(media.element.currentTime).toBe(0)
    expect(media.play).toHaveBeenCalledTimes(1)
    void unmount(component)
  })
})
