/**
 * Secrets a thread collected through a `cio_ask_secret` card.
 *
 * Their values live in the same encrypted vault as project env secrets; only the
 * owner and update time are listed here, never a value.
 */
export interface AgentSecretSummary {
  threadId: string
  environmentVariable: string
  label: string
  /** Last write time, or 0 for a record written before it was recorded. */
  updatedAt: number
  /** True when the vault no longer holds the referenced value. */
  missing?: boolean
  threadTitle?: string
  projectId?: string
  projectName?: string
}

/** One thread secret to read, rotate or remove. */
export interface AgentSecretReference {
  threadId: string
  environmentVariable: string
}

/** A replacement value for one thread secret. */
export interface AgentSecretValueRequest extends AgentSecretReference {
  value: string
}
