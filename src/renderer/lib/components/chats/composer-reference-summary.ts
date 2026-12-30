import type { PromptReference } from '$shared/types'

/**
 * Wording for a composer's attached references.
 *
 * A composer can carry six kinds of reference: an excerpt selected from an
 * assistant response, an element picked from a design in the in-app browser, an
 * element picked on any other page of that browser, a passage annotated in a
 * project document, a moment noted on a video composition's timeline, a timestamp
 * commented on an audio recording, a freehand mark drawn on a picture the agent
 * rendered (a still, or one frame of a video), and an element picked inside an
 * inline artifact (HTML or SVG). The strip and
 * its popover both show a count, so the count's noun has to agree with what is
 * actually attached rather than always saying "selections".
 */
export interface ComposerReferenceSummary {
  total: number
  /** How many references are picked elements, from a design, a page or an inline
   *  artifact. */
  elements: number
  /** How many references are passages annotated in a project document. */
  annotations: number
  /** How many references are moments noted on a video composition or timestamps
   *  commented on an audio recording. */
  notes: number
  /** How many references are freehand marks drawn on a rendered picture, still or
   *  video frame. */
  marks: number
  /** How many references are response selections. */
  selections: number
  /** Plural noun for the group. */
  noun: 'element' | 'annotation' | 'note' | 'mark' | 'selection' | 'item'
  /** Count plus noun, e.g. `3 selections`. */
  label: string
  /** Sentence fragment for an aria-label, e.g. `3 attached selections`. */
  aria: string
}

export function summarizeComposerReferences(
  references: readonly PromptReference[]
): ComposerReferenceSummary {
  const elements = references.filter(
    (reference) =>
      reference.kind === 'design' ||
      reference.kind === 'page' ||
      reference.kind === 'svg' ||
      reference.kind === 'html'
  ).length
  const annotations = references.filter((reference) => reference.kind === 'file').length
  const notes = references.filter(
    (reference) => reference.kind === 'video' || reference.kind === 'audio'
  ).length
  const marks = references.filter((reference) => reference.kind === 'image').length
  const selections = references.length - elements - annotations - notes - marks
  // One noun only while every reference is the same kind; a mixed set is named
  // by the group, because neither noun would describe all of it.
  const kinds = [elements, annotations, notes, marks, selections].filter(
    (count) => count > 0
  ).length
  const noun =
    kinds > 1
      ? 'item'
      : notes > 0
        ? 'note'
        : annotations > 0
          ? 'annotation'
          : marks > 0
            ? 'mark'
            : elements > 0
              ? 'element'
              : 'selection'
  const plural = noun === 'item' ? 'items' : `${noun}s`
  // A single reference is named, not counted, so `1 selection` never reads as
  // `1 selections`.
  const counted = references.length === 1 ? noun : plural
  return {
    total: references.length,
    elements,
    annotations,
    notes,
    marks,
    selections,
    noun,
    label: `${references.length} ${counted}`,
    aria: `${references.length} attached ${counted}`
  }
}
