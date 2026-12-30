/**
 * Generated TypeScript source for the app-owned Pi utility gateway extension.
 *
 * Pi has no native MCP host, so the utility gateway cannot be transported as an
 * MCP server the way Claude Code's `--mcp-config` path does it. Instead this
 * extension registers the interactive gateway tools from `GATEWAY_TOOLS` as
 * first-class Pi tools, so the model gets real structured tool affordances
 * instead of relying on the prose "curl" instructions injected into the system
 * prompt.
 *
 * Tool names, descriptions, and routes are interpolated from the canonical
 * catalog in `src/lib/gateway-tools.ts`, so updating that catalog updates
 * this extension everywhere   no surface can drift.
 *
 * Visibility contract: only the core discovery, invocation, documentation,
 * diagnostics and secret tools are registered. Optional app, workstation,
 * engineering and setup schemas are loaded through cio:gateway on demand.
 * The turn's original grant list still governs every invocation.
 *
 * The gateway URL and bearer token are turn-scoped, while a Pi session process
 * persists across turns   extensions load at spawn, so their source cannot
 * embed per-turn credentials. The driver therefore publishes a small handoff
 * file (`{ url, token }`) before each direct-gateway turn and clears it on turn
 * cleanup. The extension reads the file lazily on every call, so a rewritten
 * handoff is picked up by the long-lived process, and a cleared handoff makes
 * stale tokens unusable after the turn ends.
 *
 * Self-healing: when a call fails, the extension re-reads the handoff once and
 * retries against the freshly read credentials, since the driver may have
 * rotated them between the read and the request. A recognized-but-rejected
 * token (404) is NOT recoverable client-side: the turn credentials were cleaned
 * up, so the tool says so plainly instead of letting the model guess.
 */

import {
  ASK_SECRET_TOOL_NAME,
  SESSION_ENVIRONMENT_ROUTE,
  ENV_PROBE_ROUTE,
  GATEWAY_TOOLS,
  CORE_GATEWAY_TOOL_NAMES,
  gatewayToolForModel,
  PROCESS_LIST_TOOL_NAME,
  PROCESS_START_TOOL_NAME,
  PROCESS_STOP_TOOL_NAME,
  UTILITY_ACTIVATE_TOOL_NAME,
  UTILITY_DIAGNOSTICS_TOOL_NAME,
  UTILITY_DOCS_TOOL_NAME,
  UTILITY_INVOKE_TOOL_NAME,
  UTILITY_MANAGE_TOOL_NAME,
  UTILITY_SEARCH_TOOL_NAME,
  UTILITY_SUGGEST_TOOL_NAME,
  PROPOSE_MEMORY_TOOL_NAME,
  GET_MEMORIES_TOOL_NAME,
  type GatewayToolDefinition
} from '../../lib/gateway-tools'
import {
  ACTION_SUMMARY_ADVICE,
  ACTION_SUMMARY_INPUT_KEY,
  ACTION_SUMMARY_SCHEMA_DESCRIPTION
} from '../../lib/tool-action-label'
import {
  ORCHESTRATION_ANSWER_TOOL_NAME,
  ORCHESTRATION_CONTINUE_TOOL_NAME,
  ORCHESTRATION_DISPATCH_TOOL_NAME,
  ORCHESTRATION_STATUS_TOOL_NAME,
  ORCHESTRATION_TARGETS_TOOL_NAME
} from '../../lib/orchestration-tools'
import {
  APP_CONTROL_CALL_TOOL_NAME,
  APP_CONTROL_CATALOG_TOOL_NAME
} from '../../lib/app-control-tools'
import {
  CREATE_ASSIGNMENT_TOOL_NAME,
  CREATE_BRAINSTORM_TOOL_NAME,
  CREATE_PRD_TOOL_NAME,
  CREATE_SPEC_TOOL_NAME
} from '../../lib/engineering-tools'

/** The gateway tools the extension registers as first-class Pi tools. */
export const PI_UTILITY_GATEWAY_TOOL_NAMES = [...CORE_GATEWAY_TOOL_NAMES]

function gatewayTool(name: string): GatewayToolDefinition {
  const definition = GATEWAY_TOOLS.find((tool) => tool.name === name)
  if (!definition) throw new Error(`Gateway tool ${name} is missing from GATEWAY_TOOLS`)
  return gatewayToolForModel(definition)
}

const searchTool = gatewayTool(UTILITY_SEARCH_TOOL_NAME)
const activateTool = gatewayTool(UTILITY_ACTIVATE_TOOL_NAME)
const invokeTool = gatewayTool(UTILITY_INVOKE_TOOL_NAME)
const docsTool = gatewayTool(UTILITY_DOCS_TOOL_NAME)
const askSecretTool = gatewayTool(ASK_SECRET_TOOL_NAME)
const manageTool = gatewayTool(UTILITY_MANAGE_TOOL_NAME)
const diagnosticsTool = gatewayTool(UTILITY_DIAGNOSTICS_TOOL_NAME)
const suggestTool = gatewayTool(UTILITY_SUGGEST_TOOL_NAME)
const proposeMemoryTool = gatewayTool(PROPOSE_MEMORY_TOOL_NAME)
const getMemoriesTool = gatewayTool(GET_MEMORIES_TOOL_NAME)
const orchestrationTargetsTool = gatewayTool(ORCHESTRATION_TARGETS_TOOL_NAME)
const orchestrationDispatchTool = gatewayTool(ORCHESTRATION_DISPATCH_TOOL_NAME)
const orchestrationStatusTool = gatewayTool(ORCHESTRATION_STATUS_TOOL_NAME)
const orchestrationContinueTool = gatewayTool(ORCHESTRATION_CONTINUE_TOOL_NAME)
const orchestrationAnswerTool = gatewayTool(ORCHESTRATION_ANSWER_TOOL_NAME)
const appCatalogTool = gatewayTool(APP_CONTROL_CATALOG_TOOL_NAME)
const appCallTool = gatewayTool(APP_CONTROL_CALL_TOOL_NAME)
const createBrainstormTool = gatewayTool(CREATE_BRAINSTORM_TOOL_NAME)
const createPrdTool = gatewayTool(CREATE_PRD_TOOL_NAME)
const createSpecTool = gatewayTool(CREATE_SPEC_TOOL_NAME)
const createAssignmentTool = gatewayTool(CREATE_ASSIGNMENT_TOOL_NAME)
/**
 * The process-lifecycle tools, which a pi thread reached only through a refusal.
 *
 * The gateway granted these three routes on every turn and the shell-kill block
 * pointed at them by name, but this extension never registered them, so a
 * pi-hosted thread was refused every form of process stop and had no sanctioned
 * tool to stop what it had started: the probe instances stayed up and the user
 * was asked to kill them by hand. Registered here, the refusal leads somewhere.
 */
