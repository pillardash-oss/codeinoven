import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { piCompactionExtension } from '../../../src/main/drivers/pi-compaction-extension'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

interface TestMessage {
  role: 'user' | 'assistant' | 'toolResult'
  content: Array<Record<string, unknown>>
  timestamp: number
  stopReason?: string
  toolCallId?: string
  toolName?: string
  isError?: boolean
  details?: Record<string, unknown>
}

interface TestEntry {
  type: 'message'
  id: string
  message: TestMessage
}

interface SummaryUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
}

interface CompleteResponse {
  stopReason: string
  content: Array<{ type: string; text?: string }>
  usage: SummaryUsage
}

interface CompleteCall {
  model: unknown
  context: unknown
  options: unknown
}

interface CompactionContext {
  model: { contextWindow: number; maxTokens: number }
  modelRegistry: {
    complete: (model: unknown, context: unknown, options: unknown) => Promise<CompleteResponse>
  }
  sessionManager: { getSessionFile: () => string | undefined }
  ui: { setStatus: ReturnType<typeof vi.fn>; notify: ReturnType<typeof vi.fn> }
}

type ExtensionEventHandler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>

interface ExtensionApiStub {
  on: (name: string, handler: ExtensionEventHandler) => void
}

interface CompactionResultEnvelope {
  cancel?: boolean
  compaction?: {
    summary: string
    firstKeptEntryId: string
    tokensBefore: number
    details: Record<string, unknown>
    usage?: SummaryUsage
  }
}

/** Load the generated extension with a stub ExtensionAPI and flag/context files. */
async function loadExtension(): Promise<{
  compact: (event: unknown, ctx: CompactionContext) => Promise<CompactionResultEnvelope | undefined>
}> {
  const scratch = join(process.cwd(), '.cio', 'tmp')
  await mkdir(scratch, { recursive: true })
  const root = await mkdtemp(join(scratch, 'pi-compaction-checkpoint-'))
  roots.push(root)
  await writeFile(join(root, 'flag.json'), JSON.stringify({ armed: false }))
  await writeFile(
    join(root, 'compaction-context.json'),
    JSON.stringify({ plan: null, progress: null, planPath: null, progressPath: null })
  )
  const sdk = join(process.cwd(), 'node_modules/@earendil-works/pi-coding-agent/dist/core')
  const sdkFileFor = (binding: string): string => {
    if (binding === 'serializeConversation') return 'compaction/utils.js'
    if (binding === 'findCutPoint') return 'compaction/compaction.js'
    return 'messages.js'
  }
  const source = piCompactionExtension()
    .replace('__CIO_OVERSIZED_FLAG_PATH__', JSON.stringify(join(root, 'flag.json')).slice(1, -1))
    .replace(
      '__CIO_COMPACTION_CONTEXT_PATH__',
      JSON.stringify(join(root, 'compaction-context.json')).slice(1, -1)
    )
    .replace(
      /^import \{ ([^}]+) \} from '@earendil-works\/pi-coding-agent'$/mu,
      (_line: string, bindings: string) =>
        bindings
          .split(',')
          .map((binding) => binding.trim())
          .filter((binding) => binding.length > 0)
          .map(
            (binding) =>
              `import { ${binding} } from '${pathToFileURL(join(sdk, sdkFileFor(binding))).href}'`
          )
          .join('\n')
    )
  await writeFile(join(root, 'ext.ts'), source)
  const handlers = new Map<string, ExtensionEventHandler>()
  const module = (await import(pathToFileURL(join(root, 'ext.ts')).href)) as unknown as {
    default: (pi: ExtensionApiStub) => void
  }
  module.default({
    on: (name: string, handler: ExtensionEventHandler) => {
      handlers.set(name, handler)
    }
  })
  const handler = handlers.get('session_before_compact')
  if (!handler) throw new Error('Generated extension registered no session_before_compact hook')
  return {
    compact: async (event, ctx) =>
      (await handler(event, ctx)) as CompactionResultEnvelope | undefined
  }
}

function user(id: string, text: string, timestamp: number): TestEntry {
  return {
    type: 'message',
    id,
    message: { role: 'user', content: [{ type: 'text', text }], timestamp }
  }
}

function assistantText(id: string, text: string, timestamp: number, stopReason: string): TestEntry {
  return {
    type: 'message',
    id,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      timestamp,
      stopReason
    }
  }
}

function assistantToolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
  timestamp: number
): TestEntry {
  return {
    type: 'message',
    id,
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: `${id}:call`, name, arguments: args }],
      timestamp,
      stopReason: 'toolUse'
    }
  }
}

function toolResult(id: string, text: string, timestamp: number): TestEntry {
  return {
    type: 'message',
    id,
    message: {
      role: 'toolResult',
      content: [{ type: 'text', text }],
      timestamp,
      toolCallId: 'call',
      toolName: 'bash',
      isError: false,
      details: {}
    }
  }
}

