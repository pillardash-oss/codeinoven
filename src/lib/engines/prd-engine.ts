import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { Database } from '../../main/database/database'
import type { StorageEngine } from '../../main/storage/storage-engine'
import { exportPrdMarkdown } from '../prd/prd-markdown'
import { parseGeneratedPrdContent } from '../prd/prd-validation'
import { ensureFeatureSlug, requireLocalProject } from '../project-artifacts'
import { markThreadEngineeringEngaged } from './engineering-engagement'
import type {
  PrdAnnotation,
  PrdContent,
  PrdDocument,
  PrdEntryChoice,
  PrdProvenance,
  PrdSectionId,
  PrdWorkflowState
} from '../types'
import { generateId } from '../utils'

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u

export class PrdEngineError extends Error {
  constructor(
    readonly code:
      'invalid_id' | 'invalid_version' | 'not_found' | 'invalid_transition' | 'immutable',
    message: string
  ) {
    super(message)
    this.name = 'PrdEngineError'
  }
}

export type NewPrdProvenance = Omit<PrdProvenance, 'createdAt' | 'parentVersion'>

export interface AddPrdAnnotationInput {
  section: PrdSectionId
  body: string
  author: string
  quote?: string
  startLine?: number
  endLine?: number
  startOffset?: number
  endOffset?: number
}

export interface PrdEngineOptions {
  now?: () => number
  generateId?: () => string
}

export class PrdEngine {
  private readonly now: () => number
  private readonly idFactory: () => string

  constructor(
    private readonly storage: StorageEngine,
    private readonly db: Database,
    options: PrdEngineOptions = {}
  ) {
    this.now = options.now ?? Date.now
    this.idFactory = options.generateId ?? generateId
  }

