import { createHash } from 'node:crypto'
import { APP_NAME } from '../../lib/brand'
import { BACKGROUND_AGENT_CONTROL_INSTRUCTION } from '../../lib/agent-control-policy'
import {
  AGENT_BEHAVIOR_PROMPT_MAX_LENGTH,
  DEFAULT_AGENT_BEHAVIOR_PROMPT,
  gateCuaDriverBehaviorPrompt
} from '../../lib/agent-behavior'
import type { MemoryService } from './memory-service'
import { APP_CITE_UTILITY_ID } from '../../lib/utility-ids'
import { CITE_ENTRY_LIMIT } from '../../lib/cited-work'

export interface BehaviorLayer {
  title: string
  content: string
  editable: boolean
  defaultOpen: boolean
  /** True for display-only layers that must not be sent to the harness. */
  skipInPrompt?: boolean
  /** Normalized development hash of the layer content. */
  devHash?: string
  /** Raw character count of the layer content. */
  characters?: number
  /** Heuristic token estimate (~4 characters per token). */
  estimatedTokens?: number
}

/** Attach normalized-hash and character/token accounting to a behavior layer
 *  without exposing or logging the layer content. */
function withLayerAccounting(layer: BehaviorLayer): BehaviorLayer {
  const report = layerSize(layer.content)
  return {
    ...layer,
    devHash: layerDevHash(layer.content),
    characters: report.characters,
    estimatedTokens: report.estimatedTokens
  }
}

/** Minimal driver info needed for the behavior layer display. */
export interface DriverInfo {
  id: string
  name: string
  nativeComputerUse?: boolean
}

/**
 * Mode for the Application prompt layer. Mirrors the runtime decision in
 * `ChatEngine.sendPrompt`:
 *
 * - `'brainstorm'`   the planning/spec branch sends `SPEC_BRAINSTORM_SYSTEM_PROMPT`
 *   (which already embeds the mermaid instruction).
 * - `'implement'`   the implement branch sends `SPEC_IMPLEMENT_SYSTEM_PROMPT` and
 *   excludes `MERMAID_OUTPUT_INSTRUCTION`.
 * - `'chat'`   engineering prompts are omitted. Execution scope independently decides
 *   whether Agent behavior applies; standalone Chats and ephemeral sessions receive none.
 */
export type BehaviorMode = 'brainstorm' | 'implement' | 'chat' | 'assistant'

/**
 * Runtime scope deciding whether the user-editable Agent behavior is applicable.
 *
 * `'assistant'` is its own class: an assistant run is neither a project thread nor
 * a chat, so it carries the app-owned assistant prompt instead of the
 * engineering work-ethics prompt, and its workspace is the assistant's own
 * app-storage directory rather than a project the user opened.
 */
export type BehaviorExecutionScope =
  'project-thread' | 'standalone-chat' | 'assistant' | 'ephemeral'

/**
 * How much workspace/scratch-scope guard ships in a turn's Harness layer.
 * - `'full'`: the complete `buildWorkspaceContext` block (engineering modes).
 * - `'abbreviated'`: a compact scope guard for trimmed modes that still run
 *   inside a real project directory (file-system chat, ephemeral, brainstorm,
 *   PR compose)   the control-plane guarantee is kept, not silently dropped.
 * - `'assistant'`: the assistant's own guard, which names the assistant's
 *   app-storage workspace instead of claiming a project the user never opened,
 *   and keeps the harness boundary and the citation rules.
 * - `'omitted'`: no guard at all for pure inbox chat (no project scope) and
 *   image description.
 */
export type WorkspaceScopeMode = 'full' | 'abbreviated' | 'assistant' | 'omitted'

/**
 * Collapse every whitespace run into a single space so structurally identical
 * instruction layers hash equally regardless of line wrapping or indentation.
 * Used only to derive normalized development hashes   the content itself is
 * never logged or emitted.
 */
export function normalizeLayerContent(content: string): string {
  return content.replace(/\s+/gu, ' ').trim()
}

/** Stable development hash of a layer's normalized content. */
export function layerDevHash(content: string): string {
  return createHash('sha256').update(normalizeLayerContent(content), 'utf8').digest('hex')
}

