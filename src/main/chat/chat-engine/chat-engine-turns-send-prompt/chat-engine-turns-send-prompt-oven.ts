import { Logger } from '../../../system/logger'
import type { Thread, ThreadSettings } from '../../../../lib/types'
import { ovenPiRuntime, ovenPiTurnApplies } from '../../../ovens/oven-pi-runtime'
import type { ChatEngine } from '../../chat-engine'

/** The Oven half of sending a prompt: binding one pi turn to the Oven it runs on. */
export class ChatEngineTurnsSendPromptOven {
  constructor(private readonly host: ChatEngine) {}

  /**
   * Prepare one pi turn on the Oven its thread is pinned to, and route its
   * session there.
   *
   * Returns the checkout the turn runs in, or null when the turn is not a pi
   * turn on an Oven and the one-shot Oven path owns it instead. Everything the
   * Oven has to put in place first (harness, git, clone, account) is the same
   * preparation the one-shot path performs, so the two cannot drift; the session
   * is created before that work starts so the steps it publishes reach the
   * thread's working trace.
   */
  async bindOvenPiTurn(thread: Thread, settings: ThreadSettings): Promise<string | null> {
    const runtime = ovenPiRuntime()
    if (!runtime || !ovenPiTurnApplies(settings, true)) return null
    const ovenId = settings.ovenId
    if (!ovenId) return null
    const account = await this.host.state.accountRegistry.resolveForProvider(
      settings.harnessId,
      settings.providerId,
      settings.accountId
    )
    const sessionId = await this.host.ensureSession(thread.projectId, thread.id, 'pi')
    const startedAt = Date.now()
    this.host.registerSession(
      sessionId,
      thread.projectId,
      thread.id,
      thread.settings?.ovenPath ?? '',
      settings.permissionLevel,
      'pi'
    )
    // Reading the Oven's own state is the first round trip, and it happens
    // before any preparation step exists to report. Say what the turn is doing
    // now rather than leaving the trace empty until that answer arrives.
    const ovenLabel = await this.host.state.ovenChat.nameFor(ovenId)
    this.host.units['turns-sessions'].publishWorkingNote(sessionId, `Preparing ${ovenLabel}…`)
    const prepared = await this.host.state.ovenChat.prepareForTurn(thread, settings, {
      sessionId,
      startedAt,
      account,
      ovenLabel
    })
    // The session id was minted here, but this turn runs the harness there: bind
    // the record to the Oven's checkout, or the next request rejects a live
    // session as unavailable.
    await runtime.driver?.adoptSessionPath(prepared.root, sessionId, thread.title)
    // Re-register with the root this turn actually runs in. `ovenPath` is only
    // known once that root is resolved, and on a chat's first turn it is still
    // empty, so the registry described the session as working in this app's own
    // folder. The file-access policy reads its workspace from that record, which
    // made every command inside the real workspace look like it reached outside
    // it and asked for approval.
    this.host.registerSession(
      sessionId,
      thread.projectId,
      thread.id,
      prepared.root,
      settings.permissionLevel,
      'pi'
    )
    // The route is what makes this session's `sendPrompt` start its process on
    // the Oven, and the storage is what makes every handoff file this turn
    // publishes land beside that process instead of on this machine.
    await runtime.bind({
      sessionId,
      ovenId,
      prepared,
      config: () => this.host.storage.getConfig()
    })
    // Say on the session record itself which thread it belongs to. The record
    // already carries the Oven's own pi session id and survives a restart, so
    // stamping the thread is what lets the app find this conversation again from
    // the thread alone   after a harness switch, or when the thread's session
    // column is no longer the only key it can trust.
    try {
      await runtime.driver?.tagSessionThread?.(prepared.root, sessionId, thread.id)
    } catch (error) {
      // Best effort: an untagged record only costs relocation, never this turn.
      Logger.dev('Oven session thread tagging failed:', error)
    }
    return prepared.root
  }
}
