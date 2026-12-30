import type { ThinkingLevel } from './common'
import type { OvenAppearance } from '../ovens'
import type { PromptProjectReference, PromptReference } from './agent'
import type {
  AgentMessageOrigin,
  AgentMessageVisibility,
  AgentSubagentActivity,
  AgentToolState,
  UserMessagePresentation
} from './agent-parts'
import type {
  AgentBankedResets,
  AgentRateLimitWindow,
  AgentTokenUsage,
  AgentUsageCredits,
  NormalizedUsage,
  UsagePricingProvenance
} from './usage'
import type { TraceSpan } from '../working-trace-span'

/**
 * A picture the agent drew to make one option judgeable.
 *
 * A question about something that does not exist yet (a new mark on a card, a
 * layout, a flow) cannot be answered from words alone: the user is asked to
 * choose between things they cannot see. The agent therefore creates the
 * smallest picture that shows what an option means and pastes it into that
 * option, and the card offers it behind the option's eye button.
 *
 * The eye is the alternative to the walkthrough (the copyable instruction): the
 * same option, two ways to understand the same choice. When an option carries
 * both, the card draws the two buttons side by side, divided by a rule.
 *
 * Exactly one of the fields is set, in this precedence order:
 *
 *  - `html`   a self-contained HTML document (no scripts, inline styles only)
 *  - `svg`    raw SVG markup drawn as an image
 *  - `image`  markup that renders as an image, e.g. an agent-generated picture
 *  - `mermaid` a Mermaid diagram, for an agent that can draw nothing else
 */
export interface AgentQuestionVisual {
  /** Self-contained HTML drawn in a sandboxed frame. */
  html?: string
  /** Raw SVG markup, rendered as a themed image. */
  svg?: string
  /** An image the agent generated or a picture reference it named. */
  image?: string
  /** Mermaid source, rendered by the app's own diagram renderer. */
  mermaid?: string
  /** One short line naming what the picture shows. */
  caption?: string
}

/** A selectable option within an agent question. */
export interface AgentQuestionOption {
  label: string
  description?: string
  /**
   * Optional step-by-step text the user must follow to produce this answer
   * (a command to paste, a sequence to run). It is never sent back to the
   * agent: the UI surfaces it in a copyable modal so the user can act on it.
   */
  instruction?: string
  /** Explicit provider recommendation, or inferred from a “(Recommended)” label. */
  recommended?: boolean
  /**
   * A picture of what picking this option produces, shown behind the option's
   * eye button. Never sent back to the agent.
   */
  visual?: AgentQuestionVisual
}

/**
 * One utility inside an agent proposal, described because the user has to judge
 * it: an approval screen that names only "an MCP server" asks the user to trust a
 * bundle they cannot see.
 */
export interface AgentUtilitySuggestionUtility {
  /** Utility name as it will appear in Utilities. */
  name: string
  /** Utility kind, e.g. `mcp` or `skill`. */
  kind: string
  /**
   * What the utility connects to or carries: for an MCP server its transport and
   * URL or launch command, for a skill where its instructions come from. Always
   * the installable target, never a credential.
   */
  source: string
  /** The utility's own description, when it declares one. */
  description?: string
}

/**
 * A capability an agent proposed for the user to install, carried on the
 * question that renders as the suggestion card. The app installs the proposed
 * bundle through Utilities only when the user accepts.
 */
export interface AgentUtilitySuggestionEntry {
  /** Stable id the settlement is correlated against. */
  id: string
  /** Bundle/display name shown as the card title. */
  name: string
  /** Utility kinds the proposal installs, for the one-line summary. */
  kinds: string[]
  /** Plain-language reason from the agent, shown as the card body. */
  reason: string
  /**
   * Exactly what accepting installs, in order. The card lists these so the
   * decision is made against the real tools rather than a bundle name; a
   * suggestion the registry already rejected never reaches a card at all.
   */
  utilities: AgentUtilitySuggestionUtility[]
}

/**
 * One remote MCP server that asked to be authorized before it will answer.
 *
 * The card is the app's, not the agent's: the agent only ever sees the tool call
 * resume once the server accepts the grant, and this is everything the card needs
 * to name the server, explain what the server wants, and say how far the grant
 * reaches. It never carries a token, a code, or a client secret.
 */
