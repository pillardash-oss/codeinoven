import type {
  HarnessUtilityBinding,
  ImageDescriptorUtilityConfig,
  ResolvedUtility,
  UtilityActivation,
  UtilityConfigMap,
  UtilityCredentialMetadata,
  UtilityDefinition,
  UtilityDefinitionInput,
  UtilityDefinitionPatch,
  UtilityKind,
  UtilityResolutionContext,
  UtilityScope,
  UtilitySearchOptions,
  WebToolProviderId
} from '../../lib/types'
import { UTILITY_KIND_VALUES } from '../../lib/types'
import { ALL_HARNESSES_BINDING_ID } from '../../lib/types'
import { generateId } from '../../lib/utils'
import {
  ADB_CAPABILITY_DOCS,
  ADB_CAPABILITY_NAME,
  ADB_CAPABILITY_SUMMARY
} from '../../lib/adb-skill'
import {
  DESIGN_CAPABILITY_DOCS,
  DESIGN_CAPABILITY_NAME,
  DESIGN_CAPABILITY_SUMMARY
} from '../../lib/design-skill'
import {
  SCOPE_CAPABILITY_DOCS,
  SCOPE_CAPABILITY_NAME,
  SCOPE_CAPABILITY_SUMMARY
} from '../../lib/scope-tool'
import {
  VIDEO_CAPABILITY_DOCS,
  VIDEO_CAPABILITY_NAME,
  VIDEO_CAPABILITY_SUMMARY
} from '../../lib/video-skill'
import {
  ARTIFACT_CAPABILITY_DOCS,
  ARTIFACT_CAPABILITY_NAME,
  ARTIFACT_CAPABILITY_SUMMARY
} from '../../lib/artifact-skill'
import {
  CITE_CAPABILITY_DOCS,
  CITE_CAPABILITY_NAME,
  CITE_CAPABILITY_SUMMARY
} from '../../lib/cited-work'
import {
  FOLLOW_UP_CAPABILITY_DOCS,
  FOLLOW_UP_CAPABILITY_NAME,
  FOLLOW_UP_CAPABILITY_SUMMARY
} from '../../lib/follow-up'
import type { StorageEngine } from '../storage/storage-engine'
import { parseMcpOAuthConfig } from './mcp-oauth/mcp-oauth-config'
// Sourced from the shared `lib/utility-ids` module (and re-exported here for
// existing consumers) so browser-bound renderer code   which imports these ids
// from `lib/agent-behavior`   never pulls this main-process service (and its
// `fs`-importing `utils` dependency) into client bundles.
import {
  APP_ARTIFACT_UTILITY_ID,
  APP_ADB_UTILITY_ID,
  APP_CITE_UTILITY_ID,
  APP_BROWSER_UTILITY_ID,
  APP_CUA_DRIVER_UTILITY_ID,
  APP_DESIGN_UTILITY_ID,
  APP_FOLLOW_UP_UTILITY_ID,
  APP_SCOPE_UTILITY_ID,
  APP_VIDEO_UTILITY_ID,
  canToggleUtilityEnabled
} from '../../lib/utility-ids'
export {
  APP_ARTIFACT_UTILITY_ID,
  APP_ADB_UTILITY_ID,
  APP_CITE_UTILITY_ID,
  APP_BROWSER_UTILITY_ID,
  APP_CUA_DRIVER_UTILITY_ID,
  APP_DESIGN_UTILITY_ID,
  APP_FOLLOW_UP_UTILITY_ID,
  APP_SCOPE_UTILITY_ID,
  APP_VIDEO_UTILITY_ID
}

const REGISTRY_PATH = 'utilities/registry.json'
const REGISTRY_VERSION = 1
const UTILITY_KINDS = new Set<UtilityKind>(UTILITY_KIND_VALUES)
const ACTIVATIONS = new Set<UtilityActivation>(['on_demand', 'always'])
const BINDING_STRATEGIES = new Set<HarnessUtilityBinding['strategy']>([
  'native',
  'mcp',
  'skill',
  'environment',
  'provider'
])
const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u
const SENSITIVE_CONFIG_KEY = /(api[-_]?key|authorization|credential|password|secret|token)/iu
const WEB_TOOL_PROVIDERS = new Set<WebToolProviderId>(['exa', 'firecrawl', 'brave', 'custom'])

/** Stable id of the app-seeded image-descriptor utility. */
export const APP_IMAGE_DESCRIPTOR_UTILITY_ID = 'cio:see-image'

/**
 * App-owned ids earlier builds seeded, mapped to the ids this build uses.
 *
 * `codeinoven:` ids predate the `cio:` rename; `cio:image-descriptor` is the
 * name this entry shipped under before it became `cio:see-image`. A registry
 * written by either build is renamed in place, so a renamed entry never
 * survives beside its current one and a pinned vision model is never lost.
 */
const LEGACY_APP_UTILITY_IDS: Readonly<Record<string, string>> = {
  'codeinoven:image-descriptor': APP_IMAGE_DESCRIPTOR_UTILITY_ID,
  'cio:image-descriptor': APP_IMAGE_DESCRIPTOR_UTILITY_ID
}

/**
 * App-owned entries the app no longer ships.
 *
 * The seed only adds defaults, and an app-owned entry is locked against user
 * deletion, so a registry written by an older build would keep the entry alive
 * forever. Retiring it here is what removes it from an existing install.
 */
const RETIRED_APP_UTILITY_IDS: ReadonlySet<string> = new Set([
  'cio:retrieve-mcp-host',
  'codeinoven:retrieve-mcp-host'
])

function isBlankImageDescriptorConfig(config: ImageDescriptorUtilityConfig): boolean {
  return (
    config.harnessId.trim() === '' &&
    config.providerId.trim() === '' &&
    config.modelId.trim() === ''
  )
}

interface UtilityRegistryFile {
  version: number
  utilities: UtilityDefinition[]
}

/**
 * Persists utility metadata under CodeInOven's config root and resolves only
 * the capabilities needed for one harness turn. Secret values are never
 * accepted here; credential records contain opaque vault references.
 */
export class UtilityRegistryService {
  private mutationQueue: Promise<void> = Promise.resolve()
  /** True once the app-owned defaults are known to exist in the registry file. */
  private appDefaultsSeeded = false
  /** In-flight seeding guard so concurrent callers share one seed write. */
  private seeding: Promise<void> | null = null

  constructor(private readonly storage: StorageEngine) {}

  /** Every public entry point first guarantees the app-owned default utility. */
  private async ensureAppDefaultsSeeded(): Promise<void> {
    if (this.appDefaultsSeeded) return
    if (this.seeding) {
      await this.seeding
      return
    }
    this.seeding = this.performSeed().finally(() => {
      this.seeding = null
    })
    await this.seeding
  }

