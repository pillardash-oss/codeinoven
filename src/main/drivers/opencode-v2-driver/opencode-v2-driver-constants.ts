/** Timing, protocol and page limits for the OpenCode V2 driver. */
export const MODEL_DISCOVERY_TIMEOUT_MS = 30_000
/**
 * How long a freshly spawned server gets to publish its catalog.
 *
 * V2 boots its model and agent catalogs asynchronously: immediately after
 * `serve` starts, `/api/model` and `/api/agent` answer with empty lists. A read
 * taken in that window would show the user an empty model list, so a fresh
 * handle is polled until it settles (a warm handle is read once).
 */
export const CATALOG_SETTLE_TIMEOUT_MS = 45_000
export const CATALOG_POLL_INTERVAL_MS = 500
/**
 * Ceiling for a request that has to wait out the server's first boot.
 *
 * V2 boots a location (plugins, providers, catalogs) on its first request for
 * that directory, which takes tens of seconds; a prompt is only acknowledged
 * after its input is durably admitted, and admission waits for the same boot.
 * The default request timeout would abort a perfectly healthy first turn.
 */
export const CATALOG_REQUEST_TIMEOUT_MS = 60_000
export const ADMISSION_TIMEOUT_MS = 120_000
export const SSE_RECONNECT_MS = 1_000
export const TITLE_GENERATION_TIMEOUT_MS = 180_000
export const TITLE_RESULT_POLL_INTERVAL_MS = 250
/**
 * Messages page size. V2 rejects a `limit` above 200 (`Expected a value less
 * than or equal to 200`), so a full transcript is read by following the cursor.
 */
export const MESSAGE_PAGE_SIZE = 200
/** Hard cap on history pages, so a corrupt cursor cannot spin forever. */
export const MESSAGE_PAGE_LIMIT = 20
/** Turn-server marker for a Read-only plan server with user MCP servers disabled. */
export const PLAN_READ_ONLY_RUNTIME_ID = 'plan-read-only'
