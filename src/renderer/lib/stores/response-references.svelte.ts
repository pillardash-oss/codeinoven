import type { PromptReference } from '$shared/types'
import type { MarkPoint } from '$lib/annotation-marks'
import { rendererRecovery } from './renderer-recovery.svelte'

/**
 * How many threads may hold composer references at once. A cap on *threads*, not
 * on a thread's references: one conversation carries as many as the user gives
 * it, and trimming a thread's list would be the app deciding to drop a comment
 * the user attached.
 */
const MAX_THREADS_WITH_REFERENCES = 200

export interface ResponseReferenceAnchor extends PromptReference {
  /**
   * Response selections anchor to a message range. A design reference has no
   * range: it points at an element in a served page. A document annotation is
   * anchored to character offsets inside the rendered document named by
   * `filePath`, so these stay optional for both of those kinds.
   */
  messageId?: string
  startOffset?: number
  endOffset?: number
  /** Element picks from a browser page (design and page references): the CSS
   *  path the page re-resolves the element by after a layout shift, so its pin
   *  stays on the element. */
  selector?: string
  /** Element picks: the framed screen the selector belongs to, when the element
   *  was picked inside a canvas frame rather than in the page itself. */
  frame?: string
  /** Element picks: the browser tab the element was picked from, so the panel
   *  knows which tab a reference's pin belongs to. */
  tabId?: string
  /** Design references: the page's entry file inside that design folder, so a
   *  comment whose page was closed can be reopened on the very screen the
   *  element was picked from instead of the folder's default one. Absent on a
   *  picker used on the folder listing, and on references written before it
   *  existed. */
  designEntry?: string
  /** Design references: the design page this comment belongs to, independent of
   *  the tab it was written in. A design can be shown in a thread's own tab, in
   *  its screen's tab from the board, or in a tab the app reopened, and the pin
   *  has to be drawn on that page wherever it is opened next. Absent on
   *  references written before it existed, which fall back to `directory` and
   *  `designEntry`. */
  designId?: string
  /** Page element picks: the URL the element was picked on, so a comment whose
   *  tab has since been closed can reopen the very page it was written about. */
  pageUrl?: string
  /** Document annotations: the project-relative path of the document the
   *  passage was annotated in, so a document's preview pins only its own
   *  annotations and the path travels with the prompt. */
  filePath?: string
  /** Video notes: the second on the composition the note was written at, so the
   *  timeline can place its row and a jump can seek the preview back to it. */
  seconds?: number
  /** Video notes and design references: the project-relative folder of the work
   *  the reference belongs to, so a note names its file the way a document
   *  annotation names its path, and a commented design element can be reopened
   *  from the folder it was picked in. */
  directory?: string
  /** Media marks: the artifact part the stroke was drawn on, whether that part
   *  is a still picture or a video. The conversation pins the mark to that media
   *  part, and the send renders the annotated picture from the same source, so
   *  the mark can never land on a different picture than the one the user
   *  circled. */
  mediaUrl?: string
  /** Media marks: the freehand stroke, every point normalized to 0..1 of the
   *  picture box. A single point is a tap. */
  points?: MarkPoint[]
  /** Media annotations drawn on a video frame or audio recording: the second
   *  whose frame was on screen when the stroke was drawn, or the second the audio
   *  comment was placed on. Its presence is what makes a mark a frame annotation
   *  or an audio note: the send composes the picture or sends the timecode so
   *  the agent knows which moment to address. */
  markSeconds?: number
  /** Media marks: the colour the stroke was drawn in. Absent on a mark whose
   *  drawer left the colour to the app's accent. */
  markColor?: string
  /** Media marks: the stroke's width in CSS pixels. Absent means the default. */
  markStrokeWidth?: number
  /** Media marks: the shorter edge of the picture the stroke was drawn on, in CSS
   *  pixels. The composed picture is usually a different size, so this is the
   *  ratio that keeps the stroke as heavy as the user drew it. */
  markSurfaceEdge?: number
  /** Artifact element picks: a stable key for the artifact card the element
   *  was picked in, so the card that drew the element is the one that pins it. */
  artifactKey?: string
}

/**
 * Whether a reference is an excerpt selected from an assistant response.
 *
 * Only that kind is anchored to a message range: it is the one reference a
 * conversation re-highlights and edits in place, and the one the store
 * renumbers. A picked design element is pinned by its own page and an annotated
 * document passage by its own file, so both keep the label they were created
 * with.
 */
export function isResponseSelection(reference: Pick<PromptReference, 'kind'>): boolean {
  return reference.kind === undefined || reference.kind === 'selection'
}

