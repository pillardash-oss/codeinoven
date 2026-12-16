<script lang="ts">
  import { onDestroy } from 'svelte'
  import type { Token, Tokens } from 'marked'
  import CodeBlock from './CodeBlock.svelte'
  import LongTextBlock from './LongTextBlock.svelte'
  import DeferredMarkdownTable from './DeferredMarkdownTable.svelte'
  import DeferredMermaidDiagram from './DeferredMermaidDiagram.svelte'
  import FileCitationContextMenu from './FileCitationContextMenu.svelte'
  import DeferredArtifactCard from './DeferredArtifactCard.svelte'
  import { artifactKindForLang, artifactNeedsCodeFallback, type ArtifactKind } from './artifact'
  import {
    blockHtml,
    fileCitationTarget,
    htmlFragment,
    type CitationThreadContext
  } from './markdown'
  import { StreamingMarkdownLex } from './markdown-stream-lex'
  import { groupHtmlContainers, type MarkdownNode } from './html-containers'
  import { openInBrowser, type LinkDestination } from '$lib/open-in-browser'
  import { extractCitationCandidates } from '$lib/agent-source-citations'
  import { revealCitationFile, revealLocalFile } from '$lib/reveal-file'
  import { citationPathsState } from '$lib/stores/citation-paths.svelte'
  import { faviconState } from '$lib/stores/favicons.svelte'
  import { githubImageState } from '$lib/stores/github-images.svelte'
  import type { GithubRepoContext } from '$lib/github-references'
  import { workspaceState } from '$lib/stores/workspace.svelte'

  interface InlineFileTag {
    /** The exact `@path` token in the source text to replace with the chip. */
    token: string
    /**
     * Trusted, self-contained HTML for the inline tag chip. This is built by
     * the caller from validated project references (never from user-authored
     * markup) and is injected after sanitization, so it bypasses DOMPurify.
     */
    html: string
  }

  interface Props {
    /** Markdown source   may be an incomplete, still-streaming message. */
    text: string
    class?: string
    /** Preferred app-browser surface, while respecting the user's link setting.
     *  Left at `auto`, the surface rendering the markdown decides. */
    browserDestination?: LinkDestination
    /**
     * Render raw HTML tags in the source instead of showing them as text.
     * Only for content authored on a provider whose markdown dialect includes
     * HTML (GitHub pull requests)   never for agent output or user input.
     * Sanitizing still strips scripts, frames, styles, and form controls.
     */
    allowHtml?: boolean
    /**
     * The repository the text was authored in, for provider content.
     *
     * Enables GitHub's own reference linkification, so `#150` links to the pull
     * request and `@login` links to the account, exactly as they do on
     * github.com. Leave it unset for anything the app or an agent wrote: a `#` in
     * agent output does not belong to any repository.
     */
    repository?: GithubRepoContext | null
    /**
     * Replace exact `@path` tokens in the source with trusted inline chips.
     * Used for user messages that tag project files/directories so a long
     * project-relative path renders as a compact tag instead of raw text.
     */
    inlineFileTags?: ReadonlyArray<InlineFileTag>
    /** Fired when a file citation is clicked. */
    onCiteFile?: (path: string, line?: number) => void
    /**
     * Opens the assistant thread a tag chip names (`thread:<id>` or
     * `assistant:<id>`). A tag chip is a reference to that conversation.
     */
    onOpenAssistantTag?: (reference: string) => void
    /** Fired when an explicit local file URL is clicked. */
    onOpenLocalFile?: (url: string) => void
    /** Fired when an annotatable Mermaid diagram requests a review comment. */
    onAnnotateMermaid?: (code: string, event: MouseEvent) => void
    /** Explicit transcript owner used while a thread is restoring its messages. */
    citationThread?: CitationThreadContext
    /**
     * The conversation this markdown is drawn in, when it is drawn in one.
     *
     * An artifact fence can be inspected for an element only when the pick has a
     * conversation to be stored against, so this is handed down to the artifact
     * card rather than reached for from the renderer.
     */
    annotationScope?: { projectId: string; threadId: string }
  }

  let {
    text,
    class: className = '',
    browserDestination = 'auto',
    allowHtml = false,
    repository = null,
    inlineFileTags = [],
    onCiteFile,
    onOpenAssistantTag,
    onOpenLocalFile,
    onAnnotateMermaid,
    citationThread,
    annotationScope
  }: Props = $props()

  /**
   * The text this view has adopted for display.
   *
   * Streaming hands this component a fresh message text up to sixty times a
   * second, and every adoption costs full-text work that only the reader can
   * justify: tag substitution, the citation/favicon/image scans, the lex, and a
   * DOM patch of every block. At that rate a fast model pays all of it to move a
   * tail nobody can read that fast. An update that only extends what is already
   * on screen is therefore deferred until the budget below has passed, and a
   * trailing timer adopts it regardless, so the last chunk of a finished message
   * always lands instead of leaving the tail a budget behind forever.
   *
   * A rewind, an edit or a mode change is adopted immediately: those replace the
   * document rather than extend it, and delaying them would show text that is no
   * longer the message.
   */
  const STREAM_ADOPT_BUDGET_MS = 64

  // Intentional initial-value capture   the first paint must adopt synchronously.
  // svelte-ignore state_referenced_locally
  let adoptedText = $state(text)
  // svelte-ignore state_referenced_locally
  let adoptedAllowHtml = $state(allowHtml)
  let adoptedAt = 0
  let adoptTimer: ReturnType<typeof setTimeout> | null = null

  /** Adopt now and start the next budget window. */
  function adoptText(next: string, mode: boolean): void {
    clearAdoptTimer()
    adoptedText = next
    adoptedAllowHtml = mode
    adoptedAt = Date.now()
  }

  /**
   * Adopt whatever the source says once the budget expires.
   *
   * The source is re-read at fire time, not captured when this was scheduled:
   * several chunks land inside one budget window, and the reader wants the last
   * of them, not the first.
   */
  function scheduleAdopt(delayMs: number): void {
    clearAdoptTimer()
    adoptTimer = setTimeout(() => {
      adoptTimer = null
      adoptText(text, allowHtml)
    }, delayMs)
  }

  function clearAdoptTimer(): void {
    if (adoptTimer === null) return
    clearTimeout(adoptTimer)
    adoptTimer = null
  }

  $effect(() => {
    const next = text
    const mode = allowHtml
    if (next === adoptedText && mode === adoptedAllowHtml) return
    const isExtension =
      mode === adoptedAllowHtml && next.length > adoptedText.length && next.startsWith(adoptedText)
    const elapsed = Date.now() - adoptedAt
    if (isExtension && elapsed < STREAM_ADOPT_BUDGET_MS) {
      scheduleAdopt(STREAM_ADOPT_BUDGET_MS - elapsed)
      return
    }
    adoptText(next, mode)
  })

  /**
   * Substitute each reference token with a private-use placeholder before
   * lexing so the markdown pipeline treats the token as opaque text. The
   * placeholder is then swapped for the trusted chip HTML after DOMPurify has
   * sanitized the block, keeping user-authored markup escaped the whole way.
   */
  const tagSubstitutions = $derived.by(() => {
    const tags = inlineFileTags
      .filter((tag) => tag.token.length > 0)
      .slice()
      .sort((left, right) => right.token.length - left.token.length)
    if (tags.length === 0)
      return { prepared: adoptedText, substitutions: new Map<string, string>() }
    let prepared = adoptedText
    const substitutions = new Map<string, string>() // eslint-disable-line svelte/prefer-svelte-reactivity
    for (const [index, tag] of tags.entries()) {
      if (!prepared.includes(tag.token)) continue
      const placeholder = `\uE7F0${index}\uE7F1`
      prepared = prepared.split(tag.token).join(placeholder)
      substitutions.set(placeholder, tag.html)
    }
    return { prepared, substitutions }
  })

  /** The text actually lexed for rendering. Starts as the initial text so the
   *  first paint is synchronous and correct; streaming updates re-lex at most
   *  once per animation frame below, so a burst of chunks coalesces into a
   *  single lex. Completed messages never change text and never re-lex. */
  // Intentional initial-value capture   the first paint must lex synchronously.
  // svelte-ignore state_referenced_locally
  let lexedText = $state(tagSubstitutions.prepared)
  // svelte-ignore state_referenced_locally
  let lexedAllowHtml = $state(allowHtml)
  let lexFrame = 0
  let lexPending: { text: string; allowHtml: boolean } | null = null

  $effect(() => {
    const prepared = tagSubstitutions.prepared
    const htmlMode = adoptedAllowHtml
    if (prepared === lexedText && htmlMode === lexedAllowHtml) return
    lexPending = { text: prepared, allowHtml: htmlMode }
    if (lexFrame) return
    lexFrame = requestAnimationFrame(() => {
      lexFrame = 0
      if (!lexPending) return
      lexedText = lexPending.text
      lexedAllowHtml = lexPending.allowHtml
      lexPending = null
    })
  })

  /** Any single line longer than this never enters the markdown pipeline or
   *  the DOM as one unbroken run. A 500KB single-line dump would otherwise
   *  cost marked's inline tokenizer, DOMPurify, and soft-wrap layout the full
   *  price at once; it renders collapsed via `LongTextBlock` instead. */
  const LONG_LINE_LIMIT = 2_000

  interface MarkdownSegment {
    kind: 'markdown' | 'long'
    text: string
  }

  /** Fence-aware split of the source at over-long lines. Lines inside a
   *  fenced code block stay with their fence (CodeBlock already bounds
   *  highlight cost and scrolls horizontally); everything else keeps its
   *  normal markdown rendering. With no over-long line this yields exactly
   *  one markdown segment, so normal messages are unaffected. */
  function splitLongLineSegments(source: string): MarkdownSegment[] {
    if (!source.includes('\n') && source.length <= LONG_LINE_LIMIT) {
      return [{ kind: 'markdown', text: source }]
    }
    const lines = source.split('\n')
    let anyLong = false
    for (const line of lines) {
      if (line.length > LONG_LINE_LIMIT) {
        anyLong = true
        break
      }
    }
    if (!anyLong) return [{ kind: 'markdown', text: source }]
    const segments: MarkdownSegment[] = []
    let buffer: string[] = []
    let fenceCharacter = ''
    let fenceLength = 0
    let inFence = false
    const flush = (): void => {
      if (buffer.length > 0) {
        segments.push({ kind: 'markdown', text: buffer.join('\n') })
        buffer = []
      }
    }
    for (const line of lines) {
      const fence = inFence
        ? line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
        : line.match(/^ {0,3}(`{3,}|~{3,})/)
      if (fence) {
        if (!inFence) {
          inFence = true
          fenceCharacter = fence[1][0]
          fenceLength = fence[1].length
        } else if (fence[1][0] === fenceCharacter && fence[1].length >= fenceLength) {
          inFence = false
        }
      }
      if (!inFence && line.length > LONG_LINE_LIMIT) {
        flush()
        segments.push({ kind: 'long', text: line })
      } else {
        buffer.push(line)
      }
    }
    flush()
    return segments
  }

  const segments = $derived(splitLongLineSegments(lexedText))

  /** The render tree for a token run.
   *
   * `StreamingMarkdownLex` hands back the same array when the text did not
   * change, so keying on the array identity makes this a memo rather than a
   * per-render scan   the important property when a list item calls it again for
   * every one of its own tokens on every render.
   */
  const nodeCache = new WeakMap<Token[], MarkdownNode[]>()

  /** Per-view lex without the tail re-parse of everything already on screen. */
  const streamLex = new StreamingMarkdownLex()

  function nodesFor(tokens: Token[]): MarkdownNode[] {
    const cached = nodeCache.get(tokens)
    if (cached) return cached
    const nodes = groupHtmlContainers(tokens)
    nodeCache.set(tokens, nodes)
    return nodes
  }

  function renderBlockHtml(token: Token): string {
    const html = blockHtml(token, allowHtml, repository)
    const { substitutions } = tagSubstitutions
    if (substitutions.size === 0) return html
    let result = html
    for (const [placeholder, chip] of substitutions) {
      result = result.replaceAll(placeholder, chip)
    }
    return result
  }
  let tooltip = $state<{ text: string; x: number; y: number } | null>(null)
  let tooltipTimer: ReturnType<typeof setTimeout> | null = null
  let tooltipLink: HTMLAnchorElement | null = null

  // Register cited paths for existence checks so only files that truly exist
  // render as links. Streaming re-fires per chunk, but the store dedupes.
  $effect(() => {
    const candidates = extractCitationCandidates(adoptedText)
    if (citationThread) {
      citationPathsState.ensureThreadChecked(
        citationThread.projectId,
        citationThread.threadId,
        citationThread.scopeBucketId,
        candidates
      )
    } else {
      citationPathsState.ensureActiveProjectChecked(candidates)
    }
    faviconState.ensureResolved(faviconState.externalUrlsFromText(adoptedText))
    // Images in the source are queued the same way favicons are, from the raw
    // text: the renderer cannot fetch them itself (the CSP blocks remote hosts),
    // so main downloads each one and the block re-renders once it lands.
    githubImageState.ensureResolved(githubImageState.imageUrlsFromText(adoptedText))
  })

  onDestroy(() => {
    if (tooltipTimer) clearTimeout(tooltipTimer)
    if (lexFrame) cancelAnimationFrame(lexFrame)
    clearAdoptTimer()
  })

  function isCodeToken(token: Token): token is Tokens.Code {
    return token.type === 'code'
  }

  interface ArtifactNode {
    code: string
    kind: ArtifactKind
    /** The node's position in the message, so its place among artifacts is known. */
    nodeIndex: number
  }

  /** The artifact an artifact fence renders, or `null` for any other node. */
  function artifactOfNode(node: MarkdownNode, nodeIndex: number): ArtifactNode | null {
    if (node.kind !== 'token' || !isCodeToken(node.token)) return null
    const language = node.token.lang?.split(/\s+/)[0]?.toLowerCase()
    const kind = artifactKindForLang(language)
    if (!kind || !isCompleteFence(node.token) || artifactNeedsCodeFallback(node.token.text)) {
      return null
    }
    return { code: node.token.text, kind, nodeIndex }
  }

  function isSpaceNode(node: MarkdownNode): boolean {
    return node.kind === 'token' && node.token.type === 'space'
  }

  /** The consecutive artifact fences starting at `index`, ignoring blank space. */
  function artifactRunAt(nodes: MarkdownNode[], index: number): ArtifactNode[] {
    const first = nodes[index]
    if (!first) return []
    const firstArtifact = artifactOfNode(first, index)
    if (!firstArtifact) return []
    const run = [firstArtifact]
    for (let cursor = index + 1; cursor < nodes.length; cursor += 1) {
      const node = nodes[cursor]
      if (!node) break
      const artifact = artifactOfNode(node, cursor)
      if (artifact) {
        run.push(artifact)
        continue
      }
      if (isSpaceNode(node)) continue
      break
    }
    return run
  }

  /** Whether `index` starts a row of consecutive artifact fences. */
  function artifactRunStart(nodes: MarkdownNode[], index: number): boolean {
    const node = nodes[index]
    if (!node || !artifactOfNode(node, index)) return false
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
      const previous = nodes[cursor]
      if (!previous) break
      if (isSpaceNode(previous)) continue
      return artifactOfNode(previous, cursor) === null
    }
    return true
  }

  /** Place of one artifact among every artifact the message renders. */
  function artifactPosition(
    nodes: MarkdownNode[],
    nodeIndex: number
  ): { ordinal: number; total: number } {
    let ordinal = 0
    let total = 0
    for (let cursor = 0; cursor < nodes.length; cursor += 1) {
      const node = nodes[cursor]
      if (!node || !artifactOfNode(node, cursor)) continue
      total += 1
      if (cursor <= nodeIndex) ordinal = total
    }
    return { ordinal, total }
  }

  function isListToken(token: Token): token is Tokens.List {
    return token.type === 'list'
  }

  function isBlockquoteToken(token: Token): token is Tokens.Blockquote {
    return token.type === 'blockquote'
  }

  function isCompleteFence(token: Tokens.Code): boolean {
    const opening = token.raw.match(/^( {0,3})(`{3,}|~{3,})[^\n]*(?:\n|$)/)
    if (!opening) return true
    const fenceCharacter = opening[2][0]
    const fenceLength = opening[2].length
    const closingFence = new RegExp(`\\n {0,3}${fenceCharacter}{${fenceLength},}[ \\t]*(?:\\n|$)`)
    return closingFence.test(token.raw)
  }

  function linkFromEvent(event: Event): HTMLAnchorElement | null {
    const link = (event.target as Element | null)?.closest('a')
    return link instanceof HTMLAnchorElement ? link : null
  }

  /** The inline `@path` file chip under the event, if any. Chips are injected
   *  as trusted HTML rather than anchors, so they are matched by their data
   *  attribute and revealed through the same citation path as a link. */
  function chipFromEvent(event: Event): HTMLElement | null {
    const chip = (event.target as Element | null)?.closest('[data-file-chip]')
    return chip instanceof HTMLElement ? chip : null
  }

  function chipPath(chip: HTMLElement): string | null {
    return chip.dataset.fileChip ?? null
  }

  function citationFromLink(link: HTMLAnchorElement): { path: string; line?: number } | null {
    const path = link.dataset.citationPath
    const line = link.dataset.citationLine
    if (path) return { path, ...(line ? { line: Number(line) } : {}) }
    const href = link.getAttribute('href')
    return href ? fileCitationTarget(href) : null
  }

  function destinationForLink(link: HTMLAnchorElement): string | null {
    const citation = citationFromLink(link)
    if (citation) return `${citation.path}${citation.line ? `:${citation.line}` : ''}`
    const href = link.getAttribute('href')
    // Fragment links (footnotes, section anchors) stay inside the document
    // no external destination to preview, so no tooltip.
    if (!href || href.startsWith('#')) return null
    return href
  }

  function clearTooltip(): void {
    if (tooltipTimer) clearTimeout(tooltipTimer)
    tooltipTimer = null
    tooltipLink = null
    tooltip = null
  }

  function scheduleTooltip(link: HTMLAnchorElement): void {
    const destination = destinationForLink(link)
    if (!destination || tooltipLink === link) return
    clearTooltip()
    tooltipLink = link
    tooltipTimer = setTimeout(() => {
      const bounds = link.getBoundingClientRect()
      tooltip = {
        text: destination,
        x: Math.min(window.innerWidth - 16, Math.max(16, bounds.left + bounds.width / 2)),
        y: Math.min(window.innerHeight - 16, bounds.bottom + 8)
      }
      tooltipTimer = null
    }, 1_000)
  }

  function handlePointerOver(event: PointerEvent): void {
    const link = linkFromEvent(event)
    if (!link || (event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) return
    scheduleTooltip(link)
  }

  function handlePointerOut(event: PointerEvent): void {
    const link = linkFromEvent(event)
    if (!link || (event.relatedTarget instanceof Node && link.contains(event.relatedTarget))) return
    clearTooltip()
  }

  function handleFocusIn(event: FocusEvent): void {
    const link = linkFromEvent(event)
    if (link) scheduleTooltip(link)
  }

  function handleFocusOut(event: FocusEvent): void {
    if (linkFromEvent(event)) clearTooltip()
  }

  function openCitation(path: string, line?: number): void {
    if (onCiteFile) {
      if (line !== undefined && onCiteFile.length < 2) {
        onCiteFile(`${path}:${line}`)
      } else {
        onCiteFile(path, line)
      }
      return
    }
    const projectId = workspaceState.activeProject?.id
    if (projectId) void revealCitationFile(projectId, path, line)
  }

  /** The assistant tag chip under the event, if any. It carries the kind and id
   *  of the assistant or thread it names, and nothing about its label. */
  function assistantTagFromEvent(event: Event): string | null {
    const chip = (event.target as Element | null)?.closest('[data-assistant-tag]')
    if (!(chip instanceof HTMLElement)) return null
    return chip.dataset.assistantTag ?? null
  }

  function handleClick(event: MouseEvent): void {
    const assistantTag = assistantTagFromEvent(event)
    if (assistantTag && onOpenAssistantTag) {
      event.preventDefault()
      clearTooltip()
      onOpenAssistantTag(assistantTag)
      return
    }
    const chip = chipFromEvent(event)
    if (chip) {
      const path = chipPath(chip)
      if (path) {
        event.preventDefault()
        clearTooltip()
        openCitation(path)
        return
      }
    }
    const link = linkFromEvent(event)
    if (!link) return
    const citation = citationFromLink(link)
    if (citation) {
      event.preventDefault()
      clearTooltip()
      openCitation(citation.path, citation.line)
      return
    }

    const href = link.getAttribute('href')
    if (!href) return
    if (href.startsWith('file://')) {
      event.preventDefault()
      clearTooltip()
      if (onOpenLocalFile) {
        onOpenLocalFile(href)
      } else {
        void revealLocalFile(workspaceState.activeProject?.id, href)
      }
      return
    }
    if (href.startsWith('http://') || href.startsWith('https://')) {
      event.preventDefault()
      clearTooltip()
      void openInBrowser(href, browserDestination)
    }
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' && event.key !== ' ') return
    const assistantTag = assistantTagFromEvent(event)
    if (assistantTag && onOpenAssistantTag) {
      event.preventDefault()
      clearTooltip()
      onOpenAssistantTag(assistantTag)
      return
    }
    const chip = chipFromEvent(event)
    if (!chip) return
    const path = chipPath(chip)
    if (!path) return
    event.preventDefault()
    clearTooltip()
    openCitation(path)
  }

  /** Mirror of the citation click path   used by the file context menu's
   *  "Open file" action so both interactions behave identically. */
  function openCitationFromMenu(path: string, line?: number): void {
    openCitation(path, line)
  }
</script>

<!--
  Marked's streaming token arrays only grow or mutate at the tail. Index keys
  therefore keep completed blocks and the active CodeBlock instance stable.

  A node is one of three things: a block token drawn by its own renderer, a
  sanitized HTML fragment, or an element a provider-authored comment left open
  across a blank line (`<details>` and friends). That last one renders as a real
  element built from a dynamic tag, so the blocks that follow it are its
  children rather than its siblings.
-->
{#snippet renderNodes(nodes: MarkdownNode[])}
  {#each nodes as node, index (index)}
    {#if node.kind === 'container'}
      <svelte:element this={node.tag} {...node.attrs}>
        {@render renderNodes(node.children)}
      </svelte:element>
    {:else if node.kind === 'html'}
      <!-- eslint-disable-next-line svelte/no-at-html-tags -- htmlFragment is DOMPurify-sanitized -->
      {@html htmlFragment(node.raw, repository)}
    {:else if isCodeToken(node.token)}
      {@const language = node.token.lang?.split(/\s+/)[0]?.toLowerCase()}
      {@const artifactKind = artifactKindForLang(language)}
      {#if language === 'mermaid' && isCompleteFence(node.token)}
        <DeferredMermaidDiagram code={node.token.text} onAnnotate={onAnnotateMermaid} />
      {:else if artifactKind && isCompleteFence(node.token) && !artifactNeedsCodeFallback(node.token.text)}
        {#if artifactRunStart(nodes, index)}
          <div class="flex flex-wrap items-start justify-start gap-4">
            {#each artifactRunAt(nodes, index) as artifact (artifact.nodeIndex)}
              {@const position = artifactPosition(nodes, artifact.nodeIndex)}
              <div class="min-w-0 max-w-full">
                <DeferredArtifactCard
                  code={artifact.code}
                  kind={artifact.kind}
                  {annotationScope}
                  artifactOrdinal={position.ordinal}
                  artifactTotal={position.total}
                />
              </div>
            {/each}
          </div>
        {/if}
      {:else}
        <CodeBlock code={node.token.text} lang={language} />
      {/if}
    {:else if isListToken(node.token)}
      {#if node.token.ordered}
        <ol start={node.token.start === '' ? undefined : node.token.start}>
          {#each node.token.items as item, itemIndex (itemIndex)}
            <li class={{ 'task-list-item': item.task }}>
              {@render renderNodes(nodesFor(item.tokens))}
            </li>
          {/each}
        </ol>
      {:else}
        <ul>
          {#each node.token.items as item, itemIndex (itemIndex)}
            <li class={{ 'task-list-item': item.task }}>
              {@render renderNodes(nodesFor(item.tokens))}
            </li>
          {/each}
        </ul>
      {/if}
    {:else if isBlockquoteToken(node.token)}
      <blockquote>
        {@render renderNodes(nodesFor(node.token.tokens))}
      </blockquote>
    {:else if node.token.type === 'table'}
      <!-- Tables own their scroll wrapper (the table sizes to its content, min
           100% of the container, so no column is starved by a sibling column's
           long tokens) plus the per-table wrap and column-resize controls. -->
      <DeferredMarkdownTable html={renderBlockHtml(node.token)} />
    {:else if node.token.type !== 'space'}
      <!-- eslint-disable-next-line svelte/no-at-html-tags -- blockHtml is DOMPurify-sanitized -->
      {@html renderBlockHtml(node.token)}
    {/if}
  {/each}
{/snippet}

<FileCitationContextMenu onOpenFile={openCitationFromMenu}>
  <div
    class={['markdown-body min-w-0 max-w-full', className]}
    role="presentation"
    onclick={handleClick}
    onkeydown={handleKeydown}
    onpointerover={handlePointerOver}
    onpointerout={handlePointerOut}
    onfocusin={handleFocusIn}
    onfocusout={handleFocusOut}
  >
    {#each segments as seg, segIndex (segIndex)}
      {#if seg.kind === 'long'}
        <LongTextBlock text={seg.text} />
      {:else}
        {@render renderNodes(
          nodesFor(streamLex.lex(segIndex, seg.text, lexedAllowHtml, repository, citationThread))
        )}
      {/if}
    {/each}
  </div>
</FileCitationContextMenu>

{#if tooltip}
  <div
    class="pointer-events-none fixed z-50 max-w-96 -translate-x-1/2 border border-border bg-overlay px-2.5 py-1.5 text-[0.6875rem] leading-snug break-all text-foreground shadow-lg"
    style:left={`${tooltip.x}px`}
    style:top={`${tooltip.y}px`}
    role="tooltip"
  >
    {tooltip.text}
  </div>
{/if}