  /** Idempotently seed every app-owned utility when missing. */
  private async performSeed(): Promise<void> {
    const registry = await this.loadRaw()
    const migrated = this.migrateLegacyAppUtilities(registry)
    const retired = this.retireRemovedAppUtilities(registry)
    const now = Date.now()
    const defaults: UtilityDefinition[] = [
      {
        id: APP_IMAGE_DESCRIPTOR_UTILITY_ID,
        kind: 'image_descriptor',
        name: 'cio:see-image',
        description:
          'Describes images with a vision-capable model so text-only agents can reason about screenshots, video frames, and other media. Pick a vision model to pin it; otherwise the app chooses one automatically.',
        enabled: true,
        activation: 'on_demand',
        scope: { level: 'global' },
        config: { harnessId: '', providerId: '', modelId: '' },
        credentials: [],
        harnessBindings: [
          {
            harnessId: ALL_HARNESSES_BINDING_ID,
            strategy: 'native',
            nativeCapability: 'image_descriptor'
          }
        ],
        appOwned: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: APP_BROWSER_UTILITY_ID,
        kind: 'computer_use',
        name: 'cio:browser',
        description:
          'Runs project- and thread-scoped browsers for localhost and web application testing: navigation, element snapshots with live values and stable references, real pointer and keyboard input (clicks, hover, drag, typing, key presses, select and checkbox control, scrolling), page-condition waits including waiting for the page content to change, page evaluation, file uploads that attach the exact files an agent names (the user is asked through a permission card, never a file chooser), viewport, full-page and element screenshots, and browser console diagnostics. It also carries a live conversation with another party such as a business support, billing or sales chat, a queued ticket, or another agent, which it can poll until the conversation resolves. This is also the browser that renders your own design, prototype and video work at the URL the app served it on, so open it there before you describe the result.',
        enabled: true,
        activation: 'on_demand',
        scope: { level: 'global' },
        config: { backend: 'codeinoven-browser' },
        credentials: [],
        harnessBindings: [
          {
            harnessId: ALL_HARNESSES_BINDING_ID,
            strategy: 'native',
            nativeCapability: 'browser'
          }
        ],
        appOwned: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: APP_CUA_DRIVER_UTILITY_ID,
        kind: 'mcp',
        name: 'cio:cua-driver',
        description:
          'MCP server for the Cua Driver computer-use agent: screenshot capture, mouse clicks, typing, scrolling, and other desktop GUI automation exposed as MCP tools over stdio.',
        enabled: true,
        activation: 'on_demand',
        scope: { level: 'global' },
        config: {
          transport: 'stdio' as const,
          command: 'cua-driver',
          args: ['mcp']
        },
        credentials: [],
        harnessBindings: [
          {
            harnessId: ALL_HARNESSES_BINDING_ID,
            strategy: 'mcp' as const,
            nativeCapability: 'computer_use',
            transportName: 'cua-driver'
          }
        ],
        appOwned: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: APP_SCOPE_UTILITY_ID,
        kind: 'skill',
        name: SCOPE_CAPABILITY_NAME,
        description: SCOPE_CAPABILITY_SUMMARY,
        enabled: true,
        activation: 'on_demand',
        scope: { level: 'global' },
        config: { instructions: SCOPE_CAPABILITY_DOCS },
        credentials: [],
        harnessBindings: [
          {
            harnessId: ALL_HARNESSES_BINDING_ID,
            strategy: 'native' as const,
            nativeCapability: 'scope'
          }
        ],
        appOwned: true,
        createdAt: now,
        updatedAt: now
      },
      {
        // Knowledge, not a tool: no executor, no operation catalog, no gateway
        // contract. Activation hands back the playbook and the agent works the
        // device with its own shell, which keeps the text the only thing that
        // has to change when adb, Android or a project's tooling moves on.
        id: APP_ADB_UTILITY_ID,
        kind: 'skill',
        name: ADB_CAPABILITY_NAME,
        description: ADB_CAPABILITY_SUMMARY,
        enabled: true,
        activation: 'on_demand',
        scope: { level: 'global' },
        config: { instructions: ADB_CAPABILITY_DOCS },
        credentials: [],
        harnessBindings: [
          {
            harnessId: ALL_HARNESSES_BINDING_ID,
            strategy: 'skill' as const
          }
        ],
        appOwned: true,
        createdAt: now,
        updatedAt: now
      },
      {
        // The design pass is the substance. The app adds one operation on top of
        // it, `preview`, which serves the design folder on the app's own loopback
        // origin and opens it in the thread's browser tab, so a design can be
        // looked at while the turn that produced it is still running.
        id: APP_DESIGN_UTILITY_ID,
        kind: 'skill',
        name: DESIGN_CAPABILITY_NAME,
        description: DESIGN_CAPABILITY_SUMMARY,
        enabled: true,
        activation: 'on_demand',
        scope: { level: 'global' },
        config: { instructions: DESIGN_CAPABILITY_DOCS },
        credentials: [],
        harnessBindings: [
          {
            harnessId: ALL_HARNESSES_BINDING_ID,
            strategy: 'skill' as const
          }
        ],
        appOwned: true,
        createdAt: now,
        updatedAt: now
      },
      {
        // The edit pass is the substance. The app adds two operations on top of
        // it: `preview`, which serves the composition folder on the app's own
        // loopback origin and opens it in the thread's browser tab, and
        // `capture`, which freezes the composition at a second and hands the
        // frame back as a picture, so an agent can look at what it made.
        id: APP_VIDEO_UTILITY_ID,
        kind: 'skill',
        name: VIDEO_CAPABILITY_NAME,
        description: VIDEO_CAPABILITY_SUMMARY,
        enabled: true,
        activation: 'on_demand',
        scope: { level: 'global' },
        config: { instructions: VIDEO_CAPABILITY_DOCS },
        credentials: [],
        harnessBindings: [
          {
            harnessId: ALL_HARNESSES_BINDING_ID,
            strategy: 'skill' as const
          }
        ],
        appOwned: true,
        createdAt: now,
        updatedAt: now
      }
    ]
    defaults.push({
      id: APP_CITE_UTILITY_ID,
      kind: 'skill',
      name: CITE_CAPABILITY_NAME,
      description: CITE_CAPABILITY_SUMMARY,
      enabled: true,
      activation: 'on_demand',
      scope: { level: 'global' },
      config: { instructions: CITE_CAPABILITY_DOCS },
      credentials: [],
      harnessBindings: [{ harnessId: ALL_HARNESSES_BINDING_ID, strategy: 'skill' as const }],
      appOwned: true,
      createdAt: now,
      updatedAt: now
    })
    defaults.push({
      // Knowledge with one clock attached: the app owns the wake, the agent owns
      // the instruction it runs on, and the user owns the decision to schedule it.
      id: APP_FOLLOW_UP_UTILITY_ID,
      kind: 'skill',
      name: FOLLOW_UP_CAPABILITY_NAME,
      description: FOLLOW_UP_CAPABILITY_SUMMARY,
      enabled: true,
      activation: 'on_demand',
      scope: { level: 'global' },
      config: { instructions: FOLLOW_UP_CAPABILITY_DOCS },
      credentials: [],
      harnessBindings: [{ harnessId: ALL_HARNESSES_BINDING_ID, strategy: 'skill' as const }],
      appOwned: true,
      createdAt: now,
      updatedAt: now
    })
    defaults.push({
      id: APP_ARTIFACT_UTILITY_ID,
      kind: 'skill',
      name: ARTIFACT_CAPABILITY_NAME,
      description: ARTIFACT_CAPABILITY_SUMMARY,
      enabled: true,
      activation: 'on_demand',
      scope: { level: 'global' },
      config: { instructions: ARTIFACT_CAPABILITY_DOCS },
      credentials: [],
      harnessBindings: [{ harnessId: ALL_HARNESSES_BINDING_ID, strategy: 'skill' }],
      appOwned: true,
      createdAt: now,
      updatedAt: now
    })
    const existingIds = new Set(registry.utilities.map((utility) => utility.id))
    const missing = defaults.filter((utility) => !existingIds.has(utility.id))
    const rebound = this.normalizeAppOwnedBindings(registry)
    const relabelled = refreshAppOwnedPresentation(registry, defaults)
    if (missing.length > 0 || migrated || retired || rebound || relabelled) {
      registry.utilities.push(...missing)
      await this.storage.write(REGISTRY_PATH, registry)
    }
    this.appDefaultsSeeded = true
  }

