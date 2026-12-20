import {
  isPlausibleContextWindow,
  validateModelRuntimeSettings
} from '../../../lib/model-runtime-settings'
import type {
  BoundScopeRebind,
  ChecklistItemStatus,
  CreateProjectInput,
  CreateThreadInput,
  HistoryRole,
  InferenceMode,
  ThreadSettings,
  ThreadStatus,
  ThreadTitleSource
} from '../../../lib/types'
import {
  assertEnum,
  assertRecord,
  rejectUnknownFields,
  validateBoundedInteger,
  validateBoundedString,
  validateBoolean,
  validateEntityId
} from './primitives'
import {
  THREAD_SETTLED_OUTCOMES,
  type ThreadSettledOutcome
} from '../../../lib/thread-status-policy'
import { LOCAL_OVEN_ID } from '../../../lib/ovens'

const THREAD_STATUSES = new Set<ThreadStatus>([
  'created',
  'planning',
  'awaiting_approval',
  'spec',
  'executing',
  'working-paused',
  'interrupted',
  'completed',
  'failed'
])
const HISTORY_ROLES = new Set<HistoryRole>(['user', 'assistant', 'system', 'tool'])
const THREAD_SETTLED_OUTCOME_SET = new Set<ThreadSettledOutcome>(THREAD_SETTLED_OUTCOMES)
const CHECKLIST_ITEM_STATUSES = new Set<ChecklistItemStatus>([
  'pending',
  'in_progress',
  'complete',
  'failed'
])
const THINKING_LEVELS = new Set<ThreadSettings['thinkingLevel']>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
])
const INFERENCE_MODES = new Set<InferenceMode>(['normal', 'fast', 'ultrafast'])
const TITLE_MODES = new Set<NonNullable<ThreadSettings['titleMode']>>(['model', 'deterministic'])
const PERMISSION_LEVELS = new Set<ThreadSettings['permissionLevel']>([
  'read_only',
  'auto_review',
  'full_access',
  // Oven Mode, above Full Access: only a thread whose composer is set to an
  // external Oven runs with it, so it has to be storable here or such a thread
  // could never be saved or restored.
  'oven_mode'
])
const PROJECT_SOURCES = new Set<NonNullable<CreateProjectInput['source']>>(['local', 'ssh'])
const CHANGE_TRACKING_MODES = new Set<NonNullable<CreateProjectInput['changeTrackingMode']>>([
  'git',
  'manual'
])
const THREAD_TITLE_SOURCES = new Set<ThreadTitleSource>(['default', 'auto', 'manual'])

const THREAD_SETTINGS_FIELDS = new Set([
  'assistantBehaviorSession',
  'ovenId',
  'ovenPath',
  'harnessId',
  'providerId',
  'accountId',
  'modelId',
  'titleMode',
  'thinkingLevel',
  'inferenceMode',
  'contextWindow',
  'permissionLevel',
  'assignmentMode',
  'planMode',
  'loopMode',
  'reportToCoordinator',
  'fileSystemMode',
  'loopAuditor',
  'auditorPrompt',
  'imageDescriptor',
  'imageDescriptorFallback',
  'stoppedByUserAt',
  'donIntroAskedAt'
])
const AGENT_MODEL_SELECTION_FIELDS = new Set([
  'harnessId',
  'providerId',
  'modelId',
  'accountId',
  'thinkingLevel',
  'inferenceMode',
  'contextWindow'
])
const CREATE_PROJECT_FIELDS = new Set([
  'name',
  'path',
  'source',
  'host',
  'ovenId',
  'providerId',
  'workflowId',
  'threadLimit',
  'hidden',
  'color',
  'iconType',
  'changeTrackingMode'
])
const CREATE_THREAD_FIELDS = new Set([
  'id',
  'projectId',
  'providerId',
  'title',
  'workingDirectory',
  'settings',
  'titleSource',
  'scopeBucketId',
  'assistantId',
  'assistantGettingStarted',
  'assistantTaskId',
  'scheduled',
  'boundScope'
])

