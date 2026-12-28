import { basename, isAbsolute, relative, resolve } from 'path'

/**
 * The read-only contract every auditor runs under.
 *
 * An Auditor inspects the project and reports findings to the Sr. Engineer. It
 * never fixes the code it is judging: the only writable path it may ever touch
 * is its own audit report/checkpoint directory beneath `.cio/specs/<feature>/audit`.
 * The harnesses either enforce that through a read-only sandbox or route every
 * write and shell command through the app's permission gate; this module is the
 * app's single decision for that gate.
 */

const READ_ONLY_PERMISSIONS = new Set([
  'read',
  'list',
  'search',
  'grep',
  'glob',
  'find',
  'ls',
  'view',
  'webfetch',
  'web-fetch',
  'websearch',
  'web-search',
  'question',
  'lsp'
])

const READ_ONLY_TOOLS = new Set([
  'read',
  'list',
  'ls',
  'search',
  'grep',
  'glob',
  'find',
  'webfetch',
  'websearch',
  'web_fetch',
  'web_search',
  'question',
  'lsp'
])

const WRITE_TERMS = new Set([
  'write',
  'edit',
  'create',
  'delete',
  'remove',
  'move',
  'rename',
  'patch',
  'apply',
  'chmod',
  'chown'
])

const READ_ONLY_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ls',
  'dir',
  'pwd',
  'echo',
  'printf',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'cmp',
  'comm',
  'stat',
  'file',
  'du',
  'df',
  'tree',
  'which',
  'where',
  'type',
  'test',
  '[',
  'true',
  'false',
  'basename',
  'dirname',
  'realpath',
  'printenv',
  'uname',
  'date'
])

const SAFE_CHECK_BINARIES = new Set([
  'vitest',
  'jest',
  'mocha',
  'eslint',
  'prettier',
  'tsc',
  'svelte-check',
  'pytest',
  'mypy',
  'ruff'
])

const SAFE_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'blame',
  'grep',
  'ls-files',
  'ls-tree',
  'cat-file',
  'describe',
  'shortlog',
  'whatchanged',
  'name-rev'
])

const MUTATING_FLAGS = new Set([
  '-u',
  '--update',
  '--updateSnapshot',
  '--update-snapshots',
  '--fix',
  '--write',
  '-w',
  '--in-place',
  '--inplace'
])

