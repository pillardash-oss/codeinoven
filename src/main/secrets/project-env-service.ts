import { chmod, mkdir, readFile, realpath, writeFile } from 'fs/promises'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'path'
import {
  compareEnvFileNames,
  formatProjectEnvLine,
  injectRuleAllows,
  injectRuleTargets,
  normalizeInjectRuleLines,
  parseInjectRule,
  parseProjectEnvFile,
  PROJECT_ENV_DISABLED_PREFIX,
  projectEnvLayout,
  projectEnvReference,
  sameEnvFileName,
  suggestEnvFileName,
  validateEnvFileName,
  type ProjectEnvApplyTextResult,
  type ProjectEnvEntry,
  type ProjectEnvFile,
  type ProjectEnvImportResult,
  type ProjectEnvLaunchPreview,
  type ProjectEnvLaunchPreviewEntry,
  type ProjectEnvValues,
  type ProjectEnvWriteResult
} from '../../lib/project-env'
import { validateProcessEnvironmentVariable } from '../../lib/secret-names'
import { Logger } from '../system/logger'
import type {
  ProjectEnvStore,
  StoredProjectEnvEntry,
  StoredProjectEnvFile
} from './project-env-store'
import type { SecretsService } from './secrets-service'

/** Longest value a project ENV secret may hold. */
const VALUE_LIMIT = 16_384
/** File mode for a written ENV file or its backup: owner-only. */
const SECRET_FILE_MODE = 0o600
/** Directory mode for the backup store: owner-only, like the files inside it. */
const SECRET_DIRECTORY_MODE = 0o700
/** The ignored project folder backups live in, never the repository working tree. */
const SECRETS_BACKUP_ROOT = '.cio/secrets'

/** The vault operations a project env needs; the secret service satisfies it. */
export type ProjectEnvSecretsPort = Pick<SecretsService, 'save' | 'resolve' | 'exists' | 'remove'>

export interface ProjectEnvServiceDependencies {
  store: ProjectEnvStore
  secrets: ProjectEnvSecretsPort
  /** Absolute path of a project, or null when it is not a local project. */
  resolveProjectPath: (projectId: string) => Promise<string | null>
}

export interface SetEnvValueInput {
  projectId: string
  group: string
  fileName: string
  name: string
  value: string
}

export interface EnvFileKeyInput {
  projectId: string
  group: string
  fileName: string
}

export interface ApplyEnvTextInput extends EnvFileKeyInput {
  /** The whole file body, as the user typed it. */
  text: string
  /** Names the user did not touch, whose stored value must not be encrypted again. */
  keep?: readonly string[]
}

export interface ImportEnvInput extends EnvFileKeyInput {
  /** Project-relative path of the file to import. */
  path: string
  /** Apply the rewrite; false only previews it. */
  apply: boolean
}

export interface LaunchEnvironmentContext {
  projectId: string
  threadId?: string
  /** Absolute working directory the process will start in. */
  cwd: string
  /**
   * Project-relative directory the process was started for, when the caller knows
   * it. A managed worktree scope has a cwd outside the project directory, so this
   * is what keeps a package group matching there.
   */
  directory?: string
  /**
   * The command or script the process will run, when the caller knows it before
   * the spawn.
   *
   * This is what an inject rule is checked against. Omitted means the caller has no
   * command yet (an interactive shell), and then no rule narrows the launch.
   */
  command?: string
  /**
   * Extra project-relative directories this launch reaches, when the caller can
   * already see them.
   *
   * A terminal line is resolved before it runs, so a `cd packages/api` in it has
   * not moved the shell's `$PWD` yet. The terminal hook resolves those targets and
   * passes them here, so the command sees the env file of the directory it is
   * about to enter.
   */
  directories?: readonly string[]
  /**
   * Treat every ruled file as not admitting this launch. An agent session uses it:
   * it can read whatever it holds, so a ruled value reaches only a command the app
   * runs for it.
   */
  withholdRuled?: boolean
  /**
   * How many of the command's steps a rule must name: `every` (the default, for an
   * agent's command or a terminal line) or `any` (for a user-authored action).
   */
  ruleMatch?: 'every' | 'any'
}

export interface LaunchEnvironment {
  environment: Record<string, string>
  preview: ProjectEnvLaunchPreview
  /**
   * Names this launch kept out, because a command decides whether they apply. An
   * interactive shell fills these per command through its terminal env hook.
   */
  deferred: string[]
  /**
   * The deferred names a ruled file owns. A shell must not inherit one of these from
   * the user's profile, because the rule is what admits it to a command.
   */
  ruleDeferred: string[]
}

/**
 * Project-owned ENV secrets: the env files a user keeps for a project, held in the
 * encrypted store and injected into the processes the app starts.
 *
 * Everything here is manifest-shaped. A file is a directory group, a file name the
 * user chose, and the names it declares with the vault ref holding each value. A
 * launch resolves the winning value for each name and hands the values to the
 * process environment only. No method on this service returns a value to the
 * renderer.
 */
