/**
 * Header of the generated Pi core-tools extension: imports, shared constants, permission-gate rule tables, helper functions, and the extension function opener.
 *
 * The returned text is one fragment of the generated core-tools extension
 * source; pi-core-tools-extension.ts concatenates every fragment in order so
 * the emitted module is byte-for-byte identical to the original single string.
 */
import {
  CIO_AGENT_MESSAGE_TOOL_NAME,
  CIO_AGENT_OUTPUT_TOOL_NAME,
  CIO_AGENT_STATUS_TOOL_NAME,
  CIO_SPAWN_AGENT_TOOL_NAME
} from '../../../../lib/core-tools'
import { CREATE_ASSIGNMENT_TOOL_NAME } from '../../../../lib/engineering-tools'
import { PAWN_AGENT_TOOL_NAME } from '../../../../lib/pawn-tools'
import {
  unmanagedBrowserShellReason,
  unmanagedCuaShellReason,
  unmanagedProcessKillReason
} from '../../../../lib/agent-control-policy'
import { sensitiveFileTargets } from '../../../../lib/sensitive-file-targets'
import { tempWorkspaceReferences, tempWorkspaceRefusal } from '../../../../lib/temp-workspace'
import { CIO_SENSITIVE_ACCESS_REASON_TOOL_NAME } from '../../../../lib/core-tools'
import {
  DEFAULT_BUNDLED_PI_FILE_PATTERNS,
  PERMANENT_BUNDLED_PI_FILE_PATTERNS
} from '../../../../lib/bundled-pi-file-protection'