/** Whether `target` is the same path as `root` or lives beneath it. */
function isWithinDirectory(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function resolveCandidate(projectPath: string, candidate: string): string | undefined {
  const trimmed = candidate.trim()
  if (!trimmed || trimmed.startsWith('-') || trimmed.startsWith('~')) return undefined
  if (/[$`]/u.test(trimmed)) return undefined
  return resolve(isAbsolute(trimmed) ? trimmed : resolve(projectPath, trimmed))
}

function isReadPermission(permission: string, tool: string | undefined): boolean {
  if (tool && READ_ONLY_TOOLS.has(tool.toLowerCase())) return true
  const normalized = permission
    .trim()
    .toLowerCase()
    .replace(/[\s_:/.]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (READ_ONLY_PERMISSIONS.has(normalized)) return true
  const terms = normalized.split('-').filter(Boolean)
  if (terms.some((term) => WRITE_TERMS.has(term))) return false
  return terms.includes('read') || terms.includes('inspect') || terms.includes('search')
}

interface ShellSegment {
  tokens: string[]
}

// Only collapse a backslash when it escapes shell syntax. A Windows path separator
// (`C:\\work\\app\\...`) must survive tokenization so redirect targets stay intact.
const SHELL_ESCAPE_CHARS = /[\s"'|&;<>()$`]/u

function tokenizeShell(command: string): ShellSegment[] | null {
  const segments: ShellSegment[] = []
  let tokens: string[] = []
  let token = ''
  let quote: '"' | "'" | null = null
  const endToken = (): void => {
    if (token) tokens.push(token)
    token = ''
  }
  const endSegment = (): void => {
    endToken()
    if (tokens.length > 0) {
      segments.push({ tokens })
      tokens = []
    }
  }
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!
    if (quote !== null) {
      if (character === quote) quote = null
      else if (
        character === '\\' &&
        quote === '"' &&
        index + 1 < command.length &&
        SHELL_ESCAPE_CHARS.test(command[index + 1]!)
      ) {
        index += 1
        token += command[index]!
      } else token += character
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
      continue
    }
    if (
      character === '\\' &&
      index + 1 < command.length &&
      SHELL_ESCAPE_CHARS.test(command[index + 1]!)
    ) {
      index += 1
      token += command[index]!
      continue
    }
    if (character === ' ' || character === '\t' || character === '\r') {
      endToken()
      continue
    }
    if (character === '\n' || character === ';') {
      endSegment()
      continue
    }
    if (character === '|' || character === '&') {
      if ((character === '|' || character === '&') && command[index + 1] === character) {
        index += 1
      }
      endSegment()
      continue
    }
    token += character
  }
  if (quote !== null) return null
  endSegment()
  return segments
}

function mutatingFlag(tokens: readonly string[]): string | null {
  return tokens.find((token) => MUTATING_FLAGS.has(token)) ?? null
}

function allowedTaskName(task: string | undefined): boolean {
  if (!task) return false
  const normalized = task.toLowerCase()
  if (
    normalized === 'format' ||
    normalized === 'fmt' ||
    normalized.includes('fix') ||
    normalized.includes('install') ||
    normalized.includes('update')
  ) {
    return false
  }
  return /^(test|tests|unit|integration|e2e|lint|check|typecheck|type-check|types|verify|build|format:check|format-check)(?::[a-z0-9_-]+)?$/u.test(
    normalized
  )
}

interface ReadOnlyContext {
  projectPath: string
  allowedWriteRoots: readonly string[]
  subject: string
  allowedWriteDescription: string
  activity: string
  guidance: string
  noPathsClause: string
}

function isWithinAnyDirectory(roots: readonly string[], target: string): boolean {
  return roots.some((root) => isWithinDirectory(root, target))
}

function checkBinaryViolation(
  bin: string,
  args: readonly string[],
  context: ReadOnlyContext
): string | null {
  const flag = mutatingFlag(args)
  if (flag) return `cannot pass mutating flag ${flag} to ${bin} while ${context.activity}`
  if (bin === 'prettier') {
    const checking = args.some((arg) => arg === '--check' || arg === '-c')
    if (!checking) return `cannot run prettier without --check while ${context.activity}`
  }
  if (bin === 'tsc') {
    const noEmit = args.some((arg) => arg === '--noEmit')
    if (!noEmit) return `cannot run tsc without --noEmit while ${context.activity}`
  }
  if (bin === 'ruff') {
    if (args[0] === 'format' && !args.includes('--check')) {
      return `cannot run ruff format without --check while ${context.activity}`
    }
    if (args[0] && !['check', 'format', 'version'].includes(args[0])) {
      return `cannot run ruff ${args[0]} while ${context.activity}`
    }
  }
  return null
}

function packageRunnerViolation(
  name: string,
  args: readonly string[],
  context: ReadOnlyContext
): string | null {
  if (name === 'bunx' || name === 'npx' || name === 'pnpx') {
    let binIndex = 0
    while (binIndex < args.length && args[binIndex]!.startsWith('-')) binIndex += 1
    const bin = args[binIndex]?.toLowerCase()
    if (!bin || !SAFE_CHECK_BINARIES.has(bin)) {
      return `cannot run the arbitrary package binary "${bin ?? ''}" while ${context.activity}`
    }
    return checkBinaryViolation(bin, args.slice(binIndex + 1), context)
  }
  if (name === 'bun') {
    const first = args[0]
    if (!first) return `cannot start an interactive bun shell while ${context.activity}`
    if (first === '-v' || first === '--version') return null
    if (first === 'test') {
      const flag = mutatingFlag(args.slice(1))
      return flag ? `cannot pass mutating test flag ${flag} while ${context.activity}` : null
    }
    if (first === 'run' || first === 'run-script') {
      const task = args[1]
      if (!allowedTaskName(task)) {
        return `cannot run the mutating package task "${task ?? ''}" while ${context.activity}`
      }
      const flag = mutatingFlag(args.slice(2))
      return flag
        ? `cannot pass mutating package task flag ${flag} while ${context.activity}`
        : null
    }
    return `cannot run bun ${first} while ${context.activity}`
  }
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') {
    const first = args[0]
    if (!first) return `cannot start an interactive ${name} shell while ${context.activity}`
    if (first === 'test' || first === 't') {
      const flag = mutatingFlag(args.slice(1))
      return flag ? `cannot pass mutating test flag ${flag} while ${context.activity}` : null
    }
    if (first === 'run' || first === 'run-script') {
      const task = args[1]
      if (!allowedTaskName(task)) {
        return `cannot run the mutating package task "${task ?? ''}" while ${context.activity}`
      }
      const flag = mutatingFlag(args.slice(2))
      return flag
        ? `cannot pass mutating package task flag ${flag} while ${context.activity}`
        : null
    }
    if (first === 'exec' || first === 'x') {
      return packageRunnerViolation(
        name === 'npm' ? 'npx' : name === 'pnpm' ? 'pnpx' : 'npx',
        args.slice(1),
        context
      )
    }
    return `cannot run ${name} ${first} while ${context.activity}`
  }
  return null
}

function gitViolation(
  args: readonly string[],
  cwd: string,
  context: ReadOnlyContext
): string | null {
  let index = 0
  let current = cwd
  while (index < args.length) {
    const token = args[index]!
    if (token === '--no-pager') {
      index += 1
      continue
    }
    if (token === '-C') {
      const destination = args[index + 1]
      const resolved = destination ? resolveCandidate(current, destination) : undefined
      if (!resolved) return `cannot change directory with git -C while ${context.activity}`
      current = resolved
      index += 2
      continue
    }
    if (token.startsWith('-')) {
      index += 1
      continue
    }
    break
  }
  const subcommand = args[index]?.toLowerCase()
  if (!subcommand) return `cannot run git without a read-only subcommand while ${context.activity}`
  if (SAFE_GIT_SUBCOMMANDS.has(subcommand)) return null
  if (subcommand === 'branch') {
    const rest = args.slice(index + 1)
    return rest.some((arg) =>
      ['--show-current', '--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv'].includes(
        arg
      )
    )
      ? null
      : `cannot modify branches while ${context.activity}`
  }
  if (subcommand === 'tag') {
    const rest = args.slice(index + 1)
    return rest.some((arg) => arg === '-l' || arg === '--list')
      ? null
      : `cannot modify tags while ${context.activity}`
  }
  if (subcommand === 'stash') {
    const rest = args.slice(index + 1)
    return rest[0] === 'list' || rest[0] === 'show'
      ? null
      : `cannot modify the stash while ${context.activity}`
  }
  return `cannot run git ${subcommand} while ${context.activity}`
}

/** Whether a shell command is a conservative write confined to `allowedRoots`.
 *  Read-only segments may inspect anything; only segments that write must name
 *  targets inside an allowed root. Anything unreadable or unknown stays refused. */
function isConfinedWriteCommand(
  command: string,
  projectPath: string,
  allowedRoots: readonly string[]
): boolean {
  const trimmed = command.trim()
  if (!trimmed || trimmed.length > 8192) return false
  if (trimmed.includes('`') || trimmed.includes('$(')) return false
  if (trimmed.includes('<<')) return false
  const segments = tokenizeShell(trimmed)
  if (!segments) return false
  let cwd = projectPath
  let wrote = false
  const resolveTarget = (operand: string): string | undefined => {
    const resolved = resolveCandidate(cwd, operand)
    if (!resolved || !isWithinAnyDirectory(allowedRoots, resolved)) return undefined
    return resolved
  }
  for (const segment of segments) {
    const tokens = [...segment.tokens]
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[0]!)) tokens.shift()
    if (tokens.length === 0) continue
    const nextTokens: string[] = []
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!
      const redirect = /^(\d*|&)?(>>?|&>>?)(.*)$/u.exec(token)
      if (!redirect) {
        nextTokens.push(token)
        continue
      }
      let target = redirect[3] ?? ''
      if (!target && tokens[index + 1] !== undefined) {
        target = tokens[index + 1]!
        index += 1
      }
      if (!target || /^&?\d+$/u.test(target) || target === '/dev/null' || target === 'nul') continue
      if (!resolveTarget(target)) return false
      wrote = true
    }
    if (nextTokens.length === 0) continue
    const name = basename(nextTokens[0]!)
      .toLowerCase()
      .replace(/(?:\.exe|\.cmd)$/u, '')
    const args = nextTokens.slice(1)
    if (name === 'cd') {
      const destination = args[0]
      if (!destination || destination === '-') return false
      const resolved = resolveCandidate(cwd, destination)
      if (!resolved || !isWithinDirectory(projectPath, resolved)) return false
      cwd = resolved
      continue
    }
    if (name === 'pwd' || READ_ONLY_COMMANDS.has(name)) {
      if (
        name === 'find' &&
        args.some((arg) => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(arg))
      ) {
        // find -delete writes, so fall through to the write gate below.
      } else if (name === 'sort' && args.some((arg) => arg === '-o' || arg === '--output')) {
        // sort -o writes; handle below only when the target is allowed.
        const index = args.findIndex((arg) => arg === '-o' || arg === '--output')
        const target = args[index + 1]
        if (!target || !resolveTarget(target)) return false
        wrote = true
        continue
      } else {
        continue
      }
    }
    if (name === 'mkdir' || name === 'touch' || name === 'rm' || name === 'rmdir') {
      const operands = args.filter((arg) => !arg.startsWith('-'))
      if (operands.length === 0) return false
      if (!operands.every((operand) => resolveTarget(operand))) return false
      wrote = true
      continue
    }
    if (name === 'tee') {
      const operands = args.filter((arg) => !arg.startsWith('-'))
      if (operands.length === 0 || !operands.every((operand) => resolveTarget(operand))) {
        return false
      }
      wrote = true
      continue
    }
    if (name === 'cp') {
      const operands = args.filter((arg) => !arg.startsWith('-'))
      if (operands.length < 2) return false
      const destination = operands.at(-1)!
      if (!resolveTarget(destination)) return false
      if (!operands.every((operand) => resolveTarget(operand))) return false
      wrote = true
      continue
    }
    if (name === 'mv') {
      const operands = args.filter((arg) => !arg.startsWith('-'))
      if (operands.length < 2) return false
      if (!operands.every((operand) => resolveTarget(operand))) return false
      wrote = true
      continue
    }
    if (name === 'sed') {
      const inPlace = args.some((arg) => arg === '-i' || arg.startsWith('-i'))
      if (!inPlace) {
        // A sed without -i only reads; allow it if script + file args are readable.
        continue
      }
      const operands = args.filter((arg) => !arg.startsWith('-'))
      const files = operands.slice(1)
      if (files.length === 0 || !files.every((operand) => resolveTarget(operand))) return false
      wrote = true
      continue
    }
    if (name === 'echo' || name === 'printf' || name === 'true' || name === 'false') continue
    return false
  }
  return wrote
}

