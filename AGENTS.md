# tb-llm-composer

## Working efficiently (keep token use low)

- Read only the files you need; prefer targeted `grep`/search over reading whole files. Don't re-read a file already in context.
- Make focused edits with minimal context; never echo large unchanged regions or full-file dumps back to the user.
- Don't paste full build/test logs. Run checks, then summarize results in 1-2 lines; show only failing snippets.
- Keep replies short: a brief plan, the edits, and a concise outcome. Skip restating code you just wrote.
- Batch independent reads/searches in one step instead of many sequential calls.

## What this project is

**LLM Composer** is a **Thunderbird MV3 WebExtension** in **TypeScript** that adds LLM help while writing emails.

Features:
- **Compose** from a short prompt (`Ctrl+Alt+L`)
- **Summarize** the reply thread (`Ctrl+Alt+K`)
- **Cancel** an in-flight LLM request (`Ctrl+Alt+C`)
- **Sort a folder** by classifying each message into configured folders (toolbar action popup)
- **Generate a report** over the mailbox via agentic LLM tool-calling (toolbar action popup)
- **Run a workflow**: organise several folders (one combined review) then generate several reports (toolbar action "Workflows" submenu)

It uses any **OpenAI-compatible chat-completions HTTP endpoint**. Endpoint URL, optional bearer token, and model are configured on the options page. The endpoint origin is an opt-in **host permission** (not granted at install); the options page requests it via `hostPermissions.ts` on a user gesture, otherwise `fetch` is blocked by CORS.

## Tech stack

| Concern | Choice |
| --- | --- |
| Language | TypeScript 5 (strict), ES2022, ESM |
| Package manager | **pnpm** (v12.29+), Node **>=26** (CI uses Node 26) |
| Thunderbird | **>=128** (`strict_min_version`; first release with official MV3, plus folder ids, `folders.query`, `rootFolder`, `folderId`/account arrays in `messages.query`) |
| Bundler | Webpack 5 (`ts-loader`, Terser) |
| Linter/format | **Biome** (`biome.json`): 2 spaces, double quotes, width 120 |
| Tests | **Vitest** (node env, `vitest-fetch-mock`) |
| Types | `@types/thunderbird-webext-browser` (`browser.*`) |

## Post-edit checklist (run in order)

Run after every code change. CI (`.github/workflows/ci.yaml`) runs build, lint, test, and `pnpm audit`.

```pwsh
pnpm run lint
pnpm run test
pnpm run build
```

- Lint auto-fix: `pnpm run lint-fix` (safe) or `pnpm run lint-fix-unsafe` (unsafe)
- Optional coverage: `pnpm run test-coverage`
- Packages only: `pnpm run ship` -> both `llm-thunderbird.xpi` (release) and `llm-thunderbird-trace.xpi`
  (same add-on identity and settings, plus report tracing into `<download folder>/llm-composer-trace/`; see
  `src/reportTrace.ts` and `docs/CONTRIBUTING.md`). Both are always regenerated. Only the packages differ —
  they share the production add-on id, so installing one replaces the other in place.

## Project layout

