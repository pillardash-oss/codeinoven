# Engineering lifecycle

A project thread stores a set of independent Engineering stage selections: `brainstorm`, `prd`, `spec`, `assignment`, and `achievement`. The agent turns a stage on by calling that stage's tool when the user's request matches it (see _Engineering artifact tools_ below); there is no switch, button, or Auto Pilot mode to find. Each tool selects its stage and starts it on an idle lifecycle, and the lifecycle runs the enabled stages in canonical order (`brainstorm → prd → spec → assignment → achievement`), skipping stages that are not enabled. Selecting a stage does not mark it as started. The first start sets `started_at`; that timestamp is permanent and keeps the thread marked as Engineering after completion, cancellation, failure, reload, or restart. A new thread never inherits that state: no stage selection, no staged intent, and no Assignment or Achievement mode travel from the thread it was created beside, so only a tool the agent calls can put a fresh thread into a stage.

## Circle completion (implementation mode)

Manual (non-Auto-Pilot) mode is **circular**, not chained. When a stage's circle completes (Brainstorm is finalized, PRD is finalized, Spec is approved and implemented, an Assignment is approved and run, an Achievement goal is audited to done), the engine:

- marks the stage complete and **turns that stage off** (removes it from the selection),
- clears `active_stage`, so the thread drops to **implementation mode**.

It does **not** auto-advance to the next selected stage. The remaining stages stay selected but parked. The next stage starts when the agent calls its tool, or from a **designated button** in the open studio: the Brainstorm/PRD Studio "Next step" menu (Generate PRD / Generate Spec), the Spec Studio "Review / Implement" buttons, the assignment "Generate assignment" action, or the audit "Start audit" actions. A run that includes `achievement` keeps the chained behavior so the audit/rework loop can drive the pipeline forward.

A plain chat message sent while the lifecycle is parked is answered normally in implementation mode. The model is instructed not to re-enter brainstorming, generate a new specification, or reformulate problem statements unless one of those designated buttons is used; if the user asks it to implement/advance from a plain message, it points them at the Engineering Studio buttons (or to forking a branch and disabling Engineering mode instead).

## Stage behavior

Dependencies cascade when a stage is enabled: **no stage requires another**. **Assignment stands alone** and never turns Spec on, and neither does Achievement see _Assignment sources_ below. Achievement is a loop mode and never enables Assignment. Enabling PRD or Spec never enables Brainstorm instead, PRD and Spec require context, so the **engineer entry card** ("Brainstorm first | Jump directly into PRD/Spec") is shown at the point of sending a message, never when a stage is turned on. Jumping in still lets the Sr. Engineer ask alignment questions; it simply skips the Brainstorm document and generates the PRD or Spec from the message instead.

Single-stage runs stop after their selected stage. PRD finalization does not select Spec. Spec approval does not start implementation on its own. Neither Achievement nor Assignment requires an approved Spec: an approved Spec wins as the contract when one exists, and otherwise the work is judged against the goal captured from the request or the thread conversation.

### Assignment sources

An Assignment always has exactly one authoritative source, resolved when generation runs:

- **Spec-backed** an approved Spec exists, so it is the immutable scope and the Assignment records the Spec identifier and version. A Spec that exists but is not yet approved still owns the Assignment: approve it first, or dismiss the Spec review to fall back to the conversation.
- **Conversation-backed** no Spec exists, so the user's message and the thread conversation are the scope. Every distinct work item the message names becomes its own task, the Sr. Engineer inspects the project read-only to resolve concrete `expectedFiles`, and the Assignment is persisted with no Spec identifier.

Both sources produce the same reviewable draft, the same human Assignment-approval gate, and the same durable worker threads. A conversation-backed Assignment completes into an audit run against its own task prompts and conversation, because there is no specification to audit against.

Achievement resolves its contract the same way: the approved Spec when the thread has one, and otherwise the goal captured when Achievement was enabled (the tool call's instructions, or the thread's title and latest request), verified by the auditor against the whole coordinator transcript.

The user's message that triggers generation is passed to the Sr. Engineer as that Assignment's request, so a send in the Assignment stage is never silently discarded.

### Assignment interview