function commandViolation(
  command: string,
  context: ReadOnlyContext,
  allowedRoots: readonly string[]
): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  if (trimmed.length > 8192) {
    return `cannot run a command longer than 8192 characters while ${context.activity}`
  }
  if (trimmed.includes('`') || trimmed.includes('$(')) {
    return `cannot use command substitution while ${context.activity}`
  }
  if (trimmed.includes('<<')) return `cannot use shell heredocs while ${context.activity}`
  const segments = tokenizeShell(trimmed)
  if (!segments)
    return `cannot run a shell command with unbalanced quotes while ${context.activity}`
  if (isConfinedWriteCommand(trimmed, context.projectPath, allowedRoots)) return null
  let cwd = context.projectPath
  for (const segment of segments) {
    const tokens = [...segment.tokens]
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[0]!)) tokens.shift()
    if (tokens.length === 0) continue
    // Redirections are checked first: outside the allowed output roots they are a write.
    const nextTokens: string[] = []
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!
      const redirect = /^(\d*|&)?(>>?|&>>?)(.*)$/u.exec(token)
      if (!redirect) {
        nextTokens.push(token)
        continue
      }
      let target = redirect[3] ?? ''
      if (!target && tokens[index + 1] !== undefined) {
        target = tokens[index + 1]!
        index += 1
      }
      if (!target || /^&?\d+$/u.test(target) || target === '/dev/null' || target === 'nul') continue
      const resolved = resolveCandidate(cwd, target)
      if (!resolved || !isWithinAnyDirectory(allowedRoots, resolved)) {
        return `cannot redirect command output to "${target}" while ${context.activity}; only ${context.allowedWriteDescription} is writable`
      }
    }
    if (nextTokens.length === 0) continue
    const rawName = nextTokens[0]!
    const name = basename(rawName)
      .toLowerCase()
      .replace(/(?:\.exe|\.cmd)$/u, '')
    const args = nextTokens.slice(1)
    if (name === 'cd') {
      const destination = args[0]
      if (!destination || destination === '-') {
        return `cannot change to an unknown directory while ${context.activity}`
      }
      const resolved = resolveCandidate(cwd, destination)
      if (!resolved || !isWithinDirectory(context.projectPath, resolved)) {
        return `cannot change directory outside the project ("${destination}") while ${context.activity}`
      }
      cwd = resolved
      continue
    }
    if (name === 'pwd' || READ_ONLY_COMMANDS.has(name)) {
      if (
        name === 'find' &&
        args.some((arg) => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(arg))
      ) {
        return `cannot run find with a mutating action while ${context.activity}`
      }
      if (name === 'sort' && args.some((arg) => arg === '-o' || arg === '--output')) {
        return `cannot write sort output while ${context.activity}`
      }
      continue
    }
    if (name === 'git') {
      const refusal = gitViolation(args, cwd, context)
      if (refusal) return refusal
      continue
    }
    if (['bun', 'bunx', 'npm', 'pnpm', 'yarn', 'npx', 'pnpx'].includes(name)) {
      const refusal = packageRunnerViolation(name, args, context)
      if (refusal) return refusal
      continue
    }
    if (SAFE_CHECK_BINARIES.has(name)) {
      const refusal = checkBinaryViolation(name, args, context)
      if (refusal) return refusal
      continue
    }
    if (name === 'cargo') {
      const sub = args[0]
      if (!sub || !['test', 'check', 'clippy', 'metadata', 'tree', 'version'].includes(sub)) {
        return `cannot run cargo ${sub ?? ''} while ${context.activity}`
      }
      const flag = mutatingFlag(args.slice(1))
      if (flag) return `cannot pass mutating flag ${flag} to cargo while ${context.activity}`
      continue
    }
    if (name === 'go') {
      const sub = args[0]
      if (!sub || !['test', 'vet', 'list', 'env', 'version'].includes(sub)) {
        return `cannot run go ${sub ?? ''} while ${context.activity}`
      }
      continue
    }
    return `cannot run "${name}" while ${context.activity}; ${context.subject} is read-only`
  }
  return null
}

