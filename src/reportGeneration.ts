import {
  type AgenticProgress,
  isLlmTextCompletionResponse,
  type LlmApiRequestMessage,
  LlmRoles,
  type LlmTextCompletionResponse,
  runAgenticLlm,
  sendContentToLlm,
  type TgiErrorResponse,
} from "./llmConnection";
import { getAdvancedPrompt, getPluginOptions, type Options, shouldStripThinkTag } from "./optionsParams";
import { type AttachmentPolicy, getAttachmentsToolDefinition } from "./reportAttachments";
import { createFileHandler, createFileToolDefinition, type ReportFile } from "./reportFiles";
import { compactReportHistory } from "./reportHistory";
import {
  accountSetKey,
  assertSearchCapabilities,
  createReportToolHandlers,
  type ReportScope,
  reportToolDefinitions,
} from "./reportTools";
import { currentTrace, type TraceRequestInfo, withReportTrace } from "./reportTrace";
import { DAY_MS, localDateYmd, stripThinkTags } from "./utils";

export interface ReportRequest {
  prompt: string;
  days: number;
  /** Set when `days` was derived from a start time (ISO), e.g. a workflow's previous run; described to the model. */
  since?: string;
  folderOnly: boolean;
  folder: { accountId: string; path: string } | null;
  /** Accounts to search when not folder-only; empty (or absent) = every account. */
  accountIds?: string[];
  /** Display names for `accountIds` (same order), used to describe the scope to the model. */
  accountNames?: string[];
}

/**
 * A report generation result plus the state needed to continue the same agent conversation:
 * the full message history and the scope its tools are bound to.
 */
export interface ReportSession {
  report: string;
  /** Files the model created in this run (create_file), saved only on the user's click. */
  files: ReportFile[];
  messages: LlmApiRequestMessage[];
  scope: ReportScope;
}

/** Build the scope-describing user preamble for the run. */
function buildScopePreamble(request: ReportRequest): string {
  const names = request.accountNames?.length ? request.accountNames : (request.accountIds ?? []);
  const accountsText =
    names.length === 0 ? "" : ` of the account${names.length > 1 ? "s" : ""} ${names.map((n) => `"${n}"`).join(", ")}`;
  const scopeText =
    request.folderOnly && request.folder ? `only the folder "${request.folder.path}"` : `all folders${accountsText}`;
  const runDate = new Date();
  // Matches the tools' default window, which never starts after `since`.
  const since = request.since ? Date.parse(request.since) : Number.NaN;
  const fromMs = runDate.getTime() - request.days * DAY_MS;
  const fromDate = new Date(Number.isNaN(since) ? fromMs : Math.min(fromMs, since));
  return [
    `Search scope: ${scopeText}.`,
    request.since
      ? `Time window: messages since the previous run of this report (${new Date(request.since).toLocaleString()}) by default.`
      : `Time window: messages from the last ${request.days} day(s) by default.`,
    `Default date range (computed now): ${localDateYmd(fromDate)} to ${localDateYmd(runDate)}.`,
    `Report run date: ${localDateYmd(runDate)}.`,
    "If your report includes a date range or generated-on line, use these exact dates.",
  ].join("\n");
}

/**
 * Start a fresh agentic report generation for the given request. Validates search capabilities
 * first, then loops the LLM with email-search tools. Returns the report plus the conversation
 * state (messages + scope) so it can be continued via {@link continueReport}.
 */
