import { authoredWorkCritiqueTool } from './authored-work-critique-tool'
import { designMotionTools } from '../../design/design-motion-tools'
import type {
  HarnessUtilityBinding,
  ResolvedUtility,
  UtilityDefinitionFor
} from '../../../lib/types'
import { GATEWAY_TOOLS, gatewayToolForModel, initialGatewayTools } from '../../../lib/gateway-tools'
import { withActionSummaryAdvice, withActionSummarySchema } from '../../../lib/tool-action-label'
import { workRootForKind, type WorkRoots } from '../../../lib/design/work-roots'
import { GATEWAY_UTILITY_ID_PREFIX } from '../../../lib/utility-ids'
import type { McpTool } from '../../agents/mcp-stdio-client'
import { BROWSER_WAIT_MAX_TIMEOUT_MS } from '../../browser/browser-service/browser-agent-page'
import { videoStudioTools } from '../../video/video-studio-tools'

export const BRIDGE_SCRIPT_PATH = 'runtime/utility-gateway/bridge.mjs'

/**
 * Environment variable the bridge re-reads its turn token from, once per call.
 *
 * A harness can spawn the gateway server once and keep it for a whole session
 * (ACP launches its MCP servers at session creation, OpenCode V2 keeps its turn
 * server while background work was started in it). That server's environment is
 * frozen at its launch, so a token carried in the environment alone pins it to
 * the turn that started it and refuses every later turn   a steer, or the turn
 * opencode begins itself when the background command reports back. Point the
 * bridge at a file instead and the same process follows the live gateway.
 */
export const GATEWAY_TOKEN_FILE_ENV = 'CODEINOVEN_UTILITY_BRIDGE_TOKEN_FILE'

/**
 * Environment variable the bridge re-reads its whole endpoint from, once per call.
 *
 * The token file heals a server that outlived its turn. It is not enough: the URL
 * a server was spawned with is frozen too, and the app can end up listening on a
 * different loopback port (a restarted instance resuming the same thread, a
 * sibling instance taking the session over). A bridge still pointed at the old
 * port fails every call with a bare "fetch failed" while the app is perfectly
 * healthy. The endpoint file carries `{ url, token, timeoutMs }`, so the same
 * process follows the live listener as well as the live turn.
 */
export const GATEWAY_ENDPOINT_FILE_ENV = 'CODEINOVEN_UTILITY_BRIDGE_ENDPOINT_FILE'

/**
 * Where one session's gateway token is published, beside the bridge script.
 *
 * Keyed by the session, not the turn: the whole point is a path a long-lived
 * server can keep pointing at while the turn behind it changes. It is rewritten
 * every turn, so it is deliberately not removed with the turn it belongs to.
 */
export function gatewayTokenFilePath(sessionId: string): string {
  return `${BRIDGE_SCRIPT_PATH}.${sessionId}.token`
}

/**
 * Where one session's gateway endpoint is published, beside the token file.
 *
 * Separate file, same reason: a bridge built before this existed still reads the
 * token file as plain text, so the two coexist instead of one format breaking the
 * other. Both are rewritten on every turn and neither is removed with the turn.
 */
export function gatewayEndpointFilePath(sessionId: string): string {
  return `${BRIDGE_SCRIPT_PATH}.${sessionId}.endpoint.json`
}

/**
 * Where one turn's env launcher lives, beside its gateway script.
 *
 * A storage key, so it is always built with forward slashes; the storage engine
 * resolves it to a platform path.
 */
export function envLauncherScriptPath(turnId: string): string {
  return `${BRIDGE_SCRIPT_PATH}.${turnId}.env.mjs`
}

/**
 * Absolute cap on one gateway call, enforced by the bridge itself.
 *
 * The harness's own request timeout is the real lifetime bound, because it also sends
 * `notifications/cancelled` when it gives up, and the bridge aborts the named call on that
 * signal. This cap exists only so a client that never cancels cannot leave a call pending
 * forever, so it sits far above the longest legitimate app-side operation (a secret card
 * waiting on a human) and never cuts a live call short.
 */
export const GATEWAY_BRIDGE_CALL_CAP_MS = 15 * 60 * 1000

/** Environment variable the bridge reads its call cap from. */
export const GATEWAY_BRIDGE_CALL_CAP_ENV = 'CODEINOVEN_UTILITY_BRIDGE_CALL_CAP_MS'

/** Turn identity the app-owned gateway utility needs; UtilityTurnRequest satisfies it. */
export interface GatewayTurnContext {
  harnessId: string
  projectId: string
  threadId: string
}

/**
 * The page an operation works on.
 *
 * Shared by every browser tool so the wording of the choice exists once: the
 * agent's own offscreen page, the page this conversation's thread browser resolved
 * for the agent, or the page that browser is showing right now.
 */
const PAGE_TARGET_FIELD = {
  type: 'string',
  enum: ['user', 'strip', 'agent', 'tab'],
  description:
    'Which page to work on: "agent" for a page you opened, "user" for the page this conversation\u2019s thread browser resolved for you (it stays yours while the tab lives, even when the user or another conversation moves the browser elsewhere), "strip" for whatever that browser is showing right now, "tab" for the tab you name in tabId. "strip" follows the user\u2019s own tab switches, so it can move between two calls and the result says so when it did; open a page of your own and use "agent" when the work must survive that. Defaults to your own page when you have one, and to page "user" otherwise.'
}

/**
 * The tab a `page: "tab"` call works on.
 *
 * Tabs are named by the ids `tabs` reports, which is how an agent reads a page the
 * user has open without taking it over: every tab the browser has mounted is
 * visible, labelled with who it belongs to, and readable. A page you did not open
 * stays read-mostly exactly as the user\u2019s own page does.
 */
const TAB_TARGET_FIELD = {
  type: 'string',
  description:
    'The id of the tab to work on, as the `tabs` operation reports it. Needed with page "tab"; ignored otherwise.'
}

/** The page-selection fields every page operation carries. */
const PAGE_TARGET_FIELDS = { page: PAGE_TARGET_FIELD, tabId: TAB_TARGET_FIELD }

/** The element an action addresses, by the reference a snapshot reported. */
const REF_FIELD = {
  type: 'string',
  description:
    'The ref a snapshot reported for the element, such as "r12", or "f2r7" for an element inside frame 2. Acts on exactly the element that was read, in the document it was read from; use it or selector.'
}

/** The element an action addresses, by CSS selector. */
const SELECTOR_FIELD = {
  type: 'string',
  description: 'A CSS selector, including the unique selectors a snapshot reports. Use it or ref.'
}

/**
 * The document an action addresses, when no ref names it.
 *
 * A ref already carries the frame it came from, so this exists for the cases a
 * selector cannot express: the snapshot's `frames` list numbers every document
 * the page is made of, and a bare selector, an expression, or a scroll is pointed
 * at one of them with this.
 */
