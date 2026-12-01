# Embedded Browser Architecture Assessment

## Decision

Build an optional, manually operated browser workspace, but do **not** copy or mount a user's live Chrome, Edge, Firefox, or Safari profile.

The maintainable design is a main-process-owned `WebContentsView` using a dedicated persistent Electron session. The view is created only when the user opens Browser, is destroyed when the browser workspace is closed, and has no preload or access to CodeInOven IPC. Users sign in normally inside that isolated profile. Bookmarks may be imported from standard bookmark exports; raw cookie, password, and whole-profile import are deliberately out of scope for the first release.

This is feasible without weakening the agent workspace, but “zero resource use while browsing” is not possible: a real dashboard executes JavaScript and consumes memory, CPU, GPU, network, and disk. The enforceable target is zero browser renderer/runtime cost while the feature is unused, bounded and observable cost while active, and prompt teardown when closed.

### Scoping as implemented

This document is the original assessment; the shipped browser differs from it in one
material way, and the difference is deliberate.

- **One persistent Electron session per project**, `persist:codeinoven-browser:<projectId>`
  (`src/main/browser/browser-service.ts`). A project's conversations therefore share
  cookies, web storage and logins, which is what keeps the user signed in across
  threads, assistants and agent runs. A tab that names a box is the exception to that
  partition, because a box is one jar for the whole profile (see the box bullet
  below). Splitting the session per agent would be the only way to give each agent
  its own cookie jar, and it would break that single sign-on, so it is not done.
- **A box is one jar for the whole profile**,
  `persist:codeinoven-browser:browser-global:box:<boxId>`
  (`BROWSER_BOX_PARTITION_PREFIX` / `browserBoxPartitionFor`,
  `src/main/browser/browser-service/browser-validation.ts`). It sits in the reserved
  global context's namespace rather than a per-project one, so the global browser and
  every conversation that picks the same box join the one Chromium profile: cookies,
  web storage, cache and the extensions placed in it are shared in both directions,
  and a sign-in made in a box in the global browser is the same sign-in a thread
  browser gets when it picks that box. Clearing or deleting a box erases that jar for
  every context using it, while clearing a project's own browser clears only that
  project's jar the global browser's clear still takes its boxes with it. The
  startup sweep reclaims the per-project box jars an earlier build created, since
  nothing resolves to them any more.
  The profile's `Default` box is the global browser's own unboxed session, not a
  separate box partition; a thread browser can select it to use that same profile,
  while leaving the box unset continues to use the conversation's own jar.
- **Agent-to-agent isolation lives at the tab level**, which is where clashes actually
  happen:
  - The agent's target tab is addressed per `(projectId, threadId)` (`agentTabIds`), so
    two threads never drive the same page.
  - For hidden conversation containers (the inbox and the assistant space) the sidebar
    tab list is scoped to the open conversation, so a background assistant's tabs never
    surface in another conversation and cannot be closed from there.
  - Closing a thread destroys exactly that thread's tabs (`browser:destroyThread`).
- **Popup windows are a global-browser feature.** The personal browser hosts a page's
  `window.open` in a view its right rail shows, one tab per popup
  (`src/main/browser/browser-service/browser-popup-windows.ts`, see _Popup windows_
  below). A project's browser and every page an agent drives keep the older behaviour,
  where an opened window is a tab, because those surfaces have no rail to show a popup
  in and an agent's pages must stay addressable.
- **The global browser's tab list is durable app state, owned by main.** It lives in an
  atomically written JSON file under the config root
  (`state/global-browser-tabs.json`, written by
  `src/main/browser/global-browser-tabs-store.ts`) and crosses the IPC contract as
  `browser:loadTabs` / `browser:saveTabs`. It deliberately does **not** live in the
  renderer's `localStorage`: that storage is scoped to the renderer origin and silently
  degrades to an empty, process-local storage whenever another app instance already
  holds the profile's storage database, so a second instance read no tabs, saved none,
  and the next launch restored nothing without a single error being raised.
- **A browser tab's agent conversations are real chat threads, not side chats.** They
  live in the reserved hidden `browser-global` project, linked by
  `PersistedBrowserTab.assistantThreadIds` as a list: a page can be asked more than
  one thing, so a tab owns one thread per conversation and the rail lists them as
  tabs, with its `+` starting another for the same page. Each transcript, title,
  harness session and model persists exactly as any other thread's does. They are
  created when the user opens the agent on that tab (or asks for another conversation)
  and deleted when the conversation (or the tab that owns it) is closed, and the rail
  shows each through the ordinary conversation surface with a controller that keeps it
  a panel rather than the primary conversation.
  - Every thread list filters that container out at the repository boundary, and the
    renderer refuses its `thread:updated` broadcasts too
    (`src/renderer/lib/stores/scope-threads.svelte.ts`), so a browser chat can never
    surface as a phantom row in the thread timeline or the switcher.
  - Its turns notify like any other thread's: a finished turn, a parked question and a
    failure each raise the usual card, even though the answer itself is delivered beside
    the page it is about.
- **The page a tab is on is attached to its assistant conversation.** The
  app records the pair when the rail resolves the conversation
  (`browser:bindAssistantPage`), and main points the agent's browser capability
  (`cio:browser`) at the user's tab whenever that conversation owns no page of its own:
  `snapshot`, `screenshot` and `console` read the page the user is looking at and report
  `page: "user"`. Reads are free; every mutation on that page passes through the
  action-aware Auto Review card, which is what lets an agent operate the page the user
  is on. Uploading a file is the narrow case with its own broker: the main process fills
  a file input without exposing CDP to the harness, Auto Review always asks the user to
  choose the files in a native file chooser, and Full Access may name explicit paths.
  Upload only fills the file input and never submits the page's form.