const BOUND_SCOPE_FIELDS = new Set(['projectId', 'scopeBucketId', 'homeProjectId'])

/**
 * A thread's bound project scope, as the renderer may submit it.
 *
 * Shape only: whether the project exists and the bucket is still on its board
 * is a database question, so the thread manager answers it where it already has
 * both repos. A half-written pair is rejected here rather than stored, because
 * a row with a project and no scope names no checkout at all.
 */
export function validateBoundScope(value: unknown): BoundScopeRebind {
  const input = assertRecord(value, 'Bound scope')
  rejectUnknownFields(input, BOUND_SCOPE_FIELDS, 'bound scope')
  if (input.projectId === undefined || input.scopeBucketId === undefined) {
    throw new TypeError('A bound scope needs both a project and a scope bucket')
  }
  const bound: BoundScopeRebind = {
    projectId: validateEntityId(input.projectId, 'Bound project ID'),
    scopeBucketId: validateEntityId(input.scopeBucketId, 'Bound scope bucket ID')
  }
  if (input.homeProjectId !== undefined) {
    bound.homeProjectId = validateEntityId(input.homeProjectId, 'Bound home project ID')
  }
  return bound
}

export function validateThreadStatus(value: unknown): ThreadStatus {
  return assertEnum(value, THREAD_STATUSES, 'thread status')
}

export function validateThreadSettledOutcome(value: unknown): ThreadSettledOutcome {
  return assertEnum(value, THREAD_SETTLED_OUTCOME_SET, 'thread settled outcome')
}

export function validateThreadTitleSource(value: unknown): ThreadTitleSource {
  return assertEnum(value, THREAD_TITLE_SOURCES, 'thread title source')
}

export function validateHistoryRole(value: unknown): HistoryRole {
  return assertEnum(value, HISTORY_ROLES, 'history role')
}

export function validateChecklistItemStatus(value: unknown): ChecklistItemStatus {
  return assertEnum(value, CHECKLIST_ITEM_STATUSES, 'checklist item status')
}