const FRAME_FIELD = {
  type: 'number',
  description:
    'The frame a snapshot listed, for an element you name by selector instead of ref. A ref already says which frame it came from, so this is only needed with a bare selector, or with evaluate, wait and scroll when they work on an embedded document. Defaults to the page\u2019s own document.'
}

export const BROWSER_UTILITY_TOOLS: McpTool[] = [
  {
    name: 'tabs',
    description:
      'List every tab this browser has open, with the id, address, title, who it belongs to and which one is on screen. This is how you see what the user has open instead of guessing: each row is labelled "agent" (a page you opened), "user" (a tab the user opened or the page this conversation was given), "assistant" (a browser tab\u2019s own conversation) or "work" (a design, preview or composition page), and reports whether it is the active tab and whether it is the default target of this call. Pass the id to any operation with page "tab" and tabId to read it: a page you did not open is readable, not writable, exactly as the user\u2019s own page is. The list is read-only and costs nothing. It also names a page this conversation was given that is not mounted yet, so you know it exists before reaching for it.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'downloads',
    description:
      'List the files this conversation\u2019s browser pages downloaded, with the path each one landed on, its state, bytes received and any error. A download a page you are driving starts is saved silently into this conversation\u2019s scratch folder under downloads/ (inside .cio/tmp) with no save dialog, so this is how you find the file you just asked for: start the download (click the link, or run the flow that triggers it), then read the saved path here. Nothing is opened or shown to the user; a file still transferring reports state "progressing".',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'open',
    description:
      'Go to an http(s) URL in this conversation\u2019s own browser page, in the box (cookie jar) the thread browser is using, so a session the user signed in there is the one the page runs in. It is a page, not a pile of them: this conversation has one, so opening again navigates it rather than adding another, and the answer says reuse "navigated" when that is what happened. Opening the address the conversation is already showing returns the page it already has (reuse "already-open") instead of a second copy of the same site. Use navigate to change page once you have one, and open when you have no page yet. The page is mounted offscreen at a real viewport, so it loads, runs and can be read even while the user views another project or thread. Background is the default. Pass attention "focus" only when background interaction cannot accomplish the task.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        attention: {
          type: 'string',
          enum: ['focus', 'background'],
          description:
            'background (default) keeps the tab offscreen without interrupting the user; focus remains available when background interaction cannot accomplish the task.'
        },
        fresh: {
          type: 'boolean',
          description:
            'Open a page of your own even when this conversation already shows that address. Without it, opening the page the conversation is on adopts that page, which keeps one copy of a site in the browser instead of two.'
        }
      },
      required: ['url'],
      additionalProperties: false
    }
  },
  {
    name: 'preview',
    description:
      'Serve a file or folder from this conversation\u2019s own workspace on a loopback origin the app owns, and return its http URL. This is how a page you wrote yourself becomes a page you can open: the browser only navigates http(s) and a chat\u2019s folder has no server, so without this a file you saved has no address at all. It is not a substitute for the app\u2019s own previews of design, prototype, video or a dev server, which already have their URL. Pass path relative to the workspace root (.cio/tmp/report.html or .cio/tmp/site); omit it to serve the root. The answer carries url and root, and the folder stays served for this conversation, so open the url and then read it with snapshot, screenshot or console. It never leaves this conversation\u2019s folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'A file or folder inside this conversation\u2019s workspace, e.g. .cio/tmp/report.html. Defaults to the workspace root.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'viewport',
    description:
      'Set the viewport this thread browser tab is laid out at while it runs offscreen, for checking responsive layouts. Give a preset or explicit width and height. A tab the user is currently viewing keeps the on-screen size and uses this viewport once it is offscreen again. The page the user is on is laid out at the width of their browser panel while they watch it, which is narrow, so a console or gallery whose desktop layout only exists at desktop widths (a store console and its screenshot editor, for example) is incomplete there until you set a desktop viewport: that size then holds for as long as the tab is offscreen, however wide or narrow the user had it, until you change it.',
    inputSchema: {
      type: 'object',
      properties: {
        preset: {
          type: 'string',
          enum: ['phone', 'phone-large', 'tablet', 'laptop', 'desktop']
        },
        width: { type: 'number' },
        height: { type: 'number' },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'snapshot',
    description:
      'Read the page: its title, URL, visible text, scroll position, and every element you could act on, in every document the page is made of. Each element reports a ref (pass it back as ref), its unique CSS selector, its live value, checked state, disabled state, accessibility state and its box on screen, so you can see a form exactly as it stands before you fill it. It reads what a flat query cannot: elements drawn inside open shadow roots (web components, Fluent UI, the Azure portal and most design systems) report shadow: true with a selector across the boundary (host >>> inner) and work with every operation, and SVG icons, charts and clickable divs with no role are included. A page renders much of its real content inside frames (a portal blade, a payment form, a chat widget), so the snapshot reads those too: their elements carry a ref prefixed with the frame (f2r7) and work with every operation exactly as a page-level ref does, and the frames list names each document that was read, with the text of every embedded one. Open menus, picker lists and dialogs are listed under layers with the ref of their container, which is how a control that only exists while a layer is open is reached. An answer too large to show whole drops page prose and hidden elements first and says what it left out; read one frame with frame to see that document in full, or read one element in full with query. The page this conversation\u2019s thread browser resolved for you is readable with page "user", and page "strip" reads whatever that browser shows now; the default reads your own page. Auto Review allows recognized browsing actions and asks before consequential or unknown ones: call the operation and let the app enforce approval rather than asking the user yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        frame: FRAME_FIELD,
        interactiveOnly: {
          type: 'boolean',
          description:
            'Report only elements a person could act on (default true). Pass false to also see labels, images and canvases.'
        },
        pointerTargets: {
          type: 'boolean',
          description:
            'Also report elements that are clickable only because they draw a pointer, such as a chart point, an SVG group or a clickable div with no role. This reads computed style for every node, so pass it when a page is driven by such elements and the ordinary read looks incomplete.'
        },
        maxElements: {
          type: 'number',
          description: 'Elements to report, up to 1000. Defaults to 300.'
        },
        text: {
          type: 'boolean',
          description:
            'Pass false to leave the visible page text out when you only need the elements.'
        },
        maxText: {
          type: 'number',
          description: 'Characters of visible page text to report, up to 40000. Defaults to 20000.'
        },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'query',
    description:
      'Read one element, or a matching set of them, in full: every attribute it carries, any property by name (dotted paths allowed, such as scrollHeight or ownerDocument.title), any computed style value, its accessibility description (role, name, description, every aria state), its box, its text and its markup. Use it when a snapshot\u2019s summary is not enough, or to read something a snapshot never describes: a data attribute, a custom element\u2019s state, a layer\u2019s geometry, the reason a control looks disabled. It reads through shadow roots and settles a floating layer by naming it. Read only: it changes nothing.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF_FIELD,
        selector: {
          type: 'string',
          description:
            'A CSS selector, including the deep selectors a snapshot reports (host >>> inner). Combine with scope to search inside one element only.'
        },
        text: {
          type: 'string',
          description: 'Report elements whose own text contains this, case-insensitively.'
        },
        role: {
          type: 'string',
          description: 'Report elements with this role, such as dialog, listbox, option or img.'
        },
        tag: {
          type: 'string',
          description: 'Report elements with this tag name, such as svg, path or custom-element.'
        },
        scope: {
          type: 'string',
          description: 'Search only inside this element, by ref or selector.'
        },
        frame: FRAME_FIELD,
        limit: {
          type: 'number',
          description: 'Elements to report, up to 500. Defaults to 20.'
        },
        maxText: {
          type: 'number',
          description: 'Characters of each element\u2019s text, up to 40000. Defaults to 500.'
        },
        attributes: {
          type: 'boolean',
          description: 'Report every attribute (default true).'
        },
        properties: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Properties to read, by name; a dotted path reads into an object (ownerDocument.title). Up to 24.'
        },
        style: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Computed style values to read, such as display, position, z-index or pointer-events. Up to 24.'
        },
        accessibility: {
          type: 'boolean',
          description:
            'Report the accessibility description: role, name, description, every aria state, focusability (default true).'
        },
        allProperties: {
          type: 'boolean',
          description:
            'List every property name the element exposes and the primitive values among them, for when you do not know what to ask for.'
        },
        pointerTargets: {
          type: 'boolean',
          description:
            'With no other selector, report elements that are clickable only because they draw a pointer.'
        },
        outerHtml: {
          type: 'number',
          description:
            'Characters of each element\u2019s markup to return, up to 8000. Defaults to none.'
        },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'run',
    description:
      'Run a sequence of browser operations in one call and get one compact result per step. This is how a whole flow costs one round trip instead of one per click: steps run in order against the same page, each step is an ordinary operation with the same real input and the same approval, and a step that fails stops the run by default so nothing lands on a page that is not the one you wrote against. Reach for it whenever a flow is more than one action: fill a form, open a picker and choose an option, submit and wait for the result. Prefer this over one operation per message, which is the slowest and most expensive way to drive a page.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 40,
          description:
            'Operations to run in order. Each step is {"op": "click", ...that operation\u2019s own input}, so {"op": "type", "ref": "r4", "text": "Lagos"} or {"op": "wait", "selector": "#done"}. Any operation except run may be a step, and snapshot or query as a step reads the page between actions without a second call.',
          items: {
            type: 'object',
            properties: {
              op: {
                type: 'string',
                enum: [
                  'snapshot',
                  'query',
                  'click',
                  'type',
                  'press',
                  'select',
                  'check',
                  'mouse',
                  'drag',
                  'scroll',
                  'wait',
                  'evaluate',
                  'navigate',
                  'reload',
                  'viewport',
                  'upload',
                  'screenshot'
                ],
                description: 'The operation this step runs.'
              }
            },
            required: ['op'],
            additionalProperties: true
          }
        },
        stopOnError: {
          type: 'boolean',
          description:
            'Stop at the first failing step (default true). Pass false to run every step and report each failure.'
        },
        ...PAGE_TARGET_FIELDS
      },
      required: ['steps'],
      additionalProperties: false
    }
  },
  {
    name: 'click',
    description:
      'Click an element as a pointer does: a real move, press and release through the browser\u2019s input pipeline, so hover, focus, caret and pointer handlers all run. It works on anything the page drew, including SVG paths and icons and controls inside a web component\u2019s shadow root, because a click inside one lands where the pointer would and is not reported as covered by its own host. When another layer really is over the element, the pointer is moved away once so a hover card, tooltip or stray menu can clear, and the answer names what covered it; if a real pointer still cannot reach it, the element\u2019s own handler is used instead and the result says so (via "pointer" or "dom"). On the thread browser\u2019s page (page "user" or "strip") the click is reviewed before it happens.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF_FIELD,
        selector: SELECTOR_FIELD,
        frame: FRAME_FIELD,
        clickCount: { type: 'number', description: '1 for a click, 2 for a double click.' },
        modifiers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Held modifiers: shift, control, alt, meta.'
        },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'type',
    description:
      'Typing into a picker (an aria combobox, a portal\u2019s region or resource field) chooses the matching option it offers instead of leaving text it would discard, and reports what was chosen or the options it had. Type into an input, textarea, or editable element, and report the value the page actually kept. The text arrives as real keystrokes, down, character and up through the browser\u2019s own input pipeline, so a page\u2019s keydown handlers, a search-as-you-type box and a rich editor all see it. Replaces the value unless append is true. Text longer than 200 characters, or text with a line break (Enter would submit the form), is inserted in one step instead, and the result says which happened. Pass submit true to press Enter afterwards.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF_FIELD,
        selector: SELECTOR_FIELD,
        frame: FRAME_FIELD,
        text: { type: 'string' },
        append: {
          type: 'boolean',
          description: 'Add to what is already in the field instead of replacing it.'
        },
        submit: {
          type: 'boolean',
          description: 'Press Enter in the field after typing, without a separate press call.'
        },
        ...PAGE_TARGET_FIELDS
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'press',
    description:
      'Press a key, or repeat one, through the browser\u2019s input pipeline so the page sees a trusted key. Focus the target first by passing its ref or selector; without one the press lands on whatever holds focus.',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description:
            'The key: Enter, Tab, Escape, Space, Backspace, Delete, Home, End, PageUp, PageDown, ArrowUp/Down/Left/Right, F1 to F24, or one character.'
        },
        ref: REF_FIELD,
        selector: SELECTOR_FIELD,
        frame: FRAME_FIELD,
        modifiers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Held modifiers: shift, control, alt, meta.'
        },
        times: { type: 'number', description: 'Repeat count, up to 20. Defaults to 1.' },
        ...PAGE_TARGET_FIELDS
      },
      required: ['key'],
      additionalProperties: false
    }
  },
  {
    name: 'select',
    description:
      'Choose an option of a select element by value, by visible label, or several at once for a multiple select, and report the selection the page kept. On an unmatched value the answer lists the options, so pick from what is actually there. A picker that is not a select (a portal\u2019s resource or region field, an aria combobox owning a listbox) is chosen the way a person chooses it: the control is opened, the value is typed so its own filter runs, and the matching option is clicked. That is the only sequence such a control keeps, because the text typed into it is a query rather than a value.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF_FIELD,
        selector: SELECTOR_FIELD,
        frame: FRAME_FIELD,
        value: { type: 'string', description: 'The option value, or its visible label.' },
        label: { type: 'string', description: 'The option\u2019s visible label.' },
        values: {
          type: 'array',
          items: { type: 'string' },
          description: 'Several option values, for a multiple select.'
        },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'check',
    description:
      'Tick or untick a checkbox, radio, or role switch, and report the state the page kept.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF_FIELD,
        selector: SELECTOR_FIELD,
        frame: FRAME_FIELD,
        checked: { type: 'boolean', description: 'false to untick; defaults to true.' },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'mouse',
    description:
      'Move, hover, press, release, or click the pointer at a point in the page, through the browser\u2019s input pipeline, and leave a visible cursor where it acted so a screenshot shows it. Aim at an element with ref or selector, or at explicit x and y. A drag is the separate drag operation; use wheel with deltaY to scroll at a point.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['move', 'hover', 'click', 'down', 'up', 'wheel'],
          description: 'What the pointer does. Defaults to click.'
        },
        ref: REF_FIELD,
        selector: SELECTOR_FIELD,
        frame: FRAME_FIELD,
        x: {
          type: 'number',
          description: 'Point x in page pixels, used when no element is named.'
        },
        y: {
          type: 'number',
          description: 'Point y in page pixels, used when no element is named.'
        },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: { type: 'number', description: '1 for a click, 2 for a double click.' },
        deltaX: { type: 'number', description: 'Horizontal wheel delta, for action "wheel".' },
        deltaY: { type: 'number', description: 'Vertical wheel delta, for action "wheel".' },
        modifiers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Held modifiers: shift, control, alt, meta.'
        },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'drag',
    description:
      'Drag from one point to another through the browser\u2019s input pipeline, moving in steps so a slider, sortable list, canvas or drop target follows the same path a hand would. Give from and to as {ref} or {selector} or {x, y}.',
    inputSchema: {
      type: 'object',
      properties: {
        from: {
          type: 'object',
          description:
            'Start: {ref}, {selector, frame}, or {x, y, frame}, with frame as a snapshot listed it.'
        },
        to: {
          type: 'object',
          description:
            'End: {ref}, {selector, frame}, or {x, y, frame}, with frame as a snapshot listed it.'
        },
        modifiers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Held modifiers: shift, control, alt, meta.'
        },
        ...PAGE_TARGET_FIELDS
      },
      required: ['from', 'to'],
      additionalProperties: false
    }
  },
  {
    name: 'scroll',
    description:
      'Scroll the page, bring an element into view, or jump to the top or bottom, and report where the page ended up. A container that scrolls on its own is scrolled by naming it with ref or selector.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: REF_FIELD,
        selector: SELECTOR_FIELD,
        frame: FRAME_FIELD,
        to: { type: 'string', enum: ['top', 'bottom'] },
        deltaX: { type: 'number', description: 'Horizontal distance in pixels.' },
        deltaY: { type: 'number', description: 'Vertical distance in pixels. Defaults to 600.' },
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'wait',
    description:
      "Wait, in the page, until a condition holds or the time is up: an element appears, an element goes away, text appears, the address changes, or the visible text changes from what it is now. Reading state is easier than guessing with a fixed pause, and a timeout answers with what the page looked like rather than failing the call. changed with a selector waits for that element's text to change, which is how you poll a live conversation for a reply.",
    inputSchema: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description:
            'Wait for this element to be present and visible. With changed, the element whose text must change.'
        },
        gone: { type: 'boolean', description: 'With selector: wait for it to disappear.' },
        visible: {
          type: 'boolean',
          description: 'false with selector: wait for it to exist even if hidden.'
        },
        changed: {
          type: 'boolean',
          description:
            'Wait for the visible text to become different from what it was when the wait started, on the whole page or on the selector. Use it to wait for the next message in a chat.'
        },
        text: { type: 'string', description: 'Wait for this text to appear in the page.' },
        urlIncludes: { type: 'string', description: 'Wait for the address to contain this.' },
        timeoutMs: {
          type: 'number',
          description: `Up to ${BROWSER_WAIT_MAX_TIMEOUT_MS}. Defaults to 5000.`
        },
        frame: FRAME_FIELD,
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'evaluate',
    description:
      "Run an expression in the page and return its value. This is the escape hatch for what the element operations do not cover: reading state a snapshot does not describe, dispatching a page\u2019s own API, or measuring layout. The expression runs with the page toolkit on the global as __cio, so it can reach the same deep DOM layer the operations use: __cio.deep('selector') finds an element inside a shadow root, __cio.all('selector') returns every match, __cio.ref('r7') resolves a reference a snapshot reported, __cio.layers() names the floating layers on screen, __cio.describe(el) describes an element, __cio.hit(x, y) is the deep hit test and __cio.click(el) is the composed DOM click. A promise is awaited, and an element returned by the expression is reported as its selector and ref. It reaches the page exactly as its own script would, so it is reviewed before it runs on the page the user is on.",
    inputSchema: {
      type: 'object',
      properties: {
        expression: {
          type: 'string',
          description:
            'JavaScript evaluated in the page. The last expression\u2019s value is returned; a promise is awaited. Example: document.title'
        },
        frame: FRAME_FIELD,
        ...PAGE_TARGET_FIELDS
      },
      required: ['expression'],
      additionalProperties: false
    }
  },
  {
    name: 'upload',
    description:
      'Hand files to a file input on the current browser page. This fills the input only; it does not submit the form. Pass the absolute paths of the files the page should receive: they are attached directly, and no file chooser is ever opened, because a chooser is a window on the user\u2019s screen that they did not ask for and cannot answer for you. In Auto Review the file list goes to the user as a permission card (the site, the page and every path shown), so a file outside the conversation\u2019s own workspace waits for their answer; Full Access and Oven Mode skip that card. An input inside a frame is filled in that frame, so a portal blade\u2019s upload works the same way; that path carries the bytes inside the frame and refuses more than 16 MB at once.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: {
          type: 'string',
          description:
            'CSS selector for an input[type="file"]. Defaults to the first file input on the page.'
        },
        frame: FRAME_FIELD,
        paths: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 10,
          description:
            'Absolute local file paths, exactly the files the input should receive. Required: an upload with no paths is refused rather than opening a chooser.'
        },
        ...PAGE_TARGET_FIELDS
      },
      required: ['paths'],
      additionalProperties: false
    }
  },
  {
    name: 'navigate',
    description:
      'Navigate the current in-app browser tab to an http(s) URL. Navigating the thread browser\u2019s page (page "user" or "strip") is reviewed first: it moves the page the user is reading, not the tab they have in front of them.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        ...PAGE_TARGET_FIELDS
      },
      required: ['url'],
      additionalProperties: false
    }
  },
  {
    name: 'screenshot',
    description:
      'Capture the page as an image. That is how you see what a person sees: layout, disabled states, error text under a field, where the agent cursor is. Pass fullPage for a long page, or a ref/selector for one element, and the crop is rendered at the same size budget as a viewport capture. A page unchanged since the previous capture is reported as unchanged rather than sent again; pass {"force":true} to capture it regardless.',
    inputSchema: {
      type: 'object',
      properties: {
        force: {
          type: 'boolean',
          description: 'Capture even when the page is unchanged since the previous screenshot.'
        },
        fullPage: {
          type: 'boolean',
          description: 'Capture the whole document, not just the visible viewport.'
        },
        ref: REF_FIELD,
        selector: {
          type: 'string',
          description: 'Capture only this element, by the selector a snapshot reported.'
        },
        frame: FRAME_FIELD,
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'reload',
    description: 'Reload the current page.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  },
  {
    name: 'console',
    description:
      'Read console messages and browser runtime errors from the page being worked on. The thread browser\u2019s own page is readable with page "user"; page "strip" reads whatever that browser shows now.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PAGE_TARGET_FIELDS
      },
      additionalProperties: false
    }
  }
]