```text
src/
  background.ts              Entry point; registers all browser.* listeners for commands/menus/tabs/alarms and folder-sort action.
  options.ts                 Options page logic (DOM in public/options.html). Folder paths are <select>s filled from the mailbox; "Show advanced options" toggles `.advanced-only` elements (system prompts, per-feature endpoint blocks cloned from #feature-endpoint-template).
  optionsParams.ts           Option/parameter types, DEFAULT_OPTIONS (incl. default system prompts), getPluginOptions() (reads browser.storage.sync), getEndpointSettings(options, feature) and getAdvancedPrompt() — advanced settings only apply while showAdvancedOptions is on.

  llmButtonClickHandling.ts  compose()/summarize()/cancel() flows; per-tab request state (AllRequestsStatus); think-tag stripping;
                             writes results via browser.compose.setComposeDetails — `body` (text converted to HTML) in an HTML
                             composer, `plainTextBody` otherwise; Thunderbird silently ignores the other field. getBodyTail()
                             appends the cached quote (or the signature) below the generated text in the composer's format.
  llmConnection.ts           sendContentToLlm()/callLlmApi(); runAgenticLlm() tool-calling loop; fetch to LLM endpoint;
                             request/response + tool (LlmToolDefinition/LlmToolHandler) types; abort + timeout.
  summary.ts                 Pure summary types + parseSummaryResponse() (JSON {summary, openPoints[single|multi|text]}, plain-text fallback)
                             and formatAnswerInstructions() (popup answers -> compose instructions).
  summaryWindow.ts           Hands a summary to its popup (storage.session + handoff key) and opens it; cleanup on window close.
  summaryPopup.ts            Summary popup UI (public/summary.html): summary, open points as option lists/text boxes, "Write answer".
  promptAndContext.ts        Builds system/user messages (context + prompt) for body, subject, and summary generation.
  emailOrganising.ts         organiseFolder(folder); organise folder messages via LLM and move with browser.messages.move() to FolderRule targets.
                             Runs the deterministic pre-filter pass first (see preFilters.ts) so matched mail never reaches the LLM.
                             planOrganiseFolder(folder) classifies any folder (getActiveMailFolder(windowId) = the one displayed in the clicked window); an OrganisePlan
                             has `sources` and entries carry `sourceIndex`, so mergeOrganisePlans() combines several folders' plans
                             (destinations de-duplicated per account+path) and applyOrganisePlan() moves per source, returning per-source tallies.
                             Also exports resolveFolderPath()/extractTextFromPart() reused by report tools, and the account helpers shared
                             by the report window, workflow editor and runner: reportAccounts()/reportAccountScope() and the
                             load{Accounts,FolderPaths}WithFallback() lookups for extension pages.
  preFilters.ts              Pure matcher for PreFilterRule (field × operator × value, case-insensitive; invalid regex = no match).
                             Thunderbird's own message filters cannot be invoked from a WebExtension, so this reimplements the useful subset.
  hostPermissions.ts         Derive/check/request the opt-in host permission for the configured endpoint origin.

  reportGeneration.ts        generateReport(ReportRequest); builds the report system/scope prompt and drives runAgenticLlm.
  reportTools.ts             Report tool definitions + handlers (ReportScope): search_messages (compact hits {id,date,from,to≤3,toCount?,subject} + filters, returns {hits,returned,truncated,timedOut?,note?}), get_messages (batched, quote-stripped bodies via reportBodyCleanup.ts unless includeQuoted, bounded by a shared per-run budget of maxMessageBodies + maxTotalBodyChars), get_thread (References/headerMessageId lookups + a date-bounded header scan for same-subject siblings across all folders; lookups are capped and every search page is timeout-guarded), aggregate_messages (grouped counts, no bodies). Full-text queries get a short timeout; the first stall disables full-text for the scope (remembered per folder / all-folders in storage.local for 7 days, so later reports skip it) and falls back to client-side term matching on subject/sender/recipients (3+ terms: at least 2 must match when possible). Results are cached per scope object (a report + its refinements) by tool name + args. assertSearchCapabilities() probe. Folder-only search restricts search_messages to the target folder; otherwise ReportScope.accountIds (empty = all) becomes the query's `accountId`. Threads bridge to Sent but stay inside the scope's account(s).
  reportExclusions.ts        Junk/Trash gate (not configurable): every report tool drops messages marked junk or stored in a Junk/Trash folder or its subfolders (folders.query by specialUse), and a folder-only report on such a folder fails.
  reportAttachments.ts       get_attachments tool (only registered while `reportAttachmentsEnabled`): lists a message's attachments, or reads
                             the requested parts after re-checking Junk/Trash, the report's accounts, an allow-list of types (text/csv/json/ics/md/eml,
                             HTML as text; images/PDFs only when their options are on), the size limit and the per-run budget (text shares the body
                             char budget). Images/PDFs come back as a ToolResultWithParts; runAgenticLlm sends those parts in a user message after
                             the step's tool results (tool messages carry text only). Attachment content is labelled untrusted.
  reportFiles.ts             create_file tool (only while `reportFileOutputEnabled`): text files (md/txt/csv/json/ics/html, sanitised names, size and
                             count limits) collected per run into ReportSession.files. saveReportFiles() runs only on a click in the report or
                             workflow results window: requests the optional `downloads` permission, then writes to <download folder>/llm-composer/<date>/.
  reportEditor.ts            ReportEditor: in-place Markdown editing of a rendered report (Edit/Done toggle, Ctrl+Enter keeps, Esc discards).
                             An edit in the report window is sent as `editedReport` with the next refinement (withEditedReport() tells the
                             model); in workflow results it is stored back into the last run (saveEditedWorkflowReport()) for Refine….
  reportBodyCleanup.ts       Pure cleanReportBody(): normalises whitespace, drops <mailto:> duplicates and "-- " signatures, cuts quoted reply history (not for forwards) and reports quotedChars.
  reportHistory.ts           compactReportHistory(): once a report conversation exceeds ~60k chars, replaces old search/thread results (and, later, old bodies) with id/metadata stubs; re-calling the tool restores them from the cache.
  reports.ts                 Report window UI logic (public/reports.html): create/cancel, refine by continuing the agent conversation, "New report" to start over, account multi-select (defaults to the launch folder's account; several accounts lock the folder toggle to "All folders"; disabled with a single account; `reportIncludeLocalFolders` (default false) hides the Local Folders account, and "all listed" is then sent as an explicit `accountIds` list), folder picker limited to the selected account, copy/save txt|md, save/load reusable prompts.
  reportTrace.ts             Dev-build-only tracing of report runs: ReportTrace collects every LLM request/response and tool
                             call, withReportTrace() wraps a run and writes one JSON file per run to <download folder>/llm-composer-trace/.
                             Gated on the webpack-defined `__TRACE_BUILD__`, so normal builds compile it (and the `downloads`
                             permission) away entirely.
  workflows.ts               Workflow model ({organise: [{folder: {accountId,path}, ruleSetId?}], reports: [WorkflowReportStep], schedule}), storage.sync
                             persistence (one `workflow:<id>` key each + `workflowIds` index; normalised on read), the last run's
                             WorkflowRunResult (storage.local `workflowLastResult`) and per-workflow run times (storage.local
                             `workflowRunTimes:<id>`: lastStartedAt for the scheduler, lastCompletedStartedAt for "since last run"
                             report steps). `ruleSetId` is reserved for named organise rule sets.
  workflowSchedule.ts        Pure schedule rules (off | startup | daily [time, weekdays] | interval [hours], catchUp, changedAt):
                             isRunDue() and nextRunTime(); times before `changedAt` never count as missed.
  workflowRunner.ts          startWorkflowRun(): plans every organise step, then persists a WorkflowRunState (storage.session) and opens one
                             combined review, or runs the reports directly. resumeWorkflowRun(runId, tallies | null) marks steps applied/skipped
                             (once per run) and runs the reports sequentially via generateReport; toReportRequest() mirrors the report window's account semantics
                             and turns a `sinceLastRun` step into fractional `days` plus `since` (described to the model).
  workflowsEditor.ts         Workflow editor (public/workflows.html): list + schedule (with last/next run) + organise rows (account/folder) + report cards; autosaves (debounced).
  workflowResults.ts         Results window (public/workflowResults.html): organise tallies, rendered reports with copy / save .md / "Refine…"
                             (opens reports.html?workflowReport=<i>, which preloads that report's scope and text).
  reportExport.ts            Shared by the report and workflow results windows: copyReportText() (clipboard + fallback),
                             downloadReport() (txt/md, citations stripped, local-date filename), handleCitationClick().
  sessionStore.ts            sessionStore() (storage.session, else storage.local) + takeStored() (read-and-remove once).
  reportPrompts.ts           Persist reusable report prompts (name + text) in browser.storage.sync: getSavedPrompts/savePrompt/deletePrompt.

  menu.ts                    Native menu entries for the compose_action (compose/summarize) and toolbar action (organise/report) menus + shortcut labels.
  retrieveSentContext.ts     Gets recent sent mail to a recipient (writing style context).
  originalTabConversation.ts Caches a reply's quote (or forwarded message) in the composer's format (text, or <body> HTML) with the identity it was opened as, one browser.storage.local key per tab; getOriginalTabQuoteForIdentity() swaps the signature after a From change.
  emailHelpers.ts            MIME text extraction; first-recipient address helper; signatures as text/HTML and swapping them (replaceHtmlSignature targets Thunderbird's .moz-signature via DOMParser).
  keepAlive.ts               Alarm-based keep-alive to prevent MV3 suspension during long LLM calls (~90s idle threshold).
  notifications.ts           timedNotification() + notifyOnError() wrapper.
  utils.ts                   escapeHtml()/stripHtml() (one shared entity map), htmlToPlainText(), plainTextToHtml(), getHtmlBodyContent(), getInputElement() helpers.
  thunderbird-alarms.d.ts    Ambient types for alarms API.
  __tests__/                 Vitest specs + setupVitest.ts + testUtils.ts.

manifest.json                MV3 source manifest. Webpack rewrites paths and strips " (dev)" / dev id for production.
webpack.config.js            Builds background.ts + options.ts + reports.ts + the popup/editor pages into build/; copies icons/, public/, and transformed manifest.json.
public/options.html          Options page markup. Includes a "Query available models" control that GETs the OpenAI-style {base}/models (base derived from the chat URL) and, per model, an arrow that upserts params.model into the "Other options" JSON.
public/reports.html          Report window markup.
public/reportRendered.css    Rendered report markdown + citation chip styles, linked by reports.html and workflowResults.html.
public/summary.html          Summary popup markup.
public/workflows.html        Workflow editor markup.
public/workflowResults.html  Workflow results window markup.
icons/                       Extension icons + busy indicator (loader-32px.gif).
docs/CONTRIBUTING.md         Dev/test/release instructions + sample test emails.
docs/create_new_release.md   Release process.
build/                       Generated webpack output (do not edit manually).
```

