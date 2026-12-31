import { randomBytes, randomUUID } from 'crypto'
import {
  APP_ARTIFACT_UTILITY_ID,
  APP_CITE_UTILITY_ID,
  APP_ADB_UTILITY_ID,
  APP_DESIGN_UTILITY_ID,
  APP_FOLLOW_UP_UTILITY_ID,
  APP_VIDEO_UTILITY_ID
} from '../../../lib/utility-ids'
import { APP_BROWSER_UTILITY_ID, APP_SCOPE_UTILITY_ID } from '../utility-registry-service'
import { CITE_ENTRY_LIMIT } from '../../../lib/cited-work'
import { isUnrestrictedLevel } from '../../../lib/permission-level'
import {
  ASK_USER_TOOL_NAME,
  ASK_SECRET_TOOL_NAME,
  GATEWAY_TOOLS,
  GATEWAY_DISCOVERY_INSTRUCTION,
  gatewayBatchingInstruction,
  gatewayPerItemInstruction,
  initialGatewayTools,
  UTILITY_SEARCH_TOOL_NAME,
  UTILITY_ACTIVATE_TOOL_NAME,
  UTILITY_INVOKE_TOOL_NAME,
  UTILITY_DOCS_TOOL_NAME,
  UTILITY_MANAGE_TOOL_NAME,
  UTILITY_DIAGNOSTICS_TOOL_NAME,
  UTILITY_SUGGEST_TOOL_NAME,
  PROCESS_TOOL_NAMES,
  ENV_RUN_TOOL_NAME,
  PROPOSE_MEMORY_TOOL_NAME,
  GET_MEMORIES_TOOL_NAME
} from '../../../lib/gateway-tools'
import { isOrchestrationTool } from '../../../lib/orchestration-tools'
import { GROUP_CHAT_REPLY_TOOL_NAME, isDonTool } from '../../../lib/don-tools'
import { isAppControlTool } from '../../../lib/app-control-tools'
import { isEngineeringTool } from '../../../lib/engineering-tools'
import { SCOPE_CAPABILITY_SEARCH_QUERY } from '../../../lib/scope-tool'
import { PAWN_AGENT_TOOL_NAME, isPawnTool } from '../../../lib/pawn-tools'
import { CIO_SPAWN_AGENT_TOOL_NAME } from '../../../lib/core-tools'
import { ADB_CAPABILITY_SEARCH_QUERY } from '../../../lib/adb-skill'
import { DESIGN_CAPABILITY_SEARCH_QUERY } from '../../../lib/design-skill'
import { VIDEO_CAPABILITY_SEARCH_QUERY } from '../../../lib/video-skill'
import { type McpClient } from '../../agents/mcp-stdio-client'
import { gatewayHarnessTimeoutMs, type UtilityGatewayEndpoint } from '../../../lib/gateway-timeout'
import { agentEnvLauncherScript } from '../../secrets/agent-env-launcher'
import { Logger } from '../../system/logger'
import {
  BRIDGE_SCRIPT_PATH,
  envLauncherScriptPath,
  buildCuaSessionId,
  buildUtilityGatewayScript,
  gatewayTokenFilePath,
  gatewayEndpointFilePath,
  gatewayUtility
} from '../utility-orchestration/utility-gateway-scripts'
import type {
  TurnState,
  UtilityTurnGateway,
  UtilityTurnRequest
} from '../utility-orchestration-service'
import type { UtilityOrchestrationService } from '../utility-orchestration-service'

/** UtilityOrchestrationService turn-runtime: one concern, moved verbatim from the composition root. */
export class UtilityOrchestrationServiceTurnRuntime {
  constructor(private readonly host: UtilityOrchestrationService) {}

