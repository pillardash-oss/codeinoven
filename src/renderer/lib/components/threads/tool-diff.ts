import type { AgentPart, TurnCheckpointChangeSummary, TurnCheckpointFileDiff } from '$shared/types'
import { toPosixPath } from '$shared/paths'
import { computeDiffLines } from '../files/file-diff'

export interface ToolDiffLine {
  kind: 'context' | 'added' | 'deleted'
  text: string
  beforeLine?: number
  afterLine?: number
}

export interface ToolFileDiff {
  path: string
  lines: ToolDiffLine[]
  truncated: boolean
}

const MAX_DIFF_LINES = 120
const CONTEXT_LINES = 3

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    if (typeof record[key] === 'string') return record[key]
  }
  return undefined
}

function filePath(record: Record<string, unknown>, fallback = 'Changed file'): string {
  return (
    firstString(record, ['path', 'filePath', 'file_path', 'notebook_path', 'filename']) ?? fallback
  )
}

function bounded(lines: ToolDiffLine[]): Pick<ToolFileDiff, 'lines' | 'truncated'> {
  if (lines.length <= MAX_DIFF_LINES) return { lines, truncated: false }
  return { lines: lines.slice(0, MAX_DIFF_LINES), truncated: true }
}

function compactContext(lines: ToolDiffLine[]): ToolDiffLine[] {
  const changedIndexes = lines
    .map((line, index) => (line.kind === 'context' ? -1 : index))
    .filter((index) => index >= 0)
  if (changedIndexes.length === 0) return []
  const visible = new Set<number>()
  for (const index of changedIndexes) {
    for (
      let candidate = Math.max(0, index - CONTEXT_LINES);
      candidate <= Math.min(lines.length - 1, index + CONTEXT_LINES);
      candidate += 1
    ) {
      visible.add(candidate)
    }
  }
  return lines.filter((_, index) => visible.has(index))
}

function snippetDiff(beforeSource: string, afterSource: string): ToolDiffLine[] {
  const before = beforeSource.split('\n')
  const after = afterSource.split('\n')
  let prefix = 0
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  ) {
    suffix += 1
  }
  const lines: ToolDiffLine[] = [
    ...before.slice(0, prefix).map((text): ToolDiffLine => ({
      kind: 'context',
      text
    })),
    ...before.slice(prefix, before.length - suffix).map((text): ToolDiffLine => ({
      kind: 'deleted',
      text
    })),
    ...after.slice(prefix, after.length - suffix).map((text): ToolDiffLine => ({
      kind: 'added',
      text
    })),
    ...before.slice(before.length - suffix).map((text): ToolDiffLine => ({
      kind: 'context',
      text
    }))
  ]
  return compactContext(lines)
}

function fullLineDiff(
  beforeSource: string | undefined,
  afterSource: string | undefined,
  beforeStartLine?: number,
  afterStartLine?: number
): ToolDiffLine[] {
  // Shared with the checkpoint diff viewer: exact LCS for small inputs, a
  // bounded Myers diff for large ones. The old 500k-cell fallback to a naive
  // prefix/suffix snippet rendered a small edit in a large file as a whole-file
  // rewrite, because a line insertion shifts every subsequent line.
  const lines = computeDiffLines(beforeSource, afterSource, beforeStartLine, afterStartLine)
  return compactContext(lines as unknown as ToolDiffLine[])
}

