import { trustedIpcMain as ipcMain } from './trusted-ipc-main'
import { BrowserWindow } from 'electron'
import { sendToRenderer } from './renderer-delivery'
import type {
  UtilityBundleInstallRequest,
  UtilityCredentialInput,
  UtilityDefinition,
  UtilityDefinitionInput,
  UtilityDefinitionPatch,
  UtilityResolutionContext,
  UtilityScope,
  UtilitySearchOptions
} from '../../lib/types'
import { validateEntityId } from './ipc-validation'
import { validateTargetEnvironmentVariable } from '../../lib/secret-names'
import { SecretsService } from '../secrets/secrets-service'
import type { StorageEngine } from '../storage/storage-engine'
import { UtilityRegistryService } from '../utilities/utility-registry-service'
import type { UtilityScopeFootprintService } from '../utilities/utility-scope-footprint'
import { CuaBridgeService } from '../utilities/cua-bridge-service'
import { Logger } from '../system/logger'
import type { ComputerUsePipService } from '../utilities/computer-use-pip-service'
import type { McpOAuthService } from '../utilities/mcp-oauth/mcp-oauth-service'
import { parseMcpOAuthAuthorizeRequest } from '../utilities/mcp-oauth/mcp-oauth-config'

/** Register the strict renderer boundary for utility configuration. */
export function registerUtilityIpc(
  storage: StorageEngine,
  registry = new UtilityRegistryService(storage),
  vault = SecretsService.for(storage),
  cuaBridge = new CuaBridgeService(storage),
  pip?: ComputerUsePipService,
  /** Applied to turns that are already running, after a successful write. */
  onRegistryChanged?: (utilityId: string) => Promise<void>,
  /** Keeps a project- or thread-scoped utility installed on disk in step. */
  footprint?: UtilityScopeFootprintService,
  /**
   * The one MCP OAuth service, shared with the turn gateway. Absent in a session
   * with no utility surface, where the OAuth channels report why instead of
   * pretending an authorization happened.
   */
  mcpOAuth?: McpOAuthService
): void {
  /**
   * A write has to reach the turns that are already running, or a capability the
   * user just switched off stays callable until the turn ends, which reads as the
   * change needing a restart. Best effort on purpose: the registry write already
   * succeeded, so a failure here must not report the toggle as failed.
   */
  async function afterRegistryChange(utilityId: string): Promise<void> {
    try {
      await onRegistryChanged?.(utilityId)
    } catch (error) {
      Logger.dev('Utility registry change could not be applied to running turns:', error)
    }
  }

  /**
   * Mirror a registry write to the install folders on disk. The registry is the
   * source of truth, so an install the disk refuses (a read-only checkout) is
   * reported in the log rather than failing the save the user just made.
   */
  async function syncFootprints(pruneScopes: readonly UtilityScope[] = []): Promise<void> {
    if (!footprint) return
    try {
      await footprint.reconcile(await registry.list(), { pruneScopes })
    } catch (error) {
      Logger.dev('Utility install folders could not be kept in step:', error)
    }
  }

  /**
   * Refresh one utility's install without walking the whole registry. Used where
   * the write cannot have changed the scope, so nothing can be left to prune.
   */
  async function refreshFootprint(utility: UtilityDefinition): Promise<void> {
    if (!footprint) return
    try {
      await footprint.install(utility)
    } catch (error) {
      Logger.dev('Utility install folder could not be kept in step:', error)
    }
  }

  // No claim of this process can exist yet, so an unrestricted daemon running now
  // was left behind by a run that a quit or a crash ended. Both steps run off the
  // prompt path, and the warm-up follows the reap so the two never touch a driver
  // process at the same time.
  void cuaBridge
    .reapAbandonedDaemon()
    .then(() => cuaBridge.warmStatus())
    .catch(() => undefined)

  ipcMain.handle('computerUse:getCuaStatus', () => cuaBridge.getStatus())
  ipcMain.handle('computerUse:setCuaEnabled', (_, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new TypeError('Cua bridge enabled state is invalid')
    return cuaBridge.setEnabled(enabled)
  })
  ipcMain.handle('computerUse:checkCuaUpdate', (_, skipCache: unknown) => {
    if (skipCache !== undefined && typeof skipCache !== 'boolean') {
      throw new TypeError('Cua update cache preference is invalid')
    }
    return cuaBridge.checkForUpdate({ skipCache: skipCache === true })
  })
  ipcMain.handle('computerUse:updateCua', () =>
    cuaBridge.applyUpdate((progress) => broadcastToWindows('computerUse:cuaUpdate', progress))
  )
  ipcMain.handle('computerUse:getCuaUpdateState', () => cuaBridge.getUpdateState())
  ipcMain.handle('computerUse:pipGetState', () => pip?.getState() ?? { active: false })
  ipcMain.handle('computerUse:activityGet', () => pip?.getActivitySnapshot() ?? [])
  ipcMain.handle('computerUse:pipSetFrameWidth', (_, requested: unknown) => {
    if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
      throw new TypeError('Computer-use frame width must be a positive number')
    }
    pip?.setRequestedFrameWidth(requested)
  })
  ipcMain.handle('computerUse:pipSetVisible', (_, visible: unknown) => {
    if (typeof visible !== 'boolean') {
      throw new TypeError('Computer-use preview visibility must be a boolean')
    }
    pip?.setPreviewVisible(visible)
  })
  ipcMain.handle('computerUse:pipBringToFront', () => pip?.bringToFront() ?? Promise.resolve())
  ipcMain.handle('computerUse:pipDismiss', () => pip?.dismiss() ?? Promise.resolve())
  ipcMain.handle('utilities:list', async (_, options?: UtilitySearchOptions) => ({
    utilities: options ? await registry.search(options) : await registry.list(),
    secureStorageAvailable: vault.isAvailable()
  }))
  ipcMain.handle('utilities:get', (_, id: unknown) =>
    registry.get(validateEntityId(id, 'Utility ID', 256))
  )
  ipcMain.handle('utilities:create', async (_, input: UtilityDefinitionInput) => {
    const created = await registry.create(input)
    await syncFootprints()
    return created
  })
  ipcMain.handle('utilities:installBundle', async (_, request: UtilityBundleInstallRequest) => {
    const bundle = validateBundleInstallRequest(request)
    const savedSecretRefs: string[] = []
    try {
      const definitions: UtilityDefinitionInput[] = []
      for (const entry of bundle.utilities) {
        const credentials = []
        for (const credential of entry.credentials ?? []) {
          const secretRef = await vault.save(credential.value, undefined, {
            scope: 'utility',
            label: `${entry.definition.name} credential`
          })
          savedSecretRefs.push(secretRef)
          credentials.push({
            id: credential.id,
            label: credential.label,
            secretRef,
            required: credential.required,
            ...(credential.environmentVariable
              ? { environmentVariable: credential.environmentVariable }
              : {})
          })
        }
        definitions.push({ ...entry.definition, credentials })
      }
      const installed = await registry.createMany(definitions)
      await syncFootprints()
      return installed
    } catch (error) {
      for (const secretRef of savedSecretRefs.reverse()) {
        try {
          await vault.remove(secretRef)
        } catch {
          // Preserve the original installation failure.
        }
      }
      throw error
    }
  })
  ipcMain.handle('utilities:update', async (_, id: unknown, patch: UtilityDefinitionPatch) => {
    const safeId = validateEntityId(id, 'Utility ID', 256)
    const previous = await registry.get(safeId)
    const updated = await registry.update(safeId, patch)
    await syncFootprints(previous ? [previous.scope] : [])
    await afterRegistryChange(safeId)
    return updated
  })
  ipcMain.handle('utilities:delete', async (_, id: unknown) => {
    const safeId = validateEntityId(id, 'Utility ID', 256)
    const utility = await registry.get(safeId)
    if (!utility) return false
    // The OAuth grant, its dynamically registered client and any client secret
    // the user typed live in the vault, not in the definition, so deleting the
    // utility has to forget them explicitly.
    await mcpOAuth?.forget(safeId).catch((error: unknown) => {
      Logger.dev('MCP OAuth state could not be cleared for a deleted utility:', error)
    })
    for (const credential of utility.credentials) {
      await vault.remove(credential.secretRef)
    }
    const deleted = await registry.delete(safeId)
    if (!deleted) return false
    await syncFootprints([utility.scope])
    await afterRegistryChange(safeId)
    return true
  })
  ipcMain.handle(
    'utilities:setCredential',
    async (_, utilityId: unknown, input: UtilityCredentialInput) => {
      if (!isRecord(input)) throw new TypeError('Credential input must be an object')
      const safeUtilityId = validateEntityId(utilityId, 'Utility ID', 256)
      const utility = await registry.get(safeUtilityId)
      if (!utility) throw new Error(`Utility not found: ${safeUtilityId}`)
      const credentialId = validateEntityId(input?.id, 'Credential ID', 128)
      const label = validateText(input?.label, 'Credential label', 120)
      const value = validateText(input?.value, 'Credential value', 16_384, false)
      const environmentVariable =
        input.environmentVariable === undefined
          ? undefined
          : validateEnvironmentVariable(input.environmentVariable)
      if (typeof input.required !== 'boolean') {
        throw new TypeError('Credential required must be a boolean')
      }
      const current = utility.credentials.find((credential) => credential.id === credentialId)
      const secretRef = await vault.save(value, current?.secretRef, {
        scope: 'utility',
        ownerId: safeUtilityId,
        label: `${utility.name} · ${label}`
      })
      const credentials = utility.credentials.filter((credential) => credential.id !== credentialId)
      credentials.push({
        id: credentialId,
        label,
        secretRef,
        required: input.required,
        ...(environmentVariable ? { environmentVariable } : {})
      })
      const updated = await registry.update(safeUtilityId, { credentials })
      await refreshFootprint(updated)
      return updated
    }
  )
  ipcMain.handle(
    'utilities:removeCredential',
    async (_, utilityId: unknown, credentialId: unknown) => {
      const safeUtilityId = validateEntityId(utilityId, 'Utility ID', 256)
      const safeCredentialId = validateEntityId(credentialId, 'Credential ID', 128)
      const utility = await registry.get(safeUtilityId)
      if (!utility) throw new Error(`Utility not found: ${safeUtilityId}`)
      const credential = utility.credentials.find((entry) => entry.id === safeCredentialId)
      if (!credential) return utility
      await vault.remove(credential.secretRef)
      const updated = await registry.update(safeUtilityId, {
        credentials: utility.credentials.filter((entry) => entry.id !== safeCredentialId)
      })
      await refreshFootprint(updated)
      return updated
    }
  )
  ipcMain.handle('utilities:resolve', (_, context: UtilityResolutionContext) =>
    registry.resolve(context)
  )
  ipcMain.handle('utilities:mcpOAuthStatus', async (_, utilityId: unknown) => {
    const safeId = validateEntityId(utilityId, 'Utility ID', 256)
    return await requireMcpOAuth(mcpOAuth).status(safeId)
  })
  ipcMain.handle(
    'utilities:authorizeMcpOAuth',
    async (_, utilityId: unknown, request?: unknown) => {
      const safeId = validateEntityId(utilityId, 'Utility ID', 256)
      return await requireMcpOAuth(mcpOAuth).authorize(
        safeId,
        parseMcpOAuthAuthorizeRequest(request)
      )
    }
  )
  ipcMain.handle('utilities:prepareMcpOAuth', async (_, utilityId: unknown, request?: unknown) => {
    const safeId = validateEntityId(utilityId, 'Utility ID', 256)
    return await requireMcpOAuth(mcpOAuth).prepare(safeId, parseMcpOAuthAuthorizeRequest(request))
  })
  ipcMain.handle('utilities:cancelMcpOAuth', async (_, utilityId: unknown) => {
    const safeId = validateEntityId(utilityId, 'Utility ID', 256)
    return await requireMcpOAuth(mcpOAuth).cancel(safeId)
  })
  ipcMain.handle('utilities:disconnectMcpOAuth', async (_, utilityId: unknown) => {
    const safeId = validateEntityId(utilityId, 'Utility ID', 256)
    const updated = await requireMcpOAuth(mcpOAuth).disconnect(safeId)
    // The OAuth block just left the configuration, so running turns have to see
    // the same utility the next read will.
    await afterRegistryChange(safeId)
    return updated
  })
}