export interface ReadOnlyPolicyRequest {
  /** Permission name the harness asked for. */
  permission: string
  /** File paths the request targets, project-relative or absolute. */
  paths?: readonly string[]
  /** Shell commands the request would run, when it is a shell request. */
  commands?: readonly string[]
  /** Harness tool name, when available. */
  tool?: string
  projectPath: string
  /** Absolute directories the request may write inside. */
  allowedWriteRoots: readonly string[]
  /** Who the contract names in its refusal messages. */
  subject?: string
  /** Human description of the writable locations for refusal messages. */
  allowedWriteDescription?: string
  /** The activity named in shell refusal messages ("auditing", "in read-only mode"). */
  activity?: string
  /** Advice appended to every refusal. */
  guidance?: string
  /** Clause used when a non-read permission names no paths. */
  noPathsClause?: string
}

/** Decide one read-only permission request, returning null when allowed or a
 *  refusal reason when it would change something outside the allowed roots. */
export function readOnlyPolicyRefusal(input: ReadOnlyPolicyRequest): string | null {
  const projectPath = resolve(input.projectPath)
  const allowedRoots = input.allowedWriteRoots.map((root) => resolve(root))
  const context: ReadOnlyContext = {
    projectPath,
    allowedWriteRoots: allowedRoots,
    subject: input.subject ?? 'This session',
    allowedWriteDescription:
      input.allowedWriteDescription ?? 'the allowed scratch and work directories',
    activity: input.activity ?? 'in read-only mode',
    guidance: input.guidance ?? 'Keep the project unchanged.',
    noPathsClause: input.noPathsClause ?? 'it stays read-only'
  }
  const commands = input.commands ?? []
  if (commands.length > 0) {
    for (const command of commands) {
      const refusal = commandViolation(command, context, allowedRoots)
      if (refusal) {
        return `${context.subject} is read-only and may not modify source files: ${refusal}. ${context.guidance}`
      }
    }
    if ((input.paths ?? []).length === 0) return null
  }
  if (isReadPermission(input.permission, input.tool)) return null
  const paths = input.paths ?? []
  if (paths.length > 0) {
    const outside = paths.filter((path) => {
      const resolved = resolveCandidate(projectPath, path)
      return !resolved || !isWithinAnyDirectory(allowedRoots, resolved)
    })
    if (outside.length === 0) return null
    return `${context.subject} is read-only and may only write ${context.allowedWriteDescription}, never source files (refused: ${outside.slice(0, 4).join(', ')}). ${context.guidance}`
  }
  return `${context.subject} is read-only and may not perform "${input.permission}"; ${context.noPathsClause}. ${context.guidance}`
}

