import { describe, expect, it } from 'vitest'
import type { AgentPart, TurnCheckpointChangeSummary } from '../../../src/lib/types'
import {
  checkpointPathsForTool,
  checkpointToolDiff,
  hasProjectEdit,
  toolFileDiffs
} from '../../../src/renderer/lib/components/threads/tool-diff'

function toolPart(
  id: string,
  tool: string,
  input: Record<string, unknown>,
  status: 'completed' | 'running' = 'completed'
): Extract<AgentPart, { type: 'tool' }> {
  return {
    id,
    messageID: `message-${id}`,
    type: 'tool',
    callID: id,
    tool,
    state: { status, input }
  }
}

function change(path: string, toolPartId: string, tool = 'Bash'): TurnCheckpointChangeSummary {
  return {
    path,
    kind: 'modified',
    binary: false,
    sources: [
      {
        tool,
        toolPartId,
        messageId: `message-${toolPartId}`,
        callId: toolPartId,
        status: 'completed',
        verification: 'shell-window-and-content'
      }
    ]
  }
}

describe('tool diffs for non-edit tools', () => {
  it('attributes checkpoint changes to the shell or script call that made them', () => {
    const sedPart = toolPart('sed-1', 'Bash', { command: "sed -i '' 's|a|b|' src/a.ts" })
    const pythonPart = toolPart('py-1', 'Bash', {
      command: "python3 -c \"open('src/b.ts','w').write('x')\""
    })
    const changes = [change('src/a.ts', 'sed-1'), change('src/b.ts', 'py-1')]

    expect(checkpointPathsForTool(sedPart, [], changes)).toEqual(['src/a.ts'])
    expect(checkpointPathsForTool(pythonPart, [], changes)).toEqual(['src/b.ts'])
    expect(hasProjectEdit(sedPart, changes)).toBe(true)
  })

  it('treats insert and delete tools with attributed files as edits', () => {
    const insertPart = toolPart('insert-1', 'insert_content', { path: 'src/a.ts' })
    const deletePart = toolPart('delete-1', 'delete_file', { path: 'src/b.ts' })
    const changes = [
      change('src/a.ts', 'insert-1', 'insert_content'),
      change('src/b.ts', 'delete-1', 'delete_file')
    ]

    expect(toolFileDiffs(insertPart)).toEqual([])
    expect(checkpointPathsForTool(insertPart, [], changes)).toEqual(['src/a.ts'])
    expect(checkpointPathsForTool(deletePart, [], changes)).toEqual(['src/b.ts'])
    expect(hasProjectEdit(insertPart, changes)).toBe(true)
    expect(hasProjectEdit(deletePart, changes)).toBe(true)
  })

  it('keeps path-based matching for edit tools without checkpoint sources', () => {
    const editPart = toolPart('edit-1', 'Edit', {
      file_path: 'src/a.ts',
      old_string: 'a',
      new_string: 'b'
    })

    expect(checkpointPathsForTool(editPart, ['src/a.ts'])).toEqual(['src/a.ts'])
  })

  it('returns every line of a completed write beyond the old 120-line preview cap', () => {
    const content = Array.from({ length: 150 }, (_, index) => `line ${index + 1}`).join('\n')
    const writePart = toolPart('write-1', 'Write', { file_path: 'src/a.ts', content })

    const [diff] = toolFileDiffs(writePart)
    expect(diff.lines).toHaveLength(150)
    expect(diff.truncated).toBe(false)
  })

  it('keeps a settled checkpoint diff whole and only mirrors its source truncation', () => {
    const before = Array.from({ length: 150 }, (_, index) => `old ${index}`).join('\n')
    const after = Array.from({ length: 150 }, (_, index) => `new ${index}`).join('\n')
    const full = checkpointToolDiff({
      path: 'src/a.ts',
      kind: 'modified',
      binary: false,
      before,
      after,
      truncated: false
    })
    const truncated = checkpointToolDiff({
      path: 'src/a.ts',
      kind: 'modified',
      binary: false,
      before,
      after,
      truncated: true
    })

    expect(full?.lines).toHaveLength(300)
    expect(full?.truncated).toBe(false)
    expect(truncated?.truncated).toBe(true)
  })
})