/** The agent names completed steps, not every keystroke or tool call. */
function authoredWorkCheckpointTool(): McpTool {
  return {
    name: 'checkpoint',
    description:
      'Save a durable, named step for one screen. Call before editing an existing screen and after each major section, title, image, navbar or scene change, before starting the next step. Unchanged content creates no duplicate snapshot. When Git tracks this folder, reports that Git owns history and creates no app snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Project-relative authored-work folder.' },
        entry: {
          type: 'string',
          description: 'Screen entry relative to that folder, such as index.html or creator.html.'
        },
        label: {
          type: 'string',
          minLength: 1,
          maxLength: 160,
          description:
            'Short user-facing description of the completed step, such as Hero title updated.'
        }
      },
      required: ['directory', 'entry', 'label'],
      additionalProperties: false
    }
  }
}

/**
 * Operations of the app-owned design capability (`cio:design`).
 *
 * These operations are things the agent cannot do with its own tools: show
 * the design on the app's own origin, save a named checkpoint, and turn a
 * generated asset into a file beside the design. Looking at the result is
 * deliberately not repeated here: the browser capability already owns
 * screenshots, viewports and console reads, and the docs point at it.
 */
export function designUtilityTools(roots: WorkRoots): McpTool[] {
  const designRoot = workRootForKind(roots, 'design')
  return [
    ...designMotionTools(),
    {
      name: 'read-contract',
      description:
        'Read existing DESIGN.md or DESIGNS.md, case-insensitively, at root, apps and src. Root takes precedence. No recursive search.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
      name: 'extract-reference',
      description:
        'Measure visible typography, area-weighted colours, component spacing and logo references from a user-named web page in an isolated renderer. Returns measured facts for a lightweight design contract.',
      inputSchema: {
        type: 'object',
        properties: { url: { type: 'string', maxLength: 4096 } },
        required: ['url'],
        additionalProperties: false
      }
    },
    {
      name: 'lint',
      description:
        'Run bounded craft checks over one authored HTML screen off the main thread. Returns concrete rules and source lines; visual judgement belongs in critique.',
      inputSchema: {
        type: 'object',
        properties: { directory: { type: 'string' }, entry: { type: 'string' } },
        required: ['directory', 'entry'],
        additionalProperties: false
      }
    },
    authoredWorkCritiqueTool(),
    {
      name: 'write-contract',
      description:
        'Generate a root DESIGN.md and preserve existing matching contracts as timestamped old-file backups. Only use when the user requested contract generation.',
      inputSchema: {
        type: 'object',
        properties: { markdown: { type: 'string', minLength: 1, maxLength: 131072 } },
        required: ['markdown'],
        additionalProperties: false
      }
    },
    authoredWorkCheckpointTool(),
    {
      name: 'history',
      description:
        "Read a design folder's timeline: the points it has held, what each one changed, which point the folder sits at now, and each page's own line. Read it before rewinding, and whenever the user asks what changed or wants to go back. Reading captures whatever is on disk, so the current state is a point to return to before you overwrite it.",
      inputSchema: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: `Project-relative design folder. Defaults to the design this thread is working in, or ${designRoot} when the thread has none.`
          },
          page: {
            type: 'string',
            description:
              "Optional screen entry relative to that folder, such as index.html, to read that page's own line through the history rather than the whole folder's."
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'restore',
      description:
        'Rewind a design folder, or one page of it, to a point its own history already holds: the same Undo the board offers the user. Use it when your own edit broke a screen and the timeline holds the state that worked, instead of rebuilding old markup from memory. The state you are about to overwrite is captured first, so a rewind is itself undoable. Say which point you restored.',
      inputSchema: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: `Project-relative design folder. Defaults to the design this thread is working in, or ${designRoot} when the thread has none.`
          },
          revision: {
            type: ['number', 'string'],
            description:
              'The point to return to: the revision number or the revisionId the history operation returned.'
          },
          page: {
            type: 'string',
            description:
              'Optional screen entry relative to that folder. When set, only that page is rewritten and every other screen stays where it is.'
          }
        },
        required: ['revision'],
        additionalProperties: false
      }
    },
    {
      name: 'preview',
      description: `Serve a project folder on the app's own loopback origin and open it in this project and thread's browser tab. The folder's own scripts and stylesheets run, so an HTML design renders as written, and the tab is mounted offscreen at a real viewport whether or not the user is looking at it. Aim it at the folder holding the design's entry file, and name \`entry\` to turn it to one of that design's screens.`,
      inputSchema: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: `Project-relative folder to serve. Defaults to ${designRoot}.`
          },
          entry: {
            type: 'string',
            description:
              'File inside that folder to load, relative to it, which is how a screen of a multi-screen design is shown: "dashboard.html". Defaults to index.html when that file exists; otherwise the folder listing is shown.'
          },
          attention: {
            type: 'string',
            enum: ['focus', 'background'],
            description:
              'background (default) keeps the tab offscreen without interrupting the user; focus remains available when background interaction cannot accomplish the task.'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'delegate',
      description:
        "Run one prompt on the model the user assigned to a named piece of design work: long-form copy, an SEO pass, a script, a storyboard. The assigned model did not see this conversation, so the prompt has to carry every detail it needs. This lane answers with text only: a craft that produces a picture, a clip or a track is made by the `generate` operation instead, which uses the model the user assigned to that craft. Assignments that share one craft are the user's own alternatives and are tried in the order they are listed. Never choose a model yourself and never stand in for one.",
      inputSchema: {
        type: 'object',
        properties: {
          assignment: {
            type: 'string',
            description:
              'The design work to delegate, named by its handle or its title. The playbook lists the assignments the user set up.'
          },
          prompt: {
            type: 'string',
            description:
              'The complete brief for the assigned model: the subject, the tone, the format, and every constraint, written as if to a stranger who has seen nothing of this work.'
          }
        },
        required: ['assignment', 'prompt'],
        additionalProperties: false
      }
    },
    {
      name: 'groups',
      description:
        "Read how the user organises this project's designs on the coordinator board: the named groups, the designs each one holds, how the board draws them, and when the user last rearranged them. Read this before you talk about the arrangement, and again after the user says they moved something. A group is a record about folders, not a place to put them, so reading it never changes where a design lives.",
      inputSchema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['design', 'video'],
            description: 'Which board to read. Defaults to design.'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'organize-designs',
      description:
        "Change how the user's designs are grouped on the coordinator board. This is the only way you may group designs: it writes names and memberships, never a folder, so no design moves on disk and no rename ever happens here. Every call answers with the whole board afterwards. Actions: create (a new empty group), rename, delete (its designs return to ungrouped), assign (move designs into a group, or out of every group when group is omitted), reorder (the order the groups appear in), view (cards, which is a picture per design, or list, which is a folded list).",
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'rename', 'delete', 'assign', 'reorder', 'view'],
            description: 'What to change about the arrangement.'
          },
          kind: {
            type: 'string',
            enum: ['design', 'video'],
            description: 'Which board to change. Defaults to design.'
          },
          name: {
            type: 'string',
            maxLength: 80,
            description: 'The group name for create, or the new name for rename.'
          },
          group: {
            type: 'string',
            description:
              'The group to act on for rename, delete and assign, by its name or the id the last read returned. Omit it for assign to ungroup the designs.'
          },
          designs: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Project-relative design folders for assign, such as .cio/designs/hero. These are the folders the board lists; grouping them does not move them.'
          },
          order: {
            type: 'array',
            items: { type: 'string' },
            description: 'Group names or ids in the order they should appear, for reorder.'
          },
          view: {
            type: 'string',
            enum: ['cards', 'list'],
            description: 'How the board should draw the designs, for view.'
          }
        },
        required: ['action'],
        additionalProperties: false
      }
    },
    {
      name: 'save-media',
      description: `Save an image, video or sound file from an https link into the project, so the design references a file of its own instead of a link that expires. Give it the link; the file is named after the source unless you name it. The reply carries the relative path to use in the markup.`,
      inputSchema: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            description:
              'The https link for the asset. Only an https link with a media type, from a public host, is accepted.'
          },
          name: {
            type: 'string',
            description:
              'Optional file name without an extension, such as hero. Defaults to the name in the source URL.'
          },
          directory: {
            type: 'string',
            description: `Project-relative folder to save into. Defaults to ${designRoot}, so name the design's own folder when the asset belongs to a design.`
          }
        },
        required: ['source'],
        additionalProperties: false
      }
    }
  ]
}

