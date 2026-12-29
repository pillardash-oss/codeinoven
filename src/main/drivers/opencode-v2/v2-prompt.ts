import type { PromptAttachment } from '../../../lib/types'
import { resolveFastModelId } from '../../../lib/fast-inference'
import { isUnrestrictedLevel } from '../../../lib/permission-level'
import type { SendPromptOptions } from '../driver.interface'
import { materializeAttachment } from '../attachment-data-url'
import {
  formatDocumentAsText,
  isDocumentAttachment,
  readDocumentText
} from '../document-attachment'
import { formatSvgAsText, isSvgAttachment, readSvgAttachmentText } from '../svg-attachment'
import { formatTextAsText, isTextAttachment, readTextAttachment } from '../text-attachment'

/** One file attached to a V2 prompt. */
export interface OpenCodeV2PromptFile {
  uri: string
  name?: string
}

/**
 * Convert prompt attachments into V2 prompt files, plus the text blocks that
 * have to be inlined instead.
 *
 * V2 accepts file attachments by URI and the server expands them itself, but
 * its decoder cannot rasterize SVG and some providers reject media types they
 * do not support (e.g. `application/json`). Those attachments are inlined as
 * text, exactly as the V1 driver does, so the model still receives them. An
 * embedded `data:` payload or a remote `http(s)` source is staged in
 * `scratchDirectory` and sent as a file URI, because the server opens a file URI
 * as a path and both a data URL and an http URL fail with ENOENT.
 */
export async function buildOpenCodeV2PromptPayload(
  text: string,
  attachments: readonly PromptAttachment[],
  scratchDirectory?: string
): Promise<{ text: string; files: OpenCodeV2PromptFile[] }> {
  const inlined: string[] = []
  const files: OpenCodeV2PromptFile[] = []
  for (const attachment of attachments) {
    const resolved =
      scratchDirectory === undefined
        ? attachment
        : await materializeAttachment(attachment, scratchDirectory)
    if (isSvgAttachment(resolved)) {
      const content = await readSvgAttachmentText(resolved)
      if (content !== null) {
        inlined.push(formatSvgAsText(resolved, content))
        continue
      }
    }
    if (isTextAttachment(resolved)) {
      const content = await readTextAttachment(resolved)
      if (content !== null) {
        inlined.push(formatTextAsText(resolved, content))
        continue
      }
    }
    if (isDocumentAttachment(resolved)) {
      const content = await readDocumentText(resolved)
      if (content !== null) {
        inlined.push(formatDocumentAsText(resolved, content))
        continue
      }
    }
    files.push({
      uri: resolved.url,
      ...(resolved.filename ? { name: resolved.filename } : {})
    })
  }
  return {
    text: inlined.length > 0 ? [text, ...inlined].join('\n\n') : text,
    files
  }
}

/** Whether a V2 turn is the Read-only plan shape (read/glob/grep only). */
export function isOpenCodeV2ReadOnlyPlanOptions(
  opts: Pick<SendPromptOptions, 'readOnly' | 'allowedTools'>
): boolean {
  return (
    opts.readOnly === true &&
    opts.allowedTools?.includes('read') === true &&
    opts.allowedTools.every((tool) => ['read', 'glob', 'grep'].includes(tool))
  )
}

/** One rule in a V2 `Permission.Ruleset`. */
export interface OpenCodeV2PermissionRule {
  action: string
  resource: string
  effect: 'allow' | 'deny' | 'ask'
}

/**
 * Tool actions a turn's allow-list is expressed by denying.
 *
 * Verified live against `opencode v2.0.14`: denying any of these is harmless to
 * the harness, while denying `read` (or a `*` catch-all) makes the model's own
 * provider entitlement check fail with `provider.auth` 403 ("OpenCode's free
 * tier can only be used from within OpenCode")   the harness reads its own
 * credential state through that permission. So `read` is deliberately absent:
 * a v2 turn can restrict everything that mutates, and cannot restrict reading,
 * without breaking the turn entirely.
 *
 * Each group carries the current V2 action and its legacy alias: V2 renamed
 * the shell tool's permission action from `bash` to `shell` and the task
 * action to `subagent`, and config keys are normalized while a session ruleset
 * is compared verbatim. Emitting both keeps the deny effective on either
 * spelling.
 */
