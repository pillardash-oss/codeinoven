import { describe, expect, it } from 'vitest'
import { reconcileVideoEditAudio } from '../../src/lib/video/legacy-audio'
import { validateVideoEdit } from '../../src/lib/video/edit'
import {
  describeVideoProjectManifest,
  type VideoProjectManifest
} from '../../src/lib/video/project'
import { validateVideoStudio, type VideoStudioDocument } from '../../src/lib/video/studio'

function manifest(audio: string[], duration = 15): VideoProjectManifest {
  return describeVideoProjectManifest({
    width: 1080,
    height: 1080,
    fps: 30,
    duration,
    audio,
    audioPolicy: audio.length ? 'required' : 'silent'
  })
}

function baseEdit(overrides: Record<string, unknown> = {}) {
  return validateVideoEdit({
    version: 1,
    background: 'composition',
    duration: 15,
    assets: [],
    tracks: [
      { id: 'picture', name: 'Video', kind: 'video', volume: 1 },
      { id: 'dialogue', name: 'Audio', kind: 'audio', volume: 1 },
      { id: 'overlays', name: 'Overlays', kind: 'overlay', volume: 1 }
    ],
    clips: [],
    regions: [],
    changes: [],
    ...overrides
  })
}

function studio(
  edit: ReturnType<typeof baseEdit>,
  audioTracks: VideoStudioDocument['audioTracks'] = []
) {
  return validateVideoStudio({
    version: 1,
    controls: [],
    captions: [],
    captionStyle: 'plain',
    audioTracks,
    edit
  })
}

describe('reconcileVideoEditAudio', () => {
  it('leaves a document without an edit untouched', () => {
    const document = validateVideoStudio({ version: 1, audioTracks: [] })
    expect(reconcileVideoEditAudio(document, manifest(['sound.wav']))).toBe(document)
  })

  it('adds a declared manifest soundtrack to an edit with no audio clips', () => {
    const document = reconcileVideoEditAudio(studio(baseEdit()), manifest(['sound.wav']))
    const edit = document.edit!
    expect(edit.clips).toHaveLength(1)
    expect(edit.clips[0]).toMatchObject({
      trackId: 'dialogue',
      start: 0,
      sourceStart: 0,
      duration: 15,
      volume: 1
    })
    expect(edit.assets[0]).toMatchObject({ source: 'sound.wav', kind: 'audio', hasAudio: true })
    expect(() => validateVideoEdit(edit)).not.toThrow()
  })

  it('keeps an existing clip for the same source instead of duplicating it', () => {
    const edit = baseEdit({
      assets: [
        {
          id: 'asset-sound',
          name: 'sound.wav',
          source: 'sound.wav',
          kind: 'audio',
          duration: 15,
          width: 0,
          height: 0,
          hasAudio: true
        }
      ],
      clips: [
        {
          id: 'clip-sound',
          assetId: 'asset-sound',
          trackId: 'dialogue',
          start: 0,
          sourceStart: 0,
          duration: 15,
          speed: 1,
          volume: 0.8
        }
      ]
    })
    const document = reconcileVideoEditAudio(studio(edit), manifest(['sound.wav']))
    expect(document.edit?.clips).toHaveLength(1)
    expect(document.edit?.clips[0]?.id).toBe('clip-sound')
  })

  it('replaces a full-length legacy bed when the manifest names a new soundtrack', () => {
    const edit = baseEdit({
      duration: 16,
      assets: [
        {
          id: 'asset-old',
          name: 'sound.wav',
          source: 'sound.wav',
          kind: 'audio',
          duration: 16,
          width: 0,
          height: 0,
          hasAudio: true
        }
      ],
      clips: [
        {
          id: 'clip-old',
          assetId: 'asset-old',
          trackId: 'dialogue',
          start: 0,
          sourceStart: 0,
          duration: 16
        }
      ]
    })
    const document = reconcileVideoEditAudio(studio(edit), manifest(['soundtrack.wav'], 15))
    const reconciled = document.edit!
    expect(reconciled.clips.map((clip) => clip.id)).toEqual(['legacy-audio-clip-0'])
    expect(reconciled.assets.map((asset) => asset.source)).toContain('soundtrack.wav')
    expect(() => validateVideoEdit(reconciled)).not.toThrow()
  })

  it('keeps legacy studio tracks ahead of the manifest list', () => {
    const document = reconcileVideoEditAudio(
      studio(baseEdit(), [{ source: 'legacy.wav', start: 1, trim: 0, duration: 5, gain: 0.5 }]),
      manifest(['sound.wav'])
    )
    expect(document.edit?.assets.map((asset) => asset.source)).toEqual(['legacy.wav'])
    expect(document.edit?.clips[0]).toMatchObject({ start: 1, duration: 5, volume: 0.5 })
  })
})