export class ProjectEnvService {
  constructor(private readonly dependencies: ProjectEnvServiceDependencies) {}

  /** Absolute path of a project, or null when it has no local files. */
  async projectPath(projectId: string): Promise<string | null> {
    return this.dependencies.resolveProjectPath(projectId).catch(() => null)
  }

  /** Every file of one project, root first, then by name. */
  async listProjectEnv(projectId: string): Promise<ProjectEnvFile[]> {
    const files = await this.dependencies.store.readProject(projectId)
    return Promise.all(sortFiles(files).map((file) => this.describeFile(file)))
  }

  /** One thread's own overrides, which win over every project file. */
  async listThreadEnv(threadId: string): Promise<ProjectEnvEntry[]> {
    const entries = await this.dependencies.store.readThread(threadId)
    return Promise.all(sortEntries(entries).map((entry) => this.describeEntry(entry)))
  }

  /** Backwards-compatible name used by the import dialog's preview shape. */
  async setProjectEnvValue(input: SetEnvValueInput): Promise<ProjectEnvFile[]> {
    const name = validateProcessEnvironmentVariable(input.name)
    const value = requireValue(input.value)
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const file = requireFile(files, group, fileName)
    const existing = file.entries.find((entry) => entry.name === name)
    const secretRef = await this.dependencies.secrets.save(value, existing?.secretRef, {
      scope: 'project-env',
      ownerId: input.projectId,
      label: `${group || '.'} · ${fileName} · ${name}`
    })
    upsertEntry(file, {
      name,
      secretRef,
      updatedAt: Date.now(),
      // Replacing a value never turns a key back on behind the user's back.
      ...(existing?.disabled ? { disabled: true } : {})
    })
    await this.dependencies.store.writeProject(input.projectId, files)
    return this.listProjectEnv(input.projectId)
  }

  /**
   * Turn one key on or off without touching its value.
   *
   * A turned-off key stays in the file and keeps its secret, so the user can save a
   * value they do not want injected right now and switch it on again later.
   */
  async setProjectEnvEntryDisabled(
    input: EnvFileKeyInput & { name: string; disabled: boolean }
  ): Promise<ProjectEnvFile[]> {
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const file = requireFile(files, group, fileName)
    const entry = file.entries.find((candidate) => candidate.name === input.name)
    if (!entry) throw new Error('That key is no longer in this env file')
    if (input.disabled) entry.disabled = true
    else delete entry.disabled
    file.updatedAt = Date.now()
    await this.dependencies.store.writeProject(input.projectId, files)
    return this.listProjectEnv(input.projectId)
  }

  async removeProjectEnvEntry(
    input: EnvFileKeyInput & { name: string }
  ): Promise<ProjectEnvFile[]> {
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const file = requireFile(files, group, fileName)
    const entry = file.entries.find((candidate) => candidate.name === input.name)
    file.entries = file.entries.filter((candidate) => candidate.name !== input.name)
    file.updatedAt = Date.now()
    await this.dependencies.store.writeProject(input.projectId, files)
    if (entry) await this.dropRefIfUnused(input.projectId, entry.secretRef)
    return this.listProjectEnv(input.projectId)
  }

  /**
   * Replace the commands one managed env file is limited to.
   *
   * A rule is one script per line. The lines are stored, not the typed body, so a
   * blank line at the end of a textarea never counts as a change. An empty rule is
   * stored as no rule at all: a file nobody limited stays unlimited.
   */
  async setProjectEnvInjectRule(
    input: EnvFileKeyInput & { text: string }
  ): Promise<ProjectEnvFile[]> {
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const file = requireFile(files, group, fileName)
    const rule = normalizeInjectRuleLines(input.text)
    if (rule.length > 0) file.injectRule = rule
    else delete file.injectRule
    file.updatedAt = Date.now()
    await this.dependencies.store.writeProject(input.projectId, files)
    return this.listProjectEnv(input.projectId)
  }

