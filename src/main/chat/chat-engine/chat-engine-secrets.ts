import { randomUUID } from 'crypto'
import { Logger } from '../../system/logger'
import { validateBoundedString, validateEntityId } from '../../ipc/ipc-validation'
import {
  type AgentSecretResolution,
  type AgentStoredSecret
} from '../../utilities/agent-secret-service'
import type { SecretRequestContext } from '../../utilities/utility-orchestration-service'
import {
  alternativeSecretNames,
  deriveSecretEnvironmentVariable,
  normalizeAgentSecretRequests,
  secretRequestQuestions,
  type AgentSecretPlanEntry
} from '../../../lib/secret-request'
import type { AgentSecretSubmission } from '../../../lib/types'
import type { PendingQuestionInfo } from './chat-engine-types'
import {
  PARTIAL_SECRET_ANSWER_MARKER,
  SECRET_ANSWER_PLACEHOLDER,
  validateSecretSubmissions
} from './chat-engine-pure'
import type { ChatEngine } from '../chat-engine'

/** ChatEngine secrets: one concern, moved verbatim from the composition root. */
export class ChatEngineSecrets {
  constructor(private readonly host: ChatEngine) {}

  /**
   * Store the secrets a user answered into a `cio_ask_secret` card and settle
   * the gateway tool call that asked for them. Each secret is answered on its
   * own, either with a pasted value or with an instruction that lets the app
   * reuse a value the device already holds, so one card can mix the two. Values
   * never reach the transcript or the model: the card is resolved with a
   * placeholder, and the tool answers with the variable names only.
   */
  async answerSecret(
    projectId: string,
    threadId: string,
    requestId: string,
    secrets: AgentSecretSubmission[]
  ): Promise<void> {
    this.host.units['messages'].touchUserActivity()
    projectId = validateEntityId(projectId, 'Project ID')
    threadId = validateEntityId(threadId, 'Thread ID')
    requestId = validateEntityId(requestId, 'Question request ID', 256)
    const pending = this.host.units['questions'].requirePendingQuestion(
      projectId,
      threadId,
      requestId
    )
    const submissions = validateSecretSubmissions(secrets, pending.request.questions)
    await this.settleSecretSubmissions(pending, submissions)
  }

  /**
   * Settle a secret card whose deadline passed, keeping the entries the user had
   * already filled in.
   *
   * Nothing can invent a secret, so an abandoned card still closes. But what the
   * user typed before stepping away is their own input, and dropping it would
   * make them fill the same card in from scratch: the filled entries are stored
   * exactly as a submitted card would store them, and the rest are reported to
   * the agent as unresolved instead of asked for again. The drafts themselves
   * are still dropped with the request, so no value outlives the card. Answers
   * `false` when nothing had been filled, which leaves the card to expire.
   */
  async settleExpiredSecretDrafts(pending: PendingQuestionInfo): Promise<boolean> {
    if (this.host.pendingQuestions.get(pending.request.requestId) !== pending) return false
    const drafts = pending.request.secretDrafts ?? []
    const submissions: AgentSecretSubmission[] = []
    for (const [index, question] of pending.request.questions.entries()) {
      const secretId = question.secretId
      const draft = drafts[index]
      if (!secretId || !draft) continue
      if (draft.alternativeMode) {
        const alternative = (draft.alternative ?? '').trim()
        if (alternative) submissions.push({ secretId, alternative })
        continue
      }
      // Sent as it was typed: whitespace can be part of a value.
      if ((draft.value ?? '').length > 0) submissions.push({ secretId, value: draft.value ?? '' })
    }
    if (submissions.length === 0) return false
    const filledIndexes = new Set(
      submissions.map((submission) =>
        pending.request.questions.findIndex((question) => question.secretId === submission.secretId)
      )
    )
    // The record says the deadline closed the card, and which entries had already
    // been filled, without ever writing a value into durable state.
    const markers = pending.request.questions.map((_, index) =>
      filledIndexes.has(index) ? [PARTIAL_SECRET_ANSWER_MARKER] : []
    )
    this.host.units['misc'].reportAutoAnswer({
      id: pending.request.requestId,
      kind: 'secret',
      outcome: 'expired',
      projectId: pending.request.projectId,
      threadId: pending.request.threadId,
      entries: this.host.units['misc'].autoAnswerEntries(pending.request.questions, markers),
      at: Date.now()
    })
    await this.settleSecretSubmissions(pending, submissions)
    return true
  }

