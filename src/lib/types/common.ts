/** Destination identity for restart-safe composer attachment files. */
export interface AttachmentStorageScope {
  kind: 'project' | 'chat'
  projectId: string
  threadId: string
}

/** One file a composer staged before its chat existed, moved into that chat's
 *  own scratch path: `from` is where it was staged, `to` where it lives now. The
 *  composer repoints the attachment it still holds at `to`. */
export interface DraftAttachmentMove {
  from: string
  to: string
}

export type ProviderType = 'cli' | 'api' | 'hybrid'

export type HarnessExecutionTarget =
  | { kind: 'native' }
  | { kind: 'wsl'; distribution: string }
  /** Runs from CodeInOven's bundled copy (no CLI install on this machine). */
  | { kind: 'bundled' }

/** Provider-normalized reasoning effort forwarded to the selected harness. */
export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'

/**
 * Inference speed contract for a turn. `fast` requests the harness's
 * speed-prioritizing tier under the hood   for opencode that is a `*-fast`
 * model id, for codex a `service_tier = "fast"` config override. Only models
 * the harness catalog marks fast-capable expose the choice. Defaults to `normal`.
 */
export type InferenceMode = 'normal' | 'fast' | 'ultrafast'

/** How tool-call permissions are handled for a thread.
 *
 *  `read_only` comes before `auto_review` and is never the default: the agent
 *  may read the project and discuss plans, but writes are confined to the
 *  workspace's tmp and work directories. `oven_mode` is the highest level,
 *  strictly more permissive than `full_access`, and exists only for a thread
 *  whose composer is set to an external Oven (a remote machine). See
 *  `src/lib/permission-level.ts` for its semantics. */
export type PermissionLevel = 'read_only' | 'auto_review' | 'full_access' | 'oven_mode'

/** Harness/provider/model identity used for a secondary agent role. */
export interface ModelRuntimeSettings {
  inferenceMode?: InferenceMode
  contextWindow?: number
}

export interface AgentModelSelection extends ModelRuntimeSettings {
  harnessId: string
  providerId: string
  modelId: string
  /** Credential container used for this role. Missing means the harness Default account. */
  accountId?: string
  /** Reasoning effort for the role. When absent, the thread's own level is used. */
  thinkingLevel?: ThinkingLevel
}

/** Reply to a tool permission request. */
export type PermissionReply = 'once' | 'always' | 'reject'

/** A model identity without thinking preferences, e.g. the model executing a turn. */
export type ModelIdentity = Pick<AgentModelSelection, 'harnessId' | 'providerId' | 'modelId'>