  /**
   * Collapses an app-owned utility's per-harness bindings into the single
   * all-harness binding its seed already means. An app-owned capability belongs
   * to every harness the app runs, including one registered after this install,
   * so a harness list captured at first seed must not keep it frozen out.
   */
  private normalizeAppOwnedBindings(registry: UtilityRegistryFile): boolean {
    let changed = false
    for (let index = 0; index < registry.utilities.length; index += 1) {
      const utility = registry.utilities[index]
      if (!utility.appOwned) continue
      const [first] = utility.harnessBindings
      if (
        !first ||
        (utility.harnessBindings.length === 1 && first.harnessId === ALL_HARNESSES_BINDING_ID)
      ) {
        continue
      }
      registry.utilities[index] = {
        ...utility,
        harnessBindings: [{ ...first, harnessId: ALL_HARNESSES_BINDING_ID }],
        updatedAt: Date.now()
      }
      changed = true
    }
    return changed
  }

  /**
   * Renames app-owned utilities an earlier build seeded under a different id,
   * so a registry created before the rename does not keep a stale duplicate.
   */
  private migrateLegacyAppUtilities(registry: UtilityRegistryFile): boolean {
    let changed = false
    for (const [legacyId, currentId] of Object.entries(LEGACY_APP_UTILITY_IDS)) {
      const legacyIndex = registry.utilities.findIndex((utility) => utility.id === legacyId)
      if (legacyIndex === -1) continue
      const legacy = registry.utilities[legacyIndex]
      const hasCurrent = registry.utilities.some((utility) => utility.id === currentId)
      if (!hasCurrent) {
        registry.utilities[legacyIndex] = { ...legacy, id: currentId }
      } else {
        registry.utilities.splice(legacyIndex, 1)
        // Preserve a pinned vision model from the legacy entry when the
        // current entry is still on its blank defaults.
        const current = registry.utilities.find((utility) => utility.id === currentId)
        if (
          current &&
          legacy.kind === 'image_descriptor' &&
          current.kind === 'image_descriptor' &&
          !isBlankImageDescriptorConfig(legacy.config) &&
          isBlankImageDescriptorConfig(current.config)
        ) {
          registry.utilities[registry.utilities.indexOf(current)] = {
            ...current,
            config: legacy.config,
            updatedAt: Date.now()
          }
        }
      }
      changed = true
    }
    return changed
  }

  /**
   * Drops app-owned entries this build no longer ships. Idempotent: once the
   * entry is gone the pass reports no change and no further write happens.
   */
  private retireRemovedAppUtilities(registry: UtilityRegistryFile): boolean {
    const kept = registry.utilities.filter((utility) => !RETIRED_APP_UTILITY_IDS.has(utility.id))
    if (kept.length === registry.utilities.length) return false
    registry.utilities = kept
    return true
  }

  /** Raw registry read that never triggers seeding (used by the seed itself). */
  private async loadRaw(): Promise<UtilityRegistryFile> {
    const stored = await this.storage.read<unknown>(REGISTRY_PATH)
    if (stored === null) return { version: REGISTRY_VERSION, utilities: [] }
    return parseRegistry(stored)
  }

  async list(): Promise<UtilityDefinition[]> {
    await this.ensureAppDefaultsSeeded()
    return structuredClone((await this.load()).utilities)
  }

  async get(id: string): Promise<UtilityDefinition | null> {
    assertId(id, 'Utility ID')
    await this.ensureAppDefaultsSeeded()
    const utility = (await this.load()).utilities.find((candidate) => candidate.id === id)
    return utility ? structuredClone(utility) : null
  }

  async create(input: UtilityDefinitionInput): Promise<UtilityDefinition> {
    const normalized = normalizeInput(input, {
      acceptMissingScope: true,
      acceptMissingBindings: true
    })
    await this.ensureAppDefaultsSeeded()
    return this.mutate(async (registry) => {
      const now = Date.now()
      const utility = {
        ...normalized,
        id: generateId(),
        appOwned: false,
        createdAt: now,
        updatedAt: now
      } as UtilityDefinition
      registry.utilities.push(utility)
      return structuredClone(utility)
    })
  }