/**
 * Whether a reference has a surface that can be opened on it to edit its comment.
 *
 * Every reference's comment is written on the surface that draws it: a response
 * selection's highlight is in the conversation, an annotated document's passage
 * is in the file panel's annotate view, and a picked design element's pin is in
 * the browser tab it was picked from. The composer offers the jump for all
 * three, so a comment can be read and edited from where it is listed rather than
 * only from the surface that happens to be on screen.
 */
export function referenceHasEditableSurface(
  reference: Pick<PromptReference, 'kind'> & { points?: readonly unknown[] }
): boolean {
  // A picture reference with no stroke names a frame rather than a place on it:
  // there is no mark to reopen, so the composer offers no edit action for it.
  if (reference.kind === 'image') return (reference.points?.length ?? 0) > 0
  return (
    isResponseSelection(reference) ||
    reference.kind === 'file' ||
    reference.kind === 'design' ||
    reference.kind === 'page' ||
    reference.kind === 'video' ||
    reference.kind === 'audio' ||
    reference.kind === 'svg' ||
    reference.kind === 'html'
  )
}

/**
 * One entry per reference id.
 *
 * A reference id is an identity, not a position: a picked design element's id is
 * the page marker's id, and a selection's is generated once when it is created.
 * Two entries with the same id are therefore the same reference, and every
 * surface renders the list as a keyed block, which rejects a repeated key
 * outright. The first occurrence wins, so a duplicate can never reach a renderer.
 */
export function uniqueReferencesById(
  references: readonly ResponseReferenceAnchor[]
): ResponseReferenceAnchor[] {
  const unique: ResponseReferenceAnchor[] = []
  for (const reference of references) {
    // The list is capped at a couple of dozen entries, so a scan beats pulling a
    // reactive collection into a pure helper.
    if (unique.some((entry) => entry.id === reference.id)) continue
    unique.push(reference)
  }
  return unique
}

/**
 * Fold one reference into a list: replace the entry with the same id, or append
 * it when the id is new.
 *
 * A pick is reported by the id of the page marker it created, so the same pick
 * delivered twice names one reference. Replacing keeps that true and leaves the
 * list's keys unique.
 */
export function mergeReferenceById(
  references: readonly ResponseReferenceAnchor[],
  reference: ResponseReferenceAnchor
): ResponseReferenceAnchor[] {
  const index = references.findIndex((entry) => entry.id === reference.id)
  if (index < 0) return [...references, reference]
  return references.map((entry, position) =>
    position === index ? { ...entry, ...reference } : entry
  )
}

/** Called with the thread whose references changed. */
type ReferencesListener = (projectId: string, threadId: string) => void

function referenceKey(projectId: string, threadId: string): string {
  return JSON.stringify([projectId, threadId])
}

class ResponseReferencesState {
  private references = $state<Record<string, ResponseReferenceAnchor[]>>({})
  /**
   * Parts of the app that must react to a write rather than to a rendered value.
   *
   * The browser panel is the one listener: it owns a page's pins, which are not
   * a render of this state but a set of elements drawn by an injected script, so
   * it has to be told when to re-publish them. A subscription keeps that out of
   * an `$effect`, where the write would be a side effect of a read.
   */
  private readonly listeners = new Set<ReferencesListener>()