export interface AgentMcpSignInTarget {
  /** Installed MCP utility the grant belongs to. */
  utilityId: string
  /** The server's own name, as Utilities shows it. */
  name: string
  /** Where the server lives: its URL, or its launch command for a local server. */
  endpoint?: string
  /** Host the card resolves the server's icon from, when it has one. */
  iconHost?: string
  /**
   * How far the grant reaches once it lands. A global utility is authorized for
   * the whole app; a project- or thread-scoped one only where it is installed.
   */
  grantScope: 'global' | 'project' | 'thread'
  /** What the agent was doing when the server refused, in the user's terms. */
  reason?: string
}

/** A structured question the agent is asking the user. */
export interface AgentQuestion {
  /** OpenCode question request id (used to submit the answer via the question API). */
  requestId?: string
  /** The question text. */
  prompt: string
  /** Very short label (max 30 chars) shown as a header. */
  header?: string
  /** Optional context or description providing background for the question. */
  description?: string
  /** Predefined answer options the user can pick from. */
  options?: string[]
  /** Predefined answer options with descriptions (richer format from OpenCode). */
  richOptions?: AgentQuestionOption[]
  /** Allow the user to select multiple options. */
  multiple?: boolean
  /** Allow the user to type a custom answer (default: true). */
  custom?: boolean
  /** The question asks the user to share files; offer composer-style file attachment. */
  fileRequest?: boolean
  /** The question asks for a secret value; render a password input instead of options. */
  secretRequest?: boolean
  /** Stable id of one secret in a `cio_ask_secret` request. */
  secretId?: string
  /** Environment variable the collected value is exposed under. */
  secretEnvironmentVariable?: string
  /** Utility this secret is bound to as a credential, when the agent named one. */
  secretUtilityId?: string
  /**
   * The question proposes installing a discovered capability. It renders as the
   * suggestion card and is answered by the canonical question submission; the
   * app installs the proposal only when the user picks the install option.
   */
  utilitySuggestion?: AgentUtilitySuggestionEntry
  /**
   * The question is the app's MCP sign-in card. It renders as a card with the
   * server's name and icon, a Sign in action, and an alternative instruction
   * the agent follows without the server; the canonical question submission
   * settles the tool call waiting on it.
   */
  mcpSignIn?: AgentMcpSignInTarget
  /** The user's submitted answer text. */
  answer?: string
  /** Raw tool input payload, preserved for debugging schema drift. */
  rawInput?: string
}

/** One provider-native question request, preserving ordered question batches. */
export interface AgentQuestionRequest {
  requestId: string
  sessionId: string
  questions: AgentQuestion[]
  tool?: { messageID: string; callID: string }
  /** Provider transport details needed to answer the blocked native request. */
  metadata?: Record<string, unknown>
}

/**
 * One entry of a secret card the user is filling in.
 *
 * A card with several secrets is filled over minutes, often with a trip to
 * another thread or another app in between, so what has been typed so far is
 * held for the request instead of inside the mounted card. The draft lives only
 * while the request is pending: it is dropped the moment the request settles, so
 * a value never outlives the answer it belongs to.
 */
export interface AgentSecretDraft {
  /** The pasted value, kept out of the transcript and never persisted. */
  value?: string
  /** An instruction that reuses a value the device already holds. */
  alternative?: string
  /** The entry is answered with an instruction instead of a pasted value. */
  alternativeMode?: boolean
}

/** Authoritative pending request metadata owned by the main process. */
export interface PendingAgentQuestionRequest extends AgentQuestionRequest {
  projectId: string
  threadId: string
  createdAt: number
  activeQuestionIndex: number
  answers: string[][]
  interactedQuestionIndexes: number[]
  /**
   * Progress of a secret card, aligned with `questions`. Held only while the
   * request is pending and cleared with it, and never written to `answers` so
   * a value can never reach the transcript, the provider, or a durable record.
   */
  secretDrafts?: AgentSecretDraft[]
  expiresAt?: number
}