  async createMany(inputs: UtilityDefinitionInput[]): Promise<UtilityDefinition[]> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new TypeError('Utility bundle must contain at least one utility')
    }
    const normalized = inputs.map((input) =>
      normalizeInput(input, { acceptMissingScope: true, acceptMissingBindings: true })
    )
    await this.ensureAppDefaultsSeeded()
    return this.mutate(async (registry) => {
      const now = Date.now()
      const utilities = normalized.map(
        (input) =>
          ({
            ...input,
            id: generateId(),
            appOwned: false,
            createdAt: now,
            updatedAt: now
          }) as UtilityDefinition
      )
      registry.utilities.push(...utilities)
      return structuredClone(utilities)
    })
  }

  /**
   * Validate a bundle without installing it, returning the definitions exactly as
   * an install would store them.
   *
   * The registry owns the install rules, so a surface that has to decide whether a
   * proposal is installable asks here instead of guessing: an MCP entry with no
   * usable transport, an unknown kind or a credential smuggled into the bundle is
   * rejected with the same message `installMany` would raise. That is what keeps an
   * approval card from ever asking the user to bless an install that cannot happen.
   * Nothing is written and no app default is seeded.
   */
  validateMany(inputs: UtilityDefinitionInput[]): UtilityDefinitionInput[] {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new TypeError('Utility bundle must contain at least one utility')
    }
    return inputs.map((input) =>
      normalizeInput(input, { acceptMissingScope: true, acceptMissingBindings: true })
    )
  }

  /**
   * Install a bundle the way a reinstall should behave: a definition that matches
   * an entry the registry already holds updates that entry in place instead of
   * adding a second one, and an install path that owns reconciliation (the agent
   * bundle and the skills marketplace) also drops further copies of the same
   * identity, so reinstalling a capability never leaves several entries competing
   * for one name. Manual creation in the editor still uses `createMany`, because
   * silently merging an entry the user just typed would be surprising there.
   */
  async installMany(
    inputs: UtilityDefinitionInput[],
    options: UtilityInstallOptions = {}
  ): Promise<UtilityInstallOutcome[]> {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new TypeError('Utility bundle must contain at least one utility')
    }
    const normalized = inputs.map((input) =>
      normalizeInput(input, { acceptMissingScope: true, acceptMissingBindings: true })
    )
    await this.ensureAppDefaultsSeeded()
    return this.mutate(async (registry) => {
      const now = Date.now()
      const outcomes: UtilityInstallOutcome[] = []
      /** Entries this call already wrote, excluded from later matching so a bundle
       *  that installs one capability for two projects keeps both entries. */
      const written = new Set<string>()
      for (const input of normalized) {
        // App-owned utilities are never reconciled: their identity, scope and
        // bindings are locked, so an install must not try to take one over.
        const matches = registry.utilities.filter(
          (utility) =>
            !utility.appOwned && !written.has(utility.id) && sameUtilityIdentity(utility, input)
        )
        const existing = matches[0]
        const removed =
          options.consolidate === true ? matches.slice(1).map(({ id, name }) => ({ id, name })) : []
        const definition = existing
          ? {
              ...input,
              // A reinstall must not detach the credentials the user already
              // wired up in Utilities; the incoming definition carries none.
              credentials: input.credentials?.length ? input.credentials : existing.credentials,
              id: existing.id,
              appOwned: false,
              createdAt: existing.createdAt,
              updatedAt: now
            }
          : { ...input, id: generateId(), appOwned: false, createdAt: now, updatedAt: now }
        const utility = definition as UtilityDefinition
        if (existing) registry.utilities[registry.utilities.indexOf(existing)] = utility
        else registry.utilities.push(utility)
        written.add(utility.id)
        for (const duplicate of removed) {
          const index = registry.utilities.findIndex((candidate) => candidate.id === duplicate.id)
          if (index >= 0) registry.utilities.splice(index, 1)
        }
        outcomes.push({
          utility: structuredClone(utility),
          action: existing ? 'updated' : 'installed',
          removed
        })
      }
      return outcomes
    })
  }

  async update(id: string, patch: UtilityDefinitionPatch): Promise<UtilityDefinition> {
    assertId(id, 'Utility ID')
    assertUpdate(patch)
    await this.ensureAppDefaultsSeeded()
    return this.mutate(async (registry) => {
      const index = registry.utilities.findIndex((candidate) => candidate.id === id)
      const current = registry.utilities[index]
      if (!current) throw new Error(`Utility not found: ${id}`)
      // App-owned identity stays the app's call, and so does availability, with
      // one exception: app-owned knowledge is advice rather than wiring, so a
      // user who already has a better runbook for a topic may switch ours off.
      // See `canToggleUtilityEnabled`. Configuration is the app's too, apart
      // from what `appOwnedConfigIsWritable` allows through.
      const lockedAppOwnedField =
        patch.name ??
        patch.description ??
        patch.activation ??
        patch.scope ??
        patch.credentials ??
        patch.harnessBindings
      const lockedAvailability = patch.enabled !== undefined && !canToggleUtilityEnabled(current)
      if (current.appOwned && lockedAvailability) {
        throw new Error(
          'This app-owned utility cannot be disabled: the app supplies the wiring behind it'
        )
      }
      if (current.appOwned && lockedAppOwnedField !== undefined) {
        throw new Error(
          'App-owned utility identity, activation, scope, credentials, and bindings are locked'
        )
      }
      if (
        current.appOwned &&
        patch.config !== undefined &&
        !appOwnedConfigIsWritable(current, patch.config)
      ) {
        throw new Error(
          'This app-owned utility is managed by the app: its configuration cannot be changed'
        )
      }
      const normalized = normalizeInput({
        kind: current.kind,
        name: patch.name ?? current.name,
        description: patch.description ?? current.description,
        enabled: patch.enabled ?? current.enabled,
        activation: patch.activation ?? current.activation,
        scope: patch.scope ?? current.scope,
        config: patch.config ?? current.config,
        credentials: patch.credentials ?? current.credentials,
        harnessBindings: patch.harnessBindings ?? current.harnessBindings
      })
      const updated = {
        ...normalized,
        id: current.id,
        appOwned: current.appOwned,
        createdAt: current.createdAt,
        updatedAt: Date.now()
      } as UtilityDefinition
      registry.utilities[index] = updated
      return structuredClone(updated)
    })
  }

  async delete(id: string): Promise<boolean> {
    assertId(id, 'Utility ID')
    await this.ensureAppDefaultsSeeded()
    return this.mutate(async (registry) => {
      const index = registry.utilities.findIndex((candidate) => candidate.id === id)
      if (index === -1) return false
      if (registry.utilities[index].appOwned) {
        throw new Error('App-owned utilities cannot be deleted')
      }
      registry.utilities.splice(index, 1)
      return true
    })
  }

  /**
   * Remove every capability scoped to one thread, returning what was removed so
   * the caller can reap its credentials.
   *
   * A thread-scoped capability resolves for that conversation and no other, so
   * once the thread is gone the entry can never be reached again. Deleting the
   * thread therefore deletes it here too, instead of leaving an entry in the
   * Utilities list that names a thread nobody can open.
   */
  async deleteThreadScoped(threadId: string): Promise<UtilityDefinition[]> {
    assertId(threadId, 'Thread ID')
    await this.ensureAppDefaultsSeeded()
    return this.mutate(async (registry) => {
      const removed = registry.utilities.filter(
        (utility) =>
          !utility.appOwned &&
          utility.scope.level === 'thread' &&
          utility.scope.threadId === threadId
      )
      if (removed.length === 0) return []
      const removedIds = new Set(removed.map((utility) => utility.id))
      registry.utilities = registry.utilities.filter((utility) => !removedIds.has(utility.id))
      return structuredClone(removed)
    })
  }

  async search(options: UtilitySearchOptions = {}): Promise<UtilityDefinition[]> {
    assertSearchOptions(options)
    await this.ensureAppDefaultsSeeded()
    const query = options.query?.trim().toLocaleLowerCase() ?? ''
    const kindSet = options.kinds ? new Set(options.kinds) : null
    return (await this.list())
      .filter((utility) => !kindSet || kindSet.has(utility.kind))
      .filter((utility) => options.enabled === undefined || utility.enabled === options.enabled)
      .filter((utility) => !options.scope || scopesEqual(utility.scope, options.scope))
      .filter((utility) => {
        if (!query) return true
        return [utility.name, utility.description, utility.kind].some((value) =>
          value.toLocaleLowerCase().includes(query)
        )
      })
      .sort((left, right) => left.name.localeCompare(right.name))
  }

  async resolve(context: UtilityResolutionContext): Promise<ResolvedUtility[]> {
    assertResolutionContext(context)
    await this.ensureAppDefaultsSeeded()
    const resolvedCapabilities = new Set(
      (context.nativeCapabilities ?? []).map(normalizeCapability)
    )
    const resolved: ResolvedUtility[] = []
    const candidates = (await this.list())
      .filter((utility) => utility.enabled && scopeApplies(utility.scope, context))
      .filter(
        (utility) =>
          utility.activation === 'always' ||
          context.includeOnDemand === true ||
          matchesTaskQuery(utility, context.query)
      )
      .sort(
        (left, right) =>
          scopeRank(right.scope) - scopeRank(left.scope) || left.name.localeCompare(right.name)
      )

    for (const utility of candidates) {
      const binding =
        utility.harnessBindings.find((candidate) => candidate.harnessId === context.harnessId) ??
        utility.harnessBindings.find(
          (candidate) => candidate.harnessId === ALL_HARNESSES_BINDING_ID
        )
      if (!binding) continue

      const implicitCapability =
        utility.kind === 'web_search' ||
        utility.kind === 'web_fetch' ||
        utility.kind === 'computer_use'
          ? utility.kind
          : undefined
      const capability = binding.nativeCapability
        ? normalizeCapability(binding.nativeCapability)
        : implicitCapability
      if (capability && resolvedCapabilities.has(capability)) continue
      if (capability) resolvedCapabilities.add(capability)
      resolved.push({ utility, binding })
    }

    return resolved.sort(
      (left, right) =>
        scopeRank(right.utility.scope) - scopeRank(left.utility.scope) ||
        left.utility.name.localeCompare(right.utility.name)
    )
  }

  private async load(): Promise<UtilityRegistryFile> {
    const stored = await this.storage.read<unknown>(REGISTRY_PATH)
    if (stored === null) return { version: REGISTRY_VERSION, utilities: [] }
    return parseRegistry(stored)
  }

  private async mutate<Result>(
    operation: (registry: UtilityRegistryFile) => Promise<Result>
  ): Promise<Result> {
    const previous = this.mutationQueue
    let release: (() => void) | undefined
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      const registry = await this.load()
      const result = await operation(registry)
      await this.storage.write(REGISTRY_PATH, registry)
      return result
    } finally {
      release?.()
    }
  }
}

