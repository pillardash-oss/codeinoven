<script lang="ts">
  import CioCheck from '@pdslng/cio-icon/CioCheck.svelte'
  import CioClose from '@pdslng/cio-icon/CioClose.svelte'
  import CioMessagePlus from '@pdslng/cio-icon/CioMessagePlus.svelte'
  import CioPlus from '@pdslng/cio-icon/CioPlus.svelte'
  import { compactViewport } from '$lib/compact-viewport.svelte'
  import { editorPreference } from '$lib/stores/editor-preference.svelte'
  import type {
    AuditAnnotation,
    AuditFindingSeverity,
    AuditReport,
    AuditSectionId
  } from '$shared/types'
  import { exportAuditReportMarkdown } from '$shared/audit/audit-markdown'
  import {
    auditEvidenceAttribution,
    auditEvidenceIssueDetail
  } from '$shared/audit/audit-evidence-status'
  import RichMarkdownEditor from '../shared/RichMarkdownEditor.svelte'
  import AnnotationIndicator from '../shared/AnnotationIndicator.svelte'
  import StatusPill from '../ui/StatusPill.svelte'
  import VoiceInputButton from '../speech/VoiceInputButton.svelte'
  import { speechController } from '../../speech/speech-controller.svelte'
  import ConfirmDialog from '../ui/ConfirmDialog.svelte'
  import EditableMarkdown from './EditableMarkdown.svelte'
  import StudioDocumentNavigation from './StudioDocumentNavigation.svelte'
  import StudioShell from './StudioShell.svelte'
  import type { StudioShellSection, StudioShellSectionBadge } from './StudioShell.svelte'
  import StudioSidebarFileActions from './StudioSidebarFileActions.svelte'
  import StudioVersionBar from './StudioVersionBar.svelte'
  import StudioPendingAnnotationPopover from './StudioPendingAnnotationPopover.svelte'
  import StudioAnnotationDetailPopover from './StudioAnnotationDetailPopover.svelte'
  import type { StudioDocumentHistory } from './studio-document-history.svelte'
  import {
    StudioAnnotationOverlay,
    clampPendingPosition,
    type PendingOverlayAnchor
  } from './studio-annotation-overlay.svelte'
  import { offsetsForQuote as offsetsForQuoteIn, offsetsForRange } from '$lib/selection-anchors'
  import { studioAnnotationChatSelection } from '$lib/annotation-chat'
  import { onDestroy, onMount, tick } from 'svelte'

  type CallbackResult = void | Promise<void>
  interface AnnotationAnchor {
    quote: string
    startLine?: number
    endLine?: number
    startOffset: number
    endOffset: number
  }

  interface Props {
    report: AuditReport
    versions: AuditReport[]
    history: StudioDocumentHistory<AuditReport>
    busy?: boolean
    error?: string
    brainstormAvailable?: boolean
    prdAvailable?: boolean
    /** Whether a specification exists for this thread. Without one the Spec tab
     *  is not offered at all, so it can never open onto a blank document. */
    specAvailable?: boolean
    assignmentAvailable?: boolean
    agentMessagesOpen?: boolean
    actionsAvailable?: boolean
    onBack: () => void
    onOpenBrainstorm?: () => void
    onOpenPrd?: () => void
    onOpenSpec: () => void
    onOpenAssignment?: () => void
    onToggleAgentMessages: () => void
    onSelectVersion: (version: number) => CallbackResult
    onSave: (report: AuditReport) => Promise<AuditReport | null>
    onAddAnnotation: (
      section: AuditSectionId,
      body: string,
      anchor?: AnnotationAnchor
    ) => Promise<AuditReport | null>
    onUpdateAnnotation: (annotationId: string, body: string) => Promise<AuditReport | null>
    onResolveAnnotation: (annotationId: string) => Promise<AuditReport | null>
    onExplainSelection?: (selection: string, documentContext: string) => void
    onQuickChatSelection?: (selection: string, documentContext: string) => void
    onReview: (report: AuditReport, notes: string) => Promise<boolean>
    onComplete: () => CallbackResult
    /** Whether the accepted report can still be pulled back into review. */
    retractAvailable?: boolean
    onRetract?: () => CallbackResult
    /** The rework draft belongs to the report, not to this mount: leaving the
     *  studio and coming back must not drop a half-written review. The owner of
     *  the report state keeps both, so they outlive every mount. */
    reviewOpen?: boolean
    reviewNotes?: string
    onOpenInEditor?: (report: AuditReport) => CallbackResult
    onRevealInAppFile?: (report: AuditReport) => CallbackResult
  }

  let {
    report,
    versions,
    history,
    busy = false,
    error,
    brainstormAvailable = false,
    prdAvailable = false,
    specAvailable = false,
    assignmentAvailable = false,
    agentMessagesOpen = false,
    actionsAvailable = true,
    onBack,
    onOpenBrainstorm,
    onOpenPrd,
    onOpenSpec,
    onOpenAssignment,
    onToggleAgentMessages,
    onSelectVersion,
    onSave,
    onAddAnnotation,
    onUpdateAnnotation,
    onResolveAnnotation,
    onExplainSelection,
    onQuickChatSelection,
    onReview,
    onComplete,
    retractAvailable = false,
    onRetract,
    reviewOpen = $bindable(false),
    reviewNotes = $bindable(''),
    onOpenInEditor,
    onRevealInAppFile
  }: Props = $props()
  /** The audit document's navigable sections: the four annotatable report
   *  sections plus the verification evidence block, which is where unvalidated
   *  verification facts live and therefore needs its own badge and anchor. */
  type AuditStudioSectionId = AuditSectionId | 'verification'
  const NOT_VALIDATED_BADGE = 'Not Validated'
  const NOT_VALIDATED_HINT =
    'Some facts here could not be matched to executed evidence in the auditor transcript'
  // svelte-ignore state_referenced_locally
  let draft = $state<AuditReport>(history.attach($state.snapshot(report)))
  // svelte-ignore state_referenced_locally
  let dirty = $state(history.dirty)
  let preferredName = $derived(editorPreference.preferredInfo?.name ?? 'System Default')
  let reviewSubmitting = $state(false)
  /** Accepting a report is what consumes it, so a single unconfirmed click must
   *  never be enough to take it away from review. */
  let completeConfirmOpen = $state(false)
  let annotationBody = $state('')
  const overlay = new StudioAnnotationOverlay<AuditAnnotation>('audit-annotation-anchor')
  const pendingAnnotation = $derived(overlay.pending)
  let reviewNotesEditor = $state<RichMarkdownEditor>()
  /**
   * A dictation is delivered to whichever field carries its target id, so the id
   * has to outlive the component that draws the field. A per-mount id made the
   * field unrecognisable the moment the view was left and reopened, and the
   * transcript had nowhere to land. Name the field by the report it belongs to,
   * and an annotation body also by the passage it was captured from.
   */
  const pendingSpeechTargetId = $derived(
    `audit-annotation-${report.id}-${report.version}-${overlay.pending?.startOffset ?? -1}-${overlay.pending?.endOffset ?? -1}`
  )
  const reviewSpeechTargetId = $derived(`audit-review-${report.id}-${report.version}`)
  const speechScope = $derived({
    kind: 'project',
    projectId: report.projectId,
    threadId: report.threadId
  } as const)

  function reviewSpeechTarget() {
    return reviewNotesEditor?.speechEditorTarget(reviewSpeechTargetId) ?? null
  }
  const editingAnnotation = $derived(overlay.editing)
  const annotationEditMode = $derived(overlay.editMode)
  const editingAnnotationPosition = $derived(overlay.editingPosition)
  const annotationMarkers = $derived(overlay.markers)
  let severityEditingId = $state<string | null>(null)
  let selectedSection = $state<AuditStudioSectionId>('executive_summary')
  /** Narrow layout only: the section rail is a bottom drawer instead of a column. */
  let sectionsOpen = $state(false)
  let documentScroller = $state<HTMLElement | null>(null)
  let syncedReportUpdatedAt = $state(0)
  // svelte-ignore state_referenced_locally
  let syncedReportKey = $state(`${report.id}:${report.version}`)
  let markerResizeObserver: ResizeObserver | null = null

  const findingSeverities: AuditFindingSeverity[] = ['critical', 'high', 'medium', 'low', 'info']
  const auditSections: Array<{ id: AuditSectionId; label: string }> = [
    { id: 'executive_summary', label: 'Executive summary' },
    { id: 'findings', label: 'Findings' },
    { id: 'resolution_recommendation', label: 'Resolution' },
    { id: 'conclusion', label: 'Conclusion' }
  ]

  const auditMarkdownHeadings: Record<AuditSectionId, string> = {
    executive_summary: 'Executive Summary',
    findings: 'Findings',
    resolution_recommendation: 'Resolution & Recommendation',
    conclusion: 'Conclusion'
  }
  const latestVersion = $derived(
    Math.max(draft.version, ...versions.map((version) => version.version))
  )
  const isLatestVersion = $derived(draft.version === latestVersion)
  const reviewStarted = $derived(draft.annotations.length > 0 || reviewOpen)
  const workflowActionsVisible = $derived(actionsAvailable && isLatestVersion)
  /** The auditor's own verdict decides which way out is the expected one: a
   *  report that asks for rework leads with Rework, and only a passing report
   *  leads with Complete. The inverse button stays available, just quieter.
   *  Once the rework notes field is open, its own submit button is the one
   *  action that matters, so the toolbar button drops its emphasis. */
  const reworkLeads = $derived(draft.outcome === 'rework_required' && !reviewOpen)
  const PRIMARY_ACTION_CLASS =
    'bg-primary px-3 py-1.5 text-xs font-semibold text-on-primary disabled:opacity-50'
  const SECONDARY_ACTION_CLASS =
    'border border-border bg-elevated px-3 py-1.5 text-xs font-semibold text-foreground hover:bg-overlay disabled:opacity-50'

  // Sidebar headings are a projection of the fixed audit sections with open annotation counts.
  const auditEvidence = $derived(auditEvidenceAttribution(draft))
  const shellSections = $derived<StudioShellSection<AuditStudioSectionId>[]>([
    ...auditSections.map((section) => {
      const badges: StudioShellSectionBadge[] = []
      const commentCount = annotations(section.id).length
      if (commentCount) badges.push({ count: commentCount, tone: 'info', label: 'annotations' })
      if (section.id === 'findings') {
        if (draft.content.findings.length) {
          badges.push({ count: draft.content.findings.length, tone: 'danger', label: 'findings' })
        }
        if (auditEvidence.findings) {
          badges.push({ text: NOT_VALIDATED_BADGE, tone: 'warning', label: 'not validated' })
        }
      }
      return { id: section.id, title: section.label, badges }
    }),
    // Verification evidence is a real report block (checks, utilities,
    // limitations) but not one of the annotatable sections; it gets its own
    // nav entry so an unvalidated fact is visible and reachable.
    ...(draft.content.verification !== undefined || (draft.content.auditedFiles?.length ?? 0) > 0
      ? [
          {
            id: 'verification' as const,
            title: 'Verification evidence',
            badges: auditEvidence.verification
              ? [{ text: NOT_VALIDATED_BADGE, tone: 'warning' as const, label: 'not validated' }]
              : []
          }
        ]
      : [])
  ])
  const statusLabel = $derived(
    draft.outcome === 'passed'
      ? 'Passed'
      : draft.outcome === 'rework_required'
        ? 'Rework required'
        : undefined
  )
  const statusClass = $derived(
    draft.outcome === 'passed' ? 'bg-success/10 text-success' : 'bg-warning/10 text-warning'
  )

  /** Rework with nothing attached is not a review: the primary agent would be
   *  sent to fix nothing. Notes or at least one open annotation are required. */
  const reviewHasContent = $derived(
    reviewNotes.trim().length > 0 ||
      draft.annotations.some((annotation) => annotation.status === 'open')
  )

  async function submitReview(): Promise<void> {
    if (reviewSubmitting || busy || !workflowActionsVisible) return
    if (!reviewHasContent) return
    reviewSubmitting = true
    try {
      if (await onReview($state.snapshot(draft), reviewNotes)) {
        speechController.observeSent(reviewSpeechTargetId, reviewNotes)
        reviewNotes = ''
        reviewOpen = false
      }
    } finally {
      reviewSubmitting = false
    }
  }

  $effect(() => {
    const reportKey = `${report.id}:${report.version}`
    if (reportKey !== syncedReportKey) {
      syncedReportKey = reportKey
      syncedReportUpdatedAt = report.updatedAt
      draft = history.attach($state.snapshot(report))
      dirty = history.dirty
      return
    }
    if (report.updatedAt === syncedReportUpdatedAt) return
    syncedReportUpdatedAt = report.updatedAt
    if (!dirty) {
      history.markSaved($state.snapshot(report))
      draft = $state.snapshot(report)
      dirty = history.dirty
    }
  })

  $effect(() => {
    draft.annotations
      .map((annotation) => `${annotation.id}:${annotation.status}:${annotation.body}`)
      .join('|')
    void refreshAnnotationMarkers()
  })

  function changed(): void {
    draft.updatedAt = Date.now()
    history.record($state.snapshot(draft))
    dirty = history.dirty
  }

  function applyReport(updated: AuditReport): void {
    history.markSaved($state.snapshot(updated))
    draft = $state.snapshot(updated)
    syncedReportUpdatedAt = updated.updatedAt
    dirty = false
  }

  function undoEdit(): void {
    const previous = history.undo($state.snapshot(draft))
    if (!previous) return
    draft = previous
    dirty = history.dirty
    closePendingAnnotation()
    closeAnnotation()
    severityEditingId = null
    void refreshAnnotationMarkers()
  }

  function redoEdit(): void {
    const next = history.redo($state.snapshot(draft))
    if (!next) return
    draft = next
    dirty = history.dirty
    closePendingAnnotation()
    closeAnnotation()
    severityEditingId = null
    void refreshAnnotationMarkers()
  }

  async function save(): Promise<AuditReport | null> {
    const saved = await onSave($state.snapshot(draft))
    if (saved) applyReport(saved)
    return saved
  }

  function annotations(section: AuditSectionId): AuditAnnotation[] {
    return draft.annotations.filter(
      (annotation) => annotation.section === section && annotation.status === 'open'
    )
  }

  function checkIssuesFor(checkId: string): readonly string[] {
    return auditEvidence.checkIssues.get(checkId) ?? []
  }

  function utilityIssuesFor(utilityName: string): readonly string[] {
    return auditEvidence.utilityIssues.get(utilityName) ?? []
  }

  function findingNumber(findingId: string): number {
    const index = draft.content.findings.findIndex((finding) => finding.id === findingId)
    return index < 0 ? 0 : index + 1
  }

  function addFinding(): void {
    draft.content.findings.push({
      id: crypto.randomUUID(),
      title: 'New finding',
      severity: 'medium',
      description: 'Describe the finding.',
      evidence: 'Add concrete evidence.'
    })
    changed()
  }

  // Verification checks cite findings by id. Removing a finding must also drop
  // its references, otherwise the report carries dangling citations that no
  // editor in this surface can repair.
  function removeFinding(index: number): void {
    const [removed] = draft.content.findings.splice(index, 1)
    if (removed && draft.content.verification) {
      for (const check of draft.content.verification.checks) {
        if (!check.findingIds.includes(removed.id)) continue
        check.findingIds = check.findingIds.filter((findingId) => findingId !== removed.id)
      }
    }
    changed()
  }

  async function scrollToFinding(findingId: string): Promise<void> {
    selectedSection = 'findings'
    await tick()
    document.getElementById(`audit-finding-${findingId}`)?.scrollIntoView({
      behavior: 'smooth',
      block: 'center'
    })
  }

  function occurrenceIndexes(source: string, quote: string): number[] {
    if (!quote) return []
    const indexes: number[] = []
    let offset = 0
    while (offset <= source.length - quote.length) {
      const index = source.indexOf(quote, offset)
      if (index < 0) break
      indexes.push(index)
      offset = index + Math.max(quote.length, 1)
    }
    return indexes
  }

  function selectionOccurrence(sectionElement: HTMLElement, range: Range, quote: string): number {
    const prefix = document.createRange()
    prefix.selectNodeContents(sectionElement)
    try {
      prefix.setEnd(range.startContainer, range.startOffset)
    } catch {
      return 0
    }
    return occurrenceIndexes(prefix.toString(), quote).length
  }

  function offsetsForQuote(
    section: AuditSectionId,
    quote: string
  ): {
    startOffset: number
    endOffset: number
  } {
    const sectionElement = document.querySelector<HTMLElement>(`[data-audit-section="${section}"]`)
    return offsetsForQuoteIn(sectionElement, quote)
  }

  function markdownLineForQuote(
    quote: string,
    section: AuditSectionId,
    occurrence = 0
  ): { startLine: number; endLine: number } {
    const markdown = exportAuditReportMarkdown(draft)
    const heading = `## ${auditMarkdownHeadings[section]}`
    const sectionStart = markdown.indexOf(heading)
    if (sectionStart < 0) return { startLine: 1, endLine: 1 }
    const nextHeading = markdown.indexOf('\n## ', sectionStart + heading.length)
    const sectionEnd = nextHeading < 0 ? markdown.length : nextHeading
    const sectionMarkdown = markdown.slice(sectionStart, sectionEnd)
    const escapedQuote = JSON.stringify(quote).slice(1, -1)
    for (const variant of [...new Set([quote, escapedQuote])]) {
      const match = occurrenceIndexes(sectionMarkdown, variant)[occurrence]
      if (match === undefined) continue
      const absoluteIndex = sectionStart + match
      const startLine = markdown.slice(0, absoluteIndex).split('\n').length
      return { startLine, endLine: startLine + variant.split('\n').length - 1 }
    }
    const sectionLine = markdown.slice(0, sectionStart).split('\n').length
    return { startLine: sectionLine, endLine: sectionLine }
  }

  /**
   * The passage a selection in the document names, as a pending annotation.
   *
   * Kept apart from `captureDocumentSelection` because it is also what follows
   * the selection afterwards: the overlay re-runs it while the popover is open,
   * so a selection extended with shift and the arrow keys keeps its quote, its
   * offsets and its position in step with the highlighted text.
   */
  function pendingAnchorFromSelection(): PendingOverlayAnchor | null {
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
    const range = selection.getRangeAt(0)
    const commonNode =
      range.commonAncestorContainer instanceof Element
        ? range.commonAncestorContainer
        : range.commonAncestorContainer.parentElement
    const sectionElement = commonNode?.closest<HTMLElement>('[data-audit-section]')
    const section = sectionElement?.dataset.auditSection as AuditSectionId | undefined
    const quote = selection.toString().trim()
    if (!sectionElement || !section || !quote) return null
    const rect = range.getBoundingClientRect()
    selectedSection = section
    return {
      section,
      quote,
      ...markdownLineForQuote(quote, section, selectionOccurrence(sectionElement, range, quote)),
      ...offsetsForRange(sectionElement, range),
      ...clampPendingPosition(rect),
      sectionLevel: false
    }
  }

  function captureDocumentSelection(): void {
    if (!workflowActionsVisible && (!onExplainSelection || !onQuickChatSelection)) return
    const anchor = pendingAnchorFromSelection()
    if (!anchor) return
    overlay.beginPending(anchor, pendingAnchorFromSelection)
    annotationBody = ''
  }

  function openSectionAnnotation(section: AuditSectionId, title: string, event: MouseEvent): void {
    if (!workflowActionsVisible) return
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed) return
    const rect =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget.getBoundingClientRect()
        : { left: event.clientX, bottom: event.clientY }
    selectedSection = section
    overlay.beginPending({
      section,
      quote: title,
      ...markdownLineForQuote(title, section),
      ...offsetsForQuote(section, title),
      ...clampPendingPosition(rect),
      sectionLevel: true
    })
    annotationBody = ''
  }

  async function submitAnnotation(): Promise<void> {
    const anchor = pendingAnnotation
    const body = annotationBody.trim()
    if (!anchor || !body) return
    if (dirty && !(await save())) return
    const updated = await onAddAnnotation(anchor.section as AuditSectionId, body, {
      quote: anchor.quote,
      startLine: anchor.startLine ?? 0,
      endLine: anchor.endLine ?? 0,
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset
    })
    if (!updated) return
    speechController.observeSent(pendingSpeechTargetId, body)
    applyReport(updated)
    closePendingAnnotation()
    const added = [...updated.annotations]
      .reverse()
      .find(
        (annotation) =>
          annotation.section === anchor.section &&
          annotation.body === body &&
          annotation.quote === anchor.quote
      )
    if (added) await openAnnotation(added)
  }

  function closePendingAnnotation(): void {
    overlay.closePending()
    window.getSelection()?.removeAllRanges()
    annotationBody = ''
  }

  function openSelectionChat(mode: 'explain' | 'quick'): void {
    const selection = pendingAnnotation
    if (!selection || selection.sectionLevel) return
    const documentContext = exportAuditReportMarkdown(draft)
    if (mode === 'explain') onExplainSelection?.(selection.quote, documentContext)
    else onQuickChatSelection?.(selection.quote, documentContext)
    closePendingAnnotation()
  }

  /**
   * Ask about an annotation that is already attached to the report.
   *
   * The pending popover asks about a passage before it becomes an annotation; this
   * asks about one that exists, so the descriptor carries both the anchored passage
   * and the note, and the report itself rides along as context.
   */
  function openAnnotationDetailChat(mode: 'explain' | 'quick'): void {
    const annotation = editingAnnotation
    if (!annotation) return
    const selection = studioAnnotationChatSelection(annotation)
    const documentContext = exportAuditReportMarkdown(draft)
    if (mode === 'explain') onExplainSelection?.(selection, documentContext)
    else onQuickChatSelection?.(selection, documentContext)
    closeAnnotation()
  }

  function sectionElementFor(annotation: AuditAnnotation): HTMLElement | null {
    return document.querySelector<HTMLElement>(
      `[data-audit-section="${CSS.escape(annotation.section)}"]`
    )
  }

  async function refreshAnnotationMarkers(): Promise<void> {
    await overlay.refreshMarkers(draft.annotations, {
      scroller: documentScroller,
      sectionFor: sectionElementFor
    })
  }

  async function openAnnotation(annotation: AuditAnnotation): Promise<void> {
    selectedSection = annotation.section
    await overlay.openAnnotation(annotation, {
      scroller: documentScroller,
      sectionElement: sectionElementFor(annotation),
      markerAttribute: 'data-audit-annotation-marker',
      annotations: draft.annotations,
      sectionFor: sectionElementFor
    })
  }

  function closeAnnotation(): void {
    overlay.closeEditing()
  }

  async function saveAnnotationEdit(): Promise<void> {
    const annotation = overlay.editing
    const body = overlay.editingBody.trim()
    if (!annotation || !body) return
    const updated = await onUpdateAnnotation(annotation.id, body)
    if (!updated) return
    speechController.observeSent(`audit-annotation-edit-${annotation.id}`, body)
    applyReport(updated)
    overlay.editing =
      updated.annotations.find((candidate) => candidate.id === annotation.id) ?? null
    overlay.editingBody = overlay.editing?.body ?? ''
    overlay.editMode = false
  }

  async function resolveAnnotation(annotationId: string): Promise<void> {
    const updated = await onResolveAnnotation(annotationId)
    if (updated) applyReport(updated)
    overlay.closeEditing()
  }

  onMount(() => {
    if (!documentScroller) return
    markerResizeObserver = new ResizeObserver(() => void refreshAnnotationMarkers())
    markerResizeObserver.observe(documentScroller)
  })

  onDestroy(() => {
    markerResizeObserver?.disconnect()
    overlay.clearHighlight()
  })

  function severityClass(severity: AuditFindingSeverity): string {
    if (severity === 'critical') return 'bg-danger/10 text-danger'
    if (severity === 'high') return 'bg-warning/15 text-warning'
    if (severity === 'medium') return 'bg-accent/15 text-accent'
    if (severity === 'low') return 'bg-info/10 text-info'
    return 'bg-raised text-muted'
  }

  function severityDotClass(severity: AuditFindingSeverity): string {
    if (severity === 'critical') return 'bg-danger'
    if (severity === 'high') return 'bg-warning'
    if (severity === 'medium') return 'bg-accent'
    if (severity === 'low') return 'bg-info'
    return 'bg-dimmed'
  }

  function severityTextClass(severity: AuditFindingSeverity): string {
    if (severity === 'critical') return 'text-danger'
    if (severity === 'high') return 'text-warning'
    if (severity === 'medium') return 'text-accent'
    if (severity === 'low') return 'text-info'
    return 'text-muted'
  }