export async function generateReport(
  request: ReportRequest,
  abortSignal: AbortSignal,
  onProgress?: (progress: AgenticProgress) => void,
): Promise<ReportSession> {
  const startedAt = Date.now();
  const options = await getPluginOptions();

  const scope = scopeFromRequest(request, options);

  console.log(
    "REPORT: starting generation " +
      `(days=${request.days}, folderOnly=${request.folderOnly}, folder=${request.folder?.path ?? "(all)"}, accounts=${request.accountIds?.join("|") || "(all)"}, ` +
      `promptChars=${request.prompt.length})`,
  );

  return withReportTrace("report", traceInfo(request.prompt, scope), options, async () => {
    // Hard requirement: fail loudly if the mailbox cannot be searched the way we need.
    await assertSearchCapabilities(scope);
    console.log("REPORT: search capability probe succeeded");
    currentTrace()?.note("search capability probe succeeded");

    const messages: LlmApiRequestMessage[] = [
      { role: LlmRoles.SYSTEM, content: getAdvancedPrompt(options, "reportSystemPrompt") },
      { role: LlmRoles.USER, content: buildScopePreamble(request) },
      { role: LlmRoles.USER, content: `Report request:\n${request.prompt}` },
    ];

    return runReportLoop(messages, scope, options.reportMaxSteps, startedAt, abortSignal, onProgress);
  });
}

/** Describe a run for the (dev-build only) trace file. */
function traceInfo(prompt: string, scope: ReportScope): TraceRequestInfo {
  return {
    prompt,
    days: scope.defaultDays,
    folderOnly: scope.folderOnly,
    folderPath: scope.folder?.path ?? null,
    accountIds: scope.accountIds,
  };
}

/** The scope fields the report window controls. */
function requestScopeFields(request: ReportRequest) {
  return {
    folderOnly: request.folderOnly,
    folder: request.folder,
    accountIds: request.accountIds ?? [],
    defaultDays: request.days,
    since: request.since,
  };
}

function scopeFromRequest(request: ReportRequest, options: Options): ReportScope {
  return {
    ...requestScopeFields(request),
    maxSearchResults: options.reportMaxSearchResults,
    maxMessageBodies: options.reportMaxMessageBodies,
    maxTotalBodyChars: options.reportMaxTotalBodyChars,
  };
}

/** True when the report window's days/folder settings differ from the scope a session was built with. */
function scopeChanged(scope: ReportScope, request: ReportRequest): boolean {
  return (
    scope.defaultDays !== request.days ||
    scope.since !== request.since ||
    scope.folderOnly !== request.folderOnly ||
    scope.folder?.accountId !== request.folder?.accountId ||
    scope.folder?.path !== request.folder?.path ||
    accountSetKey(scope.accountIds) !== accountSetKey(request.accountIds ?? [])
  );
}

/**
 * Continue an existing report conversation: append the user's refinement as a new turn and keep
 * looping the same agent (with its accumulated context and tool history) instead of starting over.
 * If the user changed the time window or folder scope in the meantime, the refinement runs with the
 * new scope and the model is told about it.
 */
export async function continueReport(
  session: { messages: LlmApiRequestMessage[]; scope: ReportScope },
  request: ReportRequest,
  abortSignal: AbortSignal,
  onProgress?: (progress: AgenticProgress) => void,
): Promise<ReportSession> {
  const startedAt = Date.now();
  const options = await getPluginOptions();
  const { prompt } = request;

  // A new scope object also starts a fresh tool-result cache, whose entries depend on the old defaults.
  const changed = scopeChanged(session.scope, request);
  const scope: ReportScope = changed ? { ...session.scope, ...requestScopeFields(request) } : session.scope;

  console.log(
    `REPORT: continuing conversation (priorMessages=${session.messages.length}, promptChars=${prompt.length}, ` +
      `scopeChanged=${changed})`,
  );

  const messages: LlmApiRequestMessage[] = [
    ...session.messages,
    ...(changed
      ? [{ role: LlmRoles.USER, content: `The search scope has changed:\n${buildScopePreamble(request)}` }]
      : []),
    {
      role: LlmRoles.USER,
      content:
        "Refine the previous report according to the following instructions, reusing what you already " +
        `gathered and only searching again if needed:\n${prompt}`,
    },
  ];

  return withReportTrace("refine", traceInfo(prompt, scope), options, () =>
    runReportLoop(messages, scope, options.reportMaxSteps, startedAt, abortSignal, onProgress),
  );
}

