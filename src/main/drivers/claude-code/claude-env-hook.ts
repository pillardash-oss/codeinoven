/**
 * Claude Code's pre-tool hook for ruled env values.
 *
 * An agent session never holds a value from an env file that carries an inject
 * rule. When the agent's Bash call is one such a rule admits, this hook rewrites the
 * call into the launcher below, and the launcher has the app run the command with
 * those values and stream back its output with every value redacted (see
 * `secrets/agent-env-run`). A command no rule admits runs untouched.
 *
 * The launcher only ever holds the turn's gateway token, which the agent can read
 * anyway, and the gateway never answers it with a value. Any failure leaves the
 * command as it was: it then runs without the values, never with them exposed.
 */

import { agentEnvLauncherScript, shellQuote } from '../../secrets/agent-env-launcher'

/** The id of the launcher file in a Claude utility runtime overlay. */
export const CLAUDE_ENV_HOOK_CONFIG_ID = 'claude-env-hook'
export const CLAUDE_ENV_HOOK_RELATIVE_PATH = 'claude/env-hook.mjs'

/** The command line that starts the launcher in one of its modes. */
export function claudeEnvHookCommand(scriptPath: string, mode: 'hook'): string {
  return `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} ${mode}`
}

/**
 * The settings fragment that installs the hook, or null where it cannot run.
 *
 * Windows has no POSIX shell to rewrite into, so a ruled value simply never
 * reaches an agent there.
 */
export function claudeEnvHookSettings(
  scriptPath: string | undefined
): Record<string, unknown> | null {
  if (!scriptPath || process.platform === 'win32') return null
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: claudeEnvHookCommand(scriptPath, 'hook') }]
        }
      ]
    }
  }
}

/** The launcher source, with this turn's gateway address and token. */
export const claudeEnvHookScript = agentEnvLauncherScript
