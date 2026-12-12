import { Logger } from '../../../system/logger'
import { DEFAULT_HARNESS } from '../../../../lib/harness-default'
import { rawErrorDetail, rawErrorMessage } from '../chat-engine-errors'
import type { ChatEngine } from '../../chat-engine'

/** The failure half of sending a prompt: settling a dispatch that threw. */
export class ChatEngineTurnsSendPromptFailure {
  constructor(private readonly host: ChatEngine) {}

  /**
   * End a turn that failed before its own failure handler could run.
   *
   * A dispatch marks the thread `executing` and persists the user's message
   * before it composes utilities, history and the prompt. Everything in that
   * window used to sit outside the turn's failure contract, so a throw there
   * (an Oven's capability host that would not start, a secret the vault could
   * not resolve, a probe that timed out) left the row saying Executing for ever,
   * with the message persisted, no reply, no error, and nothing to retry from.
   * The turn's own handlers still own every failure they can catch; this only
   * settles a row that is still marked as working after the throw has already
   * escaped them, which is exactly the state nothing else repairs.
   */
  async settleFailedDispatch(projectId: string, threadId: string, error: unknown): Promise<void> {
    try {
      const thread = await this.host.threadManager.getThread(projectId, threadId)
      if (!thread || (thread.status !== 'planning' && thread.status !== 'executing')) return
      const message = rawErrorMessage(error)
      Logger.info('A turn failed before its harness was dispatched', {
        projectId,
        threadId,
        status: thread.status,
        error: message
      })
      await this.host.units['utilities'].cleanupTurnUtilities(thread.sessionId ?? '')
      await this.host.threadManager.setStatus(projectId, threadId, 'failed', {
        read: false,
        error: message,
        errorDetail: rawErrorDetail(error)
      })
      await this.host.units['thread-lifecycle'].broadcastThreadSessionError(
        projectId,
        threadId,
        thread.sessionId ?? '',
        this.host.units['providers-accounts'].fallbackProviderIssue(
          thread.sessionHarnessId ?? (thread.settings?.harnessId || DEFAULT_HARNESS),
          message,
          rawErrorDetail(error)
        )
      )
    } catch (settleError) {
      // Settling must never mask the failure the caller is about to report.
      Logger.error('A failed turn could not be settled on its thread', {
        projectId,
        threadId,
        error: settleError instanceof Error ? settleError.message : String(settleError)
      })
    }
  }
}