export interface LayerSizeReport {
  /** Raw character count of the layer content. */
  characters: number
  /** Heuristic token estimate (~4 characters per token) for development
   *  accounting. Does not include content. */
  estimatedTokens: number
}

/** Per-layer character/token accounting without exposing the layer content. */
export function layerSize(content: string): LayerSizeReport {
  const characters = content.length
  return { characters, estimatedTokens: Math.ceil(characters / 4) }
}

export class PromptAssembler {
  constructor(private readonly memoryService: MemoryService) {}

  async getLayers(
    projectId: string,
    threadId: string,
    projectPath: string,
    driver: DriverInfo | null,
    systemPromptConstants?: {
      SPEC_BRAINSTORM_SYSTEM_PROMPT?: string
      SPEC_IMPLEMENT_SYSTEM_PROMPT?: string
      MERMAID_OUTPUT_INSTRUCTION?: string
    },
    mode: BehaviorMode = 'implement',
    agentBehaviorPrompt = DEFAULT_AGENT_BEHAVIOR_PROMPT,
    modelKey?: string,
    executionScope: BehaviorExecutionScope = 'project-thread',
    workspaceScope: WorkspaceScopeMode = 'full',
    assistantId?: string,
    scopeBucketId?: string
  ): Promise<BehaviorLayer[]> {
    const layers: BehaviorLayer[] = []

    // Standing user rules lead the prompt so long context never buries them.
    const memory = await this.memoryService.formatCurrent(
      projectId,
      threadId,
      modelKey,
      assistantId,
      scopeBucketId
    )
    layers.push(
      withLayerAccounting({
        title: 'Memory',
        content: memory || 'No memory entries configured.',
        editable: false,
        defaultOpen: false
      })
    )

    if (workspaceScope !== 'omitted') {
      const harnessContent =
        workspaceScope === 'assistant'
          ? assistantWorkspaceGuard(driver, projectPath)
          : workspaceScope === 'abbreviated'
            ? abbreviatedWorkspaceGuard(driver, projectPath)
            : buildWorkspaceContext(driver, projectPath)
      layers.push(
        withLayerAccounting({
          title:
            workspaceScope === 'assistant'
              ? 'Assistant workspace'
              : workspaceScope === 'abbreviated'
                ? `Harness: ${driver?.name ?? 'Agent Harness'} (scope guard)`
                : `Harness: ${driver?.name ?? 'Agent Harness'}`,
          content: harnessContent,
          editable: false,
          defaultOpen: false
        })
      )
    }

    if (executionScope === 'assistant') {
      layers.push(
        withLayerAccounting({
          title: 'Agent behavior (Assistant)',
          content: normalizeAgentBehaviorPrompt(agentBehaviorPrompt),
          editable: true,
          defaultOpen: false
        })
      )
    } else if (executionScope === 'project-thread') {
      layers.push(
        withLayerAccounting({
          title: 'Agent behavior (Project thread)',
          content: gateCuaDriverBehaviorPrompt(
            normalizeAgentBehaviorPrompt(agentBehaviorPrompt),
            driver?.nativeComputerUse === true
          ),
          editable: true,
          defaultOpen: false
        })
      )
    }

    const appContent = this.buildAppLayerContent(mode, systemPromptConstants)
    layers.push(
      withLayerAccounting({
        title: `Application: CodeInOven (${modeLabel(mode)} mode)`,
        content: appContent,
        editable: false,
        defaultOpen: false
      })
    )

    return layers
  }

  /**
   * Build the Application layer content for a given mode. The runtime
   * (`ChatEngine.sendPrompt`) sends only ONE of these constants per turn, never
   * both. Showing both would mislead the user about what is actually sent.
   * Memory is a separate canonical layer and is never folded into the app layer.
   */
  private buildAppLayerContent(
    mode: BehaviorMode,
    constants?: {
      SPEC_BRAINSTORM_SYSTEM_PROMPT?: string
      SPEC_IMPLEMENT_SYSTEM_PROMPT?: string
      MERMAID_OUTPUT_INSTRUCTION?: string
    }
  ): string {
    const parts: string[] = [BACKGROUND_AGENT_CONTROL_INSTRUCTION]
    if (mode === 'implement' && constants?.SPEC_IMPLEMENT_SYSTEM_PROMPT) {
      parts.push(constants.SPEC_IMPLEMENT_SYSTEM_PROMPT)
    } else if (mode === 'brainstorm' && constants?.SPEC_BRAINSTORM_SYSTEM_PROMPT) {
      parts.push(constants.SPEC_BRAINSTORM_SYSTEM_PROMPT)
    }
    return parts.length > 0 ? parts.join('\n\n') : 'No application prompts configured.'
  }

