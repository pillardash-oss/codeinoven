/**
 * The launcher an agent's shell runs instead of a command that needs ruled values.
 *
 * An agent session never holds a value from an env file that carries an inject
 * rule. A harness hook (Claude Code's PreToolUse, Pi's tool_call) asks the gateway
 * whether a command's rule admits values the session lacks; when it does, the
 * command is rewritten into `launcher run <base64>`, and the launcher has the app
 * run it with those values and stream back its output with every value redacted
 * (see `agent-env-run`). The launcher holds only the turn's gateway token, which
 * the agent can read anyway, and the gateway never answers it with a value.
 */

import { ENV_PROBE_ROUTE, ENV_RUN_ROUTE } from '../../lib/gateway-tools'

/** Quote one word for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`
}

/** The shell line that runs one command through the launcher. */
export function agentEnvRunCommand(launcherPath: string, command: string): string {
  return `ELECTRON_RUN_AS_NODE=1 ${shellQuote(process.execPath)} ${shellQuote(launcherPath)} run ${Buffer.from(command, 'utf8').toString('base64')}`
}

/** The launcher source, with this turn's gateway address and token. */
export function agentEnvLauncherScript(bridgeUrl: string, token: string): string {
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
  const rewritten =
    typeof answer.command === 'string'
      ? answer.command
      : SELF + shellQuote(SCRIPT) + ' run ' + Buffer.from(command, 'utf8').toString('base64')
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
