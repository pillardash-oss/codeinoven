import type { VideoEditAsset, VideoEditClip, VideoEditTrack } from './edit'
import type { VideoProjectManifest } from './project'
import type { VideoStudioDocument } from './studio'

interface LegacyAudioTrack {
  source: string
  start: number
  trim: number
  duration: number
  gain: number
}

/**
 * Fold the soundtrack a composition declares outside its edit into the edit.
 *
 * `composition.json`'s `audio` list and `studio.json`'s legacy `audioTracks` are
 * still the author-facing soundtrack contract: an authored composition names its
 * sound there, and an assistant may update that list after the editable timeline
 * was created. The source-preserving editor owns playback once `edit` exists, so
 * without this pass those declared tracks stop sounding entirely or come back
 * stale after the manifest changes.
 *
 * An already-represented source is left alone so migrated clips keep their trims,
 * fades and mix settings. A full-length audio clip that the migration created from
 * an older manifest is dropped when the manifest now names a different soundtrack;
 * otherwise the preview would play both the old bed and its replacement at once.
 * Self-contained so the generated composition runtime can serialize it verbatim.
 */
export function reconcileVideoEditAudio(
  document: VideoStudioDocument,
  manifest: VideoProjectManifest | null
): VideoStudioDocument {
  const edit = document.edit
  if (!edit) return document
  const legacy: LegacyAudioTrack[] = document.audioTracks.length
    ? document.audioTracks.map((track) => ({
        source: track.source,
        start: track.start,
        trim: track.trim,
        duration: track.duration,
        gain: track.gain
      }))
    : (manifest?.audio ?? []).map((source) => ({
        source,
        start: 0,
        trim: 0,
        duration: manifest && manifest.duration > 0 ? manifest.duration : edit.duration,
        gain: 1
      }))
  if (!legacy.length) return document

  const assetsById = new Map(edit.assets.map((asset) => [asset.id, asset]))
  const legacySources = new Set(legacy.map((track) => track.source))
  const hasPicture = edit.clips.some((clip) => {
    const asset = assetsById.get(clip.assetId)
    return Boolean(asset && asset.kind !== 'audio')
  })
  const replacedLegacyClips = new Set<string>()
  if (!hasPicture)
    for (const clip of edit.clips) {
      const asset = assetsById.get(clip.assetId)
      if (!asset || asset.kind !== 'audio' || legacySources.has(asset.source)) continue
      if (
        clip.start <= 0.001 &&
        clip.sourceStart <= 0.001 &&
        clip.speed === 1 &&
        clip.duration >= edit.duration - 0.05
      )
        replacedLegacyClips.add(clip.id)
    }

  const clips = edit.clips.filter((clip) => !replacedLegacyClips.has(clip.id))
  const assets: VideoEditAsset[] = [...edit.assets]
  const tracks: VideoEditTrack[] = [...edit.tracks]
  const usedIds = new Set<string>([
    ...assets.map((asset) => asset.id),
    ...tracks.map((track) => track.id),
    ...clips.map((clip) => clip.id),
    ...edit.regions.map((region) => region.id),
    ...edit.changes.map((change) => change.id)
  ])
  const uniqueId = (base: string): string => {
    let candidate = base
    let suffix = 1
    while (usedIds.has(candidate)) candidate = `${base}-${suffix++}`
    usedIds.add(candidate)
    return candidate
  }
  const activeSources = new Set(
    clips
      .map((clip) => assetsById.get(clip.assetId)?.source)
      .filter((source): source is string => typeof source === 'string')
  )
  let editDuration = edit.duration
  let changed = replacedLegacyClips.size > 0
  let targetTrack =
    tracks.find((track) => track.kind === 'audio' && track.id === 'dialogue') ??
    tracks.find((track) => track.kind === 'audio')

  for (const [index, track] of legacy.entries()) {
    if (activeSources.has(track.source)) continue
    const duration = Math.max(0.001, track.duration)
    let asset = assets.find((item) => item.source === track.source && item.kind === 'audio')
    if (!asset) {
      asset = {
        id: uniqueId(`legacy-audio-asset-${index}`),
        name: track.source.split(/[\\/]/u).pop() || track.source,
        source: track.source,
        kind: 'audio',
        duration: track.trim + duration,
        width: 0,
        height: 0,
        hasAudio: true
      }
      assets.push(asset)
    }
    if (!targetTrack) {
      targetTrack = {
        id: uniqueId('legacy-audio'),
        name: 'Audio',
        kind: 'audio',
        locked: false,
        muted: false,
        hidden: false,
        volume: 1
      }
      tracks.push(targetTrack)
    }
    const usableDuration = Math.max(0.001, Math.min(duration, asset.duration - track.trim))
    const clip: VideoEditClip = {
      id: uniqueId(`legacy-audio-clip-${index}`),
      assetId: asset.id,
      trackId: targetTrack.id,
      start: track.start,
      sourceStart: track.trim,
      duration: usableDuration,
      speed: 1,
      volume: Math.min(4, Math.max(0, track.gain)),
      opacity: 1,
      rect: { x: 0, y: 0, width: 1, height: 1 },
      crop: { x: 0, y: 0, width: 1, height: 1 },
      grade: { exposure: 0, contrast: 1, saturation: 1, temperature: 0, hue: 0 },
      audio: { highpass: 20, lowpass: 20000, deess: 0, compression: 0, pan: 0 },
      fadeIn: 0,
      fadeOut: 0,
      transition: { kind: 'none', duration: 0 }
    }
    clips.push(clip)
    assetsById.set(asset.id, asset)
    activeSources.add(track.source)
    editDuration = Math.max(editDuration, track.start + usableDuration)
    changed = true
  }

  if (!changed) return document
  return {
    ...document,
    edit: {
      ...edit,
      duration: editDuration,
      assets,
      tracks,
      clips
    }
  }
}
