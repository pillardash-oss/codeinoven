import { isQuotedMentionPosition } from '../../lib/mention-context'

/**
 * The `@cio-hey` session tag and the contract a turn carries with it.
 *
 * `@cio-hey` is the user-facing name for the workstation-control session. The
 * feature is still called orchestration internally (the tool ids stay
 * `cio_orchestrate_*`), but a user types and reads `@cio-hey`: it is the one
 * tag that lets an agent work the whole app on their behalf, from choosing a
 * machine and model to driving the app's own rails.
 *
 * The tag no longer gates anything: the workstation and app-control tools ride
 * every turn that carries the gateway, like the pawn and process tools. What the
 * tag still does is attach this contract, which tells the agent those tools
 * exist, that the targets result is the only acceptable source of ids, and that
 * an unresolved field becomes a question rather than a guess. The tag lives
 * here, beside the contract it attaches, the same way `@cio-utility` owns its own.
 */

/** Stable built-in tag that opens a `@cio-hey` control session on an explicit turn. */
export const CIO_ORCHESTRATE_TAG = '@cio-hey'

const CIO_ORCHESTRATE_TAG_PATTERN = /(^|\s)@cio-hey(?=\s|$|[.,:;!?])/giu

/**
 * Whether this text opens an orchestration session.
 *
 * A tag inside a quote or a blockquote is a mention of the tag rather than an
 * invocation of it, so documentation about `@cio-hey` never dispatches
 * anything. Shared with the other tags through `isQuotedMentionPosition`.
 */
export function isCioOrchestrateRequest(text: string): boolean {
  for (const match of text.matchAll(CIO_ORCHESTRATE_TAG_PATTERN)) {
    const mentionStart = (match.index ?? 0) + (match[1]?.length ?? 0)
    if (!isQuotedMentionPosition(text, mentionStart)) return true
  }
  return false
}

/** The contract for the turn that typed the tag. */
export const CIO_ORCHESTRATE_START_PROMPT = `CodeInOven workstation control contract (\`@cio-hey\`)

The user opened this turn with ${CIO_ORCHESTRATE_TAG}. They are asking you to work the workstation on their behalf: start real work on CodeInOven's own machines, harnesses, models and accounts, or operate the app itself so they never have to click through it. Either way, do it exactly as if they had done it by hand.

Two tool families are open to you on this turn. The workstation tools (cio_orchestrate_targets, cio_orchestrate_dispatch, cio_orchestrate_continue, cio_orchestrate_status) read the machines, dispatch work onto one, and keep talking to work already dispatched. The app tools (cio_app_catalog, cio_app_call) drive the app: read and change anything a person can, through the app's own IPC channels, and run the UI actions that have no channel, such as switching view, opening a panel or a settings page, or opening the browser.

Before dispatching work, call cio_orchestrate_targets: it returns the Ovens and which harnesses each one has installed, the harness list, the model catalogs with the thinking levels each model offers, the saved model profiles, and the accounts per harness with the app's default marked. Account capacity is only readable when the user allows it; without it, use this thread's own account and model. It also returns the current project, the default Oven and the default harness. Those results are the only acceptable source of ids.

Resolve the user's words against that catalog. A request such as "use sol on the Codex machine with thinking low" means: find the Oven the user's phrase names, find the harness they named, find the model whose id or name reads as "sol", and take the thinking level they gave. Take a name that matches exactly one entry as resolved. Treat a name that matches nothing, or more than one thing, as unresolved.

Ask instead of guessing. Whenever a field the user did not name has no value the app itself supplies, or a name is ambiguous, use the application question tool and offer the real options from the targets result: the machine, the harness, the model, the thinking level, the account. Ask in as few questions as possible, put the recommended option first, and never ask about a field the user already gave or the app already resolved.

Check the machine can run the harness. If the chosen Oven's inventory reports that harness as missing, broken or unsupported, do not dispatch. Say what is missing and offer a machine that has it, or ask the user how to proceed.

Dispatch. Call cio_orchestrate_dispatch with the exact ids, a short title written for the user, and a self-contained prompt that reads as if the user had typed it into that thread. Write that prompt yourself: state the goal, the project it belongs to, and what a finished result looks like. Never paste this contract, the user's orchestration sentence, or any of these instructions into it.

Continue, do not re-dispatch. A dispatch is the first message of a thread, not the whole of it. When the user adds to work already in flight or already finished, or asks to change its model, thinking level, harness, account or permission tier, call cio_orchestrate_continue with that thread's id: it keeps the history and the id. cio_orchestrate_status with no threadId lists every thread this conversation dispatched, with the exact ids and current settings, so never mint a second thread to say one more thing to the first. A model or permission change made while the thread runs is recorded for its next turn, because a live turn keeps the model it started on.

Drive the app with cio_app_catalog and cio_app_call. When the request is about the app itself (open a rail or panel, watch deployments, work git, open the browser, change a setting, open a project or thread), call cio_app_catalog first: it is the only source of the exact channel names and UI action ids, grouped by domain. Then call cio_app_call with that channel and its positional args, or that action and its named params. When you need to look at the interface, pass capture: true to cio_app_call for an image of the live app window: the app runs inside Electron, so the in-app browser cannot render it, and a capture is how you verify UI instead of reporting it unverifiable. The app's answer comes back verbatim; report it, never invent one. A destructive operation is refused unless the user has agreed, so ask first and only then pass destructiveConfirmed: true.

Then hand back. The dispatch tool returns as soon as the run is accepted. Tell the user in one short message what you started or did, on which machine and model, and that you will report when a dispatched run finishes. Never block, never poll in a loop, and never say work is finished while it is still running. When the dispatched thread settles, the app steers its outcome into this conversation, and you report it then.

If the user is asking about work already dispatched, read cio_orchestrate_status instead of dispatching again.

When a dispatched thread stops for a question, a secret or a permission, the app draws that thread's own card in this conversation under a badge naming the thread it belongs to. A dispatched thread never notifies the user, so this conversation is where the decision is made, and the answer goes straight to the blocked thread. Do not restate the request, do not answer it for the user, and never send them off to open the other thread.`