- **The agent drives the page as a person would, through the browser's input pipeline.**
  `click`, `mouse` and `drag` resolve an element (or a point) and send real move, press
  and release events with `webContents.sendInputEvent`, so the page's hover, focus,
  caret and pointer handlers run and the event arrives trusted; the element's own
  `click()` is only the fallback for something a pointer cannot reach, and the result
  says which one happened (`via: "pointer"` or `via: "dom"`). `press` sends a real
  key, `select`, `check` and `type` drive a control and report the state the page kept,
  `scroll`, `drag` and `mouse` move through the page, and `wait` blocks in the page
  until a condition holds instead of guessing at a pause. `evaluate` is the escape
  hatch, and it is reviewed like any other mutation on the user's page. The page-side
  half of all of this lives in `browser-service/browser-agent-page.ts`, the input
  pipeline in `browser-service/browser-agent-input.ts`.
  - A `snapshot` reports what an agent needs to act: a `ref` carried on the element
    itself, the unique CSS selector a person would write, the live `value`, `checked`,
    `disabled` and `readOnly` state, a select's options, and the element's box. Typing
    is a keyboard: the field is focused, its content selected or collapsed to the end,
    and the text goes in as `keyDown`/`char`/`keyUp` through the input pipeline, so a
    page's own `keydown` handlers, a search-as-you-type box and a rich editor see it.
    Two cases fall back to a single insert through the field's own value setter with
    `beforeinput`/`input`/`change`, because no keyboard can carry them safely: text
    past the keystroke ceiling (`MAX_TYPED_KEYSTROKES`), and text containing a line
    break, since Enter submits the form it is typed into. Either way the result says
    which path ran and reports the value the page kept.
  - A page is more than one document, so the capability reads and acts in all of
    them. A portal renders each blade in its own frame, a payment flow hands the card
    form to the processor's frame, and a chat widget lives in a frame of its own, which
    is why a read of the top document alone reported "only the title" on a page an agent
    was sent to operate. `browser-agent-frames.ts` enumerates the frames
    (`framesInSubtree`, bounded, with the page's own document first), gives each frame's
    references a prefix (`f2r7`), and runs a page script in the document that holds the
    control. A point measured inside a frame is carried out through every parent's inset
    into the page's viewport before an input event is sent, and the parent is asked to
    reveal the frame first, so a pointer click lands where it means to; when the chain
    cannot be measured the action says so and falls back to the element's own DOM click
    instead of guessing at a pixel. An element screenshot goes through the same
    translation, because a clip is expressed in the page's own coordinates rather than a
    frame's.
  - A picker that is not a `<select>` is chosen the way a person chooses it, because
    that is the only sequence such a control keeps. A portal's region or resource-group
    field is an input owning a listbox: what is typed into it is a query its own filter
    reads, and the text alone is thrown away the moment the field blurs, which is what
    left an agent typing a value and watching the form ignore it. `select` therefore
    opens the control, types the choice so the filter runs, clicks the matching option
    through the ordinary element path (so a picker inside a frame is the same action),
    and reports the value the page kept. `browser-agent-combobox.ts` decides which option
    a query names, and it chooses nothing when the list does not contain it rather than
    taking the first option offered.
  - An upload into a file input inside a frame is filled in that frame. The debugger
    session belongs to the page's own document and a cross-origin frame's input is not
    in it, so the files are built in the frame from bytes the main process read, bounded
    by `MAX_IN_FRAME_UPLOAD_BYTES`, with the events a person's own choice would fire. The
    page never learns the local path.
  - A synthetic mark, marked `data-cio-agent` so no snapshot mistakes it for page
    content, is drawn at the point each action touched, so a screenshot shows where the
    agent worked. It is a game-style cursor rather than a selection pointer: a solid
    gold blade whose tip is that point, notched at the back, outlined in obsidian so it
    separates from a white page, a near-black one and a page painted the same gold. It
    is completely static, with no rotation, pulse or keyframes, so an agent that has
    acted leaves one node and its inline styles on the page and nothing running between
    actions. Its palette and scale come from the app
    (`src/lib/browser/agent-cursor.ts`), and no text is drawn into a page frame. Screenshots also capture the whole document (`fullPage`) or one
    element through the debugger's `Page.captureScreenshot`, falling back to the
    viewport when the debugger cannot answer.
- **A conversation's thread browser page is reachable by its agent, in whatever box it
  runs.** The thread browser is the browser a conversation shares with its agent, so
  the workspace reports the tab it is in use on (`browser:bindThreadBrowserPage`),
  keyed by the conversation scope the strip already groups its tabs by, and carrying
  the tab's owner, box and address. `cio:browser` answers about it with `page: "user"`
  and falls back to it whenever the agent owns no page of its own; a run that does own
  one is told the thread browser's page in the result of every call, so the page the
  user is signed in on is never invisible to it. Reads are free and mutations go
  through the same attached-page review as a browser conversation's page. The report
  is one-directional on purpose: no agent operation moves the thread browser to
  another tab or another box, and the box is the user's choice, so a page stays
  reachable after they switch it. A bound page this process holds no view for yet (a
  tab restored from a previous launch, or one the hibernation sweep released) is
  mounted offscreen and put back on its address when an agent reaches for it.
  - **The page an agent resolved stays its page.** A project's threads share one
    strip, so the page that binding names moves whenever the user switches tabs or a
    sibling thread shows a preview in the same browser, and a model that had been
    working on a signed-in page was silently redirected to whatever took its place.
    `page: "user"` therefore answers the tab that agent first resolved (held per
    project and thread in `agentUserPageTabIds`) for as long as that tab lives, and
    re-resolves the strip's page once it is closed. `page: "strip"` is the explicit
    way to move onto whatever the strip shows now. Every answer still names the page
    the strip is on when that differs, so the page the user is looking at never
    becomes invisible, and the user keeps full control: they move, navigate and close
    the tab as before, and the agent follows the tab rather than a tab list position.
- **Extensions are installed from the global browser, but a box's set follows the
  box.** An extension record names the global browser's own jar (the empty jar id)
  and its boxes, and a box's set is loaded while any context uses that box
  (`src/main/browser/extensions/browser-extension-service.ts`). A project's browser,
  the light one a conversation opens with `/browser`, can pick a box and then runs
  the extensions placed in it, because that box is the profile's jar. Its own project
  jar, which has no boxes and no extension chrome, shares the project's cookies by
  design but never loads one, so no extension renderer or service worker runs behind
  an unboxed thread browser.
- **An extension's worker is reached through a bridge page, and its state comes
  back through it.** Electron delivers no tab lifecycle events to an extension and
  has no API to read its action state, so the install path writes `cio-bridge.html`
  into the extension's copy beside the compatibility preamble, and
  `BrowserExtensionBridge` drives it for as long as that extension is loaded in
  that jar: tab events travel in over a port named `__cio:bridge`, and the worker's
  recorded action state and context-menu tree travel back through the extension's
  session storage (`src/main/browser/extensions/browser-extension-bridge.ts`). A
  worker Chromium has released is started again by the next port post, with a fresh
  recording and a new generation, and the browser view's header draws each pinned
  extension's badge, icon and title from what comes back. A port rather than
  `runtime.sendMessage`, because a message is delivered to every `onMessage`
  listener the extension has and a real one can throw on it.
- **An extension's native messaging host is opened by the app.** Electron implements
  `chrome.runtime.connectNative` but refuses every host, and has no
  `chrome.permissions` at all, so a password manager's desktop bridge the whole of
  Bitwarden's biometric unlock cannot connect and cannot even be granted the
  optional `nativeMessaging` permission it asks for. The app does Chromium's work
  itself: it finds and validates the host manifest (this app's own directory and the
  Chromium-family browsers', with `allowed_origins` checked against the extension's
  own origin), owns the host process in main, and speaks Chromium's length-prefixed
  JSON over its stdio (`browser-native-messaging.ts`,
  `browser-native-host-process.ts`, `browser-native-host-manifest.ts`). The
  compatibility preamble replaces `runtime.connectNative`/`sendNativeMessage` with
  ports carried over the same bridge, and implements `chrome.permissions` from the
  extension's declared manifest in the worker and, through the extension-page
  preload, in the extension's own pages.
- **An extension's offscreen document is kept focused.** Electron implements
  `chrome.offscreen`, so an extension that cannot write the clipboard from its
  worker (a password manager copying a generated password from its context menu)
  creates an offscreen document and asks it to. Electron never marks that document
  focused, so it reports `document.hasFocus() === false`, `clipboard.writeText`
  rejects with `NotAllowedError: Document is not focused`, and the
  `execCommand('copy')` fallback returns `false`, so the write is silently lost. The
  app restores Chromium's behaviour: `BrowserExtensionOffscreenDocuments`
  (`browser-extension-offscreen-documents.ts`) focuses each browser-created
  extension document (`WebContents` of type `remote` on a `chrome-extension://`
  URL) on every load. The document is never shown, so the window the user is
  working in keeps the keyboard, and it stays focused for the document's life.
- **An extension's own window is hosted by the app, and a jump to the web becomes a
  tab.** Electron has no `chrome.windows` at all, so an extension that opens its
  settings, a dialog or a report with `chrome.windows.create({ type: 'popup', url })`
  (uBlock Origin Lite's matched-rules window, for example) got nothing. The
  compatibility preamble resolves the URL against the extension root, admits only a
  page on that extension's own origin, and routes it over the bridge: the app hosts
  that page as an extension popup (`BrowserPopupWindows.hostExtension`), and
  `remove`, `update`, `get` and the hosted tab's `chrome.tabs.query` entry are
  answered for it. The acceptance rule lives once, in
  `browser-extension-page-url.ts`, so the worker's shim and `browser-service.ts`
  cannot disagree about the boundary. A **normal** window (or a window on a **web**
  address, which has no second window to open in because the browser window here is
  the app's own) is routed as an `open-tab` request instead and becomes a new tab of
  the browser that asked, beside the page the extension is acting on, validated by
  the same rule a link click goes through. Only a `type: 'popup'` window on the
  extension's own page is the popout the rail hosts.
- **A launch from an extension's own page opens a tab.** Electron answers no
  `chrome.tabs.create` in a way that reaches a tab strip, so a password manager's
  "launch" row, which is exactly that call for the address the entry holds, opened
  nothing at all. The app owns the tabs, so `compat/cio-page-tabs.ts` replaces
  `tabs.create` on both roots in the page's own world, the ask travels the channel
  `chrome.runtime.openOptionsPage` already uses (`browser-extension-page-tabs.ts`),
  and `BrowserServiceExtensionPages.openTabFromExtensionPage` validates the address
  by the rule a link click is held to and opens the page beside the tab that surface
  acts on, in that page's jar. The answer is the new tab's `WebContents` id, which is
  the id this runtime's `tabs` API answers with, so a caller that watches the tab it
  opened finds it again. The worker's half is wrapped the same way in the
  compatibility preamble, on the `open-tab` route `chrome.windows.create` already
  used.
- **An extension's own popup is told which tab it is acting on.** The app hosts an
  action's popup in a rail popup and gives it the keyboard on first show, so the
  runtime answered the page's `chrome.tabs.query({ active: true })` with the popup's
  own document which a password manager reads as the website the user is on, and
  reports as "Site doesn't match" naming the extension's id. The tab facts a tab's
  pages receive are therefore pushed into the extension's own documents as well as
  into its worker: `compat/cio-page-tabs.ts` wraps `tabs.query` on both roots in the
  page's world (never listing an extension surface as a tab, and reporting the page
  behind the popup as the active one, with the `WebContents` id a message must use),
  answers `tabs.getCurrent` with `undefined` as Chromium does in a popup, and leaves
  `url`/`title` out when the extension may not read them. The snapshot comes from
  `browser-extension-page-tabs.ts`, pushed on every `onUpdated`/`onActivated` fact and
  on each document the popup arrives with.
- **The compatibility preamble is a typed module tree, not one injected file.** It
  is 3,600 lines of measured workarounds, so it is authored as one module per concern
  under `src/main/browser/extensions/compat/preamble/`, with `index.ts` as the
  composition root running them in the order the single closure used to. The app
  imports that entry through `?compat-bundle`
  (`scripts/lib/vite-compat-source-plugin.ts`), and
  `scripts/lib/compat-source-compiler.ts` bundles every module into one IIFE that is
  written into the extension under the name `cio-compat-preamble.js`. Three rules live
  in that compiler: the bundle is not minified or tree-shaken, the entry's closing end
  marker is preserved because a stale copy is rewritten by splitting the file there,
  and the strict-mode directive a bundled module would otherwise carry is dropped,
  because the copy it replaced ran as a classic script where a failed assignment is a
  no-op rather than a throw. The injected text is unchanged in surface:
  `tests/main/browser/compat-preamble.test.ts` runs the real bundle against a mock
  runtime and pins the 254 installed members, the created namespaces and the answers
  of the namespaces an extension actually calls.
- **A link in the browser view belongs to that browser.** The link context menu offers
  the default browser, a new tab of the app-wide browser and the tab already on screen
  there, and the thread browser's item (which targets a project thread's tab) is not
  offered; a plain click routed into the in-app browser follows the same rule
  (`src/renderer/lib/open-in-browser.ts`).

Treat the rest of this document as the target-state design; the points above describe the
shipped behavior.

## Why this fits the current application

- CodeInOven already treats Electron main as the privileged boundary and keeps the Svelte renderer sandboxed, context-isolated, and without Node integration (`src/main/index.ts:690-719`).
- The main app already validates external navigation, denies popups, and prevents the application renderer from navigating away (`src/main/index.ts:766-786`). The browser needs its own policy rather than weakening these controls.
- The default application session denies web permissions and downloads (`src/main/index.ts:883-894`). A browser must use a separate session so website permissions never change the application renderer's security posture.
- Optional services are loaded after first paint (`src/main/index.ts:309-328`), and the computer-use monitor already creates its external client only on demand and disposes it (`src/main/computer-use-pip-service.ts:131-168`). The browser should follow a stricter version of this lifecycle.
- The existing secret vault keeps plaintext credentials in main only (`src/main/secret-vault.ts:23-54`). Browser cookies must likewise never cross into Svelte state, logs, diagnostics, agent prompts, or repository files.
- Browser should become a first-class `MainView`, not a special case inside a project/thread component. The current navigation union and recovery allowlist are centralized (`src/renderer/lib/stores/renderer-recovery.ts:24-37,111-134`).

Electron recommends `WebContentsView` for remote content and discourages the `<webview>` tag. `BrowserView` is deprecated. A dedicated Electron session provides separate cookies, cache, and web storage without sharing the app's default session. For this app, create it with `session.fromPath(...)` at an absolute path beneath the CodeInOven config root and pass that `Session` to the view; this keeps browser state inside the product's canonical storage boundary instead of Electron's unrelated default `userData` path.

## Trust boundaries

Treat every loaded website, iframe, service worker, download, and popup as hostile to CodeInOven even when the user trusts the brand.

```text
Svelte application renderer
        │ typed, validated browser-control IPC (metadata only)
        ▼
BrowserWorkspaceService in Electron main
        │ owns lifecycle, bounds, navigation policy, prompts, audit events
        ▼
WebContentsView (sandboxed, no preload, no Node, no CodeInOven IPC)
        │
        └── dedicated session.fromPath(config/browser/profiles/<profile-id>)
              cookies / cache / IndexedDB / service workers under app config
```

There must be no bridge from remote page JavaScript to privileged application APIs. Renderer-facing events may contain only safe metadata such as URL, title, loading state, favicon reference, navigation capability, crash state, and permission-prompt details. They must never contain cookie values, authorization headers, local/session storage, page HTML, form contents, or password values.

## Mandatory security controls

### Remote-content process

- `WebContentsView`, not `<webview>` or deprecated `BrowserView`.
- `nodeIntegration: false`, `sandbox: true`, `contextIsolation: true`, `webSecurity: true`.
- No preload script at all for arbitrary sites. In particular, never reuse the application preload.
- DevTools disabled in production unless a later, explicitly gated diagnostic mode is approved.
- Never bypass TLS/certificate failures. Never enable mixed content, Blink experiments, or arbitrary extensions.
- Deny navigation schemes other than `https:`. A separately gated development preference may allow `http:` only for loopback hosts.
- Block `file:`, `javascript:`, `data:`, `blob:` as top-level destinations, `devtools:`, `chrome:`, custom external protocols, and filesystem access by default.
- Validate top-level navigation and redirects in main. The address bar is untrusted input and must be parsed with `URL`, not accepted through prefix checks.
- Handle `window.open` in main. Safe HTTPS popups become controlled tabs or an explicit same-profile child surface; unsupported/external protocols require a user confirmation and are opened by the OS only after validation.

### Popup windows

A page's `window.open(url, name, features)` is a popup window, not a tab: a sign-in, a checkout, a share dialog. The browser hosts it itself, in a `WebContentsView` the browser rail shows, so a popup is a panel of the browser the user is already in rather than an operating-system window that can hide behind the app or land on another screen. Only the global (personal) browser hosts popups this way; a project's browser and every page an agent drives keep the older behaviour, where an opened window is a tab with an address the user can see and steer.

- The hosting hook is Electron's own: `setWindowOpenHandler` answers `{ action: 'allow', createWindow }` for a `new-window` disposition, and the hook is handed the `WebContents` Chromium created for the popup. That one is presented by the app; the native window is never created.
- Presenting that exact `WebContents` is what keeps the popup a real popup: `window.opener` and `window.opener.postMessage` reach the opening page, the popup inherits the opener's session so the cookies a sign-in just set are the ones the page around it already has, and the opener closing destroys what it opened.
- The popup closes itself: `window.close()` (what every completed sign-in and checkout calls) destroys the popup's own `WebContents`, the app is told, and the panel drops the tab. Closing the tab that opened it does the same.
- Adopting the `WebContents` of a popup Electron created as a _window_ is refused (`options.webContents is already attached to a window`), which is why the native window is never created in the first place.
- A popup starts at `about:blank` legitimately (a checkout writes its own form into the new window), so that one document is allowed alongside the `https:` the browser navigates to; everything else is refused.
- A popup is a second native view over a DOM panel, so the same visibility rules apply to it as to a tab's page: a full-window DOM surface, the thread switcher or an overlay over the panel keeps it off screen, and hiding it parks it offscreen instead of pausing it.
- The rail carries one tab per popup, in its own single-row strip (`BrowserPopupWindowContextTab`): the tab _is_ the window, so a window that ends stops appearing and its tab leaves the strip with it. Each tab closes its own window, the rail's far-right close ends every window the page on screen opened, and the tool closes itself with the last window rather than sitting there as an empty strip.
- The rail animates the width of its own track with a plain CSS transition (`src/renderer/lib/components/browser/BrowserView.svelte`), the same motion the workspace rail's track makes. It must not go back to a Svelte `css` transition: those wait for a zero-duration dummy animation's `finish` event before the real animation starts, and a renderer whose window is not visible never sends that event, which pinned the rail at its first keyframe `width: 0` and left the page beside it half open until the view remounted.
- The rail's popup panel places the popup's page by following the frame while the track opens, and re-follows it when the window becomes visible again, because a rail that opened while the window was in the background resumes its opening when the user comes back.
- Install permission request and permission check handlers on the browser session. Default deny; prompt for the exact origin and permission; support Allow once, Always allow for this site, and Deny. Start with camera, microphone, geolocation, notifications, HID, serial, USB, MIDI, screen capture, and filesystem access denied.
- Prevent silent downloads. A download always goes through the native save dialog and a safe filename, never lands in the repository by itself, and stays visible with progress and an explicit open/reveal action. See "Downloads" below for what happens when one is stopped, cancelled or left running at a quit.
- Redact browser URLs/query strings from general logs and diagnostics. Sensitive page titles should not enter agent context or telemetry.

### Session and profile storage

- Use a dedicated persistent `session.fromPath(...)` session, never `session.defaultSession` and never the same session as cloud authentication.
- Keep browser profile data under CodeInOven's config directory. Provide visible data size and one-click Clear browsing data / Delete profile actions.
- Do not duplicate cookies into `SecretVault`; Chromium's session store owns browser state. The application must not maintain a second cookie database.
- Browser profile identifiers are opaque random IDs. Profile display names and bookmarks may be stored through the atomic storage engine.
- Cookie access remains private to `BrowserWorkspaceService`. Do not expose a generic “get cookies” IPC method.
- On profile deletion, destroy every associated `webContents`, wait for session activity to close, clear session data, and then remove the profile directory through a recoverable/explicit workflow.

### Manual browsing versus agent control

The manual authenticated browser and an agent-controlled browser must be separate security products:

- **Manual profile:** persistent, human-controlled, may contain valuable authenticated sessions. Agents cannot inspect or operate it by default.
- **Agent profile:** ephemeral and thread-scoped by default, with no access to manual cookies. If persistent automation is added later, it needs a visible per-turn grant, domain scope, an activity indicator, an action audit trail, and immediate revoke/stop.
- Never solve agent automation by exposing Chrome DevTools Protocol or raw session cookies to arbitrary harnesses. If agent browser control is added, broker a narrow action API in main and bind grants to a thread and turn.
- Existing computer-use support should not implicitly acquire control of the main CodeInOven window merely because Browser is visible. That would make the agent capable of clicking app-level permission prompts or reading unrelated work. A controlled browser worker/window is safer for automation.

## Import policy

### Supported first

- Bookmark HTML import/export, with preview, deduplication, and explicit destination folder.
- Manual sign-in on sites in the CodeInOven browser profile.
- Optional CSV bookmark import only if a clear schema is defined. Do not import passwords from CSV.

### Do not ship as a baseline feature

- Copying an entire live browser profile directory.
- Reading browser cookie SQLite databases.
- Importing passwords, passkeys, payment data, extensions, history, autofill, or browser key material.
- Starting a user's regular browser with remote debugging enabled.

Raw profile copying is brittle because browser profile formats and Chromium versions are not backwards compatible; source databases may be locked; cookies and passwords are OS/browser encrypted; importing them expands platform permissions and turns CodeInOven into a credential-migration product. It also creates ambiguous ownership when the original browser and CodeInOven mutate the copied state independently.

If cookie migration remains a hard requirement after the browser workspace proves useful, treat it as a separate, opt-in project with one importer per supported browser/OS/version family, no background syncing, a pre-import risk disclosure, source-browser-closed checks, rollback, and security review. It should not gate the first release.

## Lifecycle and performance contract

### When unused

- Do not import or construct `BrowserWorkspaceService` at startup.
- Do not call `session.fromPath`, create a `WebContentsView`, register polling intervals, or warm browser data until the user opens Browser.
- Sidebar/navigation state may be plain Svelte data only. Persistent files on disk are acceptable; they consume no CPU/RAM.
- No background bookmark sync, favicon crawl, update loop, network request, or hidden renderer.

### When active

- Start with one live tab. Cap live tabs (recommended initial cap: 3); overflow tabs are serialized as URL/title and recreated on selection.
- Destroy closed tab `webContents` immediately. Do not merely hide them indefinitely.
- Stop page audio and present a visible indicator; default autoplay off for remote content. The indicator is implemented on the tab strip: a tab that is audible
  shows a speaker in place of its favicon, clicking it mutes that tab through
  `browser:setMuted`, and `BrowserPageState` carries `audible`/`muted` so the
  state is always main's answer rather than the renderer's assumption.
- A tab that holds a live microphone, camera or screen capture shows a recording
  indicator. Electron exposes no capture state for a `WebContentsView` and this
  design forbids a preload, so `browser/browser-service/browser-capture.ts`
  injects a track-counting `getUserMedia`/`getDisplayMedia` observer into each
  frame's own world over the same `executeJavaScript` boundary the labeled-dialog
  shim uses. The observer counts tracks only: it reads no stream, no media and no
  page data, and it gives page script no way to reach privileged APIs. The same
  state is what the two gates ask for, through
  `browser/browser-capture-report.ts`: a quit lists the tab on the
  close-confirmation prompt beside the working threads, and an unattended update
  install waits for the call to end instead of restarting through it, because a
  restart takes the user out of the meeting. A park lists the tab too: the backend
  keeps running, but the window's browser and its streams do not.
- Downloads are visible in the browser toolbar, not only in a menu: the button
  carries the count of unfinished downloads (running ones plus stopped ones
  waiting for a decision) and opens the list in normal layout flow.
  The page is a native view composited above the DOM, so the list takes layout
  space and resizes the view instead of floating over it, and each finished
  download can be revealed in the operating system's file manager.

- Use Chromium's natural site isolation. Track renderer crashes and unresponsive events without allowing them to crash or block the agent UI.
- Rate-limit browser-to-app metadata events (progress, title, favicon) so page churn cannot flood main/renderer IPC.
- Maintain a browser-specific memory budget and expose a small diagnostic snapshot: live tabs, webContents/process IDs, approximate memory, crash count, and profile disk size.

Important current constraint: the main application sets `backgroundThrottling: false` (`src/main/index.ts:701-708`). Electron documents that disabling throttling on one `webContents` affects other `webContents` in the same host window. Therefore inactive browser tabs must be destroyed/frozen explicitly, or the browser must use a separately hosted window/view architecture. Do not assume hidden `WebContentsView`s will become cheap automatically.

Suggested acceptance budgets, to be confirmed on target hardware:

| State                        | Runtime target                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Never opened this launch     | No browser session/view/process created; no browser timers or network                                         |
| Browser closed               | No browser renderer process; only persisted profile data and lightweight navigation state remain              |
| One simple page active       | No measurable agent stream/terminal latency regression; app main-process event-loop p95 regression under 5 ms |
| Dashboard stress page active | Agent output remains interactive; browser can be stopped independently within 1 second                        |
| Browser renderer crash/hang  | Agent runs and terminal stay alive; browser surface offers reload/recreate                                    |

Memory cannot have a universal fixed ceiling because websites control their own workload. Measure and publish representative baselines rather than promising zero impact.

## Downloads

One process-wide manager (`src/main/browser/browser-service/browser-downloads.ts`)
owns every download a browser tab starts, and it is deliberately not window-bound:
a window is parked to the menu bar and rebuilt on reopen, while a download
belongs to the session its page runs in and keeps running, a shared box jar
included. The manager holds the live items, the durable records, and one
`will-download` registration per session, keyed by partition rather than by
project so a box's jar is watched once however many contexts open it; a parked
window costs progress events and nothing else.

Records persist to `browser/downloads.json` through the storage engine, with the
same merge-on-write shape the browser permission memory uses, so a download is
still on screen with the action it can honour in the next run:

| State         | What it means                                                      | Actions                    |
| ------------- | ------------------------------------------------------------------ | -------------------------- |
| `progressing` | A live Chromium download; `paused` when the user paused it         | Pause/Resume, Cancel       |
| `interrupted` | Stopped, with bytes on disk; `resumable` when they can continue it | Resume, Start over, Remove |
| `cancelled`   | Stopped and discarded, as Chrome's own Cancel does                 | Start over, Remove         |
| `completed`   | The file is finished                                               | Open, Reveal, Remove       |

The file is shared state: more than one instance can run against one config root,
so a write re-reads it and merges this instance's records over it by id rather
than replacing the other instance's downloads with this one's view. A record this
instance dropped (the user removed it from the list) rides into that merge as a
tombstone, and the tombstone outlives a write that was already in flight when the
removal happened. That ordering matters: the write in flight carries a snapshot
from before the removal, and without the tombstone surviving it the merge would
put the record back and nothing would ever take it out again.

A removal that reaches the file has to reach the list the user is looking at as
well, and nothing else can carry it: a report of a download is a report _about_ a
record, so the record that was just dropped is the one no report can describe.
The manager therefore sends `browser:downloadRemoved` wherever it drops a record
on its own the user removes it, its project is forgotten, or the tracked list is
trimmed past its cap and the renderer's mirror deletes that row on the report.
The mirror is not written to optimistically: main is the one that decides a
removal (it refuses one for a download still running), and a row deleted on the
click would only come back on the next report.

The same reasoning covers the moment between a request and a download. _Start
over_ and _Resume_ ask Chromium for a download that takes a moment to exist, and
the row reads as downloading while it waits, so Cancel is the obvious thing to
reach for on a server that is not answering. The user's decision outlives the
request: a download that arrives after they stopped it is cancelled rather than
adopted back onto the row, and a request that never arrives leaves their stop in
place instead of restoring the state it was asked to continue from.

Three facts about Chromium's download stack shape the rest, all verified on
Electron 44 and kept honest by the code that reads them:

- A download's partial file is written at the path the save dialog chose, and
  Chromium deletes it when the download is cancelled or the process owning it
  exits. Pausing does not save it. A quit therefore pauses each running download,
  lets it settle, and _moves its bytes_ beside the target (`.codeinoven-part`,
  renamed rather than copied) before the records are written. Without that move a
  quit leaves a record with nothing to resume from, which is what "the download
  was gone after I closed the app" was.
- Resuming is Chromium's own resume (`session.createInterruptedDownload` plus
  `resume()`), which sends the range request with the validator the response
  already provided (`ETag`, else `Last-Modified`). The offset never exceeds what
  this app wrote, so a file that was longer before the download started cannot be
  mistaken for downloaded bytes, and a download whose total or validator
  Chromium never learned offers _Start over_ instead of an unsafe resume.