export type AgentQuestionResolution = 'answered' | 'dismissed' | 'timed_out'

/**
 * One entry of a `cio_ask_secret` submission. Each requested secret is answered
 * on its own: with a pasted value, or with an instruction that lets the app
 * reuse a value the device already holds for it. The value, when present, is
 * transient: it is consumed by the main process (vault + harness environment)
 * and never persisted in the thread transcript or returned to the renderer.
 */
export type AgentSecretSubmission =
  | {
      /** Id of the secret question the value answers. */
      secretId: string
      value: string
    }
  | {
      /** Id of the secret question the instruction answers. */
      secretId: string
      /** What the agent should use or do instead of a pasted value. */
      alternative: string
    }

/** A renderable piece of an agent message. */
export type AgentPart =
  | {
      type: 'text'
      id: string
      messageID: string
      text: string
      /** Codex can emit user-visible progress before its final answer. */
      phase?: 'commentary' | 'final_answer'
    }
  | {
      type: 'reasoning'
      id: string
      messageID: string
      text: string
      /** Provider-reported concise thinking summary, when available. */
      summary?: string
      time?: { start?: number; end?: number }
    }
  | {
      type: 'tool'
      id: string
      messageID: string
      callID: string
      tool: string
      /** True when this call ran model-written code (a code-mode script) or
       *  was made from inside one. The trace renders it with the code glyph. */
      codeMode?: boolean
      /**
       * Friendly one-line action this call performed ("Searched the web"),
       * snapshotted when the app first saw the part so a trace never re-derives
       * it at render time. Absent on threads recorded before it existed, and on
       * calls whose action cannot be named without repeating a raw tool name;
       * those rows fall back to `state.title` or the tool name.
       */
      actionLabel?: string
      state: AgentToolState
    }
  | {
      type: 'subagent'
      id: string
      messageID: string
      callID?: string
      activity: AgentSubagentActivity
    }
  | {
      type: 'file'
      id: string
      messageID: string
      mime: string
      url: string
      filename?: string
    }
  | {
      type: 'question'
      id: string
      messageID: string
      callID?: string
      question: AgentQuestion
    }
  | { type: 'step-start'; id: string; messageID: string }
  | {
      type: 'step-finish'
      id: string
      messageID: string
      reason: string
      cost?: number
      tokens?: AgentTokenUsage
      normalizedUsage?: NormalizedUsage
    }
  | {
      type: 'compaction'
      id: string
      messageID: string
      auto: boolean
      overflow?: boolean
      /** Completed compaction output, attached by the presentation layer. */
      summary?: string
      /** Pi retains recent context before the compaction record. */
      firstKeptEntryId?: string
      firstKeptCreatedAt?: number
    }
  | {
      type: 'compaction-summary'
      id: string
      messageID: string
      text: string
    }
  | {
      type: 'user-presentation'
      id: string
      messageID: string
      presentation: UserMessagePresentation
    }
  /**
   * The conversation message a user answered directly, shown above their words.
   *
   * A group conversation collects replies from several threads, so answering one
   * of them is a reply in the ordinary sense: the bubble says what is being
   * answered and opens it, and the words underneath went to that thread. The
   * excerpt and the title are snapshots, because the answer keeps reading as the
   * reply it was even after the other conversation is renamed or removed.
   */
  | {
      type: 'reply'
      id: string
      messageID: string
      /** The conversation the user replied into. */
      projectId: string
      threadId: string
      /** That conversation's title when the reply was written. */
      title: string
      /** Who spoke the answered reply. */
      speakerName: string
      /** The message in this conversation that was answered, for the jump back. */
      repliedMessageId: string
      /** A short excerpt of what was answered. */
      excerpt: string
    }
  | {
      type: 'cited'
      id: string
      messageID: string
      /** The name the card leads with: the entry's own name, or a report's title. */
      name: string
      /** Workspace-relative path the card opens. */
      path: string
      /** A folder opens in the file tree; a file opens in the file viewer. */
      kind: 'file' | 'directory'
      /** Last modification time of the entry on disk. */
      modifiedAt: number
      /**
       * The authored work this folder is, when it is one: a design or a
       * composition opens served in the browser rather than as a file tree.
       */
      work?: 'design' | 'video'
    }

