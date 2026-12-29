import type {
  AppConfig,
  AppConfigPatch,
  AttachmentStorageScope,
  EditorId,
  EditorInfo,
  InstanceRole,
  ProjectTextFile,
  ScreenshotCapture,
  ScreenshotCaptureOutcome,
  ScreenshotShortcutRegistration
} from '../types'
import type {
  NativeFloatingPanelBounds,
  NativeFloatingPanelOptions
} from '../native-floating-panel'
import type { RendererLogEntry } from './logging'
import type { AppErrorRecord } from './app-errors'
import type { CustomIconImage } from '../custom-icon'
import type { LocalAiRepoDecision } from '../local-ai-repo'
import type { Contract } from './contract-helpers'
import type { LogEnvironment } from '../log-environment'
import type {
  LlamaCppLogStream,
  LlamaCppProbeResult,
  LocalAiModelLocation,
  LocalAiRuntimeId,
  LocalAiRuntimeStatus,
  LocalAiUnloadResult
} from '../llama-cpp'
/** One file the user explicitly chooses to save from the renderer. */
export interface SaveFileInput {
  suggestedName: string
  contents: string
  filters?: { name: string; extensions: string[] }[]
}

/**
 * One file the app is already showing, copied where the user chooses.
 *
 * A rendered artifact is drawn from a served `appfile://` URL and lives in a
 * directory the app is free to clean up, so "download" is a copy of that file to
 * a destination the user picks. The main process owns the path, the save dialog
 * and the write, because the renderer cannot read a chosen destination and its
 * own downloads of anything but its `blob:` URLs are refused.
 */
export interface SaveCopyInput {
  /** The `appfile://` URL the surface is showing. */
  url: string
  /** The name the save dialog suggests. */
  suggestedName: string
}