- `DownloadItem.getFilename()` is the name Chromium _suggests_ (the `download`
  attribute, a `Content-Disposition`, or the URL's last segment) and it keeps
  answering with that suggestion after the user renames the file in the save
  dialog: the chosen name only ever appears in `getSavePath()`. The path is
  therefore the truth as soon as it exists, and
  `src/main/browser/browser-service/browser-download-name.ts` reads the record's
  name from it. A record still without a path the dialog is open, or an older run
  wrote it before the answer keeps the suggestion until the next launch corrects
  it from the path the record holds.

A download whose bytes already add up to its declared total is settled as
completed: the last byte landed and only the completion event was lost.

### What a quit does to a running download

`BrowserDownloadManager.inFlight()` is the set a quit has to stop: every tracked
download with a live Chromium item, including one the user paused. The
close-confirmation prompt lists that set as its own section
(`src/main/bootstrap/quit-lifecycle.ts`, `CloseConfirmationModal.svelte`), next to
the working threads and the unsaved files, so a user who quits mid-download sees
what is about to stop before answering. Main supplies that half of the payload:
the renderer's mirror of the list only exists once the browser runtime chunk has
loaded, so it cannot be asked for downloads the user has not opened the browser to
see. A park keeps the backend alive and therefore keeps the download running, so
the section stays empty there.

The prompt says what closing means rather than what it costs: the download pauses,
its bytes stay on disk, and a server that serves ranges lets the next launch
continue it. The section is a snapshot taken when the close was requested, and it
never makes the app wait a second time: once the user answers, the quit pipeline
pauses whatever is running at that moment, so a download that finished while the
prompt was open is simply already finished, and one that started after the prompt
is paused like any other.

The one path that cannot keep the bytes is a process that dies without running the
shutdown pipeline: the quit failsafe's forced exit, a crash, or `SIGKILL`. Those
downloads keep their records and are offered _Start over_, because nothing moved
the partial file out of Chromium's reach.

## Tabs and the history they remember

A tab's Back/Forward stack lives in its `WebContentsView`, and the view is
deliberately destroyed rather than kept alive: hibernation frees a tab idle past
its window (and for a tab put to sleep by hand, immediately), parking takes a page
off screen, and a quit closes every view. Each of
those took the stack with it, so Back was always disabled on the tab the user came
back to. The stack is written down now.

`src/lib/browser/browser-tab-history.ts` holds the shape both processes agree on,
and `src/main/browser/browser-tab-history-store.ts` owns the file under the
config root's `state/` directory, beside the browsing history. The main process is
both reader and writer, because it is the only process that can read a stack off a
view and the only one that already sees all three commit points:

| Commit point                                            | What happens to the stack                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Parking a view (a switch to another surface)            | read off the view, queued for the coalesced write                               |
| Hibernating a tab (`browser:destroy` with `hibernated`) | read off the view, record kept, view closed                                     |
| Closing a tab (`browser:destroy` with `closed`)         | record dropped: a closed tab's history goes with the tab row                    |
| Quitting                                                | every open tab read, then the write awaited before `dispose()` closes the views |

Only the active entry keeps Chromium's `pageState` snapshot, and only when it fits
its bound whole, because that blob dwarfs the rest of an entry and a truncated one
is not a smaller snapshot but an invalid one. A stored stack is restored only into
the tab whose `(projectId, threadId)` wrote it, so one tab's history can never
appear behind another tab's Back button.

The browsing history the address bar and the History panel read is a separate,
bounded record, and it is scoped to the browser that made each visit
(`src/renderer/lib/stores/browser-history.svelte.ts`). The global browser and each
thread's browser keep their own list, so a page read inside a thread never appears
in the global browser's history or under its address palette, and a local project's
threads share one history because they already share one browser and one tab strip.
The global browser's list is durable (`browser:loadHistory` /
`browser:saveHistory`); a thread browser's lives for the renderer session and is
never written, so a thread's browsing never reaches app storage. It also outlives
the browser that made it: closing a thread browser's last tab and reopening it for
the same project, assistant or chat still offers what was read there, and quitting
the app is what drops it.