  async startTurn(request: UtilityTurnRequest): Promise<UtilityTurnGateway> {
    const id = randomUUID()
    const eligible = await this.host.units['orchestration'].timed(
      request,
      'utilityRegistry',
      this.host.units['orchestration'].resolveEligibleUtilities(request)
    )
    if (!this.host.units['orchestration'].hasNativeComputerUse(request)) {
      // Resolved once per turn: it inspects the installed Cua Driver binary, which
      // is far too expensive for the mid-turn refresh below to repeat.
      const cuaUtility = await this.host.units['orchestration'].timed(
        request,
        'cuaDriver',
        this.host.cuaBridge.resolveUtility(request.harnessId, request.permissionLevel)
      )
      if (cuaUtility) eligible.push(cuaUtility)
    }
    const imageDescriptorEligible = eligible.some(
      ({ utility }) => utility.kind === 'image_descriptor'
    )
    // Neither an MCP server nor a skill is ever launched natively into a harness:
    // both are `on_demand` and reached through the gateway. Keep the kind check even
    // though the registry normalizes the activation: a legacy entry read straight
    // from disk must not sneak into a harness launch. See normalizeActivation in the
    // registry.
    const always = eligible.filter(
      ({ utility }) =>
        utility.activation === 'always' && utility.kind !== 'mcp' && utility.kind !== 'skill'
    )
    // A design session was opened by the user, so the design capability is active
    // from the first token: the playbook travels with the turn and the preview
    // operation is callable at once. Its instructions are resolved from live
    // settings here for the same reason activation resolves them, because the
    // seeded copy cannot know which CDN origins the user has approved.
    if (request.designSession && request.designSession !== 'off') {
      const design = eligible.find(({ utility }) => utility.id === APP_DESIGN_UTILITY_ID)
      if (design && !always.some(({ utility }) => utility.id === APP_DESIGN_UTILITY_ID)) {
        const instructions = await this.host.units['orchestration'].timed(
          request,
          'designPlaybook',
          this.host.units['executors'].designPlaybook(request.threadId)
        )
        always.push({
          binding: design.binding,
          utility: { ...design.utility, kind: 'skill', config: { instructions } }
        })
      }
    }
    // A video session works the same way: the user opened it, so the edit pass
    // travels with the turn and both operations are callable from the first
    // token. Its craft notes are a constant, but the paragraph about the models
    // the user staffed is resolved from live settings, because the same
    // staff a composition and a design.
    if (request.videoSession && request.videoSession !== 'off') {
      const video = eligible.find(({ utility }) => utility.id === APP_VIDEO_UTILITY_ID)
      if (video && !always.some(({ utility }) => utility.id === APP_VIDEO_UTILITY_ID)) {
        const instructions = await this.host.units['orchestration'].timed(
          request,
          'videoPlaybook',
          this.host.units['executors'].videoPlaybook(request.threadId)
        )
        always.push({
          binding: video.binding,
          utility: {
            ...video.utility,
            kind: 'skill',
            config: { instructions }
          }
        })
      }
    }
    const hasOnDemand = eligible.some(({ utility }) => utility.activation === 'on_demand')
    // The app-owned scope utility is advertised as a one-line pointer, never as
    // a schema: whether it is offered at all is the registry's call, so
    // disabling it in Utilities removes the pointer too.
    const hasScopeCapability = eligible.some(({ utility }) => utility.id === APP_SCOPE_UTILITY_ID)
    // The Android device skill is advertised the same way, as a pointer rather
    // than a schema. It is knowledge an agent applies with its own shell, so the
    // only thing a turn needs from the app is to know the playbook exists.
    const hasAdbCapability = eligible.some(({ utility }) => utility.id === APP_ADB_UTILITY_ID)
    // The design capability is advertised the same way: the app wants an agent
    // that is about to design an interface to know the guidance and the preview
    // exist, without carrying the design pass in every turn's context.
    const hasDesignCapability = eligible.some(({ utility }) => utility.id === APP_DESIGN_UTILITY_ID)
    // The video capability is advertised the same way. Its playbook is heavier
    // than a pointer would be and belongs to a session, so a turn that is not
    // making a video learns it exists without carrying the edit pass.
    const hasVideoCapability = eligible.some(({ utility }) => utility.id === APP_VIDEO_UTILITY_ID)
    const gatewayTools = GATEWAY_TOOLS.filter(({ name }) => {
      // Installing is a state change, so it stays behind the explicit setup grant.
      if (name === UTILITY_MANAGE_TOOL_NAME) return request.allowManagement === true
      // Reading the app's own evidence trail is not a state change, and it is an
      // app capability rather than a utility operation: an agent asked to look
      // into a reported problem must be able to read the thread and the log
      // itself, instead of sending the user back to re-send the same message
      // with @cio-utility.
      if (name === UTILITY_DIAGNOSTICS_TOOL_NAME) return true
      // Process lifecycle belongs to whoever started the process. A shell kill
      // cannot prove it started its target, so it is refused in every form and
      // the app owns the stop instead: an agent that started a dev server or a
      // probe instance must be able to list it and end it on every turn.
      if (PROCESS_TOOL_NAMES.has(name)) return true
      // A ruled env value never sits in an agent's shell, so the app running the
      // command that needs it is the only way such a command can run at all.
      if (name === ENV_RUN_TOOL_NAME) return true
      // Asking the user structured questions is an app capability rather than a
      // utility operation: it renders the full card with rich options and
      // visuals, so it is offered on every turn that carries the gateway.
      if (name === ASK_USER_TOOL_NAME) return true
      // Proposing persistent memory is a model-owned turn capability: the agent
      // proposes the moment the user states something lasting and the app queues
      // the approval card separately, so it is offered on every gateway turn.
      if (name === PROPOSE_MEMORY_TOOL_NAME) return true
      if (name === GET_MEMORIES_TOOL_NAME) return true
      // Asking for a secret is an app capability rather than a utility
      // operation, and it never needs a secret to be installed: it is offered on
      // every turn that carries the gateway at all, plus every explicit setup
      // turn, where the capability being installed is what needs the value.
      if (name === ASK_SECRET_TOOL_NAME) return hasOnDemand || request.allowManagement === true
      // Proposing a capability is likewise an app capability, not a utility
      // operation: an agent that finds something the task needs but the user
      // does not have must be able to offer it instead of dead-ending on a
      // harness-native suggestion the app cannot render.
      if (name === UTILITY_SUGGEST_TOOL_NAME) return hasOnDemand || request.allowManagement === true
      // The workstation tools start real work on a machine. They are offered on
      // every turn that carries the gateway at all, like the pawn and process
      // tools: starting work is the point of the gateway, and what a dispatched
      // thread may then do is gated on that thread's own permission level.
      if (isOrchestrationTool(name)) {
        return true
      }
      // Don's own tools are granted only on Don's thread. Delegating work and
      // recording what the user is called are the orchestrator's job, so no other
      // assistant, chat or worker is ever offered them. The one exception is
      // speaking into the group chat a delegated run was started from: that tool
      // belongs to the assistant doing the work, which is why it is granted by
      // the turn's group membership instead.
      if (isDonTool(name)) {
        if (name === GROUP_CHAT_REPLY_TOOL_NAME) return request.groupChatTurn === true
        return request.donTurn === true
      }
      // The engineering artifact tools are granted by the turn's own flag: they
      // create a real Brainstorm, PRD, spec or Assignment for the thread, so a
      // chat, an assistant task and a worker thread are offered none of them.
      if (isEngineeringTool(name)) {
        return request.artifactTools === true
      }
      // A pawn agent is how any agent keeps work out of its own context: the
      // tool spawns a thread that answers only to the caller, so it is offered
      // on every turn that carries the gateway at all, the same way asking for
      // a secret or reporting a problem is.
      if (isPawnTool(name)) {
        return true
      }
      // The app-control tools let a turn drive the app itself, and they are
      // offered on every turn too. What a call may change is the per-channel
      // permission gate's business, not the tool list's.
      if (isAppControlTool(name)) {
        return true
      }
      return (
        hasOnDemand ||
        isUnrestrictedLevel(request.permissionLevel) ||
        request.artifactTools === true ||
        request.allowManagement === true ||
        (request.orchestrationSession !== undefined && request.orchestrationSession !== 'off')
      )
    })
    if (gatewayTools.length === 0) {
      return {
        id,
        resolvedUtilities: always,
        instructions: '',
        directInstructions: '',
        directEndpoint: null,
        managementEnabled: false,
        cleanup: async () => undefined
      }
    }
    const state: TurnState = {
      grantedTools: gatewayTools,
      id,
      request,
      eligible: new Map(eligible.map((entry) => [entry.utility.id, entry])),
      activated: new Map(always.map((entry) => [entry.utility.id, entry])),
      clients: new Map(),
      clientSignatures: new Map(),
      connecting: new Map(),
      attributionSequence: 0,
      searched: false,
      cuaSessionIds: new Map(),
      cuaViews: new Map(),
      managedUtilities: [],
      diagnostics: null,
      projectSearchTerms: null,
      bank: new Map(),
      eligibilityRefreshedAt: Date.now()
    }
    // Surface the thread's durable utilities bank so later turns can go
    // straight to usage: only banked utilities that are still eligible this
    // turn are advertised (the rest would fail the eligibility gate anyway).
    const bankEntries = await this.host.units['orchestration'].timed(
      request,
      'threadBank',
      this.host.units['orchestration'].loadThreadBank(request.threadId)
    )
    for (const entry of bankEntries) {
      if (state.eligible.has(entry.id)) state.bank.set(entry.id, entry)
    }
    const bridgeUrl = await this.host.units['orchestration'].timed(
      request,
      'gatewayServer',
      this.host.units['gateway-endpoints'].ensureGatewayServer()
    )
    const token = randomBytes(32).toString('hex')
    const scriptPath = `${BRIDGE_SCRIPT_PATH}.${id}.mjs`
    await this.host.units['orchestration'].timed(
      request,
      'gatewayScript',
      this.host.storage.writeRaw(
        scriptPath,
        buildUtilityGatewayScript(initialGatewayTools(gatewayTools))
      )
    )
    // The env launcher a harness hook rewrites a ruled command into. It carries the
    // same turn token the gateway script does and is removed with it.
    await this.host.storage.writeRaw(
      envLauncherScriptPath(id),
      agentEnvLauncherScript(bridgeUrl, token)
    )
    this.host.turns.set(id, { state, scriptPath, token })
    this.host.turnIdsByToken.set(token, id)
    // The same token is published to a stable per-session file as well, because
    // a harness can keep one gateway server alive past the turn that spawned it
    // (a pinned OpenCode turn server, an ACP session's MCP servers they launched
    // once). That server re-reads the file on every call, so a later turn's
    // gateway   a steer's, or the turn a harness begins by itself   reaches a
    // server whose environment is frozen at its launch.
    const tokenFilePath = request.sessionId
      ? await this.publishTokenFile(request.sessionId, token)
      : undefined
    // The token file heals a server that outlived its turn. The endpoint file
    // heals the other half: a listener the app rebound to a new loopback port,
    // and the deadline the app actually runs, so no transport gives up on a
    // card the app is still showing.
    const endpointFilePath = request.sessionId
      ? await this.publishEndpointFile(request.sessionId, {
          url: bridgeUrl,
          token,
          timeoutMs: gatewayHarnessTimeoutMs(
            (await this.host.storage.getConfig()).questionTimeoutMs
          )
        })
      : undefined

    const gateway = gatewayUtility(
      request,
      this.host.storage.resolve(scriptPath),
      bridgeUrl,
      token,
      tokenFilePath,
      endpointFilePath
    )
    // One batching contract, worded for the tool surface this harness actually
    // has: naming code mode to a harness without a script runner is a rule the
    // model cannot follow, and every per-item call it then makes re-reads the
    // whole conversation.
    const codeMode = request.nativeCapabilities.includes('codeMode')
    const toolInstructions = [
      GATEWAY_DISCOVERY_INSTRUCTION,
      gatewayBatchingInstruction(codeMode),
      gatewayPerItemInstruction(codeMode),
      `App-managed utilities are available as first-class tools in this session: call ${UTILITY_SEARCH_TOOL_NAME} to search, ${UTILITY_ACTIVATE_TOOL_NAME} to activate, and ${UTILITY_INVOKE_TOOL_NAME} to invoke. The tools hold the turn-scoped gateway credentials internally   never call the gateway through the shell, and never print or persist tokens.`,
      `Values from a project env file that carries an inject rule are never in your own shell. When a command needs them and fails for lack of them, run it with ${ENV_RUN_TOOL_NAME} through cio:gateway: the app runs it with those values and returns its output with each value redacted.`,
      `When you need clarification or must present choices, prefer ${ASK_USER_TOOL_NAME} over harness-native question tools whenever it is available. If it is exposed directly, call it directly; otherwise call it through cio:gateway: ${UTILITY_INVOKE_TOOL_NAME} with utility_id "cio:gateway", operation "call", and input {"tool":"${ASK_USER_TOOL_NAME}","arguments":{"questions":[...]}}. It renders the app's full question card with rich option descriptions, copyable instructions and visual direction samples. For a visual choice (a logo, layout, style, look, flow or screen), create a concrete visual sample for each option and attach it to that option's \`visual\` field (html, svg, image or mermaid); put a picture on an option, never on the question itself. Use your native question tool only when the app question tool is unavailable.`,
      `Before proposing a lasting memory, call ${GET_MEMORIES_TOOL_NAME} to check for an existing similar memory. If one exists, do not duplicate it; if its priority is lower than this thread needs, call ${PROPOSE_MEMORY_TOOL_NAME} with the existing memory’s exact content and the higher priority to raise it. When the user states a lasting preference, rule, identity fact, or standing instruction that should govern future turns, call ${PROPOSE_MEMORY_TOOL_NAME} during this turn before you finish. The app queues the proposal for user approval; never write memory files yourself or wait until the turn ends to propose it. Do not propose one-off task requests, repeated requests for the same deliverable, or frustration with no lasting rule.`,
      `Never ask the user to paste a secret into chat. When you need one (an API key, token, or password), call ${ASK_SECRET_TOOL_NAME} with one entry per secret and a short title; you receive the environment variable name   and, for a value you interpolate in a shell command, a 0600 secret_path you read with \`"$(cat secret_path)"\`   never the value itself.`,
      'A project env file line written as `NAME=cio://<ref>` is a value the app already exports into your shell as `$NAME`: reference `$NAME` in the command that needs it, never resolve, print or ask for it again.',
      `When a needed capability is missing, check first whether your own tools already cover the work: text, code, SVG and HTML are yours to author, and a missing generator is not a missing capability when the request is vector or written work. That covers documents and assets only: an interface, a screen, a prototype or a set of design variations is not one of them and is never hand-written here, it is designed in the app's design session. Only what you genuinely cannot produce yourself earns an installation card: load ${UTILITY_SUGGEST_TOOL_NAME} through cio:gateway and offer it. Claim it is connected only after accepted. Keep credentials out of bundles and collect them with ${ASK_SECRET_TOOL_NAME}.`,
      `Read-only app diagnostics are available with ${UTILITY_DIAGNOSTICS_TOOL_NAME} (lookup_thread, search_threads, list_groups, read_messages, read_log, list_schema, query_sql). When the user reports a problem with the app, a thread, an assistant, or a log line, look the evidence up yourself with it instead of asking them to re-send the request with a tag: it reads threads across projects, mirrored conversation pages, log tails, the app schema, and read-only SELECTs, and it never writes, deletes, or reconfigures anything.`,
      ...(gatewayTools.some(({ name }) => isPawnTool(name))
        ? [
            `A pawn agent (${PAWN_AGENT_TOOL_NAME}) is an independent worker thread that answers only to you: it is how you do real work without spending your own context. Spawn one for a long implementation, a broad refactor, independent verification, or research that would otherwise flood this conversation, and give it the complete task, the files it owns, and how to check its own work. With nothing named it inherits you exactly   your harness, your account, your model, your Oven   at the lowest thinking level and the app default permission tier, and it does not commit: when creating these types of agents, they are not to commit, you are the one to validate and commit their work; but do not get it twisted, you are to commit your work every time you make a change, unless otherwise asked not to. Read its report, inspect the files it touched, and commit them yourself: commit only the paths it reported, by name, and never with git add -A or git commit -a. Name harnessId, providerId and modelId to run it on another harness, accountId to use another account of the same harness, ovenId to run it on another machine, and permissionLevel to let it run unsupervised when the user said so: when you name a harness, provider or model without an accountId, the pawn runs on the account the app marks as default for that harness, even when the harness has multiple accounts, so use that default unless the user specified another account rather than picking one yourself. A pawn is a real thread, so a worker on another harness or another Oven is simply a thread opened there, and its report reaches you the same way. Prefer ${CIO_SPAWN_AGENT_TOOL_NAME} when the work needs the same harness and the same account and fits inside its four-worker cap, because that worker stays nested in this harness; reach for a pawn when you need another harness, another account, another Oven, or more runs in flight than the cap allows. Pawns run in batches: four working at a time on one account is the recommended batch and not a cap, so a larger plan spawns its first four, reads their reports, and then starts the next four. Use accountId only when the user specified another account, otherwise keep the default account. You keep directing it: when the user corrects or redirects a pawn's work, call the tool again with that pawn's pawn_id and their instruction, and it reaches the work in progress instead of starting over. Do not spawn a second pawn to change direction.`
          ]
        : []),
      ...(gatewayTools.some(({ name }) => isEngineeringTool(name))
        ? [
            `Brainstorm, PRD, Spec, Assignment and Achievement are artifact tools you turn on yourself: discover the matching cio_create_* schema through cio:gateway and invoke it in the same turn the user explicitly asks for that artifact by name. Brainstorm or "explore this idea" -> cio_create_brainstorm; product requirements or PRD -> cio_create_prd; spec or specification -> cio_create_spec; split this into tasks or assign workers/agents -> cio_create_assignment; "use a swarm" -> cio_create_assignment with implement: true, which creates the Assignment, signs it off and continues implementing it without asking the worker-preference or draft-preview question; "keep going until it works" or "do this until the goal is reached" -> cio_create_achievement. A plan is not a spec: when the user asks for a plan, a checklist, an approach or the steps, write that plan yourself in prose or a markdown file and do the work. Never convert a plan request into a stage, never pick a stage because the work is large or multi-step, and never ask the user to enable a stage they did not name. Ask once whether they want independently promptable Assignment workers or inline sub-agents when that preference is unknown.`
          ]
        : []),
      ...(hasScopeCapability
        ? [
            `The app-owned worktree capability is not exposed directly. Only when the user explicitly requests a separate worktree, search with ${UTILITY_SEARCH_TOOL_NAME} (query "${SCOPE_CAPABILITY_SEARCH_QUERY}"), activate the result and invoke it. Never create one on your own or run raw git worktree add.`
          ]
        : []),
      ...(hasAdbCapability
        ? [
            `Before probing an Android device or emulator, search with ${UTILITY_SEARCH_TOOL_NAME} (query "${ADB_CAPABILITY_SEARCH_QUERY}") and activate the device playbook. Follow project Android guidance first; use this playbook for gaps. Re-list lost docs with ${UTILITY_DOCS_TOOL_NAME}.`
          ]
        : []),
      ...(eligible.some(({ utility }) => utility.id === APP_CITE_UTILITY_ID)
        ? [
            `This is a rule, not a judgment call: when this turn produced work the user will open again outside your answer (a report, a document, findings, an analysis, a folder of scripts, generated assets), activate ${APP_CITE_UTILITY_ID} and call cite_report once, with every path in the same paths array (up to ${CITE_ENTRY_LIMIT}), before your final message. Never call it once per report: a list of reports is one call, not one call each. Reciting that work inline in place of citing it, or naming where the file lives, is not an alternative: the app shows one card per cited entry under your answer, with its name, when it was last modified and one open action, so never print the paths or describe the cards yourself. A folder stands for itself; do not list its children as well. Citing is one local call the app answers itself, with no fee attached, so its cost is never a reason to skip it.`
          ]
        : []),
      ...(eligible.some(({ utility }) => utility.id === APP_ARTIFACT_UTILITY_ID)
        ? [
            `For requested inline artifacts, activate ${APP_ARTIFACT_UTILITY_ID} before producing output: it renders images, audio, HTML and SVG, and it delivers a video the video capability exported. It never makes a video itself, so a video request goes to ${APP_VIDEO_UTILITY_ID} first and is rendered here afterwards. Ordinary design or video work uses its task-specific capability.`
          ]
        : []),
      ...(eligible.some(({ utility }) => utility.id === APP_BROWSER_UTILITY_ID)
        ? [
            `Use the in-app browser (${APP_BROWSER_UTILITY_ID}) wherever a step needs a page, starting the moment it does: reproducing a reported bug, checking a layout, reading a console error, walking a flow before you change it, and inspecting an authored or changed renderable page at its served URL before you report completion. Activate with ${UTILITY_ACTIVATE_TOOL_NAME}; inspect screenshot, viewport, snapshot and console in background. Never reach a page through a browser of your own: no chrome, chrome-headless-shell, Playwright, Puppeteer or WebKit binary, no CDP script, no --headless flag, no remote debugging port, and no dev server started only to feed one. The page this conversation's thread browser is on is readable in whatever box the user put it: pass page "user" when they refer to the page they are looking at (it stays on the tab it resolved for you), page "strip" for whatever that browser shows right now, and page "agent" for a page you opened. Drive a multi-step browser flow (open, navigate, click, type, snapshot, screenshot) through code mode in one model request instead of one invocation per step: every separate browser call is its own model step, and its result stays in context for the rest of the turn. Never substitute your own browser, headless Chromium, Playwright, Puppeteer or curl.`,
            `A live conversation you open or join in a browser page is yours to carry to an outcome: a business's support or billing chat, a sales or hosting desk, a queue with a bot, or another agent in a chat window. You speak for the user there, so send the message, then poll for the answer with ${UTILITY_INVOKE_TOOL_NAME} on ${APP_BROWSER_UTILITY_ID} (wait with changed, then snapshot) in bounded cycles for as long as it takes, answer every follow-up yourself from what the user already told you, and keep pressing for the fix rather than for activity. A slow human, a queued ticket or a minute of silence is normal and never a reason to end the turn, and asking the user to watch the tab and ping you when a reply arrives hands your work back to them. End that turn only with the outcome, or with the one thing only the user can supply, which you ask for and then use.`
          ]
        : []),
      ...(eligible.some(({ utility }) => utility.id === APP_FOLLOW_UP_UTILITY_ID)
        ? [
            `When the next step is blocked until another party's clock reaches a time, such as a support desk that is closed until morning, a ticket answered by email, a promised callback, a refund or review window, or a deployment that finishes tonight, turn that into a decision instead of leaving the wait with the user. Say plainly when they reopen, propose the exact time you would pick the work up, and ask whether they want that. Once they agree, activate ${APP_FOLLOW_UP_UTILITY_ID} and call schedule_followup with the agreed time and a self-contained instruction naming the counterparty, the reference, the page to poll and what counts as resolved: the app wakes this same thread then, with its browser pages still open, and the turn that runs cannot see this conversation. Never schedule one the user has not agreed to, never claim a reminder is set without calling the capability, and never tell the user to remember to come back themselves. Cancel it if the answer arrives first.`
          ]
        : []),
      ...(hasDesignCapability
        ? [
            `Interface design is a session, not a file. When the user asks to design, redesign, mock up, prototype, explore or show variations of an interface, a screen, a panel, a header, a page, a dashboard or a site, search with ${UTILITY_SEARCH_TOOL_NAME} (query "${DESIGN_CAPABILITY_SEARCH_QUERY}") and activate ${APP_DESIGN_UTILITY_ID} before writing any markup. Activating it is what opens the thread's design session: it serves the folder, lists the work on the board and docks the panel the user is watching, so markup you write with your own write tool instead leaves the user with a design they will not find and a panel that never opens. Its playbook owns folders, screens, preview, checkpoints, delegation and media generation. Inspect its preview in ${APP_BROWSER_UTILITY_ID}. Follow project design language first.`
          ]
        : []),
      ...(hasVideoCapability
        ? [
            `Video work is a session, not a file: before writing a composition, search with ${UTILITY_SEARCH_TOOL_NAME} (query "${VIDEO_CAPABILITY_SEARCH_QUERY}") and activate ${APP_VIDEO_UTILITY_ID}. It is the only capability that makes a video, so a request for a video, a walkthrough of the work you did or a recap to watch is a call to it, never a page, a screenshot sequence or prose of your own. Activating it is what opens the thread's video session, serves the folder, lists the composition on the board and docks the panel the user is watching. Its playbook covers composition, preview, checkpoints and frame capture, and it opens with the one decision to make first: a film the user will keep and iterate on is an editable composition, while a throwaway walkthrough of finished work is built in scratch, exported once and delivered inline through ${APP_ARTIFACT_UTILITY_ID}. It needs nothing installed to make that film, and anything extra it genuinely needs is the user's to approve, so name it and keep building. Inspect every changed frame and use ${APP_BROWSER_UTILITY_ID} for motion. Follow project motion guidance first.`
          ]
        : []),
      ...(hasOnDemand
        ? [
            "A utility you activate is registered in this thread's utilities bank for the whole thread lifecycle: in later turns you can invoke it directly with " +
              UTILITY_INVOKE_TOOL_NAME +
              ' and its id, no re-activation needed. If context compaction dropped its capability docs, re-list them with ' +
              UTILITY_DOCS_TOOL_NAME +
              ' (accepts only the utility id). MCP clients are reconnected per turn as needed, so direct reuse costs nothing until you actually invoke.',
            'A result larger than the character budget (15000 by default) arrives as page 1 of N, behind a header naming the tool, the page and how many there are, the charSize in force, the characters returned, the characters left and a pageRef. Read the rest with {page, pageRef} on the same tool: that reads what the app already holds rather than running the tool again, so a page never repeats a mutation, and the reference keeps working in later turns of this thread. When you need the whole payload at once, pass charSize (up to 200000) on the call itself instead of paging.',
            ...(state.bank.size > 0
              ? [
                  `Thread utilities bank (registered in earlier turns; invoke directly with ${UTILITY_INVOKE_TOOL_NAME}): ${[
                    ...state.bank.values()
                  ]
                    .map(
                      (entry) => `${entry.id} (${entry.kind}) ${entry.name} — ${entry.description}`
                    )
                    .join('; ')}`
                ]
              : []),
            'A search result reports an explicit `notFound` boolean and may return project-aware candidates (`matchType: "candidates"`) to evaluate semantically. Before concluding that any capability (MCP, skill, tool, utility) is unavailable or does not exist, call ' +
              UTILITY_SEARCH_TOOL_NAME +
              ' first; only conclude unavailability when the result reports notFound:true. Never treat "the tools are not exposed in this session" as proof of absence. If you already know an eligible utility id, activate it directly without searching first.',
            ...(imageDescriptorEligible
              ? [
                  'Describe images: search for the image descriptor utility, activate its id, then invoke it with operation "describe" and input {"images":[{"id":"image-1","source":"path-or-url","type":"path"}]}.'
                ]
              : [])
          ]
        : []),
      ...(request.allowManagement
        ? [
            `Explicit utility setup is enabled. Discover ${UTILITY_MANAGE_TOOL_NAME} through cio:gateway; install secret-free definitions, then collect credentials with ${ASK_SECRET_TOOL_NAME}.`
          ]
        : [])
    ].join('\n')
    await this.host.units['orchestration'].timed(
      request,
      'turnAudit',
      this.host.units['orchestration'].audit(state, 'turn.started', {
        eligibleUtilityIds: eligible.map(({ utility }) => utility.id),
        alwaysUtilityIds: always.map(({ utility }) => utility.id)
      })
    )

    let cleanupPromise: Promise<void> | null = null
    const cleanup = async (): Promise<void> => {
      cleanupPromise ??= this.cleanupTurn(id)
      await cleanupPromise
    }
    // A turn that runs its harness somewhere else reaches the gateway through
    // that machine's own listener, because this app's loopback means nothing
    // there. The endpoint is decided here, where the turn's token and grants
    // exist, and the machine's side registers exactly those grants.
    const sharedEndpoint = await this.host.units['orchestration'].timed(
      request,
      'gatewayEndpoint',
      request.resolveGatewayEndpoint
        ? request.resolveGatewayEndpoint({
            turnId: state.id,
            token,
            grants: gatewayTools.map(({ name }) => name),
            appBaseUrl: bridgeUrl,
            utilities: await this.host.units['oven-utilities'].snapshot(state)
          })
        : Promise.resolve(null)
    )
    if (sharedEndpoint?.close) state.closeGatewayEndpoint = sharedEndpoint.close
    return {
      id,
      resolvedUtilities: [...always, gateway],
      instructions: toolInstructions,
      directInstructions: toolInstructions,
      directEndpoint: {
        url: sharedEndpoint?.url ?? bridgeUrl,
        token,
        toolNames: initialGatewayTools(gatewayTools).map(({ name }) => name),
        timeoutMs: gatewayHarnessTimeoutMs((await this.host.storage.getConfig()).questionTimeoutMs)
      },
      managementEnabled: request.allowManagement === true,
      cleanup
    }
  }

