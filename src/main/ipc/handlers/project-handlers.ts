import { ideService } from '../../editor/ide-service'
import { dialog } from '../../system/file-dialogs'
import { app, shell, BrowserWindow, nativeImage } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, stat } from 'fs/promises'
import { basename, dirname, isAbsolute, join } from 'path'
import { atomicWrite, getConfigRoot } from '../../../lib/utils'
import { artifactPreviewPage, type ArtifactPreviewKind } from '../../../lib/artifact-preview-page'
import { posixDirname } from '../../../lib/paths'
import { Logger } from '../../system/logger'
import { resolveAutoAnswerScope } from '../../system/auto-answer-scope'
import { openWithService } from '../../system/open-with-service'
import { broadcastAutoAnswersChanged } from '../../scheduler/assistant-events'
import { sendToRenderer } from '../renderer-delivery'
import { ScopeToolService } from '../../workspaces/scope-tool-service'
import { forgetProjectJarOnDisk } from '../../browser/extensions/browser-extension-registry'
import { broadcastProjectDeletion } from '../../workspaces/project-deletion-events'
import {
  ProjectDeletionQueue,
  type ProjectDeletionJob
} from '../../workspaces/project-deletion-queue'
import {
  deleteProjectCascade,
  type ProjectDeletionDeps
} from '../../workspaces/project-deletion-service'
import { DatabaseSpaceReclaimer } from '../../database/database-space-reclaimer'
import type { ScopeToolServiceOptions } from '../../workspaces/scope-tool-service'
import { AssignmentWorkerScopeService } from '../../workspaces/assignment-worker-scope-service'
import {
  validateBoolean,
  validateBoundedString,
  validateConfirmationToken,
  validateCreateProjectInput,
  validateEntityId,
  validateScopeAdoptInput,
  validateScopeAppearancePatch,
  validateScopeCollapsePatch,
  validateScopeCreateInput,
  validateScopeLifecycleAction,
  validateScopeMergeMode,
  validateScopeOrderIds,
  validateScopeTarget,
  validateScopeWorktreeCreateInput,
  validateSourcePath,
  validateWorktreeDefaults
} from '../ipc-validation'
import {
  requireString,
  resolveGitHubRemoteIdentity,
  runGitHubMutation,
  validateStringArray,
  isRecord
} from './shared'
import { mapInBatches } from '../../../lib/bounded-work'
import { writeFilePathsToClipboard } from '../../system/file-clipboard'
import { EDITOR_IDS } from './config-helpers'
import { trustedIpcMain as ipcMain } from '../trusted-ipc-main'
import type {
  CreateProjectInput,
  DirectoryPreviewSession,
  EditorId,
  ScopeAgentConfirmationRequest,
  ScopeTarget,
  ScopeWorktreeProgress,
  ScopeWorktreeProgressEvent
} from '../../../lib/types'
import type { IpcHandlerContext } from './context'
import { sanitizeCustomSvg } from '../../../lib/custom-svg'
import { validateCustomIconImage } from '../../../lib/custom-icon'
import { randomUUID } from 'node:crypto'

/** Upper bound on one in-app "open these paths" request (a drag selection). */
const MAX_OPEN_PATHS = 64

/** Document types the directory preview can open directly at their own URL. */
const HTML_PREVIEW_PATTERN = /\.(?:html?|xhtml)$/iu

/** Resolve the native drag icon. Prefer the dragged file's own Finder icon so
 *  the drag ghost keeps the file's look; fall back to the app icon. */
async function resolveDragIcon(firstPath?: string): Promise<Electron.NativeImage> {
  if (firstPath) {
    try {
      const icon = await app.getFileIcon(firstPath, { size: 'normal' })
      if (!icon.isEmpty()) return icon
    } catch {
      // Fall back to the app icon below.
    }
  }
  const candidates = [
    join(app.getAppPath(), 'out', 'renderer', 'icon.png'),
    join(app.getAppPath(), 'src', 'renderer', 'static', 'icon.png')
  ]
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue
      const icon = nativeImage.createFromBuffer(readFileSync(candidate))
      if (!icon.isEmpty()) return icon
    } catch {
      // Try the next candidate path.
    }
  }
  throw new Error('The native file drag icon is unavailable')
}