### Closing a tab that is asleep

The close chord belongs to the tab strip, and the strip is the renderer's. A
sleeping tab, a blank one, or one whose view the main process has not created yet
has no page, but it still has a row, so `Cmd/Ctrl+W` has to reach the renderer for
it exactly as it does for a live page. Two decisions make that true:
`consumeChromeShortcut` in `src/main/browser/browser-service.ts` claims the
strip's own actions (close, new, reopen, focus the address, find, toggle notes)
for a claimed tab even when main holds no view for it, and `handleCloseShortcut`
in `src/renderer/App.svelte` closes the browser's active tab while the standalone
browser view is the surface on screen. Without the first the chord fell through to
the application menu's "Close Window" and closed the app; without the second it
did nothing at all. Repeated presses empty the strip, and the view drops to its
empty state when the last tab goes.

### New tab on the new-thread chord

A browser reserves both the chord that opens a tab and the chord the rest of the
app uses to start a thread, so inside a browser a press of either has to open a
tab. `browser-new-tab` therefore carries `mod+t` and `mod+n` in the keymap, and
the browser claims both in `before-input-event`. Claiming `mod+n` is what stops it
travelling back to the app as a page-key replay of `nav-new-thread`: the
reserved-chord table in `appShortcutChords` drops every chord the browser already
answers, so the chord never reaches the renderer's new-thread handler from a page
or from the browser chrome. The action is forwarded as `new-tab`, which the strip
owns, so the tab joins the container the key was pressed in (a thread's sidebar
browser, the full screen overlay, or the global browser) rather than whichever
strip happens to be on screen. With no browser holding the keyboard, `mod+n`
keeps its app meaning and starts a new thread.