  /**
   * Publish one turn's token where a gateway server that outlives the turn
   * re-reads it, and answer the absolute path for the harness to pass on.
   */
  private async publishTokenFile(sessionId: string, token: string): Promise<string> {
    const key = gatewayTokenFilePath(sessionId)
    await this.host.storage.writeRaw(key, token)
    return this.host.storage.resolve(key)
  }

  /**
   * Publish the live endpoint beside the token, in the same shape every other
   * transport reads, and answer the absolute path for the harness to pass on.
   *
   * Rewritten on every turn with the URL the app is listening on right now, so a
   * bridge spawned by a previous app instance   or by the turn before a steer
   * followed this one   calls the live listener instead of a closed port, and
   * waits as long as the app's own card deadline allows instead of an implicit
   * transport timeout it never published.
   */
  private async publishEndpointFile(
    sessionId: string,
    endpoint: UtilityGatewayEndpoint
  ): Promise<string> {
    const key = gatewayEndpointFilePath(sessionId)
    await this.host.storage.writeRaw(key, JSON.stringify(endpoint))
    return this.host.storage.resolve(key)
  }

  async cleanupTurn(id: string): Promise<void> {
    const turn = this.host.turns.get(id)
    if (!turn) return
    this.host.turns.delete(id)
    this.host.turnIdsByToken.delete(turn.token)
    // Before the clients go: an Oven's relay and its host hold the turn's
    // capability, and a turn that is never retired keeps answering there.
    try {
      turn.state.closeGatewayEndpoint?.()
    } catch (error) {
      Logger.dev('Could not close the turn gateway endpoint:', error)
    }
    await this.endComputerUseSessions(turn.state)
    await Promise.allSettled([...turn.state.clients.values()].map((client) => client.close()))
    // Last, so the claim covers the clients it was taken for: an unrestricted
    // daemon is stopped here once nothing needs it any more.
    await this.host.cuaBridge.releaseDaemonClaim(turn.state.id)
    await this.host.storage.remove(turn.scriptPath)
    await this.host.storage.remove(envLauncherScriptPath(id)).catch(() => undefined)
    // The token file stays: it is keyed by the session and rewritten by the next
    // turn, which is how a gateway server the harness keeps alive across turns
    // finds the live token. It holds a token this turn already retired.
    await this.host.units['orchestration'].audit(turn.state, 'turn.cleaned', {
      activatedUtilityIds: [...turn.state.activated.keys()]
    })
  }

