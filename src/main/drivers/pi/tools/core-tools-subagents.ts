/**
 * Generated sub-agent subsystem: worker session runtime, stop-request handling, live stream forwarding, and the cio_spawn_agent, cio_agent_status, and cio_agent_output tools.
 *
 * The returned text is one fragment of the generated core-tools extension
 * source; pi-core-tools-extension.ts concatenates every fragment in order so
 * the emitted module is byte-for-byte identical to the original single string.
 */
import {
  CIO_AGENT_MESSAGE_TOOL_NAME,
  CIO_AGENT_OUTPUT_TOOL_NAME,
  CIO_AGENT_STATUS_TOOL_NAME,
  CIO_SPAWN_AGENT_TOOL_NAME,
  CIO_SUBAGENT_DONE_MESSAGE_TYPE,
  CIO_SUBAGENT_STREAM_STATUS_KEY
} from '../../../../lib/core-tools'
import { CREATE_ASSIGNMENT_TOOL_NAME } from '../../../../lib/engineering-tools'
import { ORCHESTRATION_TARGETS_TOOL_NAME } from '../../../../lib/orchestration-tools'
import { PAWN_AGENT_TOOL_NAME } from '../../../../lib/pawn-tools'

export function piCoreToolsSubagentSource(): string {
  return `  // ── Sub-agent spawning ──────────────────────────────────────────────
  // Sub-agents are nested pi sessions ("worker threads") controlled by the
  // primary agent. A worker receives the same spawn tool the primary has, so a
  // piece of work discovered halfway down can get its own context instead of
  // being pushed back to one head, and the four-worker ceiling is shared by the
  // whole chain. Every worker's permission requests ride the root extension-UI
  // context, so the permission card always appears on the thread the user reads.
  const CIO_SUBAGENT_MARKER = 'cio-subagent:'
  // Workers running at the same time in this one harness process. Each is a
  // full nested session with its own model stream and tool loop, so this caps
  // the fan-out the user's machine and provider quota see at once. Overflow
  // does not raise the ceiling: the primary agent queues behind it, and the
  // way past it is to move work onto pawn agents, each on a real thread of its
  // own, up to the recommended batch of four per account, which is what the
  // refusal message below and the prompt guidelines point at.
  const CIO_SUBAGENT_MAX_CONCURRENT = 4
  const CIO_SUBAGENT_OUTPUT_CAP = 20000
  const CIO_SUBAGENT_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const subAgents = new Map()
  let subAgentCounter = 0

  // Distilled behavior contract injected into every worker prompt. Assembled by
  // the app from its single source of truth rather than written here, so the
  // worker rules stay in one reviewable place beside the primary agent rules.
  const CIO_WORKER_CONTRACT = __CIO_WORKER_CONTRACT_LITERAL__

  // ── App-owned stop requests ──────────────────────────────────────────
  // Pi's abort RPC reaches only the root run; workers are nested in-process
  // sessions the app cannot address. The driver publishes a stop request into
  // this session's stop-flag file when the user stops the thread (or one
  // worker), and this is the only code that can act on it.
  const CIO_STOP_FLAG_PATH = process.env.CIO_STOP_FLAG_PATH || ''
  // The workers a thread move carried to this instance. The adopting driver
  // writes the roster before the resumed thread's first turn; this session
  // starts each worker from its own session file and empties the file again.
  const CIO_HANDOFF_WORKERS_PATH = process.env.CIO_HANDOFF_WORKERS_PATH || ''
  // The workers this session is running right now. A background worker has no
  // persisted card until its turn is flushed, so a thread that is moving has no
  // roster anywhere else: this file is what the adopting instance reads while
  // the departure is still settling.
  const CIO_LIVE_SUBAGENTS_PATH = process.env.CIO_LIVE_SUBAGENTS_PATH || ''
  // Poll window while workers are live: two orders of magnitude below a
  // worker's own turn latency, and armed only while a worker runs, so an idle
  // session never polls.
  const CIO_STOP_POLL_MS = 400
  let stopFlagMtimeMs = -1
  let stopRequestToken = ''
  let stopRequestChildIds = []
  let stopRequestReason = ''
  let transferStopApplied = false
  let consumedStopToken = ''
  let stopApplied = false
  let stopPollTimer = null

  /** Read the app's stop request (mtime-cached). The driver clears the token
   *  when the next turn starts, so an old request can never stop fresh work. */
  function readStopRequest() {
    try {
      const info = statSync(CIO_STOP_FLAG_PATH)
      if (info.mtimeMs !== stopFlagMtimeMs) {
        stopFlagMtimeMs = info.mtimeMs
        const parsed = JSON.parse(readFileSync(CIO_STOP_FLAG_PATH, 'utf8'))
        const source = typeof parsed === 'object' && parsed !== null ? parsed : {}
        stopRequestToken = typeof source.token === 'string' ? source.token : ''
        stopRequestChildIds = Array.isArray(source.childSessionIds) ? source.childSessionIds : []
        stopRequestReason = typeof source.reason === 'string' ? source.reason : ''
      }
    } catch {
      stopFlagMtimeMs = -1
      stopRequestToken = ''
      stopRequestChildIds = []
      stopRequestReason = ''
    }
    return stopRequestToken
  }

  /** True while the app has a stop request this session has not applied yet. */
  function hasStopRequest() {
    const token = readStopRequest()
    return token !== '' && token !== consumedStopToken
  }

  /**
   * Apply the pending stop request. Each request is applied exactly once, and
   * an applied stop stays sticky until the next agent start: a worker spawned
   * after the sweep still belongs to the stopped turn, and the turn-end guard
   * must not wake the primary afterwards.
   */
  function applyStopRequest() {
    if (hasStopRequest()) {
      consumedStopToken = stopRequestToken
      const ids = stopRequestChildIds
      // A thread move stops this run but not its work: the workers are handed
      // to the instance adopting the thread, so they keep their session files
      // and their cards stay in flight instead of being stamped as ended.
      const handOff = stopRequestReason === 'transfer'
      for (const record of subAgents.values()) {
        if (record.status !== 'running') continue
        if (ids.length > 0 && !ids.includes(record.childSessionId)) continue
        if (handOff) {
          transferStopApplied = true
          handOffSubAgent(record)
        } else {
          stopSubAgent(record)
        }
      }
      stopApplied = true
    }
    return stopApplied
  }

  /** True when the app's pending stop request covers this worker. */
  function stopRequestCovers(record) {
    if (!hasStopRequest()) return false
    const ids = stopRequestChildIds
    return ids.length === 0 || ids.includes(record.childSessionId)
  }

  /**
   * Stop one worker for good: abort its run and remember the stop, so its
   * settle reports 'aborted' instead of a completed run and it never wakes the
   * primary with a done notification.
   */
  function stopSubAgent(record) {
    if (record.status !== 'running') return
    record.status = 'aborted'
    record.stopRequested = true
    try {
      void record.session.abort()
    } catch {}
  }

  /**
   * End one worker's run for a thread move, keeping its work resumable.
   *
   * The move is not a stop: this process is going away, but the worker is not
   * abandoned. Its session file is what the adopting instance reopens, so the
   * record keeps reporting 'running' (it is still in flight, just elsewhere),
   * its transcript is never discarded, and it never reports a failed or
   * finished result to a primary agent that has already left.
   */
  function handOffSubAgent(record) {
    if (record.status !== 'running') return
    record.handedOff = true
    try {
      void record.session.abort()
    } catch {}
    publishLiveSubAgents()
  }

  /**
   * Rewrite this session's live worker roster.
   *
   * Only workers still in flight (or handed to another instance) belong in it:
   * a finished worker is either on its card or reported to the primary, and a
   * stale entry would make a later resume start work that already happened.
   */
  function publishLiveSubAgents() {
    const workers = []
    for (const record of subAgents.values()) {
      if (record.status !== 'running' && record.handedOff !== true) continue
      if (!record.sessionFile) continue
      workers.push({
        agentId: record.agentId,
        purpose: record.purpose,
        sessionFile: record.sessionFile,
        childSessionId: record.childSessionId,
        ...(record.modelId ? { modelId: record.modelId } : {}),
        ...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel } : {}),
        ...(record.instructions ? { prompt: record.instructions } : {})
      })
    }
    try {
      writeFileSync(CIO_LIVE_SUBAGENTS_PATH, JSON.stringify({ workers }))
    } catch {}
  }

  /** Poll for stop requests, only while workers are live. */
  function ensureStopWatcher() {
    if (stopPollTimer) return
    readWatchedChildren()
    stopPollTimer = setInterval(function () {
      applyStopRequest()
      readWatchedChildren()
      let running = false
      for (const record of subAgents.values()) {
        if (record.status === 'running') {
          running = true
          break
        }
      }
      if (running) return
      clearInterval(stopPollTimer)
      stopPollTimer = null
    }, CIO_STOP_POLL_MS)
    // Never hold pi's event loop open on the app's behalf.
    if (typeof stopPollTimer.unref === 'function') stopPollTimer.unref()
  }

  function capOutput(text) {
    return text.length > CIO_SUBAGENT_OUTPUT_CAP
      ? text.slice(0, CIO_SUBAGENT_OUTPUT_CAP) + '\\n…(output truncated)'
      : text
  }

  // ── App-owned sub-agent watch state ──────────────────────────────────
  // The app names the child transcripts it is displaying right now in this
  // session's watch file. Token deltas and partial tool output exist only for
  // the live typewriter, so they are forwarded for watched children alone:
  // an unwatched worker still streams every structural record (messages, tool
  // calls, lifecycle, settle), which is all the card, the transcript capture
  // and the settle path need.
  const CIO_WATCH_FLAG_PATH = process.env.CIO_SUBAGENT_WATCH_PATH || ''
  const CIO_WATCHED_CHILD_IDS = new Set()
  let watchFlagMtimeMs = -1

  /** Read the app's watched-children list (mtime-cached). */
  function readWatchedChildren() {
    try {
      const info = statSync(CIO_WATCH_FLAG_PATH)
      if (info.mtimeMs === watchFlagMtimeMs) return
      watchFlagMtimeMs = info.mtimeMs
      const parsed = JSON.parse(readFileSync(CIO_WATCH_FLAG_PATH, 'utf8'))
      const source = typeof parsed === 'object' && parsed !== null ? parsed : {}
      const ids = Array.isArray(source.childSessionIds) ? source.childSessionIds : []
      CIO_WATCHED_CHILD_IDS.clear()
      for (const id of ids) {
        if (typeof id === 'string' && id) CIO_WATCHED_CHILD_IDS.add(id)
      }
    } catch {
      watchFlagMtimeMs = -1
      CIO_WATCHED_CHILD_IDS.clear()
    }
  }

  /** True while the app is displaying this child's transcript. */
  function isChildWatched(childSessionId) {
    return CIO_WATCHED_CHILD_IDS.has(childSessionId)
  }

  function subAgentText(message) {
    const content = Array.isArray(message && message.content) ? message.content : []
    const parts = []
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim())
      }
    }
    return parts.join('\\n\\n')
  }

  function subAgentFiles(record) {
    const files = Array.isArray(record.files) ? record.files : []
    return files.slice().sort()
  }

  function subAgentPayload(record) {
    return {
      agentId: record.agentId,
      purpose: record.purpose,
      childSessionId: record.childSessionId,
      ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
      status: record.status,
      ...(record.modelId ? { model: record.modelId } : {}),
      thinkingLevel: record.thinkingLevel,
      ...(record.error ? { error: record.error } : {}),
      files: subAgentFiles(record),
      output: record.output
    }
  }

  function sendSubAgentUpdate(onUpdate, record) {
    if (!onUpdate) return
    try {
      onUpdate({
        content: [
          { type: 'text', text: CIO_SUBAGENT_MARKER + JSON.stringify(subAgentPayload(record)) }
        ]
      })
    } catch {}
  }

  // ── Live sub-agent event stream ──────────────────────────────────────
  // A child session runs in-process, so the app can only see it through
  // this extension. Every child event is forwarded to the host over pi's
  // fire-and-forget \`setStatus\` channel: not the tool-update channel (pi
  // stops delivering updates once a background spawn's tool call returns)
  // and never \`sendMessage\` (that would leak the whole transcript into the
  // primary agent's context). The driver maps each forwarded record with the
  // same record mapper a root thread uses and emits child-scoped events, so
  // a sub-agent transcript streams exactly like a normal thread instead of
  // waiting for pi to flush the child's session file to disk.
  const CIO_SUBAGENT_STREAM_KEY = '${CIO_SUBAGENT_STREAM_STATUS_KEY}'
  // One stdout record per flush window: a chatty worker must not flood the
  // harness pipe with one record per streamed token.
  const CIO_SUBAGENT_STREAM_FLUSH_MS = 120
  const CIO_SUBAGENT_STREAM_MAX_RECORD = 24000
  const CIO_SUBAGENT_STREAM_MAX_CHUNK = 48000
  const CIO_SUBAGENT_STREAM_MAX_TEXT = 8000

  function capStreamText(value) {
    if (typeof value !== 'string') return value
    if (value.length <= CIO_SUBAGENT_STREAM_MAX_TEXT) return value
    return value.slice(0, CIO_SUBAGENT_STREAM_MAX_TEXT) + '\\n…(truncated for the live view)'
  }

  function streamContent(content) {
    if (!Array.isArray(content)) return []
    const blocks = []
    for (const block of content) {
      const value = recordValue(block)
      if (!value) continue
      if (value.type === 'text') {
        blocks.push({ type: 'text', text: capStreamText(value.text) })
        continue
      }
      if (value.type === 'thinking') {
        blocks.push({ type: 'thinking', thinking: capStreamText(value.thinking) })
        continue
      }
      if (value.type === 'toolCall') {
        blocks.push({
          type: 'toolCall',
          id: value.id,
          name: value.name,
          arguments: streamArgs(value.arguments)
        })
      }
    }
    return blocks
  }

  function streamArgs(args) {
    const value = recordValue(args)
    if (!value) return undefined
    const trimmed = {}
    for (const [key, item] of Object.entries(value)) {
      trimmed[key] = typeof item === 'string' ? capStreamText(item) : item
    }
    return trimmed
  }

  function streamMessage(message) {
    const value = recordValue(message)
    if (!value) return undefined
    return {
      ...(value.id ? { id: value.id } : {}),
      ...(value.role ? { role: value.role } : {}),
      ...(value.model ? { model: value.model } : {}),
      ...(value.provider ? { provider: value.provider } : {}),
      ...(value.usage ? { usage: value.usage } : {}),
      ...(value.stopReason ? { stopReason: value.stopReason } : {}),
      ...(value.isError === true ? { isError: true } : {}),
      ...(value.toolCallId ? { toolCallId: value.toolCallId } : {}),
      ...(value.toolName ? { toolName: value.toolName } : {}),
      ...(typeof value.errorMessage === 'string'
        ? { errorMessage: capStreamText(value.errorMessage) }
        : {}),
      content: streamContent(value.content)
    }
  }

  function streamResult(result) {
    const value = recordValue(result)
    if (!value) return undefined
    return {
      ...(value.isError === true ? { isError: true } : {}),
      ...(typeof value.error === 'string' ? { error: capStreamText(value.error) } : {}),
      content: streamContent(value.content)
    }
  }

  /**
   * Trim one child session event down to the fields the driver's Pi record
   * mapper needs. Dropping the bulk (partial messages, image data, oversized
   * tool output) keeps the forwarded stream roughly the size of a root
   * thread's own event stream.
   */
  function trimStreamRecord(event) {
    if (!event || typeof event !== 'object') return null
    const lifecycle = {
      ...(event.reason ? { reason: event.reason } : {}),
      ...(event.aborted === true ? { aborted: true } : {}),
      ...(typeof event.errorMessage === 'string'
        ? { errorMessage: capStreamText(event.errorMessage) }
        : {}),
      ...(typeof event.success === 'boolean' ? { success: event.success } : {}),
      ...(typeof event.finalError === 'string'
        ? { finalError: capStreamText(event.finalError) }
        : {}),
      ...(event.result ? { result: streamResult(event.result) } : {})
    }
    if (
      event.type === 'turn_start' ||
      event.type === 'agent_start' ||
      event.type === 'agent_settled' ||
      event.type === 'compaction_start' ||
      event.type === 'compaction_end' ||
      event.type === 'auto_compaction_start' ||
      event.type === 'auto_compaction_end' ||
      event.type === 'auto_retry_start' ||
      event.type === 'auto_retry_end'
    ) {
      return { type: event.type, ...lifecycle }
    }
    if (event.type === 'message_start') {
      return { type: 'message_start', message: streamMessage(event.message) }
    }
    if (event.type === 'message_update') {
      const delta = recordValue(event.assistantMessageEvent)
      const message = recordValue(event.message)
      if (!delta) return null
      return {
        type: 'message_update',
        message: { ...(message && message.id ? { id: message.id } : {}), role: message && message.role },
        assistantMessageEvent: {
          type: delta.type,
          contentIndex: delta.contentIndex,
          ...(typeof delta.delta === 'string' ? { delta: delta.delta } : {})
        }
      }
    }
    if (event.type === 'message_end') {
      return { type: 'message_end', message: streamMessage(event.message) }
    }
    if (event.type === 'tool_execution_start') {
      return {
        type: 'tool_execution_start',
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: streamArgs(event.args)
      }
    }
    if (event.type === 'tool_execution_update') {
      return {
        type: 'tool_execution_update',
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: streamArgs(event.args),
        partialResult: streamResult(event.partialResult)
      }
    }
    if (event.type === 'tool_execution_end') {
      return {
        type: 'tool_execution_end',
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: streamArgs(event.args),
        isError: event.isError === true,
        result: streamResult(event.result)
      }
    }
    if (event.type === 'turn_end') {
      // Tool results already streamed as \`tool_execution_end\`; the turn end
      // only contributes the completion (usage, stop reason, failure).
      return { type: 'turn_end', message: streamMessage(event.message), toolResults: [] }
    }
    return null
  }

  /**
   * Batched forwarder for one child session. Records are queued and flushed
   * every window, split into bounded records, and the final flush carries the
   * settle signal so the driver can close the child's transcript.
   */
  function createSubAgentStream(parentCtx, childSessionId) {
    let queue = []
    let timer = null

    function send(records, extra) {
      if (records.length === 0 && !extra) return
      const ui = parentCtx && parentCtx.ui
      if (!ui || typeof ui.setStatus !== 'function') return
      try {
        ui.setStatus(
          CIO_SUBAGENT_STREAM_KEY,
          JSON.stringify({ childSessionId, records, ...(extra || {}) })
        )
      } catch {}
    }

    function flush(extra) {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      const pending = queue
      queue = []
      let batch = []
      let size = 0
      for (const record of pending) {
        let encoded
        try {
          encoded = JSON.stringify(record)
        } catch {
          continue
        }
        if (encoded.length > CIO_SUBAGENT_STREAM_MAX_RECORD) continue
        if (size > 0 && size + encoded.length > CIO_SUBAGENT_STREAM_MAX_CHUNK) {
          send(batch)
          batch = []
          size = 0
        }
        batch.push(record)
        size += encoded.length
      }
      send(batch, extra)
    }

    return {
      push(event) {
        // The high-frequency records (per-token deltas, partial tool output)
        // are forwarded only for a child the app is watching. Everything else
        //   messages, tool calls, lifecycle and the settle record below   is
        // forwarded for every worker, so an unwatched worker's card, status
        // and transcript capture behave exactly as before.
        if (
          (event.type === 'message_update' || event.type === 'tool_execution_update') &&
          !isChildWatched(childSessionId)
        ) {
          return
        }
        const record = trimStreamRecord(event)
        if (!record) return
        queue.push(record)
        if (!timer) timer = setTimeout(function () { flush() }, CIO_SUBAGENT_STREAM_FLUSH_MS)
      },
      settle(status, error, force) {
        flush({
          settled: true,
          status,
          ...(error ? { error } : {}),
          ...(force ? { force: true } : {})
        })
      }
    }
  }

  /**
   * What the primary agent receives: metadata plus ONLY the sub-agent's
   * final message   never the running transcript. The full transcript stays
   * in the sub-agent's own session, viewable in the UI.
   */
  function subAgentResult(record) {
    return {
      agentId: record.agentId,
      purpose: record.purpose,
      childSessionId: record.childSessionId,
      ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
      status: record.status,
      ...(record.modelId ? { model: record.modelId } : {}),
      thinkingLevel: record.thinkingLevel,
      ...(record.error ? { error: record.error } : {}),
      files: subAgentFiles(record),
      output: record.finalOutput || record.output,
      ...(record.endedAt ? { durationMs: record.endedAt - record.startedAt } : {})
    }
  }

  /**
   * What a status poll receives: metadata only, deliberately WITHOUT the
   * worker output. Polling is the hot path (every turn end waits on it) and
   * a finished worker's final message can be tens of thousands of characters,
   * so shipping it on a "is it still running?" question pollutes the primary
   * agent's context with text it may never need. Use ${CIO_AGENT_OUTPUT_TOOL_NAME}
   * to read a finished worker's output on demand.
   */
  function subAgentStatus(record) {
    return {
      agentId: record.agentId,
      purpose: record.purpose,
      status: record.status,
      ...(record.error ? { error: record.error } : {})
    }
  }

  /** Final output of a finished worker; the live preview is the fallback. */
  function subAgentOutput(record) {
    return record.finalOutput || record.output || '(the sub-agent produced no text output)'
  }

  /** Flag a failed worker in the error map returned by ${CIO_AGENT_OUTPUT_TOOL_NAME}. */
  function recordSubAgentError(errors, record) {
    if (record.status !== 'error') return
    errors[record.agentId] = 'Sub-agent failed: ' + (record.error || 'unknown error')
  }

  /**
   * Steer the primary agent when a background sub-agent finishes. Uses a
   * display:false custom message: it reaches the model as a user-role
   * context message (with the final output) but never shows in the
   * transcript   the driver ignores custom-role messages. While the primary
   * is streaming this steers the current run; when idle it triggers a turn.
   */
  function notifySubAgentDone(record) {
    if (!pi || typeof pi.sendMessage !== 'function') return
    // A worker the user stopped must never wake the primary: the point of the
    // stop was to end its work, and a triggerTurn here would start a fresh
    // primary turn seconds after the user pressed stop.
    if (!record || record.stopRequested) return
    const files = subAgentFiles(record)
    const text =
      'Sub-agent done for task ' + record.purpose + ' (' + record.agentId + ', status: ' + record.status + ').' +
      (record.error ? ' Error: ' + record.error : '') +
      (files.length > 0 ? '\\n\\nFiles it worked on (uncommitted, they are yours to validate and commit): ' + files.join(', ') : '') +
      '\\n\\nThis is the final output of the sub-agent   use it as you continue your work:\\n\\n' +
      (record.finalOutput || record.output || '(the sub-agent produced no text output)')
    try {
      void pi.sendMessage(
        {
          customType: '${CIO_SUBAGENT_DONE_MESSAGE_TYPE}',
          content: text,
          display: false,
          // Structured terminal payload for the CodeInOven driver: once this
          // spawn tool call has returned, pi drops tool-execution updates,
          // so this custom message is the only channel that can still close
          // the sub-agent card on the primary thread.
          details: subAgentPayload(record)
        },
        { triggerTurn: true, deliverAs: 'steer' }
      )
    } catch {}
  }

  // ── The delegation channel ──────────────────────────────────────────
  // Delegation used to be one-way and silent until it was over: a worker
  // reported once, at the end, and neither the agent that spawned it nor a
  // sibling could reach it while it worked. These helpers make every worker
  // addressable in both directions, which is what lets an agent work the way a
  // person does   asking a worker a question mid-flight, telling two workers
  // what the other found, correcting a direction without starting over.
  //
  // Delivery is a steer, not a queue: a running pi session takes a prompt sent
  // while streaming into the work in progress, so the worker reads the message
  // as its next turn instead of after it has already finished the wrong thing.
  // A message to the primary uses the same display:false custom message the
  // done notification uses, so it reaches the model without appearing as a
  // transcript row the user never typed.
  const CIO_AGENT_MESSAGE_CUSTOM_TYPE = '${CIO_AGENT_MESSAGE_TOOL_NAME}'

  /** How a message reads to the worker or agent receiving it. */
  function agentMessageFrame(from, fromPurpose, text) {
    const origin =
      from === 'primary'
        ? 'the agent that spawned you'
        : 'a sibling worker (' + from + (fromPurpose ? ', ' + fromPurpose : '') + ')'
    return (
      'Message from ' +
      origin +
      ' while you work. Treat it as part of the job you already have: take it into the work in progress and answer only when it asks something you cannot settle yourself.\\n\\n' +
      text
    )
  }

  /** Deliver one message to one recipient, reporting what actually happened. */
  async function deliverAgentMessage(from, fromPurpose, to, message) {
    const text = typeof message === 'string' ? message.trim() : ''
    if (!text) return { to: to, delivered: false, reason: 'The message was empty.' }
    if (to === from) return { to: to, delivered: false, reason: 'You cannot message yourself.' }
    if (to === 'primary') {
      if (!pi || typeof pi.sendMessage !== 'function') {
        return { to: to, delivered: false, reason: 'The primary agent cannot be reached from here.' }
      }
      try {
        void pi.sendMessage(
          {
            customType: CIO_AGENT_MESSAGE_CUSTOM_TYPE,
            content: agentMessageFrame(from, fromPurpose, text),
            display: false
          },
          { triggerTurn: true, deliverAs: 'steer' }
        )
        return { to: to, delivered: true }
      } catch (error) {
        return {
          to: to,
          delivered: false,
          reason: error && error.message ? error.message : String(error)
        }
      }
    }
    const record = subAgents.get(to)
    if (!record) return { to: to, delivered: false, reason: 'Unknown worker id: ' + to }
    if (record.status !== 'running') {
      return {
        to: to,
        delivered: false,
        reason:
          'That worker already finished (' +
          record.status +
          '). Read what it produced with ${CIO_AGENT_OUTPUT_TOOL_NAME} instead of messaging it.'
      }
    }
    try {
      await record.session.prompt(agentMessageFrame(from, fromPurpose, text), {
        expandPromptTemplates: false,
        streamingBehavior: 'steer'
      })
      return { to: to, delivered: true }
    } catch (error) {
      return {
        to: to,
        delivered: false,
        reason: error && error.message ? error.message : String(error)
      }
    }
  }

  /**
   * The messaging tool, bound to whoever holds it.
   *
   * The primary agent registers it once for itself; every worker session gets
   * its own copy bound to its own id, which is what makes sibling messages
   * possible without a registry the model has to maintain.
   */
  function createAgentMessageTool(selfId, selfPurpose) {
    return {
      name: '${CIO_AGENT_MESSAGE_TOOL_NAME}',
      label: 'Message a delegated worker',
      description:
        'Talk to a delegated worker while it runs, or to the agent that spawned you. A message is delivered into the work in progress as a steer, so it reaches the worker instead of waiting for it to finish, and a worker can answer the agent that spawned it or tell another worker what it found. Use it instead of spawning a second worker to carry a correction, a fact another worker discovered, or a question only the other side can answer. Delivery is reported honestly: a worker that already finished is not messaged, and its result is read with ${CIO_AGENT_OUTPUT_TOOL_NAME} instead.',
      promptSnippet: 'Message a running worker, or the agent that spawned you, mid-flight',
      promptGuidelines: [
        'A correction, an answer or a fact another worker found goes to the worker working on it with ${CIO_AGENT_MESSAGE_TOOL_NAME}; never respawn a worker just to change direction.',
        'A worker that needs something only the agent that spawned it knows asks with ${CIO_AGENT_MESSAGE_TOOL_NAME} to "primary" and keeps working; it does not stop and wait.',
        'Two workers on related pieces tell each other what they found with ${CIO_AGENT_MESSAGE_TOOL_NAME} instead of duplicating the other side of the work.'
      ],
      parameters: Type.Object({
        to: Type.String({
          description:
            'Who receives it: a worker id (cio-subagent-N), "primary" for the agent that spawned you, or "all" for the primary and every other running worker.'
        }),
        message: Type.String({
          description:
            'The message itself, written the way you would say it to a colleague: what changed, what you found, or what you need to know.'
        })
      }),
      async execute(_toolCallId, params) {
        const to = typeof params.to === 'string' ? params.to.trim() : ''
        if (!to) {
          return textResult({
            delivered: false,
            error: 'Name who the message is for: a worker id, "primary", or "all".'
          })
        }
        const targets =
          to === 'all'
            ? [
                'primary',
                ...[...subAgents.values()]
                  .filter(function (record) { return record.agentId !== selfId })
                  .map(function (record) { return record.agentId })
              ]
            : [to]
        const results = []
        for (const target of targets) {
          results.push(await deliverAgentMessage(selfId, selfPurpose, target, params.message))
        }
        return textResult({
          delivered: results.filter(function (result) { return result.delivered }).length,
          results: results
        })
      }
    }
  }

  pi.registerTool(createAgentMessageTool('primary', ''))

  // ── Workers that delegate further ───────────────────────────────────
  // Humans do not delegate in a neat tree: a piece of work discovered halfway
  // through often deserves its own context, and refusing that just because the
  // agent doing it is itself a worker pushed the whole job back to one head. A
  // worker therefore gets the same right, under the same one ceiling: the cap
  // counts every live worker in the process, so four is still four however deep
  // the chain runs.
  //
  // Two things are deliberately different from the primary's tool. It is always
  // inline, because a worker has no status or output channel to read a
  // background worker back from; and it runs the child on the root context, so
  // the permission card for a destructive action still appears on the thread the
  // user is reading instead of on a nested session nobody can see.
  let rootCtx = null

  function createWorkerSpawnTool() {
    return {
      name: '${CIO_SPAWN_AGENT_TOOL_NAME}',
      label: 'Delegate a piece of your work',
      description:
        'Hand one self-contained piece of your work to another agent with its own context and take the result inline. Use it when a part of the job deserves a fresh context   a long search, an independent verification, a piece you would otherwise flood your own context with   and keep the rest yourself. The four-worker ceiling is shared with every other worker, so spawn only when the piece really is separate, never to dodge the ceiling or to run the same work twice. A message can reach the worker you spawn only while it runs, and you get its final report back here.',
      promptSnippet: 'Delegate one separate piece of your work to a worker and get its report back inline',
      promptGuidelines: [
        'Scope each worker to the files or area it owns and tell it to verify only those; a project-wide check belongs to the agent that owns the thread.',
        'A piece you delegate must be separable from the work you keep, or you will duplicate each other.',
        'When creating these types of agents, they are not to commit, you are the one to validate and commit their work. But do not get it twisted, you are to commit your work every time you make a change, unless otherwise asked not to. Stage and commit only the paths the worker reported, by name, and never with git add -A or git commit -a: a broad stage sweeps in changes the worker never touched. Name the commit and every path you landed in your final message, and never leave a reported path uncommitted without saying so.'
      ],
      parameters: Type.Object({
        purpose: Type.String({
          description: 'Short task category, e.g. explore, implementation, tests, cleanup, documentation.'
        }),
        instructions: Type.String({
          description:
            'The complete, self-contained task for the worker: the goal, the files or area it owns, how to verify its own work, and what it must report.'
        }),
        thinking_level: Type.Optional(
          Type.Union(CIO_SUBAGENT_THINKING_LEVELS.map(function (level) { return Type.Literal(level) }), {
            description: 'Thinking-level override. Defaults to your own level.'
          })
        )
      }),
      async execute(_toolCallId, params, signal, onUpdate) {
        if (!rootCtx) {
          return textResult({
            spawned: false,
            error: 'No thread is available to run that worker on. Do the piece yourself and report it.'
          })
        }
        const result = await runSubAgent(
          rootCtx,
          onUpdate,
          {
            purpose: params.purpose,
            instructions: params.instructions,
            thinkingLevel: params.thinking_level,
            background: false
          },
          signal ?? undefined
        )
        if (result.error) return textResult({ spawned: false, error: result.error })
        await result.record.promise
        return textResult(subAgentResult(result.record))
      }
    }
  }

  async function resolveSubAgentModel(parentCtx, reference) {    const registry = parentCtx.modelRegistry
    const slashIndex = reference.indexOf('/')
    if (slashIndex > 0) {
      const found = registry.find(reference.slice(0, slashIndex), reference.slice(slashIndex + 1))
      if (found) return found
    }
    const available = registry.getAvailable()
    const byId = available.find(function (candidate) { return candidate.id === reference })
    if (byId) return byId
    const all = registry.getAll()
    return (
      all.find(function (candidate) { return candidate.id === reference }) ??
      // Case-insensitive fallback: model ids arrive from free-form tool args.
      all.find(function (candidate) {
        return candidate.id.toLowerCase() === reference.toLowerCase()
      })
    )
  }

  /**
   * Verification targets that default to the whole project when they are given
   * no explicit paths. A worker must name the files it touched: several workers
   * plus the primary each starting a project-wide type check is what monopolizes
   * the machine, and a primary agent's brief routinely asks for "check must
   * pass" without scoping it, so the worker contract alone is not enough.
   */
  const CIO_WORKSPACE_WIDE_VERIFICATIONS = new Set([
    'check', 'typecheck', 'type-check', 'types', 'lint', 'lint:fix', 'format', 'format:check',
    'test', 'tests', 'test:unit', 'test:e2e', 'test:all', 'verify', 'validate',
    'svelte-check', 'tsc', 'tsgo', 'eslint', 'prettier', 'vitest', 'jest', 'stylelint'
  ])
  const CIO_PACKAGE_RUNNERS = new Set(['bun', 'npm', 'pnpm', 'yarn', 'npx', 'bunx', 'pnpx', 'node'])

  /** True when one shell segment runs a verification target with no path argument. */
  function isWorkspaceWideVerification(segment) {
    const tokens = segment
      .trim()
      .split(/\\s+/u)
      .filter(function (token) { return token.length > 0 })
    // Leading VAR=value assignments are environment, not the command.
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[0])) tokens.shift()
    if (tokens.length === 0) return false
    const runner = tokens[0].replace(/^.*\\//u, '')
    if (!CIO_PACKAGE_RUNNERS.has(runner)) return false
    const rest = tokens.slice(1)
    // A package-runner script, a wrapper binary and a script invoked by path
    // all name the same target; only the path form carries a directory here.
    const afterRunner = rest[0] === 'run' || rest[0] === 'x' ? rest.slice(1) : rest
    const target = (afterRunner[0] || '').replace(/^.*\\//u, '').replace(/\\.(?:[cm]?ts|js)$/u, '')
    if (!target || !CIO_WORKSPACE_WIDE_VERIFICATIONS.has(target)) return false
    const paths = afterRunner.slice(1).filter(function (token) {
      return token.charAt(0) !== '-' && !/^[0-9]*[<>]/u.test(token)
    })
    // A lone dot (or the project root) is the whole project, not a scope.
    if (paths.length === 0) return true
    return paths.length === 1 && (paths[0] === '.' || paths[0] === './')
  }

  /** Built-in worker tools wrapped with the same permission gate as the primary. */
  function gatedWorkerTools(parentCtx, touchedFiles, workerShellChannel) {
    async function gate(toolName, params, skipSensitive = false) {
      const cuaBypass = unmanagedCuaShellReason(toolName, recordValue(params) ?? {})
      if (cuaBypass) return cuaBypass
      // The process-lifecycle invariant holds for workers too. A sub-agent that
      // could run pkill, a port-kill one-liner or a child script would take down
      // a server this session never started, so the same block applies here. It
      // is never a permission card: Full Access would auto-approve it.
      const processKillBypass = unmanagedProcessKillReason(toolName, recordValue(params) ?? {})
      if (processKillBypass) return processKillBypass
      // And for browsers: a worker that launches its own proves nothing about the
      // page the app is serving, so the same block applies inside a sub-agent.
      const browserBypass = unmanagedBrowserShellReason(toolName, recordValue(params) ?? {}, {
        cwd: parentCtx.cwd
      })
      if (browserBypass) return browserBypass
      if (['bash', 'powershell', 'cmd'].includes(toolName) && recordValue(params) && typeof params['command'] === 'string') {
        const workspaceWide = params['command']
          .split(/&&|;|\\|\\||\\|/u)
          .find(function (segment) { return isWorkspaceWideVerification(segment) })
        if (workspaceWide) {
          return (
            'Not run: a project-wide verification is not available to a sub-agent. ' +
            'Run the check, type check, lint, format or test over the files you actually changed by passing their explicit paths, then report which files you verified. ' +
            'If a project-wide run is genuinely required, say so in your final message and the primary agent will run it.'
          )
        }
      }
      const hit = evaluateGate(toolName, recordValue(params) ?? {}, parentCtx.cwd, !skipSensitive)
      if (!hit) return null
      const payload = {
        permission: hit.permission,
        patterns: hit.patterns,
        tool: toolName,
        subagent: true,
        ...(hit.review === undefined ? {} : { review: hit.review }),
        ...(hit.command === undefined ? {} : { command: hit.command })
      }
      const approved = await parentCtx.ui.confirm(
        'Sub-agent needs permission: ' + hit.reason,
        CIO_PERMISSION_MARKER + JSON.stringify(payload)
      )
      if (approved) {
        return !skipSensitive && hit.permission === 'bundled-pi-sensitive-files' ? gate(toolName, params, true) : null
      }
      return (
        'The user denied this sub-agent action in the permission card because it is destructive (' +
        hit.reason +
        '). Do not retry it as-is; continue with a safe alternative.'
      )
    }
    const builtins = [
      createReadToolDefinition(parentCtx.cwd),
      createBashToolDefinition(parentCtx.cwd),
      ...createCioWindowsShellTools(parentCtx.cwd),
      createEditToolDefinition(parentCtx.cwd),
      createWriteToolDefinition(parentCtx.cwd)
    ]
    /**
     * Give a worker's shell tool the same background mode the primary agent's
     * shell has, but wake the worker session instead of the primary. A worker
     * that starts a long build, download or test run keeps owning the task: the
     * worker run stays running until the command finishes, the worker is
     * prompted with its output, and only then does the primary receive the
     * worker's final result.
     */
    function workerBackgroundOptions(definition) {
      return {
        owner: workerShellChannel ? workerShellChannel.owner : undefined,
        ui: parentCtx && parentCtx.ui,
        notify: workerShellChannel ? workerShellChannel.notify : undefined,
        launch:
          definition.name === 'bash'
            ? function (command, cwd, ctx) {
                const config = getShellConfig()
                const env = __cioShellEnvironment(ctx)
                const args = Array.isArray(config.args) ? config.args.slice() : []
                let stdinCommand
                if (config.commandTransport === 'stdin') stdinCommand = command
                else if (config.commandTransport === 'env')
                  env[SHELL_COMMAND_ENV_VAR] = command
                else args.push(command)
                return {
                  file: config.shell,
                  args,
                  env,
                  ...(stdinCommand !== undefined ? { stdinCommand } : {})
                }
              }
            : backgroundLaunchFor(definition)
      }
    }
    return builtins.map(function (definition) {
      const toolName = definition.name
      let toolDefinition = definition
      if (toolName === 'bash' || toolName === 'powershell' || toolName === 'cmd') {
        toolDefinition = __cioBackgroundShells(
          pi,
          process.env.CIO_STOP_FLAG_PATH || ''
        ).wrap(definition, workerBackgroundOptions(definition))
      }
      const inner = toolDefinition.execute.bind(toolDefinition)
      return {
        ...toolDefinition,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          const denial = await gate(toolName, params)
          if (denial) {
            return { content: [{ type: 'text', text: denial }] }
          }
          // Track every file the worker edits or writes so the primary can
          // commit the work; shell-created files are reported by the worker
          // in its final message instead.
          if (
            touchedFiles &&
            (toolName === 'edit' || toolName === 'write') &&
            typeof params === 'object' &&
            params !== null &&
            typeof params.path === 'string' &&
            !touchedFiles.includes(params.path)
          ) {
            touchedFiles.push(params.path)
          }
          return inner(toolCallId, params, signal, onUpdate, ctx)
        }
      }
    })
  }

  /**
   * Cwd-bound session services shared by every worker in this harness process.
   * Building a session from scratch reads settings, models, the project
   * context file, and the whole skill catalog from disk again for each worker;
   * one set per cwd serves all of them, because the readers are read-only and
   * \`createAgentSessionFromServices\` neither reloads nor mutates them.
   *
   * The loader is only shared while it carries no extensions: an extension's
   * runtime is per-active-session state that each newly built session
   * overwrites, so sharing one loader across sessions that register extensions
   * would retarget their callbacks. Without extensions there is nothing to
   * retarget, and the fallback below keeps the previous per-worker build.
   */
  const sharedWorkerServicesByCwd = new Map()

  function sharedWorkerServices(parentCtx) {
    const cwd = parentCtx && parentCtx.cwd
    if (!cwd) return Promise.resolve(null)
    const existing = sharedWorkerServicesByCwd.get(cwd)
    if (existing) return existing
    const pending = createAgentSessionServices({ cwd })
      .then(function (services) {
        if (services.resourceLoader.getExtensions().extensions.length > 0) return null
        mirrorParentProviders(parentCtx, services.modelRuntime)
        return services
      })
      .catch(function () {
        return null
      })
    sharedWorkerServicesByCwd.set(cwd, pending)
    return pending
  }

  /** Copy the parent's app-managed provider registrations onto a target runtime. */
  function mirrorParentProviders(parentCtx, target) {
    const registry = parentCtx && parentCtx.modelRegistry
    if (!registry || !target || typeof target.registerProvider !== 'function') return
    const providerIds = registry.getRegisteredProviderIds()
    for (const providerId of providerIds) {
      const config = registry.getRegisteredProviderConfig(providerId)
      if (!config) continue
      try {
        target.registerProvider(providerId, config)
      } catch {}
    }
  }

  /**
   * Build one worker session. Shared services when they are available (the
   * common case, and the reason a worker no longer pays a full cold start of
   * its own), the plain from-scratch build otherwise.
   */
  async function createWorkerSession(parentCtx, sessionManager, resolvedModel, spec, customTools) {
    const shared = await sharedWorkerServices(parentCtx)
    const modelOptions = {
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(spec.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {})
    }
    if (shared) {
      const created = await createAgentSessionFromServices({
        services: shared,
        sessionManager,
        ...modelOptions,
        tools: ['read', 'bash', 'edit', 'write', ...windowsShellTools.map((tool) => tool.name)],
        customTools
      })
      return { session: created.session, shared: true }
    }
    const created = await createAgentSession({
      cwd: parentCtx.cwd,
      sessionManager,
      ...modelOptions,
      tools: ['read', 'bash', 'edit', 'write', ...windowsShellTools.map((tool) => tool.name)],
      customTools
    })
    return { session: created.session, shared: false }
  }

  async function runSubAgent(parentCtx, onUpdate, spec, signal, handoff) {
    // The first context a worker is ever spawned from is the one every
    // permission card is raised on, however deep the chain below it runs.
    if (!rootCtx) rootCtx = parentCtx
    // A worker carried over from a thread move already passed this ceiling in
    // the instance that spawned it, so resuming one never queues behind it.
    let runningCount = 0
    for (const record of subAgents.values()) {
      if (record.status === 'running') runningCount += 1
    }
    if (!handoff && runningCount >= CIO_SUBAGENT_MAX_CONCURRENT) {
      return {
        error:
          'Too many sub-agents are running (' +
          CIO_SUBAGENT_MAX_CONCURRENT +
          ' max). Wait for one to finish (${CIO_AGENT_STATUS_TOOL_NAME} with wait: true), read its result with ${CIO_AGENT_OUTPUT_TOOL_NAME}, and only then spawn another. Do not work around this ceiling by default: queue the remaining work behind the cap. Only when the work genuinely needs more runs in flight at once and waiting would stall it, when it has to run on another harness, account or Oven, or when the user explicitly asked for pawns   hand the overflow to pawn agents (${PAWN_AGENT_TOOL_NAME}), up to four working at a time on one account, and start the next batch when the first one reports.'
      }
    }
    let resolvedModel = parentCtx.model
    if (spec.model) {
      resolvedModel = await resolveSubAgentModel(parentCtx, spec.model)
      if (!resolvedModel) return { error: 'Model not found: ' + spec.model }
    }
    if (!handoff) subAgentCounter += 1
    // A resumed worker keeps the id its primary agent already used, so every
    // cio_agent_status and cio_agent_output call from before the move still
    // names this worker.
    const agentId = handoff
      ? handoff.agentId
      : 'cio-subagent-' + subAgentCounter
    // Declared before the session is built: gatedWorkerTools receives this
    // array at creation time, so it must not sit in the temporal dead zone.
    const touchedFiles = []
    const workerShellOwner = { childSessionId: '' }
    const workerShellChannel = {
      session: null,
      record: null,
      owner: workerShellOwner,
      notify: null,
      notifyChain: Promise.resolve()
    }
    workerShellChannel.notify = function (_shellRecord, content) {
      const run = workerShellChannel.notifyChain.then(function () {
        const target = workerShellChannel.session
        const ownerRecord = workerShellChannel.record
        if (!target) return undefined
        if (
          !ownerRecord ||
          ownerRecord.stopRequested ||
          ownerRecord.status === 'aborted' ||
          ownerRecord.handedOff
        ) {
          return undefined
        }
        const framed =
          'A background command you started has finished and woke you. Continue the task you were doing. If another background command is still running when this turn ends you will be woken again when it finishes; otherwise complete the work and report to the agent that spawned you.\\n\\n' +
          content
        return target.prompt(framed, {
          expandPromptTemplates: false,
          streamingBehavior: 'steer'
        })
      })
      workerShellChannel.notifyChain = run.catch(function () {})
      return run
    }
    let session
    let sharedServices = false
    try {
      const parentSessionFile = readParentSessionFile(parentCtx)
      const sessionDir = process.env.CIO_SUBAGENT_SESSION_DIR
      // The child links itself to the parent in its own session header, so an
      // orphaned worker transcript can be told apart from a thread transcript
      // when stale session files are pruned.
      const newSessionOptions = parentSessionFile ? { parentSession: parentSessionFile } : undefined
      let sessionManager
      if (handoff) {
        // A worker the thread move carried over: its own transcript IS its
        // state, so the session is opened rather than created, and the resume
        // continues from the last step it finished.
        sessionManager = SessionManager.open(handoff.sessionFile, sessionDir, parentCtx.cwd)
      } else if (sessionDir) {
        sessionManager = SessionManager.create(parentCtx.cwd, sessionDir, newSessionOptions)
      } else {
        sessionManager = SessionManager.create(parentCtx.cwd, undefined, newSessionOptions)
      }
      const created = await createWorkerSession(
        parentCtx,
        sessionManager,
        resolvedModel,
        spec,
        gatedWorkerTools(parentCtx, touchedFiles, workerShellChannel).concat([
          createAgentMessageTool(agentId, spec.purpose),
          createWorkerSpawnTool()
        ])
      )
      session = created.session
      sharedServices = created.shared
      pruneStaleWorkerSessions(session.sessionFile)
    } catch (error) {
      return {
        error:
          'Failed to start the sub-agent session: ' +
          (error && error.message ? error.message : String(error))
      }
    }
    if (!sharedServices) {
      // App-managed custom providers live only in the primary session's model
      // registry; mirror them so the sub-agent resolves the same models. With
      // shared services the mirror already ran once for the whole process.
      mirrorParentProviders(parentCtx, session.modelRuntime)
    }
    // A resumed worker must keep the child session id its card is keyed by: pi
    // may hand the reopened session a fresh id, and every card update, settle
    // and status row is addressed by this id.
    const childSessionId =
      handoff && handoff.childSessionId ? handoff.childSessionId : session.sessionId
    const record = {
      agentId,
      purpose: spec.purpose,
      childSessionId,
      sessionFile: session.sessionFile,
      modelId: resolvedModel ? resolvedModel.provider + '/' + resolvedModel.id : '',
      thinkingLevel: spec.thinkingLevel ?? parentCtx.thinkingLevel ?? 'medium',
      status: 'running',
      output: '',
      files: touchedFiles,
      startedAt: Date.now(),
      // Set when the app's stop request reaches this worker: it decides the
      // settle status ('aborted') and bars the done notification from waking
      // the primary after the user stopped the session.
      stopRequested: false,
      // Set when a thread move stopped the run this worker belonged to. The
      // worker is not finished: its session continues on the adopting instance.
      handedOff: false,
      instructions: spec.instructions,
      // A carried-over worker outlives the turn that adopted it, so its settle
      // has to stamp its own card even if the primary has already gone idle.
      resumed: handoff !== undefined,
      session
    }
    workerShellOwner.childSessionId = childSessionId
    workerShellChannel.session = session
    workerShellChannel.record = record
    subAgents.set(agentId, record)
    publishLiveSubAgents()
    // The child's transcript streams to the app from the moment the session
    // exists: no waiting for pi to flush the child's session file, and no
    // polling on the renderer side.
    // Streamed under the record's own id, not the reopened session's id: every
    // card update, settle and transcript row is addressed by the id the primary
    // thread already keys on, and pi may hand a resumed session a fresh one.
    const stream = createSubAgentStream(parentCtx, childSessionId)
    // The run that spawned this worker was aborted, so the worker's own run
    // ends with it and its result is not a completion. The stop-request sweep
    // is the app-initiated path; this covers an abort pi raised itself.
    const onAbort = function () {
      if (record.status !== 'running') return
      // The app publishes the reason before it aborts, so apply it here first:
      // pi's own abort reaches this worker within milliseconds, long before the
      // stop poll would, and a move must never be read as a user stop.
      applyStopRequest()
      if (record.status !== 'running') return
      record.status = 'aborted'
      try {
        void session.abort()
      } catch {}
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    ensureStopWatcher()
    session.subscribe(function (event) {
      stream.push(event)
      if (event.type !== 'message_end') return
      // message_end also fires for the user message that carries the framed
      // worker prompt. Folding that in would publish the app's own prompt as
      // the worker's captured output, which is exactly what leaked the primary
      // agent's prompt onto the sub-agent response side.
      if (!event.message || event.message.role !== 'assistant') return
      const text = subAgentText(event.message)
      if (!text) return
      record.output = capOutput(record.output ? record.output + '\\n\\n' + text : text)
      sendSubAgentUpdate(onUpdate, record)
    })
    record.promise = (async function () {
      try {
        // The worker gets the CodeInOven framing around the primary agent's raw
        // instructions, so the file-report contract (the primary agent is the one
        // that commits) actually reaches the worker instead of only being
        // described in the spawn tool's schema.
        await session.prompt(handoff ? handoffWorkerPrompt(spec, agentId) : workerPrompt(spec, agentId), {
          expandPromptTemplates: false
        })
        // A worker that backgrounded a long command is not done when its first
        // turn ends: keep the worker running until every shell it started has
        // finished and the follow-up wake turn has settled. Each completion
        // wakes the worker session with its output, and the loop repeats if
        // that continuation starts another background command.
        const workerShells = __cioBackgroundShells(pi, process.env.CIO_STOP_FLAG_PATH || '')
        while (
          record.status === 'running' &&
          !record.handedOff &&
          workerShells.hasOwnerActivity(workerShellOwner)
        ) {
          await workerShells.waitForOwnerIdle(workerShellOwner)
        }
        // A worker the user stopped never resolves as a completion: an aborted
        // child run resolves its prompt, so the status must not be reset here.
        // A handed-off worker is still running, just on another instance.
        if (record.status !== 'aborted' && !record.handedOff) record.status = 'completed'
      } catch (error) {
        if (record.status !== 'aborted' && !record.handedOff) {
          record.status = 'error'
          record.error = error && error.message ? error.message : String(error)
        }
      } finally {
        // A stop request that landed while this worker was finishing applies to
        // this record too: a raced stop must never be reported as a completion.
        // The sweep is applied as well, so the remaining workers stop with it.
        const coveredByStop = stopRequestCovers(record)
        applyStopRequest()
        if (coveredByStop && !record.handedOff) {
          record.status = 'aborted'
          record.stopRequested = true
        }
        // A handed-off worker has not finished anything: its run ends here only
        // because this process is handing the thread over, and the adopting
        // instance continues the same session from this transcript. Its card
        // stays in flight and its transcript is never discarded.
        if (!record.handedOff) {
          // Only the sub-agent's final message goes back to the primary agent;
          // the accumulated output stays a live preview for the UI card.
          record.finalOutput = capOutput(subAgentText(lastAssistant(session)))
          record.endedAt = Date.now()
          // A worker that ends without a word has not done the job, and a
          // completed card for it told the primary agent the opposite: it kept
          // waiting on work that had already died, usually on an account or model
          // that could not pay for the run. Report it as the failure it is, with
          // the one lookup that can find an account able to pay for the retry.
          if (record.status === 'completed' && !record.finalOutput && !record.output) {
            record.status = 'error'
            record.error =
              'The sub-agent finished without producing any output, so its work is unverified and probably never ran. It may have stopped before doing anything, or run on an account or model with no remaining usage. Call ${ORCHESTRATION_TARGETS_TOOL_NAME} to find a connected account with subscription capacity, then spawn the work again there, or do it yourself.'
          }
          // Flush the tail of the transcript and close the live stream so the
          // view settles on its final transcript instead of a stuck spinner.
          stream.settle(
            record.status === 'aborted' ? 'aborted' : record.status === 'error' ? 'error' : 'idle',
            record.error,
            record.resumed === true
          )
          // The worker's transcript is app-owned from here on: the engine mirrors
          // it into its own store when the child settles, so the harness session
          // file is pure duplication from the harness session dir, which holds
          // whole transcripts and never had a pruning path.
          // A transfer stop ends this run without ending the work: the session
          // file is what the adopting instance reopens, so it is kept even when
          // the per-record flag was missed in a race with the stop.
          if (!record.handedOff && !transferStopApplied) discardWorkerSessionFile(record.sessionFile)
          // Background workers announce themselves; foreground spawns are
          // awaited inline by the primary and need no notification.
          if (spec.background && !record.stopRequested) notifySubAgentDone(record)
        }
        sendSubAgentUpdate(onUpdate, record)
        publishLiveSubAgents()
      }
    })()
    return { record }
  }

  function lastAssistant(session) {
    for (let index = session.messages.length - 1; index >= 0; index -= 1) {
      const message = session.messages[index]
      if (message && message.role === 'assistant') return message
    }
    return null
  }

  /** The parent's own session file, for the child's \`parentSession\` header. */
  function readParentSessionFile(parentCtx) {
    try {
      const manager = parentCtx && parentCtx.sessionManager
      const file =
        manager && typeof manager.getSessionFile === 'function' ? manager.getSessionFile() : undefined
      return typeof file === 'string' && file ? file : undefined
    } catch {
      return undefined
    }
  }

  /** Best-effort removal of a settled worker's session file. */
  function discardWorkerSessionFile(sessionFile) {
    if (typeof sessionFile !== 'string' || !sessionFile) return
    try {
      rmSync(sessionFile, { force: true })
    } catch {}
  }

  /**
   * Worker transcripts are deleted when they settle, but a crash or a
   * force-quit can leave one behind, and nothing else ever cleans the harness
   * session directory. This sweeps those leftovers: only files whose header
   * links them to a parent session (see \`parentSession\` on the worker session)
   * and that have not been touched for a week are removed, so a live worker and
   * a thread transcript are never candidates. At most one sweep per process,
   * off the event loop, so a spawn never waits on it.
   */
  const WORKER_SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
  let workerSessionPruneStarted = false

  function pruneStaleWorkerSessions(sessionFile) {
    if (workerSessionPruneStarted) return
    if (typeof sessionFile !== 'string' || !sessionFile) return
    workerSessionPruneStarted = true
    void (async function () {
      try {
        const directory = dirname(sessionFile)
        const names = await readdir(directory)
        const now = Date.now()
        for (const name of names) {
          if (name.slice(-6) !== '.jsonl') continue
          const candidate = join(directory, name)
          if (candidate === sessionFile) continue
          try {
            const info = await stat(candidate)
            if (now - info.mtimeMs <= WORKER_SESSION_MAX_AGE_MS) continue
            if (!(await hasWorkerSessionHeader(candidate))) continue
            await rm(candidate, { force: true })
          } catch {}
        }
      } catch {}
    })()
  }

  /** True when a session file's header links it to a parent session. */
  async function hasWorkerSessionHeader(filePath) {
    const handle = await open(filePath, 'r')
    try {
      const buffer = Buffer.alloc(4096)
      const read = await handle.read(buffer, 0, buffer.length, 0)
      const text = buffer.subarray(0, read.bytesRead).toString('utf8')
      const newline = text.indexOf('\\n')
      if (newline === -1 || text.indexOf('"parentSession"') === -1) return false
      const header = JSON.parse(text.slice(0, newline))
      return typeof header.parentSession === 'string' && header.parentSession.length > 0
    } catch {
      return false
    } finally {
      await handle.close()
    }
  }

  function workerPrompt(spec, agentId) {
    return [
      'You are a CodeInOven sub-agent spawned by the primary agent to own one focused piece of work.',
      'Your worker id is ' + agentId + '.',
      'Purpose: ' + spec.purpose + '.',
      'The user does not chat with you directly: your final message is returned to the primary agent, which reports to the user.',
      'You are reachable while you work: ${CIO_AGENT_MESSAGE_TOOL_NAME} sends to "primary" or to a sibling worker id, and a message that arrives mid-run is part of the job you already have, not a new one.',
      'You may delegate one separable piece of your own work with ${CIO_SPAWN_AGENT_TOOL_NAME}; it runs inline and hands its report back to you. Never delegate the whole job, and never to dodge the four-worker ceiling.',
      'Work autonomously and do not ask the user questions. Permission requests for destructive actions are surfaced to the user on the primary thread.',
      'Do not commit, stage, stash or push: the agent that spawned you validates your work and commits it.',
      'Your final message MUST list every file you created or modified (relative to the project root), as uncommitted, including files changed through shell commands.',
      '',
      // The app-owned contract reaches a worker here and nowhere else: a worker
      // is a nested session built from its own resource loader, so the
      // extension's before_agent_start hook   the only carrier of the primary
      // agent's system prompt   never runs for it. It stays ahead of the
      // primary agent's instructions because it constrains them.
      CIO_WORKER_CONTRACT,
      '',
      'Instructions from the primary agent:',
      '',
      spec.instructions
    ].join('\\n')
  }

  /**
   * The prompt a worker resumes with after its thread moved to this instance.
   *
   * Its own session file already holds everything it did, so the prompt does
   * not restate the job: it says why the run stopped and that the transcript is
   * the state to continue from, and it re-delivers the app contract a resumed
   * nested session would otherwise be missing.
   */
  function handoffWorkerPrompt(spec, agentId) {
    return [
      'You are a CodeInOven sub-agent, and this is a continuation, not a new job.',
      'Your worker id is ' + agentId + '.',
      'Purpose: ' + spec.purpose + '.',
      'The thread you work under was moved to another CodeInOven instance mid-run. Your session was carried over intact, so your own transcript above is the state of the work: read what you already did before you continue, and do not start over or redo finished steps.',
      'Continue the same job from the first unfinished step and finish it. Anything you had already written to the repository is still there.',
      'The user does not chat with you directly: your final message is returned to the primary agent, which reports to the user.',
      'You are reachable while you work: ${CIO_AGENT_MESSAGE_TOOL_NAME} sends to "primary" or to a sibling worker id, and a message that arrives mid-run is part of the job you already have, not a new one.',
      'Work autonomously and do not ask the user questions. Permission requests for destructive actions are surfaced to the user on the primary thread.',
      'Do not commit anything you changed in this continuation: the agent that spawned you validates your work and commits it.',
      'Your final message MUST list every file you created or modified (relative to the project root), as uncommitted, including files changed through shell commands.',
      '',
      CIO_WORKER_CONTRACT,
      '',
      'Instructions you were spawned with:',
      '',
      spec.instructions
    ].join('\\n')
  }

  // ── Workers carried over by a thread move ────────────────────────────
  // A move stops the departing process, so a nested worker only survives as
  // its own session file. The adopting instance publishes that roster before
  // the resumed thread's first turn, and this reads it exactly once: every
  // listed worker is opened from its transcript and continues under the id its
  // primary agent already knows, so nothing it reported before the move is
  // read back as a failure.
  let handoffResumed = false

  function readHandoffWorkers() {
    try {
      const parsed = JSON.parse(readFileSync(CIO_HANDOFF_WORKERS_PATH, 'utf8'))
      if (!parsed || typeof parsed !== 'object') return []
      const workers = Array.isArray(parsed.workers) ? parsed.workers : []
      return workers.filter(function (entry) {
        return (
          entry &&
          typeof entry.agentId === 'string' &&
          entry.agentId.length > 0 &&
          typeof entry.sessionFile === 'string' &&
          entry.sessionFile.length > 0
        )
      })
    } catch {
      return []
    }
  }

  /** Path of the resume outcome, beside the roster it belongs to. */
  const CIO_HANDOFF_RESUME_PATH = CIO_HANDOFF_WORKERS_PATH.replace(
    'handoff-workers.json',
    'handoff-resume.json'
  )

  /** Record what happened to each carried-over worker, for the card and support. */
  function writeResumeOutcome(entries) {
    try {
      writeFileSync(CIO_HANDOFF_RESUME_PATH, JSON.stringify({ at: Date.now(), workers: entries }))
    } catch {}
  }

  /** Empty the roster so a later turn in this process cannot resume it twice. */
  function clearHandoffWorkers() {
    try {
      writeFileSync(CIO_HANDOFF_WORKERS_PATH, JSON.stringify({ workers: [] }))
    } catch {}
  }

  /** Continue every worker a thread move carried over to this instance. */
  function resumeHandoffWorkers(parentCtx) {
    if (handoffResumed) return
    const workers = readHandoffWorkers()
    if (workers.length === 0) return
    handoffResumed = true
    clearHandoffWorkers()
    const outcomes = []
    for (const worker of workers) {
      const spec = {
        purpose:
          typeof worker.purpose === 'string' && worker.purpose.length > 0
            ? worker.purpose
            : 'sub-agent',
        instructions: typeof worker.prompt === 'string' ? worker.prompt : '',
        ...(typeof worker.modelId === 'string' && worker.modelId.length > 0
          ? { model: worker.modelId }
          : {}),
        ...(CIO_SUBAGENT_THINKING_LEVELS.includes(worker.thinkingLevel)
          ? { thinkingLevel: worker.thinkingLevel }
          : {}),
        background: true
      }
      const outcome = runSubAgent(parentCtx, null, spec, undefined, {
        agentId: worker.agentId,
        sessionFile: worker.sessionFile,
        childSessionId: worker.childSessionId
      })
      // A resume that refuses (a missing model, a session file that will not
      // open) must not disappear: the roster is already cleared, so this record
      // is the only account of why the worker did not continue.
      outcomes.push({ agentId: worker.agentId, started: true, error: null })
      void outcome.then(function (result) {
        if (!result || !result.error) return
        for (const entry of outcomes) {
          if (entry.agentId === worker.agentId) entry.error = result.error
        }
        writeResumeOutcome(outcomes)
      })
    }
    writeResumeOutcome(outcomes)
  }

  // The resumed thread's first turn is when its carried-over workers continue:
  // their roster is published before that turn is prompted.
  pi.on('agent_start', function (event, ctx) {
    resumeHandoffWorkers(ctx)
  })

  pi.registerTool({
    name: '${CIO_SPAWN_AGENT_TOOL_NAME}',
    label: 'Spawn a sub-agent',
    description:
      'Spawn a sub-agent worker thread that executes one focused task (explore, implementation, tests, cleanup, documentation, or any custom purpose) and returns only its final result, keeping its transcript out of your context. By default, unless the user explicitly asks you to use sub-agents differently, delegate any task that can run in parallel with your own work to a sub-agent: explore or research a topic while you continue working, hand off long-running work so you can proceed without waiting and without polluting your context, and once your own work is done, spawn a sub-agent to run the checks for the files you touched (lint, typecheck, tests) so the work finishes faster. Every worker you spawn is listed on the spawn board of this thread and can open the thread that spawned it, so delegate in whatever shape the work needs instead of forcing one arrangement. Workers are addressable while they run and may delegate a piece of their own work further: reach one with ${CIO_AGENT_MESSAGE_TOOL_NAME} instead of respawning it to change direction. Run several sub-agents concurrently with background:true; each one automatically steers you a notification with its final output the moment it finishes, so you can keep working and act on results as they land. Omit background to block until the sub-agent finishes and returns its result directly; use that whenever you need the output before proceeding. You must never end your turn while any sub-agent is still running, regardless of outcome. When creating these types of agents, they are not to commit, you are the one to validate and commit their work. But do not get it twisted, you are to commit your work every time you make a change, unless otherwise asked not to. A worker reports every file it touched as uncommitted. At most four sub-agents run at once and anything past that is refused, so queue the rest behind the cap. Only when the work genuinely needs five or more worker runs in flight at the same time and waiting for a free slot would stall it, when the work has to run on another harness, another account or another Oven (a sub-agent is always this harness on this account), or when the user explicitly asks for pawns, hand the overflow to pawn agents (${PAWN_AGENT_TOOL_NAME})   up to four working at a time on one account, with the next batch started as the current one reports   instead of splitting the fan-out. When the user asks to split work across workers and wants to prompt or steer those workers themselves, use ${CREATE_ASSIGNMENT_TOOL_NAME} instead: an Assignment gives each worker a thread the user can direct independently, while a sub-agent only reports back to you. When the user asks to use a swarm, make that same call with implement: true: a swarm means create the Assignment, sign it off and continue implementing it, without asking the worker-preference or draft-preview question.',
    promptSnippet: 'Spawn sub-agent worker threads for focused or parallelizable tasks (explore, implement, tests, cleanup, docs)',
    promptGuidelines: CIO_SUBAGENT_PROMPT_GUIDELINES,
    parameters: Type.Object({
      purpose: Type.String({
        description: 'Short task category, e.g. explore, implementation, tests, cleanup, documentation.'
      }),
      instructions: Type.String({
        description:
          'The complete, self-contained task instructions for the sub-agent. It inherits the project rules: name the files it owns, scope its verification to those files, and tell it to report its changed paths uncommitted. It does not commit; you validate its work and commit it.'
      }),
      model: Type.Optional(
        Type.String({
          description:
            "Model override as 'provider/model-id' or a model id. Defaults to the primary agent's model."
        })
      ),
      thinking_level: Type.Optional(
        Type.Union(CIO_SUBAGENT_THINKING_LEVELS.map(function (level) { return Type.Literal(level) }), {
          description:
            "Thinking-level override. Defaults to the primary agent's thinking level."
        })
      ),
      background: Type.Optional(
        Type.Boolean({
          description:
            'Run in the background and return immediately; the finished sub-agent steers you its final output automatically.'
        })
      )
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const spec = {
        purpose: params.purpose,
        instructions: params.instructions,
        model: params.model,
        thinkingLevel: params.thinking_level,
        background: params.background === true
      }
      const result = await runSubAgent(ctx, onUpdate, spec, signal ?? undefined)
      if (result.error) {
        return textResult({ spawned: false, error: result.error })
      }
      if (spec.background) {
        return textResult({
          spawned: true,
          // The same structured payload the progress stream and the done
          // notification carry, so the card shows the delegated task, model and
          // thinking level from the moment the worker is spawned instead of an
          // unlabeled placeholder until it finishes.
          ...subAgentPayload(result.record),
          note: 'Sub-agent is running in the background. When it finishes you will receive a steer message (sub-agent done for task …) carrying its final output   keep working until then; ${CIO_AGENT_STATUS_TOOL_NAME} (wait: true) polls status, and ${CIO_AGENT_OUTPUT_TOOL_NAME} (agent_ids) reads an output again at any time.'
        })
      }
      await result.record.promise
      return textResult(subAgentResult(result.record))
    }
  })

  pi.registerTool({
    name: '${CIO_AGENT_STATUS_TOOL_NAME}',
    label: 'Check sub-agent status',
    description:
      'Check spawned sub-agent worker threads and wait for them. Returns metadata only per agent   agentId, purpose, status, and the error when there is one   never the worker output, so polling cannot flood your context; read output with ${CIO_AGENT_OUTPUT_TOOL_NAME}. Background sub-agents steer you a completion notification with their final output automatically; use this tool to poll explicitly, or wait:true to block until every running sub-agent finishes (with or without a specific agent_id)   always do this before ending your turn so no result is lost.',
    promptSnippet: 'Check or wait for spawned sub-agent threads (metadata only, no output)',
    promptGuidelines: [
      'Background sub-agents announce completion themselves with a steer message; use ${CIO_AGENT_STATUS_TOOL_NAME} to poll status only, with wait:true before finishing the turn, then read the finished workers with ${CIO_AGENT_OUTPUT_TOOL_NAME}.',
      'Never treat a ${CIO_AGENT_STATUS_TOOL_NAME} result as the sub-agent result: it carries no output, so call ${CIO_AGENT_OUTPUT_TOOL_NAME} for the ids you still need.'
    ],
    parameters: Type.Object({
      agent_id: Type.Optional(
        Type.String({ description: 'A specific sub-agent id. Omit to report all sub-agents.' })
      ),
      wait: Type.Optional(
        Type.Boolean({
          description:
            'Wait for running sub-agents to finish (success or failure) before returning.'
        })
      )
    }),
    async execute(_toolCallId, params) {
      const wait = params.wait === true
      let records
      if (params.agent_id) {
        const record = subAgents.get(params.agent_id)
        if (!record) {
          return textResult({ found: false, error: 'Unknown sub-agent id: ' + params.agent_id })
        }
        records = [record]
      } else {
        records = [...subAgents.values()]
        if (records.length === 0) {
          return textResult({ agents: [], note: 'No sub-agents have been spawned in this session.' })
        }
      }
      if (wait) {
        const running = records.filter(function (record) { return record.status === 'running' })
        if (running.length > 0) {
          await Promise.all(running.map(function (record) { return record.promise }))
        }
      }
      return textResult({
        agents: records.map(function (record) { return subAgentStatus(record) }),
        note:
          'Status only, no output. Read the final output of the finished agents with ' +
          '${CIO_AGENT_OUTPUT_TOOL_NAME} (agent_ids).'
      })
    }
  })

  pi.registerTool({
    name: '${CIO_AGENT_OUTPUT_TOOL_NAME}',
    label: 'Read sub-agent output',
    description:
      'Read the final output of sub-agent worker threads, keyed by agent id. Pass the ids you actually need (from ${CIO_SPAWN_AGENT_TOOL_NAME} or ${CIO_AGENT_STATUS_TOOL_NAME}); each finished worker returns its final message, and each still-running one is reported back so you can wait and ask again. This is the on-demand output channel   ${CIO_AGENT_STATUS_TOOL_NAME} deliberately returns no output   and a worker final message lists the files it changed as uncommitted, which you validate and commit.',
    promptSnippet: 'Read the final output of finished sub-agent threads as agentId -> output pairs',
    promptGuidelines: [
      'After ${CIO_AGENT_STATUS_TOOL_NAME} reports a sub-agent as completed or error, read what it actually produced with ${CIO_AGENT_OUTPUT_TOOL_NAME} (agent_ids) before you continue or commit; never guess a sub-agent result.',
      'Request only the ids you need: one call may carry several ids, and their outputs come back as a key/value map.'
    ],
    parameters: Type.Object({
      agent_ids: Type.Array(Type.String(), {
        description: 'One or more sub-agent ids to read output from.',
        minItems: 1
      }),
      wait: Type.Optional(
        Type.Boolean({
          description:
            'Wait for the requested agents that are still running to finish before returning their output.'
        })
      )
    }),
    async execute(_toolCallId, params) {
      const wait = params.wait === true
      const ids = Array.isArray(params.agent_ids) ? params.agent_ids : []
      const agents = {}
      const errors = {}
      if (ids.length === 0) {
        return textResult({ agents, errors: { agent_ids: 'Provide at least one sub-agent id.' } })
      }
      const pending = []
      for (const id of ids) {
        const record = subAgents.get(id)
        if (!record) {
          errors[id] = 'Unknown sub-agent id: ' + id
          continue
        }
        if (record.status === 'running') {
          pending.push(record)
          continue
        }
        recordSubAgentError(errors, record)
        agents[id] = subAgentOutput(record)
      }
      if (wait && pending.length > 0) {
        await Promise.all(pending.map(function (record) { return record.promise }))
        for (const record of pending) {
          recordSubAgentError(errors, record)
          agents[record.agentId] = subAgentOutput(record)
        }
      } else {
        for (const record of pending) {
          errors[record.agentId] =
            'Still running (' + record.purpose + '). Call ${CIO_AGENT_OUTPUT_TOOL_NAME} again with wait: true, or wait with ${CIO_AGENT_STATUS_TOOL_NAME} (wait: true), then read it.'
        }
      }
      return textResult({
        agents,
        ...(Object.keys(errors).length > 0 ? { errors } : {})
      })
    }
  })

`
}