The Assignment stage is conversational, exactly like the Brainstorm and PRD stages. A send in the Assignment stage is never force-decomposed: the Sr. Engineer reads the whole thread (the user's message plus everything the conversation already recorded, and the approved Spec as well when one exists) and then either submits or interviews.

- **Submits** when the source already holds a task graph: concrete deliverables, the files or areas each one touches, ownership, dependencies, and how every task is verified. The submission persists the draft, or replaces the unsigned draft the same turn is re-deriving, and it always advances the Assignment-approval gate.
- **Interviews** when it does not: the Sr. Engineer asks only the unresolved task-graph questions through the question tool and ends the turn on them, keeping every question as a card in the conversation. The answers resume the same logical turn and the interview repeats until the source is sufficient. A partial, speculative, or invented graph is never submitted to look complete.

The interview owns both the active Assignment stage and its `assignment_approval` gate, so the unsigned draft under review can still be reworked by talking to the Sr. Engineer. The explicit **Generate assignment** action bypasses the interview, because it is the user asking for the graph now.

Once the Assignment is signed, its thread stops being a planning turn altogether. The Sr. Engineer coordinates the workers there, so plain messages are an ordinary coordinator conversation (and each worker thread stays independently chat-able) instead of reopening the specification pipeline.

### Engineering artifact tools

A thread that never entered Engineering has no Studio buttons in front of the agent, so before these tools existed a message like "create an assignment for this" could only be answered by the coordinator spawning its own inline sub-agents, which is not the mechanism the user asked for.

The agent reaches every stage through a real callable tool instead of the app watching the wording of a message or asking the user to find a switch. Each lifecycle stage owns exactly one tool. They live in `src/lib/engineering-tools.ts` and travel on the same utility gateway every other app-owned tool uses, so the Pi extension, the generated MCP server and the main-process bridge stay in step from that one catalog.

- `cio_create_brainstorm` turns Brainstorm on and creates the thread's durable Brainstorm draft.
- `cio_create_prd` turns PRD on and creates the product requirements document.
- `cio_create_spec` turns Spec on and generates the specification draft, only on an explicit request for a spec.
- `cio_create_assignment` turns Assignment on and creates the task graph for the user to sign off.
- `cio_create_achievement` turns Achievement on so the thread implements, audits and reworks until the goal is verified. Its contract is the thread's approved specification when one exists, and otherwise the goal taken from the tool's instructions or from the thread's own title and latest request, which the auditor verifies against the whole coordinator transcript. It never blocks on a missing specification.

Each stage tool is invoked only when the user explicitly asks for that artifact by name. A plan is not a spec: a request for a plan, a checklist, an approach or the steps is answered with the agent's own plan in prose or a markdown file, followed by the work, and never converted into a stage. The behavior prompt and the gateway instructions carry the same rule, so the agent does not infer a stage from the size or risk of the work: brainstorming or exploring a direction calls `cio_create_brainstorm`, product requirements or a PRD calls `cio_create_prd`, a spec or a specification calls `cio_create_spec`, splitting the work into tasks or across agents, or asking to use a swarm, calls `cio_create_assignment`, and "keep going until this works" or "until the goal is reached" calls `cio_create_achievement`.

Each tool runs the same machinery the Studio buttons use: an isolated generation session that persists a reviewable draft and broadcasts the matching `ready` event. Nothing is signed off on the user's behalf unless the Assignment tool is called with `implement: true`, which signs off the finished draft and starts implementing it automatically. A request to use a swarm is interpreted that way: create the Assignment, sign it off and continue implementing it with `implement: true`, without asking the worker-preference or draft-preview question. Every other sign-off decision stays with the existing review surface.

The tools carry the choice that used to be a guessed rule. An Assignment and the inline sub-agents from `cio_spawn_agent` can both be watched, but only Assignment workers can be prompted independently, so `cio_create_assignment` is the right tool exactly when the user wants to steer the workers themselves. When the user has not already said which they want, the tool description tells the agent to ask with `cio_ask_user` before choosing, and never to ask again once a preference is stated. The same rule is repeated in the `cio_spawn_agent` description and its prompt guidelines, so either tool leads the agent to the question.

The routes are granted per turn. `prepareTurnUtilities` receives `artifactTools`, set for a real project thread's turn and left off for a chat, an assistant task, the inbox and an Assignment worker, and the gateway refuses a route a turn never received.

### Worker reporting

A worker thread decides for itself whether the finished task goes back to the Sr. Engineer. The composer footer of any worker thread carries a reporting control next to the git branch pill: it reads **Reporting** in green while the worker hands its work back, and **Not reporting** in amber once the user has taken the thread over.

- **Reporting (default)** is the full Assignment loop. The worker receives the Assignment API contract with its task prompt, submits baseline and check evidence, and reports the task when the work is complete, which is what makes the Sr. Engineer audit the thread.
- **Not reporting** makes the thread a private iteration loop. Every worker prompt dispatch, Sr. Engineer steer, and reactivation after a direct user message replaces the report-task contract with an explicit instruction to finish the work in the conversation, no worker API capability is minted, and the report is refused at the Assignment boundary with an `invalid_transition` error. The task therefore never advances to `reported` and the coordinator is never prompted, so no review or audit can start while the user iterates directly with the worker.

The setting lives on the thread (`ThreadSettings.reportToCoordinator`) and applies to the whole thread rather than one turn, so it survives navigation and restarts. Because the refusal is enforced in the engine rather than only in the prompt, switching reporting off mid-run still stops that run from reporting. Switching it off is destructive and confirms through the shared `ConfirmDialog`, which states that the Sr. Engineer will not be able to audit the thread; switching it back on restores the hand-off immediately.

The coordinator panel marks the state without opening a thread: a task whose worker has reporting off carries an amber **Not reporting** badge next to the worker name in the task row, in the same tooltip and accessible name as the row itself.

Reporting can be switched back on from the board too. While the open worker has reporting off, the Assignment coordinator board shows a **Report to Sr. Engineer** button above **Back to Sr. Engineer**. It switches reporting back on, reactivates the task, and prompts the worker to submit fresh baseline and check evidence and report through the Assignment API, which is what hands the work to the Sr. Engineer for audit and feedback. The button carries a loading state and is disabled while it runs, and it disappears the moment the thread reports again. A stopped Assignment cannot take a worker report, so the button is not offered there.

Because such a worker never hands its task back, the Assignment lifecycle is frozen for it. A live worker turn no longer flips the task to `running`: `AssignmentEngine.markWorkerSteered` returns the plan untouched when the worker's reporting is off, so the task stays wherever the user left it instead of sitting on `running` forever with no report coming to settle it. The row shows the worker thread's own live status next to the badge instead, using the same indicator, colour, and wording as the thread row (Working, Waiting to retry, Needs attention, Spec ready, Needs attention · error, Unread, Done, New), and the frozen lifecycle pill is hidden for that row because it can no longer advance.

Read tracking belongs to the same split. Only a non-reporting worker carries a read state at all: a reporting worker's progress is visible through the Assignment lifecycle, so its `read` flag stays untouched and nothing ever settles it. Opening or selecting a non-reporting worker marks it read through the same `thread:markRead` flow as a regular thread, so its chip moves from Unread (green) to Done once the user has seen it. The Sr. Engineer's own row aggregates this: it reads as unread while any of its non-reporting workers is unread, and it clears only once the coordinator itself and all of those workers are read.

### Assignment audit offer

When implementation finishes, the coordinator thread shows the **Implementation finished** offer that starts the independent audit. Cancelling the offer does not end the audit cycle. It hides the composer prompt for that thread and reveals the ordinary composer, so the Sr. Engineer can simply be talked to again, and the worker hand-off loop is untouched.

The cycle stays `available` with `offerDismissedAt` set, so the audit remains reachable from the coordinator panel's **Audit Work** action and from Spec Studio, and asking for it there restores the composer prompt (`audit:restoreOffer`). Starting the audit or making it available again clears the dismissal.

The offer belongs to a finished implementation, so it is only written and only shown while every task is `completed`. Any transition that reopens work on that plan (a steered worker, a worker that went unavailable and was recovered, a review that did not pass) drops it through `settleAuditOffer`, and the composer derives the offer from `completed` alone. Without that, a plan holding an `available` cycle while its tasks ran again pinned the prompt to the composer where it could neither be started nor dismissed, and Cancel appeared to do nothing because it landed on a plan whose audit was no longer startable.

An Assignment's audit belongs to one plan, so the Sr. Engineer's card and the auditor's card are the same cycle seen from two threads and never disagree. Every persisted cycle transition (start, failure, retry, report, rework, dismissal, completion) re-announces the coordinator thread, which reconciles every mounted view of that plan. A retry started from the auditor's card therefore clears the Sr. Engineer's failed card the moment the run begins, and a dismissal or completion on the coordinator clears the auditor's card just as directly. The cycle is also marked `running` before any driver or recovery work, so the cards flip on the action rather than on the harness coming back. The same plan drives the studio tabs: a thread with no specification does not offer a **Spec** tab at all, instead of a tab that opens onto an empty document.

### Worker scope

An Assignment runs in the scope its coordinator already uses. Sign-off freezes that scope onto the plan (`AssignmentPlan.scopeBucketId`, taken from the coordinator thread and falling back to Default), and every worker thread is created inside it, so the default is that workers share the Sr. Engineer's checkout and branch.

Above the phase and the task, the Assignment carries one worker scope of its own (`AssignmentPlanContent.workerScope`). It sits at the top of the assignment review, under the TL;DR, next to the model pickers, so the whole Assignment can be pointed at a fresh worktree or an existing scope in one pick at sign-off instead of task by task. A phase can then be pointed somewhere else, exactly like the phase model: the phase header carries the same scope picker next to its model picker, and the choice lives on the phase (`AssignmentPhase.workerScope`). A phase pick governs that phase and every phase after it, mirroring the phase-model cascade, so a mid-list pick never bleeds upward. Dispatch takes the narrowest level that made a real choice: `task.workerScope`, then `phase.workerScope`, then `content.workerScope`, and only falls back to the Assignment's own scope when no level chose one.

The Assignment-wide choice stays editable after sign-off for as long as the Assignment can still take work (`approved`, `running`, `attention`), through `assignment:updateWorkerScope`, and it moves every worker that has no scope of its own. It is a request either way, so re-pointing a running Assignment at a new worktree costs nothing until the next dispatch.

All three levels offer the same three choices. Each worker task also carries the picker on its own row, and its choice lives on the task (`AssignmentTask.workerScope`). Both menus are the same component, `ScopePickerMenu`, shared with the composer shoe's scope switcher:

- **Inherit (default)** the worker runs in whatever the level above resolved to: the Assignment level for a phase, and for a task its phase's choice, or the Assignment level where the phase made none. It defers rather than pinning, whether it is the default (no field stored) or an explicit pick on an inherited row, so a lower level always shows the target its own picker names. `workerScopeBucketId` is deliberately not consulted, so a task whose scope the user changed back to inherit follows wherever inherit points now rather than the checkout an earlier choice created.
- **Dedicated worktree** the worker gets a managed worktree scope of its own, with its own branch and setup, created when the task is dispatched. Signing off an Assignment with a dozen such tasks stays instant because nothing is created up front. A phase or the whole Assignment with this choice gives every one of its tasks its own worktree, one per dispatch.
- **Existing scope** the worker runs in a scope already on the project board, or one the user creates from the picker on the spot, in which case the worktree is theirs to shape (fork branch, setup commands, environment mode) through the same creation form the composer uses.

Provisioning happens in the app rather than the engine. The engine calls an `AssignmentWorkerScopeProvisioner` port, installed on it by the IPC layer once the scope and worktree services exist, and that implementation creates the bucket and then the worktree exactly like an agent-made scope, including rolling the empty bucket back if the worktree never lands. A dedicated scope is named after the worker and its task, uniquified against every existing scope name, because scope names are how a scope is addressed by reference and a duplicate would make every name-based lookup ambiguous.

`AssignmentTask.workerScopeBucketId` records the scope a dispatched worker actually runs in. A retried task passes it back to the provisioner, so a replacement worker reuses the checkout holding the failed attempt's commits instead of leaking a second worktree for the same task. Changing the choice clears it, and the engine refuses both to change a scope once a worker thread exists and to fail a dispatch quietly: if the scope can no longer be created or found, the dispatch fails with `scope_unavailable` and the task stays `ready` rather than starting a worker in the wrong directory. The auditor always inherits the Assignment scope.

Agent-generated task graphs cannot set a worker scope, at any level. Only the human choice made on the review surface does, so an agent-generated graph always inherits. A rework draft adopts the model's new task graph but keeps every scope choice the user already made, at all three levels, because where a worker runs is not the model's to change.

### Reopening a finished worker

A direct message to a worker thread is work, not a dead end. When a worker that already finished its task starts a new turn from the user, live activity is authoritative: the task returns to `running` (its report and review are cleared), the Assignment returns to `running`, and the turn carries the worker's Assignment API contract again, because that capability is revoked when the Assignment completes. The worker can therefore submit fresh baseline/check evidence and report the task back to the Sr. Engineer exactly as it did the first time, and the coordinator panel, the Assignment studio, and the task row all show the run from the moment it starts. An explicitly `stopped` Assignment is never reopened this way, and a task that is `reported`, `auditing`, or `rework` stays with the coordinator while it reviews. The restored contract follows the thread's reporting setting: with reporting switched off, the turn carries the stand-down instruction instead and the task is never handed back (see _Worker reporting_ above).

After a Brainstorm session, the studio offers a **Next step** menu instead of a single "Prepare spec" action: Prototype Lo-Fi, Prototype Hi-Fi, Generate PRD, or Generate Spec. Prototype steps steer the Sr. Engineer to extend the Brainstorm; PRD and Spec steps finalize the Brainstorm and produce the requested document. Likewise, after a PRD finalizes, the PRD Studio offers a **Next step** menu to Generate Spec.

## Stage behavior (original single-run notes)

Completing a stage advances to the next enabled stage; when no further stage is enabled the run terminates. Run all remains selected while work is active or awaiting a human decision. Completed stages are persisted before the next stage starts. Resume tokens are bounded, single-use, and safe to replay: a repeated consumed token returns the current state without repeating work.

> Note: the automatic-advance described here applies to achievement-loop runs. Every other run stops at circle completion (see _Circle completion_ above).

Human gates cover LoFi selection when HiFi is offered, Brainstorm finalization, PRD finalization, Spec approval, Assignment approval, and acknowledged terminal failures. A hard failure retains the failed stage and selection behind a single-use retry token; Retry re-enters that same stage, while Stop uses the normal confirmation flow. Replacing or stopping an active run requires confirmation. Existing documents and prototype artifacts are preserved after cancellation. Resuming a decision gate for a manual run re-enters the gate's owning stage so the follow-up `completeStage` can finish the circle.

## PRD contract

Every PRD contains title, summary, Problem, Goals, Non-goals, Users and Use Cases, Product Requirements, Experience Flow, Acceptance Criteria, Dependencies, Risks, and Open Questions. Open Questions may be empty; all other sections require content.

Immutable versions are written to `.cio/specs/<feature-slug>/versions/<prd-id>-v<version>-prd.md`. Finalization records a SHA-256 input hash. A later Spec may record the finalized PRD identifier, version, and input hash alongside Brainstorm provenance.

When neither a PRD nor Brainstorm exists, direct PRD selection pauses at `Brainstorm first` or `Start PRD`. The Brainstorm-first choice persists its nested Brainstorm review gate while the lifecycle remains on PRD, then returns to PRD drafting after finalization. Existing finalized Brainstorm material skips the entry choice. PRD finalization clears an individual PRD selection and never selects Spec.

## Prototype contract

Prototype content exists only when explicitly requested. LoFi identifiers are `L1`, `L2`, and so on; HiFi identifiers are `H1`, `H2`, and so on. A direct HiFi request defaults to `H1`. An unspecified LoFi request defaults to `L1` and `L2`. Larger requests are split into serial batches of at most two.

Canonical files live at `.cio/specs/<feature-slug>/prototypes/<prototype-id>/`. Project-facing links use `cio/<feature-slug>-<lowercase-prototype-id>/`. Existing paths are never silently replaced. Each asset is limited to 25 MiB and a prototype session to 100 MiB; hashing and delivery use bounded streams.

## Preview deployment

`CODEINOVEN_PUBLIC_PROTOTYPE_PREVIEW_ORIGIN` is the runtime public origin. `MAIN_VITE_PUBLIC_PROTOTYPE_PREVIEW_ORIGIN` is the build-time public value. Production requires an explicit HTTPS origin. Development may omit both values and use the app-owned `http://127.0.0.1:<allocated-port>` service.

A missing production preview origin is a deployment-readiness failure; the relative `cio/<slug>/` path remains visible for diagnosis.

Desktop preview registration is reconstructed from validated feature-scoped manifests after restart. The preview origin serves the canonical prototype files to the desktop's own browser surface.

## External assets in previews

A prototype served by the app's own preview server carries a content security policy that denies every external origin, so a prototype can load a web font or a chart library only from an approved CDN. Settings, Browser holds both the switch (`allowPrototypeExternalCdn`, on by default) and the origins a user added (`prototypeCdnAllowlist`). `src/lib/prototypes/prototype-cdn.ts` owns the app's origins, the HTTPS origin validation, the merge, the header and the paragraph the prototype turn is told, so the hosts the browser will load and the hosts the model is told about cannot disagree.

The list is a host allowlist, and nothing more than that. It says nothing about the code a host serves, approved origins are reachable from `connect-src` as well as from the asset directives, and the policy keeps `'unsafe-inline'` and `'unsafe-eval'` because running the prototype's own script is the feature. Read it as the answer to "which assets will load, and where may this page send a request", not as a security boundary.

Enforcement follows the serving origin. The app stamps the header on responses from its own loopback preview server (`src/main/prototypes/prototype-preview-service.ts`). A build configured with `CODEINOVEN_PUBLIC_PROTOTYPE_PREVIEW_ORIGIN` never starts that server, and the deployment serving the files sets its own policy, so there the list is what the model is told rather than a limit the app applies.

The design preview is a different surface. `cio:design` and the file tree's "Open in browser" serve a folder through the directory preview server, which sets no content security policy at all (`src/main/preview/directory-preview-server.ts`), so a design may load any host today. A design that is meant to be promoted into the prototype phase should still stay inside the approved origins.

## Recovery

- Generation failure: keep the lifecycle selected, fix the provider or validation failure, and retry from the persisted stage.
- Invalid preview link: verify the feature-scoped artifact, manifest, preview link target, and configured public origin.
- Unsupported symlink or junction environment: preserve the canonical artifact and report the preview as unavailable; do not copy over another preview.
- Cancellation after artifact creation: confirm cancellation; generated artifacts remain available and `started_at` remains set.

### A deliberate close is not a crash

When a turn is still in flight and the process stops, the next launch settles its
turn checkpoint and shows a line on the file-changes card. Two cases are
possible and must not be conflated:

- **Abrupt death** (crash, power loss, an OS kill): nothing cleaned up, so the
  checkpoint is marked `interrupted` with `stopReason: 'crash'` and the wording
  "CodeInOven stopped before the harness reported completion". This is the only
  case that blames the harness, because only here did the harness actually fail
  to report.
- **Deliberate close** (the menu bar Quit item, the Cmd/Ctrl+Shift+D direct
  quit, or a confirmed force close):
  `runShutdownPipeline` writes a durable clean-shutdown marker
  (`src/main/system/clean-shutdown-store.ts`) before it kills the harness, and
  the next launch consumes it. An orphaned turn whose recorded `owner_pid`
  matches the marker is settled by `CheckpointManager.markActiveStopped` as
  `stopReason: 'app-closed'` with the plain wording "CodeInOven closed before
  this turn finished", rendered in a neutral style rather than as an error.

The marker has to be current wherever it is read. A survivor instance that
adopts a departed sibling's orphans re-reads the file first
(`CleanShutdownStore.reload`, called from `reconcileInterruptedWork`), because
its in-memory copy dates from its own launch and predates the sibling's quit.
The quit failsafe, which force-exits a wedged renderer 15 seconds after a close
was requested, writes the marker synchronously before `app.exit(0)`
(`CleanShutdownStore.recordSync`), and `SIGHUP` is handled with `SIGTERM` and
`SIGINT` so a development launch killed by its closing terminal is a clean stop
too. A process killed without reaching any of these paths (a crash, `SIGKILL`,
a power loss) keeps the crash wording, which is the point.

In background mode a window close is a park, not a close: the chat engine and
its in-flight turns keep running, so parking never settles a turn at all. The
marker is only written on a real shutdown, and it is cleared the moment a launch
has read it, so a later crash with no marker can never inherit a stale "clean"
verdict from an earlier deliberate quit.

### Stop outranks every auto-resume

A deliberate Stop (the composer stop button, a child stop, or the steer
stop-and-resend) latches `stoppedByUserAt` into the thread's settings, and the
latch survives app restarts. Every automatic resume checks it and stays quiet
while it is set: assignment-attention resume, restart recovery of interrupted
threads, the scheduled usage-reset retry (its pending record is dropped at
launch and never re-tracked), and the launch repair scan. The next real user
prompt clears the latch, which re-arms all automatic resumes.

The assignment's own status is deliberately untouched by Stop, so the Auto
Pilot chain and the manual resume controls keep working; only the _automatic_
paths honour the latch. With auto-retry off in General settings, a recorded
usage-reset wait backs the visible "Waiting to retry" card but never fires
automatically.
