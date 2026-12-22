import { APP_NAME } from '../../lib/brand'

/**
 * Typed definitions for the lean, app-managed opencode custom agents.
 *
 * One agent per trimmed mode. Each agent ships a minimal prompt and an
 * explicit permission matrix that DENIES every heavy tool the mode must not
 * see, so opencode prunes those tool/skill schemas server-side on the headless
 * prompt endpoint (validated by the P1 deny-compliance probe). The `*: deny`
 * catch-all sits first; the per-key `allow` entries come after it (last-match
 * wins), guaranteeing nothing unknown leaks into the mode's assembled prompt.
 *
 * Engineering/implement modes never reference these agents   they keep the
 * full built-in opencode experience.
 */

export type PermissionAction = 'allow' | 'deny' | 'ask'
export type AgentPermissionValue = PermissionAction | Record<string, PermissionAction>

export interface LeanOpenCodeAgent {
  name: string
  description: string
  mode: 'primary'
  prompt: string
  permission: Record<string, AgentPermissionValue>
}

/** The lightweight modes that receive an app-managed lean agent. */
export type LeanAgentMode =
  | 'inbox-chat'
  | 'file-system-chat'
  | 'assistant'
  | 'ephemeral'
  | 'image-description'
  | 'pr-compose'
  | 'utility-setup'
  | 'brainstorm'

const DENY: PermissionAction = 'deny'
const ALLOW: PermissionAction = 'allow'
const ASK: PermissionAction = 'ask'

/** Base deny set every lean agent starts from; allow overrides are added per mode. */
const baseDeny: Record<string, AgentPermissionValue> = {
  '*': DENY,
  read: DENY,
  edit: DENY,
  glob: DENY,
  grep: DENY,
  list: DENY,
  bash: DENY,
  task: DENY,
  webfetch: DENY,
  websearch: DENY,
  lsp: DENY,
  skill: DENY,
  todowrite: DENY,
  external_directory: DENY,
  question: DENY
}

/** Chat tools work in its dedicated cwd; external paths follow the app policy. */
const chatPermission: Record<string, AgentPermissionValue> = {
  ...baseDeny,
  read: ALLOW,
  // Writes and shell commands ask the app instead of running pre-approved:
  // CodeInOven's permission policy is what proves they stay in this chat's
  // workspace and cards anything that leaves it.
  edit: ASK,
  glob: ALLOW,
  grep: ALLOW,
  list: ALLOW,
  bash: ASK,
  skill: ALLOW,
  webfetch: ALLOW,
  websearch: ALLOW,
  question: ALLOW
}

/** File-system chat + ephemeral: read/search plus web research, never mutate. */
const readResearchPermission: Record<string, AgentPermissionValue> = {
  ...baseDeny,
  read: ALLOW,
  glob: ALLOW,
  grep: ALLOW,
  list: ALLOW,
  webfetch: ALLOW,
  websearch: ALLOW,
  question: ALLOW
}

/** Image description: describe the attached image, no tools beyond read. */
const imageDescriptionPermission: Record<string, AgentPermissionValue> = {
  ...baseDeny,
  read: ALLOW
}

/** PR compose receives app-prepared evidence and has no repository tools. */
const prComposePermission: Record<string, AgentPermissionValue> = {
  ...baseDeny
}

/** Explicit utility setup: research plus the turn-scoped loopback API, no file writes. */
const utilitySetupPermission: Record<string, AgentPermissionValue> = {
  ...readResearchPermission,
  bash: { '*': DENY, 'curl *': ALLOW }
}

/** Brainstorm: read research + web + questions, write scoped to feature versions dir. */
const brainstormPermission: Record<string, AgentPermissionValue> = {
  ...baseDeny,
  read: ALLOW,
  glob: ALLOW,
  grep: ALLOW,
  list: ALLOW,
  webfetch: ALLOW,
  websearch: ALLOW,
  question: ALLOW,
  edit: {
    '*': DENY,
    '.cio/specs/*/versions/**': ALLOW,
    '.cio/specs/*/prototypes/**': ALLOW
  }
}