  /**
   * The one path from answered entries to vault state: store what was supplied,
   * report reused and unresolved names, and settle the gateway call waiting on
   * the card with variable names instead of values.
   */
  private async settleSecretSubmissions(
    pending: PendingQuestionInfo,
    submissions: AgentSecretSubmission[]
  ): Promise<void> {
    const stored: AgentStoredSecret[] = []
    const unresolved: string[] = []
    const instructions: string[] = []
    for (const submission of submissions) {
      const question = pending.request.questions.find(
        (candidate) => candidate.secretId === submission.secretId
      )
      const environmentVariable = question?.secretEnvironmentVariable
      if (!question || !environmentVariable) continue
      const label = question.header ?? question.prompt
      const utilityId = question.secretUtilityId
      if ('value' in submission) {
        stored.push(
          await this.host.state.agentSecrets.store({
            secretId: submission.secretId,
            environmentVariable,
            value: submission.value,
            label,
            ...(utilityId ? { utilityId } : {}),
            threadId: pending.request.threadId
          })
        )
        continue
      }
      // An instruction instead of a value: the name the user wrote is only a
      // candidate. The value is still adopted under the variable the agent
      // asked for, and a name with nothing stored behind it is reported back so
      // the agent can adapt instead of asking for the same value again.
      const instruction = validateBoundedString(
        submission.alternative,
        'Alternative instruction',
        1,
        20_000
      )
      instructions.push(instruction)
      const reused = await this.host.state.agentSecrets.reuse({
        secretId: submission.secretId,
        environmentVariable,
        label,
        threadId: pending.request.threadId,
        ...(utilityId ? { utilityId } : {}),
        candidateNames: alternativeSecretNames(instruction)
      })
      if (reused) stored.push(reused)
      else unresolved.push(environmentVariable)
    }
    const answers = pending.request.questions.map(() => [SECRET_ANSWER_PLACEHOLDER])
    pending.resumeSecretAfterSettlement = true
    await this.host.units['questions'].resolvePendingQuestion(
      pending,
      'answered',
      answers,
      async () => {
        pending.settleSecret?.({
          status: instructions.length > 0 ? 'alternative' : stored.length > 0 ? 'set' : 'dismissed',
          secrets: stored,
          ...(instructions.length > 0 ? { alternative: instructions.join('\n\n') } : {}),
          ...(unresolved.length > 0 ? { unresolved } : {})
        })
      }
    )
  }

  /**
   * Surface one `cio_ask_secret` card and wait for the user.
   *
   * The request is app-owned, so nothing is sent to a harness: this registers
   * the pending question, broadcasts it, and settles a promise when the card is
   * submitted or dismissed. Storing is deliberately left to `answerSecret`, which
   * is the single deterministic path from a submitted value to vault state.
   */
  async requestUtilitySecrets(
    input: Record<string, unknown>,
    context: SecretRequestContext
  ): Promise<AgentSecretResolution> {
    const requests = normalizeAgentSecretRequests(input)
    await this.rejectInternalAssignmentSecretRequest(requests, context)
    const entries: AgentSecretPlanEntry[] = requests.map((request) => {
      const id = randomUUID().replace(/-/gu, '').slice(0, 8).toUpperCase()
      return {
        id,
        title: request.title,
        ...(request.description ? { description: request.description } : {}),
        environmentVariable:
          request.environmentVariable ?? deriveSecretEnvironmentVariable(id, request.title),
        ...(request.utilityId ? { utilityId: request.utilityId } : {})
      }
    })
    const requestId = `cio-secret-${randomUUID()}`
    const pending = this.host.registerPendingQuestion(
      context.harnessId,
      context.projectId,
      context.threadId,
      context.projectPath,
      {
        requestId,
        sessionId: context.sessionId,
        questions: secretRequestQuestions(entries)
      },
      await this.host.units['questions'].pendingQuestionTimeoutMs()
    )
    const settled = new Promise<AgentSecretResolution>((resolve) => {
      pending.settleSecret = resolve
    })
    await this.host.threadManager.setStatus(
      context.projectId,
      context.threadId,
      'awaiting_approval',
      {
        read: false
      }
    )
    this.host.broadcast({
      type: 'question.asked',
      sessionId: context.sessionId,
      requestId,
      questions: pending.request.questions
    })
    const resolution = await settled
    const driver = this.host.units['turns-dispatch'].driverForRuntime(
      context.harnessId,
      this.host.sessionRegistry.get(context.sessionId)?.accountId
    )
    if (
      pending.resumeSecretAfterSettlement &&
      driver &&
      !this.host.units['questions-ask'].questionAnswerCanReachLiveTurn(pending, driver)
    ) {
      await this.resumeAfterInactiveSecretRequest(pending, resolution)
    }
    return resolution
  }

