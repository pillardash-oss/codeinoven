import { parseTree, stripComments, type Node as JsonNode, type ParseError } from 'jsonc-parser'
import { describeJsonParseError } from '$lib/file-beautify'

export type JsonTreeType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'

export interface JsonTreeNode {
  /** Stable per parsed document: the node's offset and role in the source. */
  id: string
  type: JsonTreeType
  /** Property key or `[index]` label, absent on the root value. */
  label: string | null
  labelKind: 'key' | 'index' | null
  /** Primitive token as it should read in the tree, null for containers. */
  text: string | null
  count: number
  children: JsonTreeNode[]
}

export interface JsonTreeEntry {
  id: string
  type: JsonTreeType
  label: string | null
  labelKind: 'key' | 'index' | null
  text: string | null
  count: number
  depth: number
}

export interface JsonTreeDocument {
  root: JsonTreeNode | null
  /** Expandable nodes other than the root, which is always open. */
  containerIds: string[]
  error: string | null
}

function nodeId(node: JsonNode): string {
  return `json-${node.offset}-${node.type}`
}

function propertyKey(keyNode: JsonNode | undefined, source: string): string {
  if (!keyNode) return ''
  if (typeof keyNode.value === 'string') return keyNode.value
  return source.slice(keyNode.offset, keyNode.offset + keyNode.length)
}

function escapeControlCharacters(value: string): string {
  let escaped = ''
  for (const char of value) {
    escaped += char.charCodeAt(0) < 0x20 && char !== '\n' ? JSON.stringify(char).slice(1, -1) : char
  }
  return escaped
}

function displayString(value: string): string {
  // Newlines are part of what the string says, so show them as lines instead
  // of the two-character `\n` escape. Other escapes stay escaped: a literal
  // backslash-n and a real line break are different values, and quotes inside
  // the value must not look like the closing quote of the token.
  const body = escapeControlCharacters(
    value
      .replace(/\r\n?/gu, '\n')
      .replace(/\\/gu, '\\\\')
      .replace(/"/gu, '\\"')
      .replace(/\t/gu, '  ')
  )
  return `"${body}"`
}

function primitiveText(node: JsonNode, source: string): string {
  if (node.type === 'string') {
    return displayString(typeof node.value === 'string' ? node.value : '')
  }
  if (node.type === 'number') {
    // Keep the exact number token: parsing a large id through JS numbers would
    // round it and make the tree disagree with the file.
    return source.slice(node.offset, node.offset + node.length)
  }
  if (node.type === 'boolean') return node.value === true ? 'true' : 'false'
  return 'null'
}

function buildNode(
  node: JsonNode,
  source: string,
  label: string | null,
  labelKind: 'key' | 'index' | null,
  containerIds: string[],
  isRoot: boolean
): JsonTreeNode {
  const id = nodeId(node)
  if (node.type === 'object') {
    const children = (node.children ?? []).flatMap((property) => {
      const value = property.children?.[1]
      if (!value) return []
      return [
        buildNode(
          value,
          source,
          propertyKey(property.children?.[0], source),
          'key',
          containerIds,
          false
        )
      ]
    })
    if (!isRoot && children.length > 0) containerIds.push(id)
    return { id, type: 'object', label, labelKind, text: null, count: children.length, children }
  }
  if (node.type === 'array') {
    const children = (node.children ?? []).map((child, index) =>
      buildNode(child, source, `[${index}]`, 'index', containerIds, false)
    )
    if (!isRoot && children.length > 0) containerIds.push(id)
    return { id, type: 'array', label, labelKind, text: null, count: children.length, children }
  }
  if (node.type === 'property') {
    const value = node.children?.[1]
    return value
      ? buildNode(value, source, label, labelKind, containerIds, isRoot)
      : {
          id,
          type: 'null',
          label,
          labelKind,
          text: 'null',
          count: 0,
          children: []
        }
  }
  return {
    id,
    type: node.type,
    label,
    labelKind,
    text: primitiveText(node, source),
    count: 0,
    children: []
  }
}

/** Parse a JSON/JSONC document into the tree the preview draws. */
export function parseJsonTree(content: string): JsonTreeDocument {
  const document = content.startsWith('\uFEFF') ? content.slice(1) : content
  if (!stripComments(document).trim()) return { root: null, containerIds: [], error: null }
  const errors: ParseError[] = []
  const node = parseTree(document, errors, { allowTrailingComma: true })
  const firstError = errors[0]
  if (firstError) {
    return { root: null, containerIds: [], error: describeJsonParseError(firstError, document) }
  }
  if (!node) return { root: null, containerIds: [], error: null }
  const containerIds: string[] = []
  const root = buildNode(node, document, null, null, containerIds, true)
  return { root, containerIds, error: null }
}

function entryFor(node: JsonTreeNode, depth: number): JsonTreeEntry {
  return {
    id: node.id,
    type: node.type,
    label: node.label,
    labelKind: node.labelKind,
    text: node.text,
    count: node.count,
    depth
  }
}

/**
 * The visible rows of the tree, in document order. The root container is always
 * open so its top-level entries are the first thing the reader sees; nested
 * containers render their children only while their id is expanded.
 */
export function flattenJsonTree(
  root: JsonTreeNode,
  expanded: ReadonlySet<string>
): JsonTreeEntry[] {
  const rows: JsonTreeEntry[] = []
  const visit = (node: JsonTreeNode, depth: number): void => {
    rows.push(entryFor(node, depth))
    if (
      (node.type === 'object' || node.type === 'array') &&
      node.children.length > 0 &&
      expanded.has(node.id)
    ) {
      for (const child of node.children) visit(child, depth + 1)
    }
  }
  if ((root.type === 'object' || root.type === 'array') && root.children.length > 0) {
    for (const child of root.children) visit(child, 0)
  } else {
    rows.push(entryFor(root, 0))
  }
  return rows
}

export function jsonCountSummary(node: Pick<JsonTreeNode, 'type' | 'count'>): string {
  if (node.type === 'object') return `${node.count} ${node.count === 1 ? 'key' : 'keys'}`
  if (node.type === 'array') return `${node.count} ${node.count === 1 ? 'item' : 'items'}`
  return ''
}

export function jsonRootSummary(root: JsonTreeNode): string {
  if (root.type === 'object') return `Object · ${jsonCountSummary(root)}`
  if (root.type === 'array') return `Array · ${jsonCountSummary(root)}`
  if (root.type === 'string') return 'String'
  if (root.type === 'number') return 'Number'
  if (root.type === 'boolean') return 'Boolean'
  return 'Null'
}