  /** Establish a visible, never-idle-hidden cursor for one Cua turn. */
  async prepareComputerUseSession(
    state: TurnState,
    utilityId: string,
    client: McpClient
  ): Promise<void> {
    const sessionId = buildCuaSessionId(state.request.threadTitle, state.id)
    try {
      const result: unknown = await client.callTool('start_session', { session: sessionId })
      if (
        result &&
        typeof result === 'object' &&
        (result as Record<string, unknown>)['isError'] === true
      ) {
        throw new Error('The driver refused the managed computer-use session.')
      }
    } catch (error) {
      Logger.dev('Cua cursor session could not be started:', error)
      throw new Error(
        'The managed computer-use session could not be started. No action was executed.',
        {
          cause: error
        }
      )
    }
    state.cuaSessionIds.set(utilityId, sessionId)
    try {
      await client.callTool('set_agent_cursor_enabled', { session: sessionId, enabled: true })
    } catch (error) {
      Logger.dev('Cua agent cursor could not be enabled:', error)
    }
    try {
      await client.callTool('set_agent_cursor_motion', {
        session: sessionId,
        idle_hide_ms: 0
      })
    } catch (error) {
      Logger.dev('Cua agent cursor motion could not be configured:', error)
    }
  }

  async endComputerUseSessions(state: TurnState): Promise<void> {
    await Promise.allSettled(
      [...state.cuaSessionIds.entries()].map(async ([utilityId, sessionId]) => {
        const client = state.clients.get(utilityId)
        if (!client) return
        await client.callTool('end_session', { session: sessionId }).catch(() => undefined)
      })
    )
    state.cuaSessionIds.clear()
  }
}
