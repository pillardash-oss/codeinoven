/**
 * Presentation and contract for the app-owned scope and Git-worktree utility
 * (`cio:scope`, `src/lib/utility-ids.ts`).
 *
 * The capability is deliberately **not** a tool in any harness's tool list, and
 * no surface injects its contract: a session that never involves a worktree
 * must not pay for the schema, and most sessions never want one. It is an
 * ordinary app-owned utility instead, so an agent reaches it exactly the way it
 * reaches `cio:cua-driver` or `cio:browser`: search the gateway, activate the
 * result, then invoke it. The contract below enters context at activation and
 * nowhere else, and only because the turn asked for the work.
 *
 * Every transport (the per-turn MCP gateway, Codex `dynamicTools`, the
 * generated Pi extension, the application tool catalog) derives its tool list
 * from `GATEWAY_TOOLS`, so keeping the capability out of that catalog is what
 * keeps it out of all of them.
 */

/** Display name shown in a search result, the Utilities UI and the thread bank. */
export const SCOPE_CAPABILITY_NAME = 'Scope and Git-worktree management'
/** Search query advertised in the turn instructions, so no surface hardcodes a term. */
export const SCOPE_CAPABILITY_SEARCH_QUERY = 'worktree'
/**
 * Registry description: the search result and bank summary. States the
 * explicit-ask rule in the first sentence an agent can see, before it has
 * activated anything.
 */
export const SCOPE_CAPABILITY_SUMMARY =
  'Create and manage app-owned Git worktree scopes for the active project: fork an isolated checkout for a feature or give an existing scope its own checkout, list and inspect scopes, sync a worktree with the project main branch in either direction, read and finish conflicts, publish a branch to its remote and open the pull request that carries it, repair, adopt, archive, rename, and (with confirmation) detach or delete. Every checkout it creates appears on the scope board with its branch, health and threads, and the calling thread can move into it. Use the worktree actions only when the user explicitly asks to work in a separate worktree, never on your own initiative. Never run raw `git worktree add`: a raw worktree stays invisible to the app.'

/**
 * The capability contract, returned by activation and by the post-compaction
 * docs lookup. This is the only place an agent reads how to drive the
 * capability, so it must be complete: every action, every field it accepts, and
 * the rules that are not negotiable.
 */
export const SCOPE_CAPABILITY_DOCS = `Scope and Git-worktree management for the active project.

Call it through the gateway invoke tool: utility_id "cio:scope", operation = one of the actions below, input = that action's fields.

Only create a worktree when the user explicitly asked you to work in a separate one. Never create one on your own initiative, and never run \`git worktree add\`: a raw worktree is invisible to the app (no scope-board entry, no health check, no environment or setup handling, no sync or lifecycle tooling), so the user cannot see or manage it.

Fields every action accepts:
- scope: target scope by id or display name. Omit to target the scope the calling thread is in. For create it names an existing project-rooted scope to give the worktree to, instead of forking a new scope.
- confirm: destructive actions only (see below).

Read actions:
- list, status, conflicts, source_info, detect_adoptable (sourcePath).

Write actions:
- create: title, baseBranch?, runSetup?, environmentMode? (copy|symlink), setupCommands? ([{executable, args}]), attachThread?, scope?. Without scope it creates a new scope named title, forks the project checkout's current branch unless baseBranch names another, follows the project's worktree defaults, and moves this thread into the new scope unless attachThread is false. That move happens immediately even though this turn is still running, so this thread's scope, badges and every later turn start in the checkout; the harness process serving this turn keeps the directory it was started in, so reach the checkout through its absolute path (returned as \`path\`) for the rest of the turn. With scope it gives that existing project-rooted scope its managed worktree and creates no new scope, so a thread that already works in a scope can continue in a worktree without leaving the board row it belongs to; title is then optional and defaults to the scope name. The Default scope cannot become a worktree, and a scope that already has one must be repaired, synced or detached first. A create that fails after its checkout landed removes that checkout, its branch and its scope, so a retry starts clean instead of forking a second worktree.
- rename (name), pin, unpin, archive, restore.
- adopt (sourcePath, runSetup?): adopt an existing Git worktree checkout as a managed scope.
- repair, retry_setup: fix an unhealthy checkout, or re-run its setup commands.
- sync_from_main, sync_to_main (strategy: merge|rebase|ff-only).

Publishing actions, which are the app's own push and pull request, so they work with the project credential the app already holds:
- publish_branch (branch, remote?): push that local branch to its remote (default origin). It never force-pushes and never rewrites history.
- open_pull_request (title, head, base, body?, draft?, scope?): open the pull request from head into base and answer with its number and URL. It never merges, closes, or comments on anything.
Use these for the flow the app handed you, and give the user the pull request link they belong to. Never run \`git push\` yourself to reach a shared branch when the app can publish it, and never ask the user for a GitHub token: the app resolves the credential.

Destructive actions, which challenge before they act:
- detach_worktree: unregister the checkout and keep the scope.
- delete_scope (deleteBranch?, threads: move-to-default|delete). The Default scope cannot be deleted: it is the project directory and the board's fallback scope, so resolve a different scope first.
- merge_into_project (target?, mode: merge-keep|merge-delete|merge-move-to-default).

Without confirm true nothing is destroyed: the call returns the preflight plus an explicit challenge. Call again with confirm true only when the user really asked for that exact action. On an auto-review thread the app also asks the user to approve, and live processes in the target scope refuse outright.`
