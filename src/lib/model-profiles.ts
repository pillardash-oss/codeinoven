import { isCodeInOvenCustomProviderId } from './custom-provider-id'
import { fastSelectionModelId, supportsFastInference } from './fast-inference'
import { offeredContextWindow } from './model-runtime-settings'
import { resolveDefaultThinkingLevel } from './thinking-presets'
import type {
  InferenceMode,
  ModelProfile,
  PermissionLevel,
  ProviderCatalog,
  ThinkingLevel
} from './types'

/**
 * Model profiles, as pure functions.
 *
 * A profile is a named preset that captures a whole run at once: harness,
 * provider, model, thinking level, speed tier, and permission level. The user
 * builds one from the picker instead of re-tuning five separate controls, and
 * applies it the same way.
 *
 * Everything here is pure and store-free so the picker, the composer, and the
 * IPC boundary all read one definition of what a usable profile is and one
 * implementation of the account rule below.
 */

/**
 * The settings a profile reads and writes.
 *
 * Every surface that can apply a profile holds at least these fields, but not
 * every surface holds a whole `ThreadSettings`: a secondary-agent picker pins a
 * harness, provider, model, and account and owns nothing else. `applyModelProfile`
 * is generic over this shape, so applying a profile returns exactly the record it
 * was handed and a picker never has to invent settings it does not own.
 */
export interface ModelProfileSettings {
  harnessId: string
  providerId: string
  modelId: string
  /** Selected account handle. */
  accountId?: string
  thinkingLevel: ThinkingLevel
  inferenceMode?: InferenceMode
  permissionLevel: PermissionLevel
  /** Carried across a model change only when the new model offers it. */
  contextWindow?: number
}

/** Ceiling on saved profiles, so the picker row and the config stay bounded. */
export const MAX_MODEL_PROFILES = 24

/** Longest accepted profile name. */
export const MODEL_PROFILE_NAME_MAX_LENGTH = 48

/** Longest accepted profile id. */
export const MODEL_PROFILE_ID_MAX_LENGTH = 48

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/u

/** Every speed tier a profile may store, in the order the picker offers them. */
export const MODEL_PROFILE_INFERENCE_MODES: readonly InferenceMode[] = [
  'normal',
  'fast',
  'ultrafast'
]

/**
 * Every permission level a profile may store.
 *
 * Oven Mode is deliberately absent, and must stay absent: a profile is applied
 * from a picker to whatever thread is in front of it, while Oven Mode exists for
 * one condition only   the thread the composer is sending to targets an external
 * Oven (a remote machine) at that moment. Storing it would let one profile hand a
 * local run the highest tier with nothing in the picker saying so, and a profile
 * saved on a remote thread would outlive the machine it was about.
 */
export const MODEL_PROFILE_PERMISSION_LEVELS: readonly PermissionLevel[] = [
  'read_only',
  'auto_review',
  'full_access'
]

/**
 * The level a profile is allowed to carry for a thread running at `level`.
 *
 * A level outside `MODEL_PROFILE_PERMISSION_LEVELS` is clamped to Full Access,
 * the highest tier a profile may name. A profile surface then never shows Oven
 * Mode and never stores it, whichever thread happened to be in front of the
 * picker when the profile was saved.
 */
export function modelProfilePermissionLevel(level: PermissionLevel): PermissionLevel {
  return MODEL_PROFILE_PERMISSION_LEVELS.includes(level) ? level : 'full_access'
}

/** The label a speed tier reads as in a profile row. */
export const MODEL_PROFILE_INFERENCE_LABELS: Readonly<Record<InferenceMode, string>> = {
  normal: 'Standard',
  fast: 'Fast',
  ultrafast: 'Ultrafast'
}

/**
 * The name a profile may store, or null when the input cannot be one.
 *
 * One definition, used by the save path and the rename path alike, because the
 * config boundary refuses a longer name and would reject the whole write rather
 * than the one field.
 */
export function normalizeModelProfileName(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MODEL_PROFILE_NAME_MAX_LENGTH) return null
  return trimmed
}

/**
 * Turn a name into a stable id.
 *
 * The id is what a row is keyed by, so it is derived once from the name the user
 * typed and then kept: a later rename leaves the row's identity alone. A name
 * with nothing sluggable in it becomes `profile` rather than an empty id.
 */
export function modelProfileIdFromLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MODEL_PROFILE_ID_MAX_LENGTH)
    .replace(/-+$/u, '')
  return slug.length > 0 && PROFILE_ID_PATTERN.test(slug) ? slug : 'profile'
}

/** Whether a string is a usable profile id. */
export function isModelProfileId(value: string): boolean {
  return PROFILE_ID_PATTERN.test(value)
}

/**
 * A free id for a new profile named `label`.
 *
 * Two rows may never share an id, so a second `Deep review` becomes
 * `deep-review-2` instead of making the name ambiguous in the picker.
 */