  /**
   * Replace one managed file with the lines of a typed body.
   *
   * The body is the file: a line with a value writes that value, a line without one
   * keeps whatever is stored for that name, a name whose line is gone is removed, and
   * a line that cannot be used is reported rather than guessed. A file that does not
   * exist yet is created by this call, so an editor can start from an empty body.
   */
  async applyEnvText(input: ApplyEnvTextInput): Promise<ProjectEnvApplyTextResult> {
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    let file = findFile(files, group, fileName)
    const lines = parseProjectEnvFile(input.text)
    const skipped: { line: number; reason: string }[] = []
    const typed = new Map<string, { value: string | null; line: number; disabled: boolean }>()

    for (const [index, line] of lines.entries()) {
      if (line.kind === 'blank' || line.kind === 'comment') continue
      if (line.kind === 'invalid') {
        skipped.push({ line: index + 1, reason: line.reason })
        continue
      }
      let name: string
      try {
        name = validateProcessEnvironmentVariable(line.name)
      } catch (error) {
        skipped.push({
          line: index + 1,
          reason: error instanceof Error ? error.message : 'Name is not allowed'
        })
        continue
      }
      typed.set(name, {
        value: line.value.length > 0 ? line.value : null,
        line: index + 1,
        disabled: line.disabled
      })
    }

    if (!file) {
      if (typed.size === 0) throw new Error('Nothing to save: the file is empty')
      file = { group, fileName, entries: [], updatedAt: Date.now() }
      files.push(file)
    }

    const keep = new Set(input.keep ?? [])
    const stored: string[] = []
    const kept: string[] = []
    for (const [name, entry] of typed) {
      const existing = file.entries.find((candidate) => candidate.name === name)
      if (existing && keep.has(name)) {
        kept.push(name)
        continue
      }
      if (entry.value === null) {
        if (existing) {
          // A turned-off line may carry no value: its switch still applies, and the
          // value already stored for the name is kept exactly as it was.
          if ((existing.disabled === true) !== entry.disabled) {
            if (entry.disabled) existing.disabled = true
            else delete existing.disabled
            existing.updatedAt = Date.now()
            file.updatedAt = Date.now()
          }
          kept.push(name)
        } else {
          skipped.push({
            line: entry.line,
            reason: `${name} has no value yet, so nothing was stored for it`
          })
        }
        continue
      }
      const secretRef = await this.dependencies.secrets.save(entry.value, existing?.secretRef, {
        scope: 'project-env',
        ownerId: input.projectId,
        label: `${group || '.'} · ${fileName} · ${name}`
      })
      upsertEntry(file, {
        name,
        secretRef,
        updatedAt: Date.now(),
        ...(entry.disabled ? { disabled: true } : {})
      })
      stored.push(name)
    }

    const removedEntries = file.entries.filter((entry) => !typed.has(entry.name))
    file.entries = file.entries.filter((entry) => typed.has(entry.name))
    // The body's own lines are kept beside the keys, so the comments and blank lines
    // the user wrote come back the next time the file is opened. Only the shape is
    // stored: each key line is recorded as its name, and every value stays in the
    // vault, so a manifest still never carries a secret.
    file.layout = projectEnvLayout(input.text)
    file.updatedAt = Date.now()
    await this.dependencies.store.writeProject(input.projectId, files)
    for (const entry of removedEntries) {
      await this.dropRefIfUnused(input.projectId, entry.secretRef)
    }

    return {
      files: await this.listProjectEnv(input.projectId),
      stored,
      kept,
      removed: removedEntries.map((entry) => entry.name),
      skipped
    }
  }

  /**
   * Write one managed file into the project as references.
   *
   * The repository then holds `NAME=cio://<ref>` lines, so the file names every
   * value the app injects without carrying one, and a tool run outside the app
   * fails on the reference instead of silently using a stale plaintext value. Any
   * previous content is kept owner-only beside it before the rewrite.
   */
  async writeEnvFileToProject(input: EnvFileKeyInput): Promise<ProjectEnvWriteResult> {
    const projectRoot = await this.requireProjectPath(input.projectId)
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const file = requireFile(files, group, fileName)
    if (file.entries.length === 0) throw new Error('Add a key before writing this file')

    const relativePath = group ? `${group}/${fileName}` : fileName
    const absolute = resolveProjectFile(projectRoot, relativePath)
    const content = `${file.entries
      .map((entry) =>
        formatProjectEnvLine(
          entry.name,
          projectEnvReference(entry.secretRef),
          entry.disabled === true
        )
      )
      .join('\n')}\n`
    const existing = await readFile(absolute, 'utf8').catch(() => null)
    if (existing === content) {
      await this.recordWrittenTo(input, files, file, relativePath)
      return { path: relativePath, changed: false }
    }

    const backupPath =
      existing !== null ? await writeSecretsBackup(projectRoot, relativePath, existing) : null
    await writePrivateFile(absolute, content)
    await this.recordWrittenTo(input, files, file, relativePath)
    return {
      path: relativePath,
      changed: true,
      ...(backupPath === null ? {} : { backupPath })
    }
  }

  private async recordWrittenTo(
    input: EnvFileKeyInput,
    files: StoredProjectEnvFile[],
    file: StoredProjectEnvFile,
    relativePath: string
  ): Promise<void> {
    if (file.writtenTo === relativePath) return
    file.writtenTo = relativePath
    file.updatedAt = Date.now()
    await this.dependencies.store.writeProject(input.projectId, files)
  }

  /**
   * Every value of one managed file, decrypted for the app's own editor.
   *
   * This is the one read in the whole feature that hands a value back, and it
   * exists because an environment variable is something a person looks at and
   * edits whenever they want. The renderer channel that carries it is deliberately
   * unreachable for an agent (`AGENT_FORBIDDEN_CHANNELS` in the app-control
   * executor), so no agent-facing surface can ask for it.
   */
  async readEnvValues(input: EnvFileKeyInput): Promise<ProjectEnvValues> {
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const file = requireFile(files, group, fileName)
    const entries = await Promise.all(
      file.entries.map(async (entry) => ({
        name: entry.name,
        value: await this.dependencies.secrets.resolve(entry.secretRef).catch(() => null)
      }))
    )
    return {
      group,
      fileName,
      entries: entries.sort((left, right) => left.name.localeCompare(right.name))
    }
  }