  /**
   * The Assignment API is the app's internal worker-to-Sr.-Engineer channel.
   * Its URL and bearer token are already injected into every Assignment thread's
   * shell environment. Never draw a user card for them: the user does not own
   * or know this key, and a card here only stalls a worker that should have
   * used `$CIO_ASSIGNMENT_API_URL` and `$CIO_ASSIGNMENT_API_TOKEN`.
   */
  private async rejectInternalAssignmentSecretRequest(
    requests: Array<{
      title: string
      description?: string
      environmentVariable?: string
    }>,
    context: SecretRequestContext
  ): Promise<void> {
    const thread = await this.host.threadManager.getThread(context.projectId, context.threadId)
    if (!thread?.assignmentId) return
    const asksForAssignmentToken = requests.some((request) => {
      const name = (request.environmentVariable ?? '').toUpperCase()
      if (
        name === 'CIO_ASSIGNMENT_API_TOKEN' ||
        name === 'CIO_ASSIGNMENT_API_URL' ||
        name === 'ASSIGNMENT_API_TOKEN'
      ) {
        return true
      }
      const text = `${request.title} ${request.description ?? ''}`.toLowerCase()
      if (!/\bassignment\b/u.test(text)) return false
      if (/\bassignment\s+api\b/u.test(text)) return true
      return (
        /(?:127\.0\.0\.1|localhost)/u.test(text) &&
        /(?:token|bearer|access\s+key|credential)/u.test(text)
      )
    })
    if (!asksForAssignmentToken) return
    throw new TypeError(
      'The Assignment API is an internal app channel. Its live URL and bearer token are already injected into this thread as CIO_ASSIGNMENT_API_URL and CIO_ASSIGNMENT_API_TOKEN; use those environment variables directly and never ask the user for this token.'
    )
  }

  /** Resume the thread when a secret card settles after its Codex turn ended. */
  async resumeAfterInactiveSecretRequest(
    pending: PendingQuestionInfo,
    resolution: AgentSecretResolution
  ): Promise<void> {
    await this.host.units['turns-sessions'].awaitInactiveResumeIdleFinalization(pending)
    await this.host.units['questions']
      .settleUnresumableQuestionTurn(pending.request.sessionId)
      .catch((error: unknown) => Logger.error('Secret request turn settlement failed:', error))

    const thread = await this.host.threadManager.getThread(
      pending.request.projectId,
      pending.request.threadId
    )
    if (!thread?.settings) {
      throw new Error(`Thread settings are unavailable: ${pending.request.threadId}`)
    }

    const secretReferences = resolution.secrets.map((secret) => ({
      environmentVariable: secret.environmentVariable,
      ...(secret.boundUtilityId ? { boundUtilityId: secret.boundUtilityId } : {}),
      ...(secret.reusedFrom ? { reusedFrom: secret.reusedFrom } : {})
    }))
    const prompt = [
      'Your previous turn ended while waiting for the user to resolve a secret request.',
      resolution.status === 'dismissed'
        ? 'The user dismissed the request. Continue without those secrets, and ask again only if one is essential.'
        : resolution.status === 'alternative'
          ? 'The user answered with an alternative. Its free text is omitted here to keep this prompt free of possible secret values. Use the available references below, adapt around unresolved names, and do not ask for resolved secrets again.'
          : 'The user resolved the request. Secret values remain in the encrypted vault and are not included here. Use the available references below, never print or expose their values, and do not ask for resolved secrets again.',
      JSON.stringify({
        status: resolution.status,
        secrets: secretReferences,
        ...(resolution.unresolved ? { unresolvedEnvironmentVariables: resolution.unresolved } : {})
      })
    ].join('\n\n')
    await this.host.sendPrompt(
      pending.request.projectId,
      pending.request.threadId,
      thread.settings,
      prompt,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      'internal'
    )
  }
}
