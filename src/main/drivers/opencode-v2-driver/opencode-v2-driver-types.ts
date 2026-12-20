import type { ChildProcess } from 'node:child_process'
import type { OpenCodeV2Client } from '../../opencode-v2/opencode-v2-client'

export interface ServerHandle {
  projectPath: string
  runtimeId: string | null
  /** Epoch ms the process was spawned, so a fresh catalog read can wait for it. */
  startedAt: number
  port: number
  baseUrl: string
  password: string
  client: OpenCodeV2Client
  process: ChildProcess
  /** Idempotent teardown of the spawned process (SIGTERM, then SIGKILL). */
  close(): Promise<void>
  /** Aborts the SSE subscription loop when the server is disposed. */
  abortController: AbortController
}

export interface IsolatedHandle extends ServerHandle {
  sessionId: string
}