const processListTool = gatewayTool(PROCESS_LIST_TOOL_NAME)
const processStartTool = gatewayTool(PROCESS_START_TOOL_NAME)
const processStopTool = gatewayTool(PROCESS_STOP_TOOL_NAME)

export function piUtilityGatewayExtension(): string {
  return `import { readFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

interface GatewayHandoff {
  url: string
  token: string
  /** How long the app wants a gateway call to be allowed to take. Published per
   *  turn from the app's own human-decision deadline, so a card that is still on
   *  screen is never abandoned by a shorter client default. */
  timeoutMs?: number
}

/** Floor for a call whose reply is paced by a human, used when a handoff
 *  predates the published timeout. */
const HUMAN_PACED_TIMEOUT_MS = 600000

const HANDOFF_PATH = process.env.CIO_GATEWAY_HANDOFF_PATH || ''

interface GatewayFailure extends Error {
  gatewayInactive?: boolean
}

function fail(message: string, marker: 'gatewayInactive'): GatewayFailure {
  const error = new Error(message) as GatewayFailure
  error[marker] = true
  return error
}

async function loadHandoff(): Promise<GatewayHandoff> {
  let raw: string
  try {
    raw = await readFile(HANDOFF_PATH, 'utf8')
  } catch (error) {
    // The file is gone when the app already tore this turn's gateway down (turn
    // finalization, a mid-turn revoke, a transient session restart), and the
    // extension cannot re-arm itself: the turn's token lives in the app. Never
    // let the raw ENOENT reach the model: it reads as a broken file, not a
    // broken transport, and costs a turn of pointless retries.
    const reason = error instanceof Error ? error.message : String(error)
    throw fail(
      'The app’s own tool transport is not armed for this turn (its handoff file is unavailable: ' +
        reason +
        '). This is not a network or connection problem, nothing you can fix by retrying, and the app is not offline: it arms a fresh transport on the next turn. Carry on with the work your own tools can do. If the app tool was essential, stop and say what you could not do because this turn had no transport, and that a new turn is needed.',
      'gatewayInactive'
    )
  }
  const handoff = JSON.parse(raw) as GatewayHandoff
  // An empty handoff is the seed written before the first real endpoint publish,
  // and a missing file means the previous turn's cleanup already ran. Both are
  // the "gateway not active this turn" case, never an opaque crash.
  if (!handoff.url || !handoff.token) {
    throw fail(
      'The app’s own tool transport is not armed for this turn: no credentials were published for it (this happens on queued or steer turns, and before the first turn that carries app tools). This is not a network or connection problem and the app is not offline: it arms a fresh transport on the next turn, so retrying inside this one will not help. Carry on with the work your own tools can do, and if the app tool was essential, stop and say what you could not do and that a new turn is needed.',
      'gatewayInactive'
    )
  }
  return handoff
}

function postJson(base: string, token: string, route: string, body: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  const url = new URL(route, base)
  const payload = JSON.stringify(body)
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          'Content-Length': Buffer.byteLength(payload).toString()
        }
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = JSON.parse(text)
          } catch {
            reject(new Error('Utility gateway returned a non-JSON response'))
            return
          }
          const record = parsed
          if (typeof record?.error === 'string') {
            if (response.statusCode === 404 && record.error === 'Not found') {
              // The listener is alive but does not know this turn's token  
              // the utility turn was already cleaned up. Host discovery cannot
              // help: the credentials are gone, only a fresh turn re-arms them.
              reject(
                fail(
                  'The app’s own tool transport is not armed for this turn: the credentials of the turn that is running this tool were already cleaned up (this happens on queued or steer turns). This is not a network or connection problem and the app is not offline: the next turn arms a fresh transport, so retrying inside this one will not help. Carry on with the work your own tools can do, and if the app tool was essential, stop and say what you could not do and that a new turn is needed.',
                  'gatewayInactive'
                )
              )
              return
            }
            reject(new Error(record.error))
            return
          }
          resolve(parsed)
        })
      }
    )
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Utility gateway request timed out'))
    })
    req.end(payload)
  })
}

async function callGateway(route: string, body: Record<string, unknown>, minimumTimeoutMs?: number): Promise<unknown> {
  const first = await loadHandoff()
  const timeoutMs = Math.max(first.timeoutMs ?? 60_000, minimumTimeoutMs ?? 0)
  try {
    return await postJson(first.url, first.token, route, body, timeoutMs)
  } catch (error) {
    // Re-read even after a rejected token: the next turn may have published
    // fresh credentials before the rejection arrived.
    // The credentials may have been rotated between the read and the request
    // (a new turn raced this call)   retry once against a freshly read handoff.
    let fresh: GatewayHandoff
    try {
      fresh = await loadHandoff()
    } catch (handoffError) {
      throw handoffError
    }
    if (fresh.url !== first.url || fresh.token !== first.token) {
      try {
        return await postJson(fresh.url, fresh.token, route, body, timeoutMs)
      } catch (retryError) {
        if (retryError && retryError.gatewayInactive) throw retryError
        throw retryError
      }
    }

    if (error && error.gatewayInactive) throw error
    throw error
  }
}

/**
 * Whether a gateway response already carries the content parts the harness should
 * render. A result holding an image comes back this way so the picture travels as
 * an image part rather than as inline base64, which a provider bills as text.
 */
function isGatewayContent(value) {
  if (!Array.isArray(value) || value.length === 0) return false
  return value.every(
    (part) =>
      part &&
      typeof part === 'object' &&
      ((part.type === 'text' && typeof part.text === 'string') ||
        (part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string'))
  )
}

/**
 * The tool result a gateway response becomes.
 *
 * A gateway operation that declares an output schema answers with its payload
 * both ways: content parts for the model, and \`structuredContent\` for a
 * script. The structured payload is forwarded exactly as it arrived, because a
 * codemode script resolves this call to that value   which is how a script reads
 * a snapshot's element tokens or a search's candidates as fields instead of
 * parsing text. The content parts stay what a model reads, and a route without a
 * structured payload keeps the shape it has always had.
 */
function textResult(value) {
  const structured =
    value && typeof value === 'object' && !Array.isArray(value)
      ? value.structuredContent
      : undefined
  const content =
    value && typeof value === 'object' && isGatewayContent(value.content)
      ? value.content
      : [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
  return structured === undefined ? { content } : { content, structuredContent: structured }
}

/**
 * Output schemas by gateway tool name.
 *
 * Interpolated from the same catalog that defines the tools, so the schema a
 * script sees in a declaration cannot drift from the schema the gateway answers
 * with. A tool without one is registered exactly as before.
 */
const CIO_GATEWAY_OUTPUT_SCHEMAS = ${JSON.stringify(
    Object.fromEntries(
      GATEWAY_TOOLS.filter((tool) => tool.outputSchema !== undefined).map((tool) => [
        tool.name,
        tool.outputSchema
      ])
    )
  )}

/**
 * The action-summary field every app tool accepts.
 *
 * Declared on each registered tool so the model can say what a call
 * accomplishes, which is what the working trace shows instead of the mechanics.
 * It rides on the parameter schema rather than on a hidden channel so the
 * declaration the model reads and the arguments it passes cannot disagree.
 */
const ACTION_SUMMARY_PARAMETERS = {
  ${JSON.stringify(ACTION_SUMMARY_INPUT_KEY)}: Type.Optional(
    Type.String({ description: ${JSON.stringify(ACTION_SUMMARY_SCHEMA_DESCRIPTION)} })
  )
}

/** The same request, on the tool's own description (see the shared module). */
const ACTION_SUMMARY_ADVICE = ${JSON.stringify(ACTION_SUMMARY_ADVICE)}

/** Register one gateway tool, with its output schema and action-summary field. */
function registerCioGatewayTool(pi, definition) {
  if (!${JSON.stringify([...CORE_GATEWAY_TOOL_NAMES])}.includes(definition.name)) return
  const outputSchema = CIO_GATEWAY_OUTPUT_SCHEMAS[definition.name]
  const withSummary = {
    ...definition,
    description:
      typeof definition.description === 'string'
        ? definition.description + ACTION_SUMMARY_ADVICE
        : definition.description,
    parameters: Type.Object({ ...definition.parameters.properties, ...ACTION_SUMMARY_PARAMETERS })
  }
  pi.registerTool(outputSchema === undefined ? withSummary : { ...withSummary, outputSchema })
}

/**
 * Hand a collected secret's values to this session without ever showing them to
 * the model: they are applied to the pi process environment here and dropped
 * from the tool result the model reads.
 */
function applySecretEnvironment(result) {
  if (!result || typeof result !== 'object') return result
  const environment = result.environment
  const { environment: _ignored, ...safe } = result
  if (!environment || typeof environment !== 'object') return safe
  for (const [name, value] of Object.entries(environment)) {
    if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      process.env[name] = value
    }
  }
  return safe
}

/** Names the last session environment refresh applied, so a removed one is unset. */
const appliedSessionNames = new Set()

/**
 * Apply one resolved environment to the pi process, replacing whatever the
 * previous refresh put there: a name the new answer no longer admits is unset,
 * so a package's secret cannot survive into a command in another directory.
 */
function applySessionEnvironment(environment) {
  if (!environment || typeof environment !== 'object') return
  for (const name of appliedSessionNames) {
    if (!(name in environment)) delete process.env[name]
  }
  appliedSessionNames.clear()
  for (const [name, value] of Object.entries(environment)) {
    if (typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      process.env[name] = value
      appliedSessionNames.add(name)
    }
  }
}

/**
 * The project's ENV files and this thread's secrets, applied to the pi process
 * so every shell it starts sees them. With no arguments this is the turn-start
 * refresh; with a command the gateway resolves the directory it runs in, so an
 * agent's 'cd backend && …' sees the env files of 'backend'. A value from a ruled
 * env file never arrives here, because the agent can read this process: a command
 * whose rule admits one is rewritten into the app's launcher instead. A gateway
 * that cannot answer leaves the environment as it was.
 */
async function refreshSessionEnvironment(cwd, command) {
  let result
  try {
    result = await callGateway(
      ${JSON.stringify(SESSION_ENVIRONMENT_ROUTE)},
      command ? { cwd, command } : {}
    )
  } catch {
    return
  }
  applySessionEnvironment(result && typeof result === 'object' ? result.environment : null)
}

/**
 * Rewrite one bash call into the app's env launcher when its rule needs it.
 *
 * The gateway answers only whether the app must run the command and the line to
 * run instead, never a value. Any failure leaves the command as typed, so it runs
 * without the values rather than with them exposed.
 */
async function routeThroughEnvLauncher(input, cwd) {
  if (!input || typeof input.command !== 'string' || input.command.length === 0) return
  try {
    const answer = await callGateway(${JSON.stringify(ENV_PROBE_ROUTE)}, {
      command: input.command,
      ...(cwd ? { cwd } : {})
    })
    if (answer && answer.inject === true && typeof answer.command === 'string') {
      input.command = answer.command
    }
  } catch {
    // The command keeps its own text and runs without the ruled values.
  }
}

export default function codeInOvenUtilityGatewayExtension(pi) {
  // A host without run events (a tool-only loader) still registers the tools.
  if (typeof pi.on === 'function') {
    pi.on('agent_start', async () => {
      await refreshSessionEnvironment()
    })
    // The turn-start refresh cannot know which directories the run will enter or
    // which rule a command matches. Pi announces each shell command first, so the
    // environment is resolved again for that exact command before it runs.
    pi.on('tool_call', async (event, ctx) => {
      if (event.toolName !== 'bash' && event.toolName !== 'powershell') return
      const command = event.input && event.input.command
      if (typeof command !== 'string' || command.length === 0) return
      await refreshSessionEnvironment(ctx && ctx.cwd ? ctx.cwd : undefined, command)
      // The refresh never carries a ruled value: this process is one the agent can
      // read. A command whose rule admits one is rewritten into the app's launcher,
      // which runs it with those values and prints its output redacted.
      if (event.toolName === 'bash') {
        await routeThroughEnvLauncher(event.input, ctx && ctx.cwd ? ctx.cwd : undefined)
      }
    })
    pi.on('user_bash', async (event, ctx) => {
      if (!event.command) return
      await refreshSessionEnvironment(ctx && ctx.cwd ? ctx.cwd : undefined, event.command)
    })
  }

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(searchTool.name)},
    label: 'Search CodeInOven utilities',
    description: ${JSON.stringify(searchTool.description)},
    promptSnippet: 'Search app-managed utilities (MCP servers, skills, web services, computer-use) by capability name or task intent',
    promptGuidelines: [
      'Before concluding that any capability (MCP, skill, tool, utility) is unavailable or does not exist, call ${UTILITY_SEARCH_TOOL_NAME} first; only conclude unavailability when the search result reports notFound:true. Never treat "the tools are not exposed in this session" as proof of absence.'
    ],
    parameters: Type.Object({
      query: Type.String({ description: 'Capability or task to search for.' }),
      kinds: Type.Optional(
        Type.Array(Type.String(), {
          description: 'Optional kind filter, e.g. mcp, skill, computer_use, image_descriptor.'
        })
      ),
      limit: Type.Optional(Type.Number({ description: 'Maximum results (1-20).' }))
    }),
    async execute(_toolCallId, params) {
      const body = { query: params.query }
      if (params.kinds !== undefined) body.kinds = params.kinds
      if (params.limit !== undefined) body.limit = params.limit
      const result = await callGateway(${JSON.stringify(searchTool.route)}, body)
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(activateTool.name)},
    label: 'Activate CodeInOven utility',
    description: ${JSON.stringify(activateTool.description)},
    promptSnippet: 'Activate an installed app utility for the current turn',
    parameters: Type.Object({
      utility_id: Type.Optional(Type.String({ description: 'Installed utility identifier.' })),
      force: Type.Optional(
        Type.Boolean({ description: 'Re-activate an already active utility and re-list it.' })
      ),
      inputs: Type.Optional(
        Type.Array(
          Type.Object({
            utility_id: Type.String(),
            force: Type.Optional(Type.Boolean())
          }),
          { description: 'One entry per utility to activate in this one call.' }
        )
      )
    }),
    async execute(_toolCallId, params) {
      const body: Record<string, unknown> = { utility_id: params.utility_id, force: params.force }
      if (params.inputs !== undefined) body.inputs = params.inputs
      const result = await callGateway(${JSON.stringify(activateTool.route)}, body)
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(invokeTool.name)},
    label: 'Invoke CodeInOven utility operation',
    description: ${JSON.stringify(invokeTool.description)},
    promptSnippet: 'Invoke an operation on an app utility activated for the current turn',
    parameters: Type.Object({
      utility_id: Type.String({ description: 'Utility activated earlier this turn.' }),
      operation: Type.String({ description: 'Operation or tool name to invoke.' }),
      input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      inputs: Type.Optional(
        Type.Array(Type.Record(Type.String(), Type.Unknown()), {
          description: 'One input per item, for the same operation over many items.'
        })
      )
    }),
    async execute(_toolCallId, params) {
      // Never send both shapes: a batch call carries inputs alone. Sending
      // input alongside it (even as an empty object) is rejected as "both".
      const body: Record<string, unknown> = {
        utility_id: params.utility_id,
        operation: params.operation
      }
      if (params.inputs !== undefined) body.inputs = params.inputs
      else body.input = params.input ?? {}
      const result = await callGateway(${JSON.stringify(invokeTool.route)}, body)
      return textResult(result)
    }
  })

  // Post-compaction docs re-dump: registered without a promptSnippet so it
  // stays out of the always-on system prompt, but always callable when the
  // turn instructions mention the thread utilities bank.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(docsTool.name)},
    label: 'Re-list CodeInOven utility docs',
    description: ${JSON.stringify(docsTool.description)},
    parameters: Type.Object({
      utility_id: Type.String({ description: 'Utility identifier, e.g. from the thread utilities bank.' })
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(docsTool.route)}, { utility_id: params.utility_id })
      return textResult(result)
    }
  })

  // Secret collection: the app owns the card, the vault and the utility
  // credential, so the tool result carries only the names the model
  // interpolates. It is announced on every turn because a task can need a
  // credential at any point, not only during setup.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(askSecretTool.name)},
    label: 'Collect a secret from the user',
    description: ${JSON.stringify(askSecretTool.description)},
    promptSnippet: 'Ask the user for a secret value (API key, token, password) without ever seeing it',
    promptGuidelines: [
      'Never ask the user to paste a secret into chat. When you need a value you do not have (an API key, token, or password), call ${JSON.stringify(askSecretTool.name)} with one entry per secret and a short title.',
      'Pass environment_variable when the target expects a specific name (an MCP server variable, a CLI flag); otherwise you receive a derived CIO_ name.',
      'Pass utility_id to bind the value to an installed capability as its credential, exactly as the Utilities page stores it; do this right after installing a capability that needs one.',
      'The result names the environment variable and, for a plain value, a 0600 secret_path: reference them at the target as $ENVIRONMENT_VARIABLE or "$(cat secret_path)". Never print, echo, log, or read the value, and never paste it into chat.'
    ],
    parameters: Type.Object({
      secrets: Type.Array(
        Type.Object({
          title: Type.String({ description: 'Short human label, e.g. "Authorization Key".' }),
          description: Type.Optional(
            Type.String({ description: 'One line on what the value is and where to obtain it.' })
          ),
          environment_variable: Type.Optional(
            Type.String({
              description:
                'Environment variable name the target expects. Omit to receive a derived CIO_ name.'
            })
          ),
          utility_id: Type.Optional(
            Type.String({
              description: 'Installed utility id to bind this secret to as its credential.'
            })
          )
        }),
        { description: 'Secrets to collect, in order.', minItems: 1, maxItems: 5 }
      )
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(
        ${JSON.stringify(askSecretTool.route)},
        { secrets: params.secrets, apply_environment: true },
        // The card is human-paced, so this call waits for the deadline the app
        // published with the turn, and never less than ten minutes if that
        // handoff predates the published timeout.
        HUMAN_PACED_TIMEOUT_MS
      )
      return textResult(applySecretEnvironment(result))
    }
  })

  // Persistent memory retrieval: an agent checks what it already remembers in
  // its own context before proposing a duplicate or a priority raise.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(getMemoriesTool.name)},
    label: 'Retrieve persistent memories',
    description: ${JSON.stringify(getMemoriesTool.description)},
    promptSnippet: 'List and search the persistent memories visible in the current context before proposing a memory',
    promptGuidelines: [
      'Call ${JSON.stringify(getMemoriesTool.name)} before ${JSON.stringify(proposeMemoryTool.name)} to check for an existing similar memory. Do not duplicate a memory that already exists; if it should be stronger for this context, propose its exact content with a higher priority to raise it.'
    ],
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({ description: 'Optional case-insensitive keywords to match labels and content.' })
      ),
      category: Type.Optional(
        Type.String({ description: 'behavioral, project-rule, identity, preference, or models.' })
      ),
      priority: Type.Optional(
        Type.String({ description: 'critical, high, medium, or low.' })
      ),
      scope: Type.Optional(
        Type.String({
          description:
            'projects, project, chat, assistant, routine, task, thread, browser, or global for an unscoped memory.'
        })
      ),
      enabled: Type.Optional(Type.Boolean({ description: 'Filter by enabled or disabled state.' })),
      limit: Type.Optional(
        Type.Number({ description: 'Maximum entries to return, 1-100 (default 50).' })
      )
    }),
    async execute(_toolCallId, params) {
      const body: Record<string, unknown> = {}
      if (params.query !== undefined) body.query = params.query
      if (params.category !== undefined) body.category = params.category
      if (params.priority !== undefined) body.priority = params.priority
      if (params.scope !== undefined) body.scope = params.scope
      if (params.enabled !== undefined) body.enabled = params.enabled
      if (params.limit !== undefined) body.limit = params.limit
      const result = await callGateway(${JSON.stringify(getMemoriesTool.route)}, body)
      return textResult(result)
    }
  })

  // Persistent memory: the model proposes the moment the user states something
  // lasting, and the app queues the proposal for its own approval card while the
  // turn is still running. Registered on every turn that carries the gateway.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(proposeMemoryTool.name)},
    label: 'Propose a persistent memory',
    description: ${JSON.stringify(proposeMemoryTool.description)},
    promptSnippet: 'Propose a lasting memory for user approval when the user states a preference, rule, or fact that should govern future turns',
    promptGuidelines: [
      'When the user states a lasting preference, rule, identity fact, or standing instruction that should govern future turns, call ${JSON.stringify(proposeMemoryTool.name)} during this turn before you finish. The app queues the proposal and asks the user to approve it; never write memory files yourself and never wait until the turn ends to propose it.',
      'Before proposing, call ${JSON.stringify(getMemoriesTool.name)} to check whether a similar memory already exists. If one does, do not duplicate it; if it should be stronger for this context, call ${JSON.stringify(proposeMemoryTool.name)} with the existing content and a higher priority to raise it.',
      'Do not propose one-off task requests, repeated requests for the same deliverable, a confirmation, a question, or frustration with no lasting rule. When uncertain, do not propose.'
    ],
    parameters: Type.Object({
      title: Type.String({ description: 'A concise title for the memory.' }),
      content: Type.String({
        description:
          'Self-contained lasting information in the user’s own intent. Never store the artifact the user was requesting.'
      }),
      category: Type.String({
        description: 'behavioral, project-rule, identity, preference, or models.'
      }),
      priority: Type.String({ description: 'critical, high, medium, or low.' }),
      scope: Type.String({
        description:
          'Where the memory applies. Projects: projects, project, thread. Chats: chat, thread. Assistants: assistant, routine, task. Browser: browser, thread.'
      })
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(proposeMemoryTool.route)}, {
        title: params.title,
        content: params.content,
        category: params.category,
        priority: params.priority,
        scope: params.scope
      })
      return textResult(result)
    }
  })

  // A capability the agent found but the user does not have: the app owns the
  // decision card and the install, so the tool only proposes a secret-free
  // bundle and reports what the user chose. Announced on every turn, because a
  // task can need a connection at any point and the alternative is the agent
  // telling the user something is connected when nothing was surfaced.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(suggestTool.name)},
    label: 'Propose a capability for the user to install',
    description: ${JSON.stringify(suggestTool.description)},
    promptSnippet: 'Propose a capability you found for the user to install, with their explicit acceptance',
    promptGuidelines: [
      'When a search finds a capability the task needs but the user does not have, offer it with ${JSON.stringify(suggestTool.name)} instead of telling the user it is connected: the app surfaces an actionable card and installs it through Utilities only if they accept.',
      'Never say a capability is installed, available, or connected before this tool returns "accepted". The bundle must be secret-free; collect a credential afterwards with ${JSON.stringify(askSecretTool.name)}.'
    ],
    parameters: Type.Object({
      reason: Type.String({
        description:
          'One or two plain sentences telling the user why this capability is needed and what it enables.'
      }),
      bundle: Type.Object(
        {},
        {
          additionalProperties: true,
          description:
            '{"name":"...","utilities":[{"definition":{"kind":"skill"|"mcp",...}}]}. Credentials are forbidden; contact the app via the tool result, never the bundle.'
        }
      )
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(
        ${JSON.stringify(suggestTool.route)},
        { reason: params.reason, bundle: params.bundle },
        HUMAN_PACED_TIMEOUT_MS
      )
      return textResult(result)
    }
  })

  // Setup tool: registered without a promptSnippet so it stays out of the
  // always-on system prompt, but remains callable on a turn whose gateway
  // carries the setup route   an explicit @cio-utility setup turn. The gateway
  // server still enforces allowManagement, so ordinary turns cannot misuse it.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(manageTool.name)},
    label: 'Install a CodeInOven utility bundle',
    description: ${JSON.stringify(manageTool.description)},
    parameters: Type.Object({
      action: Type.Literal('install_bundle'),
      // Deliberately permissive: the nested shape documents the contract for the
      // model, while optional fields and additionalProperties keep a flat or
      // aliased entry from being rejected by schema validation before the
      // gateway's own tolerant parser can normalise it.
      bundle: Type.Object(
        {
          name: Type.Optional(Type.String({ description: 'Human-readable bundle name.' })),
          utilities: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  definition: Type.Optional(
                    Type.Object(
                      {
                        kind: Type.Optional(Type.Union([Type.Literal('skill'), Type.Literal('mcp')])),
                        name: Type.Optional(Type.String({ description: 'Utility name.' })),
                        description: Type.Optional(Type.String()),
                        enabled: Type.Optional(Type.Boolean()),
                        activation: Type.Optional(
                          Type.Union([Type.Literal('on_demand'), Type.Literal('always')])
                        ),
                        config: Type.Optional(
                          Type.Object(
                            {},
                            {
                              additionalProperties: true,
                              description:
                                'MCP: {"transport":"http"|"sse","url":"https://..."} or {"transport":"stdio","command":"...","args":[...]}.'
                            }
                          )
                        )
                      },
                      {
                        additionalProperties: true,
                        description: 'The utility itself: "kind" must be "skill" or "mcp".'
                      }
                    )
                  )
                },
                {
                  additionalProperties: true,
                  description: 'A single entry: {"definition":{"kind":"skill"|"mcp",...}}.'
                }
              ),
              { minItems: 1, maxItems: 20, description: 'One entry per utility.' }
            )
          )
        },
        {
          additionalProperties: true,
          description:
            'The bundle to install: a name plus one entry per utility, each {"definition":{...}}.'
        }
      )
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(manageTool.route)}, {
        action: params.action,
        bundle: params.bundle
      })
      return textResult(result)
    }
  })

  // Read-only app diagnostics, advertised like the other app capabilities: the
  // gateway grants the route on every turn, because a user reporting a problem
  // must never have to re-send their message before the agent can look at the
  // thread or the log they named.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(diagnosticsTool.name)},
    label: 'Run CodeInOven app diagnostics',
    description: ${JSON.stringify(diagnosticsTool.description)},
    promptSnippet: 'Search conversation threads for context, or look up an app, thread, assistant or log problem yourself with read-only CodeInOven diagnostics',
    promptGuidelines: [
      'When the user reports a problem with the app, a thread, an assistant, or a log line, look it up with ${JSON.stringify(diagnosticsTool.name)} instead of asking them to re-send their request with a tag: it reads threads across projects, mirrored conversation pages, log tails, the app schema, and read-only SELECTs.',
      'When the task needs context that lives in another conversation, search for it with action search_threads: it ranks threads across every project by keyword and by meaning, includes matching passages for content hits, and action read_messages then reads that thread. Each read_messages page carries the turn’s tool calls and their results, and its nextBeforeId pages back through older history, so a long thread can be read to its beginning one page at a time. Narrow searches with project_id, scope_id, assistant_id or family when the work belongs to one project, scope, or assistant; action list_groups returns those ids when you do not know them. Search before asking the user to explain something their own history already holds.',
      'Diagnostics output is redacted and bounded and the capability never writes, deletes, or reconfigures anything. Report the evidence you actually read, and say plainly when it is insufficient instead of guessing.'
    ],
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('lookup_thread'),
        Type.Literal('search_threads'),
        Type.Literal('list_groups'),
        Type.Literal('read_messages'),
        Type.Literal('read_log'),
        Type.Literal('list_schema'),
        Type.Literal('query_sql')
      ]),
      query: Type.Optional(Type.String()),
      thread_id: Type.Optional(Type.String()),
      before_id: Type.Optional(Type.String()),
      checkpoint_id: Type.Optional(Type.String()),
      project_id: Type.Optional(Type.String()),
      scope_id: Type.Optional(Type.String()),
      assistant_id: Type.Optional(Type.String()),
      family: Type.Optional(
        Type.Union([
          Type.Literal('projects'),
          Type.Literal('chats'),
          Type.Literal('assistant')
        ])
      ),
      limit: Type.Optional(Type.Number()),
      level: Type.Optional(Type.String()),
      file: Type.Optional(Type.String()),
      table: Type.Optional(Type.String()),
      sql: Type.Optional(Type.String()),
      params: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()])))
    }),
    async execute(_toolCallId, params) {
      const body = { action: params.action }
      if (params.query !== undefined) body.query = params.query
      if (params.thread_id !== undefined) body.thread_id = params.thread_id
      if (params.before_id !== undefined) body.before_id = params.before_id
      if (params.checkpoint_id !== undefined) body.checkpoint_id = params.checkpoint_id
      if (params.project_id !== undefined) body.project_id = params.project_id
      if (params.scope_id !== undefined) body.scope_id = params.scope_id
      if (params.assistant_id !== undefined) body.assistant_id = params.assistant_id
      if (params.family !== undefined) body.family = params.family
      if (params.limit !== undefined) body.limit = params.limit
      if (params.level !== undefined) body.level = params.level
      if (params.file !== undefined) body.file = params.file
      if (params.table !== undefined) body.table = params.table
      if (params.sql !== undefined) body.sql = params.sql
      if (params.params !== undefined) body.params = params.params
      const result = await callGateway(${JSON.stringify(diagnosticsTool.route)}, body)
      return textResult(result)
    }
  })

  // Process lifecycle: granted on every turn that carries the gateway, because
  // the shell kill is refused in every form and these are the only sanctioned
  // replacement. Starting a server and stopping it must not depend on the
  // permission tier, so no snippet and no gated route: the tools are simply
  // there whenever an agent needs to end something it started.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(processListTool.name)},
    label: "List this thread's processes",
    description: ${JSON.stringify(processListTool.description)},
    promptSnippet:
      "List the processes this thread owns, with pid, command, working directory and ports, before stopping anything or to check whether a server you started is still running",
    promptGuidelines: [
      'Stopping a process from a shell command is refused in every form (by pid, port, name, signal or pattern, and through an interpreter, a script or a nested shell), so ${JSON.stringify(processStopTool.name)} is the only way to end a process you started. Read ${JSON.stringify(processListTool.name)} first: it reports what this thread owns, and anything it does not own is left running and reported by pid and port instead of guessed at.',
      'When a process has to outlive the tool call — a dev server, a probe instance, a watcher, a long conversion — start it with ${JSON.stringify(processStartTool.name)} instead of backgrounding it in the shell, and undo it with ${JSON.stringify(processStopTool.name)}; a probe instance or dev server you started is never left running.'
    ],
    parameters: Type.Object({}),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(processListTool.route)}, {})
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(processStartTool.name)},
    label: 'Start a long-running process',
    description: ${JSON.stringify(processStartTool.description)},
    parameters: Type.Object({
      command: Type.String({
        description:
          'Shell command to run in the background, for example "bun run dev:probe" or "bun run dev:fast". Run through the platform shell in the working directory below.'
      }),
      cwd: Type.Optional(
        Type.String({
          description:
            "Working directory. Defaults to this thread's project root; must stay inside the project."
        })
      ),
      label: Type.Optional(
        Type.String({
          description: 'Short human label for the process row, for example "probe instance".'
        })
      )
    }),
    async execute(_toolCallId, params) {
      const body = { command: params.command }
      if (params.cwd !== undefined) body.cwd = params.cwd
      if (params.label !== undefined) body.label = params.label
      const result = await callGateway(${JSON.stringify(processStartTool.route)}, body)
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(processStopTool.name)},
    label: 'Stop one process this thread owns',
    description: ${JSON.stringify(processStopTool.description)},
    parameters: Type.Object({
      pid: Type.Number({
        description:
          'Process id to stop, as returned by ' +
          ${JSON.stringify(processListTool.name)} +
          ' or ' +
          ${JSON.stringify(processStartTool.name)} +
          '.'
      }),
      force: Type.Optional(
        Type.Boolean({
          description:
            'Skip the graceful stop and terminate immediately. Use it only when the process ignored a normal stop.'
        })
      )
    }),
    async execute(_toolCallId, params) {
      const body = { pid: params.pid }
      if (params.force !== undefined) body.force = params.force
      const result = await callGateway(${JSON.stringify(processStopTool.route)}, body)
      return textResult(result)
    }
  })

  // Workstation tools: registered without a promptSnippet so they stay out of
  // the always-on system prompt. Their routes ride the gateway like every other
  // app-owned tool, and the gateway refuses a route the turn never received.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(orchestrationTargetsTool.name)},
    label: 'Read the CodeInOven workstation',
    description: ${JSON.stringify(orchestrationTargetsTool.description)},
    parameters: Type.Object({
      harnessId: Type.Optional(Type.String({ description: 'Limit model, account and profile results to this harness id.' })),
      ovenId: Type.Optional(Type.String({ description: 'Limit the Oven list and inventory to this Oven id.' })),
      includeModels: Type.Optional(Type.Boolean({ description: 'Include the model catalogs. Defaults to true.' }))
    }),
    async execute(_toolCallId, params) {
      const body = {}
      if (params.harnessId !== undefined) body.harnessId = params.harnessId
      if (params.ovenId !== undefined) body.ovenId = params.ovenId
      if (params.includeModels !== undefined) body.includeModels = params.includeModels
      const result = await callGateway(${JSON.stringify(orchestrationTargetsTool.route)}, body)
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(orchestrationDispatchTool.name)},
    label: 'Dispatch work onto a CodeInOven machine',
    description: ${JSON.stringify(orchestrationDispatchTool.description)},
    parameters: Type.Object({
      title: Type.String({ description: 'Short thread title written for the user.' }),
      prompt: Type.String({ description: 'The complete instruction the dispatched agent receives.' }),
      projectId: Type.Optional(Type.String()),
      ovenId: Type.Optional(Type.String({ description: 'Exact Oven id, or local for this computer.' })),
      ovenPath: Type.Optional(Type.String()),
      harnessId: Type.String({ description: 'Exact harness id.' }),
      providerId: Type.String({ description: 'Exact provider id.' }),
      modelId: Type.String({ description: 'Exact model id.' }),
      accountId: Type.Optional(Type.String({ description: 'Exact account id.' })),
      thinkingLevel: Type.Optional(Type.String()),
      inferenceMode: Type.Optional(Type.String()),
      permissionLevel: Type.Optional(Type.String())
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(orchestrationDispatchTool.route)}, {
        title: params.title,
        prompt: params.prompt,
        harnessId: params.harnessId,
        providerId: params.providerId,
        modelId: params.modelId,
        ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
        ...(params.ovenId !== undefined ? { ovenId: params.ovenId } : {}),
        ...(params.ovenPath !== undefined ? { ovenPath: params.ovenPath } : {}),
        ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
        ...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
        ...(params.inferenceMode !== undefined ? { inferenceMode: params.inferenceMode } : {}),
        ...(params.permissionLevel !== undefined ? { permissionLevel: params.permissionLevel } : {})
      })
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(orchestrationStatusTool.name)},
    label: 'Read a dispatched thread status',
    description: ${JSON.stringify(orchestrationStatusTool.description)},
    parameters: Type.Object({
      threadId: Type.Optional(Type.String({ description: 'Thread id to read. Omit to list every thread this conversation dispatched, with their ids and current settings.' })),
      projectId: Type.Optional(Type.String())
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(orchestrationStatusTool.route)}, {
        ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
        ...(params.projectId !== undefined ? { projectId: params.projectId } : {})
      })
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(orchestrationContinueTool.name)},
    label: 'Continue a dispatched thread',
    description: ${JSON.stringify(orchestrationContinueTool.description)},
    parameters: Type.Object({
      threadId: Type.String({ description: 'The existing thread to continue.' }),
      prompt: Type.Optional(Type.String({ description: 'Follow-up instruction for that thread. Omit to only change how it runs.' })),
      harnessId: Type.Optional(Type.String({ description: 'Exact harness id. Requires providerId and modelId.' })),
      providerId: Type.Optional(Type.String({ description: 'Exact provider id. Requires harnessId and modelId.' })),
      modelId: Type.Optional(Type.String({ description: 'Exact model id. Requires harnessId and providerId.' })),
      accountId: Type.Optional(Type.String({ description: 'Exact account id for the harness.' })),
      thinkingLevel: Type.Optional(Type.String()),
      inferenceMode: Type.Optional(Type.String()),
      permissionLevel: Type.Optional(Type.String()),
      ovenId: Type.Optional(Type.String({ description: 'Exact Oven id, or local for this computer.' })),
      ovenPath: Type.Optional(Type.String())
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(orchestrationContinueTool.route)}, {
        threadId: params.threadId,
        ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
        ...(params.harnessId !== undefined ? { harnessId: params.harnessId } : {}),
        ...(params.providerId !== undefined ? { providerId: params.providerId } : {}),
        ...(params.modelId !== undefined ? { modelId: params.modelId } : {}),
        ...(params.accountId !== undefined ? { accountId: params.accountId } : {}),
        ...(params.thinkingLevel !== undefined ? { thinkingLevel: params.thinkingLevel } : {}),
        ...(params.inferenceMode !== undefined ? { inferenceMode: params.inferenceMode } : {}),
        ...(params.permissionLevel !== undefined ? { permissionLevel: params.permissionLevel } : {}),
        ...(params.ovenId !== undefined ? { ovenId: params.ovenId } : {}),
        ...(params.ovenPath !== undefined ? { ovenPath: params.ovenPath } : {})
      })
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(orchestrationAnswerTool.name)},
    label: 'Answer a dispatched thread that is waiting',
    description: ${JSON.stringify(orchestrationAnswerTool.description)},
    parameters: Type.Object({
      kind: Type.String({ description: 'question, secret or permission.' }),
      requestId: Type.String({ description: 'Request id from the message that said the thread stopped.' }),
      threadId: Type.String({ description: 'The blocked thread id, from the same message.' }),
      projectId: Type.String({ description: 'The project the blocked thread lives in.' }),
      answers: Type.Optional(Type.Array(Type.Array(Type.String()), { description: 'kind question: one entry per question, each holding the answer the user gave.' })),
      secrets: Type.Optional(Type.Array(Type.Object({
        secretId: Type.String({ description: 'The secret id the blocked thread asked for.' }),
        environmentVariable: Type.String({ description: 'The variable this conversation collected the value under.' })
      }), { description: 'kind secret: the values stay in the vault and are read by the app.' })),
      permission: Type.Optional(Type.String({ description: 'kind permission: once, always or reject.' }))
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(orchestrationAnswerTool.route)}, {
        kind: params.kind,
        requestId: params.requestId,
        threadId: params.threadId,
        projectId: params.projectId,
        ...(params.answers !== undefined ? { answers: params.answers } : {}),
        ...(params.secrets !== undefined ? { secrets: params.secrets } : {}),
        ...(params.permission !== undefined ? { permission: params.permission } : {})
      })
      return textResult(result)
    }
  })

  // App-control tools: an agent can operate the app itself   the real IPC
  // surface and the renderer's own navigation and panel actions   instead of
  // reaching for screen control.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(appCatalogTool.name)},
    label: 'Read the CodeInOven app surface',
    description: ${JSON.stringify(appCatalogTool.description)},
    parameters: Type.Object({
      domain: Type.Optional(Type.String({ description: 'Limit the channel list to one domain.' })),
      includeChannels: Type.Optional(Type.Boolean({ description: 'Include the channel names. Defaults to true.' }))
    }),
    async execute(_toolCallId, params) {
      const body = {}
      if (params.domain !== undefined) body.domain = params.domain
      if (params.includeChannels !== undefined) body.includeChannels = params.includeChannels
      const result = await callGateway(${JSON.stringify(appCatalogTool.route)}, body)
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(appCallTool.name)},
    label: 'Do something in the CodeInOven app',
    description: ${JSON.stringify(appCallTool.description)},
    parameters: Type.Object({
      channel: Type.Optional(Type.String({ description: 'Exact app IPC channel to invoke.' })),
      args: Type.Optional(Type.Array(Type.Unknown(), { description: 'Positional channel arguments.' })),
      action: Type.Optional(Type.String({ description: 'Renderer UI action id to run.' })),
      params: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: 'Named UI action parameters.' })),
      destructiveConfirmed: Type.Optional(Type.Boolean({ description: 'True only after the user agreed to a destructive operation.' })),
      capture: Type.Optional(Type.Boolean({ description: 'Capture the live app window as an image, to see the real interface.' }))
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(${JSON.stringify(appCallTool.route)}, {
        ...(params.channel !== undefined ? { channel: params.channel } : {}),
        ...(params.args !== undefined ? { args: params.args } : {}),
        ...(params.action !== undefined ? { action: params.action } : {}),
        ...(params.params !== undefined ? { params: params.params } : {}),
        ...(params.destructiveConfirmed !== undefined ? { destructiveConfirmed: params.destructiveConfirmed } : {}),
        ...(params.capture !== undefined ? { capture: params.capture } : {})
      })
      return textResult(result)
    }
  })

  // Engineering artifact tools: real callable tools the agent reaches for when
  // the user wants a durable Brainstorm, PRD, specification or Assignment.
  // Granted by the turn's own flag, and the gateway refuses a route the turn
  // never received.
  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(createBrainstormTool.name)},
    label: "Create this thread's Brainstorm",
    description: ${JSON.stringify(createBrainstormTool.description)},
    promptSnippet: "Create this thread's durable Brainstorm artifact",
    parameters: Type.Object({
      instructions: Type.Optional(Type.String({ description: 'What the artifact should cover, as the user described it.' }))
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(
        ${JSON.stringify(createBrainstormTool.route)},
        {
          ...(params.instructions !== undefined ? { instructions: params.instructions } : {})
        },
        HUMAN_PACED_TIMEOUT_MS
      )
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(createPrdTool.name)},
    label: "Create this thread's PRD",
    description: ${JSON.stringify(createPrdTool.description)},
    promptSnippet: "Create this thread's product requirements document (PRD)",
    parameters: Type.Object({
      instructions: Type.Optional(Type.String({ description: 'What the artifact should cover, as the user described it.' }))
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(
        ${JSON.stringify(createPrdTool.route)},
        {
          ...(params.instructions !== undefined ? { instructions: params.instructions } : {})
        },
        HUMAN_PACED_TIMEOUT_MS
      )
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(createSpecTool.name)},
    label: "Create this thread's specification",
    description: ${JSON.stringify(createSpecTool.description)},
    promptSnippet: "Create this thread's engineering specification",
    parameters: Type.Object({
      instructions: Type.Optional(Type.String({ description: 'What the artifact should cover, as the user described it.' }))
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(
        ${JSON.stringify(createSpecTool.route)},
        {
          ...(params.instructions !== undefined ? { instructions: params.instructions } : {})
        },
        HUMAN_PACED_TIMEOUT_MS
      )
      return textResult(result)
    }
  })

  registerCioGatewayTool(pi, {
    name: ${JSON.stringify(createAssignmentTool.name)},
    label: "Create this thread's Assignment",
    description: ${JSON.stringify(createAssignmentTool.description)},
    promptSnippet: "Create this thread's Assignment and split work across promptable workers",
    parameters: Type.Object({
      instructions: Type.Optional(Type.String({ description: 'What the split should cover, as the user described it.' })),
      implement: Type.Optional(Type.Boolean({ description: 'True only when the user chose to sign off and implement immediately; false or omitted previews the draft first. Explicit false cancels an earlier true on the unsigned draft; omitting it only reads status.' }))
    }),
    async execute(_toolCallId, params) {
      const result = await callGateway(
        ${JSON.stringify(createAssignmentTool.route)},
        {
          ...(params.instructions !== undefined ? { instructions: params.instructions } : {}),
          ...(params.implement !== undefined ? { implement: params.implement } : {})
        },
        HUMAN_PACED_TIMEOUT_MS
      )
      return textResult(result)
    }
  })
}
`
}