const RESTRICTABLE_ACTION_GROUPS = [
  { action: 'edit', legacy: [] },
  { action: 'glob', legacy: [] },
  { action: 'grep', legacy: [] },
  { action: 'shell', legacy: ['bash'] },
  { action: 'subagent', legacy: ['task'] },
  { action: 'skill', legacy: [] },
  { action: 'lsp', legacy: [] },
  { action: 'question', legacy: [] },
  { action: 'webfetch', legacy: [] },
  { action: 'websearch', legacy: [] },
  { action: 'doom_loop', legacy: [] }
] as const

const RESTRICTABLE_TOOL_ACTIONS = RESTRICTABLE_ACTION_GROUPS.flatMap((group) => [
  group.action,
  ...group.legacy
])

/** The same set, exported for the lean-agent config converter. */
export const OPENCODE_V2_RESTRICTABLE_TOOL_ACTIONS: readonly string[] = RESTRICTABLE_TOOL_ACTIONS

/** App tool ids that are not V2 permission actions, mapped to the action they use. */
const TOOL_ACTION_ALIASES: Record<string, string> = {
  write: 'edit',
  patch: 'edit',
  apply_patch: 'edit',
  bash: 'shell',
  task: 'subagent',
  // `list` is a read-only v1 tool name; V2 has no action for it and directory
  // listing is covered by `read`, which is never restricted.
  list: 'read'
}

/** Every V2 permission action a config/agent key names, canonical first. */
export function openCodeV2ActionAliases(action: string): string[] {
  const canonical = TOOL_ACTION_ALIASES[action] ?? action
  return canonical === action ? [action] : [canonical, action]
}

/**
 * Map a thread's permission level onto a V2 permission ruleset.
 *
 * V2 evaluates the ruleset in order with the LAST matching rule winning, so the
 * restrictions come first and the grants after them.
 *
 *  - `full_access` and `oven_mode` → a single allow-everything rule: nothing is
 *    ever asked or denied, including `external_directory` reads outside the
 *    project.
 *  - no allow-list → only `external_directory` is allowed outright (v1's
 *    behavior), so the harness's own defaults apply to every tool.
 *  - an allow-list → every restrictable tool action outside the list is denied,
 *    and the listed tools keep the agent's own permission rules (so an `ask`
 *    from a lean chat agent still reaches the app policy and a brainstorm
 *    agent keeps its scoped edit rules). Then `external_directory` is allowed
 *    so an external read is auto-approved on unrestricted turns; read-only
 *    turns deny external directories. Explicit allowlists also apply in Full
 *    Access. `read` can never be part of the restriction (see
 *    {@link RESTRICTABLE_ACTION_GROUPS}).
 */
export function buildOpenCodeV2PermissionRuleset(
  opts: Pick<SendPromptOptions, 'settings' | 'allowedTools' | 'readOnly'>
): OpenCodeV2PermissionRule[] {
  if (
    isUnrestrictedLevel(opts.settings.permissionLevel) &&
    opts.allowedTools === undefined &&
    !opts.readOnly
  ) {
    return [{ action: '*', resource: '*', effect: 'allow' }]
  }
  const rules: OpenCodeV2PermissionRule[] = []
  if (opts.allowedTools === undefined) {
    rules.push({
      action: 'external_directory',
      resource: '*',
      effect: opts.readOnly ? 'deny' : 'allow'
    })
    return rules
  }
  const allowedActions = new Set(
    opts.allowedTools.map((tool) => TOOL_ACTION_ALIASES[tool.toLowerCase()] ?? tool.toLowerCase())
  )
  for (const group of RESTRICTABLE_ACTION_GROUPS) {
    // `read` and its alias are already permitted by omission from the deny set.
    // An allowed tool is left to the agent's own permissions instead of being
    // granted wildcard `allow`: a lean chat agent marks writes and shell `ask`
    // so this app's permission policy can prove them in the workspace, while
    // the brainstorm agent keeps its scoped edit rules intact.
    if (allowedActions.has(group.action)) continue
    for (const action of [group.action, ...group.legacy]) {
      rules.push({ action, resource: '*', effect: 'deny' })
    }
  }
  rules.push({
    action: 'external_directory',
    resource: '*',
    effect: opts.readOnly ? 'deny' : 'allow'
  })
  return rules
}

/** The model reference a V2 session and prompt use. */
export interface OpenCodeV2ModelRef {
  id: string
  providerID: string
  variant?: string
}

/** Build the `Model.Ref` a V2 session is switched to for one turn. */
export function buildOpenCodeV2ModelRef(
  opts: Pick<SendPromptOptions, 'settings'>
): OpenCodeV2ModelRef | undefined {
  const modelId = resolveFastModelId(opts.settings.modelId, opts.settings.inferenceMode)
  if (!opts.settings.providerId || !modelId) return undefined
  return {
    id: modelId,
    providerID: opts.settings.providerId,
    // V2 selects the model variant by id, and the app's thinking levels are the
    // variant ids its own config injects for reasoning models.
    ...(opts.settings.thinkingLevel ? { variant: opts.settings.thinkingLevel } : {})
  }
}