  async createProjectEnvFile(input: EnvFileKeyInput): Promise<ProjectEnvFile[]> {
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const taken = files.filter((file) => file.group === group).map((file) => file.fileName)
    // A path holds one file. Creating over an existing one would either duplicate
    // the manifest or silently open what is already there, so name the conflict and
    // offer the next free name instead.
    if (isTaken(taken, fileName)) {
      throw new Error(
        `${group || 'The project root'} already has ${fileName}. Open it, or use ${suggestEnvFileName(taken)} for a second file.`
      )
    }
    files.push({ group, fileName, entries: [], updatedAt: Date.now() })
    await this.dependencies.store.writeProject(input.projectId, files)
    return this.listProjectEnv(input.projectId)
  }

  async deleteProjectEnvFile(input: EnvFileKeyInput): Promise<ProjectEnvFile[]> {
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const target = findFile(files, group, fileName)
    const remaining = files.filter((file) => file !== target)
    await this.dependencies.store.writeProject(input.projectId, remaining)
    for (const entry of target?.entries ?? []) {
      await this.dropRefIfUnused(input.projectId, entry.secretRef)
    }
    return this.listProjectEnv(input.projectId)
  }

  async setThreadEnvValue(input: {
    threadId: string
    name: string
    value: string
  }): Promise<ProjectEnvEntry[]> {
    const name = validateProcessEnvironmentVariable(input.name)
    const value = requireValue(input.value)
    const entries = await this.dependencies.store.readThread(input.threadId)
    const existing = entries.find((entry) => entry.name === name)
    const secretRef = await this.dependencies.secrets.save(value, existing?.secretRef, {
      scope: 'project-env',
      ownerId: input.threadId,
      label: `thread · ${name}`
    })
    const next = entries.filter((entry) => entry.name !== name)
    next.push({ name, secretRef, updatedAt: Date.now() })
    await this.dependencies.store.writeThread(input.threadId, next)
    return this.listThreadEnv(input.threadId)
  }

  async removeThreadEnvEntry(input: {
    threadId: string
    name: string
  }): Promise<ProjectEnvEntry[]> {
    const entries = await this.dependencies.store.readThread(input.threadId)
    const entry = entries.find((candidate) => candidate.name === input.name)
    await this.dependencies.store.writeThread(
      input.threadId,
      entries.filter((candidate) => candidate.name !== input.name)
    )
    if (entry) await this.dependencies.secrets.remove(entry.secretRef).catch(() => undefined)
    return this.listThreadEnv(input.threadId)
  }