/** A generated image that can be previewed from a conversation or its context sidebar. */
export interface AgentArtifact {
  id: string
  kind: 'image'
  filename: string
  mime: string
  path: string
  url: string
  messageId: string
  createdAt: number
  scope: 'chat' | 'project'
  /** Project-relative path when the artifact lives inside the active project. */
  relativePath?: string
}

/**
 * The assistant that spoke a message in a group thread, captured as a snapshot.
 *
 * A group conversation shows several speakers in one transcript, and the speaker
 * is a fact about the message, not about the thread: two replies from two
 * assistants sit side by side. The name, icon and colour are copied at write
 * time so history renders the speaker it had then, and renaming or deleting an
 * assistant never rewrites what the conversation recorded.
 */
export interface MessageAuthor {
  assistantId: string
  name: string
  /**
   * The conversation this reply was spoken from, when it belongs to another
   * thread than the one it is written into. A group chat shows replies from the
   * thread each answer came from, and this is what lets a bubble be answered
   * back in that thread instead of in the group.
   */
  projectId?: string
  threadId?: string
  /** Stored icon image filename, resolved through the assistant icon cache. */
  icon?: string
  /** Selected SVG icon key. */
  iconType?: string
  /** Sanitized custom SVG pasted by the user. */
  customSvg?: string
  /** Accent colour the speaker's row wears in the assistant panel. */
  color?: string
}

/** A message in the agent conversation. */
export interface AgentMessage {
  /** App-published artifact row independent of the assistant turn trace. */
  inlineArtifact?: boolean
  id: string
  role: 'user' | 'assistant'
  /**
   * The assistant that spoke this message in a group thread. Absent on every
   * other message   an ordinary thread's single author is implied by the thread
   * itself, and a user message's author is the user.
   */
  author?: MessageAuthor
  /** Who produced the display-facing record. */
  origin?: AgentMessageOrigin
  /** Which UI channel may load this record. */
  visibility?: AgentMessageVisibility
  /** Renderer-only: a user message that only steers the running turn, so it
   *  must not open or close one. Set on the in-memory copy while the steer is
   *  held for its undo window and never persisted. */
  turnTransparent?: boolean
  parts: AgentPart[]
  /** Exact provider-facing payload, deliberately separate from display parts. */
  transportParts?: AgentPart[]
  /** Who assembled the provider-facing payload when it differs from `origin`. */
  transportOrigin?: AgentMessageOrigin
  /** Assistant-response excerpts visibly attached to this user message. */
  references?: PromptReference[]
  /** Project-relative files and directories visibly attached to this user message. */
  projectReferences?: PromptProjectReference[]
  modelId?: string
  providerId?: string
  /** Agent harness that produced this message, e.g. opencode or claude-code. */
  harnessId?: string
  /** Credential container that produced this message. */
  accountId?: string
  /** Local or remote Oven that executed this turn. */
  ovenId?: string
  /** Oven name captured with the turn so renaming does not alter history. */
  ovenLabel?: string
  ovenAppearance?: OvenAppearance
  /** Historical label snapshot. Renaming an account does not rewrite old turns. */
  accountLabel?: string
  /** Reasoning effort in effect when this message's turn ran, when known. */
  thinkingLevel?: ThinkingLevel
  /** Duration in milliseconds from the first streamed output part (the model's
   *  first token) to turn end   excludes pre-generation tool/setup time, so a
   *  tokens/second rate derived from it reflects actual generation. */
  generationMs?: number
  createdAt: number
  completedAt?: number
  /** Cost and token accounting reported for this assistant message. */
  cost?: number
  /** Provenance of `cost` when it was derived from a pricing table rather than
   *  reported verbatim by the provider (kept transient; not persisted). */
  costProvenance?: UsagePricingProvenance
  /** Cumulative spend of the whole harness session, when the harness reports it
   *  (pi's session stats). Kept separate from `cost`, which stays the cost of
   *  this one response: mixing the two made every reader that sums per-message
   *  cost double-count, and made pi's mirrored-cost fallback re-add its own
   *  running total on every refresh (it doubled each request until it overflowed
   *  the ledger). Display-only; never summed with `cost`. */
  sessionCostUsd?: number
  /**
   * Model id the harness itself reported for this response, when it differs
   * from the id the turn was started with. Claude Code answers `default` or an
   * alias (`haiku`, `sonnet`) while its assistant records name the real model,
   * so pricing reads this field and reporting keeps `modelId` as selected.
   * Kept transient; not persisted.
   */
  pricingModelId?: string
  tokens?: AgentTokenUsage
  /** Canonical accounting payload; raw provider evidence and semantics are preserved. */
  normalizedUsage?: NormalizedUsage
  /** Effective model context window reported by the harness, when available. */
  contextWindow?: number
  /** Cumulative tokens currently occupying the model context, when available. */
  contextUsed?: number
  /** True when context occupancy was estimated from the composed request. */
  contextEstimated?: boolean
  /** Optional account quota windows when the provider exposes them. */
  rateLimits?: AgentRateLimitWindow[]
  /** Prepaid-credit balance reported alongside quota windows. */
  credits?: AgentUsageCredits
  /** Banked rate-limit resets available to redeem (currently Codex-only). */
  bankedResets?: AgentBankedResets
  /** Present on assistant messages that ended with an error. */
  error?: string
  /** Validated JSON-schema result returned by a harness structured-output tool. */
  structuredOutput?: unknown
}

