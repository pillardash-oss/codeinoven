/**
 * Which docked tab the context panel is allowed to draw.
 *
 * The context sidebar lists the tabs of the project it is docked on, so what the
 * panel must refuse is a tab that does not belong to the project the workspace is
 * reading evidence from: drawing it put another project's board or file reader on
 * screen while the sidebar had not followed the thread yet.
 *
 * A mirrored display is the exception, and it is the one surface that made the
 * rule visible to the user. A display tab belongs to the project that owns the
 * mirror, it is listed only in that project's dock, and the device it shows is
 * the whole point of the tab. A bound assistant task reads its evidence from a
 * real checkout, so its evidence project is not the project the dock sits on;
 * refusing the display tab there dropped the panel body to nothing while the strip
 * still highlighted the tab the user had just clicked. That is the blank panel a
 * person reports as "the tab does not show anything".
 *
 * So a display tab is refused only when it is not even this dock's own tab.
 */
export interface DockedTabScope {
  /** The project the region holding the tab is docked on, or null when it is not. */
  dockedProjectId: string | null
  /** The project the workspace reads its evidence from (a bound task's checkout). */
  evidenceProjectId: string | null
  /** The project on screen, or null when no project is (a global board, settings). */
  activeProjectId: string | null
  /** The row that created the open thread, when the thread was spawned. */
  spawner: { projectId: string; threadId: string } | null
}

/** The shape the guard needs from a sidebar tab. */
export interface DockedTabIdentity {
  kind: string
  projectId: string
  /** A coordinator tab names the row that owns its board. */
  threadId?: string
}

/**
 * Whether the panel may draw this tab.
 */
export function isDockedTabOnScreen(tab: DockedTabIdentity, scope: DockedTabScope): boolean {
  // No project on screen: the rail is showing a global surface, and nothing can be
  // said to be stale.
  if (scope.activeProjectId === null) return true
  if (scope.evidenceProjectId === null || tab.projectId === scope.evidenceProjectId) return true
  // A mirrored device is drawn by the dock that owns it. The capture belongs to
  // one project, the tab is listed only there, and refusing it leaves the user
  // with a highlighted tab and an empty panel.
  if (tab.kind === 'display' && tab.projectId === scope.dockedProjectId) return true
  // A spawned thread keeps the board of the row that created it, even when that
  // row lives in another project: the open thread is the reason it is here.
  const spawner = scope.spawner
  return (
    tab.kind === 'coordinator' &&
    spawner !== null &&
    spawner.projectId === tab.projectId &&
    tab.threadId !== undefined &&
    spawner.threadId === tab.threadId
  )
}