export function uniqueModelProfileId(
  profiles: readonly ModelProfile[] | undefined | null,
  label: string
): string {
  const taken = new Set((profiles ?? []).map((profile) => profile.id))
  const base = modelProfileIdFromLabel(label)
  if (!taken.has(base)) return base
  for (let suffix = 2; suffix <= MAX_MODEL_PROFILES + taken.size; suffix += 1) {
    const candidate = `${base.slice(0, MODEL_PROFILE_ID_MAX_LENGTH - 4)}-${suffix}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base.slice(0, MODEL_PROFILE_ID_MAX_LENGTH - 8)}-${taken.size + 2}`
}

/**
 * The profiles with `id` renamed to `name`, or null when `name` cannot be stored.
 *
 * The id survives the rename, because it is the row's identity and not a handle
 * derived from the name it currently carries. An id that is not in the list
 * yields the list unchanged: the caller persists what it gets back, and a row
 * that has already been deleted must not come back under a new name.
 */
export function renameModelProfile(
  profiles: readonly ModelProfile[],
  id: string,
  name: string
): ModelProfile[] | null {
  const normalized = normalizeModelProfileName(name)
  if (!normalized) return null
  return profiles.map((profile) => (profile.id === id ? { ...profile, name: normalized } : profile))
}

/**
 * Whether a profile names enough to be applied.
 *
 * A profile missing any of harness, provider or model would resolve to somewhere
 * the user never chose, so it is treated as unusable and never offered, rather
 * than being applied to a plausible default.
 */
export function isUsableModelProfile(
  profile: ModelProfile | undefined | null
): profile is ModelProfile {
  return Boolean(
    profile &&
    isModelProfileId(profile.id) &&
    profile.harnessId &&
    profile.providerId &&
    profile.modelId
  )
}

/** Only the profiles that can actually be applied, in the order the user listed them. */
export function usableModelProfiles(
  profiles: readonly ModelProfile[] | undefined | null
): ModelProfile[] {
  return (Array.isArray(profiles) ? profiles : []).filter(isUsableModelProfile)
}

/** Restore the saved account, retaining the old fallback for legacy profiles. */
export function modelProfileAccountId(
  profile: ModelProfile,
  current: Pick<ModelProfileSettings, 'harnessId' | 'accountId'>
): string | undefined {
  if (isCodeInOvenCustomProviderId(profile.providerId)) return undefined
  if (profile.accountId) return profile.accountId
  if (profile.harnessId === current.harnessId) {
    return current.accountId ?? `${profile.harnessId}.default`
  }
  return `${profile.harnessId}.default`
}

/**
 * The settings a profile applies to, given the catalog it is resolved against.
 *
 * The catalog is only needed so the stored thinking level and speed tier can be
 * checked against what the target model actually offers. A stored value the model
 * cannot run is dropped rather than committed, which is the same rule
 * `withModelSelection` and `normalizeFastInference` apply to a manual switch: a
 * profile written months ago against a model that has since dropped its fast
 * tier must not resurrect a model id that no longer exists.
 */
export function applyModelProfile<T extends ModelProfileSettings>(
  current: T,
  profile: ModelProfile,
  catalogs: readonly ProviderCatalog[] = []
): T {
  const model = findProfileModel(profile, catalogs)
  // A profile's stored level is the user's own choice, so it wins outright whenever
  // the catalog cannot contradict it. `resolveDefaultThinkingLevel` only reports
  // `undefined` for a model that declares no presets at all, which says nothing
  // about the level; substituting the current level there would silently discard
  // the one field the user explicitly saved.
  const thinkingLevel =
    resolveDefaultThinkingLevel(model?.thinkingPresets, undefined, profile.thinkingLevel) ??
    profile.thinkingLevel
  const inferenceMode = profileInferenceMode(
    profile,
    model?.fastSupported,
    model?.ultrafastSupported
  )
  const modelId =
    inferenceMode === 'fast'
      ? fastSelectionModelId(profile.harnessId, profile.modelId)
      : profile.modelId
  const modelChanged =
    profile.harnessId !== current.harnessId ||
    profile.providerId !== current.providerId ||
    modelId !== current.modelId
  return {
    ...current,
    harnessId: profile.harnessId,
    providerId: profile.providerId,
    modelId,
    accountId: modelProfileAccountId(profile, current),
    thinkingLevel,
    inferenceMode,
    permissionLevel: profile.permissionLevel,
    ...(profile.contextWindow !== undefined || profile.accountId !== undefined
      ? {
          contextWindow:
            model === undefined
              ? (profile.contextWindow ?? undefined)
              : offeredContextWindow(model, profile.contextWindow ?? undefined)
        }
      : modelChanged
        ? {
            // An unset window belongs to the harness. Only an explicit choice the new
            // model actually offers is carried over; anything else is dropped so the
            // picker falls back to that model's own window rather than running a
            // budget belonging to the model the user just left.
            contextWindow: offeredContextWindow(model, current.contextWindow)
          }
        : {})
  }
}

/** The catalog provider a profile names, when the catalog reports one. */
function findProfileProvider(
  profile: ModelProfile,
  catalogs: readonly ProviderCatalog[]
): ProviderCatalog | undefined {
  return catalogs.find(
    (candidate) => candidate.harnessId === profile.harnessId && candidate.id === profile.providerId
  )
}

/** The catalog entry for the model a profile names, when the catalog reports one. */
function findProfileModel(
  profile: ModelProfile,
  catalogs: readonly ProviderCatalog[]
): ProviderCatalog['models'][number] | undefined {
  return findProfileProvider(profile, catalogs)?.models.find(
    (candidate) => candidate.id === profile.modelId
  )
}

/**
 * The speed tier a profile can actually request.
 *
 * Standard always survives. Fast needs a model that exposes a fast tier, and
 * ultrafast is only real on a model that advertises it, so a profile saved
 * against a faster sibling falls back to standard instead of targeting a model
 * id that does not exist.
 */
function profileInferenceMode(
  profile: ModelProfile,
  fastSupported?: boolean,
  ultrafastSupported?: boolean
): InferenceMode {
  if (profile.inferenceMode === 'ultrafast') return ultrafastSupported ? 'ultrafast' : 'normal'
  if (profile.inferenceMode === 'fast') {
    return supportsFastInference(profile.harnessId, profile.providerId, fastSupported)
      ? 'fast'
      : 'normal'
  }
  return 'normal'
}

/**
 * The model id a profile's speed tier resolves to, matching the composer's own
 * fast swap in `withInferenceMode`.
 */
export function modelProfileModelId(profile: ModelProfile): string {
  return profile.inferenceMode === 'fast'
    ? fastSelectionModelId(profile.harnessId, profile.modelId)
    : profile.modelId
}

/** Match all saved settings, including context window and account. */
export function activeModelProfile(
  profiles: readonly ModelProfile[] | undefined | null,
  settings: Pick<
    ModelProfileSettings,
    | 'harnessId'
    | 'providerId'
    | 'modelId'
    | 'thinkingLevel'
    | 'inferenceMode'
    | 'permissionLevel'
    | 'accountId'
    | 'contextWindow'
  >
): ModelProfile | null {
  const inferenceMode = settings.inferenceMode ?? 'normal'
  const matching = usableModelProfiles(profiles).filter(
    (profile) =>
      profile.harnessId === settings.harnessId &&
      profile.providerId === settings.providerId &&
      (settings.modelId === profile.modelId || settings.modelId === modelProfileModelId(profile)) &&
      profile.thinkingLevel === settings.thinkingLevel &&
      profile.inferenceMode === inferenceMode &&
      profile.permissionLevel === settings.permissionLevel &&
      (profile.contextWindow ?? undefined) === settings.contextWindow
  )
  return (
    matching.find((profile) => profile.accountId === settings.accountId) ??
    matching.find((profile) => profile.accountId === undefined) ??
    null
  )
}

/**
 * Everything a profile row names, resolved against the catalog.
 *
 * The harness and provider are drawn as icons by the row that lists profiles, so
 * this carries the text left over: which model runs, how hard it reasons, and
 * which speed tier it buys. Resolution is best-effort on purpose: a catalog that
 * has not reported the model yet falls back to the stored names instead of
 * leaving the row blank.
 */
export interface ModelProfileDisplay {
  /** Model name, or the stored id while the catalog has not resolved it. */
  modelName: string
  /** Provider name, when the catalog reports one. */
  providerName?: string
  /** Label of the preset the stored thinking level maps to, when the model declares it. */
  thinkingLabel?: string
  /** Label of the stored speed tier. */
  inferenceLabel: string
}

/** Resolve a profile's display names against the catalog. */
export function modelProfileDisplay(
  profile: ModelProfile,
  catalogs: readonly ProviderCatalog[] = []
): ModelProfileDisplay {
  const model = findProfileModel(profile, catalogs)
  return {
    // The model name is preferred over the raw id because a row reads as a choice
    // the user makes, not as a catalog key they would have to recognise.
    modelName: model?.name ?? profile.modelId,
    providerName: findProfileProvider(profile, catalogs)?.name,
    thinkingLabel:
      model?.thinkingPresets?.find((preset) => preset.id === profile.thinkingLevel)?.label ??
      profile.thinkingLevel,
    inferenceLabel: MODEL_PROFILE_INFERENCE_LABELS[profile.inferenceMode] ?? 'Standard'
  }
}

/**
 * One line describing what a profile runs on, for a picker row.
 *
 * `undefined` joins are dropped: a profile saved before a model declared a
 * thinking level must not read as `Opus 4.1 · undefined · Standard`.
 */
export function modelProfileSummary(
  profile: ModelProfile,
  catalogs: readonly ProviderCatalog[] = []
): string {
  const display = modelProfileDisplay(profile, catalogs)
  return [
    display.modelName,
    display.thinkingLabel,
    display.inferenceLabel,
    profile.contextWindow ? `${profile.contextWindow.toLocaleString()} tokens` : undefined,
    profile.accountId
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ')
}