/** Stable cursor for loading messages older than the first item in a transcript page. */
export interface ThreadMessageCursor {
  createdAt: number
  id: string
}

/** One bounded page of display-facing thread history, ordered oldest to newest. */
export interface ThreadMessagePage {
  messages: AgentMessage[]
  hasOlder: boolean
  /** True when newer messages exist beyond this page (set by centered loads). */
  hasNewer?: boolean
}

/**
 * Trace entries the working trace mounts when it opens, and the size of each
 * older page it pulls in on inner scroll. A live trace streams unbounded into
 * the durable log, but the renderer only ever mounts one bounded window: a long
 * running thread must open instantly, and while the reader stays on the thread
 * nothing already mounted is ever evicted.
 */
export const WORKING_TRACE_PAGE_SIZE = 15

/**
 * Trace entries one completed turn ships per page.
 *
 * A settled trace is folded until the reader opens it, so nothing is read for it
 * while it sits in the transcript: the header's step count and duration come
 * from the turn's folded totals, and the first window is read on the gesture
 * that opens it. A thread whose turns hold a thousand steps between them must
 * never ship them to paint a header, which is what a larger page here did.
 */
export const COMPLETED_TURN_PAGE_SIZE = 40

/**
 * Bounded window request over a thread's durable working-trace stream.
 *
 * The stream log folds to one ordered, first-seen list of parts for the newest
 * logical turn, so a window is expressed as a slice of that list rather than a
 * timestamp cursor: `beforeId` walks back through older entries, and
 * `changedSince` reports what the log touched since a previous read.
 */
export interface TurnStreamPartsQuery {
  /** Return up to `limit` parts immediately older than this part id. */
  beforeId?: string
  /**
   * Return every part the log touched after this cursor: entries that appeared
   * AND entries updated in place (a tool call completing, a sub-agent reporting
   * progress). A growth-only cursor would leave an already mounted entry frozen
   * at its stale snapshot, which is what a second app instance watching the same
   * thread would see, so a live poll reads changes instead of growth.
   */
  changedSince?: number
  /** Maximum parts in a window request. Defaults to `WORKING_TRACE_PAGE_SIZE`.
   *  Ignored by a change request, whose size is whatever the log streamed
   *  between the two reads and is never silently truncated. */
  limit?: number
  /**
   * Return the completed turns of the run in flight: every turn a prompt closed
   * without the transcript ever mirroring its work, oldest first.
   *
   * A steer (or a message sent into a running turn) opens a turn of its own, so
   * the fold moves to it and the work before it leaves the newest-turn window.
   * The provider transcript only reaches the mirror in batches at sync points,
   * so an interrupted turn can have no assistant row at all while its work is
   * still the only record of it. This asks for that record directly. Mutually
   * exclusive with `turnEndTs` and `changedSince`. */
  completedTurns?: boolean
  /**
   * Fold the one completed turn that ended at this timestamp (the prompt that
   * closed it) instead of the newest turn, and page through its entries with
   * `beforeId`. `turnStartTs` on the page is then that turn's own start.
   */
  turnEndTs?: number
  /**
   * Report completed turns by their totals only, with no entries.
   *
   * The transcript draws a settled turn's trace folded, so the header needs the
   * step total and the span of the work, never its rows. A summary request is
   * what lets a thread with a very long turn open without shipping that turn's
   * steps; the window is then read by the gesture that opens the trace.
   */
  summaryOnly?: boolean
}