  /**
   * Import an existing plaintext env file.
   *
   * Preview is the default: the caller receives the rewritten file and what would
   * happen to each key, and nothing is written. Applying writes a 0600 backup of the
   * original beside it, rewrites every value to `cio://<ref>`, and records the
   * manifest.
   */
  async importProjectEnv(input: ImportEnvInput): Promise<ProjectEnvImportResult> {
    const projectRoot = await this.requireProjectPath(input.projectId)
    const absolute = resolveProjectFile(projectRoot, input.path)
    const contents = await readFile(absolute, 'utf8')
    const group = normalizeGroup(input.group)
    const fileName = validateEnvFileName(input.fileName)
    const files = await this.dependencies.store.readProject(input.projectId)
    const file = requireFile(files, group, fileName)

    const lines = parseProjectEnvFile(contents)
    const skipped: { line: number; reason: string }[] = []
    const names: string[] = []
    const created: string[] = []
    const replaced: string[] = []
    const plan: { name: string; value: string; disabled: boolean }[] = []

    for (const [index, line] of lines.entries()) {
      if (line.kind === 'invalid') {
        skipped.push({ line: index + 1, reason: line.reason })
        continue
      }
      if (line.kind !== 'assignment') continue
      let name: string
      try {
        name = validateProcessEnvironmentVariable(line.name)
      } catch (error) {
        skipped.push({
          line: index + 1,
          reason: error instanceof Error ? error.message : 'Name is not allowed'
        })
        continue
      }
      if (!line.value) {
        skipped.push({ line: index + 1, reason: 'Line carries no value' })
        continue
      }
      if (file.entries.some((entry) => entry.name === name)) replaced.push(name)
      else created.push(name)
      names.push(name)
      plan.push({ name, value: line.value, disabled: line.disabled })
    }

    if (!input.apply) {
      return {
        preview: {
          path: input.path,
          names,
          created,
          replaced,
          // The preview cannot name a ref that does not exist yet, so it shows the
          // shape the line will take; the applied write uses the real refs.
          rewritten: buildRewrittenFile(
            lines,
            new Map(plan.map((entry) => [entry.name, placeholderRef(entry.name)]))
          ),
          skipped
        },
        files: await this.listProjectEnv(input.projectId)
      }
    }

    const references = new Map<string, string>()
    for (const entry of plan) {
      const existing = file.entries.find((candidate) => candidate.name === entry.name)
      const secretRef = await this.dependencies.secrets.save(entry.value, existing?.secretRef, {
        scope: 'project-env',
        ownerId: input.projectId,
        label: `${group || '.'} · ${fileName} · ${entry.name}`
      })
      references.set(entry.name, secretRef)
      upsertEntry(file, {
        name: entry.name,
        secretRef,
        updatedAt: Date.now(),
        ...(entry.disabled ? { disabled: true } : {})
      })
    }
    file.importedFrom = input.path
    file.layout = projectEnvLayout(contents)
    file.updatedAt = Date.now()
    await this.dependencies.store.writeProject(input.projectId, files)

    const backupPath = await writeSecretsBackup(
      projectRoot,
      input.path.trim().replace(/^\.\//u, ''),
      contents
    )
    const rewritten = buildRewrittenFile(lines, references)
    await writePrivateFile(absolute, rewritten)

    return {
      preview: {
        path: input.path,
        names,
        created,
        replaced,
        rewritten,
        skipped
      },
      files: await this.listProjectEnv(input.projectId),
      backupPath
    }
  }

  /**
   * What a launch at this working directory would inject, without any value.
   *
   * The Secrets page shows this so a shadowed or skipped name is visible before a
   * server starts and behaves unexpectedly.
   */
  async previewLaunch(context: LaunchEnvironmentContext): Promise<ProjectEnvLaunchPreview> {
    return (await this.resolveLaunch(context, { withValues: false })).preview
  }

  /**
   * The environment one process gets.
   *
   * Names resolve nearest-first: a thread entry, then the deepest matching
   * directory group, then the project root, with a file later in name order
   * overriding an earlier one. A name that cannot be validated or whose value is
   * gone is skipped and reported instead of failing the launch.
   *
   * A file that carries an inject rule only contributes when the launch names a
   * command the rule names, which is why the caller passes the script when it has
   * one. A launch with no known command is not narrowed: nothing can be compared
   * with it yet.
   */
  async environmentForLaunch(context: LaunchEnvironmentContext): Promise<LaunchEnvironment> {
    return this.resolveLaunch(context, { withValues: true })
  }

  /**
   * The environment an agent session holds for a whole turn, before any command.
   *
   * An agent can read everything its process holds, so a ruled file contributes
   * nothing here: its values reach only a command its rule names, resolved when
   * that command is known, and never sit in a session the agent can print.
   */
  async agentSessionEnvironment(context: LaunchEnvironmentContext): Promise<LaunchEnvironment> {
    return this.resolveLaunch(context, { withValues: true, withholdRuled: true })
  }

  /**
   * The environment an interactive shell starts with, and what waits for a command.
   *
   * A terminal is spawned before the user has typed anything, and a shell moves
   * around: the directory it starts in is not the directory its next command runs
   * in. Every project key therefore stays out of the spawn environment and is named
   * in `deferred`, and the shell's terminal env hook asks for the keys the line's
   * directory admits and takes them back afterwards. Only a shell that cannot hold
   * the hook falls back to the un-narrowed launch.
   *
   * `ruleDeferred` is the subset a ruled file owns. Those names may not survive from
   * the user's own profile, because the rule is what decides whether the command
   * sees them at all.
   */
  async interactiveEnvironment(context: LaunchEnvironmentContext): Promise<LaunchEnvironment> {
    return this.resolveLaunch(context, { withValues: true, defer: 'all' })
  }

  /**
   * The values one shell command is admitted to, out of the names kept back.
   *
   * Only the named keys are returned, so a command receives exactly what its
   * directory admits and never a value the spawn already injected. A name no rule
   * admits, or one a disabled key withholds, is absent rather than empty, which is
   * what the hook expects.
   */
  async deferredEnvironment(
    context: LaunchEnvironmentContext,
    names: readonly string[]
  ): Promise<LaunchEnvironment> {
    return this.resolveLaunch(context, { withValues: true, names })
  }

  private async resolveLaunch(
    context: LaunchEnvironmentContext,
    options: {
      withValues: boolean
      /**
       * `all` leaves every project key to a command: an interactive shell starts
       * without them and its hook supplies the ones the line's directory admits.
       */
      defer?: 'all'
      /** Return only these names, so a hook supplies what it took back. */
      names?: readonly string[]
      /** Treat every ruled file as not admitting this launch. */
      withholdRuled?: boolean
    }
  ): Promise<LaunchEnvironment> {
    const projectRoot = await this.requireProjectPath(context.projectId)
    const files = await this.dependencies.store.readProject(context.projectId)
    const relativeDirectories = await projectRelativeDirectories(
      projectRoot,
      launcherDirectory(context, projectRoot)
    )
    for (const directory of context.directories ?? []) {
      if (!relativeDirectories.includes(directory)) relativeDirectories.push(directory)
    }

    const winners = new Map<
      string,
      {
        entry: StoredProjectEnvEntry
        group: string
        fileName: string
        scope: 'project' | 'thread'
      }
    >()
    /**
     * The commands this launch will run, or null when the caller cannot name one.
     *
     * An action script is known before it starts, so a rule can be checked against
     * it. An interactive shell has typed nothing yet at spawn time, so it gets every
     * key its scope holds: a rule that no command can be compared with must not
     * silently empty the environment of a process nobody described.
     */
    const injectTargets =
      context.command === undefined
        ? null
        : injectRuleTargets(context.command, [...new Set(files.map((file) => file.group))])
    /** Names a ruled file withholds from this launch, so no other file supplies them. */
    const withheld = new Map<string, string>()
    /** Names only a command can admit, which an interactive shell settles per line. */
    const deferred = new Set<string>()
    /** The deferred names a ruled file owns, which must not survive from the profile. */
    const ruleDeferred = new Set<string>()
    const skipped: { name: string; reason: string }[] = []
    const only = options.names ? new Set(options.names) : null

    /**
     * A shell may `cd` anywhere, so an interactive spawn keeps every project key
     * back, not only the files above the directory it opened in. One the shell never
     * reaches simply contributes nothing.
     */
    if (options.defer === 'all') {
      for (const file of files) {
        const ruled = file.injectRule !== undefined && file.injectRule.length > 0
        for (const entry of file.entries) {
          // A name the OS would not accept is never written into a shell snippet.
          try {
            validateProcessEnvironmentVariable(entry.name)
          } catch {
            continue
          }
          withheld.set(entry.name, withHeldReason(file))
          deferred.add(entry.name)
          if (ruled) ruleDeferred.add(entry.name)
        }
      }
    }

    const applicable = options.defer === 'all' ? [] : groupsFor(files, relativeDirectories)
    for (const file of applicable) {
      const ruled = file.injectRule !== undefined && file.injectRule.length > 0
      if (ruled) {
        if (
          options.withholdRuled === true ||
          context.withholdRuled === true ||
          (injectTargets &&
            !injectRuleAllows(
              parseInjectRule(file.injectRule ?? []),
              injectTargets,
              context.ruleMatch ?? 'every'
            ))
        ) {
          // A withheld name is a no, the same way a turned-off key is: a shallower
          // file declaring the same name must not quietly substitute a different
          // secret for the one the user kept out of this script. Files arrive
          // shallowest first, so dropping what is already chosen covers exactly
          // those, while a deeper file, nearer the command, still supplies its own.
          for (const entry of file.entries) {
            withheld.set(entry.name, withHeldReason(file))
            winners.delete(entry.name)
          }
          continue
        }
      }
      for (const entry of file.entries) {
        if (only && !only.has(entry.name)) continue
        winners.set(entry.name, {
          entry,
          group: file.group,
          fileName: file.fileName,
          scope: 'project'
        })
      }
    }
    if (context.threadId) {
      for (const entry of await this.dependencies.store.readThread(context.threadId)) {
        if (only && !only.has(entry.name)) continue
        winners.set(entry.name, {
          entry,
          group: '',
          fileName: 'this thread',
          scope: 'thread'
        })
      }
    }

    const environment: Record<string, string> = {}
    const entries: ProjectEnvLaunchPreviewEntry[] = []
    const disabled: ProjectEnvLaunchPreviewEntry[] = []
    for (const [name, reason] of withheld) {
      if (!winners.has(name)) skipped.push({ name, reason })
    }

    for (const [name, winner] of winners) {
      try {
        validateProcessEnvironmentVariable(name)
      } catch (error) {
        skipped.push({
          name,
          reason: error instanceof Error ? error.message : 'Name is not allowed'
        })
        continue
      }
      // A turned-off key is an explicit no. It wins over a shallower file that has
      // the same name on, because switching a key off in the nearest file is the
      // user saying this process must not receive it.
      if (winner.entry.disabled === true) {
        disabled.push({
          name,
          group: winner.group,
          fileName: winner.fileName,
          scope: winner.scope
        })
        continue
      }
      try {
        const value = await this.dependencies.secrets.resolve(winner.entry.secretRef)
        if (options.withValues) environment[name] = value
        entries.push({
          name,
          group: winner.group,
          fileName: winner.fileName,
          scope: winner.scope
        })
      } catch (error: unknown) {
        Logger.dev(`Project env "${name}" could not be resolved:`, error)
        skipped.push({ name, reason: 'Its value is no longer stored. Set it again.' })
      }
    }

    return {
      environment,
      preview: { entries: sortPreview(entries), disabled: sortPreview(disabled), skipped },
      deferred: [...deferred],
      ruleDeferred: [...ruleDeferred]
    }
  }

  private async describeFile(file: StoredProjectEnvFile): Promise<ProjectEnvFile> {
    return {
      group: file.group,
      fileName: file.fileName,
      updatedAt: file.updatedAt,
      entries: await Promise.all(
        sortEntries(file.entries).map((entry) => this.describeEntry(entry))
      ),
      ...(file.injectRule && file.injectRule.length > 0 ? { injectRule: file.injectRule } : {}),
      ...(file.layout ? { layout: file.layout } : {}),
      ...(file.importedFrom ? { importedFrom: file.importedFrom } : {}),
      ...(file.writtenTo ? { writtenTo: file.writtenTo } : {})
    }
  }

  private async describeEntry(entry: StoredProjectEnvEntry): Promise<ProjectEnvEntry> {
    const exists = await this.dependencies.secrets.exists(entry.secretRef)
    return {
      name: entry.name,
      secretRef: entry.secretRef,
      updatedAt: entry.updatedAt,
      ...(exists ? {} : { missing: true }),
      ...(entry.disabled === true ? { disabled: true } : {})
    }
  }

  /** Delete a value nothing else points at, so removing a key forgets its secret. */
  private async dropRefIfUnused(projectId: string, secretRef: string): Promise<void> {
    const files = await this.dependencies.store.readProject(projectId)
    const stillUsed = files.some((file) =>
      file.entries.some((entry) => entry.secretRef === secretRef)
    )
    if (stillUsed) return
    await this.dependencies.secrets.remove(secretRef).catch((error: unknown) => {
      Logger.dev('A project env value could not be forgotten:', error)
    })
  }

  private async requireProjectPath(projectId: string): Promise<string> {
    const path = await this.dependencies.resolveProjectPath(projectId).catch(() => null)
    if (!path) throw new Error('Project files are unavailable for this project')
    return path
  }
}

function requireValue(value: string): string {
  if (!value) throw new TypeError('A secret value must not be empty')
  if (value.length > VALUE_LIMIT) throw new TypeError('A secret value is too long')
  return value
}

/** A directory group is project-relative, posix-shaped and never escapes the root. */
function normalizeGroup(group: string): string {
  const trimmed = group
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\/+|\/+$/gu, '')
  if (!trimmed) return ''
  const segments = trimmed.split('/')
  if (segments.some((segment) => segment === '..' || segment === '.' || segment === '')) {
    throw new TypeError('An env group must be a plain project-relative directory')
  }
  return segments.join('/')
}