export interface AuditReadOnlyRequest {
  /** Permission name the harness asked for. */
  permission: string
  /** File paths the request targets, project-relative or absolute. */
  paths?: readonly string[]
  /** Shell commands the request would run, when it is a shell request. */
  commands?: readonly string[]
  /** Harness tool name, when available. */
  tool?: string
  projectPath: string
  /** Absolute audit report/checkpoint directory for this audit. */
  auditRoot: string
}

/**
 * Decide one auditor permission request.
 *
 * Returns `null` when the request is read-only (or writes only inside the
 * auditor's own report/checkpoint root), otherwise a refusal reason. Never asks
 * the user: an auditor cannot be granted write access to source through any
 * permission tier or timeout.
 */
export function auditReadOnlyRefusal(input: AuditReadOnlyRequest): string | null {
  return readOnlyPolicyRefusal({
    permission: input.permission,
    ...(input.paths === undefined ? {} : { paths: input.paths }),
    ...(input.commands === undefined ? {} : { commands: input.commands }),
    ...(input.tool === undefined ? {} : { tool: input.tool }),
    projectPath: input.projectPath,
    allowedWriteRoots: [input.auditRoot],
    subject: 'The Auditor',
    allowedWriteDescription: 'its audit report and checkpoint path',
    activity: 'auditing',
    guidance: 'Report the finding to the Sr. Engineer instead.',
    noPathsClause: 'it audits and reports findings to the Sr. Engineer'
  })
}