/**
 * The OAuth service this session registered, or a failure that says so.
 *
 * A channel that silently resolved would report an unconnected server as if an
 * authorization had been attempted, which is worse than an honest error.
 */
function requireMcpOAuth(mcpOAuth: McpOAuthService | undefined): McpOAuthService {
  if (!mcpOAuth) {
    throw new Error('MCP OAuth authorization is unavailable in this session')
  }
  return mcpOAuth
}

function validateBundleInstallRequest(value: unknown): UtilityBundleInstallRequest {
  if (!isRecord(value)) throw new TypeError('Utility bundle must be an object')
  const name = validateText(value['name'], 'Utility bundle name', 120)
  const utilities = value['utilities']
  if (!Array.isArray(utilities) || utilities.length === 0 || utilities.length > 100) {
    throw new TypeError('Utility bundle must contain between 1 and 100 utilities')
  }
  return {
    name,
    utilities: utilities.map((entry, index) => {
      if (!isRecord(entry)) throw new TypeError(`Utility bundle entry ${index} must be an object`)
      const definition = entry['definition']
      assertBundleDefinition(definition, index)
      if (
        definition['credentials'] !== undefined &&
        (!Array.isArray(definition['credentials']) || definition['credentials'].length > 0)
      ) {
        throw new TypeError(
          `Utility bundle entry ${index} credentials must use the transient credentials field`
        )
      }
      const credentials = validateBundleCredentials(entry['credentials'], index)
      return {
        definition: { ...definition, credentials: [] },
        ...(credentials.length > 0 ? { credentials } : {})
      }
    })
  }
}