### Bookmarks

A bookmark is the user's own record rather than something the browser observed, so
it is editable: its title, its address, its icon, and its place in the list. It is
quick access to a page the user returns to, not an archive, which is what decides
the rest.

- **Its default icon is the page's own favicon, copied into the record when the page
  was saved** (`BrowserBookmark.favicon` in `src/lib/browser/browser-library.ts`).
  A copy and not a lookup: a saved page has to look like itself with the network
  down, so the icon cannot be something the renderer resolves later. A page saved
  from a surface that had no icon of its own (a history row) has its favicon asked
  for once, through the resolver every other favicon in the app uses, and written
  down when it answers; a page that comes back on screen with an icon the record
  never got fills itself in from that visit. The copy is bounded, because the whole
  list is rewritten on every change: a favicon past the bound is not stored at all,
  which loses a glyph rather than the bookmark. An icon the user chooses (a library
  SVG, a pasted SVG, a picked image) replaces it, in the same appearance vocabulary
  a project, a tab, a group and a box wear, and asking for the page's own icon back
  drops it again.
- **The list's order is the stored order.** The parser preserves it instead of
  sorting by `createdAt`, which is what makes a move durable. One reordering
  primitive (`moveBefore`) serves both the panel's drag and its move commands.
- **No indicator marks it.** The rail states the tool and nothing else: a user who
  saved a page did so to get to it, not to be told it is there, so there is no
  count badge and no count on the tool's label. Downloads keep theirs, because that
  one reports work in flight.

