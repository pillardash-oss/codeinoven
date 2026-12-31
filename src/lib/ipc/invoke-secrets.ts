import type {
  ProjectEnvApplyTextRequest,
  ProjectEnvApplyTextResult,
  ProjectEnvEntry,
  ProjectEnvEntryRequest,
  ProjectEnvEntryToggleRequest,
  ProjectEnvFile,
  ProjectEnvFileRequest,
  ProjectEnvImportRequest,
  ProjectEnvImportResult,
  ProjectEnvInjectRuleRequest,
  ProjectEnvLaunchPreview,
  ProjectEnvPreviewRequest,
  ProjectEnvThreadEntryRequest,
  ProjectEnvThreadValueRequest,
  ProjectEnvValueRequest,
  ProjectEnvValues,
  ProjectEnvWriteResult
} from '../project-env'
import type {
  AgentSecretReference,
  AgentSecretSummary,
  AgentSecretValueRequest
} from '../agent-secrets'
import type { Contract } from './contract-helpers'

/**
 * Renderer boundary for the secrets a user manages.
 *
 * The boundary is one-way for mutations: a value enters as transient input and
 * every reply is a manifest or summary. Only the two editor-only value reads
 * (`envValues` and `agentValue`) return plaintext to the renderer, and both are
 * excluded from the agent-facing app-control catalog.
 */
export const invokeSecretsContract = {
  /** Managed ENV files of one project, and one thread's own entries. */
  'secrets:envList': {} as Contract<[projectId: string], ProjectEnvFile[]>,
  'secrets:envThreadList': {} as Contract<[threadId: string], ProjectEnvEntry[]>,
  'secrets:envSetValue': {} as Contract<[request: ProjectEnvValueRequest], ProjectEnvFile[]>,
  'secrets:envRemoveEntry': {} as Contract<[request: ProjectEnvEntryRequest], ProjectEnvFile[]>,
  /** Turn one key on or off while keeping its stored value. */
  'secrets:envSetEntryDisabled': {} as Contract<
    [request: ProjectEnvEntryToggleRequest],
    ProjectEnvFile[]
  >,
  'secrets:envCreateFile': {} as Contract<[request: ProjectEnvFileRequest], ProjectEnvFile[]>,
  /** Replace the commands an env file's keys may be injected into, one per line. */
  'secrets:envSetInjectRule': {} as Contract<
    [request: ProjectEnvInjectRuleRequest],
    ProjectEnvFile[]
  >,
  /** Replace one managed file with the lines of a typed `.env` body. */
  'secrets:envApplyText': {} as Contract<
    [request: ProjectEnvApplyTextRequest],
    ProjectEnvApplyTextResult
  >,
  'secrets:envDeleteFile': {} as Contract<[request: ProjectEnvFileRequest], ProjectEnvFile[]>,
  'secrets:envSetThreadValue': {} as Contract<
    [request: ProjectEnvThreadValueRequest],
    ProjectEnvEntry[]
  >,
  'secrets:envRemoveThreadEntry': {} as Contract<
    [request: ProjectEnvThreadEntryRequest],
    ProjectEnvEntry[]
  >,
  /**
   * The decrypted values of one managed file, for the app's env editor only.
   *
   * A person may see and edit their own environment variables at any time. It is
   * excluded from the agent-facing app-control catalog: no agent tool can call it.
   */
  'secrets:envValues': {} as Contract<[request: ProjectEnvFileRequest], ProjectEnvValues>,
  /** Write one managed file into the project as `NAME=cio://<ref>` lines. */
  'secrets:envWriteToProject': {} as Contract<
    [request: ProjectEnvFileRequest],
    ProjectEnvWriteResult
  >,
  /** What a launch at this directory would inject, described without values. */
  'secrets:envPreview': {} as Contract<
    [request: ProjectEnvPreviewRequest],
    ProjectEnvLaunchPreview
  >,
  'secrets:envImport': {} as Contract<[request: ProjectEnvImportRequest], ProjectEnvImportResult>,
  /** Thread secrets collected by `cio_ask_secret`, without their values. */
  'secrets:agentList': {} as Contract<[], AgentSecretSummary[]>,
  /** One collected thread secret, decrypted for the app's Secrets page only. */
  'secrets:agentValue': {} as Contract<[request: AgentSecretReference], string | null>,
  'secrets:agentSetValue': {} as Contract<[request: AgentSecretValueRequest], AgentSecretSummary[]>,
  'secrets:agentRemove': {} as Contract<[request: AgentSecretReference], AgentSecretSummary[]>
}