</script>

<StudioShell
  ariaLabel="Audit studio"
  scrollerLabel="Audit report"
  sidebarTitle="Audit report"
  sidebarLabel="Audit sections"
  sectionAnchorPrefix="audit-section"
  sections={shellSections}
  bind:selectedSection
  bind:sectionsOpen
  bind:scroller={documentScroller}
  openAnnotationCount={draft.annotations.filter((annotation) => annotation.status === 'open')
    .length}
  annotationsTitle="Section annotations"
  annotationsEmptyLabel="Select text or click a section heading to annotate."
  sectionAnnotations={(section) => (section === 'verification' ? [] : annotations(section))}
  onOpenAnnotation={(annotation) => void openAnnotation(annotation)}
  {error}
  onScrollerMouseUp={captureDocumentSelection}
>
  {#snippet navigation()}
    <StudioDocumentNavigation
      active="audit"
      {brainstormAvailable}
      {prdAvailable}
      {specAvailable}
      {assignmentAvailable}
      auditAvailable
      {agentMessagesOpen}
      {onBack}
      {onToggleAgentMessages}
      {sectionsOpen}
      sectionsLabel="audit sections"
      onToggleSections={() => (sectionsOpen = !sectionsOpen)}
      {onOpenBrainstorm}
      {onOpenPrd}
      {onOpenSpec}
      {onOpenAssignment}
    />
  {/snippet}

  {#snippet center()}
    <StudioVersionBar
      versions={[...versions]
        .sort((left, right) => right.version - left.version)
        .map((version) => ({ version: version.version }))}
      currentVersion={draft.version}
      updatedAt={draft.updatedAt}
      {statusLabel}
      {statusClass}
      {dirty}
      canUndo={history.canUndo}
      canRedo={history.canRedo}
      canSave={workflowActionsVisible}
      {busy}
      savePending={false}
      versionMenuTitle="Choose an audit report version"
      versionItemTitle={(version) => `Open audit report version ${version}`}
      onSelectVersion={(version) => void onSelectVersion(version)}
      onUndo={undoEdit}
      onRedo={redoEdit}
      onSave={() => void save()}
    />
  {/snippet}

  {#snippet actions()}
    {#if workflowActionsVisible}
      <button
        class={reworkLeads ? PRIMARY_ACTION_CLASS : SECONDARY_ACTION_CLASS}
        disabled={busy || reviewSubmitting}
        title="Write rework notes for the primary agent"
        onclick={() => (reviewOpen = true)}
      >
        Rework
      </button>
      {#if !reviewStarted}
        <button
          class="flex items-center gap-1.5 {reworkLeads
            ? SECONDARY_ACTION_CLASS
            : PRIMARY_ACTION_CLASS}"
          disabled={busy}
          title="Accept this audit report and complete the audit"
          onclick={() => (completeConfirmOpen = true)}
        >
          Complete <CioCheck size={13} />
        </button>
      {/if}
    {:else if retractAvailable && onRetract}
      <span class="hidden text-[0.6875rem] text-muted sm:inline">Report accepted</span>
      <button
        class={SECONDARY_ACTION_CLASS}
        disabled={busy}
        title="Retract the accepted audit and put this report back under review"
        onclick={onRetract}
      >
        Retract audit
      </button>
    {/if}
  {/snippet}

  {#snippet headerExtra()}
    {#if reviewOpen && workflowActionsVisible}
      <div class="flex flex-col gap-2 border-t px-3 py-2.5 md:flex-row md:items-end md:px-4">
        <label class="min-w-0 flex-1 text-[0.6875rem] font-medium text-muted">
          Additional instructions for the primary agent
          <RichMarkdownEditor
            bind:this={reviewNotesEditor}
            class="mt-1 min-h-14 w-full border border-border bg-elevated px-3 py-2 text-xs"
            bind:value={reviewNotes}
            placeholder="Optional rework instructions"
            ariaLabel="Audit rework instructions"
            onSubmit={() => void submitReview()}
          />
        </label>
        <button
          class="px-3 py-2 text-xs text-muted"
          disabled={reviewSubmitting}
          title="Discard rework notes"
          onclick={() => {
            reviewNotes = ''
            reviewOpen = false
          }}
        >
          Cancel
        </button>
        <VoiceInputButton
          targetId={reviewSpeechTargetId}
          getTarget={reviewSpeechTarget}
          scope={speechScope}
          disabled={busy || reviewSubmitting}
        />
        <button
          class="bg-primary px-3 py-2 text-xs font-semibold text-on-primary disabled:opacity-50"
          disabled={busy || reviewSubmitting || !reviewHasContent}
          title={reviewHasContent
            ? 'Send review notes to the primary agent'
            : 'Write a note or leave an annotation to send this back for rework'}
          onclick={() => void submitReview()}
        >
          {reviewSubmitting ? 'Submitting…' : 'Rework'}
        </button>
      </div>
    {/if}
  {/snippet}

  {#snippet sidebarExtra()}
    <div class="border-t p-2">
      {#each findingSeverities as severity (severity)}
        {@const severityFindings = draft.content.findings.filter(
          (finding) => finding.severity === severity
        )}
        {#if severityFindings.length}
          <div class="py-0.5">
            <div
              class="flex items-center gap-1.5 px-2 py-1 text-[0.625rem] font-semibold capitalize"
            >
              <span class="h-1.5 w-1.5 {severityDotClass(severity)}"></span>
              <span class={severityTextClass(severity)}>{severity}</span>
              <span class="ml-auto text-dimmed">{severityFindings.length}</span>
            </div>
            {#each severityFindings as finding (finding.id)}
              <button
                class="flex w-full items-baseline gap-1.5 px-2 py-1 text-left text-[0.625rem] text-muted hover:bg-elevated hover:text-foreground"
                title={finding.title}
                onclick={() => void scrollToFinding(finding.id)}
              >
                <span class="shrink-0 tabular-nums text-dimmed">{findingNumber(finding.id)}.</span>
                <span class="min-w-0 truncate">{finding.title}</span>
              </button>
            {/each}
          </div>
        {/if}
      {/each}
    </div>
  {/snippet}

  {#snippet sidebarFooter()}
    <StudioSidebarFileActions
      viewTitle="Reveal this audit report as Markdown in the file tree"
      openTitle={`Open this audit report as Markdown in ${preferredName}`}
      {busy}
      onReveal={onRevealInAppFile ? () => onRevealInAppFile(draft) : undefined}
      onOpen={onOpenInEditor ? () => onOpenInEditor(draft) : undefined}
    />
  {/snippet}

  {#snippet markers()}
    {#each annotationMarkers as marker, index (marker.annotation.id)}
      <AnnotationIndicator
        id={marker.annotation.id}
        surface={`audit:${draft.id}`}
        left={compactViewport.matches
          ? 'auto'
          : `${Math.min(marker.x, (documentScroller?.scrollWidth ?? marker.x + 32) - 32)}px`}
        top={`${marker.y}px`}
        number={index + 1}
        hasComment={Boolean(marker.annotation.body)}
        active={editingAnnotation?.id === marker.annotation.id}
        title={`Open annotation: ${marker.annotation.body}`}
        class="z-10"
        attach={(node) => {
          node.setAttribute('data-audit-annotation-marker', marker.annotation.id)
        }}
        onOpen={() => void openAnnotation(marker.annotation)}
      />
    {/each}
  {/snippet}

  <article class="space-y-12 px-6 py-6 text-sm leading-7 md:px-14 md:py-8">
    {#if draft.evidenceValidation === 'partial'}
      <div
        class="border border-warning/40 bg-warning/10 p-4"
        role="alert"
        aria-label="Evidence partially validated"
      >
        <p class="text-xs font-semibold text-warning">Report generated, evidence incomplete</p>
        <p class="mt-1 text-xs leading-relaxed text-muted">
          Some verification facts in this report could not be matched to executed commands in the
          auditor transcript, or the auditor changed the project while it was auditing. Read the
          report with that in mind, ask the auditor to validate its facts, or change the auditor
          model.
        </p>
        {#if draft.evidenceIssues?.length}
          <ul class="mt-2 list-disc space-y-1 pl-5 text-xs leading-relaxed text-muted">
            {#each draft.evidenceIssues as issue (issue)}
              <li>{issue}</li>
            {/each}
          </ul>
        {/if}
      </div>
    {/if}
    {@render textSection('executive_summary', 'Executive summary', 'executiveSummary')}

    <section id="audit-section-findings" data-audit-section="findings" class="scroll-mt-5">
      {@render sectionHeading('findings', 'Findings', auditEvidence.findings)}
      <ol class="mt-3 divide-y divide-border">
        {#each draft.content.findings as finding, index (finding.id)}
          <li
            id={`audit-finding-${finding.id}`}
            class="scroll-mt-20 space-y-3 py-5 first:pt-2 last:pb-2"
          >
            <div class="flex items-start gap-2">
              <span class="mt-0.5 text-xs font-semibold tabular-nums text-dimmed">
                {index + 1}.
              </span>
              <EditableMarkdown
                text={finding.title}
                readOnly={!workflowActionsVisible}
                class="min-w-0 flex-1 px-1 text-base font-semibold outline-none focus:bg-surface"
                ariaLabel={`Finding ${index + 1} title`}
                onChange={(value) => {
                  finding.title = value
                  changed()
                }}
              />
              {#if auditEvidence.findingIds.has(finding.id)}
                <StatusPill
                  tone="warning"
                  title="The verification check backing this finding could not be matched to executed evidence"
                >
                  Not Validated
                </StatusPill>
              {/if}
              {#if workflowActionsVisible && severityEditingId === finding.id}
                <select
                  class="border border-border bg-elevated px-2 py-1 text-xs"
                  bind:value={finding.severity}
                  onchange={() => {
                    changed()
                    severityEditingId = null
                  }}
                  onblur={() => (severityEditingId = null)}
                  aria-label={`Finding ${index + 1} severity`}
                >
                  {#each findingSeverities as severity (severity)}
                    <option value={severity}>{severity}</option>
                  {/each}
                </select>
              {:else if workflowActionsVisible}
                <button
                  class="px-2 py-1 text-xs font-medium capitalize hover:opacity-80 {severityClass(
                    finding.severity
                  )}"
                  title={`Edit finding severity: ${finding.severity}`}
                  onclick={() => (severityEditingId = finding.id)}
                >
                  {finding.severity}
                </button>
              {:else}
                <!-- Read-only views (older versions, review-complete reports) still show the
                        severity badge; only the edit affordance is gated on workflow actions. -->
                <span
                  class="px-2 py-1 text-xs font-medium capitalize {severityClass(finding.severity)}"
                  title={`Finding severity: ${finding.severity}`}
                >
                  {finding.severity}
                </span>
              {/if}
              {#if workflowActionsVisible}
                <button
                  class="p-1 text-muted hover:bg-danger/10 hover:text-danger"
                  title={`Remove finding ${index + 1}`}
                  aria-label={`Remove finding ${index + 1}`}
                  onclick={() => removeFinding(index)}
                >
                  <CioClose size={13} />
                </button>
              {/if}
            </div>
            <EditableMarkdown
              text={finding.description}
              readOnly={!workflowActionsVisible}
              class="audit-markdown w-full whitespace-pre-wrap px-2 py-1 text-muted outline-none focus:bg-surface focus:text-foreground"
              ariaLabel={`Finding ${index + 1} description`}
              onChange={(value) => {
                finding.description = value
                changed()
              }}
            />
            <div class="mt-4 border-l-2 border-border pl-4">
              <p class="mb-1 text-xs font-semibold uppercase tracking-wide text-dimmed">Evidence</p>
              <EditableMarkdown
                text={finding.evidence}
                readOnly={!workflowActionsVisible}
                class="audit-markdown whitespace-pre-wrap px-2 py-1 text-muted outline-none focus:bg-surface focus:text-foreground"
                ariaLabel={`Finding ${index + 1} evidence`}
                onChange={(value) => {
                  finding.evidence = value
                  changed()
                }}
              />
            </div>
          </li>
        {/each}
      </ol>
      {#if workflowActionsVisible}
        <div class="mt-3">
          <button
            class="flex items-center gap-1 border border-border bg-elevated px-3 py-2 text-xs"
            onclick={addFinding}
          >
            <CioPlus size={13} /> Add finding
          </button>
        </div>
      {/if}
      {@render AnnotationBubbles({
        annotations: annotations('findings'),
        onOpen: openAnnotation
      })}
    </section>

    {#if draft.content.auditedFiles?.length || draft.content.verification}
      <section
        id="audit-section-verification"
        class="scroll-mt-5"
        aria-labelledby="audit-verification-heading"
      >
        <h2
          id="audit-verification-heading"
          class="flex items-center gap-2 text-xl font-semibold tracking-tight"
        >
          Verification evidence
          {#if auditEvidence.verification}
            {@render notValidatedBadge()}
          {/if}
        </h2>

        {#if draft.content.auditedFiles?.length}
          <div class="mt-4">
            <h3 class="text-xs font-semibold uppercase tracking-wide text-dimmed">Audited files</h3>
            <ul class="mt-2 divide-y divide-border border-y">
              {#each draft.content.auditedFiles as file (file.path)}
                <li class="grid gap-1 py-2.5 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                  <code class="break-all text-xs text-foreground">{file.path}</code>
                  <span class="text-xs leading-5 text-muted">{file.reason}</span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}

        {#if draft.content.verification}
          <div class="mt-5 space-y-5">
            <div class="grid gap-1 text-xs md:grid-cols-[8rem_minmax(0,1fr)]">
              <span class="font-semibold text-dimmed">Repository state</span>
              <code class="break-all text-foreground">
                {draft.content.verification.repositoryRevision}
              </code>
              <span class="font-semibold text-dimmed">Audit scope</span>
              <span class="text-muted">{draft.content.verification.scope}</span>
            </div>

            <div>
              <h3 class="text-xs font-semibold uppercase tracking-wide text-dimmed">
                Scoped checks
              </h3>
              <div class="mt-2 divide-y divide-border border-y">
                {#each draft.content.verification.checks as check (check.id)}
                  <div class="space-y-1.5 py-3">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="text-xs font-semibold capitalize text-foreground">
                        {check.kind}
                      </span>
                      <span
                        class="border border-border bg-raised px-1.5 py-0.5 text-[0.625rem] font-semibold uppercase tracking-wide text-muted"
                      >
                        {check.status.replace('_', ' ')}
                      </span>
                      {#if checkIssuesFor(check.id).length}
                        <StatusPill tone="warning" title={NOT_VALIDATED_HINT}>
                          Not Validated
                        </StatusPill>
                      {/if}
                      {#if check.exitCode !== undefined}
                        <span class="text-[0.625rem] tabular-nums text-dimmed">
                          Exit {check.exitCode}
                        </span>
                      {/if}
                    </div>
                    {#if check.command}
                      <code class="block overflow-x-auto whitespace-pre text-xs text-foreground">
                        {check.command}
                      </code>
                    {/if}
                    <p class="text-xs leading-5 text-muted">{check.evidence}</p>
                    {#if check.justification}
                      <p class="text-xs leading-5 text-warning">
                        Not executed: {check.justification}
                      </p>
                    {/if}
                    {#if check.files.length}
                      <p class="break-all text-[0.625rem] leading-4 text-dimmed">
                        {check.files.join(', ')}
                      </p>
                    {/if}
                    {#if checkIssuesFor(check.id).length}
                      <ul
                        class="list-disc space-y-1 pl-5 text-[0.625rem] leading-4 text-warning"
                        aria-label="Why this check is not validated"
                      >
                        {#each checkIssuesFor(check.id) as issue (issue)}
                          <li>{auditEvidenceIssueDetail(issue)}</li>
                        {/each}
                      </ul>
                    {/if}
                  </div>
                {/each}
              </div>
            </div>

            <div>
              <h3 class="text-xs font-semibold uppercase tracking-wide text-dimmed">
                Utilities and MCPs
              </h3>
              <ul class="mt-2 space-y-2">
                {#each draft.content.verification.utilities as utility (utility.name)}
                  <li class="space-y-1 text-xs leading-5 text-muted">
                    <span class="flex flex-wrap items-center gap-2">
                      <span class="font-semibold text-foreground">{utility.name}</span>
                      <span class="text-dimmed">· {utility.status.replace('_', ' ')}</span>
                      {#if utilityIssuesFor(utility.name).length}
                        <StatusPill tone="warning" title={NOT_VALIDATED_HINT}>
                          Not Validated
                        </StatusPill>
                      {/if}
                    </span>
                    <span class="block">{utility.evidence}</span>
                    {#if utilityIssuesFor(utility.name).length}
                      <ul
                        class="list-disc space-y-1 pl-5 text-[0.625rem] leading-4 text-warning"
                        aria-label="Why this utility is not validated"
                      >
                        {#each utilityIssuesFor(utility.name) as issue (issue)}
                          <li>{auditEvidenceIssueDetail(issue)}</li>
                        {/each}
                      </ul>
                    {/if}
                  </li>
                {/each}
              </ul>
            </div>

            {#if draft.content.verification.limitations.length}
              <div>
                <h3 class="text-xs font-semibold uppercase tracking-wide text-dimmed">
                  Limitations
                </h3>
                <ul class="mt-2 list-disc space-y-1 pl-5 text-xs leading-5 text-muted">
                  {#each draft.content.verification.limitations as limitation (limitation)}
                    <li>{limitation}</li>
                  {/each}
                </ul>
              </div>
            {/if}
          </div>
        {/if}
      </section>
    {/if}

    {@render textSection(
      'resolution_recommendation',
      'Resolution & recommendation',
      'resolutionRecommendation'
    )}
    {@render textSection('conclusion', 'Conclusion', 'conclusion')}
  </article>
</StudioShell>

{#if pendingAnnotation}
  <StudioPendingAnnotationPopover
    position={{ x: pendingAnnotation.x, y: pendingAnnotation.y }}
    quote={pendingAnnotation.quote}
    canAnnotate={workflowActionsVisible}
    showSelectionActions={!pendingAnnotation.sectionLevel}
    {busy}
    speechTargetId={pendingSpeechTargetId}
    dialogLabel={pendingAnnotation.sectionLevel
      ? 'Annotate section'
      : workflowActionsVisible
        ? 'Comment on selection'
        : 'Actions for selection'}
    headerLabel={pendingAnnotation.sectionLevel
      ? 'Annotate section'
      : workflowActionsVisible
        ? 'Comment on selection'
        : 'Selection'}
    editorLabel="Audit annotation"
    bind:body={annotationBody}
    scope={speechScope}
    onSubmit={() => void submitAnnotation()}
    onCancel={closePendingAnnotation}
    onExplain={onExplainSelection ? () => openSelectionChat('explain') : undefined}
    onQuickChat={onQuickChatSelection ? () => openSelectionChat('quick') : undefined}
  />
{/if}

{#if completeConfirmOpen && onComplete}
  <ConfirmDialog
    open
    title="Accept this audit report?"
    confirmLabel="Accept report"
    cancelLabel="Keep reviewing"
    onCancel={() => (completeConfirmOpen = false)}
    onConfirm={() => {
      completeConfirmOpen = false
      void onComplete()
    }}
  >
    <p>
      Accepting completes the audit and takes the report out of review, so the rework notes field
      closes. If you meant to send corrections, choose Rework instead.
    </p>
  </ConfirmDialog>
{/if}

{#if editingAnnotation && editingAnnotationPosition}
  <StudioAnnotationDetailPopover
    position={editingAnnotationPosition}
    annotation={editingAnnotation}
    canEdit={workflowActionsVisible}
    editorMode={annotationEditMode}
    headerLabel={annotationEditMode ? 'Edit annotation' : 'Annotation'}
    dialogLabel="Audit annotation"
    speechTargetId={`audit-annotation-edit-${editingAnnotation.id}`}
    scope={speechScope}
    bind:body={overlay.editingBody}
    onResolve={() => {
      if (editingAnnotation) void resolveAnnotation(editingAnnotation.id)
    }}
    onSave={saveAnnotationEdit}
    onCancelEdit={() => overlay.cancelEdit()}
    onEditClick={() => overlay.startEdit()}
    onExplain={onExplainSelection ? () => openAnnotationDetailChat('explain') : undefined}
    onQuickChat={onQuickChatSelection ? () => openAnnotationDetailChat('quick') : undefined}
    onClose={closeAnnotation}
  />
{/if}

{#snippet sectionHeading(section: AuditSectionId, title: string, notValidated = false)}
  {#if workflowActionsVisible}
    <button
      class="group flex items-center gap-2 text-left"
      title={`Annotate ${title}`}
      onclick={(event: MouseEvent) => openSectionAnnotation(section, title, event)}
    >
      <span class="text-xl font-semibold tracking-tight">{title}</span>
      {#if notValidated}
        {@render notValidatedBadge()}
      {/if}
      <CioMessagePlus
        size={14}
        class="text-dimmed opacity-0 transition-opacity max-md:opacity-100 group-hover:opacity-100"
      />
    </button>
  {:else}
    <h2 class="flex items-center gap-2 text-xl font-semibold tracking-tight">
      {title}
      {#if notValidated}
        {@render notValidatedBadge()}
      {/if}
    </h2>
  {/if}
{/snippet}

{#snippet notValidatedBadge()}
  <StatusPill tone="warning" title={NOT_VALIDATED_HINT}>Not Validated</StatusPill>
{/snippet}

{#snippet textSection(
  section: AuditSectionId,
  title: string,
  key: 'executiveSummary' | 'resolutionRecommendation' | 'conclusion'
)}
  <section id={`audit-section-${section}`} data-audit-section={section} class="scroll-mt-5">
    {@render sectionHeading(section, title)}
    <EditableMarkdown
      text={draft.content[key]}
      readOnly={!workflowActionsVisible}
      class="audit-markdown mt-3 w-full whitespace-pre-wrap px-2 py-1 text-muted outline-none focus:bg-surface focus:text-foreground"
      ariaLabel={title}
      onChange={(value) => {
        draft.content[key] = value
        changed()
      }}
    />
    {@render AnnotationBubbles({ annotations: annotations(section), onOpen: openAnnotation })}
  </section>
{/snippet}

{#snippet AnnotationBubbles(props: {
  annotations: AuditAnnotation[]
  onOpen: (annotation: AuditAnnotation) => void | Promise<void>
})}
  {#if props.annotations.length}
    <div class="mt-4 flex gap-2 overflow-x-auto pb-1" aria-label="Section annotations">
      {#each props.annotations as annotation (annotation.id)}
        <button
          class="max-w-64 shrink-0 border border-border bg-surface px-3 py-2 text-left hover:bg-elevated"
          title="Open annotation"
          onclick={() => void props.onOpen(annotation)}
        >
          <span class="line-clamp-2 text-xs leading-relaxed">{annotation.body}</span>
          <span class="mt-1 block text-[0.625rem] text-dimmed">{annotation.author}</span>
        </button>
      {/each}
    </div>
  {/if}
{/snippet}

<style>
  :global(.audit-markdown.markdown-body > p) {
    white-space: pre-line;
  }

  :global(.audit-markdown.markdown-body > * + *) {
    margin-top: 0.75rem;
  }
</style>