## UI shape

Browser should be an optional top-level workspace reachable from the primary sidebar/header, lazy-loaded like other major surfaces. It should not replace the project sidebar or embed permanent controls into every thread.

Minimum browser chrome:

- back, forward, reload/stop;
- address/search field with clear origin/security display;
- bookmark current page and bookmark drawer;
- profile/data controls;
- permission/download prompt area;
- close browser workspace (“Stop browser”) that clearly releases runtime resources.

When Browser is active, agent work continues in the background and its status remains visible through existing global indicators. Switching back must be instant and must not rehydrate the agent workspace.

## Delivery plan

### Phase 0: Spike and measurement (2-4 engineering days)

- Create a disposable `WebContentsView` from main with a temporary, in-memory session.
- Prove bounds synchronization, focus/keyboard behavior, navigation, popup interception, permission denial, crash isolation, and teardown.
- Measure agent streaming and terminal responsiveness while loading a representative heavy deployment dashboard.
- Decide whether the same-window host is acceptable given the existing background-throttling setting.

Exit gate: closing the spike leaves no browser renderer process; an unresponsive/crashed page does not affect a running agent turn.

### Phase 1: Secure manual browser MVP (1-2 engineering weeks)

- Main-process `BrowserWorkspaceService`, typed IPC, main view/navigation entry, one persistent profile, one live tab.
- HTTPS navigation, origin display, popup policy, permission default-deny, production DevTools policy, crash/reload UX, clean disposal.
- Manual sign-in and bookmark HTML import/export.
- Clear browsing data, delete profile, and storage-size visibility.
- Focused tests for URL validation, sender validation, lifecycle idempotency, partition resolution (a context's own jar versus a box's shared jar), permissions, popup policy, and teardown.