export function validateThreadSettings(value: unknown): ThreadSettings {
  const input = assertRecord(value, 'Thread settings')
  // Settings persisted before the legacy `engineeringMode` flag was scrubbed
  // still carry it   tolerate and drop it instead of rejecting the payload.
  const { engineeringMode: _legacyEngineeringMode, ...rest } = input
  rejectUnknownFields(rest, THREAD_SETTINGS_FIELDS, 'thread settings')

  const settings: ThreadSettings = {
    harnessId: validateEntityId(input.harnessId, 'Harness ID'),
    providerId: validateBoundedString(input.providerId, 'Provider ID', 0, 128),
    modelId: validateBoundedString(input.modelId, 'Model ID', 0, 256),
    thinkingLevel: assertEnum(input.thinkingLevel, THINKING_LEVELS, 'thinking level'),
    permissionLevel: assertEnum(input.permissionLevel, PERMISSION_LEVELS, 'permission level'),
    assignmentMode:
      input.assignmentMode === undefined
        ? false
        : validateBoolean(input.assignmentMode, 'Assignment'),
    loopMode: input.loopMode === undefined ? false : validateBoolean(input.loopMode, 'Achievement')
  }
  if (input.planMode !== undefined) settings.planMode = validateBoolean(input.planMode, 'Plan mode')
  if (input.assistantBehaviorSession !== undefined) {
    const session = assertRecord(input.assistantBehaviorSession, 'Assistant behavior session')
    rejectUnknownFields(
      session,
      new Set(['startedAt', 'dismissals', 'saved']),
      'assistant behavior session'
    )
    settings.assistantBehaviorSession = {
      startedAt: validateBoundedInteger(
        session.startedAt,
        'Session start',
        0,
        Number.MAX_SAFE_INTEGER
      ),
      dismissals: validateBoundedInteger(session.dismissals, 'Session dismissals', 0, 1),
      ...(session.saved === undefined
        ? {}
        : { saved: validateBoolean(session.saved, 'Saved revision') })
    }
  }
  if (input.accountId !== undefined) {
    settings.accountId = validateEntityId(input.accountId, 'Account ID', 256)
  }
  settings.ovenId =
    input.ovenId === undefined ? LOCAL_OVEN_ID : validateEntityId(input.ovenId, 'Oven ID')
  if (input.ovenPath !== undefined) {
    settings.ovenPath = validateBoundedString(input.ovenPath, 'Oven workspace', 1, 4096)
    if (/[\0\r\n]/u.test(settings.ovenPath)) throw new TypeError('Invalid Oven workspace path')
  }
  if (input.inferenceMode !== undefined) {
    settings.inferenceMode = assertEnum(input.inferenceMode, INFERENCE_MODES, 'inference mode')
  }
  if (input.contextWindow !== undefined) {
    // The model's own catalog decides which windows are offered, so this only
    // rejects a value no harness could mean.
    if (!isPlausibleContextWindow(input.contextWindow))
      throw new TypeError('Invalid context window')
    settings.contextWindow = input.contextWindow
  }
  if (input.titleMode !== undefined) {
    settings.titleMode = assertEnum(input.titleMode, TITLE_MODES, 'title mode')
  }
  if (input.fileSystemMode !== undefined) {
    settings.fileSystemMode = validateBoolean(input.fileSystemMode, 'File System')
  }
  if (input.stoppedByUserAt !== undefined) {
    settings.stoppedByUserAt = validateBoundedInteger(
      input.stoppedByUserAt,
      'Stopped-by-user timestamp',
      0,
      Number.MAX_SAFE_INTEGER
    )
  }
  if (input.donIntroAskedAt !== undefined) {
    settings.donIntroAskedAt = validateBoundedInteger(
      input.donIntroAskedAt,
      'Orchestrator introduction timestamp',
      0,
      Number.MAX_SAFE_INTEGER
    )
  }
  if (input.reportToCoordinator !== undefined) {
    settings.reportToCoordinator = validateBoolean(
      input.reportToCoordinator,
      'Worker report to the Sr. Engineer'
    )
  }
  if (input.auditorPrompt !== undefined) {
    settings.auditorPrompt = validateBoundedString(input.auditorPrompt, 'Auditor prompt', 0, 20_000)
  }
  if (input.loopAuditor !== undefined) {
    const auditor = assertRecord(input.loopAuditor, 'Achievement auditor')
    rejectUnknownFields(auditor, AGENT_MODEL_SELECTION_FIELDS, 'Achievement auditor')
    settings.loopAuditor = {
      ...validateModelRuntimeSettings(auditor),
      harnessId: validateEntityId(auditor.harnessId, 'Achievement auditor harness ID'),
      providerId: validateBoundedString(
        auditor.providerId,
        'Achievement auditor provider ID',
        1,
        128
      ),
      modelId: validateBoundedString(auditor.modelId, 'Achievement auditor model ID', 1, 256),
      ...(auditor.accountId === undefined
        ? {}
        : {
            accountId: validateEntityId(auditor.accountId, 'Achievement auditor account ID', 256)
          }),
      ...(auditor.thinkingLevel === undefined
        ? {}
        : {
            thinkingLevel: assertEnum(
              auditor.thinkingLevel,
              THINKING_LEVELS,
              'Achievement auditor thinking level'
            )
          })
    }
  }
  if (input.imageDescriptor !== undefined) {
    const descriptor = assertRecord(input.imageDescriptor, 'Image descriptor')
    rejectUnknownFields(descriptor, AGENT_MODEL_SELECTION_FIELDS, 'image descriptor')
    settings.imageDescriptor = {
      ...validateModelRuntimeSettings(descriptor),
      harnessId: validateEntityId(descriptor.harnessId, 'Image descriptor harness ID'),
      providerId: validateBoundedString(
        descriptor.providerId,
        'Image descriptor provider ID',
        1,
        128
      ),
      modelId: validateBoundedString(descriptor.modelId, 'Image descriptor model ID', 1, 256),
      ...(descriptor.accountId === undefined
        ? {}
        : {
            accountId: validateEntityId(descriptor.accountId, 'Image descriptor account ID', 256)
          }),
      ...(descriptor.thinkingLevel === undefined
        ? {}
        : {
            thinkingLevel: assertEnum(
              descriptor.thinkingLevel,
              THINKING_LEVELS,
              'image descriptor thinking level'
            )
          })
    }
  }
  if (input.imageDescriptorFallback !== undefined) {
    const descriptor = assertRecord(input.imageDescriptorFallback, 'Image descriptor fallback')
    rejectUnknownFields(descriptor, AGENT_MODEL_SELECTION_FIELDS, 'image descriptor fallback')
    settings.imageDescriptorFallback = {
      ...validateModelRuntimeSettings(descriptor),
      harnessId: validateEntityId(descriptor.harnessId, 'Image descriptor fallback harness ID'),
      providerId: validateBoundedString(
        descriptor.providerId,
        'Image descriptor fallback provider ID',
        1,
        128
      ),
      modelId: validateBoundedString(
        descriptor.modelId,
        'Image descriptor fallback model ID',
        1,
        256
      ),
      ...(descriptor.accountId === undefined
        ? {}
        : {
            accountId: validateEntityId(
              descriptor.accountId,
              'Image descriptor fallback account ID',
              256
            )
          }),
      ...(descriptor.thinkingLevel === undefined
        ? {}
        : {
            thinkingLevel: assertEnum(
              descriptor.thinkingLevel,
              THINKING_LEVELS,
              'image descriptor fallback thinking level'
            )
          })
    }
  }
  return settings
}

