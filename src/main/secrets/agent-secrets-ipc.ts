import { trustedIpcMain as ipcMain } from '../ipc/trusted-ipc-main'
import { validateEntityId } from '../ipc/ipc-validation'
import { validateCollectedSecretEnvironmentVariable } from '../../lib/secret-names'
import type {
  AgentSecretReference,
  AgentSecretSummary,
  AgentSecretValueRequest
} from '../../lib/agent-secrets'
import type { AgentSecretService } from '../utilities/agent-secret-service'

/** Longest value the Secrets page may submit for a thread secret. */
const VALUE_LIMIT = 16_384

export interface AgentSecretContext {
  threadTitle?: string
  projectId?: string
  projectName?: string
}

export interface AgentSecretsIpcOptions {
  /** Names the thread and project a collected secret belongs to, when still present. */
  describeThread?: (threadId: string) => Promise<AgentSecretContext | null>
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function reference(value: unknown): AgentSecretReference {
  const input = record(value, 'Agent secret request')
  return {
    threadId: validateEntityId(input['threadId'], 'Thread ID'),
    environmentVariable: validateCollectedSecretEnvironmentVariable(
      String(input['environmentVariable'] ?? '')
    )
  }
}

function valueRequest(value: unknown): AgentSecretValueRequest {
  const input = record(value, 'Agent secret update')
  const raw = input['value']
  if (typeof raw !== 'string' || !raw || raw.length > VALUE_LIMIT) {
    throw new TypeError('Secret value is invalid')
  }
  return { ...reference(input), value: raw }
}

/**
 * The renderer boundary for thread secrets collected by `cio_ask_secret`.
 *
 * Listing and mutations return summaries never values; the one read channel is
 * excluded from the agent-facing app-control catalog so no agent can list or
 * resolve another thread's stored secret through it.
 */
export function registerAgentSecretsIpc(
  getService: () => AgentSecretService | null,
  options: AgentSecretsIpcOptions = {}
): void {
  function service(): AgentSecretService {
    const current = getService()
    if (!current) throw new Error('Agent secret storage is not ready')
    return current
  }

  async function list(): Promise<AgentSecretSummary[]> {
    const summaries = await service().listSecrets()
    const described = new Map<string, AgentSecretContext | null>()
    return Promise.all(
      summaries.map(async (summary) => {
        if (!options.describeThread) return summary
        if (!described.has(summary.threadId)) {
          described.set(
            summary.threadId,
            await options.describeThread(summary.threadId).catch(() => null)
          )
        }
        const context = described.get(summary.threadId)
        return context ? { ...summary, ...context } : summary
      })
    )
  }

  ipcMain.handle('secrets:agentList', () => list())
  ipcMain.handle('secrets:agentValue', (_, request: unknown) => {
    const input = reference(request)
    return service().readSecret(input.threadId, input.environmentVariable)
  })
  ipcMain.handle('secrets:agentSetValue', async (_, request: unknown) => {
    const input = valueRequest(request)
    await service().setSecret(input.threadId, input.environmentVariable, input.value)
    return list()
  })
  ipcMain.handle('secrets:agentRemove', async (_, request: unknown) => {
    const input = reference(request)
    await service().removeSecret(input.threadId, input.environmentVariable)
    return list()
  })
}