export const invokeAppContract = {
  'network:restored': {} as Contract<[], void>,
  'network:lost': {} as Contract<[], void>,
  'config:get': {} as Contract<[], AppConfig>,
  'community:getIssueUrl': {} as Contract<[], string>,
  'config:update': {} as Contract<[patch: AppConfigPatch], AppConfig>,
  /** The engine's binary, its version, and the installer that manages it here. */
  'localAi:detect': {} as Contract<
    [runtime: LocalAiRuntimeId, checkUpdate?: boolean],
    LocalAiRuntimeStatus
  >,
  'localAi:unloadNow': {} as Contract<[], LocalAiUnloadResult>,
  /** Ask a started server for its loaded model ids, which is what readiness means. */
  'localAi:probe': {} as Contract<
    [host: string, port: number, runtime: LocalAiRuntimeId],
    LlamaCppProbeResult
  >,
  /** End the server holding a port when no PTY of the app owns it. */
  'localAi:stopServer': {} as Contract<[port: number, runtime: LocalAiRuntimeId], boolean>,
  /** Whether one of our engines still holds a port, whatever a row's status says. */
  'localAi:serverRunning': {} as Contract<[port: number, runtime: LocalAiRuntimeId], boolean>,
  /** The file a row's server writes its log to, for llama.cpp rows only. */
  'localAi:logPath': {} as Contract<[entryId: string], string>,
  /** What a row's log file already holds, so an adopted server shows its history. */
  'localAi:logTail': {} as Contract<[entryId: string], string[]>,
  /** Follow a row's log, either over its live PTY or by reading its log file. */
  'localAi:logStream': {} as Contract<[entryId: string, follow: boolean], LlamaCppLogStream>,
  /**
   * Where the model this row downloaded was written, so the saved row can name the
   * folder instead of the tag it came from.
   */
  'localAi:modelLocation': {} as Contract<
    [reference: string, host: string, port: number, runtime: LocalAiRuntimeId],
    LocalAiModelLocation | null
  >,
  /** Pick a local model: a `.gguf` file, or an MLX folder. */
  'localAi:pickModel': {} as Contract<[runtime?: LocalAiRuntimeId], string | null>,
  /**
   * Which engine of ours can serve a Hugging Face repository, read from the
   * repository's own config and file listing before anything is downloaded.
   */
  'localAi:repoProfile': {} as Contract<[reference: string], LocalAiRepoDecision>,
  /**
   * Move a finished download out of the engine's cache into the app's own models
   * folder, and answer the path the saved row should name from then on.
   */
  'localAi:adoptModel': {} as Contract<[reference: string, path: string], string | null>,
  /** Delete a model the app owns; refuses any path outside its models folder. */
  'localAi:deleteModel': {} as Contract<[path: string], boolean>,
  /**
   * Move a model a saved row already names out of the engine cache it was
   * downloaded to. Null when the path is already ours or was never in a cache.
   */
  'localAi:adoptPath': {} as Contract<[path: string], string | null>,
  /** RAM this machine has, and the share of it a model's prompt cache may hold. */
  'localAi:memoryBudget': {} as Contract<[], { totalBytes: number; promptCacheBytes: number }>,
  /** Bytes a saved model path occupies on disk, for the card's size column. */
  'localAi:modelSize': {} as Contract<[path: string], number | null>,
  /** Show a saved model path in the OS file manager: the folder, or the weights file. */
  'localAi:revealModel': {} as Contract<[path: string], boolean>,
  'dialog:pickFolder': {} as Contract<[], string | null>,
  'dialog:pickCloneDestination': {} as Contract<[], string | null>,
  'clipboard:saveImage': {} as Contract<[scope: AttachmentStorageScope], string | null>,
  'clipboard:writeText': {} as Contract<[text: string], void>,
  /**
   * Register the system-wide chord that captures a region of the screen.
   *
   * A capture has to work while another app owns the keyboard, so the chord is
   * claimed by the main process instead of by a window, and the keymap resolves
   * it here on every change. `null` (an unbound entry) releases the chord.
   */
  'screenshot:setShortcut': {} as Contract<
    [accelerator: string | null],
    ScreenshotShortcutRegistration
  >,
  /** Capture a region now, for the in-app fallback when main could not claim the chord. */
  'screenshot:capture': {} as Contract<[], ScreenshotCaptureOutcome>,
  /** Copy a capture out of the app's screenshot folder into an attachment scope. */
  'screenshot:retain': {} as Contract<[scope: AttachmentStorageScope, path: string], string | null>,
  /** Captures taken while no window was open, so they are attached on reopen. */
  'screenshot:pending': {} as Contract<[], ScreenshotCapture[]>,
  'clipboard:readText': {} as Contract<[], string>,
  'spellcheck:addWord': {} as Contract<[word: string], boolean>,
  'dialog:pickFile': {} as Contract<[scope?: AttachmentStorageScope], string | null>,
  'dialog:saveFile': {} as Contract<[input: SaveFileInput], string | null>,
  'dialog:saveCopy': {} as Contract<[input: SaveCopyInput], string | null>,
  'dialog:pickFiles': {} as Contract<[scope?: AttachmentStorageScope], string[]>,
  'dialog:pickImage': {} as Contract<[], string | null>,
  /** Store a picked appearance image (a browser tab, group, box, bookmark or
   *  sticky note icon) as an app-owned copy and answer with that copy's path and
   *  its data URL. A picked path is authorized for one process only, so it is
   *  never what an appearance record keeps. */
  'appearance:storeImage': {} as Contract<
    [image: CustomIconImage],
    { path: string; dataUrl: string }
  >,
  'diagnostics:export': {} as Contract<[], string | null>,
  /** Name the blob this renderer is about to hand to Chromium, so a save
   *  through a surface the page does not draw itself (the media controls' own
   *  Download item) suggests a readable file name instead of the blob URL's
   *  UUID. Pass `null` to forget the name when the URL is revoked. */
  'download:nameLocalBlob': {} as Contract<[url: string, fileName: string | null], void>,
  'file:read': {} as Contract<[filePath: string], Uint8Array<ArrayBuffer> | null>,
  'file:readAsDataUrl': {} as Contract<[filePath: string], string | null>,
  'file:readDocumentPreview': {} as Contract<[filePath: string], string | null>,
  'editors:detect': {} as Contract<[], EditorInfo[]>,
  'editors:getPreferred': {} as Contract<[], EditorId>,
  'editors:setPreferred': {} as Contract<[editorId: EditorId], void>,
  /** Read a text file by absolute path. The path must be scoped (an OS-opened
   *  file or a user-selected path); standalone viewing uses this instead of the
   *  project-relative `projectFiles:read`. */
  'file:readText': {} as Contract<[filePath: string], ProjectTextFile | null>,
  /** Save text back to a file opened on its own through the operating system.
   *  Same scoped-path authorization as `file:readText`, and the same
   *  revision-checked atomic write as `projectFiles:save`, so an edit made in the
   *  standalone viewer can never clobber a change made elsewhere. */
  'file:writeText': {} as Contract<
    [filePath: string, content: string, expectedRevision: string],
    ProjectTextFile
  >,
  'pty:create': {} as Contract<
    [
      id: string,
      projectId: string,
      threadId: string,
      columns: number,
      rows: number,
      scopeBucketId?: string,
      /** Project-relative folder the shell must start in ('' is the root).
       *  Resolved and containment-checked against the scope root. */
      directory?: string
    ],
    { id: string; pid: number }
  >,
  'pty:createCommand': {} as Contract<
    [
      id: string,
      command: string,
      args: string[],
      columns: number,
      rows: number,
      /** Kill the session after this many ms of zero output/input (e.g. hung updates). */
      idleTimeoutMs?: number,
      environment?: Record<string, string>
    ],
    { id: string; pid: number }
  >,
  'pty:createAction': {} as Contract<
    [
      id: string,
      projectId: string,
      threadId: string,
      script: string,
      variables: Record<string, string>,
      columns: number,
      rows: number,
      scopeBucketId?: string
    ],
    { id: string; pid: number }
  >,
  'pty:destroy': {} as Contract<[id: string], void>,
  /** The terminal engine's WebAssembly parser, for a renderer that cannot fetch
   *  it: a packaged app loads its document from `file://`, where fetch is
   *  refused, so the main process reads the bytes out of the archive instead. */
  'terminal:wasm': {} as Contract<[], Uint8Array>,
  /** A plain shell on one Oven's home directory, with no chat behind it. */
  'pty:createOven': {} as Contract<
    [id: string, ovenId: string, columns: number, rows: number],
    { id: string; pid: number }
  >,
  'shell:openExternal': {} as Contract<[url: string], void>,
  'shell:revealPath': {} as Contract<[path: string], boolean>,
  /** Reveal an existing absolute path (e.g. an agent-cited file outside the
   *  project root) in the OS file manager. Existence is checked; no content is
   *  read or opened. Returns false when the path does not exist. */
  'shell:revealExternalPath': {} as Contract<[path: string], boolean>,
  /** Resolve website favicons for a list of hostnames. Returns a data URL per host, or null when none exists. */
  'web:favicon': {} as Contract<[hostnames: string[]], Record<string, string | null>>,
  'app:prepareFloatingPanel': {} as Contract<
    [id: string, bounds: NativeFloatingPanelBounds, options: NativeFloatingPanelOptions],
    string
  >,
  'app:updateFloatingPanel': {} as Contract<
    [id: string, bounds: NativeFloatingPanelBounds, visible: boolean],
    boolean
  >,
  'app:releaseFloatingPanel': {} as Contract<[id: string], void>,
  'app:confirmClose': {} as Contract<[], void>,
  /**
   * The renderer approved parking the window: it is torn down and the backend
   * keeps running in the menu bar so scheduled work still fires. Distinct from
   * `app:confirmClose`, which really quits the process.
   */
  'app:parkWindow': {} as Contract<[], void>,
  /**
   * The renderer kept the app open: the user dismissed the close confirmation,
   * or a save it asked for failed. Main cancels the quit watchdog armed when the
   * close was requested, so the app is not force-exited after they said "not
   * now".
   */
  'app:abandonClose': {} as Contract<[], void>,
  /**
   * Quit CodeInOven for real, bypassing background mode's park: the menu bar's
   * Quit item as a shortcut. The shutdown pipeline still runs, so a turn left in
   * flight is settled as a deliberate close rather than a crash.
   */
  'app:quitDirect': {} as Contract<[], void>,
  /** This process's role against the shared backend, for hydration on mount. */
  'app:instanceRole': {} as Contract<[], InstanceRole>,
  /**
   * Ask the process that owns scheduled work to bring its window forward. Used
   * by a secondary instance's "Open running instance" action. Returns false
   * when the owner could not be reached or already exited.
   */
  'app:openInstanceOwner': {} as Contract<[], boolean>,
  /**
   * A secondary takes over ownership of scheduled work from the current owner,
   * which steps down and shows the "running in another instance" notice
   * instead. The escape hatch when the elected owner is a stale or crashed
   * window. Returns false when the hand-over could not be written.
   */
  'app:transferInstanceControl': {} as Contract<[], boolean>,
  /** Resolves after post-paint feature IPC and harness services are registered. */
  'app:waitForFeatures': {} as Contract<[], void>,
  'app:setWindowControls': {} as Contract<[symbolColor: string, headerHeight: number], void>,
  /**
   * Signalled by the renderer after its initial hydration completes so the main
   * process can timestamp the `renderer:hydrated` / `workspace:ready` startup
   * phases. Carries no payload.
   */
  'app:rendererReady': {} as Contract<[], void>,
  /**
   * Signalled once the first screen is on the glass: the restored conversation
   * has painted, or the empty state has been decided. The splash is held for
   * exactly this, so it carries no payload and is a no-op after the first call.
   */
  'app:conversationReady': {} as Contract<[readyMessages: number], void>,
  /**
   * The thread the renderer is showing, persisted so the next launch can warm
   * its row and newest transcript page while the splash is still up.
   */
  'app:rememberThread': {} as Contract<[projectId: string, threadId: string], void>,
  /** Drop the persisted selection (deliberate close, deletion, or no thread). */
  'app:forgetThread': {} as Contract<[], void>,
  /**
   * Renderer forwards its own captured errors (uncaught exceptions, unhandled
   * rejections, console errors) to the main-process durable Logger. Fire and
   * forget; returns `void`.
   */
  /** Main-process exceptions recorded this session, newest first, so a renderer
   *  that attaches after one landed still shows its visual record. */
  'app:errors': {} as Contract<[], AppErrorRecord[]>,
  'renderer:log': {} as Contract<[entry: RendererLogEntry], void>,
  /**
   * The build and host facts the durable Logger stamps on every record.
   *
   * The renderer's Exceptions panel names a failure with the same facts, so a
   * stack trace copied from the panel and a record read from disk on the same
   * machine name the same version, OS and CPU.
   */
  'logger:environment': {} as Contract<[], LogEnvironment>
}