/** One definition's arrival: a fresh entry, or the entry it replaced. */
export interface UtilityInstallOutcome {
  utility: UtilityDefinition
  action: 'installed' | 'updated'
  /** Extra copies of the same identity that consolidation removed. */
  removed: Array<{ id: string; name: string }>
}

export interface UtilityInstallOptions {
  /** Remove entries that duplicate a reinstalled utility's identity. */
  consolidate?: boolean
}

/**
 * Identity that decides whether an install is a reinstall. A definition that
 * claims harness transport names is the same capability as an entry claiming one
 * of those names; a definition claiming none falls back to its name, which is all
 * a skill installed without bindings has to go on.
 */
function sameUtilityIdentity(
  existing: UtilityDefinition,
  incoming: UtilityDefinitionInput
): boolean {
  if (existing.kind !== incoming.kind) return false
  // Scope is part of the identity: the same skill installed for two projects is
  // two entries, while reinstalling it for one of those projects is one entry.
  if (!scopesEqual(existing.scope, incoming.scope ?? { level: 'global' })) return false
  const incomingNames = utilityTransportNames(incoming)
  const existingNames = utilityTransportNames(existing)
  if ([...incomingNames].some((name) => existingNames.has(name))) return true
  if (incomingNames.size > 0 && existingNames.size > 0) return false
  return existing.name.trim().toLocaleLowerCase() === incoming.name.trim().toLocaleLowerCase()
}

/**
 * Whether an app-owned utility's `config` may be rewritten.
 *
 * The app supplies the wiring these entries stand for, so their configuration
 * is the app's: a browser backend or an MCP command a whole turn depends on
 * must not be editable into a state the user cannot explain. Two writes stay
 * allowed. The image descriptor exists only to choose a vision model, which is
 * the one thing its editor offers, so any of its fields may move. The OAuth
 * block belongs to whichever connection was authorized, so a grant may still
 * be recorded or dropped   every other key must come back unchanged.
 */
function appOwnedConfigIsWritable(
  current: UtilityDefinition,
  config: UtilityConfigMap[UtilityKind]
): boolean {
  if (current.kind === 'image_descriptor') return true
  const next = asConfigRecord(config)
  const previous = asConfigRecord(current.config)
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)])
  keys.delete('oauth')
  return [...keys].every((key) => valuesEqual(previous[key], next[key]))
}

function asConfigRecord(config: UtilityConfigMap[UtilityKind]): Record<string, unknown> {
  return isRecord(config) ? config : {}
}

/**
 * Keeps an app-owned entry's name, description and skill text equal to what
 * this build ships.
 *
 * App-owned identity is the app's call, so a registry written by an earlier
 * build must not keep calling a renamed utility by its old name: the seed only
 * adds missing ids, and an entry renamed in place (see
 * `migrateLegacyAppUtilities`) would otherwise carry its old label forever.
 *
 * The skill text is refreshed for the same reason and it matters more, because
 * an agent only ever reads the registry's copy of it (`capabilityFor` hands back
 * `config.instructions`). A build that rewrote a capability's contract, as the
 * video and artifact capabilities were rewritten to separate a throwaway video
 * delivery from an editable composition, would otherwise keep serving the old
 * contract to every existing install, and the fix would exist only in the source.
 */