  subscribe(listener: ReferencesListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  forThread(projectId: string, threadId: string): ResponseReferenceAnchor[] {
    return this.references[referenceKey(projectId, threadId)] ?? []
  }

  /**
   * The conversation holding this exact reference, or null when nothing does.
   *
   * A reference names the thread that wrote it, and a browser tab can outlive
   * that naming: a screen tab's id is derived from the screen, so opening the
   * same screen from another conversation moves the tab while the comment stays
   * with the conversation that made it. Asking for the reference itself is what
   * survives that move, and it is also what tells a removal from a change of
   * owner.
   */
  findById(referenceId: string): {
    projectId: string
    threadId: string
    reference: ResponseReferenceAnchor
  } | null {
    for (const owner of this.owners()) {
      const reference = this.forThread(owner.projectId, owner.threadId).find(
        (candidate) => candidate.id === referenceId
      )
      if (reference) return { ...owner, reference }
    }
    return null
  }

  /** Every conversation with an element pick pinned to this browser tab. */
  forTab(tabId: string): { projectId: string; threadId: string }[] {
    const owners: { projectId: string; threadId: string }[] = []
    for (const owner of this.owners()) {
      const pinned = this.forThread(owner.projectId, owner.threadId).some(
        (reference) =>
          (reference.kind === 'design' || reference.kind === 'page') && reference.tabId === tabId
      )
      if (pinned) owners.push(owner)
    }
    return owners
  }

  /**
   * Every conversation that currently holds composer references, with its list.
   *
   * A browser tab can show a design another conversation wrote comments on (the
   * same screen opened from a second tab, or the thread's tab moved through the
   * work), so the pins are answered from every conversation rather than only the
   * one that owns the tab.
   */
  entries(): { projectId: string; threadId: string; references: ResponseReferenceAnchor[] }[] {
    return this.owners().map((owner) => ({
      ...owner,
      references: this.forThread(owner.projectId, owner.threadId)
    }))
  }

  /** Every conversation that currently holds composer references. */
  private owners(): { projectId: string; threadId: string }[] {
    return Object.keys(this.references).flatMap((key) => {
      try {
        const parsed: unknown = JSON.parse(key)
        if (!Array.isArray(parsed) || parsed.length !== 2) return []
        const [projectId, threadId] = parsed
        if (typeof projectId !== 'string' || typeof threadId !== 'string') return []
        return [{ projectId, threadId }]
      } catch {
        return []
      }
    })
  }

  setForThread(
    projectId: string,
    threadId: string,
    references: ResponseReferenceAnchor[],
    typingComment = false
  ): void {
    const key = referenceKey(projectId, threadId)
    let stored: ResponseReferenceAnchor[] = []
    if (references.length === 0) {
      delete this.references[key]
    } else {
      if (
        !(key in this.references) &&
        Object.keys(this.references).length >= MAX_THREADS_WITH_REFERENCES
      ) {
        const oldestKey = Object.keys(this.references)[0]
        if (oldestKey) delete this.references[oldestKey]
      }
      stored = uniqueReferencesById(references).map((reference, index) => ({
        ...reference,
        // A response selection is named by its position, and so is a picked
        // design element: both are shown as a number by the popover, and the
        // number has to agree with the surface that pins them (a highlight
        // bubble, a page pin). A mark drawn on a picture is the same deal:
        // still or a video frame, its number is drawn onto the composed
        // picture the agent receives   so it must be the number the composer
        // shows. A document annotation keeps the label
        // it was created with instead: its path names it on the document pin
        // and in the prompt, and it is what the model needs to find the
        // passage.
        label: isResponseSelection(reference)
          ? `Selection ${index + 1}`
          : reference.kind === 'file'
            ? reference.label
            : reference.kind === 'video'
              ? `Video note ${index + 1}`
              : reference.kind === 'audio'
                ? `Audio note ${index + 1}`
                : reference.kind === 'image'
                  ? `Mark ${index + 1}`
                  : reference.kind === 'page'
                    ? `Page element ${index + 1}`
                    : reference.kind === 'svg' || reference.kind === 'html'
                      ? `Artifact element ${index + 1}`
                      : `Design element ${index + 1}`
      }))
      this.references[key] = stored
    }
    // Written per thread, never by replacing the whole record: the record is
    // `$state`, so a keyed write invalidates only the surfaces reading that one
    // thread, while a fresh record invalidates every reader in the app — the
    // sidebar, the header and each open composer — on every keystroke of an
    // annotation comment.
    // Mirror into the recovery snapshot so annotations survive thread switches
    // and app restarts, alongside the rest of the composer draft. Writing the
    // references is a deliberate edit, so the store commits the slot at once
    // rather than after the typing debounce. A comment still being typed is
    // the exception: it commits once the typing pauses.
    rendererRecovery.setPromptReferences(projectId, threadId, stored, typingComment)
    for (const listener of this.listeners) listener(projectId, threadId)
  }

  clearThread(projectId: string, threadId: string): void {
    this.setForThread(projectId, threadId, [])
  }

  /** Attach or clear the user comment on a single reference anchor. */
  updateComment(projectId: string, threadId: string, referenceId: string, comment: string): void {
    this.updateStoredComment(projectId, threadId, referenceId, comment.trim() || undefined)
  }

  /** Persist an in-progress comment exactly as typed so dismissing the editor
   *  or restarting the app cannot discard the user's draft. */
  updateCommentDraft(
    projectId: string,
    threadId: string,
    referenceId: string,
    comment: string
  ): void {
    this.updateStoredComment(
      projectId,
      threadId,
      referenceId,
      comment.trim() ? comment : undefined,
      true
    )
  }

  private updateStoredComment(
    projectId: string,
    threadId: string,
    referenceId: string,
    comment: string | undefined,
    typingComment = false
  ): void {
    const key = referenceKey(projectId, threadId)
    const current = this.references[key] ?? []
    this.setForThread(
      projectId,
      threadId,
      current.map((reference) =>
        reference.id === referenceId ? { ...reference, comment } : reference
      ),
      typingComment
    )
  }
}

export const responseReferencesState = new ResponseReferencesState()
