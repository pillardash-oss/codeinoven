/**
 * Environment variables that carry one Pi session's app-owned paths and flags.
 *
 * The composed extension is shared by every session of an app version, so the
 * session-specific handoff files cannot be baked into its source. The driver
 * composes these variables on the session's environment instead, and the
 * extension reads them when its factory runs for that session.
 *
 * A local CLI child and an Oven run each have their own environment. The local
 * Pi host applies the session environment before it loads the session's
 * extensions and captures these values per session, so two hosted sessions
 * never read one another's paths.
 */
export const PI_EXTENSION_ENV = {
  sessionCwd: 'CIO_SESSION_CWD',
  gatewayHandoffPath: 'CIO_GATEWAY_HANDOFF_PATH',
  systemPromptPath: 'CIO_SYSTEM_PROMPT_PATH',
  historyRecapPath: 'CIO_HISTORY_RECAP_PATH',
  allowedToolsPath: 'CIO_ALLOWED_TOOLS_PATH',
  readOnlyPath: 'CIO_READ_ONLY_PATH',
  oversizedFlagPath: 'CIO_OVERSIZED_FLAG_PATH',
  stopFlagPath: 'CIO_STOP_FLAG_PATH',
  handoffWorkersPath: 'CIO_HANDOFF_WORKERS_PATH',
  liveSubagentsPath: 'CIO_LIVE_SUBAGENTS_PATH',
  subagentWatchPath: 'CIO_SUBAGENT_WATCH_PATH',
  compactionContextPath: 'CIO_COMPACTION_CONTEXT_PATH',
  oneShot: 'CIO_ONE_SHOT',
  questionCap: 'CIO_QUESTION_CAP',
  sensitiveFilePolicyPath: 'CIO_SENSITIVE_FILE_POLICY_PATH',
  sensitiveSecretRoot: 'CIO_SENSITIVE_SECRET_ROOT'
} as const

/** Every variable the shared extension reads; the host restores these after load. */
export const PI_EXTENSION_ENV_NAMES: readonly string[] = Object.values(PI_EXTENSION_ENV)