/**
 * Rebuild a minimal session from a report the popup is still displaying. The background is an MV3
 * event page, so its in-memory conversation is lost whenever it is suspended between runs (i.e. while
 * the user reads the report and types a follow-up). Without this, a refinement would silently restart
 * a full agentic search instead of refining the text on screen. The tool history is gone, so the
 * reconstruction carries only the scope and the report itself as the last assistant turn.
 */
export async function rebuildSessionFromReport(
  request: ReportRequest,
  reportText: string,
): Promise<{ messages: LlmApiRequestMessage[]; scope: ReportScope }> {
  const options = await getPluginOptions();
  const scope = scopeFromRequest(request, options);
  const messages: LlmApiRequestMessage[] = [
    { role: LlmRoles.SYSTEM, content: getAdvancedPrompt(options, "reportSystemPrompt") },
    { role: LlmRoles.USER, content: buildScopePreamble(request) },
    {
      role: LlmRoles.USER,
      content:
        "This is the report you produced earlier in this session. The details you gathered to write it " +
        "are no longer in the conversation, so treat the report text itself as the source of truth.",
    },
    { role: LlmRoles.ASSISTANT, content: reportText },
  ];
  console.log(`REPORT: rebuilt lost session from displayed report (reportChars=${reportText.length})`);
  return { messages, scope };
}

/**
 * Tell a continued conversation that the user edited the report, so a refinement builds on their version
 * rather than on the model's last answer. Returns the session unchanged without an edit.
 */
export function withEditedReport<T extends { messages: LlmApiRequestMessage[] }>(session: T, edited?: string): T {
  if (!edited?.trim()) return session;
  const note =
    "I edited the report. This edited version is now the current report; keep my changes unless I ask " +
    `otherwise:\n\n${edited}`;
  return { ...session, messages: [...session.messages, { role: LlmRoles.USER, content: note }] };
}

/**
 * Continue a report conversation WITHOUT search/tools: append the user's instruction and make a single
 * plain chat completion so the model only rewrites/restructures the report it already produced. Backs the
 * "refine current text without search" option — it spends no search budget and touches no mailbox data.
 */
export async function continueReportWithoutSearch(
  session: { messages: LlmApiRequestMessage[]; scope: ReportScope },
  prompt: string,
  abortSignal: AbortSignal,
  onProgress?: (progress: AgenticProgress) => void,
): Promise<ReportSession> {
  const startedAt = Date.now();
  const options = await getPluginOptions();

  console.log(
    `REPORT: continuing WITHOUT search (priorMessages=${session.messages.length}, promptChars=${prompt.length})`,
  );

  const messages: LlmApiRequestMessage[] = [
    ...session.messages,
    {
      role: LlmRoles.USER,
      content:
        "Revise the report according to the following instructions. Do NOT search or call any tools — only " +
        "rewrite and restructure the report you already produced, reusing the information already gathered:\n" +
        prompt,
    },
  ];

  return withReportTrace("refine-no-search", traceInfo(prompt, session.scope), options, () =>
    runNoSearchRefinement(
      messages,
      session.scope,
      shouldStripThinkTag(options, "report"),
      startedAt,
      abortSignal,
      onProgress,
    ),
  );
}