export function validateCreateProjectInput(value: unknown): CreateProjectInput {
  const input = assertRecord(value, 'Create project input')
  rejectUnknownFields(input, CREATE_PROJECT_FIELDS, 'create project')

  const sanitized: CreateProjectInput = {
    name: validateBoundedString(input.name, 'Project name', 1, 120),
    path: validateBoundedString(input.path, 'Project path', 1, 4096)
  }

  if (input.source !== undefined) {
    sanitized.source = assertEnum(input.source, PROJECT_SOURCES, 'project source')
  }
  if (input.host !== undefined) {
    sanitized.host = validateBoundedString(input.host, 'SSH host', 1, 255)
  }
  if (input.ovenId !== undefined) {
    sanitized.ovenId = validateEntityId(input.ovenId, 'Oven ID')
  }
  if (input.providerId !== undefined) {
    sanitized.providerId = validateEntityId(input.providerId, 'Provider ID')
  }
  if (input.workflowId !== undefined) {
    sanitized.workflowId = validateEntityId(input.workflowId, 'Workflow ID')
  }
  if (input.threadLimit !== undefined) {
    sanitized.threadLimit = validateBoundedInteger(input.threadLimit, 'Thread limit', 1, 1000)
  }
  if (input.hidden !== undefined) {
    sanitized.hidden = validateBoolean(input.hidden, 'Hidden')
  }
  if (input.changeTrackingMode !== undefined) {
    sanitized.changeTrackingMode = assertEnum(
      input.changeTrackingMode,
      CHANGE_TRACKING_MODES,
      'change tracking mode'
    )
  }
  if (input.color !== undefined) {
    if (typeof input.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(input.color)) {
      throw new TypeError('Project color must be a hex colour string (e.g. #ef4444)')
    }
    sanitized.color = input.color
  }
  if (input.iconType !== undefined) {
    sanitized.iconType = validateBoundedString(input.iconType, 'Project icon type', 1, 50)
  }

  return sanitized
}