export function registerProjectHandlers(ctx: IpcHandlerContext): void {
  const {
    storage,
    database,
    chatEngine,
    options,
    projectManager,
    scopeManager,
    scopeWorktreeService,
    projectFilesService,
    threadManager,
    editorService,
    repositoryService,
    privilegedIpc,
    privileged,
    scopeThreadLifecycle,
    gitService,
    vault,
    gitCredentialRef,
    providerForProject
  } = ctx

  ipcMain.handle('icon-library:list', () =>
    database
      .all<{ id: string; svg: string; created_at: number }>(
        'SELECT id, svg, created_at FROM custom_icons ORDER BY created_at, id'
      )
      .map((icon) => ({ id: icon.id, svg: icon.svg, createdAt: icon.created_at }))
  )
  ipcMain.handle('icon-library:add', (_, rawSvg: unknown) => {
    const svg = sanitizeCustomSvg(requireString(rawSvg, 'Custom SVG'))
    const id = randomUUID()
    const createdAt = Date.now()
    database.run(
      'INSERT INTO custom_icons(id, svg, created_at) VALUES(?, ?, ?)',
      id,
      svg,
      createdAt
    )
    return { id, svg, createdAt }
  })

  const worktreeProgressRelay =
    (event: IpcMainInvokeEvent, target: ScopeTarget) =>
    (progress: ScopeWorktreeProgress): void => {
      const payload: ScopeWorktreeProgressEvent = {
        projectId: target.projectId,
        scopeBucketId: target.scopeBucketId,
        origin: 'user',
        ...progress
      }
      sendToRenderer(event.sender, 'scope:worktree:progress', payload)
    }
  // Constructed after the scope resolver so interactive file surfaces can
  // resolve managed worktree roots instead of always reading the project root.

  const pendingScopeConfirmations = new Map<string, (approved: boolean) => void>()

  const requestScopeConfirmation = async (
    request: ScopeAgentConfirmationRequest
  ): Promise<boolean> => {
    const windows = BrowserWindow.getAllWindows().filter(
      (window) => !window.isDestroyed() && !window.webContents.isDestroyed()
    )
    if (windows.length === 0) return false
    // Held in a local because the executor's `resolve` is not in scope where the
    // expiry timer fires; this file already has a path `resolve` helper.
    let settle: ((approved: boolean) => void) | null = null
    const answer = new Promise<boolean>((resolve) => {
      settle = resolve
      pendingScopeConfirmations.set(request.requestId, resolve)
    })
    for (const window of windows) {
      sendToRenderer(window.webContents, 'scope:agentConfirmation', request)
    }
    // The dialog removes its own entry when answered; the timeout is what keeps
    // a closed or reloaded renderer from parking the agent's turn forever.
    const timeout = setTimeout(
      () => {
        if (pendingScopeConfirmations.delete(request.requestId)) {
          settle?.(false)
          // A destructive action that nobody answered denies itself. Record the
          // cancelled choice so the attention rail can tell the user what the
          // app refused on their behalf while they were away.
          const store = ctx.autoAnswerStore
          if (store) {
            store.record({
              id: request.requestId,
              kind: 'scope-confirmation',
              outcome: 'expired',
              projectId: request.projectId,
              threadId: request.threadId,
              ...resolveAutoAnswerScope(database, request.projectId, request.threadId),
              entries: [
                {
                  prompt: request.summary,
                  options: ['Confirm', 'Cancel'],
                  picked: 'Cancel'
                }
              ],
              at: Date.now()
            })
            broadcastAutoAnswersChanged(store.list())
          }
        }
      },
      Math.max(0, request.expiresAt - Date.now())
    )
    try {
      return await answer
    } finally {
      clearTimeout(timeout)
      pendingScopeConfirmations.delete(request.requestId)
    }
  }

  /** A scope change, whoever caused it, invalidates the board in every window. */
  const broadcastScopeBoardChanged: ScopeToolServiceOptions['onBoardChanged'] = (event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      sendToRenderer(window.webContents, 'scope:boardChanged', event)
    }
  }
  /** Every worktree run, from any surface, streams into the same docked job panel. */
  const broadcastWorktreeProgress: ScopeToolServiceOptions['onProgress'] = (event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      sendToRenderer(window.webContents, 'scope:worktree:progress', event)
    }
  }

  const scopeToolService = new ScopeToolService(
    scopeWorktreeService,
    scopeManager,
    projectManager,
    {
      getStatus: (projectPath) => gitService.getStatus(projectPath),
      syncWith: (projectPath, options) => gitService.syncWith(projectPath, options),
      /** The panel's own push, so an agent publishing a branch needs no credentials. */
      push: (projectPath, options) =>
        gitService.push(projectPath, {
          setUpstream: true,
          remote: options.remote,
          branch: options.branch,
          ...(options.token === undefined ? {} : { token: options.token })
        })
    },
    {
      scopeThreads: scopeThreadLifecycle,
      requestConfirmation: requestScopeConfirmation,
      onBoardChanged: broadcastScopeBoardChanged,
      onProgress: broadcastWorktreeProgress,
      resolveGitToken: async (projectId) => {
        const ref = gitCredentialRef(projectId)
        return (await vault.exists(ref)) ? await vault.resolve(ref) : undefined
      },
      /**
       * The panel's own pull request creation, opened from the scope's checkout
       * so the repository identity is the one that checkout actually pushes to.
       */
      createPullRequest: async (input) => {
        const provider = await providerForProject(input.projectId)
        if (!provider) {
          throw new Error('Configure a GitHub token first (Git panel > Credentials)')
        }
        const identity = await resolveGitHubRemoteIdentity(repositoryService, input.projectPath)
        const result = await runGitHubMutation(identity.owner, identity.repo, () =>
          provider.createPullRequest({
            owner: identity.owner,
            repo: identity.repo,
            title: input.title,
            body: input.body,
            head: input.head,
            base: input.base,
            draft: input.draft
          })
        )
        if (result.status === 'permission_required') throw new Error(result.message)
        return result.value
      },
      // An agent has no strategy chooser, so the configured `ask` resolves to
      // the safe, non-history-rewriting default.
      defaultPullStrategy: async () => {
        const preference = (await storage.getConfig()).defaultPullStrategy
        return preference === 'ask' ? 'merge' : preference
      }
    }
  )
  chatEngine?.setScopeToolService?.((input, context) => scopeToolService.execute(input, context))

  // An Assignment worker with a worktree scope of its own gets it from here, on
  // dispatch, so a worker created by the Sr. Engineer is a first-class scope on
  // the board with its own branch and setup.
  chatEngine?.setAssignmentWorkerScopeProvisioner?.(
    new AssignmentWorkerScopeService(scopeWorktreeService, scopeManager, projectManager, {
      onBoardChanged: broadcastScopeBoardChanged,
      onProgress: broadcastWorktreeProgress
    })
  )

  /** Optional trailing thread mount on `projectFiles:*` channels: when the
   *  caller browses a chat's own workspace directory it names the thread so the
   *  service resolves `chats-cwd/<threadId>` as the root. */
  function threadIdArg(threadId: unknown): string | undefined {
    return threadId === undefined ? undefined : validateEntityId(threadId, 'Thread ID')
  }

  // ─── Projects ───────────────────────────────────────────────────────────
  ipcMain.handle('project:findByPath', async (_, rawPath: unknown) => {
    const path = validateBoundedString(rawPath, 'Project path', 1, 4096)
    return projectManager.findByCanonicalPath(path)
  })

  // A file the OS handed over may already belong to a project: resolve the owning
  // project so the renderer opens it in that project's own editor (file tree,
  // scopes, save flow) instead of the standalone viewer.
  ipcMain.handle('project:findFileOwner', async (_, rawPath: unknown) => {
    const path = validateBoundedString(rawPath, 'File path', 1, 16384)
    return projectFilesService.findProjectOwner(path)
  })

  // The renderer drains the queue on mount; later hand-offs arrive as the
  // `openWith:paths` push (see main/index.ts).
  ipcMain.handle('openWith:consumePending', () => openWithService.consumePending())

  // In-app drops (the project sidebar) reuse the OS opener: main classifies the
  // paths and pushes the result back through `openWith:paths`.
  ipcMain.handle('openWith:openPaths', async (_, rawPaths: unknown) => {
    if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > MAX_OPEN_PATHS) {
      throw new TypeError(`Opened paths must be an array of 1 to ${MAX_OPEN_PATHS} paths`)
    }
    const paths = rawPaths.map((entry, index) =>
      validateBoundedString(entry, `Opened path ${index + 1}`, 1, 4096)
    )
    await openWithService.ingest(paths)
  })

  ipcMain.handle('project:create', async (_, rawInput: unknown) => {
    const input = validateCreateProjectInput(rawInput)
    const config = await storage.getConfig()
    return projectManager.createProject({
      ...input,
      threadLimit: input.threadLimit ?? config.threadLimit
    })
  })

  function deriveRepoNameFromUrl(url: string): string {
    const trimmed = url.trim().replace(/\/+$/u, '')
    if (!trimmed) return 'repo'
    const withoutQuery = trimmed.split('?')[0].split('#')[0]
    // Take after last '/' or ':' (covers git@github.com:org/repo.git)
    const lastSlash = withoutQuery.lastIndexOf('/')
    const lastColon = withoutQuery.lastIndexOf(':')
    const sepIndex = Math.max(lastSlash, lastColon)
    const segment = sepIndex >= 0 ? withoutQuery.slice(sepIndex + 1) : withoutQuery
    const withoutGit = segment.endsWith('.git') ? segment.slice(0, -4) : segment
    const sanitized = withoutGit
      .replace(/[^A-Za-z0-9._-]/gu, '-')
      .replace(/^-+/u, '')
      .replace(/-+$/u, '')
    return sanitized.length > 0 ? sanitized.slice(0, 100) : 'repo'
  }

  function validateGitCloneInput(value: unknown): { url: string; destination?: string } {
    if (typeof value !== 'object' || value === null)
      throw new TypeError('Git clone input must be an object')
    const record = value as Record<string, unknown>
    const url = record['url']
    if (typeof url !== 'string' || url.trim().length === 0)
      throw new TypeError('Git URL is required')
    if (url.length > 2048) throw new TypeError('Git URL is too long')
    if (url.includes('\0')) throw new TypeError('Git URL contains invalid characters')
    const trimmed = url.trim()
    // Allow https, http, git, ssh, and scp-like git@host:path
    const isHttps = /^https?:\/\/.+/u.test(trimmed)
    const isSsh = /^ssh:\/\/.+/u.test(trimmed)
    const isGit = /^git:\/\/.+/u.test(trimmed)
    const isScp = /^[^:]+@[^:]+:.+/u.test(trimmed) && !trimmed.includes('://')
    const isGitAt = /^git@.+/u.test(trimmed)
    if (!(isHttps || isSsh || isGit || isScp || isGitAt)) {
      throw new TypeError('Git URL must be a valid https:// or ssh (git@host:owner/repo) URL')
    }
    const destination = record['destination']
    if (destination !== undefined) {
      if (typeof destination !== 'string' || destination.trim().length === 0)
        throw new TypeError('Destination must be a non-empty path')
      if (destination.length > 4096) throw new TypeError('Destination path is too long')
      if (destination.includes('\0')) throw new TypeError('Destination contains invalid characters')
      if (!isAbsolute(destination)) throw new TypeError('Destination must be an absolute path')
    }
    return {
      url: trimmed,
      destination: typeof destination === 'string' ? destination.trim() : undefined
    }
  }

  ipcMain.handle('dialog:pickCloneDestination', async () => {
    try {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
      if (win && !win.isFocused()) win.focus()
      const defaultPath = join(getConfigRoot(), 'projects-gh')
      await mkdir(defaultPath, { recursive: true })
      const config = await storage.getConfig()
      const options: Electron.OpenDialogOptions = {
        title: 'Select Clone Destination',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: config.lastFolderDialogPath || defaultPath
      }
      const result = win
        ? await dialog.showOpenDialog(win, options)
        : await dialog.showOpenDialog(options)
      if (result.canceled || result.filePaths.length === 0) return null
      const chosen = result.filePaths[0]
      await privilegedIpc.registerUserSelectedRoot(chosen)
      return chosen
    } catch (error) {
      Logger.error('dialog:pickCloneDestination failed:', error)
      return null
    }
  })

  ipcMain.handle('git:defaultClonePath', async (_, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0)
      throw new TypeError('Git URL is required')
    const repoName = deriveRepoNameFromUrl(rawUrl)
    const defaultPath = join(getConfigRoot(), 'projects-gh', repoName)
    return defaultPath
  })

  ipcMain.handle('git:cloneHandoff', async (_, rawInput: unknown) => {
    const { url, destination } = validateGitCloneInput(rawInput)
    const repoName = deriveRepoNameFromUrl(url)
    const resolvedDestination = destination ?? join(getConfigRoot(), 'projects-gh', repoName)
    // Ensure the projects-gh parent exists
    await mkdir(join(getConfigRoot(), 'projects-gh'), { recursive: true })
    // Guard against cloning into an existing non-empty directory
    try {
      const statResult = await stat(resolvedDestination)
      if (statResult.isDirectory()) {
        const entries = await import('fs/promises').then((m) => m.readdir(resolvedDestination))
        if (entries.length > 0)
          throw new Error(`Destination already exists and is not empty: ${resolvedDestination}`)
      } else {
        throw new Error(`Destination already exists and is not a directory: ${resolvedDestination}`)
      }
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        // Destination does not exist   git clone will create it
      } else {
        throw error
      }
    }
    await privilegedIpc.registerUserSelectedRoot(dirname(resolvedDestination))
    await privilegedIpc.registerUserSelectedRoot(resolvedDestination)
    return {
      command: 'git',
      args: ['clone', url, resolvedDestination],
      destination: resolvedDestination,
      repoName
    }
  })
  if (!options.hydrationHandlersRegistered) {
    ipcMain.handle('project:get', (_, projectId: string) => projectManager.getProject(projectId))
    ipcMain.handle('project:list', async () => {
      const projects = await projectManager.listProjects()
      // Search builds its index on demand. Listing projects must not scan
      // every checkout or start watchers on memory-constrained machines.
      return projects
    })
    ipcMain.handle('project:ensureInbox', () => projectManager.ensureInboxProject())
    ipcMain.handle('scope:get', (_, projectId: unknown) =>
      scopeManager.getBoardViaWorker(validateEntityId(projectId, 'Project ID'))
    )
  }
  ipcMain.handle('scope:updateLayout', (_, projectId: unknown, orderedIds: unknown) =>
    scopeManager.updateLayout(
      validateEntityId(projectId, 'Project ID'),
      validateScopeOrderIds(orderedIds)
    )
  )
  ipcMain.handle(
    'scope:updateAppearance',
    (_, projectId: unknown, bucketId: unknown, patch: unknown) =>
      scopeManager.updateAppearance(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(bucketId, 'Scope bucket ID'),
        validateScopeAppearancePatch(patch)
      )
  )
  ipcMain.handle(
    'scope:updateCollapse',
    (_, projectId: unknown, bucketId: unknown, patch: unknown) =>
      scopeManager.updateCollapse(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(bucketId, 'Scope bucket ID'),
        validateScopeCollapsePatch(patch)
      )
  )
  ipcMain.handle('scope:create', (_, projectId: unknown, input: unknown) => {
    const validated = validateScopeCreateInput(input)
    return scopeManager.createBucket(validateEntityId(projectId, 'Project ID'), validated)
  })
  ipcMain.handle(
    'scope:setArchive',
    (_, projectId: unknown, bucketId: unknown, archived: unknown) =>
      scopeManager.setArchive(
        validateEntityId(projectId, 'Project ID'),
        validateEntityId(bucketId, 'Scope bucket ID'),
        validateBoolean(archived, 'Archived')
      )
  )
  ipcMain.handle('scope:delete', (_, projectId: unknown, bucketId: unknown) =>
    scopeManager.deleteBucket(
      validateEntityId(projectId, 'Project ID'),
      validateEntityId(bucketId, 'Scope bucket ID')
    )
  )
  ipcMain.handle('scope:setPinned', (_, projectId: unknown, bucketId: unknown, pinned: unknown) =>
    scopeManager.setPinned(
      validateEntityId(projectId, 'Project ID'),
      validateEntityId(bucketId, 'Scope bucket ID'),
      validateBoolean(pinned, 'Pinned')
    )
  )
  ipcMain.handle('scope:setWorktreeDefaults', (_, projectId: unknown, defaults: unknown) =>
    scopeManager.setWorktreeDefaults(
      validateEntityId(projectId, 'Project ID'),
      validateWorktreeDefaults(defaults)
    )
  )
  // The user's answer to a destructive scope action an agent asked for. The
  // agent's tool call is parked until this lands, so an unknown or already
  // expired request is a no-op rather than an error the renderer has to handle.
  ipcMain.handle('scope:agentConfirmationRespond', (_, requestId: unknown, approved: unknown) => {
    // Both inputs are validated before the map is touched: a rejected payload
    // must leave the entry in place so the request's own expiry can still deny
    // it, instead of orphaning the resolver and parking the agent's call.
    const id = validateEntityId(requestId, 'Confirmation ID')
    const decision = validateBoolean(approved, 'Approval')
    const settle = pendingScopeConfirmations.get(id)
    if (!settle) return
    pendingScopeConfirmations.delete(id)
    settle(decision)
  })
  ipcMain.handle('scope:worktree:create', (event, target: unknown, input: unknown) => {
    const validatedTarget = validateScopeTarget(target)
    const validatedInput = validateScopeWorktreeCreateInput(input)
    return scopeWorktreeService.createManagedWorktree(
      validatedTarget,
      validatedInput,
      worktreeProgressRelay(event, validatedTarget)
    )
  })
  ipcMain.handle('scope:worktree:sourceInfo', (_, projectId: unknown) =>
    scopeWorktreeService.sourceInfo(validateEntityId(projectId, 'Project ID'))
  )
  ipcMain.handle('scope:worktree:health', (_, target: unknown) =>
    scopeWorktreeService.health(validateScopeTarget(target))
  )
  ipcMain.handle('scope:worktree:repair', (_, target: unknown) =>
    scopeWorktreeService.repair(validateScopeTarget(target))
  )
  ipcMain.handle('scope:worktree:detectAdopt', (_, projectId: unknown, sourcePath: unknown) =>
    scopeWorktreeService.detectAdoptable(
      validateEntityId(projectId, 'Project ID'),
      validateSourcePath(sourcePath)
    )
  )
  ipcMain.handle('scope:worktree:adopt', (event, target: unknown, input: unknown) => {
    const validatedTarget = validateScopeTarget(target)
    const validatedInput = validateScopeAdoptInput(input)
    return scopeWorktreeService.adoptWorktree(
      validatedTarget,
      validatedInput,
      worktreeProgressRelay(event, validatedTarget)
    )
  })
  ipcMain.handle('scope:worktree:preflight', (_, action: unknown, target: unknown) =>
    scopeWorktreeService.preflight(
      validateScopeLifecycleAction(action),
      validateScopeTarget(target)
    )
  )
  ipcMain.handle(
    'scope:worktree:confirmDetach',
    (_, target: unknown, confirmationId: unknown, force: unknown) =>
      scopeWorktreeService.confirmDetach(
        validateScopeTarget(target),
        validateConfirmationToken(confirmationId),
        validateBoolean(force, 'Force detach')
      )
  )
  ipcMain.handle(
    'scope:worktree:confirmRemove',
    (_, target: unknown, confirmationId: unknown, force: unknown) =>
      scopeWorktreeService.confirmRemoveWorktree(
        validateScopeTarget(target),
        validateConfirmationToken(confirmationId),
        validateBoolean(force, 'Force')
      )
  )
  ipcMain.handle(
    'scope:worktree:confirmDeleteBranch',
    (_, target: unknown, confirmationId: unknown) =>
      scopeWorktreeService.confirmDeleteBranch(
        validateScopeTarget(target),
        validateConfirmationToken(confirmationId)
      )
  )
  ipcMain.handle('scope:worktree:retrySetup', (event, target: unknown, options: unknown) => {
    const validatedTarget = validateScopeTarget(target)
    const input = options === undefined ? undefined : (options as Record<string, unknown>)
    const runSetup = input === undefined ? true : validateBoolean(input.runSetup, 'Run setup')
    return scopeWorktreeService.runSetupFromFailure(
      validatedTarget,
      { runSetup },
      worktreeProgressRelay(event, validatedTarget)
    )
  })
  ipcMain.handle(
    'scope:worktree:confirmDeleteScope',
    (_, target: unknown, confirmationId: unknown, deleteBranch: unknown) =>
      scopeWorktreeService.confirmDeleteScope(
        validateScopeTarget(target),
        validateConfirmationToken(confirmationId),
        validateBoolean(deleteBranch, 'Delete branch')
      )
  )
  ipcMain.handle(
    'scope:worktree:mergePreflight',
    (_, target: unknown, mergeTarget: unknown, mode: unknown) =>
      scopeWorktreeService.mergePreflight(
        validateScopeTarget(target),
        validateScopeTarget(mergeTarget),
        validateScopeMergeMode(mode)
      )
  )
  ipcMain.handle(
    'scope:worktree:confirmMerge',
    (_, target: unknown, mergeTarget: unknown, mode: unknown, confirmationId: unknown) =>
      scopeWorktreeService.confirmMerge(
        validateScopeTarget(target),
        validateScopeTarget(mergeTarget),
        validateScopeMergeMode(mode),
        validateConfirmationToken(confirmationId)
      )
  )
  ipcMain.handle(
    'project:update',
    async (_, projectId: string, input: Partial<CreateProjectInput>) => {
      const validatedInput = { ...input }
      if ('customSvg' in input) {
        if (input.customSvg === null) validatedInput.customSvg = undefined
        else if (typeof input.customSvg === 'string') {
          validatedInput.customSvg = sanitizeCustomSvg(input.customSvg)
        } else if (input.customSvg !== undefined) {
          throw new TypeError('Project custom SVG must be text')
        }
      }
      const project = await projectManager.updateProject(projectId, validatedInput)
      projectFilesService.invalidateProject(projectId)
      return project
    }
  )
  // Every project deletion goes through one sequential queue: twenty accepted
  // requests must never become twenty concurrent database writers and filesystem
  // walks, which is exactly what froze the app. The reclaimer is its opposite
  // half, handing the freed pages back in bounded steps once the queue is idle.
  // Read through a closure: the queue is declared just below, and the reclaimer
  // only ever asks its busy state after both exist.
  const spaceReclaimer = new DatabaseSpaceReclaimer({
    incrementalVacuum: (pages) => database.incrementalVacuum(pages),
    isBusy: () => !deletionQueue.isIdle
  })
  const deletionDeps: ProjectDeletionDeps = {
    projectManager,
    threadManager,
    scopeManager,
    projectFilesService,
    browser: () => options.browser?.() ?? null,
    designService: options.designService,
    forgetProjectJar: (projectId) => forgetProjectJarOnDisk(storage, projectId),
    onFreedSpace: () => spaceReclaimer.noteFreedSpace()
  }
  const deletionQueue = new ProjectDeletionQueue(async (job) => {
    broadcastProjectDeletion({ projectId: job.projectId, status: 'started' })
    try {
      await deleteProjectCascade(deletionDeps, job, broadcastProjectDeletion)
      broadcastProjectDeletion({ projectId: job.projectId, status: 'deleted' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      Logger.error('Project deletion failed', { projectId: job.projectId, error: message })
      broadcastProjectDeletion({ projectId: job.projectId, status: 'failed', error: message })
    }
  })
  ipcMain.handle('project:delete', (_, projectId: unknown, deleteOptions?: unknown) => {
    const validProjectId = validateEntityId(projectId, 'Project ID')
    // Optional folder erasure runs FIRST inside the cascade and gates every
    // other step: if the filesystem delete fails, the project stays fully intact
    // in CodeInOven and the renderer puts its row back.
    const deleteFolder =
      isRecord(deleteOptions) && deleteOptions.deleteFolder !== undefined
        ? validateBoolean(deleteOptions.deleteFolder, 'Delete folder')
        : false
    const job: ProjectDeletionJob = { projectId: validProjectId, deleteFolder }
    // Answer at once. The renderer greyed the row before it asked and follows
    // the rest on the `project:deletion` event, so no window ever waits on
    // seconds of filesystem and database work.
    void deletionQueue.enqueue(job)
  })
  if (!options.hydrationHandlersRegistered) {
    ipcMain.handle('project:getIcon', (_, projectId: string) =>
      projectManager.getIconDataUrl(projectId)
    )
  }
  ipcMain.handle('project:setIcon', (_, projectId: unknown, rawImage: unknown) =>
    projectManager.setIcon(
      validateEntityId(projectId, 'Project ID'),
      validateCustomIconImage(rawImage)
    )
  )
  ipcMain.handle('project:clearIcon', (_, projectId: string) => projectManager.clearIcon(projectId))
  ipcMain.handle('project:setPinned', (_, projectId: unknown, pinned: unknown) =>
    projectManager.setPinned(
      validateEntityId(projectId, 'Project ID'),
      validateBoolean(pinned, 'Pinned')
    )
  )
  ipcMain.handle('project:setHasDeployments', (_, projectId: unknown, hasDeployments: unknown) =>
    projectManager.setHasDeployments(
      validateEntityId(projectId, 'Project ID'),
      validateBoolean(hasDeployments, 'Has deployments')
    )
  )
  ipcMain.handle('project:reorder', (_, orderedIds: unknown) =>
    projectManager.reorderProjects(validateStringArray(orderedIds, 'Ordered IDs'))
  )
  ipcMain.handle(
    'projectFiles:list',
    (
      _,
      projectId: unknown,
      relativeDirectory: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      const validatedProjectId = validateEntityId(projectId, 'Project ID')
      const directory = requireString(relativeDirectory, 'Project directory', true)
      return projectFilesService.listDirectory(
        validatedProjectId,
        directory,
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
    }
  )
  const ide = ideService
  ctx.updaterService?.setEditorActivitySource(() => ide.hasOpenDocuments)
  app.on('before-quit', () => ide.stop())
  ipcMain.handle(
    'projectFiles:ide',
    async (
      event: IpcMainInvokeEvent,
      projectId: unknown,
      input: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      // Progress only ever travels away from the worker, so the window that
      // asked is the one the service remembers for it.
      ide.attachRenderer(event.sender)
      if (!input || typeof input !== 'object') throw new TypeError('Invalid IDE request')
      const value = input as Record<string, unknown>
      const actions = [
        'inventory',
        'install',
        'check',
        'sync',
        'close',
        'cancel',
        'definition',
        'references',
        'hover',
        'capabilities',
        'grep',
        'completion',
        'resolveCompletion',
        'codeActions',
        'applyCodeAction'
      ] as const
      const action = actions.find((action) => action === value.action)
      if (!action) throw new TypeError('Invalid IDE action')
      const owner = requireString(value.owner, 'IDE owner')
      if (owner.length > 100) throw new TypeError('Invalid IDE owner')
      const path = requireString(
        value.path,
        'IDE path',
        action === 'install' ||
          action === 'inventory' ||
          action === 'check' ||
          action === 'grep' ||
          action === 'close' ||
          action === 'cancel'
      )
      const text =
        value.text === undefined ? undefined : requireString(value.text, 'IDE text', true)
      const query =
        value.query === undefined ? undefined : requireString(value.query, 'IDE query', true)
      if (value.caseSensitive !== undefined && typeof value.caseSensitive !== 'boolean')
        throw new TypeError('Invalid IDE case sensitivity')
      if (
        (text?.length ?? 0) > 2 * 1024 * 1024 ||
        (query?.length ?? 0) > 1000 ||
        path.length > 4096
      )
        throw new TypeError('IDE request exceeds limits')
      const position = (value: unknown): number | undefined => {
        if (value === undefined) return undefined
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
          throw new TypeError('Invalid IDE position')
        return value
      }
      const triggerKind = value.triggerKind === undefined ? undefined : position(value.triggerKind)
      if (triggerKind !== undefined && (triggerKind < 1 || triggerKind > 3))
        throw new TypeError('Invalid IDE completion trigger')
      const triggerCharacter =
        value.triggerCharacter === undefined
          ? undefined
          : requireString(value.triggerCharacter, 'IDE trigger character')
      if ((triggerCharacter?.length ?? 0) > 4) throw new TypeError('Invalid IDE trigger character')
      // A resolve or apply sends the server's own object back. It is bounded and
      // must serialise, because it crosses two process boundaries unchanged.
      let payload: unknown
      if (value.payload !== undefined) {
        const serialized = JSON.stringify(value.payload)
        if (serialized === undefined || serialized.length > 256_000)
          throw new TypeError('IDE payload exceeds limits')
        payload = value.payload
      }
      return ide.request(
        action === 'inventory' ||
          action === 'install' ||
          action === 'check' ||
          action === 'close' ||
          action === 'cancel'
          ? ''
          : await projectFilesService.ideRoot(
              validateEntityId(projectId, 'Project ID'),
              scopeBucketId === undefined
                ? undefined
                : validateEntityId(scopeBucketId, 'Scope bucket ID'),
              threadIdArg(threadId)
            ),
        {
          owner,
          serverId:
            value.serverId === undefined
              ? undefined
              : validateEntityId(value.serverId, 'Language server ID'),
          action,
          path,
          text,
          query,
          caseSensitive: value.caseSensitive === true,
          line: position(value.line),
          character: position(value.character),
          triggerKind,
          triggerCharacter,
          payload
        },
        (await storage.getConfig()).ideLanguageServers
      )
    }
  )
  ipcMain.handle(
    'projectFiles:search',
    (
      _,
      projectId: unknown,
      query: unknown,
      category: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      if (category !== 'all' && category !== 'rules') {
        throw new TypeError('Project file search category must be all or rules')
      }
      return projectFilesService.searchFiles(
        validateEntityId(projectId, 'Project ID'),
        requireString(query, 'Project file search query', true),
        category,
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
    }
  )
  ipcMain.handle(
    'projectFiles:resolveCitationPaths',
    (_, projectId: unknown, candidates: unknown, scopeBucketId?: unknown, threadId?: unknown) =>
      projectFilesService.resolveCitationPaths(
        validateEntityId(projectId, 'Project ID'),
        validateStringArray(candidates, 'Citation paths'),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  ipcMain.handle('projectFiles:resolveExternalCitationPaths', (_, absolutePaths: unknown) =>
    projectFilesService.resolveExternalCitationPaths(
      validateStringArray(absolutePaths, 'Absolute citation paths')
    )
  )
  ipcMain.handle(
    'projectFiles:create',
    (
      _,
      projectId: unknown,
      relativeDirectory: unknown,
      name: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) =>
      projectFilesService.createFile(
        validateEntityId(projectId, 'Project ID'),
        requireString(relativeDirectory, 'Project directory', true),
        requireString(name, 'File name'),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  ipcMain.handle(
    'projectFiles:createDirectory',
    (
      _,
      projectId: unknown,
      relativeDirectory: unknown,
      name: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) =>
      projectFilesService.createDirectory(
        validateEntityId(projectId, 'Project ID'),
        requireString(relativeDirectory, 'Project directory', true),
        requireString(name, 'Folder name'),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  ipcMain.handle(
    'projectFiles:delete',
    async (
      _,
      projectId: unknown,
      relativePath: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      const validatedProjectId = validateEntityId(projectId, 'Project ID')
      const validatedScopeBucketId =
        scopeBucketId === undefined ? undefined : validateEntityId(scopeBucketId, 'Scope bucket ID')
      const target = await projectFilesService.resolveForTrash(
        validatedProjectId,
        requireString(relativePath, 'Project file path'),
        validatedScopeBucketId,
        threadIdArg(threadId)
      )
      await shell.trashItem(target)
      projectFilesService.invalidateProject(validatedProjectId, validatedScopeBucketId)
    }
  )
  ipcMain.handle(
    'projectFiles:info',
    (_, projectId: unknown, relativePath: unknown, scopeBucketId?: unknown, threadId?: unknown) =>
      projectFilesService.getInfo(
        validateEntityId(projectId, 'Project ID'),
        requireString(relativePath, 'Project file path'),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  // Copy project entries to the OS clipboard as the files they are, so the copy
  // can leave the app (Finder, Mail, another editor), while the same payload
  // keeps the `@tag` text an in-app composer turns into a file reference.
  ipcMain.handle(
    'projectFiles:copyToClipboard',
    async (
      _,
      projectId: unknown,
      relativePaths: unknown,
      text: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      const validatedProjectId = validateEntityId(projectId, 'Project ID')
      const paths = validateStringArray(relativePaths, 'Project file paths')
      const clipboardText = requireString(text, 'Clipboard text', true)
      const validatedScopeBucketId =
        scopeBucketId === undefined ? undefined : validateEntityId(scopeBucketId, 'Scope bucket ID')
      const validatedThreadId = threadIdArg(threadId)
      // Absolute paths are resolved here rather than in the renderer: one round
      // trip and a bounded batch of stats beats a stat per entry over IPC for a
      // large selection.
      const absolutePaths = await mapInBatches(paths, 8, async (path) => {
        try {
          const info = await projectFilesService.getInfo(
            validatedProjectId,
            path,
            validatedScopeBucketId,
            validatedThreadId
          )
          return info.absolutePath
        } catch {
          // An entry that vanished between the copy and this write still belongs
          // in the tags; it just has no file to hand the OS.
          return null
        }
      })
      await writeFilePathsToClipboard(
        absolutePaths.filter((path): path is string => typeof path === 'string'),
        clipboardText
      )
    }
  )
  ipcMain.handle(
    'projectFiles:directorySize',
    (_, projectId: unknown, relativePath: unknown, scopeBucketId?: unknown, threadId?: unknown) =>
      projectFilesService.directorySize(
        validateEntityId(projectId, 'Project ID'),
        requireString(relativePath, 'Project file path'),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  ipcMain.handle(
    'directoryPreview:open',
    async (
      _,
      projectId: unknown,
      relativePath: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ): Promise<DirectoryPreviewSession> => {
      const previews = options.directoryPreviewService
      if (!previews) throw new TypeError('Directory preview is unavailable')
      const validatedProjectId = validateEntityId(projectId, 'Project ID')
      const validatedScopeBucketId =
        scopeBucketId === undefined ? undefined : validateEntityId(scopeBucketId, 'Scope bucket ID')
      const requested = requireString(relativePath, 'Preview path', true)
      if (requested === '') {
        // The mount root itself: `getInfo` rejects an empty relative path, so
        // it is resolved through the scope authority directly.
        const registration = await previews.open(
          await projectFilesService.resolveMountRoot(
            validatedProjectId,
            validatedScopeBucketId,
            threadIdArg(threadId)
          )
        )
        return { url: registration.url, directory: '', entryFile: null }
      }
      const info = await projectFilesService.getInfo(
        validatedProjectId,
        requested,
        validatedScopeBucketId,
        threadIdArg(threadId)
      )
      const entryFile =
        info.kind === 'file' && HTML_PREVIEW_PATTERN.test(info.name) ? info.name : null
      if (info.kind !== 'directory' && !entryFile) {
        throw new TypeError('Only a directory or an HTML file can be opened in the browser')
      }
      // A single file is served from the origin root of its own directory, so
      // that the file's relative and root-absolute asset URLs resolve exactly
      // as they would in a plain static host.
      const registration = await previews.open(
        info.kind === 'directory' ? info.absolutePath : dirname(info.absolutePath)
      )
      return {
        url: entryFile ? `${registration.url}${encodeURIComponent(entryFile)}` : registration.url,
        directory: info.kind === 'directory' ? info.path : posixDirname(info.path),
        entryFile
      }
    }
  )
  /**
   * Serve one inline artifact as a page of its own and return the URL to open.
   *
   * The artifact is a fence in a message, so it has no file on disk and no URL.
   * Main turns its source into the page it should be and holds it on the artifact
   * preview origin, which gives the thread browser a real document with the
   * artifact's own scripts and styles while the page stays out of the app's own
   * surface.
   */
  ipcMain.handle(
    'artifactPreview:open',
    async (_, kind: unknown, code: unknown): Promise<{ url: string }> => {
      const previews = options.artifactPreviewService
      if (!previews) throw new TypeError('Artifact preview is unavailable')
      if (kind !== 'html' && kind !== 'svg') {
        throw new TypeError('Artifact kind must be html or svg')
      }
      const artifactKind: ArtifactPreviewKind = kind
      // The renderer refuses an artifact past its own budget, so this bound only
      // stops a broken caller from handing the main process an unbounded page.
      const source = validateBoundedString(code, 'Artifact source', 1, 512_000)
      return { url: await previews.publish(artifactPreviewPage(artifactKind, source)) }
    }
  )
  privileged(
    'projectFiles:openInEditor',
    async (
      _event,
      projectId: unknown,
      relativePath: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      const config = await storage.getConfig()
      const target = await projectFilesService.resolveForExternalEditor(
        validateEntityId(projectId, 'Project ID'),
        requireString(relativePath, 'Project file path'),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
      await editorService.openInEditor(config.preferredEditor, target, 'file')
    }
  )
  privileged(
    'projectFiles:openInEditorWith',
    async (
      _event,
      projectId: unknown,
      relativePath: unknown,
      editorId: unknown,
      scopeBucketId?: unknown
    ) => {
      if (typeof editorId !== 'string' || !EDITOR_IDS.has(editorId as EditorId)) {
        throw new TypeError('Unknown editor')
      }
      const target = await projectFilesService.resolveForExternalEditor(
        validateEntityId(projectId, 'Project ID'),
        requireString(relativePath, 'Project file path'),
        scopeBucketId === undefined ? undefined : validateEntityId(scopeBucketId, 'Scope bucket ID')
      )
      await editorService.openInEditor(editorId as EditorId, target, 'file')
    }
  )
  ipcMain.handle(
    'projectFiles:read',
    async (
      _,
      projectId: unknown,
      relativePath: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      // Read failures (binary files, size limits, missing paths) are surfaced
      // gracefully by renderer call sites; returning null avoids a noisy
      // main-process "Error occurred in handler" log for every expected case.
      try {
        return await projectFilesService.readText(
          validateEntityId(projectId, 'Project ID'),
          requireString(relativePath, 'Project file path'),
          scopeBucketId === undefined
            ? undefined
            : validateEntityId(scopeBucketId, 'Scope bucket ID'),
          threadIdArg(threadId)
        )
      } catch {
        return null
      }
    }
  )
  ipcMain.handle(
    'projectFiles:rename',
    (
      _,
      projectId: unknown,
      relativePath: unknown,
      name: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) =>
      projectFilesService.renameEntry(
        validateEntityId(projectId, 'Project ID'),
        requireString(relativePath, 'Project file path'),
        requireString(name, 'File name'),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  ipcMain.handle(
    'projectFiles:paste',
    (
      _,
      sourceProjectId: unknown,
      sourcePath: unknown,
      destinationProjectId: unknown,
      destinationDirectory: unknown,
      mode: unknown,
      sourceScopeBucketId?: unknown,
      destinationScopeBucketId?: unknown,
      sourceThreadId?: unknown,
      destinationThreadId?: unknown
    ) => {
      if (mode !== 'copy' && mode !== 'move') {
        throw new TypeError('Project file transfer mode must be copy or move')
      }
      return projectFilesService.pasteEntry(
        validateEntityId(sourceProjectId, 'Project ID'),
        requireString(sourcePath, 'Source file path'),
        validateEntityId(destinationProjectId, 'Project ID'),
        requireString(destinationDirectory, 'Destination directory', true),
        mode,
        sourceScopeBucketId === undefined
          ? undefined
          : validateEntityId(sourceScopeBucketId, 'Scope bucket ID'),
        destinationScopeBucketId === undefined
          ? undefined
          : validateEntityId(destinationScopeBucketId, 'Scope bucket ID'),
        threadIdArg(sourceThreadId),
        threadIdArg(destinationThreadId)
      )
    }
  )
  ipcMain.handle(
    'projectFiles:importPaths',
    (
      _,
      projectId: unknown,
      sourcePaths: unknown,
      destinationDirectory: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) =>
      projectFilesService.importPaths(
        validateEntityId(projectId, 'Project ID'),
        validateStringArray(sourcePaths, 'Import source paths'),
        requireString(destinationDirectory, 'Destination directory', true),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  ipcMain.handle(
    'projectFiles:dropPaths',
    (
      _,
      projectId: unknown,
      sourcePaths: unknown,
      destinationDirectory: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) =>
      projectFilesService.dropPaths(
        validateEntityId(projectId, 'Project ID'),
        validateStringArray(sourcePaths, 'Dropped paths'),
        requireString(destinationDirectory, 'Destination directory', true),
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
  )
  ipcMain.on(
    'projectFiles:startDrag',
    (
      event,
      projectId: unknown,
      relativePaths: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      void (async () => {
        try {
          const paths = await projectFilesService.resolveForDrag(
            validateEntityId(projectId, 'Project ID'),
            validateStringArray(relativePaths, 'Dragged paths'),
            scopeBucketId === undefined
              ? undefined
              : validateEntityId(scopeBucketId, 'Scope bucket ID'),
            threadIdArg(threadId)
          )
          if (paths.length === 0) throw new Error('No files are available to drag')
          const icon = await resolveDragIcon(paths[0])
          event.sender.startDrag({ file: paths[0], files: paths, icon })
          Logger.dev('Native file drag started', { files: paths.length })
        } catch (error) {
          Logger.error('Could not start native file drag', error)
        }
      })()
    }
  )
  ipcMain.handle(
    'projectFiles:save',
    (
      _,
      projectId: unknown,
      relativePath: unknown,
      content: unknown,
      expectedRevision: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      const revision = requireString(expectedRevision, 'Project file revision')
      if (!/^[a-f0-9]{64}$/u.test(revision)) {
        throw new TypeError('Project file revision must be a SHA-256 digest')
      }
      return projectFilesService
        .writeText(
          validateEntityId(projectId, 'Project ID'),
          requireString(relativePath, 'Project file path'),
          requireString(content, 'Project file content', true),
          revision,
          scopeBucketId === undefined
            ? undefined
            : validateEntityId(scopeBucketId, 'Scope bucket ID'),
          threadIdArg(threadId)
        )
        .then((result) => {
          // The user saved this file themselves   record it so a concurrent
          // agent turn's file-changes card never claims their edit.
          chatEngine?.recordUserFileSave(
            validateEntityId(projectId, 'Project ID'),
            requireString(relativePath, 'Project file path')
          )
          return result
        })
    }
  )
  ipcMain.handle(
    'projectFiles:saveAs',
    async (
      _,
      projectId: unknown,
      relativePath: unknown,
      scopeBucketId?: unknown,
      threadId?: unknown
    ) => {
      const safeRelativePath = requireString(relativePath, 'Project file path')
      const textFile = await projectFilesService.readText(
        validateEntityId(projectId, 'Project ID'),
        safeRelativePath,
        scopeBucketId === undefined
          ? undefined
          : validateEntityId(scopeBucketId, 'Scope bucket ID'),
        threadIdArg(threadId)
      )
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null
      const options: Electron.SaveDialogOptions = {
        title: 'Save file as',
        defaultPath: basename(safeRelativePath),
        filters: [{ name: 'All Files', extensions: ['*'] }]
      }
      const result = win
        ? await dialog.showSaveDialog(win, options)
        : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return null
      await atomicWrite(result.filePath, textFile.content)
      return result.filePath
    }
  )
  ipcMain.handle('repository:preflight', (_, projectPath: string) =>
    repositoryService.preflight(projectPath)
  )
  ipcMain.handle('repository:init', (_, projectPath: string) =>
    repositoryService.initialize(projectPath)
  )
  ipcMain.handle('repository:remoteOrigin', (_, projectPath: string) =>
    repositoryService.getRemoteOrigin(projectPath)
  )
}