## Key flows

- **Listener ordering is critical:** in `background.ts`, `browser.commands.onCommand` must remain the first statement or shortcuts can fail after event-page restart.
- **Compose flow:** `executeLlmAction` -> `compose()` gathers compose details, recent sent mails, and reply quote; builds prompt/context in `promptAndContext.ts`; optionally generates subject; calls `sendContentToLlm`; writes result back and re-appends signature/quote.
- **Summarize flow:** `summarize()` asks the LLM for JSON (summary + typed open points) and opens the summary popup instead of touching the body. "Write answer" sends `write-summary-answer`; `writeSummaryAnswer` prepends the formatted answers to the compose body and runs the normal compose flow.
- **Per-tab request state:** singleton `allRequestsStatus` (`AllRequestsStatus`) holds an `AbortController` by `tabId`; cancel aborts active request; compose-action icon switches to `loader-32px.gif` while running.
- **LLM HTTP call:** `sendContentToLlm(messages, signal, feature)` / `runAgenticLlm` (report) resolve the endpoint via `getEndpointSettings` (a per-feature override in advanced mode, else the main endpoint); `callLlmApi` POSTs `{ messages, ...params }` to it, adds `Authorization: Bearer` if a token exists, merges user-abort and timeout signals, and wraps fetch with keep-alive. Summarize/organise always append their required JSON answer format to the (editable) system prompt.
- **Toolbar action menu:** `browser.action` is a native menu (`"type": "menu"`) whose entries (`organise-folder`, `create-report`, and the `workflows` submenu with `run-workflow:<id>` / `edit-workflows` / `workflow-results`) are registered via `browser.menus` in `menu.ts`, matching the compose_action menu. `background.ts` `menus.onClicked` routes those ids; other ids fall through to the LLM action handler.
- **Pre-filter pass:** before any LLM call, `prepareOrganise` applies `options.preFilterRules` (first match wins) — a match moves the message to the rule's `targetFolderPath`, or leaves it in place when that is empty, and removes it from the classifier's set either way. Its tallies are folded into the run summary and reported in their own notification. Configured in the options "Organise Folder" section, which also links to Thunderbird's native message filters (Tools ▸ Message Filters) since those cannot be triggered from an add-on.
- **Folder sort flow:** `organiseFolder` classifies + moves messages one chunk at a time (moves happen right after each chunk is labelled, so progress is durable), reporting a percentage via an `onProgress` callback shown through the running-job UI (see below); its cancel entry (or the shortcut) aborts the in-flight run. On abort the run still shows the final popup summarising what was moved so far.
- **Report flow:** report window (`reports.ts`) sends `generate-report` with a `ReportRequest`; `generateReport` probes search capability (`assertSearchCapabilities`), then `runAgenticLlm` loops the model with `search_messages`/`get_messages`/`get_thread`/`aggregate_messages` tools (token-frugal: metadata first, full bodies fetched in batches on demand under a per-run body budget) up to `reportMaxSteps`. Tool calls requested in one step run concurrently (results appended in request order), reasoning is stripped from assistant tool-call turns before they enter the history, old tool results are compacted by `compactReportHistory`, and `reportDisableThinking` adds `chat_template_kwargs.enable_thinking=false` to every step. While it runs, `runAgenticLlm` emits `AgenticProgress` (`llmCalls`/`toolCalls`/`phase`) via an `onProgress` callback; the background relays it to the window as `report-progress` messages, which the popup shows as a live counter row with a Stop button. Stop (or the send-button stop glyph) sends `cancel-report`, which aborts. Refining continues the same agent conversation: `runAgenticLlm` returns the full message history, the background keeps it per report window (`reportSessions`), and a follow-up Create sends `continueConversation: true` so `continueReport` appends the new instruction to that history instead of starting over; if the window's days/folder/accounts changed since, it switches to a new scope (fresh tool cache) and tells the model the new scope. The "New report" button sends `reset-report` to drop the stored conversation. Prompts can be saved by name and re-loaded via a dropdown (`reportPrompts.ts`, `browser.storage.sync`).
- **Running job:** organise runs and workflows share one job slot in `background.ts` (`beginJob`/`updateJob`/`endJob`): while a job runs, the toolbar entries (incl. the Workflows submenu) are replaced by a single `cancel-job` entry titled with the live status, and the action title/icon mirror it. The organise shortcut cancels whatever job runs.
- **Workflow flow:** toolbar `run-workflow:<id>` (or `run-workflow` message from the editor) → `startWorkflowRun` plans all organise steps quietly. If anything would move, the job UI ends and `openConfirmWindow` stores the merged plan with `workflow: {runId, workflowName}`; the run waits. OK → `applyConfirmedPlan` (claims the plan first) applies moves and calls `continueWorkflow(runId, tallies)`; closing/cancelling the window → `onConfirmWindowClosed` (window→plan key persisted in storage.session, survives suspension) calls `continueWorkflow(runId, null)` = skip all moves. Both resume under a new job UI, run the reports, store the result and open the results window. The Workflows submenu is rebuilt on `storage.onChanged` (sync) for workflow keys.
- **Workflow schedules:** `background.ts` keeps one `workflow-schedule:<id>` alarm per scheduled workflow at its `nextRunTime`. Alarms are re-derived (serialised `syncWorkflowSchedules`) on startup, install/update and schedule edits (alarms survive suspension; the `storage.onChanged` listener ignores edits that change neither a schedule nor a name); only `runtime.onStartup` queues due runs (startup workflows, or missed daily/interval runs with `catchUp`) after a 1-minute sync delay. The alarm handler re-checks `isRunDue` (so duplicate triggers cannot run twice), retries in 5 minutes while another job runs, queues the next run, then starts the workflow.
- **Think-tag handling:** `<think>...</think>` is stripped from Compose/Summarize/Report output unless disabled — `shouldStripThinkTag(options, feature)` uses `stripThinkTagByFeature` in advanced mode, else the global `strip_think_tag`. Organise always strips (it parses JSON).