Exit gate: external security review of the remote-content boundary and packaged-app smoke tests on macOS, Windows, and Linux.

### Phase 2: Usability and bounded tabs (about 1 engineering week)

- Small capped tab model, sleeping/serialized inactive tabs, download manager (delivered; see “Downloads”), per-origin permission settings, session restore, keyboard shortcuts, accessibility.
- Performance telemetry kept local and privacy-redacted.

Exit gate: documented resource budgets hold during simultaneous terminal output, one agent stream, and representative dashboards.

### Phase 3: Optional agent browser (separate project)

- Ephemeral thread-scoped profiles, explicit grants, domain boundaries, audit events, stop/revoke, and human-visible control state.
- Do not reuse the manual authenticated profile by default.

## Principal risks and mitigations

| Risk                                             | Consequence                                      | Required mitigation                                                                                                            |
| ------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Remote site compromises guest renderer           | Attempted jump into desktop privileges           | Sandboxed `WebContentsView`, no preload/Node/IPC, current Electron, strict navigation/window policy                            |
| Cookies become accessible to agents/app UI       | Account takeover                                 | Separate manual profile; no cookie IPC/export/logging; explicit future grants only                                             |
| Profile import breaks or corrupts data           | Lockout/data loss and ongoing compatibility debt | No raw profile copy; bookmark standards + manual sign-in                                                                       |
| Heavy dashboards degrade agent work              | Poor core experience                             | On-demand construction, live-tab cap, explicit stop/destroy, stress budgets and diagnostics                                    |
| OAuth/passkey/site incompatibility               | Users cannot sign in everywhere                  | Compatibility matrix, OS-browser fallback, never weaken sandbox to “fix” a site                                                |
| Popups/downloads/permissions escape policy       | Unexpected files/devices/windows                 | Main-owned prompt and allowlist policies, default deny                                                                         |
| Browser feature expands into a full Chrome clone | Permanent product/maintenance drag               | Keep scope to authenticated dashboard access; no extension ecosystem, password manager, sync engine, or general browser parity |

## Go/no-go recommendation

**Go** for the Phase 0 spike and a narrow manual-browser MVP. **No-go** for raw cookie/profile copying and for sharing the user's authenticated manual session with agents.

The feature avoids technical debt if the product promise remains: “a secure, disposable-in-memory browser surface with a dedicated persistent login profile for managing web dashboards.” It becomes technical debt if the promise becomes: “import and behave exactly like the user's existing browser” or “let every agent inherit the user's browser identity.”

## Primary references

- [Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security)
- [Electron `WebContentsView`](https://www.electronjs.org/docs/latest/api/web-contents-view)
- [Electron session partitions](https://www.electronjs.org/docs/latest/api/session)
- [Electron cookies API](https://www.electronjs.org/docs/latest/api/cookies)
- [Electron `<webview>` warning](https://www.electronjs.org/docs/latest/api/webview-tag)
- [Chromium profile compatibility warning](https://www.chromium.org/administrators/policy-list-3/user-data-directory-variables/)