function usage(): SummaryUsage {
  return {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function makeContext(
  complete: (model: unknown, context: unknown, options: unknown) => Promise<CompleteResponse>
): CompactionContext & { notify: ReturnType<typeof vi.fn>; setStatus: ReturnType<typeof vi.fn> } {
  const notify = vi.fn()
  const setStatus = vi.fn()
  return {
    model: { contextWindow: 1_000_000, maxTokens: 384_000 },
    modelRegistry: { complete },
    sessionManager: { getSessionFile: () => '/tmp/session.jsonl' },
    ui: { setStatus, notify },
    notify,
    setStatus
  }
}

function compactionEvent(branchEntries: TestEntry[]): Record<string, unknown> {
  return {
    reason: 'threshold',
    preparation: { tokensBefore: 520_000 },
    branchEntries,
    customInstructions: undefined,
    signal: new AbortController().signal
  }
}

describe('pi compaction checkpoints', () => {
  it('retries a failed summary and keeps a prose-wrapped overlong reply as a page checkpoint', async () => {
    const { compact } = await loadExtension()
    const branch: TestEntry[] = [
      user('older-user', 'Build the referral system with admin search', 1),
      assistantText('older-done', 'The referral system is in place.', 2, 'stop'),
      user('current-user', 'Put the referral code above AI credits', 3),
      assistantToolCall('current-tool', 'edit', { path: '/repo/src/AccountPage.svelte' }, 4),
      toolResult('current-result', 'ok', 5)
    ]
    const calls: CompleteCall[] = []
    let attempt = 0
    const expectedSummary =
      '# Current objective\n' + 'Preserve the account page requirement. '.repeat(400)
    const ctx = makeContext(async (model, context, options) => {
      calls.push({ model, context, options })
      attempt += 1
      if (attempt === 1) {
        return {
          stopReason: 'error',
          content: [{ type: 'text', text: 'temporary provider failure' }],
          usage: usage()
        }
      }
      // The model wrapped its answer in prose and omitted the optional related flag.
      return {
        stopReason: 'stop',
        content: [
          {
            type: 'text',
            text:
              'Here is the checkpoint:\n\x60\x60\x60json\n' +
              JSON.stringify({ summary: expectedSummary }) +
              '\n\x60\x60\x60'
          }
        ],
        usage: usage()
      }
    })
    const result = await compact(compactionEvent(branch), ctx)

    expect(result?.compaction?.details.kind).toBe('cio-page-checkpoint')
    expect(calls).toHaveLength(2)
    expect(result?.compaction?.summary).toContain('# Current objective')
    expect(result?.compaction?.summary.length ?? Number.POSITIVE_INFINITY).toBeLessThan(12_000)
    expect(result?.compaction?.firstKeptEntryId).toBe('current-user')
    expect(ctx.notify).not.toHaveBeenCalled()
  })

  it('rebuilds with the whole current page, earlier requests, task list, touched files, and partial summary', async () => {
    const { compact } = await loadExtension()
    const branch: TestEntry[] = [
      user('first-request', 'Build the referral system with admin search', 1),
      assistantToolCall('write-file', 'write', { path: '/repo/src/referral.ts' }, 2),
      assistantToolCall(
        'todo-call',
        'cio_todo_write',
        {
          todos: [
            { content: 'Registration flow', id: 'reg', status: 'in_progress' },
            { content: 'Admin view', id: 'admin', status: 'pending' }
          ]
        },
        3
      ),
      assistantToolCall('big-batch', 'bash', { command: 'x'.repeat(40_000) }, 4),
      assistantText('page-one-done', 'Finished the backend.', 5, 'stop'),
      user('current-request', 'Put the referral code above AI credits', 6),
      assistantToolCall('edit-account', 'edit', { path: '/repo/src/AccountPage.svelte' }, 7),
      toolResult('edit-result', 'Successfully replaced 1 block', 8)
    ]
    let calls = 0
    const ctx = makeContext(async () => {
      calls += 1
      if (calls === 1) {
        return {
          stopReason: 'stop',
          content: [
            {
              type: 'text',
              text:
                '\x60\x60\x60json\n' +
                JSON.stringify({ summary: 'Partial summary: earlier work noted.', related: true }) +
                '\n\x60\x60\x60'
            }
          ],
          usage: usage()
        }
      }
      return {
        stopReason: 'error',
        content: [{ type: 'text', text: 'provider failed' }],
        usage: usage()
      }
    })
    const result = await compact(compactionEvent(branch), ctx)
    const summary = result?.compaction?.summary ?? ''

    expect(calls).toBe(3)
    expect(result?.compaction?.details.kind).toBe('cio-emergency-checkpoint')
    // The entire current task page is retained verbatim, not just a tiny tail.
    expect(result?.compaction?.firstKeptEntryId).toBe('current-request')
    expect(summary).toContain('## Earlier requests (oldest first)')
    expect(summary).toContain('Build the referral system with admin search')
    expect(summary).toContain('## Task list')
    expect(summary).toContain('- (in progress) Registration flow')
    expect(summary).toContain('## Files already created or changed')
    expect(summary).toContain('/repo/src/referral.ts')
    expect(summary).toContain('/repo/src/AccountPage.svelte')
    expect(summary).toContain('Partial summary: earlier work noted.')
    expect(summary).toContain('## Current request')
    expect(summary).toContain('Put the referral code above AI credits')
    expect(ctx.notify).toHaveBeenCalledWith(
      expect.stringContaining('Page summary request failed (error)'),
      'warning'
    )
  })
})
