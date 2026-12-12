import type {
  AuthoredWorkKind,
  UpdateWorkDetails,
  UpdateWorkDetailsResult,
  DesignHistoryRestoreFileResult,
  DesignHistoryState,
  DesignOpenResult,
  DesignPageHistoryState,
  DesignRevisionCause,
  DesignScreenShot,
  DesignThumbnail,
  ProjectWorkState,
  ScreenBoardOrder,
  ScreenBoardState,
  ScreenCanvasState,
  ThreadDesignState,
  WorkGroupMove,
  WorkGroupState,
  WorkGroupView
} from './design'
import type { WorkRoots } from '../design/work-roots'
import type { Contract } from './contract-helpers'
import type { DesignExportFormat, DesignExportResult } from '../design/design-export'
import type { DesignModelRanking } from '../design/design-review'
import type { VideoStudioDocument, VideoJob } from '../video/studio'
import type { VideoProjectManifest } from '../video/project'
import type { VideoFrameThumbnail } from '../video/frame-grid'
import type { VideoEditAsset, VideoEditorSelection } from '../video/edit'

export const invokeDesignContract = {
  'video:editorEnable': {} as Contract<
    [projectId: string, threadId: string, directory: string],
    { document: VideoStudioDocument; revision: string; manifest: VideoProjectManifest | null }
  >,
  'video:importAssets': {} as Contract<
    [projectId: string, threadId: string, directory: string, paths: string[]],
    VideoEditAsset[]
  >,
  'video:preview': {} as Contract<
    [
      projectId: string,
      threadId: string,
      directory: string,
      document: VideoStudioDocument,
      selection: VideoEditorSelection
    ],
    void
  >,
  'video:stopEditing': {} as Contract<
    [projectId: string, threadId: string, directory: string],
    void
  >,
  'video:frameStrip': {} as Contract<
    [
      projectId: string,
      threadId: string,
      directory: string,
      times: number[],
      document?: VideoStudioDocument,
      clipIds?: string[]
    ],
    VideoFrameThumbnail[]
  >,
  /**
   * The composition's saved edits, plus the manifest a timeline is drawn from:
   * its duration is the ruler and its rate is the frame step, and neither of
   * those is part of the editable document.
   */
  'video:studio': {} as Contract<
    [projectId: string, threadId: string, directory: string],
    { document: VideoStudioDocument; revision: string; manifest: VideoProjectManifest | null }
  >,
  'video:save': {} as Contract<
    [
      projectId: string,
      threadId: string,
      directory: string,
      document: VideoStudioDocument,
      revision: string
    ],
    { document: VideoStudioDocument; revision: string; manifest: VideoProjectManifest | null }
  >,
  'video:jobs': {} as Contract<[projectId: string, threadId: string], VideoJob[]>,
  'video:cancel': {} as Contract<[projectId: string, threadId: string, jobId: string], void>,
  'video:export': {} as Contract<[projectId: string, threadId: string, directory: string], unknown>,
  /**
   * The export one composition already has, as a project-relative path, or null
   * when it has never been exported.
   *
   * Read rather than remembered: the board asks this for the folder in front, so
   * an export made in another thread of the same project, or before a restart,
   * still answers for the composition that produced it.
   */
  'video:latestExport': {} as Contract<
    [projectId: string, threadId: string, directory: string],
    string | null
  >,
  /**
   * A waveform picture for one audio source's used range, as a data URL.
   *
   * A timeline draws one band per audio track, and a band wants a picture of the
   * sound rather than its samples: the app cannot decode the file itself (the
   * preview origin sends no CORS header), so ffmpeg draws a bounded 1200x240
   * picture and the band is an image. Null means the source has no audio to
   * draw, which is a plain band rather than a failure.
   */
  'video:waveform': {} as Contract<
    [
      projectId: string,
      threadId: string,
      directory: string,
      source: string,
      offset: number,
      duration: number
    ],
    string | null
  >,
  'design:rankings': {} as Contract<[startAt: number, endAt: number], DesignModelRanking[]>,
  'design:export': {} as Contract<
    [
      projectId: string,
      threadId: string,
      directory: string,
      entry: string | null,
      format: DesignExportFormat
    ],
    DesignExportResult
  >,
  /**
   * Whether a thread is a design session, which design it last previewed, and
   * every design folder the project holds. Answers from persisted data, so a
   * restarted app can restore the coordinator and the design tab.
   */
  'design:state': {} as Contract<[projectId: string, threadId: string], ThreadDesignState>,
  /**
   * Serve a design folder or composition and show it.
   *
   * A design's screen opens in a tab of its own, so clicking one canvas never
   * replaces another canvas's tab: the screen's own tab is navigated when it
   * exists and opened when it does not. `reveal` brings that tab to the user;
   * without it the page loads in the background. A composition opens in the video
   * board's own view, which is a registered tab that never enters the tab strip,
   * so the board can play and edit it without the user opening the browser.
   */
  'design:open': {} as Contract<
    [
      projectId: string,
      threadId: string,
      directory: string,
      entry: string | null,
      reveal: boolean,
      kind?: AuthoredWorkKind
    ],
    DesignOpenResult
  >,
  /**
   * Capture the design as a small picture for the coordinator. Serves the
   * folder and loads it in the thread's tab when it is not already showing.
   *
   * `kind` is the project board's override: it opens a kind the thread is not in
   * without recording that thread as being in it.
   */
  'design:thumbnail': {} as Contract<
    [
      projectId: string,
      threadId: string,
      directory: string,
      entry: string | null,
      width: number,
      kind?: AuthoredWorkKind
    ],
    DesignThumbnail
  >,
  /**
   * Where one design folder actually is on disk, or an empty string when it is
   * not there.
   *
   * The board asks this only when the file tree could not show the folder, so it
   * can reveal the work in the OS file manager instead of reporting a reveal that
   * went nowhere.
   */
  'design:folderPath': {} as Contract<
    [projectId: string, threadId: string, directory: string],
    string
  >,
  /**
   * Every screen of one design folder, each with a picture of it.
   *
   * A design holds a page per screen, so the board shows them together rather
   * than the one folder it has selected. The pictures are taken by the app, one
   * screen at a time, and one that has not changed since it was last rendered is
   * answered from what was captured then; `force` asks for all of them again.
   */
  'design:screens': {} as Contract<
    [projectId: string, threadId: string, directory: string, width: number, force: boolean],
    DesignScreenShot[]
  >,
  /**
   * What one design folder's Screen Canvas is made of, as the board reads it.
   *
   * The canvas belongs to the app and is generated from the folder on every
   * request, so this is the folder's screens in canvas order, the states the
   * design declares but has not built, and anything its metadata names that no
   * longer exists. Nothing here can fall behind the design, because the folder is
   * the only source.
   */
  'design:canvas': {} as Contract<
    [projectId: string, threadId: string, directory: string],
    ScreenCanvasState | null
  >,
  /**
   * The folders designs and videos are written into for this project.
   *
   * Read straight after a save, because the board that changed one has to name
   * the folder the next design will land in. It is the project's own record, or
   * the app default when the project never changed it: there is no app-wide value
   * behind it.
   */
  'design:workRoots': {} as Contract<[projectId?: string], WorkRoots>,
  'design:removeMissing': {} as Contract<
    [projectId: string, threadId: string, directory: string],
    void
  >,
  /**
   * Delete one design or composition folder and every record that names it.
   *
   * The folder goes to the system trash, so the work is gone from the project
   * while still recoverable from the OS, and its registry entry, groupings,
   * screen board and history are dropped with it. `kind` names which board the
   * folder belongs to, because a project can keep designs and compositions
   * beside each other.
   */
  'design:deleteWork': {} as Contract<
    [projectId: string, threadId: string, directory: string, kind: AuthoredWorkKind],
    void
  >,
  'design:updateDetails': {} as Contract<
    [projectId: string, threadId: string, details: UpdateWorkDetails],
    UpdateWorkDetailsResult
  >,
  /**
   * One design or composition folder's history, captured up to the present.
   *
   * Reading captures first: a change the app has not seen yet becomes a revision
   * before the timeline is answered, so opening History is enough to make the
   * current state a point the user can return to. `cause` says who is asking, so a
   * revision the app takes after an agent turn is not labelled as a user edit.
   */
  'design:history': {} as Contract<
    [projectId: string, threadId: string, directory: string, cause: DesignRevisionCause],
    DesignHistoryState
  >,
  /**
   * Move a folder to one point in its history, which is what Undo, Redo, and
   * clicking a revision all do. Returns the history as it stands after the move, so
   * the board never has to guess where the cursor landed.
   */
  'design:historyRestore': {} as Contract<
    [projectId: string, threadId: string, directory: string, revisionId: string],
    DesignHistoryState
  >,
  /**
   * One page's own line through the history, so the user can undo just that page.
   *
   * The states are the distinct contents the file held, read from the folder's
   * revisions, so stepping between two neighbours rewrites one file and leaves the
   * rest of the design alone.
   */
  'design:historyPage': {} as Contract<
    [projectId: string, threadId: string, directory: string, path: string],
    DesignPageHistoryState
  >,
  /**
   * Move one page to one point in its own history, which is what a page-scoped
   * Undo and Redo do. Answers with the folder's history and the page's line after
   * the move, so the board redraws the design and the timeline in one round trip.
   */
  'design:historyRestoreFile': {} as Contract<
    [projectId: string, threadId: string, directory: string, path: string, revisionId: string],
    DesignHistoryRestoreFileResult
  >,
  /**
   * Every design and composition folder one project holds, by kind.
   *
   * Asked by the right rail before any thread is chosen, so the project-level
   * design and video entries are there whether or not a session is open and
   * whether or not the thread on screen has anything to do with the work. The
   * two roots are read straight, so this needs no thread and no session.
   */
  /**
   * Every design and composition a scope holds, by kind.
   *
   * `threadId` is what names the workspace of a conversation that is not a
   * project: an assistant task, a chat and a browser tab each write into their own
   * directory, and the container id alone cannot say which one. A project answers
   * without it.
   */
  'design:projectWork': {} as Contract<[projectId: string, threadId?: string], ProjectWorkState>,
  /**
   * How a project's board is organised: its groups, which design sits in which,
   * and how the board draws them.
   *
   * Grouping is a record about the designs, never a move: the folders stay where
   * the agent wrote them, so the board can be rearranged freely and the work is
   * untouched. Every mutation below answers with the whole state, so one drop is
   * one round trip rather than a write and a re-read.
   */
  'design:workGroups': {} as Contract<[projectId: string, kind: AuthoredWorkKind], WorkGroupState>,
  'design:workGroupsCreate': {} as Contract<
    [projectId: string, kind: AuthoredWorkKind, name: string],
    WorkGroupState
  >,
  'design:workGroupsRename': {} as Contract<
    [projectId: string, groupId: string, name: string],
    WorkGroupState
  >,
  /** Deleting a group returns its designs to the ungrouped list; no folder moves. */
  'design:workGroupsRemove': {} as Contract<[projectId: string, groupId: string], WorkGroupState>,
  /** Folding a group is persisted with it, so the board reopens as it was left. */
  'design:workGroupsCollapse': {} as Contract<
    [projectId: string, groupId: string, collapsed: boolean],
    WorkGroupState
  >,
  'design:workGroupsReorder': {} as Contract<
    [projectId: string, kind: AuthoredWorkKind, groupIds: string[]],
    WorkGroupState
  >,
  /**
   * Drop one or more designs into a group, out of a group, or to a new place in
   * the group they are already in. One call per drop, so the board and the agent
   * agree about what a single user gesture did.
   */
  'design:workGroupsMove': {} as Contract<
    [projectId: string, kind: AuthoredWorkKind, moves: WorkGroupMove[]],
    WorkGroupState
  >,
  'design:workGroupsView': {} as Contract<
    [projectId: string, kind: AuthoredWorkKind, view: WorkGroupView],
    WorkGroupState
  >,
  /**
   * How one design's screens are organised: its groups, the order the user
   * arranged, and the cards/list reading the whole app shares.
   *
   * A design is a folder of screens, and the board's own grouping is about those
   * screens rather than about the designs of a project. Nothing here moves a file,
   * so grouping is free to change and deleting a group returns its screens to the
   * plain list.
   */
  'design:screenBoard': {} as Contract<[projectId: string, directory: string], ScreenBoardState>,
  /** The app-wide reading of a design's screens: pictures, or rows. */
  'design:screenBoardView': {} as Contract<[view: WorkGroupView], WorkGroupView>,
  'design:screenBoardSort': {} as Contract<
    [projectId: string, directory: string, order: ScreenBoardOrder],
    ScreenBoardState
  >,
  'design:screenBoardCreateGroup': {} as Contract<
    [projectId: string, directory: string, name: string],
    ScreenBoardState
  >,
  'design:screenBoardRenameGroup': {} as Contract<
    [projectId: string, directory: string, groupId: string, name: string],
    ScreenBoardState
  >,
  /** Deleting a group returns its screens to the ungrouped list; no file moves. */
  'design:screenBoardRemoveGroup': {} as Contract<
    [projectId: string, directory: string, groupId: string],
    ScreenBoardState
  >,
  'design:screenBoardReorderGroups': {} as Contract<
    [projectId: string, directory: string, groupIds: string[]],
    ScreenBoardState
  >,
  'design:screenBoardCollapseGroup': {} as Contract<
    [projectId: string, directory: string, groupId: string, collapsed: boolean],
    ScreenBoardState
  >,
  /** Place screens, in the order given, in one group: a drop or a reorder. */
  'design:screenBoardPlace': {} as Contract<
    [projectId: string, directory: string, groupId: string | null, entries: string[]],
    ScreenBoardState
  >
}