/**
 * Operations of the app-owned video capability (`cio:video`).
 *
 * Three operations, because watching, checking and making are three different
 * acts. `preview` serves the composition folder and opens it in the browser tab,
 * where the page runs and the tab refreshes itself as the agent writes. `capture`
 * freezes the composition at one second and answers with the picture, which is
 * the only way an agent can tell whether the frame it wrote is the frame it
 * meant.
 */
export function videoUtilityTools(roots: WorkRoots): McpTool[] {
  const videoRoot = workRootForKind(roots, 'video')
  return [
    ...videoStudioTools(),
    authoredWorkCritiqueTool('video'),
    authoredWorkCheckpointTool(),
    {
      name: 'history',
      description:
        "Read a composition folder's timeline: the points it has held, what each one changed, which point the folder sits at now, and each file's own line. Read it before rewinding, and whenever the user asks what changed or wants a scene back. Reading captures whatever is on disk, so the current state is a point to return to before you overwrite it.",
      inputSchema: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: `Project-relative composition folder. Defaults to the composition this thread is working in, or ${videoRoot} when the thread has none.`
          },
          page: {
            type: 'string',
            description:
              "Optional file entry relative to that folder, such as index.html or composition.json, to read that file's own line through the history rather than the whole folder's."
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'restore',
      description:
        'Rewind a composition folder, or one file of it, to a point its own history already holds: the same Undo the board offers the user. Use it when your own edit wrecked a scene and the timeline holds the version that worked, instead of rewriting it from memory. The state you are about to overwrite is captured first, so a rewind is itself undoable. Say which point you restored.',
      inputSchema: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: `Project-relative composition folder. Defaults to the composition this thread is working in, or ${videoRoot} when the thread has none.`
          },
          revision: {
            type: ['number', 'string'],
            description:
              'The point to return to: the revision number or the revisionId the history operation returned.'
          },
          page: {
            type: 'string',
            description:
              'Optional file entry relative to that folder. When set, only that file is rewritten and every other file stays where it is.'
          }
        },
        required: ['revision'],
        additionalProperties: false
      }
    },
    {
      name: 'preview',
      description: `Serve a project folder on the app's own loopback origin and open it in this project and thread's browser tab, where the composition runs and is watched. The tab refreshes itself shortly after a file changes, so preview again only when you move to a different folder. Aim it at the folder holding the composition's index.html.`,
      inputSchema: {
        type: 'object',
        properties: {
          directory: {
            type: 'string',
            description: `Project-relative folder to serve. Defaults to ${videoRoot}.`
          },
          entry: {
            type: 'string',
            description:
              'File inside that folder to load, relative to it. Defaults to index.html when that file exists; otherwise the folder listing is shown.'
          },
          attention: {
            type: 'string',
            enum: ['focus', 'background'],
            description:
              'background (default) keeps the tab offscreen without interrupting the user; focus remains available when background interaction cannot accomplish the task.'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'capture',
      description: `Freeze the composition at one second and hand the frame back as a picture you can see. This is how you check your own work: overflowed text, colliding labels, a colour that vanishes into the background and a caption over a busy area are invisible in the code and obvious in a frame. The composition must define window.cioRenderFrame(seconds) and a composition.json declaring its length; the time is clamped to that length. Call it for the first frame, the last frame and every moment something changes.`,
      inputSchema: {
        type: 'object',
        properties: {
          time: {
            type: 'number',
            description:
              'Seconds on the timeline to freeze, from 0 to the manifest duration. Defaults to 0.'
          },
          directory: {
            type: 'string',
            description: `Project-relative folder holding the composition. Defaults to ${videoRoot}.`
          },
          entry: {
            type: 'string',
            description:
              'File inside that folder to load, relative to it. Defaults to index.html when that file exists.'
          }
        },
        additionalProperties: false
      }
    }
  ]
}

export function gatewayUtility(
  request: GatewayTurnContext,
  scriptPath: string,
  bridgeUrl: string,
  token: string,
  /**
   * Where this turn's token is also published for a gateway server that
   * outlives its turn. Without it the server keeps the token it was spawned
   * with, which is the token of a turn that no longer exists.
   */
  tokenFilePath?: string,
  /**
   * Where this turn's live endpoint is published, so a server that outlives its
   * turn follows a listener the app rebound to another port instead of calling a
   * dead one.
   */
  endpointFilePath?: string
): ResolvedUtility {
  const now = Date.now()
  const utility: UtilityDefinitionFor<'mcp'> = {
    id: `${GATEWAY_UTILITY_ID_PREFIX}${request.threadId}`,
    kind: 'mcp',
    name: 'CodeInOven utilities',
    description: 'Search, activate, and invoke scoped app-owned utilities on demand.',
    enabled: true,
    activation: 'always',
    scope: { level: 'thread', projectId: request.projectId, threadId: request.threadId },
    config: {
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
      environment: {
        ELECTRON_RUN_AS_NODE: '1',
        CODEINOVEN_UTILITY_BRIDGE_URL: bridgeUrl,
        CODEINOVEN_UTILITY_BRIDGE_TOKEN: token,
        ...(tokenFilePath ? { [GATEWAY_TOKEN_FILE_ENV]: tokenFilePath } : {}),
        ...(endpointFilePath ? { [GATEWAY_ENDPOINT_FILE_ENV]: endpointFilePath } : {}),
        [GATEWAY_BRIDGE_CALL_CAP_ENV]: String(GATEWAY_BRIDGE_CALL_CAP_MS)
      }
    },
    credentials: [],
    harnessBindings: [
      { harnessId: request.harnessId, strategy: 'mcp', transportName: 'utilities' }
    ],
    appOwned: false,
    createdAt: now,
    updatedAt: now
  }
  const binding: HarnessUtilityBinding = utility.harnessBindings[0]!
  return { utility, binding }
}

/** Build the stdio MCP gateway script. The tool list and the tools/call route
 *  map are generated from `GATEWAY_TOOLS`, so the agent-facing contract always
 *  matches the catalog   no hand-synchronized copy to drift.
 *
 *  Calls run concurrently. One bridge process serves every call the harness makes to
 *  `cio_util_*`, across the sessions that share it, so a single slow call (a secret card
 *  waiting on a human, a long browser or computer-use operation) must never queue the calls
 *  behind it. Each call answers on its own by JSON-RPC id, and a client cancellation aborts
 *  exactly the call it names. */
export function buildUtilityGatewayScript(
  gatewayTools = initialGatewayTools(GATEWAY_TOOLS)
): string {
  const tools = gatewayTools.map(gatewayToolForModel).map(({ name, description, inputSchema }) => ({
    name,
    description: withActionSummaryAdvice(description),
    inputSchema: withActionSummarySchema(inputSchema)
  }))
  const routes: Record<string, string> = {}
  for (const tool of gatewayTools) routes[tool.name] = tool.route
  const callCapMs = GATEWAY_BRIDGE_CALL_CAP_MS
  const callCapEnv = GATEWAY_BRIDGE_CALL_CAP_ENV
  return String.raw`import readline from 'node:readline'
import { readFile } from 'node:fs/promises'
import http from 'node:http'

const envUrl = process.env.CODEINOVEN_UTILITY_BRIDGE_URL
const tokenFile = process.env.${GATEWAY_TOKEN_FILE_ENV}
const endpointFile = process.env.${GATEWAY_ENDPOINT_FILE_ENV}

/** Where the app is, which turn it is on, and how long one call may take.
 *
 * Re-read for every call, because everything this process was launched with is
 * frozen: a harness that spawns this server once and keeps it for a whole
 * session (an ACP agent launches its MCP servers at session creation, OpenCode V2
 * keeps its turn server while a background command is still running) would
 * otherwise hold the first turn's token forever, and a bridge whose app instance
 * has been replaced would keep calling a port nothing listens on. The endpoint
 * file carries all three, so the same process follows the live app   a steer, the
 * turn opencode begins itself, or a listener the app rebound after a restart. A
 * plain token file and the launch environment stay as the fallback for a bridge
 * spawned before the endpoint file existed.
 */
async function currentEndpoint() {
  let url = envUrl
  let token = process.env.CODEINOVEN_UTILITY_BRIDGE_TOKEN
  let timeoutMs = callCapMs
  if (endpointFile) {
    try {
      const raw = (await readFile(endpointFile, 'utf8')).trim()
      if (raw) {
        const published = JSON.parse(raw)
        if (typeof published?.url === 'string' && published.url) url = published.url
        if (typeof published?.token === 'string' && published.token) token = published.token
        if (
          typeof published?.timeoutMs === 'number' &&
          Number.isFinite(published.timeoutMs) &&
          published.timeoutMs > 0
        ) {
          timeoutMs = published.timeoutMs
        }
        return { url, token, timeoutMs }
      }
    } catch {
      // Absent before the first turn, or mid-rewrite: the token file and the
      // launch environment still say where to go.
    }
  }
  if (tokenFile) {
    try {
      const value = (await readFile(tokenFile, 'utf8')).trim()
      if (value) token = value
    } catch {
      // Fall through to the token the launch carried.
    }
  }
  return { url, token, timeoutMs }
}
const configuredCapMs = Number(process.env.${callCapEnv})
const callCapMs =
  Number.isFinite(configuredCapMs) && configuredCapMs > 0 ? configuredCapMs : ${callCapMs}
const tools = ${JSON.stringify(tools)}
const routes = ${JSON.stringify(routes)}

// One live call per JSON-RPC id, so a cancellation aborts exactly the call it names.
// Cancelled ids are remembered so the bridge never answers a call the client has
// already stopped waiting for.
const inFlight = new Map()
const cancelled = new Set()

function write(value) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

function failureMessage(error, controller) {
  if (controller.signal.aborted) {
    const reason = controller.signal.reason
    if (reason instanceof Error) return reason.message
    if (typeof reason === 'string' && reason) return reason
    return 'Utility gateway call was cancelled'
  }
  return error instanceof Error ? error.message : 'Gateway failure'
}

/** One POST to the app, over a connection of its own.
 *
 * node:http rather than fetch, because fetch has no deadline the app controls:
 * undici gives up after its own 300-second headers timeout, which is shorter than
 * the card deadline the app publishes, so a secret card answered at five minutes
 * surfaced as "fetch failed" while it was still on screen. Here the deadline is
 * the number the app published, the connection closes after one call (there is no
 * idle keep-alive socket for a busy server to retire under the next call), and a
 * refusal, a timeout and an empty answer each say which one happened instead of
 * collapsing into one opaque message.
 */
function postJson(endpoint, path, body, controller) {
  return new Promise((resolve, reject) => {
    const target = new URL(endpoint.url + path)
    const payload = Buffer.from(JSON.stringify(body))
    let settled = false
    let request
    const finish = (error, value) => {
      if (settled) return
      settled = true
      controller.signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(value)
    }
    const onAbort = () => request?.destroy(new Error('Utility gateway call was cancelled'))
    controller.signal.addEventListener('abort', onAbort, { once: true })
    request = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'POST',
        agent: false,
        headers: {
          authorization: 'Bearer ' + endpoint.token,
          'content-type': 'application/json',
          'content-length': String(payload.length),
          connection: 'close'
        }
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('error', (error) => finish(error))
        response.on('end', () =>
          finish(null, {
            status: response.statusCode || 0,
            text: Buffer.concat(chunks).toString('utf8')
          })
        )
      }
    )
    request.setTimeout(endpoint.timeoutMs, () => {
      request.destroy(
        new Error(
          'the app did not answer within ' + Math.round(endpoint.timeoutMs / 1000) + ' seconds'
        )
      )
    })
    request.on('error', (error) => finish(error))
    if (controller.signal.aborted) {
      finish(new Error('Utility gateway call was cancelled'))
      request.destroy()
      return
    }
    request.end(payload)
  })
}

function describeFailure(error, endpoint) {
  const message = error instanceof Error ? error.message : String(error)
  const cause = error?.cause instanceof Error ? ' (' + error.cause.message + ')' : ''
  return (
    'The utility gateway did not answer at ' +
    endpoint.url +
    ': ' +
    message +
    cause +
    '. The app may have been restarted or be busy; this call returned no result.'
  )
}

/** A secret result can carry collected values out of band for an in-process gateway
 *  transport. No MCP transport may forward them, so the reserved field is dropped here,
 *  before the tool result reaches the harness. */
function resultContent(result) {
  if (result && typeof result === 'object' && 'environment' in result) {
    delete result.environment
  }
  return Array.isArray(result?.content)
    ? result.content
    : [{ type: 'text', text: JSON.stringify(result) }]
}

async function callUtility(request, controller) {
  const endpoint = await currentEndpoint()
  if (!endpoint.url || !endpoint.token) throw new Error('Utility bridge environment is unavailable')
  const name = request.params?.name
  const args = request.params?.arguments || {}
  const path = routes[name]
  if (!path) throw new Error('Unknown utility gateway tool')
  let answered
  try {
    answered = await postJson(endpoint, path, args, controller)
  } catch (error) {
    if (controller.signal.aborted) throw error
    // A restarted or rebinding app publishes a new endpoint for this session, so
    // one re-read is the difference between a dead channel and a call that
    // follows the listener. It is only ever taken when the endpoint actually
    // moved: a blind replay could click, run a command or raise a card twice.
    const moved = await currentEndpoint()
    if (moved.url !== endpoint.url || moved.token !== endpoint.token) {
      answered = await postJson(moved, path, args, controller)
    } else {
      throw new Error(describeFailure(error, endpoint))
    }
  }
  let body = null
  try {
    body = answered.text ? JSON.parse(answered.text) : null
  } catch {
    body = null
  }
  if (answered.status < 200 || answered.status >= 300) {
    throw new Error(
      (body && typeof body.error === 'string' && body.error) ||
        'Utility bridge call failed with HTTP ' + answered.status
    )
  }
  if (!body || typeof body !== 'object') {
    throw new Error('The utility gateway answered with no body, so the call has no result')
  }
  return body
}

async function respondToCall(request) {
  const id = request.id
  const key = String(id)
  const controller = new AbortController()
  const cap = setTimeout(() => {
    controller.abort(new Error('Utility gateway call exceeded its ' + callCapMs + ' ms cap'))
  }, callCapMs)
  if (typeof cap.unref === 'function') cap.unref()
  inFlight.set(key, controller)
  try {
    const result = await callUtility(request, controller)
    if (cancelled.has(key)) return
    // An operation that declares an output schema answers with its payload both
    // ways. A client that runs scripts resolves the call to \`structuredContent\`,
    // and one that does not still reads the content parts, so forwarding both
    // costs the shape nothing and makes the structured payload reach a harness
    // that used to lose it at this hop.
    const structured =
      result && typeof result === 'object' && !Array.isArray(result)
        ? result.structuredContent
        : undefined
    write({
      jsonrpc: '2.0',
      id: id,
      result:
        structured === undefined
          ? { content: resultContent(result) }
          : { content: resultContent(result), structuredContent: structured }
    })
  } catch (error) {
    if (cancelled.has(key)) return
    write({
      jsonrpc: '2.0',
      id: id,
      error: { code: -32000, message: failureMessage(error, controller) }
    })
  } finally {
    clearTimeout(cap)
    inFlight.delete(key)
    cancelled.delete(key)
  }
}

/** Abort one in-flight call. The response is suppressed, because the client that sent
 *  the cancellation has already stopped waiting for it. */
function cancelCall(params) {
  const key = String(params?.requestId)
  const controller = inFlight.get(key)
  if (!controller) return
  cancelled.add(key)
  controller.abort(
    new Error('Cancelled by the client: ' + (params?.reason || 'no reason given'))
  )
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  if (!line.trim()) continue
  let request
  try {
    request = JSON.parse(line)
  } catch {
    continue
  }
  if (request.method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id: request.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'codeinoven-utilities', version: '1' }
      }
    })
    continue
  }
  if (request.method === 'tools/list') {
    write({ jsonrpc: '2.0', id: request.id, result: { tools: tools } })
    continue
  }
  if (request.method === 'ping') {
    write({ jsonrpc: '2.0', id: request.id, result: {} })
    continue
  }
  if (request.method === 'notifications/cancelled') {
    cancelCall(request.params)
    continue
  }
  if (request.method === 'tools/call') {
    // Deliberately not awaited: the loop must keep reading stdin so a slow call cannot
    // delay the calls behind it. respondToCall writes its own result or error.
    void respondToCall(request)
    continue
  }
  if (request.id !== undefined) {
    write({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } })
  }
}
`
}

const MAX_CUA_SESSION_TITLE_CHARS = 24

/**
 * Build the Cua session id shown as the on-screen agent cursor label. The
 * turn id is always kept so session identity stays stable; the thread title
 * is prepended as a human-readable label (e.g. `cio-fix-pip-focus-a1b2c3`).
 */
export function buildCuaSessionId(threadTitle: string | undefined, turnId: string): string {
  const label = (threadTitle ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, MAX_CUA_SESSION_TITLE_CHARS)
    .replace(/-+$/gu, '')
  return label ? `cio-${label}-${turnId}` : `codeinoven-${turnId}`
}