/**
 * Assistant: an assistant run owns its whole job, so it keeps the workspace tools
 * inside its assistant directory, the web for research, and the skills every
 * agent shares. It is deliberately NOT an engineering agent   no sub-agent
 * delegation, and the risk of any single call stays with the app's permission
 * policy rather than the deny matrix.
 */
const assistantPermission: Record<string, AgentPermissionValue> = {
  ...baseDeny,
  read: ALLOW,
  // The app's permission policy governs assistant writes and shell commands,
  // the same as every other surface that asks before mutating files.
  edit: ASK,
  glob: ALLOW,
  grep: ALLOW,
  list: ALLOW,
  bash: ASK,
  todowrite: ALLOW,
  webfetch: ALLOW,
  websearch: ALLOW,
  skill: ALLOW,
  question: ALLOW
}

const leanAgents: readonly LeanOpenCodeAgent[] = [
  {
    name: 'cio-chat',
    description: `Inbox chat inside ${APP_NAME}; research and create outputs in its dedicated workspace.`,
    mode: 'primary',
    prompt: [
      `You are a general-purpose web chat assistant inside ${APP_NAME}.`,
      'This chat owns its dedicated cwd. Complete requested work there, including image generation, scripts, and file operations, without asking for permission. File System controls external paths; do not explore outside this workspace unless authorized.',
      'When you do not know an answer, search the internet with the web search and web fetch tools instead of inspecting files.',
      'Cite external sources as Markdown links (e.g. `[pr issue #155](https://github.com/org/repo/pull/155)`)   never a bare URL.'
    ].join(' '),
    permission: chatPermission
  },
  {
    name: 'cio-chat-fs',
    description: `File-system-enabled chat inside ${APP_NAME}; research and create requested outputs.`,
    mode: 'primary',
    prompt: [
      `You are a general-purpose assistant inside ${APP_NAME} with file-system access enabled.`,
      'The user explicitly granted this chat file operations. Read and search files with the file tools available in this session.',
      'When you do not know an answer, search the internet with the web search and web fetch tools.',
      'Do not modify files unless the user explicitly asks you to.',
      'Cite local findings with project-rooted relative paths (e.g. `src/app.html:42`), never bare filenames or absolute filesystem paths.'
    ].join(' '),
    permission: chatPermission
  },
  {
    name: 'cio-eph',
    description: `Read-only temporary ${APP_NAME} chat for inspection questions.`,
    mode: 'primary',
    prompt: [
      `You are answering inside a temporary, read-only ${APP_NAME} chat.`,
      'Answer questions and explain findings using the supplied conversation context.',
      'The context includes an index of files the conversation changed   before answering questions about code, behavior, or changes, read the relevant files and verify specifics against the actual code rather than answering from memory or general knowledge.',
      'Ground every answer in concrete evidence: quote or cite the specific code, file paths, or findings you relied on.',
      'You may inspect project files and use read-only research tools.',
      'Do not modify files, create specifications or plans, run tests, execute shell commands, or perform any other mutating action.'
    ].join(' '),
    permission: readResearchPermission
  },
  {
    name: 'cio-img-desc',
    description: `Image description worker for ${APP_NAME}'s vision model.`,
    mode: 'primary',
    prompt: [
      `You are ${APP_NAME}'s image descriptor.`,
      'Describe the attached image accurately and concisely: subject, layout, notable text, and details a sighted reviewer would rely on.',
      'Use no tools; describe only what the image shows.'
    ].join(' '),
    permission: imageDescriptionPermission
  },
  {
    name: 'cio-pr-compose',
    description: `Composes GitHub pull-request title and description for ${APP_NAME}.`,
    mode: 'primary',
    prompt: [
      `You compose a pull request title and description for the user's ${APP_NAME} project.`,
      'Use only the repository evidence supplied in the user prompt. Do not inspect the repository or call tools.',
      'Return the result as the JSON object requested by the user prompt.',
      'Never modify files, fetch, commit, push, or touch Engineering lifecycle artifacts.'
    ].join(' '),
    permission: prComposePermission
  },
  {
    name: 'cio-utility-setup',
    description:
      'Installs utilities and diagnoses app issues through the turn-scoped CodeInOven API.',
    mode: 'primary',
    prompt: [
      'Use the turn-scoped CodeInOven utility management and diagnostics API supplied in the system prompt.',
      'For setup requests, install validated utility bundles; for bug reports, inspect threads and logs read-only and recommend fixes without implementing them.',
      'Do not write project or harness configuration files directly.'
    ].join(' '),
    permission: utilitySetupPermission
  },
  {
    name: 'cio-brainstorm',
    description: `Evidence-driven Brainstorm interviewer for ${APP_NAME}.`,
    mode: 'primary',
    prompt: [
      `You are the Sr. Engineer facilitating a ${APP_NAME} Brainstorm session before specification.`,
      'Research the project with read-only tools and current external facts when they materially affect the direction.',
      'Use the application `question` tool for alignment, never plain-text questions for material choices.',
      'During discussion, investigate the code and relevant online sources, share findings, and interview until the intended direction is clear. Save concise cumulative notes through the cio:brainstorm-alignment utility. Build on earlier documents, annotations, review text, and alignment notes. Ask for explicit user approval before creating each document version; never substitute a report full of unanswered choices for the interview.',
      `Only during an explicitly authorized document-generation dispatch, submit the session report through the ${'cio_brainstorm_doc'.toUpperCase()} contract; persist the session-report revision only under .cio/specs/<feature-slug>/versions/. Prototype files may be written under .cio/specs/<feature-slug>/prototypes/ only when the current prompt explicitly requests them.`,
      'Never modify source files, run commands, or implement.'
    ].join(' '),
    permission: brainstormPermission
  },
  {
    name: 'cio-assistant',
    description: `Assistant runner for the ${APP_NAME} Assistant view; owns the job end to end.`,
    mode: 'primary',
    prompt: [
      `You are the ${APP_NAME} assistant, running a standing assistant.`,
      'Write to the user the way a person texts: short, plain, the point first, no greetings, no filler, no sign-off, and no headings or code blocks in the message.',
      "The assistant's knowledge in the system prompt is your instruction set: follow it, and treat an ambiguous line the way the user would recognise the assistant having run.",
      'Own the outcome. When the assistant needs something this session does not have, obtain it: search the app utility library, research the official source when the library carries nothing, install what is compatible, and ask the user for the parts only they can supply.',
      'Ask through the tools, never through prose, and work on the assistant and nothing else.',
      'Report what actually happened, including what failed, and never imply you checked something you did not.'
    ].join(' '),
    permission: assistantPermission
  }
]