## Conventions and gotchas

- Use Promise-based `browser.*`, never `chrome.*`.
- Persisted settings: `browser.storage.sync` under `options`; per-tab cache: `browser.storage.local`. Always read options via `getPluginOptions()` (merges with `DEFAULT_OPTIONS`).
- TypeScript is strict: no unused locals/params, no implicit `any`, no fallthrough; prefer narrow typing and `LlmRoles` for message roles.
- Add really concise docstrings to functions whose behavior is not obvious from the prototype.
- Log prefixes are namespaced (`SORT:`, `MENU:`, `LLM-CONNECTION:`, `KEEP-ALIVE:`, `LLM-CONVO-CACHE:`). Production build drops `console.log`/`console.info` via Terser `drop_console`; keep user-visible failures on `console.error` + notifications.
- Preserve dev/prod split: new top-level buttons/titles should include `" (dev)"` in `manifest.json` so dev installs do not clash with production (`webpack.config.js` transform strips it for prod).
- Tests run in node with `globals: true`; fetch/network is mocked by `vitest-fetch-mock` (`src/__tests__/setupVitest.ts`).
- Folder paths are only unique per account (every IMAP account has `/INBOX`): pass an `accountId` to `resolveFolderPath`/`getAllFolderPaths`, or a `createFolderPathResolver()` (prefers an account, loads each account's tree once) for account-less option paths (organise rules resolve in the displayed folder's account first).
- Compose uses the tab's *current* identity: `getPlainTextSignature()`/`getHtmlSignature()` and `getOriginalTabQuoteForIdentity()` (swaps the opening identity's signature in the quote cached at open). Sent-mail style context only reads that identity's account's Sent folder.
- Plain-text and HTML composers are both supported: replies/forwards are cached in the composer's format, prompts use `htmlToPlainText()` of the HTML body, and results are written as `body` (HTML) or `plainTextBody` to match the composer. Summarize is for replies only (menu and shortcut).
- Commits and PRs: do not mention AI/agents (no `Co-Authored-By` AI trailers, no "Generated with" lines) — AI assistance is assumed. Sign off commits (`git commit -s`).

## References

- Thunderbird WebExtension API: https://webextension-api.thunderbird.net/en/stable/
- Thunderbird add-on docs: https://developer.thunderbird.net/add-ons/about-add-ons
- Local dev and temporary add-on loading: `docs/CONTRIBUTING.md`