function refreshAppOwnedPresentation(
  registry: UtilityRegistryFile,
  defaults: readonly UtilityDefinition[]
): boolean {
  const shipped = new Map(defaults.map((utility) => [utility.id, utility]))
  let changed = false
  for (let index = 0; index < registry.utilities.length; index += 1) {
    const utility = registry.utilities[index]
    if (!utility.appOwned) continue
    const current = shipped.get(utility.id)
    if (!current) continue
    // A skill's instructions are app-authored too, and the entry is the only
    // copy an activation hands back, so a shipped rewrite has to land here.
    const instructionSource = isRecord(current.config) ? current.config['instructions'] : null
    if (
      utility.kind === 'skill' &&
      typeof instructionSource === 'string' &&
      utility.config.instructions !== instructionSource
    ) {
      registry.utilities[index] = {
        ...utility,
        name: current.name,
        description: current.description,
        config: { ...utility.config, instructions: instructionSource },
        updatedAt: Date.now()
      }
      changed = true
      continue
    }
    if (utility.name === current.name && utility.description === current.description) continue
    registry.utilities[index] = {
      ...utility,
      name: current.name,
      description: current.description,
      updatedAt: Date.now()
    }
    changed = true
  }
  return changed
}

/** Structural equality for the plain JSON values a utility config holds. */
function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => valuesEqual(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    if (leftKeys.length !== Object.keys(right).length) return false
    return leftKeys.every((key) => key in right && valuesEqual(left[key], right[key]))
  }
  return false
}

function utilityTransportNames(utility: UtilityDefinition | UtilityDefinitionInput): Set<string> {
  return new Set(
    (utility.harnessBindings ?? [])
      .map((binding) => binding.transportName?.trim().toLocaleLowerCase() ?? '')
      .filter(Boolean)
  )
}

function parseRegistry(value: unknown): UtilityRegistryFile {
  if (
    !isRecord(value) ||
    value['version'] !== REGISTRY_VERSION ||
    !Array.isArray(value['utilities'])
  ) {
    throw new Error('Utility registry is corrupt or uses an unsupported version')
  }
  const utilities = value['utilities'].map((utility, index) => parseStoredUtility(utility, index))
  const ids = new Set<string>()
  for (const utility of utilities) {
    if (ids.has(utility.id))
      throw new Error(`Utility registry contains duplicate ID: ${utility.id}`)
    ids.add(utility.id)
  }
  return { version: REGISTRY_VERSION, utilities }
}

function parseStoredUtility(value: unknown, index: number): UtilityDefinition {
  if (!isRecord(value)) throw new Error(`Utility registry entry ${index} is invalid`)
  const id = requiredString(value['id'], `Utility registry entry ${index} ID`)
  assertId(id, `Utility registry entry ${index} ID`)
  if (typeof value['createdAt'] !== 'number' || typeof value['updatedAt'] !== 'number') {
    throw new Error(`Utility registry entry ${index} has invalid timestamps`)
  }
  const normalized = normalizeInput(value)
  return {
    ...normalized,
    id,
    appOwned: value['appOwned'] === true,
    createdAt: value['createdAt'],
    updatedAt: value['updatedAt']
  } as UtilityDefinition
}

/** Write-path options. A missing scope or harness binding is tolerated only for input the app
 *  is about to persist, where the app defaults apply: global scope, and one all-harness binding.
 *  A stored entry must still carry an explicit scope, so a corrupted registry file keeps failing
 *  loudly instead of silently turning an entry into a global capability. */
interface NormalizeOptions {
  acceptMissingScope?: boolean
  acceptMissingBindings?: boolean
}

function normalizeInput(value: unknown, options: NormalizeOptions = {}): UtilityDefinitionInput {
  if (!isRecord(value)) throw new TypeError('Utility definition must be an object')
  const kind = value['kind']
  if (typeof kind !== 'string' || !UTILITY_KINDS.has(kind as UtilityKind)) {
    throw new TypeError('Utility kind is invalid')
  }
  const enabled = value['enabled'] === undefined ? true : value['enabled']
  if (typeof enabled !== 'boolean') throw new TypeError('Utility enabled must be a boolean')
  const activation = value['activation'] === undefined ? 'on_demand' : value['activation']
  if (typeof activation !== 'string' || !ACTIVATIONS.has(activation as UtilityActivation)) {
    throw new TypeError('Utility activation is invalid')
  }

  return {
    kind: kind as UtilityKind,
    name: boundedString(value['name'], 'Utility name', 1, 120),
    description: boundedString(value['description'], 'Utility description', 0, 2_000),
    enabled,
    activation: normalizeActivation(kind as UtilityKind, activation as UtilityActivation),
    scope: normalizeScope(value['scope'], options),
    config: parseConfig(kind as UtilityKind, value['config']),
    credentials: parseCredentials(value['credentials']),
    harnessBindings: normalizeBindings(kind as UtilityKind, value['harnessBindings'], options)
  }
}

function parseConfig(kind: UtilityKind, value: unknown): UtilityConfigMap[UtilityKind] {
  if (!isRecord(value)) throw new TypeError('Utility config must be an object')
  rejectInlineSecrets(value)
  switch (kind) {
    case 'mcp': {
      const transport = value['transport']
      if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') {
        throw new TypeError('MCP transport is invalid')
      }
      const command = optionalString(value['command'], 'MCP command', 500)
      const url = optionalUrl(value['url'], 'MCP URL')
      if (transport === 'stdio' && !command)
        throw new TypeError('stdio MCP utilities require a command')
      if (transport !== 'stdio' && !url)
        throw new TypeError(`${transport} MCP utilities require a URL`)
      return {
        transport,
        ...(command ? { command } : {}),
        ...(value['args'] === undefined
          ? {}
          : { args: stringArray(value['args'], 'MCP arguments') }),
        ...(url ? { url } : {}),
        ...(value['environment'] === undefined
          ? {}
          : { environment: stringRecord(value['environment'], 'MCP environment') }),
        ...(value['headers'] === undefined
          ? {}
          : { headers: stringRecord(value['headers'], 'MCP headers') }),
        ...(value['oauth'] === undefined ? {} : { oauth: parseMcpOAuthConfig(value['oauth']) })
      }
    }
    case 'skill':
      return {
        instructions: boundedString(value['instructions'], 'Skill instructions', 1, 200_000),
        ...(value['supportingFiles'] === undefined
          ? {}
          : { supportingFiles: relativePathArray(value['supportingFiles']) })
      }
    case 'web_search':
    case 'web_fetch':
      return {
        ...(value['provider'] === undefined
          ? {}
          : { provider: parseWebToolProvider(value['provider']) }),
        ...(optionalUrl(value['endpoint'], 'Web utility endpoint')
          ? { endpoint: optionalUrl(value['endpoint'], 'Web utility endpoint') }
          : {}),
        ...(value['headers'] === undefined
          ? {}
          : { headers: stringRecord(value['headers'], 'Web utility headers') })
      }
    case 'computer_use':
      return {
        backend: boundedString(value['backend'], 'Computer-use backend', 1, 120),
        ...(optionalUrl(value['endpoint'], 'Computer-use endpoint')
          ? { endpoint: optionalUrl(value['endpoint'], 'Computer-use endpoint') }
          : {})
      }
    case 'provider':
      return {
        providerId: identifier(value['providerId'], 'Provider ID'),
        ...(optionalUrl(value['endpoint'], 'Provider endpoint')
          ? { endpoint: optionalUrl(value['endpoint'], 'Provider endpoint') }
          : {}),
        ...(optionalString(value['defaultModel'], 'Default model', 256)
          ? { defaultModel: optionalString(value['defaultModel'], 'Default model', 256) }
          : {})
      }
    case 'image_descriptor':
      return {
        harnessId: optionalString(value['harnessId'], 'Image descriptor harness ID', 256) ?? '',
        providerId: optionalString(value['providerId'], 'Image descriptor provider ID', 256) ?? '',
        modelId: optionalString(value['modelId'], 'Image descriptor model ID', 256) ?? ''
      }
  }
}

