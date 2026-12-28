/** Stable names for the app-owned core tools the Pi core-tools extension registers. */

/** Structured multi-question ask rendered by the app's question cards. */
export const CIO_ASK_USER_TOOL_NAME = 'cio_ask_user'
/** Todo tracking; the `{ todos: [...] }` input shape matches the renderer's todo-tool detection. */
export const CIO_TODO_WRITE_TOOL_NAME = 'cio_todo_write'
/** Asks the user for file paths, validates them, and returns a structured file list. */
export const CIO_REQUEST_FILES_TOOL_NAME = 'cio_request_files'
/** Records why the run needs a protected file, before the permission card asks the user. */
export const CIO_SENSITIVE_ACCESS_REASON_TOOL_NAME = 'cio_sensitive_access_reason'
/** Spawns nested sub-agent worker threads controlled by the primary agent. */
export const CIO_SPAWN_AGENT_TOOL_NAME = 'cio_spawn_agent'
/**
 * Sends a message to a delegated worker, or from a worker to whoever spawned it.
 *
 * Delegation used to be one-way: a worker reported once, at the end, and nobody
 * could reach it while it was working. This is the channel that makes a spawned
 * agent addressable, in both directions, including between two workers of the
 * same spawner.
 */
export const CIO_AGENT_MESSAGE_TOOL_NAME = 'cio_agent_message'
/** Checks or waits for spawned sub-agent threads; returns metadata only. */
export const CIO_AGENT_STATUS_TOOL_NAME = 'cio_agent_status'
/** Reads the final output of finished sub-agent threads, keyed by agent id. */
export const CIO_AGENT_OUTPUT_TOOL_NAME = 'cio_agent_output'
/** Custom-message type that announces a finished background sub-agent to the driver. */
export const CIO_SUBAGENT_DONE_MESSAGE_TYPE = 'cio-subagent-done'
/**
 * Custom-message type of the task-list reconcile nudge the core-tools extension
 * injects before a run settles on a lagging list. The driver reads it back out
 * of the transcript so the app knows which answer that nudge must not replace.
 */
export const CIO_TODO_RECONCILE_MESSAGE_TYPE = 'cio-todo-reconcile'
/** Custom-message type that wakes a Pi thread when a background command finishes. */
export const CIO_BACKGROUND_SHELL_DONE_MESSAGE_TYPE = 'cio-background-shell-done'
/**
 * `ctx.ui.setStatus` key the core-tools extension uses to publish the background
 * shells still running for a session. The payload is a JSON snapshot
 * `{ shells: [{ shellId, pid, command, cwd, startedAt }] }`, replaced on every
 * change so the driver always knows exactly which jobs are still live.
 */
export const CIO_BACKGROUND_SHELL_STATUS_KEY = 'codeinoven-background-shells'
/**
 * `ctx.ui.setStatus` key the core-tools extension uses to stream a live sub-agent
 * (child pi session) event feed to the driver. The payload is a JSON envelope
 * `{ childSessionId, records: [...pi records] }`, and the driver maps each record
 * through the same `mapPiRecord` mapper a root thread uses, emitting child-scoped
 * `agent:event`s so the sub-agent transcript streams like a normal thread. The
 * channel is fire-and-forget, so it never blocks the child, and it never enters
 * the primary agent's model context.
 */
export const CIO_SUBAGENT_STREAM_STATUS_KEY = 'codeinoven-subagent-stream'

/** Tool names registered by the core-tools extension (exported for tests). */
export const PI_CORE_TOOLS_TOOL_NAMES = [
  CIO_ASK_USER_TOOL_NAME,
  CIO_TODO_WRITE_TOOL_NAME,
  CIO_REQUEST_FILES_TOOL_NAME,
  CIO_SPAWN_AGENT_TOOL_NAME,
  CIO_AGENT_MESSAGE_TOOL_NAME,
  CIO_AGENT_STATUS_TOOL_NAME,
  CIO_AGENT_OUTPUT_TOOL_NAME
] as const