function requireFile(
  files: StoredProjectEnvFile[],
  group: string,
  fileName: string
): StoredProjectEnvFile {
  const file = findFile(files, group, fileName)
  if (!file) throw new Error('That env file no longer exists. Create it again.')
  return file
}

/**
 * The file one group and name stand for.
 *
 * Names are matched the way the filesystem matches them, so `.ENV` opens `.env`
 * instead of becoming a second manifest written to the same path.
 */
function findFile(
  files: readonly StoredProjectEnvFile[],
  group: string,
  fileName: string
): StoredProjectEnvFile | undefined {
  return files.find(
    (candidate) => candidate.group === group && sameEnvFileName(candidate.fileName, fileName)
  )
}

/** True when `fileName` is one of the names a group already uses. */
function isTaken(taken: readonly string[], fileName: string): boolean {
  return taken.some((candidate) => sameEnvFileName(candidate, fileName))
}

function upsertEntry(file: StoredProjectEnvFile, entry: StoredProjectEnvEntry): void {
  file.entries = file.entries.filter((candidate) => candidate.name !== entry.name)
  file.entries.push(entry)
  file.updatedAt = Date.now()
}

/** Root first, then deeper groups; inside a group, name order with `.env` first. */
function sortFiles(files: readonly StoredProjectEnvFile[]): StoredProjectEnvFile[] {
  return [...files].sort((left, right) => {
    const depth = groupDepth(left.group) - groupDepth(right.group)
    if (depth !== 0) return depth
    const group = left.group.localeCompare(right.group)
    if (group !== 0) return group
    return compareEnvFileNames(left.fileName, right.fileName)
  })
}