function parseWebToolProvider(value: unknown): WebToolProviderId {
  if (typeof value !== 'string' || !WEB_TOOL_PROVIDERS.has(value as WebToolProviderId)) {
    throw new TypeError('Web utility provider is invalid')
  }
  return value as WebToolProviderId
}

/**
 * App-owned scope default. A definition that arrives without a scope is stored as global:
 * it is what the installation contract means, and narrowing it stays an explicit choice.
 */
function normalizeScope(value: unknown, options: NormalizeOptions): UtilityScope {
  if (value === undefined && options.acceptMissingScope === true) return { level: 'global' }
  return parseScope(value)
}

/**
 * App-owned harness default. A definition that names no harness is stored with a single `*`
 * binding, which `resolve` reads as "every harness, present and future". That is what
 * "installed globally" means here: the capability lives in the app's one global store, and a
 * harness added later resolves it with no reinstall. Naming individual harnesses stays an
 * explicit, narrower choice.
 */
function normalizeBindings(
  kind: UtilityKind,
  value: unknown,
  options: NormalizeOptions
): HarnessUtilityBinding[] {
  if (value === undefined && options.acceptMissingBindings === true) {
    return [{ harnessId: ALL_HARNESSES_BINDING_ID, ...defaultBinding(kind) }]
  }
  return parseBindings(value)
}

/** Strategy the all-harness default uses for one kind, matching the app-owned seeds. */
function defaultBinding(kind: UtilityKind): Omit<HarnessUtilityBinding, 'harnessId'> {
  switch (kind) {
    case 'skill':
      return { strategy: 'skill' }
    case 'mcp':
      return { strategy: 'mcp' }
    case 'image_descriptor':
      return { strategy: 'native', nativeCapability: 'image_descriptor' }
    case 'computer_use':
      return { strategy: 'native', nativeCapability: 'browser' }
    case 'web_search':
    case 'web_fetch':
      return { strategy: 'environment', nativeCapability: kind }
    case 'provider':
      return { strategy: 'provider' }
  }
}

/**
 * App-owned activation invariant. Neither an MCP server nor a skill is ever
 * launched natively into a harness. An MCP client runs inside the turn behind
 * the utility gateway, so `always` has no path to run and would leave the
 * utility inert. A skill is knowledge rather than wiring: whether it applies is
 * a property of the task, not of the utility, so the agent reads its
 * description and loads the ones that match. Either way it normalizes to
 * `on_demand` on every write and on every registry read, which also repairs
 * entries stored before this invariant.
 */
function normalizeActivation(kind: UtilityKind, activation: UtilityActivation): UtilityActivation {
  return kind === 'mcp' || kind === 'skill' ? 'on_demand' : activation
}

function parseScope(value: unknown): UtilityScope {
  if (!isRecord(value)) throw new TypeError('Utility scope must be an object')
  if (value['level'] === 'global') return { level: 'global' }
  if (value['level'] === 'project') {
    return { level: 'project', projectId: identifier(value['projectId'], 'Project ID') }
  }
  if (value['level'] === 'thread') {
    return {
      level: 'thread',
      projectId: identifier(value['projectId'], 'Project ID'),
      threadId: identifier(value['threadId'], 'Thread ID')
    }
  }
  throw new TypeError('Utility scope level is invalid')
}

function parseCredentials(value: unknown): UtilityCredentialMetadata[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError('Utility credentials must be an array')
  const ids = new Set<string>()
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new TypeError(`Utility credential ${index} must be an object`)
    const credential: UtilityCredentialMetadata = {
      id: identifier(entry['id'], `Utility credential ${index} ID`),
      label: boundedString(entry['label'], `Utility credential ${index} label`, 1, 120),
      secretRef: identifier(entry['secretRef'], `Utility credential ${index} secret reference`),
      required: entry['required'] === true,
      ...(optionalString(entry['environmentVariable'], 'Credential environment variable', 160)
        ? {
            environmentVariable: optionalString(
              entry['environmentVariable'],
              'Credential environment variable',
              160
            )
          }
        : {})
    }
    if (entry['required'] !== true && entry['required'] !== false) {
      throw new TypeError(`Utility credential ${index} required must be a boolean`)
    }
    if (ids.has(credential.id))
      throw new TypeError(`Duplicate utility credential ID: ${credential.id}`)
    ids.add(credential.id)
    return credential
  })
}

function parseBindings(value: unknown): HarnessUtilityBinding[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new TypeError('Harness bindings must be an array')
  const harnesses = new Set<string>()
  return value.map((entry, index) => {
    if (!isRecord(entry)) throw new TypeError(`Harness binding ${index} must be an object`)
    const strategy = entry['strategy']
    if (
      typeof strategy !== 'string' ||
      !BINDING_STRATEGIES.has(strategy as HarnessUtilityBinding['strategy'])
    ) {
      throw new TypeError(`Harness binding ${index} strategy is invalid`)
    }
    const binding: HarnessUtilityBinding = {
      harnessId:
        entry['harnessId'] === ALL_HARNESSES_BINDING_ID
          ? ALL_HARNESSES_BINDING_ID
          : identifier(entry['harnessId'], `Harness binding ${index} harness ID`),
      strategy: strategy as HarnessUtilityBinding['strategy'],
      ...(optionalString(entry['nativeCapability'], 'Native capability', 120)
        ? { nativeCapability: optionalString(entry['nativeCapability'], 'Native capability', 120) }
        : {}),
      ...(optionalString(entry['transportName'], 'Transport name', 160)
        ? { transportName: optionalString(entry['transportName'], 'Transport name', 160) }
        : {}),
      ...(entry['options'] === undefined
        ? {}
        : {
            options: checkedNonSecretRecord(entry['options'], 'Harness binding options')
          })
    }
    if (harnesses.has(binding.harnessId)) {
      throw new TypeError(`Duplicate harness binding: ${binding.harnessId}`)
    }
    harnesses.add(binding.harnessId)
    return binding
  })
}