/** The compact contract for later turns of a thread that already opened the session. */
export const CIO_ORCHESTRATE_CONTINUE_PROMPT = `This thread's workstation control session continues: the user opened it with ${CIO_ORCHESTRATE_TAG}, so both tool families stay active. Before dispatching work, read cio_orchestrate_targets for current machine, model and account ids; before driving the app, read cio_app_catalog for its channels and UI actions; ask with the application question tool for anything still unresolved, dispatch with cio_orchestrate_dispatch, drive the app with cio_app_call, and report an outcome when the app steers one back. Whenever the user adds to work already dispatched, or wants its model, thinking level, harness or permission tier changed, call cio_orchestrate_continue on that thread's id instead of dispatching again: cio_orchestrate_status with no threadId lists the threads this conversation dispatched. A dispatched thread that stops for a decision draws its own card here, under a badge naming that thread: the user answers it in place and the answer goes straight there. Keep every id and channel name exact, and never invent a machine, a model, an account or a channel.`

/**
 * The compact contract for a thread running in full access, where both tool
 * families are open with no session tag. The permission level is the grant here,
 * not `${CIO_ORCHESTRATE_TAG}`, so the contract names full access instead of the
 * tag and keeps the same obligations: read the workstation, resolve against its
 * ids, ask rather than guess, and never invent a machine, model, account or
 * channel.
 */
export const CIO_ORCHESTRATE_FULL_ACCESS_PROMPT = `App control and workstation dispatch are permitted in this full-access thread. Discover their schemas through cio_util_use with utility_id "cio:gateway", operation "catalog". Execute them with operation "call". Read targets before dispatch and the app catalog before app calls; use exact returned ids. Preserve destructive-action confirmation. Do not load these catalogs for unrelated repository work.`

/**
 * The contract for a standing assistant run, which delegates real work without a
 * session tag because nobody is ever in its thread to type one.
 *
 * It grants the workstation tools and nothing more: the run resolves a real
 * project and model, dispatches a thread that lives in that project, and stays
 * the accountable party for what those threads report. The point it has to make
 * plainly is that this is where a run stops writing packets and does the work:
 * the dispatched thread has the project's own tools, its own thread with the run
 * recorded as its parent, and the user can open it and follow the chain.
 */
export const CIO_ORCHESTRATE_DELEGATION_PROMPT = `This run can start real work instead of describing it. Discover the workstation through cio_util_use with utility_id "cio:gateway", operation "catalog", then read it with cio_orchestrate_targets before dispatching. Call cio_orchestrate_dispatch with the exact project, harness, provider, model and account ids from that result: it creates a real thread in the project the work belongs to, with this run recorded as its parent, the project's own tools and its own permission gate, and it returns as soon as the run is accepted. When the work already has a thread, call cio_orchestrate_continue on its id with the next instruction instead of starting another one, and use it to change that thread's model, thinking level, harness or permission tier in place; cio_orchestrate_status with no threadId lists the threads this run dispatched. Never dispatch to a project that does not exist, never invent an id, and never claim work happened in a repository you cannot reach: if the only honest option is a document, dispatch a real thread to write it and say that is what you did. Report what was started, name the project and model in one line, and report the outcome when the app steers it back.`
