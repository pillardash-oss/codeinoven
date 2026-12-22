import { describe, expect, it } from 'vitest'
import {
  previewableFilePartsOfMessage,
  previewableThreadFileParts
} from '$lib/components/threads/ThreadView/thread-previewable-files'
import type { AgentMessage } from '$shared/types'

function message(
  id: string,
  overrides: Partial<Pick<AgentMessage, 'role' | 'inlineArtifact' | 'parts'>> = {}
): AgentMessage {
  return {
    id,
    role: overrides.role ?? 'assistant',
    parts: overrides.parts ?? [],
    createdAt: 0,
    ...(overrides.inlineArtifact !== undefined ? { inlineArtifact: overrides.inlineArtifact } : {})
  }
}

function filePart(
  messageId: string,
  id: string,
  mime: string,
  filename: string
): AgentMessage['parts'][number] {
  return {
    type: 'file',
    id,
    messageID: messageId,
    mime,
    filename,
    url: `appfile://thread/p/t/${filename}`
  }
}

describe('fullscreen attachment navigation across a thread', () => {
  it('collects previewable file parts from every turn in transcript order', () => {
    const messages: AgentMessage[] = [
      message('u1', {
        role: 'user',
        parts: [filePart('u1', 'u1-p1', 'image/png', 'first.png')]
      }),
      message('a1'),
      message('u2', {
        role: 'user',
        parts: [
          filePart('u2', 'u2-p1', 'video/mp4', 'clip.mp4'),
          filePart('u2', 'u2-p2', 'audio/mpeg', 'voice.mp3')
        ]
      })
    ]

    expect(previewableThreadFileParts(messages).map((item) => item.filename)).toEqual([
      'first.png',
      'clip.mp4',
      'voice.mp3'
    ])
  })

  it('never includes raw HTML/SVG artifact text parts', () => {
    const artifactMessage = message('a1', {
      inlineArtifact: true,
      parts: [
        {
          type: 'text',
          id: 'a1-text',
          messageID: 'a1',
          phase: 'final_answer',
          text: '```artifact-html\n<p>raw artifact</p>\n```'
        }
      ]
    })

    expect(previewableFilePartsOfMessage(artifactMessage)).toEqual([])
    expect(previewableThreadFileParts([artifactMessage])).toEqual([])
  })

  it('keeps the message identity and annotatability on each item', () => {
    const items = previewableThreadFileParts([
      message('u1', {
        role: 'user',
        parts: [filePart('u1', 'u1-p1', 'image/png', 'attached.png')]
      }),
      message('a1', {
        inlineArtifact: true,
        parts: [filePart('a1', 'a1-p1', 'image/png', 'delivered.png')]
      })
    ])

    expect(items).toMatchObject([
      { filename: 'attached.png', messageId: 'u1', annotatable: false },
      { filename: 'delivered.png', messageId: 'a1', annotatable: true }
    ])
  })
})