export function piCoreToolsHeaderSource(): string {
  return `import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, readdir, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import {
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionServices,
  createBashToolDefinition,
  createPowerShellToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
  SessionManager
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const CIO_PERMISSION_MARKER = 'cio-permission:'
const CIO_QUESTION_MARKER = 'cio-question:'
const CIO_SYSTEM_PROMPT_PATH = process.env.CIO_SYSTEM_PROMPT_PATH || ''
const CIO_HISTORY_RECAP_PATH = process.env.CIO_HISTORY_RECAP_PATH || ''
const CIO_ALLOWED_TOOLS_PATH = process.env.CIO_ALLOWED_TOOLS_PATH || ''
const CIO_READ_ONLY_PATH = process.env.CIO_READ_ONLY_PATH || ''

// This path is supplied only after the driver resolves the app-bundled runtime.
// External Pi installations retain their existing permission behavior.
const CIO_SENSITIVE_FILE_POLICY_PATH = process.env.CIO_SENSITIVE_FILE_POLICY_PATH || ''
const CIO_DEFAULT_SENSITIVE_FILE_PATTERNS = ${JSON.stringify(DEFAULT_BUNDLED_PI_FILE_PATTERNS)}
const CIO_PERMANENT_SENSITIVE_FILE_PATTERNS = (() => {
  const base = ${JSON.stringify(PERMANENT_BUNDLED_PI_FILE_PATTERNS)}
  const root = (process.env.CIO_SENSITIVE_SECRET_ROOT || '').split(${JSON.stringify('\\')}).join('/')
  return root ? [root + '/**', ...base] : base
})()

const sensitiveFileTargets = ${sensitiveFileTargets.toString()}

// <cio-temp-workspace-policy>
// The OS temp directory is banned for agent work, and the ban is enforced here
// rather than left to a card: a temp path is never something to approve, it is
// work in the wrong place. Reads stay allowed so a file the user attached from
// temp still opens; writes, edits and every shell command are refused with the
// session's own scratch folder named.
const tempWorkspaceReferences = ${tempWorkspaceReferences.toString()}
const tempWorkspaceRefusal = ${tempWorkspaceRefusal.toString()}
const CIO_TEMP_READ_TOOLS = new Set(['read', 'ls', 'grep', 'find'])
const CIO_TEMP_PATH_FIELDS = [
  'path',
  'paths',
  'file_path',
  'filePath',
  'filename',
  'sourcePath',
  'destinationPath',
  'targetPath',
  'oldPath',
  'newPath',
  'directory',
  'root'
]

function tempWorkdirTexts(toolName, input) {
  if (toolName === 'bash' || toolName === 'powershell' || toolName === 'cmd') {
    return typeof input['command'] === 'string' ? [input['command']] : []
  }
  const texts = []
  for (const field of CIO_TEMP_PATH_FIELDS) {
    const value = input[field]
    if (typeof value === 'string') texts.push(value)
    else if (Array.isArray(value)) {
      for (const entry of value) if (typeof entry === 'string') texts.push(entry)
    }
  }
  return texts
}

function tempWorkdirReason(toolName, input, cwd) {
  // App-owned tools carry whatever the user or the app handed them (a requested
  // file, a blocked path recorded for a reason), so they are not agent work.
  if (typeof toolName !== 'string' || toolName.startsWith('cio_')) return undefined
  if (CIO_TEMP_READ_TOOLS.has(toolName)) return undefined
  const references = tempWorkspaceReferences(tempWorkdirTexts(toolName, input))
  if (references.length === 0) return undefined
  return tempWorkspaceRefusal(references, join(cwd, '.cio', 'tmp'))
}
// </cio-temp-workspace-policy>

// Why the run says it needs a protected file, recorded before the card asks and
// spent once when that card appears. A reason is only accepted for a path this
// session was already blocked on, so nothing can be pre-approved silently.
const sensitiveAccessJustifications = new Map()
const sensitiveAccessBlockedPaths = new Set()

function sensitiveAccessPathKey(path) {
  return String(path).replaceAll('\\\\', '/')
}

function rememberBlockedSensitivePaths(paths) {
  for (const path of paths || []) sensitiveAccessBlockedPaths.add(sensitiveAccessPathKey(path))
}

function recordSensitiveAccessReason(paths, reason) {
  const text = typeof reason === 'string' ? reason.trim().slice(0, 600) : ''
  if (!text) return { recorded: [], ignored: [], error: 'A reason is required.' }
  const recorded = []
  const ignored = []
  for (const path of paths || []) {
    const key = sensitiveAccessPathKey(path)
    if (!sensitiveAccessBlockedPaths.has(key)) {
      ignored.push(String(path))
      continue
    }
    sensitiveAccessJustifications.set(key, text)
    recorded.push(String(path))
  }
  return { recorded, ignored }
}

function takeSensitiveAccessJustification(paths) {
  const keys = []
  const reasons = []
  for (const path of paths || []) {
    const key = sensitiveAccessPathKey(path)
    const reason = sensitiveAccessJustifications.get(key)
    if (reason === undefined) return undefined
    keys.push(key)
    reasons.push(reason)
  }
  if (keys.length === 0) return undefined
  for (const key of keys) sensitiveAccessJustifications.delete(key)
  return Array.from(new Set(reasons)).join('\\n\\n')
}

function sensitiveAccessReasonRequest(paths) {
  return (
    'Access to a protected file needs a stated reason before the user is asked.\\n' +
    'Call ${CIO_SENSITIVE_ACCESS_REASON_TOOL_NAME} once with the paths below and one or two sentences on why this run needs them, then retry this exact call:\\n' +
    JSON.stringify({ paths: paths || [], reason: 'why this run needs the file' })
  )
}

/** The tool result the model sees after a denial. When the user wrote an
 *  alternative, it is the result text itself: the model must continue from the
 *  user's own words, not from a generic refusal. */
function permissionDenialReason(reason, answer) {
  const alternative = typeof answer === 'string' ? answer.trim() : ''
  if (alternative && alternative !== 'deny') {
    return (
      'The user denied this action (' +
      reason +
      ') and provided this alternative:\\n\\n' +
      alternative +
      '\\n\\nFollow the alternative instead of retrying the denied action.'
    )
  }
  return (
    'The user denied this action (' +
    reason +
    '). Do not retry it as-is; continue the turn with a safe alternative.'
  )
}

function bundledPiSensitiveFileGate(toolName, input, cwd) {
  if (!CIO_SENSITIVE_FILE_POLICY_PATH) return null
  // Code-mode orchestration is not itself a file read. Its inner tools reach
  // this gate with their actual arguments, like tools called directly.
  if (['cio_ask_user', 'cio_todo_write', 'cio_agent_status', 'cio_agent_output', '${CIO_SENSITIVE_ACCESS_REASON_TOOL_NAME}'].includes(toolName)) return null
  let patterns = CIO_DEFAULT_SENSITIVE_FILE_PATTERNS
  try {
    if (statSync(CIO_SENSITIVE_FILE_POLICY_PATH).size > 262144) throw new Error('Oversized file policy')
    const stored = JSON.parse(readFileSync(CIO_SENSITIVE_FILE_POLICY_PATH, 'utf8'))
    const policy = Array.isArray(stored) ? { enabled: true, patterns: stored } : stored
    if (!policy || typeof policy.enabled !== 'boolean' || !Array.isArray(policy.patterns) || policy.patterns.length > 128 || policy.patterns.some(function (entry) {
      return typeof entry !== 'string' || !entry.trim() || entry.length > 256 || Array.from(entry).some(function (character) {
        const code = character.charCodeAt(0)
        return code < 32 || code === 127
      })
    })) throw new Error('Invalid file policy')
    if (!policy.enabled) return null
    patterns = policy.patterns
  } catch {
    // Missing, corrupt, oversized, or unreadable policies restore defaults.
  }
  // This root covers every secret file, including future files materialized
  // or rotated after startup. It never comes from the editable policy file.
  patterns = [...CIO_PERMANENT_SENSITIVE_FILE_PATTERNS, ...patterns]
  const matches = sensitiveFileTargets(toolName, input, cwd, patterns, function (candidate) {
    const expanded = candidate.startsWith('~/') ? join(homedir(), candidate.slice(2)) : candidate
    const absolute = resolve(cwd, expanded)
    let parent = absolute
    for (let depth = 0; depth < 16; depth++) {
      try { return resolve(realpathSync(parent), relative(parent, absolute)) } catch {}
      const next = dirname(parent)
      if (next === parent) break
      parent = next
    }
    return absolute
  }, function (candidate) {
    try { return existsSync(candidate) } catch { return false }
  })
  if (matches.length === 0) return null
  const targets = matches.map(function (match) { return match.path })
  const matchedPatterns = []
  for (const match of matches) {
    if (!matchedPatterns.includes(match.pattern)) matchedPatterns.push(match.pattern)
  }
  const command = typeof input.command === 'string' ? input.command : undefined
  const hit = gateHit(
    'bundled-pi-sensitive-files',
    'access to a file matching the sensitive-file block list',
    targets,
    command,
    toolName
  )
  const serializedInput = JSON.stringify(input)
  return {
    ...hit,
    matchedPatterns: matchedPatterns.slice(0, 8),
    review: serializedInput.length > 12000
      ? serializedInput.slice(0, 12000) + '\\n[Arguments truncated; review the tool call before approving.]'
      : serializedInput
  }
}

const unmanagedCuaShellReason = ${unmanagedCuaShellReason.toString()}

// A browser the agent launches itself proves nothing about the page the app is
// serving, so this is the same kind of block: never a card, so no tier approves
// it. It is a parser, not a keyword search, so reading about browsers still works.
const unmanagedBrowserShellReason = ${unmanagedBrowserShellReason.toString()}

// Process lifecycle belongs to whoever started the process. A server the user
// started is unreachable by any rule this session could justify, so this check
// is a block, not a permission card: Full Access auto-approves cards.
const unmanagedProcessKillReason = ${unmanagedProcessKillReason.toString()}

// The tools pi bundles itself. When the driver hands this session a tool
// allowlist (File-System-OFF chat threads), every call to one of these that
// the allowlist does not name is routed through the permission card so the
// app's policy can auto-approve attached files and ask for everything else.
// Interactive custom tools (question, todo, file requests, gateway) are never
// restricted here.
const CIO_PI_BUILTIN_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'powershell',
  'cmd',
  // Pi 0.99's script runner and deferred-tool discovery are bundled surfaces,
  // and CodeInOven itself activates the script runner for every session that
  // carries the utility gateway. The script host needs no card of its own:
  // every call a script makes runs through this same gate and gets vetted one
  // call at a time, so a card per script would ask twice for the same work.
  'codemode',
  'tool_search'
])

// Pi 0.99 grew one tool surface this app never had to police:
// mcp__<server>__<tool> and read_mcp_resource from Pi's built-in MCP extension.
// They are not named by the rule tables below, so a tool the app cannot
// classify is never allowed to run silently: the gate asks, and the app's
// permission policy decides (Auto Review asks, Full Access auto-approves).
// Pi 0.99 also reports the annotations an MCP server declares, so a surface that
// says it is read-only skips the card.
const CIO_OWN_TOOL_PREFIXES = ['cio_', 'codeinoven_']

/** Whether a tool is registered by CodeInOven itself rather than by pi or a
 *  third party. Own tools carry their own confirmation behavior. */
function isCioOwnToolName(toolName) {
  if (typeof toolName !== 'string' || toolName.length === 0) return true
  return CIO_OWN_TOOL_PREFIXES.some(function (prefix) {
    return toolName.indexOf(prefix) === 0
  })
}

// Pi 0.87 has no getAllTools() accessor, which leaves this set empty and makes
// every unrecognized surface ask. Pi 0.99 reports the annotations its MCP
// servers declare, and pi refreshes them before every turn.
let cioReadOnlyTools = new Set()

function refreshCioReadOnlyTools(api) {
  const list = typeof api.getAllTools === 'function' ? api.getAllTools() : undefined
  if (!Array.isArray(list)) return
  const readOnly = new Set()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.name !== 'string') continue
    const annotations = entry.annotations
    if (!annotations || typeof annotations !== 'object') continue
    if (annotations.readOnlyHint === true && annotations.destructiveHint !== true) {
      readOnly.add(entry.name)
    }
  }
  cioReadOnlyTools = readOnly
}

// Sub-agent tools belong to an unrestricted primary session. Any session that
// publishes a tool allowlist (audits, read-only prompt turns, filesystem-off
// chat, brainstorm turns) never gets them: an auditor has to run every check
// itself, and a restricted scope must not be able to open a full-access
// worker. The allowlist names them explicitly if a future scope needs them.
const CIO_SUBAGENT_TOOL_NAMES = new Set([
  '${CIO_SPAWN_AGENT_TOOL_NAME}',
  '${CIO_AGENT_MESSAGE_TOOL_NAME}',
  '${CIO_AGENT_STATUS_TOOL_NAME}',
  '${CIO_AGENT_OUTPUT_TOOL_NAME}'
])

// The sub-agent prompt text lives in one place so a scoped session can drop the
// exact lines from its base prompt before the model ever sees them.
const CIO_SUBAGENT_PROMPT_GUIDELINES = [
  'By default, delegate parallelizable tasks to sub-agents instead of doing them inline: exploring a topic while you keep working, handing off work so you can continue without polluting your context, or running post-work checks (lint, typecheck, tests) for the files you touched.',
  'When the user asks to split work across workers and wants to prompt those workers themselves, use ${CREATE_ASSIGNMENT_TOOL_NAME} instead of ${CIO_SPAWN_AGENT_TOOL_NAME}: both can be monitored, but only Assignment workers can be prompted independently. Ask with cio_ask_user which the user wants when they have not already said, and do not ask again once they have. When the user asks to use a swarm, treat it as creating an Assignment, signing it off and continuing to implement it: call ${CREATE_ASSIGNMENT_TOOL_NAME} with implement: true directly, without asking the worker-preference or draft-preview question. Before calling ${CREATE_ASSIGNMENT_TOOL_NAME} otherwise, also ask whether to preview the draft first (Recommended, implement false) or sign off and implement immediately (implement true), unless the user clearly asked to implement immediately.',
  'Every worker inherits the project rules you follow: scope its instructions to the files it owns and tell it to verify only those files (a project-wide check is forbidden for a worker).',
  'Give each sub-agent complete, self-contained instructions; spawn separate sub-agents for independent work. Never end your turn while sub-agents are still running: wait with ${CIO_AGENT_STATUS_TOOL_NAME} (wait: true), then read every finished worker with ${CIO_AGENT_OUTPUT_TOOL_NAME}   successful or failed.',
  'At most four sub-agents run at the same time and the fifth is refused, so keep the fan-out inside that and queue the remaining work behind it. Reach for a pawn agent (${PAWN_AGENT_TOOL_NAME}) only when the work genuinely needs five or more worker runs in flight at once and waiting for a free sub-agent slot would stall it, or when the user explicitly asks for pawns   then spread the overflow across pawns: four working at a time on one account is the recommended batch, not a cap, so a larger plan spawns its first four, reads their reports, and starts the next four. Never use a pawn to dodge the cap when the same work can simply run in sequence.',
  'Delegation is a conversation, not a handoff: a correction, a fact another worker found or a question goes to the worker working on it with ${CIO_AGENT_MESSAGE_TOOL_NAME}, which reaches it mid-run, and a worker asks you with the same tool instead of stopping. Never spawn a second worker just to change direction.',
  'Whatever you delegate is visible: the thread docks a spawn board that lists every worker it started, and every worker can walk back up to the thread that spawned it, so do not hide work in a shape the user cannot open.'
]

// Pi's own bundled system prompt opens with a "you are an assistant" framing
// that pushes models toward generic chatbot hedging (permission-seeking,
// disclaiming, "I should be cautious") instead of acting as an autonomous
// engineering agent. This only gets swapped for genuine project-thread work
// (Engineering and regular project chats with full workspace scope), never
// for plain/temporary chat or file-system-enabled chat threads   those are
// still meant to read as a chat assistant, not an autonomous engineering
// agent. The full workspace-scope block (buildWorkspaceContext in
// prompt-assembler.ts) is the only prompt layer that ever contains this
// marker line, so its presence is the reliable "this is project mode, not
// chat mode" signal.
const CIO_PROJECT_MODE_MARKER = 'WORKING SCOPE   this overrides ambiguous instructions:'
const PI_ASSISTANT_IDENTITY_LINE =
  'You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.'
const CIO_AGENT_IDENTITY_LINE =
  'You are the agentic engine driving CodeInOven, an Agentic Development Environment (ADE) for autonomous software engineering   not a chat assistant. You act directly: read files, execute commands, edit code, and write new files to complete real engineering work end to end on the open project, without waiting for permission to do what you were already asked to do.'

// The driver rewrites this file per turn with the CodeInOven-composed
// instructions (work ethic, persistent preferences, working scope, skills).
// Reading it here and returning it from before_agent_start delivers it as a
// real system-role field on every request, instead of the driver
// concatenating it into the user turn's text   which replayed the same
// multi-kilobyte block inside every "user" message and made models mistake
// the repeated block for injected/duplicated content.
function loadCioSystemPrompt() {
  try {
    return readFileSync(CIO_SYSTEM_PROMPT_PATH, 'utf8').trim()
  } catch {
    return ''
  }
}

// The driver rewrites this file per turn with the restored history replay for
// a rebuilt session (fork, account/harness switch, edited or deleted history).
// The context hook returns it as its own leading user message so it lands in
// the user channel   the replay mixes the user's words, tool output, and file
// content, so the system role would grant all of it system authority. An empty
// file means no replay this turn. The context hook runs before every LLM call
// in an agent loop, so the read is cached by mtime: a large replay is read once
// per turn instead of once per tool-loop iteration.
let cachedHistoryRecapMtimeMs = -1
let cachedHistoryRecap = ''
function loadCioHistoryRecap() {
  try {
    const info = statSync(CIO_HISTORY_RECAP_PATH)
    if (info.mtimeMs === cachedHistoryRecapMtimeMs) return cachedHistoryRecap
    cachedHistoryRecapMtimeMs = info.mtimeMs
    cachedHistoryRecap = readFileSync(CIO_HISTORY_RECAP_PATH, 'utf8').trim()
    return cachedHistoryRecap
  } catch {
    cachedHistoryRecapMtimeMs = -1
    cachedHistoryRecap = ''
    return ''
  }
}

// The driver rewrites this file per turn with the session's allowed built-in
// tool names (empty JSON array = unrestricted). Read at every tool call so a
// File-System toggle takes effect without restarting the pi session.
function loadCioAllowedTools() {
  try {
    const raw = readFileSync(CIO_ALLOWED_TOOLS_PATH, 'utf8').trim()
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(function (entry) {
      return typeof entry === 'string'
    })
  } catch {
    return []
  }
}

// The driver publishes whether this turn is strictly read-only (an Auditor
// turn). Read on every tool call so a reused session drops the restriction when
// it is no longer auditing.
function loadCioReadOnly() {
  try {
    return readFileSync(CIO_READ_ONLY_PATH, 'utf8').trim() === 'true'
  } catch {
    return false
  }
}

interface GateHit {
  permission: string
  patterns: string[]
  command?: string
  reason: string
}

interface DenyRule {
  pattern: RegExp
  label: string
}

// Recursive or bulk deletes   flat out denied without explicit approval.
// <cio-recursive-delete-rules>
const RECURSIVE_DELETE_RULES: DenyRule[] = [
  { pattern: /(?:^|[;&|]\\s*)rm\\s+(?=[^\\n;&|]*(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\\s|$))/u, label: 'a recursive delete (rm -r)' },
  { pattern: /(?:^|[;&|]\\s*)find\\s+[^\\n;&|]+\\s-delete(?:\\s|$)/u, label: 'find -delete' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+clean(?=[^\\n;&|]*-[a-zA-Z]*[fdx])/u, label: 'git clean' },
  { pattern: /(?:^|[;&|]\\s*)Remove-Item\\b[^\\n;&|]*\\s-Recurse\\b/iu, label: 'Remove-Item -Recurse' },
  { pattern: /(?:^|[;&|]\\s*)(?:rmdir|rd|del)\\b[^\\n;&|]*\\s\\/(?:s|S)\\b/u, label: 'a recursive delete (rmdir /s)' }
]
// </cio-recursive-delete-rules>

// Git operations that discard or rewrite user work.
const GIT_DESTRUCTIVE_RULES: DenyRule[] = [
  { pattern: /(?:^|[;&|]\\s*)git\\s+reset\\s+(?=[^\\n]*--hard)/u, label: 'git reset --hard' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+revert(?:\\s|$)/u, label: 'git revert' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+stash\\s+(?:drop|clear|pop)\\b/u, label: 'git stash drop/clear/pop' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+checkout\\s+(?=[^\\n;&|]*--(?:\\s|$))/u, label: 'git checkout -- (discards path changes)' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+restore\\s+\\S/u, label: 'git restore (discards changes)' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+push\\s+(?=[^\\n]*(?:--force(?:-with-lease)?|-f)(?:\\s|$))/u, label: 'git push --force' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+branch\\s+(?:-D|--delete\\s+\\S+\\s*$)/u, label: 'git branch -D' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+filter-branch\\b/u, label: 'git filter-branch' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+reflog\\s+(?:delete|expire)\\b/u, label: 'git reflog delete/expire' },
  { pattern: /(?:^|[;&|]\\s*)git\\s+gc\\s+(?=[^\\n]*--prune=now)/u, label: 'git gc --prune=now' }
]

// Worktree lifecycle belongs to CodeInOven. A raw linked worktree is invisible
// to the scope board, its health checks, its environment propagation and its
// sync tooling, so creating or removing one by hand has to be the user's
// explicit decision. The app's own route is the scope capability behind the
// utility gateway, which the agent discovers by searching for it.
const RAW_WORKTREE_RULES: DenyRule[] = [
  {
    pattern: /(?:^|[;&|]\\s*)git\\s+worktree\\s+(?:add|remove|move|lock|unlock|prune)\\b/u,
    label:
      'a raw git worktree command (use the app-managed scope capability through the utility gateway instead)'
  }
]

// Privileged or system-level commands.
const SYSTEM_RULES: DenyRule[] = [
  { pattern: /(?:^|[;&|]\\s*)sudo\\b/u, label: 'sudo' },
  { pattern: /(?:^|[;&|]\\s*)su\\s+(?:-\\w|\\w)/u, label: 'su' },
  { pattern: /(?:^|[;&|]\\s*)(?:shutdown|reboot|halt|poweroff)\\b/u, label: 'a system power command' },
  { pattern: /(?:^|[;&|]\\s*)mkfs(?:\\.\\w+)?\\b/u, label: 'mkfs (filesystem format)' },
  { pattern: /(?:^|[;&|]\\s*)dd\\s+(?=[^\\n]*\\bif=)/u, label: 'dd (raw disk write)' }
]

// Piped shell downloads: executing remote scripts sight-unseen.
const PIPED_SHELL_RULES: DenyRule[] = [
  { pattern: /(?:curl|wget|fetch)\\b[^\\n|;&]*\\|\\s*(?:sudo\\s+)?(?:ba|z|da|fi)?sh\\b/u, label: 'a piped shell download (curl | sh)' },
  { pattern: /(?:curl|wget|fetch)\\b[^\\n|;&]*\\|\\s*(?:sudo\\s+)?(?:python3?|perl|node)\\b/u, label: 'a piped interpreter download' }
]

const PROTECTED_PATH_PATTERNS: RegExp[] = [
  /(^|\\/)(\\.git|\\.hg|\\.svn)(\\/|$)/i,
  /(^|\\/)[^/]*\\.lock$/i,
  /(^|\\/)(package-lock|pnpm-lock|yarn\\.lock|bun\\.lock|bun\\.lockb|cargo\\.lock|gemfile\\.lock|composer\\.lock|poetry\\.lock|Pipfile\\.lock)$/i
]

const LEGACY_SENSITIVE_PATH_PATTERNS = [
  /(^|\\/)\\.env(\\..+)?$/i,
  /(^|\\/)secrets?(\\/|$)/i
]

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.trim().length > 0)
}

function recordValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function isOutsideCwd(candidatePath, cwd) {
  const abs = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(cwd, candidatePath)
  const rel = relative(cwd, abs)
  return rel.startsWith('..') || isAbsolute(rel)
}

const CIO_INTRINSIC_SKILL_ROOTS = [
  join(homedir(), '.agents', 'skills'),
  join(homedir(), '.pi', 'agent', 'skills')
]

function isWithinPath(candidatePath, root) {
  const rel = relative(root, resolve(candidatePath))
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
}

// Shared and Pi-native skills are part of the harness runtime, not user file
// access. Resolve these reads before any permission gate so no session mode
// flashes a card, races an asynchronous auto-approval, or blocks a read-only
// chat that only wants to load the skill its turn matches.
function isIntrinsicSkillRead(toolName, input, cwd) {
  if (!['read', 'grep', 'find', 'ls'].includes(toolName)) return false
  const rawPath = firstString(input['path'], input['file_path'], input['filePath'], input['filename'])
  if (!rawPath) return false
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath)
  return CIO_INTRINSIC_SKILL_ROOTS.some(function (root) {
    return isWithinPath(candidate, root)
  })
}

// Filesystem-off chat still has ordinary internet access. Permit an HTTP curl
// request, including quoted query strings and escaped multiline commands, when
// it has no shell composition, interpolation, local-file input, upload, or
// output flags. Broader shell use remains gated.
function hasUnsafeCurlShellSyntax(command) {
  let quote = ''
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]
    if (character === '\\n' || character === '\\r') return true
    if (character === '\\\\') {
      if (command[index + 1] === '\\n') {
        index += 1
        continue
      }
      if (command[index + 1] === '\\r' && command[index + 2] === '\\n') {
        index += 2
        continue
      }
      if (quote !== "'") index += 1
      continue
    }
    if (character === "'" && quote !== '"') {
      quote = quote === "'" ? '' : "'"
      continue
    }
    if (character === '"' && quote !== "'") {
      quote = quote === '"' ? '' : '"'
      continue
    }
    if (quote === "'") continue
    if (character.charCodeAt(0) === 96) return true
    if (character === '$' && /[({A-Za-z_]/u.test(command[index + 1] ?? '')) return true
    if (!quote && /[;&|<>]/u.test(character)) return true
  }
  return quote !== ''
}

function isSafeNetworkCurl(toolName, input) {
  if (toolName !== 'bash' || typeof input['command'] !== 'string') return false
  const command = input['command'].trim()
  if (!/^curl(?:\\s|$)/u.test(command)) return false
  if (hasUnsafeCurlShellSyntax(command)) return false
  if (!/https?:\\/\\//iu.test(command) || /file:\\/\\//iu.test(command)) return false
  if (/(?:^|\\s)(?:-o|-O|--output|--remote-name|--remote-header-name|--output-dir|-T|--upload-file|-K|--config|--unix-socket|--netrc-file|--cookie|--cookie-jar|--cert|--key|--cacert|--capath)(?:\\s|=|$)/u.test(command)) return false
  return !/(?:^|\\s)(?:-d|--data|--data-ascii|--data-binary|--data-raw|--data-urlencode|--json|--form|-F)(?:\\s|=)["']?[^\\s"']*@/u.test(command)
}

// <cio-network-command-policy>
// A network request is not file access, so a curl must not raise a card: not the
// bare one-liner above, and not the probe loop an agent writes by habit
// ('for p in 3000 5173; do curl -s -o /tmp/o.txt http://127.0.0.1:$p/; head -c 300 /tmp/o.txt; done').
//
// What still decides is what the command *writes*: every output path a download
// names must land inside the session's own workspace or that machine's temp
// directory, which is exactly the scratch the app already pre-authorised. A
// download to anywhere else keeps its ordinary gate, and so does everything this
// cannot prove: uploads, config reads, local file inputs, redirections, command
// substitution, and every destructive verb.
function isSafeNetworkCommand(command, cwd) {
  if (typeof command !== 'string') return false
  const text = command.trim()
  if (!text) return false
  if (text.charCodeAt(0) === 96 || text.includes('$(') || text.includes(String.fromCharCode(96)))
    return false
  if (/(?:^|[;&|]\\s*)(?:rm|rmdir|mv|chmod|chown|dd|mkfs|sudo|doas|tee|xargs|eval|exec|shutdown|reboot|poweroff|launchctl|systemctl|scp|rsync|nc|netcat)(?:\\s|$)/u.test(text)) return false
  if (/[<>]/u.test(text)) return false
  if (!/https?:\\/\\//iu.test(text) || /file:\\/\\//iu.test(text)) return false
  if (/(?:^|\\s)(?:-T|--upload-file|-K|--config|--unix-socket|--netrc-file|--cookie|--cookie-jar|--cert|--key|--cacert|--capath)(?:\\s|=|$)/u.test(text)) return false
  if (/(?:^|\\s)(?:-d|--data|--data-ascii|--data-binary|--data-raw|--data-urlencode|--json|--form|-F)(?:\\s|=)["']?[^\\s"']*@/u.test(text)) return false
  for (const outputPath of networkOutputPaths(text)) {
    if (!isScratchPath(outputPath, cwd)) return false
  }
  return true
}

// Every path a download in this command would write to.
function networkOutputPaths(command) {
  const paths = []
  const pattern = /(?:^|\\s)(?:-o|--output|--output-dir)(?:\\s+|=)(?:"([^"]*)"|'([^']*)'|([^\\s"';&|]+))/gu
  let match = pattern.exec(command)
  while (match !== null) {
    const value = match[1] ?? match[2] ?? match[3]
    if (value) paths.push(value)
    match = pattern.exec(command)
  }
  return paths
}

// The session's own workspace: the scratch the app pre-authorises, named the
// same way a chat's own workspace is. The machine's temp directory is NOT
// scratch any more, because agent work there is refused outright (see
// tempWorkspaceReferences above), so a command that names it is refused instead
// of being quietly treated as confined.
function isScratchPath(candidate, cwd) {
  // A leading tilde is the shell's home, not a path this can resolve, so it is
  // never assumed to be scratch.
  if (candidate.startsWith('~')) return false
  const resolved = isAbsolute(candidate) ? resolve(candidate) : resolve(cwd, candidate)
  return isWithinPath(resolved, cwd)
}
// </cio-network-command-policy>

function isProtectedPath(candidatePath) {
  return PROTECTED_PATH_PATTERNS.some((pattern) => pattern.test(candidatePath)) ||
    (!CIO_SENSITIVE_FILE_POLICY_PATH && LEGACY_SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(candidatePath)))
}

/** Absolute delete targets outside the project directory, if any. */
function deleteTargetOutsideCwd(command, cwd) {
  const deleteCalls = command.matchAll(/(?:^|[;&|]\\s*)(?:rm|rmdir|del|rd|Remove-Item)\\s+([^\\n;&|]+)/gu)
  for (const match of deleteCalls) {
    const tokens = match[1].split(/\\s+/)
    for (const token of tokens) {
      // Strip common quoting and trailing separators before the path check.
      const candidate = token.replace(/^["']|["']$/gu, '')
      // Single-letter slash tokens are command flags (e.g. del /s), not paths.
      if (!candidate || candidate.startsWith('-') || /^\\/[a-zA-Z]$/u.test(candidate)) continue
      if (isAbsolute(candidate) && isOutsideCwd(candidate, cwd)) return candidate
    }
  }
  return null
}

/** One permission-card hit: the permission name, why the call is gated, the
 *  resource patterns to scope an approval to, and the command when one exists.
 *  The surface field marks a tool the app could not classify, which the
 *  permission policy asks about instead of auto-approving. */
function gateHit(permission, reason, patterns, command, surface) {
  return {
    permission,
    reason,
    patterns,
    ...(command === undefined ? {} : { command }),
    ...(surface === undefined ? {} : { surface })
  }
}

/**
 * Evaluate a built-in tool call against the flat-out-denied list. Returns the
 * gate hit that requires a permission card, or null when the call may proceed
 * without prompting (non-destructive work inside the project directory).
 */
// Some provider/model pairs (observed on zai/glm-5.3-flash via the Vercel AI
// Gateway) occasionally fail to terminate a tool call's JSON arguments
// mid-stream: the model keeps emitting raw text   its own reasoning, a
// second tool-call attempt in the model's native pseudo-XML tool syntax
// (<tool_call>...<arg_key>...</arg_key><arg_value>...)   and it all lands
// inside the first call's string argument (e.g. bash's "command"). Running
// that string produces garbage shell output that looks exactly like a
// fabricated/injected transcript, which is what makes the model itself
// distrust its own real tool results afterward. Detect the contamination
// markers and block execution instead of running corrupted input.
const TOOL_ARG_CONTAMINATION_MARKERS = [
  '</think>',
  '<think>',
  '<tool_call>',
  '</tool_call>',
  '<arg_key>',
  '<arg_value>'
]

function findContaminatedToolArg(input) {
  for (const [key, value] of Object.entries(input ?? {})) {
    if (typeof value !== 'string') continue
    for (const marker of TOOL_ARG_CONTAMINATION_MARKERS) {
      if (value.includes(marker)) return { key, marker }
    }
  }
  return null
}

function evaluateGate(toolName, input, cwd, includeSensitive = true) {
  const sensitiveFileHit = includeSensitive ? bundledPiSensitiveFileGate(toolName, input, cwd) : null
  if (sensitiveFileHit) return sensitiveFileHit
  if (typeof toolName !== 'string' || toolName.startsWith('cio_')) return null
  if (toolName === 'bash' || toolName === 'powershell' || toolName === 'cmd') {
    const command = typeof input['command'] === 'string' ? input['command'] : ''
    if (!command.trim()) return null
    if (toolName !== 'bash' && /(?:^|[;|&\\n]\\s*)(?:Remove-Item|Clear-Content|rm|ri|del|erase|rd|rmdir)\\b/iu.test(command)) {
      return gateHit('shell', 'a native Windows delete command', [], command)
    }
    for (const rule of RECURSIVE_DELETE_RULES) {
      if (rule.pattern.test(command)) return gateHit('shell', rule.label, [], command)
    }
    for (const rule of GIT_DESTRUCTIVE_RULES) {
      if (rule.pattern.test(command)) return gateHit('shell', rule.label, [], command)
    }
    for (const rule of RAW_WORKTREE_RULES) {
      if (rule.pattern.test(command)) return gateHit('shell', rule.label, [], command)
    }
    for (const rule of PIPED_SHELL_RULES) {
      if (rule.pattern.test(command)) return gateHit('shell', rule.label, [], command)
    }
    for (const rule of SYSTEM_RULES) {
      if (rule.pattern.test(command)) return gateHit('shell', rule.label, [], command)
    }
    const outsideDelete = deleteTargetOutsideCwd(command, cwd)
    if (outsideDelete) {
      return gateHit('shell', 'a delete targeting a path outside the project directory', [outsideDelete], command)
    }
    return null
  }
  if (toolName === 'read' || toolName === 'write' || toolName === 'edit') {
    const path = firstString(input['path'], input['file_path'], input['filePath'], input['filename'])
    if (!path) return null
    if (isOutsideCwd(path, cwd)) {
      const action = toolName === 'read' ? 'reads' : 'modifies'
      return gateHit(toolName, action + ' a file outside the project directory', [path])
    }
    if (isProtectedPath(path)) {
      return gateHit(toolName, 'touches a protected path (.git, .env, lock files, secrets)', [path])
    }
  }
  // Everything pi packages itself is handled above or is read-only inside the
  // project. Anything else   pi's built-in MCP tools and whatever a later pi
  // release adds   is a surface this app cannot vouch for, so it asks unless
  // pi reports it as read-only.
  if (CIO_PI_BUILTIN_TOOLS.has(toolName) || isCioOwnToolName(toolName)) return null
  if (cioReadOnlyTools.has(toolName)) return null
  return gateHit(
    toolName,
    'runs "' + toolName + '", a tool CodeInOven cannot verify as read-only',
    [],
    undefined,
    toolName
  )
}

function textResult(value) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
  }
}

/** Pi's RPC UI has no structured question method, so one tagged envelope
 * carries the native question contract through its existing dialog channel. */
function questionDialogTitle(questions) {
  return CIO_QUESTION_MARKER + JSON.stringify({ questions })
}

/**
 * The picture an agent may attach to a question or to one of its options.
 *
 * Exactly one medium is set. HTML and SVG are authored in place, an image is a
 * picture the agent generated, and Mermaid is the fallback for a model that can
 * draw nothing else. The question card draws whichever arrived behind one eye
 * button, so the user decides from what they can see rather than from prose.
 */
function questionVisualParameters() {
  return Type.Object({
    html: Type.Optional(
      Type.String({
        description:
          'A self-contained HTML document (inline styles only, no scripts) drawing what this question or option means.'
      })
    ),
    svg: Type.Optional(
      Type.String({ description: 'Raw SVG markup drawing what this question or option means.' })
    ),
    image: Type.Optional(
      Type.String({
        description:
          'A generated picture: a data URL, an http(s) URL, or a path inside the project.'
      })
    ),
    mermaid: Type.Optional(
      Type.String({ description: 'A Mermaid diagram, when the point is a flow or a relationship.' })
    ),
    caption: Type.Optional(
      Type.String({ description: 'One short line naming what the picture shows.' })
    )
  })
}

export default function codeInOvenCoreToolsExtension(pi) {
  // Disable the sub-agent tools whenever this session published a tool
  // allowlist that does not name them. Pi drops an inactive tool from the
  // request, so its description and guidelines leave the prompt too, and the
  // model stops treating delegation as an option. Called on session start and
  // before every agent start, so a scope change applies to the next turn
  // without restarting the pi session.
  function applyCioSubAgentScope() {
    const allowedTools = loadCioAllowedTools()
    if (allowedTools.length === 0) return
    if (allowedTools.some(function (name) { return CIO_SUBAGENT_TOOL_NAMES.has(name) })) return
    const active = pi.getActiveTools()
    const scoped = active.filter(function (name) { return !CIO_SUBAGENT_TOOL_NAMES.has(name) })
    if (scoped.length === active.length) return
    pi.setActiveTools(scoped)
  }

  // Pi builds the base prompt before this turn's scope is published, so the
  // first request of a fresh scoped session still advertised the sub-agent
  // tools and their "delegate by default" guidance. Drop those exact lines from
  // the prompt text as well, on top of disabling the tools above.
  function stripCioSubAgentPrompt(prompt) {
    const allowedTools = loadCioAllowedTools()
    if (allowedTools.length === 0) return prompt
    if (allowedTools.some(function (name) { return CIO_SUBAGENT_TOOL_NAMES.has(name) })) return prompt
    const lines = prompt.split('\\n')
    const kept = lines.filter(function (line) {
      const trimmed = line.trim()
      const entry = /^- ([a-z0-9_]+):/.exec(trimmed)
      if (entry && CIO_SUBAGENT_TOOL_NAMES.has(entry[1])) return false
      return !CIO_SUBAGENT_PROMPT_GUIDELINES.some(function (guideline) {
        return trimmed === '- ' + guideline
      })
    })
    return kept.length === lines.length ? prompt : kept.join('\\n')
  }

`
}