  async getAssembledPrompt(
    projectId: string,
    threadId: string,
    projectPath: string,
    driver: DriverInfo | null,
    extraContent = '',
    systemPromptConstants?: {
      SPEC_BRAINSTORM_SYSTEM_PROMPT?: string
      SPEC_IMPLEMENT_SYSTEM_PROMPT?: string
      MERMAID_OUTPUT_INSTRUCTION?: string
    },
    mode: BehaviorMode = 'implement',
    agentBehaviorPrompt = DEFAULT_AGENT_BEHAVIOR_PROMPT,
    modelKey?: string,
    executionScope: BehaviorExecutionScope = 'project-thread',
    workspaceScope: WorkspaceScopeMode = 'full',
    assistantId?: string,
    scopeBucketId?: string
  ): Promise<string> {
    return (
      await this.getAssembledPromptWithLayers(
        projectId,
        threadId,
        projectPath,
        driver,
        extraContent,
        systemPromptConstants,
        mode,
        agentBehaviorPrompt,
        modelKey,
        executionScope,
        workspaceScope,
        assistantId,
        scopeBucketId
      )
    ).prompt
  }

  /**
   * Same assembly as `getAssembledPrompt` but also returns the accounting
   * layers so dev-only per-mode attribution can pair `layerSize` estimates
   * with provider totals without sending the parts through a second assembly.
   */
  async getAssembledPromptWithLayers(
    projectId: string,
    threadId: string,
    projectPath: string,
    driver: DriverInfo | null,
    extraContent = '',
    systemPromptConstants?: {
      SPEC_BRAINSTORM_SYSTEM_PROMPT?: string
      SPEC_IMPLEMENT_SYSTEM_PROMPT?: string
      MERMAID_OUTPUT_INSTRUCTION?: string
    },
    mode: BehaviorMode = 'implement',
    agentBehaviorPrompt = DEFAULT_AGENT_BEHAVIOR_PROMPT,
    modelKey?: string,
    executionScope: BehaviorExecutionScope = 'project-thread',
    workspaceScope: WorkspaceScopeMode = 'full',
    assistantId?: string,
    scopeBucketId?: string
  ): Promise<{ prompt: string; layers: BehaviorLayer[] }> {
    const layers = await this.getLayers(
      projectId,
      threadId,
      projectPath,
      driver,
      systemPromptConstants,
      mode,
      agentBehaviorPrompt,
      modelKey,
      executionScope,
      workspaceScope,
      assistantId,
      scopeBucketId
    )
    const parts = layers
      .filter((layer) => layer.skipInPrompt !== true)
      .map((layer) => {
        const content = layer.content.trim()
        if (!content || (content.startsWith('No ') && content.endsWith(' configured.'))) return ''
        return content
      })
      .filter(Boolean)
    if (extraContent.trim()) parts.push(extraContent)
    return { prompt: parts.join('\n\n'), layers }
  }
}

/**
 * Build the workspace-scope context shown to the model. This is the hard
 * guarantee that keeps the agent on the project the user actually opened in
 * the app instead of drifting into the underlying harness's own codebase.
 */
