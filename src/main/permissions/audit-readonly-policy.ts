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

function checkBinaryViolation(bin: string, args: readonly string[]): string | null {
  const flag = mutatingFlag(args)
  if (flag) return `cannot pass mutating flag ${flag} to ${bin} while auditing`
  if (bin === 'prettier') {
    const checking = args.some((arg) => arg === '--check' || arg === '-c')
    if (!checking) return 'cannot run prettier without --check while auditing'
  }
  if (bin === 'tsc') {
    const noEmit = args.some((arg) => arg === '--noEmit')
    if (!noEmit) return 'cannot run tsc without --noEmit while auditing'
  }
  if (bin === 'ruff') {
    if (args[0] === 'format' && !args.includes('--check')) {
      return 'cannot run ruff format without --check while auditing'
    }
    if (args[0] && !['check', 'format', 'version'].includes(args[0])) {
      return `cannot run ruff ${args[0]} while auditing`
    }
  }
  return null
}

function packageRunnerViolation(name: string, args: readonly string[]): string | null {
  if (name === 'bunx' || name === 'npx' || name === 'pnpx') {
    let binIndex = 0
    while (binIndex < args.length && args[binIndex]!.startsWith('-')) binIndex += 1
    const bin = args[binIndex]?.toLowerCase()
    if (!bin || !SAFE_CHECK_BINARIES.has(bin)) {
      return `cannot run the arbitrary package binary "${bin ?? ''}" while auditing`
    }
    return checkBinaryViolation(bin, args.slice(binIndex + 1))
  }
  if (name === 'bun') {
    const first = args[0]
    if (!first) return 'cannot start an interactive bun shell while auditing'
    if (first === '-v' || first === '--version') return null
    if (first === 'test') {
      const flag = mutatingFlag(args.slice(1))
      return flag ? `cannot pass mutating test flag ${flag} while auditing` : null
    }
    if (first === 'run' || first === 'run-script') {
      const task = args[1]
      if (!allowedTaskName(task)) {
        return `cannot run the mutating package task "${task ?? ''}" while auditing`
      }
      const flag = mutatingFlag(args.slice(2))
      return flag ? `cannot pass mutating package task flag ${flag} while auditing` : null
    }
    return `cannot run bun ${first} while auditing`
  }
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') {
    const first = args[0]
    if (!first) return `cannot start an interactive ${name} shell while auditing`
    if (first === 'test' || first === 't') {
      const flag = mutatingFlag(args.slice(1))
      return flag ? `cannot pass mutating test flag ${flag} while auditing` : null
    }
    if (first === 'run' || first === 'run-script') {
      const task = args[1]
      if (!allowedTaskName(task)) {
        return `cannot run the mutating package task "${task ?? ''}" while auditing`
      }
      const flag = mutatingFlag(args.slice(2))
      return flag ? `cannot pass mutating package task flag ${flag} while auditing` : null
    }
    if (first === 'exec' || first === 'x') {
      return packageRunnerViolation(
        name === 'npm' ? 'npx' : name === 'pnpm' ? 'pnpx' : 'npx',
        args.slice(1)
      )
    }
    return `cannot run ${name} ${first} while auditing`
  }
  return null
}

function gitViolation(args: readonly string[], cwd: string): string | null {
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
      if (!resolved) return 'cannot change directory with git -C while auditing'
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
  if (!subcommand) return 'cannot run git without a read-only subcommand while auditing'
  if (SAFE_GIT_SUBCOMMANDS.has(subcommand)) return null
  if (subcommand === 'branch') {
    const rest = args.slice(index + 1)
    return rest.some((arg) =>
      ['--show-current', '--list', '-l', '-a', '--all', '-r', '--remotes', '-v', '-vv'].includes(
        arg
      )
    )
      ? null
      : 'cannot modify branches while auditing'
  }
  if (subcommand === 'tag') {
    const rest = args.slice(index + 1)
    return rest.some((arg) => arg === '-l' || arg === '--list')
      ? null
      : 'cannot modify tags while auditing'
  }
  if (subcommand === 'stash') {
    const rest = args.slice(index + 1)
    return rest[0] === 'list' || rest[0] === 'show'
      ? null
      : 'cannot modify the stash while auditing'
  }
  return `cannot run git ${subcommand} while auditing`
}