/** The single plain chat completion behind {@link continueReportWithoutSearch}. */
async function runNoSearchRefinement(
  messages: LlmApiRequestMessage[],
  scope: ReportScope,
  stripThinkTag: boolean,
  startedAt: number,
  abortSignal: AbortSignal,
  onProgress?: (progress: AgenticProgress) => void,
): Promise<ReportSession> {
  onProgress?.({ llmCalls: 0, toolCalls: 0, phase: "Rewriting the report…" });
  const response = await sendContentToLlm(messages, abortSignal, "report");
  if (!isLlmTextCompletionResponse(response)) {
    throw new Error(
      "The LLM endpoint returned an error while refining the report: " +
        `${(response as TgiErrorResponse).error?.message ?? "unknown error"}.`,
    );
  }

  const rawReport = (response as LlmTextCompletionResponse).choices?.[0]?.message?.content ?? "";
  const finalReport = stripThinkTag ? stripThinkTags(rawReport) : rawReport;
  assertNonEmptyReport(rawReport, finalReport);
  messages.push({ role: LlmRoles.ASSISTANT, content: rawReport });
  onProgress?.({ llmCalls: 1, toolCalls: 0, phase: "Writing the report…" });

  console.log(
    `REPORT: no-search refinement completed (elapsedMs=${Date.now() - startedAt}, ` +
      `rawChars=${rawReport.length}, finalChars=${finalReport.length})`,
  );

  return { report: finalReport, files: [], messages, scope };
}

/**
 * Fail loudly when a run produces no report text. `content` is optional in a chat completion, and
 * think-tag stripping can empty an otherwise non-empty reply, so a run can "succeed" with nothing to
 * show — which would surface as a ready-looking report window that renders and saves nothing.
 */
function assertNonEmptyReport(rawReport: string, finalReport: string): void {
  if (finalReport.trim()) return;
  throw new Error(
    rawReport.trim()
      ? "The model replied with reasoning only (<think>…</think>) and no report text. Disable " +
          "'Strip think tags' in the options to keep that text, or try the request again."
      : "The model returned an empty report. It most likely hit its output-length limit or declined " +
          "the request — try a narrower time window or a simpler request.",
  );
}

/** What reports may read from attachments, or undefined while attachments are off. */
export function attachmentPolicy(options: Options): AttachmentPolicy | undefined {
  if (!options.reportAttachmentsEnabled) return undefined;
  return {
    images: options.reportAttachmentImages,
    pdf: options.reportAttachmentPdf,
    maxBytes: options.reportMaxAttachmentKb * 1024,
    maxAttachments: options.reportMaxAttachments,
  };
}

/** Shared agentic loop for both fresh and continued report runs. */
async function runReportLoop(
  messages: LlmApiRequestMessage[],
  scope: ReportScope,
  maxSteps: number,
  startedAt: number,
  abortSignal: AbortSignal,
  onProgress?: (progress: AgenticProgress) => void,
): Promise<ReportSession> {
  const options = await getPluginOptions();
  const policy = attachmentPolicy(options);
  const handlers = createReportToolHandlers(scope, abortSignal, policy);
  const files: ReportFile[] = [];
  const tools = [
    ...reportToolDefinitions,
    ...(policy ? [getAttachmentsToolDefinition(policy)] : []),
    ...(options.reportFileOutputEnabled ? [createFileToolDefinition] : []),
  ];
  if (options.reportFileOutputEnabled) handlers.create_file = createFileHandler(files);
  console.log(`REPORT: entering agentic loop (maxSteps=${maxSteps}, maxSearchResults=${scope.maxSearchResults})`);

  try {
    const { report: rawReport, messages: finalMessages } = await runAgenticLlm(
      messages,
      tools,
      handlers,
      abortSignal,
      maxSteps,
      onProgress,
      compactReportHistory,
    );
    const stripThink = shouldStripThinkTag(options, "report");
    const finalReport = stripThink ? stripThinkTags(rawReport) : rawReport;
    assertNonEmptyReport(rawReport, finalReport);

    console.log(
      "REPORT: generation completed " +
        `(elapsedMs=${Date.now() - startedAt}, rawChars=${rawReport.length}, finalChars=${finalReport.length}, ` +
        `strippedThinkTags=${stripThink})`,
    );

    return { report: finalReport, files, messages: finalMessages, scope };
  } catch (e) {
    console.error(`REPORT: generation failed after ${Date.now() - startedAt}ms`, e);
    throw e;
  }
}