export function validateCreateThreadInput(value: unknown): CreateThreadInput {
  const input = assertRecord(value, 'Create thread input')
  rejectUnknownFields(input, CREATE_THREAD_FIELDS, 'create thread')

  const sanitized: CreateThreadInput = {
    ...(input.id !== undefined ? { id: validateEntityId(input.id, 'Thread ID') } : {}),
    projectId: validateEntityId(input.projectId, 'Project ID'),
    providerId: validateEntityId(input.providerId, 'Provider ID'),
    title: validateBoundedString(input.title, 'Thread title', 1, 240)
  }

  if (input.workingDirectory !== undefined) {
    sanitized.workingDirectory = validateBoundedString(
      input.workingDirectory,
      'Working directory',
      0,
      4096
    )
  }
  if (input.settings !== undefined) {
    sanitized.settings = validateThreadSettings(input.settings)
  }
  if (input.titleSource !== undefined) {
    sanitized.titleSource = validateThreadTitleSource(input.titleSource)
  }

  if (input.scopeBucketId !== undefined) {
    sanitized.scopeBucketId = validateEntityId(input.scopeBucketId, 'Scope bucket ID')
  }
  if (input.assistantId !== undefined) {
    sanitized.assistantId = validateEntityId(input.assistantId, 'Assistant ID')
  }
  if (input.assistantTaskId !== undefined) {
    sanitized.assistantTaskId = validateEntityId(input.assistantTaskId, 'Assistant task ID')
  }
  if (input.assistantGettingStarted !== undefined) {
    if (typeof input.assistantGettingStarted !== 'boolean') {
      throw new TypeError('Assistant getting-started flag must be a boolean')
    }
    sanitized.assistantGettingStarted = input.assistantGettingStarted
  }
  if (input.scheduled !== undefined) {
    if (typeof input.scheduled !== 'boolean') {
      throw new TypeError('Scheduled flag must be a boolean')
    }
    sanitized.scheduled = input.scheduled
  }
  if (input.boundScope !== undefined) {
    sanitized.boundScope = validateBoundScope(input.boundScope)
  }
  return sanitized
}

const UPDATE_THREAD_FIELDS = new Set([
  'title',
  'titleSource',
  'providerId',
  'workingDirectory',
  'lastActivity',
  'read',
  'assistantGettingStarted',
  'boundScope'
])

export function validateThreadUpdateInput(
  value: unknown
): Partial<
  Pick<
    import('../../../lib/types').Thread,
    | 'title'
    | 'titleSource'
    | 'providerId'
    | 'workingDirectory'
    | 'lastActivity'
    | 'read'
    | 'assistantGettingStarted'
    | 'boundScope'
  >
> {
  const input = assertRecord(value, 'Thread update input')
  rejectUnknownFields(input, UPDATE_THREAD_FIELDS, 'thread update')

  const sanitized: Partial<
    Pick<
      import('../../../lib/types').Thread,
      | 'title'
      | 'titleSource'
      | 'providerId'
      | 'workingDirectory'
      | 'lastActivity'
      | 'read'
      | 'assistantGettingStarted'
      | 'boundScope'
    >
  > = {}

  if (input.title !== undefined) {
    sanitized.title = validateBoundedString(input.title, 'Thread title', 1, 240)
  }
  if (input.titleSource !== undefined) {
    sanitized.titleSource = validateThreadTitleSource(input.titleSource)
  }
  if (input.providerId !== undefined) {
    sanitized.providerId = validateEntityId(input.providerId, 'Provider ID')
  }
  if (input.workingDirectory !== undefined) {
    sanitized.workingDirectory = validateBoundedString(
      input.workingDirectory,
      'Working directory',
      0,
      4096
    )
  }
  if (input.lastActivity !== undefined) {
    sanitized.lastActivity = validateBoundedInteger(
      input.lastActivity,
      'Last activity',
      1,
      Date.now() + 86_400_000
    )
  }
  if (input.read !== undefined) {
    sanitized.read = validateBoolean(input.read, 'Read')
  }
  if (input.assistantGettingStarted !== undefined) {
    sanitized.assistantGettingStarted = validateBoolean(
      input.assistantGettingStarted,
      'Assistant getting-started flag'
    )
  }
  if (input.boundScope !== undefined) {
    sanitized.boundScope = validateBoundScope(input.boundScope)
  }

  return sanitized
}