function commandViolation(command: string, projectPath: string, auditRoot: string): string | null {
  const trimmed = command.trim()
  if (!trimmed) return null
  if (trimmed.length > 8192) return 'cannot audit-run a command longer than 8192 characters'
  if (trimmed.includes('`') || trimmed.includes('$(')) {
    return 'cannot use command substitution while auditing'
  }
  if (trimmed.includes('<<')) return 'cannot use shell heredocs while auditing'
  const segments = tokenizeShell(trimmed)
  if (!segments) return 'cannot audit-run a shell command with unbalanced quotes'
  let cwd = projectPath
  for (const segment of segments) {
    const tokens = [...segment.tokens]
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[0]!)) tokens.shift()
    if (tokens.length === 0) continue
    // Redirections are checked first: outside the audit output root they are a write.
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
      if (!resolved || !isWithinDirectory(auditRoot, resolved)) {
        return `cannot redirect command output to "${target}" while auditing; only the audit report and checkpoint path is writable`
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
        return 'cannot change to an unknown directory while auditing'
      }
      const resolved = resolveCandidate(cwd, destination)
      if (!resolved || !isWithinDirectory(projectPath, resolved)) {
        return `cannot change directory outside the project ("${destination}") while auditing`
      }
      cwd = resolved
      continue
    }
    if (name === 'pwd' || READ_ONLY_COMMANDS.has(name)) {
      if (
        name === 'find' &&
        args.some((arg) => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(arg))
      ) {
        return 'cannot run find with a mutating action while auditing'
      }
      if (name === 'sort' && args.some((arg) => arg === '-o' || arg === '--output')) {
        return 'cannot write sort output while auditing'
      }
      continue
    }
    if (name === 'git') {
      const refusal = gitViolation(args, cwd)
      if (refusal) return refusal
      continue
    }
    if (['bun', 'bunx', 'npm', 'pnpm', 'yarn', 'npx', 'pnpx'].includes(name)) {
      const refusal = packageRunnerViolation(name, args)
      if (refusal) return refusal
      continue
    }
    if (SAFE_CHECK_BINARIES.has(name)) {
      const refusal = checkBinaryViolation(name, args)
      if (refusal) return refusal
      continue
    }
    if (name === 'cargo') {
      const sub = args[0]
      if (!sub || !['test', 'check', 'clippy', 'metadata', 'tree', 'version'].includes(sub)) {
        return `cannot run cargo ${sub ?? ''} while auditing`
      }
      const flag = mutatingFlag(args.slice(1))
      if (flag) return `cannot pass mutating flag ${flag} to cargo while auditing`
      continue
    }
    if (name === 'go') {
      const sub = args[0]
      if (!sub || !['test', 'vet', 'list', 'env', 'version'].includes(sub)) {
        return `cannot run go ${sub ?? ''} while auditing`
      }
      continue
    }
    return `cannot run "${name}" while auditing; the Auditor is read-only`
  }
  return null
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
  const projectPath = resolve(input.projectPath)
  const auditRoot = resolve(input.auditRoot)
  const commands = input.commands ?? []
  if (commands.length > 0) {
    for (const command of commands) {
      const refusal = commandViolation(command, projectPath, auditRoot)
      if (refusal) {
        return `The Auditor is read-only and may not modify source files: ${refusal}. Report the finding to the Sr. Engineer instead.`
      }
    }
    if ((input.paths ?? []).length === 0) return null
  }
  if (isReadPermission(input.permission, input.tool)) return null
  const paths = input.paths ?? []
  if (paths.length > 0) {
    const outside = paths.filter((path) => {
      const resolved = resolveCandidate(projectPath, path)
      return !resolved || !isWithinDirectory(auditRoot, resolved)
    })
    if (outside.length === 0) return null
    return `The Auditor is read-only and may only write its audit report and checkpoint path, never source files (refused: ${outside.slice(0, 4).join(', ')}). Report the finding to the Sr. Engineer instead.`
  }
  return `The Auditor is read-only and may not perform "${input.permission}"; it audits and reports findings to the Sr. Engineer.`
}