/** One completed turn of the run in flight, folded from the durable log. */
export interface TurnStreamCompletedTurn {
  /** Timestamp of the prompt that opened it. */
  startTs: number
  /** Timestamp of the prompt that closed it (the steer that interrupted it). */
  endTs: number
  /** This turn's newest window of trace entries, oldest to newest. */
  parts: AgentPart[]
  /**
   * Every sub-agent step the whole turn delegated to, in fold order, whether or
   * not it falls inside `parts`.
   *
   * Delegation rides beside the window for the same reason the task list does:
   * a trace mounts one bounded page at a time, and the header has to state that
   * the turn spawned sub-agents even while the step that did it sits on a page
   * nobody has scrolled to.
   */
  subagentParts: AgentPart[]
  /** True when any step of the whole turn compacted the conversation's context,
   *  whether or not that step is inside `parts`. */
  turnCompacted: boolean
  /** Earliest start to latest end across the whole turn's steps, so the header
   *  states how long the turn took without every page being mounted. Null when
   *  no step reported a timestamp. */
  turnSpan: TraceSpan | null
  /** Total trace entries the turn holds, whether or not all are mounted. */
  total: number
  /** Of `total`, the thinking and tool steps (text excluded). */
  totalSteps: number
  /** Index of `parts[0]` inside the turn's full folded list. */
  start: number
  /** True when the turn holds entries older than this window. */
  hasOlder: boolean
}

/**
 * Every completed turn of the run in flight, oldest first, each with its own
 * newest window of entries.
 */
export interface TurnStreamCompletedTurns {
  kind: 'completedTurns'
  turns: TurnStreamCompletedTurn[]
}

/** One bounded page of a thread's durable working-trace parts. */
export interface TurnStreamPartsPage {
  kind: 'window' /** The page, ordered oldest to newest. Task-list tool parts are excluded:
   *  they drive the task card (`todoParts`), never the trace window. */
  parts: AgentPart[]
  /** Total trace parts the durable log currently folds for the turn. */
  total: number
  /** Of `total`, the thinking and tool steps (text excluded). The trace header
   *  shows this count whether or not every step is mounted, so a bounded window
   *  still reports how much work the whole turn holds. */
  totalSteps: number
  /** Index of `parts[0]` inside that full folded list. */
  start: number
  /** True when the fold holds trace parts older than this page. */
  hasOlder: boolean
  /** Stream events consumed so far, to pass back as `changedSince`. */
  cursor: number
  /** Newest durable task-list tool parts for the turn, so the task card never
   *  depends on which trace page happens to be mounted. */
  todoParts: AgentPart[]
  /**
   * Every sub-agent step the whole turn delegated to, in fold order, whether or
   * not it falls inside `parts`.
   *
   * The same out-of-band rule as `todoParts`: the header reports the turn's
   * delegation from here, because a mounted page can easily hold none of them
   * (sub-agents are spawned near the start of a long turn and the window opens
   * on its newest entries). A change read does not need it: the entries that
   * moved travel in `parts`, so a reader merges the sub-agent snapshots it finds
   * there.
   */
  subagentParts: AgentPart[]
  /** True when any step of the whole turn compacted the conversation's context,
   *  whether or not that step is inside `parts`. */
  turnCompacted: boolean
  /** Earliest start to latest end across the whole turn's steps. See
   *  `TurnStreamCompletedTurn.turnSpan`. */
  turnSpan: TraceSpan | null
  /** Start time of the logical turn `todoParts` was folded for (the newest
   *  non-activity prompt in the mirror), or null on a thread with no such
   *  prompt. The card compares it against the transcript's own turn anchor: a
   *  snapshot from an older turn must never override the fresher message state
   *  once the transcript has moved on. */
  turnStartTs: number | null
  /** True when this window describes the completed turn selected by
   *  `turnEndTs` rather than the newest turn: `turnStartTs` is that turn's own
   *  start, and the cursor/counts describe the same fold. */
  completedTurn?: true
}

