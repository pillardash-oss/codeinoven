/**
 * What an agent may do to a page.
 *
 * A browser tab's assistant conversation answers about the page on screen, so its
 * browser capability is attached to that tab. Reading operations observe it;
 * mutations act on it. Clicks, typing and navigation are never gated: a browser
 * assistant that stops to ask before every click is not an assistant. One
 * mutation does decide something the page cannot do for itself, which local files
 * a site may read, and that single decision is the one the user answers.
 */

/**
 * The browser operations that only observe a page.
 */
export const ATTACHED_PAGE_READ_OPERATIONS = new Set([
  'snapshot',
  'screenshot',
  'console',
  'wait',
  'query'
])

/**
 * The browser operations that act on a page.
 *
 * Upload is listed here because it acts on the page, but it is the one operation
 * whose local-file decision is put to the user through the thread's permission
 * card rather than the page's own consent. It never opens a native file chooser:
 * a chooser is a window nobody asked for, it steals the pointer from whatever the
 * user was doing, and the file it returns is not the file the agent named.
 */
export const ATTACHED_PAGE_MUTATION_OPERATIONS = new Set([
  'click',
  'type',
  'press',
  'select',
  'check',
  'mouse',
  'drag',
  'scroll',
  'navigate',
  'reload',
  'viewport',
  'upload',
  'evaluate',
  'run'
])

/**
 * One upload an agent asked for, as the permission card describes it.
 *
 * The page receives the exact files this carries, so the card is the whole
 * decision: which local bytes a site reads. Nothing else about an upload is
 * negotiated, and a request the user refuses never reaches the page.
 */
export interface BrowserUploadApproval {
  projectId: string
  threadId: string
  sessionId?: string
  tabId: string
  /** The site the files would be handed to. */
  origin: string
  /** The page an upload was requested on, for the card's context. */
  pageUrl: string
  /** The absolute local files the page would receive. */
  paths: string[]
  /** Human-readable description shown on the permission card. */
  action: string
}

/** Outcome of the upload card. An alternative carries the user's correction. */
export interface BrowserUploadDecision {
  approved: boolean
  alternative?: string
}

/**
 * Resolves an agent upload through the thread's permission card.
 *
 * The app supplies it at boot, because only the chat engine owns the card, the
 * thread status and the notification the user answers from.
 */
export type BrowserUploadApprover = (
  request: BrowserUploadApproval
) => Promise<BrowserUploadDecision | boolean>
