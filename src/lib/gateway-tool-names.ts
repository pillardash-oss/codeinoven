/**
 * The gateway's plain name and route constants, kept apart from the tool
 * catalog in `gateway-tools.ts`. The catalog is built when its module loads, so
 * a bundler cannot drop it from a module that only needed a name; anything
 * that only names a tool (renderer prompts, behaviour defaults) imports from
 * here and leaves the catalog out of the startup bundle.
 */
/** Stable app-owned gateway tool names. */
export const UTILITY_SEARCH_TOOL_NAME = 'cio_util_find'
export const UTILITY_ACTIVATE_TOOL_NAME = 'cio_util_init'
export const UTILITY_INVOKE_TOOL_NAME = 'cio_util_use'
/** Most items one `cio_util_use` call may carry in `inputs`. */
export const UTILITY_INVOKE_BATCH_LIMIT = 32
/** Items of one `inputs` batch in flight at once. */
export const UTILITY_INVOKE_BATCH_CONCURRENCY = 4
/** Most utilities one `cio_util_init` call may activate in `inputs`. */
export const UTILITY_ACTIVATE_BATCH_LIMIT = 8
/** Activations of one `inputs` batch in flight at once. */
export const UTILITY_ACTIVATE_BATCH_CONCURRENCY = 2
/** Explicit-setup-only operation for installing validated utility definitions. */
export const UTILITY_MANAGE_TOOL_NAME = 'cio_util_manage'
/**
 * Always-available, read-only app diagnostics for debugging user-reported issues.
 * This is an app capability rather than a utility operation, so the gateway
 * grants its route on every turn: a user reporting a problem never has to
 * re-send their message with a tag before the agent can look at the thread or
 * the log they named.
 */
export const UTILITY_DIAGNOSTICS_TOOL_NAME = 'cio_util_diagnose'
/**
 * Proposes a capability the agent found for the user to install. Always
 * available, so an agent that discovers a needed connection can offer it
 * instead of dead-ending on a harness-native suggestion the app cannot render.
 */
export const UTILITY_SUGGEST_TOOL_NAME = 'cio_util_suggest'
/** Post-compaction capability re-dump: re-lists one utility's full docs by id. */
export const UTILITY_DOCS_TOOL_NAME = 'cio_util_docs_lookup'
/**
 * Asks the user for secret values (API keys, tokens, passwords) and hands the
 * agent only the names it interpolates them under. One app tool for every
 * harness: the value goes to the encrypted vault, and the model never sees it.
 */
/**
 * Asks the user structured questions through the app's full question card,
 * including option descriptions, copyable instructions and visual direction
 * samples. One rich question tool for every gateway-capable harness.
 */
export const ASK_USER_TOOL_NAME = 'cio_ask_user'
export const ASK_SECRET_TOOL_NAME = 'cio_ask_secret'
/**
 * Gateway route an in-process transport (Pi) calls at the start of every agent
 * run to apply the project's ENV and the thread's secrets to its own session.
 * It is not a model tool: the turn token alone authorizes it, and its values
 * never reach a tool result.
 */
export const SESSION_ENVIRONMENT_ROUTE = '/session-environment'
/**
 * Gateway routes a harness's pre-tool hook calls for one shell command whose
 * inject rule admits values the agent session does not hold. The probe answers
 * only whether the app must run it; the run streams the command's output with
 * every admitted value redacted. Neither ever returns a value.
 */
export const ENV_PROBE_ROUTE = '/env-probe'
export const ENV_RUN_ROUTE = '/env-run'
/**
 * Runs one command with the env values its inject rule admits and returns its
 * output with every one of them redacted. It is the path for a harness whose shell
 * the app cannot intercept: an agent session never holds a ruled value, so a
 * command that needs one is handed to the app. Granted on every gateway turn.
 */
export const ENV_RUN_TOOL_NAME = 'cio_env_run'
/**
 * The process handle an agent gets for what it starts.
 *
 * Process lifecycle belongs to the app, not to a shell command: a shell kill
 * cannot prove it started its target, so it is refused in every form (see
 * `unmanagedProcessKillReason`). That refusal used to point at the task-manager
 * channels, which an ordinary thread cannot reach, leaving an agent that started
 * a dev server or a probe instance with no way to stop it. These three tools are
 * the sanctioned path instead, granted on every turn that carries the gateway:
 * the app starts the process and records its pid, lists what this thread owns,
 * and stops one of those pids after re-verifying ownership in main.
 */
export const PROCESS_LIST_TOOL_NAME = 'cio_process_list'
export const PROCESS_START_TOOL_NAME = 'cio_process_start'
export const PROCESS_STOP_TOOL_NAME = 'cio_process_stop'