function assertBundleDefinition(
  value: unknown,
  entryIndex: number
): asserts value is UtilityDefinitionInput {
  if (!isRecord(value)) {
    throw new TypeError(`Utility bundle entry ${entryIndex} definition must be an object`)
  }
}

function validateBundleCredentials(value: unknown, entryIndex: number): UtilityCredentialInput[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) {
    throw new TypeError(`Utility bundle entry ${entryIndex} credentials are invalid`)
  }
  const ids = new Set<string>()
  return value.map((credential, credentialIndex) => {
    if (!isRecord(credential)) {
      throw new TypeError(
        `Utility bundle entry ${entryIndex} credential ${credentialIndex} must be an object`
      )
    }
    const id = validateEntityId(
      credential['id'],
      `Utility bundle entry ${entryIndex} credential ID`,
      128
    )
    if (ids.has(id)) {
      throw new TypeError(`Utility bundle entry ${entryIndex} has duplicate credential ID: ${id}`)
    }
    ids.add(id)
    const environmentVariable =
      credential['environmentVariable'] === undefined
        ? undefined
        : validateEnvironmentVariable(credential['environmentVariable'])
    if (typeof credential['required'] !== 'boolean') {
      throw new TypeError(
        `Utility bundle entry ${entryIndex} credential required must be a boolean`
      )
    }
    return {
      id,
      label: validateText(
        credential['label'],
        `Utility bundle entry ${entryIndex} credential label`,
        120
      ),
      value: validateText(
        credential['value'],
        `Utility bundle entry ${entryIndex} credential value`,
        16_384,
        false
      ),
      required: credential['required'],
      ...(environmentVariable ? { environmentVariable } : {})
    }
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Push a utility event to every window, mirroring how the computer-use PiP
 * broadcasts its own state.
 */
function broadcastToWindows(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
      sendToRenderer(window.webContents, channel, payload)
    }
  }
}

function validateText(value: unknown, label: string, maximumLength: number, trim = true): string {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`)
  const normalized = trim ? value.trim() : value
  if (!normalized || normalized.length > maximumLength || normalized.includes('\0')) {
    throw new TypeError(`${label} must be between 1 and ${maximumLength} characters`)
  }
  return normalized
}

function validateEnvironmentVariable(value: unknown): string {
  const name = validateText(value, 'Environment variable', 160)
  // The same name rules every other secret path uses: a capability may name its
  // own variable, but never one the OS, a runtime or this app already owns.
  return validateTargetEnvironmentVariable(name)
}