  async ensureWorkflow(projectId: string, threadId: string): Promise<PrdWorkflowState> {
    await this.assertScope(projectId, threadId)
    const existing = await this.getWorkflowState(projectId, threadId)
    if (existing) return existing
    const result = await this.db.queryViaWorker(
      'SELECT finalized_brainstorm_version FROM brainstorm_workflow WHERE project_id=? AND thread_id=?',
      [projectId, threadId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read the Brainstorm workflow')
    const brainstorm = result.rows[0] as { finalized_brainstorm_version: number | null } | undefined
    const hasBrainstorm = Boolean(brainstorm?.finalized_brainstorm_version)
    const now = this.now()
    const stage = hasBrainstorm ? 'drafting' : 'choice_pending'
    this.db.run(
      'INSERT INTO prd_workflow(project_id, thread_id, entry_choice, stage, updated_at) VALUES(?,?,?,?,?)',
      projectId,
      threadId,
      hasBrainstorm ? 'start_prd' : null,
      stage,
      now
    )
    return {
      projectId,
      threadId,
      ...(hasBrainstorm ? { entryChoice: 'start_prd' as const } : {}),
      stage,
      updatedAt: now
    }
  }

  async chooseEntry(
    projectId: string,
    threadId: string,
    choice: PrdEntryChoice
  ): Promise<PrdWorkflowState> {
    const workflow = await this.ensureWorkflow(projectId, threadId)
    if (workflow.stage !== 'choice_pending') {
      if (workflow.entryChoice === choice) return workflow
      throw new PrdEngineError('invalid_transition', 'PRD entry choice is already resolved')
    }
    const stage = choice === 'brainstorm_first' ? 'brainstorming' : 'drafting'
    const now = this.now()
    this.db.run(
      'UPDATE prd_workflow SET entry_choice=?, stage=?, updated_at=? WHERE project_id=? AND thread_id=?',
      choice,
      stage,
      now,
      projectId,
      threadId
    )
    return { ...workflow, entryChoice: choice, stage, updatedAt: now }
  }

  async beginDrafting(projectId: string, threadId: string): Promise<PrdWorkflowState> {
    const workflow = await this.ensureWorkflow(projectId, threadId)
    if (workflow.stage === 'drafting') return workflow
    if (workflow.stage !== 'brainstorming') {
      throw new PrdEngineError('invalid_transition', 'PRD workflow is not awaiting Brainstorm')
    }
    const result = await this.db.queryViaWorker(
      'SELECT finalized_brainstorm_version FROM brainstorm_workflow WHERE project_id=? AND thread_id=?',
      [projectId, threadId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read the Brainstorm workflow')
    const brainstorm = result.rows[0] as { finalized_brainstorm_version: number | null } | undefined
    if (!brainstorm?.finalized_brainstorm_version) {
      throw new PrdEngineError('invalid_transition', 'Finalize Brainstorm before starting the PRD')
    }
    const now = this.now()
    this.db.run(
      "UPDATE prd_workflow SET stage='drafting', updated_at=? WHERE project_id=? AND thread_id=?",
      now,
      projectId,
      threadId
    )
    return { ...workflow, stage: 'drafting', updatedAt: now }
  }

  async getWorkflowState(projectId: string, threadId: string): Promise<PrdWorkflowState | null> {
    // A thread that is gone has no PRD workflow, and a view that is still
    // hydrating it can only render a rejection as a broken thread. Reads answer
    // empty here; the mutations below keep `assertScope`, because writing PRD
    // state for a thread that is not there is a real error.
    if (!(await this.threadScopeExists(projectId, threadId))) return null
    const result = await this.db.queryViaWorker(
      'SELECT entry_choice, stage, active_prd_id, active_prd_version, finalized_prd_version, finalized_input_hash, updated_at FROM prd_workflow WHERE project_id=? AND thread_id=?',
      [projectId, threadId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read the PRD workflow')
    const raw = result.rows[0]
    if (!raw) return null
    const row = raw as unknown as {
      entry_choice: PrdEntryChoice | null
      stage: PrdWorkflowState['stage']
      active_prd_id: string | null
      active_prd_version: number | null
      finalized_prd_version: number | null
      finalized_input_hash: string | null
      updated_at: number
    }
    return {
      projectId,
      threadId,
      ...(row.entry_choice ? { entryChoice: row.entry_choice } : {}),
      stage: row.stage,
      ...(row.active_prd_id ? { activePrdId: row.active_prd_id } : {}),
      ...(row.active_prd_version ? { activePrdVersion: row.active_prd_version } : {}),
      ...(row.finalized_prd_version ? { finalizedPrdVersion: row.finalized_prd_version } : {}),
      ...(row.finalized_input_hash ? { finalizedInputHash: row.finalized_input_hash } : {}),
      updatedAt: row.updated_at
    }
  }

  async getActive(projectId: string, threadId: string): Promise<PrdDocument | null> {
    const workflow = await this.getWorkflowState(projectId, threadId)
    if (!workflow?.activePrdId || !workflow.activePrdVersion) return null
    return this.getVersion(projectId, threadId, workflow.activePrdId, workflow.activePrdVersion)
  }

  async getVersion(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number
  ): Promise<PrdDocument | null> {
    if (!(await this.threadScopeExists(projectId, threadId))) return null
    this.assertId('PRD', prdId)
    this.assertVersion(version)
    const result = await this.db.queryViaWorker(
      'SELECT data FROM prd_versions WHERE prd_id=? AND version=? AND project_id=? AND thread_id=?',
      [prdId, version, projectId, threadId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read the PRD version')
    const data = result.rows[0]?.['data']
    return typeof data === 'string' ? (JSON.parse(data) as PrdDocument) : null
  }

  async listVersions(projectId: string, threadId: string, prdId: string): Promise<PrdDocument[]> {
    if (!(await this.threadScopeExists(projectId, threadId))) return []
    this.assertId('PRD', prdId)
    const result = await this.db.queryViaWorker(
      'SELECT data FROM prd_versions WHERE prd_id=? AND project_id=? AND thread_id=? ORDER BY version',
      [prdId, projectId, threadId],
      0
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not list PRD versions')
    return result.rows.flatMap((row) => {
      const data = row['data']
      return typeof data === 'string' ? [JSON.parse(data) as PrdDocument] : []
    })
  }

  async createDraft(
    projectId: string,
    threadId: string,
    content: PrdContent,
    provenance: NewPrdProvenance
  ): Promise<PrdDocument> {
    const workflow = await this.ensureWorkflow(projectId, threadId)
    if (workflow.stage !== 'drafting' || workflow.activePrdId) {
      throw new PrdEngineError('invalid_transition', 'PRD workflow is not ready for a new draft')
    }
    const now = this.now()
    const generatedContent = parseGeneratedPrdContent(content)
    const document: PrdDocument = {
      schemaVersion: 1,
      id: this.newId('PRD'),
      projectId,
      threadId,
      version: 1,
      status: 'draft',
      content: structuredClone(generatedContent),
      generatedContent,
      annotations: [],
      provenance: { ...provenance, createdAt: now },
      createdAt: now,
      updatedAt: now
    }
    await this.writeVersion(document)
    this.setActive(document, 'drafting')
    return document
  }

  async saveDraft(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number,
    content: PrdContent
  ): Promise<PrdDocument> {
    const document = await this.requireMutable(projectId, threadId, prdId, version)
    const updated = {
      ...document,
      content: parseGeneratedPrdContent(content),
      updatedAt: this.now()
    }
    await this.writeVersion(updated)
    return updated
  }

  async createVersion(
    projectId: string,
    threadId: string,
    prdId: string,
    content: PrdContent,
    provenance: NewPrdProvenance
  ): Promise<PrdDocument> {
    // A version is a write: a thread that is gone must fail as a missing thread
    // rather than as a workflow that happens to be in the wrong stage.
    await this.assertScope(projectId, threadId)
    const workflow = await this.getWorkflowState(projectId, threadId)
    if (
      workflow?.stage !== 'drafting' ||
      workflow.activePrdId !== prdId ||
      !workflow.activePrdVersion
    ) {
      throw new PrdEngineError('invalid_transition', 'PRD workflow is not drafting')
    }
    const previous = await this.requireMutable(
      projectId,
      threadId,
      prdId,
      workflow.activePrdVersion
    )
    const now = this.now()
    await this.writeVersion({ ...previous, status: 'superseded', updatedAt: now }, false)
    const generatedContent = parseGeneratedPrdContent(content)
    const next: PrdDocument = {
      ...previous,
      version: previous.version + 1,
      status: 'draft',
      content: structuredClone(generatedContent),
      generatedContent,
      annotations: [],
      provenance: { ...provenance, parentVersion: previous.version, createdAt: now },
      createdAt: now,
      updatedAt: now,
      finalizedAt: undefined,
      finalizedInputHash: undefined
    }
    await this.writeVersion(next)
    this.setActive(next, 'drafting')
    return next
  }

  async addAnnotation(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number,
    input: AddPrdAnnotationInput
  ): Promise<PrdDocument> {
    const document = await this.requireMutable(projectId, threadId, prdId, version)
    if (!document.content.sections.some((section) => section.id === input.section)) {
      throw new PrdEngineError('invalid_transition', `PRD section ${input.section} is absent`)
    }
    const body = input.body.trim()
    if (!body) throw new PrdEngineError('invalid_transition', 'PRD annotation is empty')
    const now = this.now()
    const annotation: PrdAnnotation = {
      id: this.newId('annotation'),
      ...input,
      body,
      status: 'open',
      createdAt: now
    }
    const updated = {
      ...document,
      annotations: [...document.annotations, annotation],
      updatedAt: now
    }
    await this.writeVersion(updated)
    return updated
  }

  async resolveAnnotation(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number,
    annotationId: string
  ): Promise<PrdDocument> {
    const document = await this.requireMutable(projectId, threadId, prdId, version)
    const existing = document.annotations.find((annotation) => annotation.id === annotationId)
    if (!existing) throw new PrdEngineError('not_found', 'PRD annotation not found')
    if (existing.status === 'resolved') return document
    const now = this.now()
    const updated = {
      ...document,
      annotations: document.annotations.map((annotation) =>
        annotation.id === annotationId
          ? { ...annotation, status: 'resolved' as const, resolvedAt: now }
          : annotation
      ),
      updatedAt: now
    }
    await this.writeVersion(updated)
    return updated
  }

  async updateAnnotation(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number,
    annotationId: string,
    body: string
  ): Promise<PrdDocument> {
    const document = await this.requireMutable(projectId, threadId, prdId, version)
    if (!document.annotations.some((annotation) => annotation.id === annotationId)) {
      throw new PrdEngineError('not_found', 'PRD annotation not found')
    }
    const trimmed = body.trim()
    if (!trimmed) throw new PrdEngineError('invalid_transition', 'PRD annotation is empty')
    const updated = {
      ...document,
      annotations: document.annotations.map((annotation) =>
        annotation.id === annotationId ? { ...annotation, body: trimmed } : annotation
      ),
      updatedAt: this.now()
    }
    await this.writeVersion(updated)
    return updated
  }

  async finalize(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number
  ): Promise<PrdDocument> {
    const existing = await this.requireDocument(projectId, threadId, prdId, version)
    if (existing.status === 'finalized') return existing
    const document = await this.requireMutable(projectId, threadId, prdId, version)
    const finalizedInputHash = createHash('sha256')
      .update(JSON.stringify({ content: document.content, annotations: document.annotations }))
      .digest('hex')
    const now = this.now()
    const finalized: PrdDocument = {
      ...document,
      status: 'finalized',
      finalizedAt: now,
      finalizedInputHash,
      updatedAt: now
    }
    await this.writeVersion(finalized)
    this.db.run(
      "UPDATE prd_workflow SET stage='finalized', finalized_prd_version=?, finalized_input_hash=?, updated_at=? WHERE project_id=? AND thread_id=?",
      version,
      finalizedInputHash,
      now,
      projectId,
      threadId
    )
    return finalized
  }

  async markdownPath(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number
  ): Promise<string> {
    await this.assertScope(projectId, threadId)
    this.assertId('PRD', prdId)
    this.assertVersion(version)
    const featureSlug = await ensureFeatureSlug(this.db, projectId, threadId)
    return this.storage.resolveProjectSpecArtifact(
      projectId,
      featureSlug,
      join('versions', `${prdId}-v${version}-prd.md`),
      await requireLocalProject(this.db, projectId)
    )
  }

  private async requireMutable(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number
  ): Promise<PrdDocument> {
    await this.assertScope(projectId, threadId)
    const workflow = await this.getWorkflowState(projectId, threadId)
    if (
      workflow?.stage !== 'drafting' ||
      workflow.activePrdId !== prdId ||
      workflow.activePrdVersion !== version
    ) {
      throw new PrdEngineError('immutable', 'Only the active PRD draft is mutable')
    }
    const document = await this.requireDocument(projectId, threadId, prdId, version)
    if (document.status !== 'draft')
      throw new PrdEngineError('immutable', 'Finalized PRDs are immutable')
    return document
  }

  private async requireDocument(
    projectId: string,
    threadId: string,
    prdId: string,
    version: number
  ): Promise<PrdDocument> {
    await this.assertScope(projectId, threadId)
    const document = await this.getVersion(projectId, threadId, prdId, version)
    if (!document) throw new PrdEngineError('not_found', `PRD not found: ${prdId} v${version}`)
    return document
  }

  private async writeVersion(document: PrdDocument, updateCurrent = true): Promise<void> {
    this.db.run(
      'INSERT OR REPLACE INTO prd_versions(prd_id, version, project_id, thread_id, status, data, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)',
      document.id,
      document.version,
      document.projectId,
      document.threadId,
      document.status,
      JSON.stringify(document),
      document.createdAt,
      document.updatedAt
    )
    // The version now exists, so the thread owns a PRD and the view must read
    // it: the marker is what lets the card and the Studio control appear for a
    // PRD an agent created on a plain conversation.
    markThreadEngineeringEngaged(this.db, document.projectId, document.threadId)
    const featureSlug = await ensureFeatureSlug(this.db, document.projectId, document.threadId)
    const project = await requireLocalProject(this.db, document.projectId)
    const writes = [
      this.storage.writeProjectSpecRaw(
        document.projectId,
        featureSlug,
        join('versions', `${document.id}-v${document.version}-prd.md`),
        exportPrdMarkdown(document),
        project
      )
    ]
    if (updateCurrent) {
      writes.push(
        this.storage.writeProjectSpecRaw(
          document.projectId,
          featureSlug,
          'prd.md',
          exportPrdMarkdown(document),
          project
        )
      )
    }
    await Promise.all(writes)
  }

  private setActive(document: PrdDocument, stage: PrdWorkflowState['stage']): void {
    this.db.run(
      'UPDATE prd_workflow SET stage=?, active_prd_id=?, active_prd_version=?, updated_at=? WHERE project_id=? AND thread_id=?',
      stage,
      document.id,
      document.version,
      this.now(),
      document.projectId,
      document.threadId
    )
  }

  private newId(label: string): string {
    const id = this.idFactory()
    this.assertId(label, id)
    return id
  }

  private async assertScope(projectId: string, threadId: string): Promise<void> {
    this.assertId('project', projectId)
    this.assertId('thread', threadId)
    const row = await this.threadRow(threadId)
    // Distinguish a missing row (an optimistic create whose persistence has not
    // landed, or a deleted thread) from a genuine cross-project mismatch, so the
    // error names the real problem instead of blaming the project.
    if (!row) throw new PrdEngineError('not_found', `Thread not found: ${threadId}`)
    this.assertProject(projectId, threadId, row.project_id)
  }

  /**
   * Whether a read's thread still exists. Deleting a thread removes its PRD
   * state with it (the workflow and version rows cascade), and the renderer
   * hydrates Engineering state on turn boundaries, so a read that races the
   * deletion must answer "nothing" instead of throwing a not-found error at a
   * view that is only being torn down. A genuine cross-project call still
   * throws, because that is a caller bug rather than a vanished thread.
   */
  private async threadScopeExists(projectId: string, threadId: string): Promise<boolean> {
    this.assertId('project', projectId)
    this.assertId('thread', threadId)
    const row = await this.threadRow(threadId)
    if (!row) return false
    this.assertProject(projectId, threadId, row.project_id)
    return true
  }

  private async threadRow(threadId: string): Promise<{ project_id: string } | undefined> {
    const result = await this.db.queryViaWorker(
      'SELECT project_id FROM threads WHERE id=?',
      [threadId],
      1
    )
    if (!result.ok) throw new Error(result.error ?? 'Could not read the thread project')
    const raw = result.rows[0]
    if (!raw) return undefined
    const projectId = raw['project_id']
    return typeof projectId === 'string' ? { project_id: projectId } : undefined
  }

  private assertProject(projectId: string, threadId: string, ownerProjectId: string): void {
    if (ownerProjectId !== projectId) {
      throw new PrdEngineError(
        'not_found',
        `Thread ${threadId} does not belong to the requested project`
      )
    }
  }

  private assertId(label: string, value: string): void {
    if (!SAFE_ID.test(value)) throw new PrdEngineError('invalid_id', `Invalid ${label} ID`)
  }

  private assertVersion(version: number): void {
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new PrdEngineError('invalid_version', 'PRD version must be a positive integer')
    }
  }
}