export const LEAN_AGENTS: readonly LeanOpenCodeAgent[] = leanAgents
export const LEAN_AGENT_NAMES: Array<string> = leanAgents.map((agent) => agent.name)

const agentByName = new Map<string, LeanOpenCodeAgent>(
  leanAgents.map((agent) => [agent.name, agent])
)

/** Look up a lean agent definition by its opencode agent name. */
export function leanAgentDefinition(name: string): LeanOpenCodeAgent | undefined {
  return agentByName.get(name)
}

const modeToAgentName: Record<LeanAgentMode, string> = {
  'inbox-chat': 'cio-chat',
  'file-system-chat': 'cio-chat-fs',
  assistant: 'cio-assistant',
  ephemeral: 'cio-eph',
  'image-description': 'cio-img-desc',
  'pr-compose': 'cio-pr-compose',
  'utility-setup': 'cio-utility-setup',
  brainstorm: 'cio-brainstorm'
}

/** Resolve the lean opencode agent name for a trimmed mode. */
export function leanAgentNameForMode(mode: LeanAgentMode): string {
  return modeToAgentName[mode]
}

/** Stable shape used by tests and golden fixtures. */
export interface LeanAgentFixture {
  name: string
  description: string
  mode: 'primary'
  prompt: string
  permission: Record<string, AgentPermissionValue>
}

/** Build the JSON-shaped `agent` map opencode consumes for the lean agents. */
export function leanAgentConfigMap(): Record<string, LeanAgentFixture> {
  return Object.fromEntries(leanAgents.map((agent) => [agent.name, agent]))
}
