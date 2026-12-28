import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth'

/**
 * Register Pi's OAuth flows on the copy of pi-ai bundled into the app.
 *
 * pi-ai loads each flow through a specifier built from `import.meta.url`, which
 * the app bundler cannot follow. A packaged build therefore contained no
 * `out/main/chunks/openai-codex.js` (or any other flow module), and resolving a
 * stored OAuth credential failed with
 * `OAuth auth derivation failed for openai-codex: Cannot find module ...`.
 *
 * `registerLazyOAuthFlows()` registers the same flows through literal imports,
 * which the bundler does follow and emits as chunks of their own. The app calls
 * this once in every bundled process that loads pi-ai, before any Pi model
 * request or provider lookup runs.
 */
let registered = false

export function registerPiAiOAuthFlows(): void {
  if (registered) return
  registered = true
  registerLazyOAuthFlows()
}
