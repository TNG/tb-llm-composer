# Workflows — implementation plan

A **workflow** is a named, saved sequence of steps run with one click (or on Thunderbird start): first a series of
organise steps on separate source folders, then a series of report generations. Typical use: open Thunderbird in the
morning, get the inbox(es) sorted and a todo summary plus one or more digests generated.

```text
Workflow "Morning"
  1. Organise  account=Work    folder=/INBOX          (rules: global)
  2. Organise  account=Private folder=/INBOX          (rules: global)
  3. Report    "Todo summary"  accounts=[Work]         days=1  -> todo-{date}.md
  4. Report    "Dev digest"    folder=Work:/INBOX/GitHub days=1 -> digest-{date}.md
```

## Decisions

| Topic | Decision |
| --- | --- |
| Step order | All organise steps first, then reports, sequentially (reports see the sorted mailbox; predictable endpoint load). A failing step is recorded and the run continues. |
| Organise confirmation | **One combined review**: all organise steps only classify, then one popup shows every planned move grouped by account/source folder. The workflow **waits for that confirmation** before anything moves or any report runs. **Cancel / closing the popup skips all moves, but the workflow continues** with the reports. |
| Report output | Results window + optional Markdown file per report step via `browser.downloads` into `<Downloads>/<subdir>/<fileName>` (`{date}` template). `downloads` is an **optional permission**, requested on a user gesture. |
| Trigger | Toolbar "Run workflow ▸" submenu (+ optional shortcut for a default workflow) and an optional per-workflow "run on Thunderbird start, at most once per day" — started only **after accounts have synced** (heuristic, see below). |
| Organise rule sets | Later (phase 3). The model reserves `ruleSetId` now; v1 always uses the global rules. |
| Multi-account | Every folder reference is account-qualified (`{ accountId, path }`); organise targets resolve in the source folder's account first. |

## Data model (`src/workflows.ts`)

Organise and report steps are two separate ordered lists (organise always runs first, so a mixed list
would only suggest an ordering that cannot happen). Phase 2 adds `output`, `saveDir` and `runOnStartup`.

```ts
interface FolderRef { accountId: string; path: string }
interface WorkflowOrganiseStep { folder: FolderRef; ruleSetId?: string } // undefined = global rules
interface WorkflowReportStep { name: string; prompt: string; days: number;
  folderOnly: boolean; folder: FolderRef | null; accountIds: string[] }  // accountIds [] = all listed
interface Workflow { id: string; name: string; organise: WorkflowOrganiseStep[]; reports: WorkflowReportStep[] }
```

Stored in `browser.storage.sync` as one key per workflow (`workflow:<id>`) plus an index key — the 8 KB per-item sync
quota would otherwise be hit by long report prompts. Last startup-run date and last run results live in
`storage.local`.

## Refactors

1. `prepareOrganise(source, rules, preFilterRules)` instead of reading the active folder and global options itself;
   the existing toolbar flow passes the displayed folder.
2. `OrganisePlan` becomes a list of groups `{ source, entries, folders }`; the single-folder flow is one group. The
   confirm popup (`organiseConfirm.ts`) renders groups; apply re-resolves targets per group's account.
3. Extract the organise run state (abort controller, progress menu, action icon) from `background.ts` into a shared
   "running job" module used by organise and workflows (one job at a time).
4. Reports: reuse `generateReport(ReportRequest, signal, onProgress)` unchanged.

## Runner (`src/workflowRunner.ts`)

1. (Startup only) wait for sync.
2. Plan every organise step (classification only), with progress `step i/n: Organise <account>/<folder> NN%`.
3. If any moves are planned: persist the run state (completed steps, pending combined plan, remaining report steps)
   in `storage.session` and open the combined review popup. The background may be suspended while it is open, so the
   run resumes from storage on the popup's `confirm` / `cancel` message (or on window close = cancel).
   - Confirm: apply the (possibly adjusted) moves, then continue.
   - Cancel/close: skip all moves, then continue.
4. Run report steps sequentially; save Markdown where configured (citations stripped, as in `saveReport`).
5. Open the results window (`public/workflowResults.html`): organise tallies, one section per report rendered with
   `renderReportHtml`, per-step errors, "Open in report window" to refine (via `rebuildSessionFromReport`). Last run
   is kept in `storage.local` for reopening.

Cancel from the toolbar entry aborts the current step and stops the run.

## Waiting for account sync (startup trigger)

The WebExtension API has no "sync finished" event, so this is a heuristic:

- Minimum initial delay (~20 s); if `navigator.onLine` is false, wait for `online`.
- Poll `folders.getFolderInfo` message counts for every folder the workflow touches plus each account's Inbox every
  ~10 s; start once counts are stable for ~30 s and no `messages.onNewMailReceived` fired in that window.
- Maximum wait (~3 min), then run anyway and flag "sync may have been incomplete" in the results window.
- Toolbar entry shows `Workflow "<name>" waiting for sync… (cancel)`. Manual runs use the same check with a short
  quiet period.
- **Spike first:** verify in a real profile that `getFolderInfo` counts change during the startup IMAP sync (some
  servers only update on folder open). Fallback: fixed delay + `onNewMailReceived` quiescence.

## Editor UI

Dedicated `public/workflows.html` (linked from options and the toolbar menu): workflow list, ordered step cards;
organise steps get an account + folder picker; report steps reuse the report window's account/folder controls and can
load saved prompts; per-report output file name; workflow save subfolder and "run on start" toggle.

## Phases

Status: phase 1 implemented, plus schedules (startup / daily / interval with catch-up, fixed 1-minute
startup delay instead of the sync heuristic) and "since last run" report windows (the review popup restricts each email's destinations to its source's
account; the results window offers copy / save .md / "Refine…" into the report window).

1. Organise refactor + multi-group plan/confirm popup, workflow storage, runner (organise + reports, combined review
   with wait/skip semantics), toolbar submenu + progress/cancel, results window, editor. Tests for storage, runner
   state machine (confirm / cancel / suspend-resume), refactored organise.
2. Markdown export via optional `downloads`, file-name templates, startup trigger with sync wait (after the spike).
3. Named organise rule sets (global rules become "Default").

Each phase updates `AGENTS.md`, `docs/USERGUIDE.md`, and `README.md`.