/**
 * Everything the durable working-trace log touched since a change cursor.
 *
 * A change is not a window: it carries no fold coordinates, because its parts
 * are simply the ones that moved (appeared or were updated in place) since the
 * previous read. Counts and cursors stay on it so a live reader can tell that
 * the fold was replaced under it and remount a window.
 */
export interface TurnStreamPartsChange {
  kind: 'change'
  /** Touched parts, in fold order. */
  parts: AgentPart[]
  /** Total trace parts the durable log currently folds for the turn. */
  total: number
  /** Of `total`, the thinking and tool steps (text excluded). See
   *  `TurnStreamPartsPage.totalSteps`. */
  totalSteps: number
  /** Stream events consumed so far, to pass back as `changedSince`. */
  cursor: number
  /** Newest durable task-list tool parts for the turn. */
  todoParts: AgentPart[]
  /** True when any step of the whole turn compacted the conversation's context.
   *  A change read reports it so the header's compaction mark can never depend
   *  on which page happens to hold the compaction step. */
  turnCompacted: boolean
  /** Earliest start to latest end across the whole turn's steps. See
   *  `TurnStreamCompletedTurn.turnSpan`. */
  turnSpan: TraceSpan | null
  /** Start time of the logical turn `todoParts` was folded for, or null on a
   *  thread with no prompt yet. See `TurnStreamPartsPage.turnStartTs`. */
  turnStartTs: number | null
}

/** Lightweight user-authored message summary for the header history jump list. */
export interface UserMessageSummary {
  id: string
  content: string
  /**
   * True when this row is an app-recorded action rather than text the user
   * typed: an answered agent question, a connection retry, a spec apply, a
   * brainstorm review. The history panel draws these in italics so they read
   * as actions and not as authored messages.
   */
  isAction?: boolean
  createdAt: number
}

/** One file part across a thread, for fullscreen attachment navigation. */
export interface ThreadAttachmentSummary {
  messageId: string
  url: string
  filename: string
  mime: string
  /** True when the file was published as an inline artifact, so its pictures
   *  and videos can be annotated. */
  annotatable: boolean
}

/** True when a sub-agent part describes a pawn agent rather than a nested sub-agent. */
export function isPawnSubagentPart(part: AgentPart): boolean {
  return part.type === 'subagent' && part.activity.pawn === true
}

/** Options controlling how a conversation transcript is serialized. */
export interface TranscriptExportOptions {
  /** Whether the working trace (reasoning, tool calls, sub-agents) is included. */
  includeTrace: boolean
}

/** Absolute location of a written transcript and where it was stored. */
export interface TranscriptExportResult {
  /** Absolute path of the written Markdown file. */
  path: string
  /** Where the transcript was stored   project scratch vs. chat temp dir. */
  location: 'project' | 'chat'
}

/** The subset of an assistant message that usage accounting reads.
 *
 * Usage recording and harness-total accumulation accept this instead of a full
 * `AgentMessage`, so a mirrored turn can be accounted from a narrow row
 * projection without reading, transferring, or parsing its message parts.
 */
export interface UsageBearingMessage {
  id: string
  role: 'user' | 'assistant'
  createdAt: number
  completedAt?: number
  cost?: number
  costProvenance?: UsagePricingProvenance
  tokens?: AgentTokenUsage
  normalizedUsage?: NormalizedUsage
  error?: string
  harnessId?: string
  providerId?: string
  modelId?: string
  thinkingLevel?: ThinkingLevel
  accountId?: string
  parts?: AgentPart[]
}