/**
 * Wrap an app-managed system prompt so the model reads it as harness context
 * rather than as something the user typed.
 *
 * V2's prompt body has no `system` field; the only channel the API exposes for
 * context that is not a user turn is a synthetic inbox item, and this is the
 * text that goes in it.
 */
export function wrapOpenCodeV2SystemContext(systemPrompt: string): string {
  return [
    '[System instructions for this session]',
    systemPrompt,
    'OpenCode V2 tool access: execute runs Code Mode scripts for tools in its catalog. That catalog is not the complete list of tools available to this model. Native read, glob, grep, edit, write, patch, and shell tools are called directly when exposed by the active agent and permissions. A missing search result inside execute does not establish that a native tool is unavailable. Use the native file tools directly for repository work; use execute for catalog tools. Do not interpret Code Mode instructions about catalog tools as prohibiting direct native tool calls.',
    "App utilities inside Code Mode: the catalog `search()` only matches the gateway's own tool names and descriptions, so it never finds an app capability such as the browser, design, video or Svelte utilities, and an empty `search()` result says nothing about them. Discover them with `await tools.utilities.cio_util_find({ query, action_summary })`, activate with `tools.utilities.cio_util_init`, and invoke with `tools.utilities.cio_util_use`, all awaited from inside one execute script. Only a cio_util_find result whose notFound is true means a capability is absent.",
    // OpenCode ships a built-in Browser skill that teaches its own `tools.browser.*`
    // tools. This app never exposes those: the browser belongs to the app, it is the
    // one the user sees, and it answers as a utility. A model that trusted the skill
    // spent its first calls on a namespace that does not exist here, then opened a
    // second tab beside the page it had been asked to navigate.
    'The in-app browser here is this app\'s own browser, not this harness\'s. A Browser skill in this session that names `tools.browser.*`, `browser.tabs.*` or `search({ namespace: \'browser\' })` describes tools this app does not expose: those names do not exist here, and a failed call to one says nothing about the browser being unavailable. The browser is the app capability `cio:browser`: activate it with `await tools.utilities.cio_util_init({ utility_id: "cio:browser" })`, then drive it with `await tools.utilities.cio_util_use({ utility_id: "cio:browser", operation, input })`. In a browser conversation, `page "user"` is the page the user is looking at, and `open` navigates that page instead of adding a tab beside it.'
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * The V2 prompt body for one turn.
 *
 * V2 takes the turn's text and files only: the model, the agent, and the
 * permission ruleset are session-scoped and are applied separately before the
 * prompt is admitted.
 */
/** OpenCode's own message-id prefix; its prompt endpoint rejects any other form. */
const OPENCODE_V2_MESSAGE_ID_PREFIX = 'msg_'

/**
 * The client id to send, or undefined when OpenCode would reject it.
 *
 * The app mirror keeps its own row id, including legacy UUIDs and ids from
 * another harness on the same thread. OpenCode validates the prompt's optional
 * `id` field and answers `Expected a string starting with "msg_"` for those,
 * failing the whole turn. Omitting the field lets OpenCode allocate its own id
 * while the mirror keeps its stable row, exactly as for a caller that passes no
 * userMessageId at all.
 */
function openCodeV2MessageId(value: string | undefined): string | undefined {
  if (!value || !value.startsWith(OPENCODE_V2_MESSAGE_ID_PREFIX)) return undefined
  return value
}

export function buildOpenCodeV2PromptBody(payload: {
  text: string
  files: readonly OpenCodeV2PromptFile[]
  userMessageId?: string
  delivery?: 'steer' | 'queue'
}): Record<string, unknown> {
  const id = openCodeV2MessageId(payload.userMessageId)
  return {
    ...(id ? { id } : {}),
    text: payload.text,
    ...(payload.files.length > 0 ? { files: payload.files } : {}),
    delivery: payload.delivery ?? 'steer'
  }
}

/**
 * The V2 body for the synthetic inbox item that carries the turn's system
 * prompt.
 *
 * `resume: false` parks it in the inbox so the immediately following prompt
 * starts the loop and drains both items in order; admitting it with `resume:
 * true` would start a loop on the system prompt alone.
 */
export function buildOpenCodeV2SyntheticBody(text: string): Record<string, unknown> {
  return { text, resume: false }
}