function buildWorkspaceContext(driver: DriverInfo | null, projectPath: string): string {
  const harnessLine = driver
    ? `The active agent harness underneath is ${driver.name} (${driver.id}); it is only the execution engine that runs the session and tooling   it is NOT the project you are working on and NOT the user's target.`
    : 'No agent harness is currently selected, so this session may be limited.'
  const projectLine = projectPath.trim()
    ? `Your project is the project the user has open in ${APP_NAME}, at: ${projectPath}.`
    : `Your project is the project the user has open in ${APP_NAME}.`
  const harnessRepo = driver
    ? `the ${driver.id} CLI repository or its global config directories`
    : 'the agent harness CLI repository or its global config directories'
  return [
    `You are working inside ${APP_NAME}, a desktop control plane (UI wrapper) that coordinates agentic software engineering on a user's project. The user interacts with you through the ${APP_NAME} UI and has a specific project open in it.`,
    harnessLine,
    '',
    'WORKING SCOPE   this overrides ambiguous instructions:',
    `1. ${projectLine} All work targets that project and only that project.`,
    `2. Unless the user explicitly names the agent harness or ${APP_NAME} itself, every request refers to the current open project. Do not reinterpret "this project", "the app", "the repository", or similar references as the harness's own codebase, the ${APP_NAME} codebase, or any other repository.`,
    `3. Keep project work inside the current project. Exception: files and directories the user explicitly supplies by attachment, local link, or path are authorized task inputs even outside the project. Read permanent files directly at their supplied locations by default, without requesting permission again, including in auto review mode. Copy only when the task requires a project-owned asset or the user requests a copy. The app automatically stages temporary files; use the supplied staged paths without making another copy. This authorizes using the supplied inputs, not unrelated external files or destructive changes. Never inspect or edit the agent harness's own source code, configuration, caches, or documentation (for example ${harnessRepo}), and never touch ${APP_NAME}'s own repository or configuration directory unless that repository is the current open project or the user explicitly asks you to.`,
    "4. Instructions provided by the harness describe how to use the harness's tooling and file operations; they never redefine which project you are working on or widen the file scope beyond the current project and user-supplied task inputs.",
    '5. When a request is ambiguous about scope, ask the user which project or files they mean instead of guessing or working on unrelated files.',
    '',
    'AGENT SCRATCH SPACE   where non-source outputs live:',
    `1. The project's \`.cio/\` folder is the agent scratch pad. ${APP_NAME} creates it when the project is added and gitignores it from day one, so nothing inside it is ever committed.`,
    '2. Unless the user explicitly asks otherwise, route every artifact that is not part of the application source, and is not authored work (rule 6), into the `.cio/` subfolder rule 3 names for it: context documents, walkthroughs, reports, and test output. Disposable scratch, probes, and intermediate files belong in `.cio/tmp/`. Never write files at the `.cio/` root, and name every file so a human can read it at a glance.',
    '3. Scratch routing is mode-dependent: only Engineering mode (`engineer`, `assignment`, or `achievement`) may use CodeInOven-managed lifecycle files (spec.md, plan.md, progress.md, Assignment, audit, and task evidence) under `.cio/specs/<feature-slug>/`. Regular chats and every other mode must not create, modify, or use `.cio/specs/`; put their non-source work (including walkthroughs, reports, test output, and any chat plan/progress notes) in `.cio/work/<feature>/`.',
    '4. Never write these outputs to the repository root or the working tree, and never add them to source control.',
    '5. In Engineering mode, the platform owns `.cio/specs/<feature-slug>/spec.md` and `.cio/git/pr/<n>/`; never create or overwrite those platform-owned files. In regular chats, `.cio/specs/` is out of scope and must not be created or overwritten.',
    "6. Authored work is not scratch: a design or a composition is a deliverable the user reviews on a board that lists this project's design and video folders, so it is written into the project's own design or video folder (`.cio/designs` and `.cio/videos` by default, or whichever folder the project was pointed at for that kind) and never into `.cio/work`, which the board does not read. A design under `.cio/work` is work the user cannot find.",
    '',
    'CITATION & SOURCE RULES   apply to every report, answer, and artifact you produce:',
    '1. Cite the source of every factual claim. Files must be cited with their project-rooted relative path, e.g. `src/app.html`   never a bare filename like `app.html` and never a full absolute filesystem path, because the relative form is what renders as a clickable citation in the app UI.',
    '2. External references must be Markdown links, e.g. `[pr issue #155](https://github.com/org/repo/pull/155)`   never bare text such as "pr issue #155".',
    '3. Never cite a source you did not inspect or retrieve; when a claim cannot be verified, state that limitation instead of padding the report with references.',
    '4. These rules govern what a claim cites, never how much the reply says. The app lists the files a turn changed in its own changes card and renders every cited path as a link, so a reply never inventories the files it touched or pastes paths to prove the work. Work the user should be able to open belongs in a citation, not in prose: activate the `' +
      APP_CITE_UTILITY_ID +
      '` capability and call `cite_report` once, with every path in the same `paths` array (up to ' +
      CITE_ENTRY_LIMIT +
      '), before the final message, and the app draws one card per entry. Never call it once per report. Name a path in prose only when the answer is about what that file contains.'
  ].join('\n')
}