function rejectInlineSecrets(value: Record<string, unknown>): void {
  for (const [key, nested] of Object.entries(value)) {
    if (SENSITIVE_CONFIG_KEY.test(key)) {
      if (typeof nested === 'string' && /\{env:[A-Za-z_][A-Za-z0-9_]*\}/u.test(nested)) {
        continue
      }
      throw new TypeError(`Utility config field "${key}" must use an opaque credential reference`)
    }
    if (isRecord(nested)) rejectInlineSecrets(nested)
    if (Array.isArray(nested)) {
      for (const entry of nested) {
        if (isRecord(entry)) rejectInlineSecrets(entry)
      }
    }
  }
}

function scopeApplies(scope: UtilityScope, context: UtilityResolutionContext): boolean {
  if (scope.level === 'global') return true
  if (scope.projectId !== context.projectId) return false
  return scope.level === 'project' || scope.threadId === context.threadId
}

function matchesTaskQuery(utility: UtilityDefinition, query: string | undefined): boolean {
  const normalizedQuery = query?.toLocaleLowerCase().replaceAll(/[_-]+/gu, ' ').trim()
  if (!normalizedQuery) return false
  return [utility.name, utility.kind, utility.description]
    .map((value) => value.toLocaleLowerCase().replaceAll(/[_-]+/gu, ' ').trim())
    .filter((value) => value.length >= 3)
    .some((value) => normalizedQuery.includes(value))
}

function scopesEqual(left: UtilityScope, right: UtilityScope): boolean {
  if (left.level !== right.level) return false
  if (left.level === 'global' && right.level === 'global') return true
  if (left.level === 'project' && right.level === 'project') {
    return left.projectId === right.projectId
  }
  if (left.level === 'thread' && right.level === 'thread') {
    return left.projectId === right.projectId && left.threadId === right.threadId
  }
  return false
}

function scopeRank(scope: UtilityScope): number {
  return scope.level === 'thread' ? 2 : scope.level === 'project' ? 1 : 0
}

function normalizeCapability(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '_')
    .replaceAll(/^_+|_+$/gu, '')
}

function assertUpdate(value: UtilityDefinitionPatch): void {
  if (!isRecord(value)) throw new TypeError('Utility update must be an object')
  const allowed = new Set([
    'name',
    'description',
    'enabled',
    'activation',
    'scope',
    'config',
    'credentials',
    'harnessBindings'
  ])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`Unsupported utility update field: ${key}`)
  }
}

function assertSearchOptions(value: UtilitySearchOptions): void {
  if (!isRecord(value)) throw new TypeError('Utility search options must be an object')
  if (value.query !== undefined) boundedString(value.query, 'Utility search query', 0, 500)
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    throw new TypeError('Utility search enabled filter must be a boolean')
  }
  if (value.kinds !== undefined) {
    if (!Array.isArray(value.kinds) || value.kinds.some((kind) => !UTILITY_KINDS.has(kind))) {
      throw new TypeError('Utility search kinds are invalid')
    }
  }
  if (value.scope !== undefined) parseScope(value.scope)
}

function assertResolutionContext(value: UtilityResolutionContext): void {
  if (!isRecord(value)) throw new TypeError('Utility resolution context must be an object')
  identifier(value.harnessId, 'Harness ID')
  if (value.projectId !== undefined) identifier(value.projectId, 'Project ID')
  if (value.threadId !== undefined) {
    identifier(value.threadId, 'Thread ID')
    if (!value.projectId) throw new TypeError('Thread utility resolution requires a project ID')
  }
  if (
    value.nativeCapabilities !== undefined &&
    (!Array.isArray(value.nativeCapabilities) ||
      value.nativeCapabilities.some((capability) => typeof capability !== 'string'))
  ) {
    throw new TypeError('Native capabilities must be an array of strings')
  }
  if (value.includeOnDemand !== undefined && typeof value.includeOnDemand !== 'boolean') {
    throw new TypeError('includeOnDemand must be a boolean')
  }
}

function relativePathArray(value: unknown): string[] {
  const paths = stringArray(value, 'Skill supporting files')
  for (const path of paths) {
    if (path.startsWith('/') || path.startsWith('\\') || path.split(/[\\/]+/u).includes('..')) {
      throw new TypeError(`Skill supporting file must be a relative config-root path: ${path}`)
    }
  }
  return paths
}

function stringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new TypeError(`${label} must be an array of strings`)
  }
  return value.map((entry) => boundedString(entry, label, 0, 2_000))
}

function stringRecord(value: unknown, label: string): Record<string, string> {
  const record = plainRecord(value, label)
  const result: Record<string, string> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== 'string') throw new TypeError(`${label} values must be strings`)
    result[boundedString(key, `${label} key`, 1, 160)] = boundedString(
      entry,
      `${label} value`,
      0,
      4_000
    )
  }
  return result
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`)
  return structuredClone(value)
}

function checkedNonSecretRecord(value: unknown, label: string): Record<string, unknown> {
  const record = plainRecord(value, label)
  rejectInlineSecrets(record)
  return record
}

function optionalUrl(value: unknown, label: string): string | undefined {
  const text = optionalString(value, label, 2_000)
  if (!text) return undefined
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw new TypeError(`${label} must be a valid URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`${label} must use HTTP or HTTPS`)
  }
  if (
    parsed.username ||
    parsed.password ||
    [...parsed.searchParams.keys()].some((key) => SENSITIVE_CONFIG_KEY.test(key))
  ) {
    throw new TypeError(`${label} must use an opaque credential reference for secrets`)
  }
  return parsed.toString()
}

function identifier(value: unknown, label: string): string {
  const text = boundedString(value, label, 1, 256)
  assertId(text, label)
  return text
}

function assertId(value: string, label: string): void {
  if (!SAFE_ID.test(value)) throw new TypeError(`${label} contains unsupported characters`)
}

function requiredString(value: unknown, label: string): string {
  return boundedString(value, label, 1, 256)
}

function optionalString(value: unknown, label: string, maxLength: number): string | undefined {
  return value === undefined ? undefined : boundedString(value, label, 0, maxLength)
}

function boundedString(
  value: unknown,
  label: string,
  minLength: number,
  maxLength: number
): string {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`)
  const normalized = value.trim()
  if (normalized.length < minLength || normalized.length > maxLength) {
    throw new TypeError(`${label} must be between ${minLength} and ${maxLength} characters`)
  }
  return normalized
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
