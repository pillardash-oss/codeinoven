/**
 * An agent's upload hands the page the files it named, and nothing else.
 *
 * The browser used to open a native file chooser for an upload in Auto Review.
 * A chooser is a window the user did not ask for, it takes the pointer out of
 * whatever they were doing, and what it returns is whatever they happened to
 * click rather than the file the agent had already chosen   so a user working
 * beside an agent closed it every time, and the upload never happened.
 *
 * These tests hold the replacement: the paths the call carries are attached
 * directly, consent is raised through the thread's permission card, and a refusal
 * cancels the upload without touching the page.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  BrowserServiceAgentFiles,
  type AgentFilesHost
} from '../../../src/main/browser/browser-service/browser-service-agent-files'
import type {
  BrowserUploadApproval,
  BrowserUploadDecision
} from '../../../src/main/browser/browser-service/browser-service-agent-approval'
import type { BrowserTab } from '../../../src/main/browser/browser-service/browser-types'

const SCRATCH = join(process.cwd(), '.cio', 'tmp', 'upload-test')
const RESUME = join(SCRATCH, 'resume.pdf')
const LETTER = join(SCRATCH, 'letter.pdf')

/** The one file list the page's input ended up holding, if any. */
interface Attached {
  files: string[]
  selector: string
}

interface Harness {
  host: AgentFilesHost
  tab: BrowserTab
  attached: Attached
  approvals: BrowserUploadApproval[]
  selectors: string[]
}

function harness(decision: BrowserUploadDecision | boolean | 'none'): Harness {
  const attached: Attached = { files: [], selector: '' }
  const approvals: BrowserUploadApproval[] = []
  const selectors: string[] = []
  const debuggerSession = {
    isAttached: () => false,
    attach: () => undefined,
    detach: () => undefined,
    sendCommand: async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (method === 'DOM.getDocument') return { root: { nodeId: 1 } }
      if (method === 'DOM.querySelector') {
        attached.selector = String(params['selector'] ?? '')
        return { nodeId: 7 }
      }
      if (method === 'DOM.setFileInputFiles') {
        attached.files = (params['files'] as string[] | undefined) ?? []
      }
      return {}
    }
  }
  const contents = {
    isDestroyed: () => false,
    getURL: () => 'https://jobs.example.com/apply',
    debugger: debuggerSession
  }
  const tab = {
    view: { webContents: contents },
    navigationGeneration: 3
  } as unknown as BrowserTab
  const host = {
    optionalAgentSelector: (input: Record<string, unknown>) => {
      const selector = input['selector']
      if (typeof selector === 'string') selectors.push(selector)
      return typeof selector === 'string' ? selector : null
    },
    agentTarget: (input: Record<string, unknown>) => {
      const selector = typeof input['selector'] === 'string' ? input['selector'] : ''
      selectors.push(selector)
      return { entry: { index: 0 }, contents }
    },
    runAgentScriptIn: async () => ({ available: true, multiple: true, accept: '.pdf' }),
    uploadApprover:
      decision === 'none'
        ? null
        : async (request: BrowserUploadApproval): Promise<BrowserUploadDecision | boolean> => {
            approvals.push(request)
            return decision
          },
    lastScreenshot: new Map(),
    pageRectFor: async () => null,
    optionalAgentTarget: () => null,
    runAgentScript: async () => null
  } as unknown as AgentFilesHost
  return { host, tab, attached, approvals, selectors }
}

const REQUEST = { projectId: 'project', threadId: 'thread', sessionId: 'session' }

describe('an agent upload', () => {
  it('attaches the exact files the call named, without a chooser', async () => {
    const { host, tab, attached, approvals } = harness({ approved: true })

    const result = await new BrowserServiceAgentFiles(host).uploadFiles(
      'tab-one',
      tab,
      { selector: '#_systemfield_resume', paths: [RESUME, LETTER] },
      'auto_review',
      REQUEST
    )

    expect(attached.files).toEqual([RESUME, LETTER])
    expect(result).toMatchObject({ uploaded: true, submitted: false })
    expect(result['files']).toEqual(['resume.pdf', 'letter.pdf'])
    // One question, about these two files, naming the site the page runs on.
    expect(approvals).toHaveLength(1)
    expect(approvals[0]?.paths).toEqual([RESUME, LETTER])
    expect(approvals[0]?.origin).toBe('https://jobs.example.com')
  })

  it('refuses rather than opening a chooser when the call names no paths', async () => {
    const { host, tab, attached, approvals } = harness({ approved: true })

    const upload = new BrowserServiceAgentFiles(host).uploadFiles(
      'tab-one',
      tab,
      {},
      'auto_review',
      REQUEST
    )

    await expect(upload).rejects.toThrow(/pass "paths"/u)
    await expect(upload).rejects.toThrow(/No file chooser is opened/u)
    expect(attached.files).toEqual([])
    expect(approvals).toEqual([])
  })

  it('leaves the page untouched when the user refuses the files', async () => {
    const { host, tab, attached } = harness({ approved: false, alternative: 'Use the short CV' })

    const result = await new BrowserServiceAgentFiles(host).uploadFiles(
      'tab-one',
      tab,
      { paths: [RESUME] },
      'auto_review',
      REQUEST
    )

    expect(result).toMatchObject({ uploaded: false, cancelled: true })
    expect(String(result['reason'])).toContain('Use the short CV')
    expect(attached.files).toEqual([])
  })

  it('attaches directly under Full Access, where the user already granted everything', async () => {
    const { host, tab, attached, approvals } = harness({ approved: false })

    const result = await new BrowserServiceAgentFiles(host).uploadFiles(
      'tab-one',
      tab,
      { paths: [RESUME] },
      'full_access',
      REQUEST
    )

    expect(attached.files).toEqual([RESUME])
    expect(result['uploaded']).toBe(true)
    expect(approvals).toEqual([])
  })

  it('says so when no consent surface exists, instead of opening a window', async () => {
    const { host, tab, attached } = harness('none')

    const upload = new BrowserServiceAgentFiles(host).uploadFiles(
      'tab-one',
      tab,
      { paths: [RESUME] },
      'auto_review',
      REQUEST
    )

    await expect(upload).rejects.toThrow(/Browser upload approval is unavailable/u)
    expect(attached.files).toEqual([])
  })

  it('refuses a path that is not a file, naming what it is not', async () => {
    const { host, tab, attached } = harness({ approved: true })

    const upload = new BrowserServiceAgentFiles(host).uploadFiles(
      'tab-one',
      tab,
      { paths: [join(SCRATCH, 'missing.pdf')] },
      'full_access',
      REQUEST
    )

    await expect(upload).rejects.toThrow(/ENOENT|no such file/u)
    expect(attached.files).toEqual([])
  })
})

afterAll(async () => {
  await rm(SCRATCH, { recursive: true, force: true })
})

/** The two files an upload attaches, written once for the whole suite. */
beforeAll(async () => {
  await mkdir(SCRATCH, { recursive: true })
  await writeFile(RESUME, 'resume', 'utf8')
  await writeFile(LETTER, 'letter', 'utf8')
})