/**
 * Compact workspace/scratch-scope guard for trimmed modes that still run inside
 * a real project directory. Preserves the same control-plane guarantees as the
 * full block (project scope, the `.cio/` scratch space, `.cio/specs/` boundary)
 * in a few lines instead of the full `buildWorkspaceContext`.
 */
export function abbreviatedWorkspaceGuard(driver: DriverInfo | null, projectPath: string): string {
  const harnessLine = driver
    ? `${driver.name} (${driver.id}) executes this session; it is not the user's project.`
    : 'No agent harness is selected; this session may be limited.'
  const projectLine = projectPath.trim()
    ? `The user's project is: ${projectPath}   work inside that project only.`
    : 'Work only in the project the user has open.'
  return [
    `You are working inside ${APP_NAME} on the user's project.`,
    harnessLine,
    projectLine,
    'User-supplied attachments, local links and paths are authorized inputs, including in auto review. Read permanent files directly without asking again. Copy only for required project assets or on request. The app stages temporary files; use those paths without copying again.',
    'Unless the user explicitly names the agent harness or CodeInOven itself, every request refers to the current open project and nothing else.',
    "Keep every non-source output inside the project's `.cio/` scratch space, with disposable scratch under `.cio/tmp/`; under normal scoped chat, never create or modify `.cio/specs/` (Engineer-mode lifecycle files are platform-owned).",
    "Authored designs and compositions go in the project's design or video folder so the board can list them.",
    'Cite local files as plain project-rooted relative paths, with line numbers when possible; never bare filenames, absolute paths or backticks.'
  ].join(' ')
}

/**
 * Scope guard for an assistant task.
 *
 * An assistant is neither a project thread nor a chat, so this names the assistant's
 * own workspace in app storage instead of claiming a project the user never
 * opened, and keeps the two guarantees that still apply: the harness is only the
 * execution engine, and every report cites its sources.
 */
export function assistantWorkspaceGuard(driver: DriverInfo | null, projectPath: string): string {
  const harnessLine = driver
    ? `The active agent harness underneath is ${driver.name} (${driver.id}); it is only the execution engine that runs this session   it is NOT your project or the user's target.`
    : 'No agent harness is selected; this session may be limited.'
  const workspaceLine = projectPath.trim()
    ? `Your workspace is ${projectPath}   this assistant's own app-storage directory. Work inside it only.`
    : 'Work only inside this assistant\u2019s own workspace directory.'
  return [
    harnessLine,
    workspaceLine,
    "Never read or write the user's other projects, and never inspect the agent harness's own repository or global configuration.",
    'Keep every artifact the assistant produces inside that workspace, and cite the source of every factual claim: a file by its path inside the workspace, an external reference as a Markdown link (e.g. `[issue #155](https://github.com/org/repo/pull/155)`)   never a bare URL or a bare filename.'
  ].join(' ')
}

function normalizeAgentBehaviorPrompt(prompt: string): string {
  const normalized = prompt.trim()
  if (normalized.length === 0) return DEFAULT_AGENT_BEHAVIOR_PROMPT
  return normalized.slice(0, AGENT_BEHAVIOR_PROMPT_MAX_LENGTH)
}

function modeLabel(mode: BehaviorMode): string {
  switch (mode) {
    case 'implement':
      return 'Implement'
    case 'chat':
      return 'Chat'
    case 'brainstorm':
      return 'Brainstorm'
    case 'assistant':
      return 'Assistant'
  }
}