function patchDiffs(source: string, fallbackPath: string): ToolFileDiff[] {
  const files = new Map<string, ToolDiffLine[]>()
  let currentPath = fallbackPath
  let beforeLine: number | undefined
  let afterLine: number | undefined
  let inHunk = false

  const linesForCurrentFile = (): ToolDiffLine[] => {
    const existing = files.get(currentPath)
    if (existing) return existing
    const created: ToolDiffLine[] = []
    files.set(currentPath, created)
    return created
  }

  for (const rawLine of source.split('\n')) {
    const fileHeader = rawLine.match(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/u)
    const moveHeader = rawLine.match(/^\*\*\* Move to: (.+)$/u)
    const gitHeader = rawLine.match(/^diff --git a\/(.+) b\/(.+)$/u)
    const deletedFileHeader = rawLine.match(/^--- (?:a\/)?(.+)$/u)
    const addedFileHeader = rawLine.match(/^\+\+\+ (?:b\/)?(.+)$/u)
    if (fileHeader || moveHeader || gitHeader || deletedFileHeader || addedFileHeader) {
      const headerPath =
        fileHeader?.[1] ??
        moveHeader?.[1] ??
        gitHeader?.[2] ??
        deletedFileHeader?.[1] ??
        addedFileHeader?.[1]
      if (headerPath && headerPath !== '/dev/null') currentPath = headerPath
      inHunk = Boolean(fileHeader?.[0].includes('Add File'))
      beforeLine = undefined
      afterLine = undefined
      continue
    }

    const hunk = rawLine.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u)
    if (rawLine.startsWith('@@')) {
      inHunk = true
      beforeLine = hunk ? Number(hunk[1]) : undefined
      afterLine = hunk ? Number(hunk[2]) : undefined
      continue
    }
    if (!inHunk || rawLine.startsWith('*** End Patch')) continue

    const prefix = rawLine[0]
    if (prefix === '+' && !rawLine.startsWith('+++')) {
      linesForCurrentFile().push({
        kind: 'added',
        text: rawLine.slice(1),
        ...(afterLine === undefined ? {} : { afterLine })
      })
      if (afterLine !== undefined) afterLine += 1
    } else if (prefix === '-' && !rawLine.startsWith('---')) {
      linesForCurrentFile().push({
        kind: 'deleted',
        text: rawLine.slice(1),
        ...(beforeLine === undefined ? {} : { beforeLine })
      })
      if (beforeLine !== undefined) beforeLine += 1
    } else if (prefix === ' ') {
      linesForCurrentFile().push({
        kind: 'context',
        text: rawLine.slice(1),
        ...(beforeLine === undefined ? {} : { beforeLine }),
        ...(afterLine === undefined ? {} : { afterLine })
      })
      if (beforeLine !== undefined) beforeLine += 1
      if (afterLine !== undefined) afterLine += 1
    }
  }

  return [...files.entries()]
    .filter(([, lines]) => lines.some((line) => line.kind !== 'context'))
    .map(([path, lines]) => ({ path, ...bounded(compactContext(lines)) }))
}

/** Cline's replace_in_file tool sends SEARCH/REPLACE blocks, not a unified
 *  diff/patch, under the same `diff` key other tools use for real patches. */
function searchReplaceDiffs(source: string, path: string): ToolFileDiff[] {
  const blockPattern =
    /(?:<{5,7}|-{5,7})\s*SEARCH\r?\n([\s\S]*?)\r?\n={5,7}\r?\n([\s\S]*?)\r?\n(?:>{5,7}|\+{5,7})\s*REPLACE/gu
  const lines: ToolDiffLine[] = []
  let matched = false
  for (const match of source.matchAll(blockPattern)) {
    matched = true
    lines.push(...snippetDiff(match[1] ?? '', match[2] ?? ''))
  }
  return matched ? [{ path, ...bounded(lines) }] : []
}

function recordDiff(record: Record<string, unknown>, fallbackPath: string): ToolFileDiff[] {
  const path = filePath(record, fallbackPath)
  const patch = firstString(record, ['diff', 'patch', 'patchText'])
  if (patch) {
    const searchReplace = searchReplaceDiffs(patch, path)
    return searchReplace.length > 0 ? searchReplace : patchDiffs(patch, path)
  }

  const before = firstString(record, ['old_string', 'oldString', 'old_str', 'before', 'oldText'])
  const after = firstString(record, ['new_string', 'newString', 'new_str', 'after', 'newText'])
  if (before !== undefined && after !== undefined) {
    const lines = snippetDiff(before, after)
    return lines.length > 0 ? [{ path, ...bounded(lines) }] : []
  }

  const content = firstString(record, ['content', 'text'])
  if (content !== undefined) {
    const lines = content.split('\n').map((text, index): ToolDiffLine => ({
      kind: 'added',
      text,
      afterLine: index + 1
    }))
    return [{ path, ...bounded(lines) }]
  }
  return []
}

