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

import { ENV_PROBE_ROUTE, ENV_RUN_ROUTE } from '../../../lib/gateway-tools'

/** The id of the launcher file in a Claude utility runtime overlay. */
export const CLAUDE_ENV_HOOK_CONFIG_ID = 'claude-env-hook'
export const CLAUDE_ENV_HOOK_RELATIVE_PATH = 'claude/env-hook.mjs'

/** Quote one word for a POSIX shell. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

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
export function claudeEnvHookScript(bridgeUrl: string, token: string): string {
  return `import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const BASE = ${JSON.stringify(bridgeUrl)}
const TOKEN = ${JSON.stringify(token)}
const SELF = ${JSON.stringify(`ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} `)}
const SCRIPT = fileURLToPath(import.meta.url)

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\\\''") + "'"
}

async function post(route, body) {
  return fetch(BASE + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify(body)
  })
}

async function hook() {
  let event
  try {
    event = JSON.parse(readFileSync(0, 'utf8'))
  } catch {
    return
  }
  const input = event && event.tool_input
  const command = input && typeof input.command === 'string' ? input.command : ''
  if (!command) return
  const response = await post(${JSON.stringify(ENV_PROBE_ROUTE)}, { command, cwd: event.cwd })
  if (!response.ok) return
  const answer = await response.json()
  if (!answer || answer.inject !== true) return
  const encoded = Buffer.from(command, 'utf8').toString('base64')
  const rewritten = SELF + shellQuote(SCRIPT) + ' run ' + encoded
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { ...input, command: rewritten }
      }
    })
  )
}

async function run(encoded) {
  const command = Buffer.from(encoded || '', 'base64').toString('utf8')
  const env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (name !== 'ELECTRON_RUN_AS_NODE' && typeof value === 'string') env[name] = value
  }
  const response = await post(${JSON.stringify(ENV_RUN_ROUTE)}, { command, cwd: process.cwd(), env })
  if (!response.ok || !response.body) {
    process.stderr.write('CodeInOven could not run this command with its env values.\\n')
    process.exit(1)
  }
  let code = 1
  let buffered = ''
  const decoder = new TextDecoder()
  const handle = (line) => {
    if (!line) return
    const frame = JSON.parse(line)
    if (typeof frame.data === 'string') {
      ;(frame.stream === 'stderr' ? process.stderr : process.stdout).write(frame.data)
    } else if (typeof frame.exit === 'number') {
      code = frame.exit
    } else if (typeof frame.error === 'string') {
      process.stderr.write(frame.error + '\\n')
    }
  }
  for await (const chunk of response.body) {
    buffered += decoder.decode(chunk, { stream: true })
    let newline = buffered.indexOf('\\n')
    while (newline !== -1) {
      handle(buffered.slice(0, newline))
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf('\\n')
    }
  }
  handle(buffered + decoder.decode())
  process.exitCode = code
}

const [mode, argument] = process.argv.slice(2)
if (mode === 'run') {
  await run(argument).catch((error) => {
    process.stderr.write(String(error && error.message ? error.message : error) + '\\n')
    process.exitCode = 1
  })
} else {
  // A hook that fails says nothing, so the command runs as typed, without values.
  await hook().catch(() => undefined)
}
`
}