function groupDepth(group: string): number {
  return group ? group.split('/').length : 0
}

function sortEntries(entries: readonly StoredProjectEnvEntry[]): StoredProjectEnvEntry[] {
  return [...entries].sort((left, right) => left.name.localeCompare(right.name))
}

function sortPreview(entries: ProjectEnvLaunchPreviewEntry[]): ProjectEnvLaunchPreviewEntry[] {
  return entries.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * Every file that applies to a working directory, in the order it is applied:
 * shallower groups first, and inside one group the name order.
 *
 * A launch may answer to more than one directory: the path the shell reports and
 * the path a symlink resolves to can name the same place, and the user's env file
 * may have been filed under either. Every matching directory contributes, so a
 * project reached through a symlink still picks up the group that is really there.
 */
function groupsFor(
  files: readonly StoredProjectEnvFile[],
  relativeDirectories: readonly string[]
): StoredProjectEnvFile[] {
  const applies = files.filter(
    (file) =>
      file.group === '' ||
      relativeDirectories.some(
        (directory) => directory === file.group || directory.startsWith(`${file.group}/`)
      )
  )
  const unique = new Map(applies.map((file) => [`${file.group}\n${file.fileName}`, file]))
  return [...unique.values()].sort((left, right) => {
    const depth = groupDepth(left.group) - groupDepth(right.group)
    if (depth !== 0) return depth
    return compareEnvFileNames(left.fileName, right.fileName)
  })
}

/** Why a file contributed nothing to this launch, in the user's terms. */
function withHeldReason(file: StoredProjectEnvFile): string {
  const path = file.group ? `${file.group}/${file.fileName}` : file.fileName
  if (file.injectRule && file.injectRule.length > 0) {
    return `Only injected into the scripts ${path} names.`
  }
  const where = file.group ? `the ${file.group} directory` : 'the project root'
  return `Injected into a command run in ${where}.`
}

/** The absolute directory a launch is based in, whichever form the caller used. */
function launcherDirectory(context: LaunchEnvironmentContext, projectRoot: string): string {
  return context.directory === undefined
    ? context.cwd
    : resolve(projectRoot, ...normalizeGroup(context.directory).split('/'))
}

/** The project-relative directory of a working directory, '' at the root. */
export function projectRelativeDirectory(projectRoot: string, cwd: string): string | null {
  const rel = relative(projectRoot, cwd)
  if (!rel) return ''
  if (rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(sep).join('/')
}

/**
 * Every project-relative directory a working directory can be named by.
 *
 * A shell keeps the path the user walked (`$PWD` follows a symlink), while the env
 * files were filed by the real path the folder has on disk, or the other way round.
 * Both are returned, in the order a path should be trusted: the one the user is
 * standing in, then the one it resolves to. A directory outside the project answers
 * with nothing, which is what keeps a worktree on the directory it was opened for.
 */
export async function projectRelativeDirectories(
  projectRoot: string,
  cwd: string
): Promise<string[]> {
  const directories: string[] = []
  const remember = (directory: string | null): void => {
    if (directory !== null && !directories.includes(directory)) directories.push(directory)
  }
  remember(projectRelativeDirectory(projectRoot, cwd))
  const [realRoot, realCwd] = await Promise.all([
    realpath(projectRoot).catch(() => null),
    realpath(cwd).catch(() => null)
  ])
  if (realRoot !== null && realCwd !== null) remember(projectRelativeDirectory(realRoot, realCwd))
  return directories
}

function resolveProjectFile(projectRoot: string, projectRelativePath: string): string {
  const cleaned = projectRelativePath.trim()
  if (!cleaned || isAbsolute(cleaned)) throw new Error('Import a project-relative env file')
  const absolute = resolve(projectRoot, cleaned)
  if (absolute !== projectRoot && !absolute.startsWith(`${projectRoot}${sep}`)) {
    throw new Error('That env file is outside the project')
  }
  if (basename(absolute).startsWith('.cio-backup')) throw new Error('Import the env file itself')
  // `.cio` is the app's own ignored folder, so an env file there is a backup copy
  // rather than the project's file.
  if (cleaned.replace(/^\.\//u, '').split('/')[0] === '.cio') {
    throw new Error('Import the env file from the project, not from .cio')
  }
  return absolute
}

/**
 * Keep the previous contents of one env file.
 *
 * The copy holds plaintext, so it can never sit beside the managed file where a
 * commit could pick it up by mistake. It lives inside the project's own ignored
 * `.cio`, mirrored at the same relative location, owner-only.
 */
async function writeSecretsBackup(
  projectRoot: string,
  relativePath: string,
  contents: string
): Promise<string> {
  const relativeBackup = `${SECRETS_BACKUP_ROOT}/${relativePath}`
  const absolute = resolve(projectRoot, ...relativeBackup.split('/'))
  await mkdir(dirname(absolute), { recursive: true, mode: SECRET_DIRECTORY_MODE })
  await writePrivateFile(absolute, contents)
  return relativeBackup
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  await writeFile(path, contents, { mode: SECRET_FILE_MODE })
  // A pre-existing file keeps its old mode, so enforce owner-only on every write.
  await chmod(path, SECRET_FILE_MODE)
}

/**
 * Put the file back exactly as the user wrote it, with every imported value
 * replaced by the reference holding it. Comments, blank lines and ordering are
 * preserved, and a line nobody imported is left byte-for-byte alone.
 */
function buildRewrittenFile(
  lines: ReturnType<typeof parseProjectEnvFile>,
  references: ReadonlyMap<string, string>
): string {
  return lines
    .map((line) => {
      if (line.kind !== 'assignment') return line.text
      const reference = references.get(line.name)
      if (!reference) return line.text
      const marker = line.disabled ? `${PROJECT_ENV_DISABLED_PREFIX} ` : ''
      return `${marker}${line.name}=${projectEnvReference(reference)}`
    })
    .join('\n')
}

/**
 * Placeholder ref for the preview text only.
 *
 * The preview is built before any value is stored, so it cannot name the real ref;
 * it shows the shape the file will take, which is what the user is reviewing.
 */
function placeholderRef(name: string): string {
  return `<${name.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}>`
}