function projectPath(path: string): boolean {
  return !toPosixPath(path).split('/').includes('.cio')
}

function checkpointAttributedPaths(
  part: Extract<AgentPart, { type: 'tool' }>,
  checkpointChanges: readonly TurnCheckpointChangeSummary[]
): string[] {
  return [
    ...new Set(
      checkpointChanges
        .filter((change) => change.sources?.some((source) => source.toolPartId === part.id))
        .map((change) => toPosixPath(change.path))
    )
  ]
}

export function hasProjectEdit(
  part: AgentPart,
  checkpointChanges: readonly TurnCheckpointChangeSummary[] = []
): boolean {
  if (part.type !== 'tool' || part.state.status !== 'completed') return false
  return (
    toolFileDiffs(part).length > 0 || checkpointAttributedPaths(part, checkpointChanges).length > 0
  )
}

export function toolFileDiffs(part: Extract<AgentPart, { type: 'tool' }>): ToolFileDiff[] {
  return actionDiffs(part).filter((diff) => projectPath(diff.path))
}

function actionDiffs(part: Extract<AgentPart, { type: 'tool' }>): ToolFileDiff[] {
  const normalizedName = part.tool.toLowerCase().replaceAll(/[^a-z0-9]/gu, '')
  if (
    !normalizedName.includes('edit') &&
    !normalizedName.includes('patch') &&
    !normalizedName.includes('write') &&
    !normalizedName.includes('create') &&
    !normalizedName.includes('filechange') &&
    !normalizedName.includes('replace') &&
    !normalizedName.includes('newfile') &&
    !normalizedName.includes('delete')
  ) {
    return []
  }

  const changes = part.state.input['changes'] ?? part.state.input['edits']
  if (Array.isArray(changes)) {
    const diffs = changes.flatMap((change) => {
      const record = recordValue(change)
      return record ? recordDiff(record, filePath(part.state.input)) : []
    })
    if (diffs.length > 0) return diffs
  }
  return recordDiff(part.state.input, part.state.title ?? part.tool)
}

export function toolChangePaths(part: Extract<AgentPart, { type: 'tool' }>): string[] {
  const changes = part.state.input['changes'] ?? part.state.input['edits']
  const paths = Array.isArray(changes)
    ? changes
        .map((change) => {
          const record = recordValue(change)
          return record ? filePath(record, '') : ''
        })
        .filter(Boolean)
    : []
  const directPath = filePath(part.state.input, '')
  if (directPath) paths.push(directPath)
  return [...new Set(paths)].filter(projectPath)
}

export function checkpointPathsForTool(
  part: Extract<AgentPart, { type: 'tool' }>,
  checkpointPaths: string[],
  checkpointChanges: readonly TurnCheckpointChangeSummary[] = []
): string[] {
  const attributed = checkpointAttributedPaths(part, checkpointChanges)
  const canonicalPaths = [
    ...new Set([...checkpointPaths.map((path) => toPosixPath(path)), ...attributed])
  ]
  const longestFirst = [...canonicalPaths].sort((left, right) => right.length - left.length)
  const resolved = [
    ...attributed,
    ...toolChangePaths(part).flatMap((toolPath) => {
      const normalized = toPosixPath(toolPath).replace(/^\.\//u, '')
      const exact = canonicalPaths.find((path) => path === normalized)
      if (exact) return [exact]

      const absoluteMatch = longestFirst.find((path) => normalized.endsWith(`/${path}`))
      if (absoluteMatch) return [absoluteMatch]

      if (normalized.includes('/')) return []
      const basenameMatches = canonicalPaths.filter((path) => path.split('/').at(-1) === normalized)
      return basenameMatches.length === 1 ? basenameMatches : []
    })
  ]
  return [...new Set(resolved)]
}

export function checkpointToolDiff(diff: TurnCheckpointFileDiff): ToolFileDiff | null {
  if (diff.binary || !projectPath(diff.path)) return null
  const lines = fullLineDiff(diff.before, diff.after, diff.beforeStartLine, diff.afterStartLine)
  return lines.length > 0
    ? {
        path: diff.path,
        ...bounded(lines),
        truncated: diff.truncated || lines.length > MAX_DIFF_LINES
      }
    : null
}
