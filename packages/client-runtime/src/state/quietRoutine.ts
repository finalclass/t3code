// Fork: a bot's quiet routine run that finds nothing leaves nothing to notice (FORK.md, "Quiet
// routine runs"). A scheduled prompt carrying QUIET_ROUTINE_TAG is quiet; an empty run replies
// exactly QUIET_ROUTINE_EMPTY_REPLY. Anything else is a visible run; doubt resolves to visible.
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { deadlineStore } from "../clock.ts";
import { botThreadIdFor } from "./bots.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type {
  EnvironmentThreadShell,
  ThreadRunSummary,
  ThreadStructure,
  ThreadStructureTurnItem,
} from "./models.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

/** Marks a scheduled task's prompt as a quiet routine. */
export const QUIET_ROUTINE_TAG = "[[cicha-rutyna]]";
/** The whole reply of a quiet routine run that found nothing. */
export const QUIET_ROUTINE_EMPTY_REPLY = "[[nic-nowego]]";
/** The sentence to add to a routine's prompt to make it quiet. */
export const QUIET_ROUTINE_PROMPT_SENTENCE = `${QUIET_ROUTINE_TAG} Jeśli sprawdzenie się powiodło i nie ma nic nowego, odpowiedz wyłącznie ${QUIET_ROUTINE_EMPTY_REPLY}, bez żadnego innego tekstu. Jeśli sprawdzenia nie udało się wykonać, napisz o tym normalnie.`;
/** How long a bot's dot and notification wait for a run to be told quiet or visible. */
const QUIET_ROUTINE_RESOLVE_TIMEOUT_MS = 4_000;

const SCHEDULED_TASK_MESSAGE_PREFIX = "scheduled-task-message:";

interface PromptMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly scheduledTaskId?: unknown;
}

function isScheduledPrompt(message: PromptMessage): boolean {
  if (message.role !== "user") return false;
  return (
    message.scheduledTaskId !== undefined || message.id.startsWith(SCHEDULED_TASK_MESSAGE_PREFIX)
  );
}

/** A routine's prompt that asks to be quiet: sent by a scheduled task and carrying the tag. */
export function isQuietRoutinePrompt(message: PromptMessage): boolean {
  return isScheduledPrompt(message) && message.text.includes(QUIET_ROUTINE_TAG);
}

/**
 * The reply is the empty-run marker alone. Tolerated around it: surrounding whitespace, and one
 * pair of inline backticks, since agents often format a token as code. Nothing else is: any other
 * text, a fenced code block or a second marker makes the reply, and so the run, visible.
 */
export function isQuietRoutineEmptyReply(text: string): boolean {
  let reply = text.trim();
  if (reply.length > 2 && reply.startsWith("`") && reply.endsWith("`")) {
    reply = reply.slice(1, -1).trim();
  }
  return reply === QUIET_ROUTINE_EMPTY_REPLY;
}

/** A timeline message, enough to tell a quiet routine's prompt. */
export type QuietRoutinePromptMessage = PromptMessage;

/** Neighbouring quiet runs an open thread shows as one row; the first run keys it. */
export interface QuietRoutineFold {
  readonly runId: RunId;
  readonly startedAt: string;
  /** When the fold's latest run started; the row shows it. */
  readonly latestAt: string;
  readonly runIds: ReadonlySet<RunId>;
  readonly expanded: boolean;
  /** The first run's prompt: it stays among the entries, and its row marks where the fold goes. */
  readonly anchorId: string;
}

interface FoldDraft {
  runId: RunId;
  startedAt: string;
  latestAt: string;
  runIds: Set<RunId>;
  anchorId: string | null;
}

/**
 * Folds an open thread's empty quiet routine runs: returns the entries to show (a collapsed fold's
 * entries left out, but for its anchor) and the folds. Anything between two quiet runs keeps them
 * in separate folds. Only runs in `quietRunIds` (see `quietRoutineEmptyRunIds`) fold.
 */
export function foldQuietRoutineEntries<Entry extends { readonly createdAt: string }>(
  entries: ReadonlyArray<Entry>,
  options: {
    readonly idOf: (entry: Entry) => string;
    readonly runIdOf: (entry: Entry) => RunId | null;
    readonly messageOf: (entry: Entry) => QuietRoutinePromptMessage | null;
    readonly activeRunId: RunId | null;
    readonly quietRunIds: ReadonlySet<RunId>;
    readonly expandedRunIds: ReadonlySet<RunId> | undefined;
  },
): { readonly entries: ReadonlyArray<Entry>; readonly folds: ReadonlyArray<QuietRoutineFold> } {
  const quietRunIds = new Set(options.quietRunIds);
  if (options.activeRunId !== null) quietRunIds.delete(options.activeRunId);
  if (quietRunIds.size === 0) return { entries, folds: [] };
  const drafts: FoldDraft[] = [];
  const draftByRunId = new Map<RunId, FoldDraft>();
  let open: FoldDraft | null = null;
  for (const entry of entries) {
    const runId = options.runIdOf(entry);
    if (runId === null || !quietRunIds.has(runId)) {
      open = null;
      continue;
    }
    let draft = draftByRunId.get(runId);
    if (draft === undefined) {
      if (open === null) {
        open = {
          runId,
          startedAt: entry.createdAt,
          latestAt: entry.createdAt,
          runIds: new Set(),
          anchorId: null,
        };
        drafts.push(open);
      }
      draft = open;
      draft.runIds.add(runId);
      draft.latestAt = entry.createdAt;
      draftByRunId.set(runId, draft);
    }
    const message = options.messageOf(entry);
    if (draft.anchorId === null && message !== null && isQuietRoutinePrompt(message)) {
      draft.anchorId = options.idOf(entry);
    }
  }
  const folds: QuietRoutineFold[] = drafts.flatMap((draft) =>
    draft.anchorId === null
      ? []
      : [
          {
            runId: draft.runId,
            startedAt: draft.startedAt,
            latestAt: draft.latestAt,
            runIds: draft.runIds,
            expanded: options.expandedRunIds?.has(draft.runId) ?? false,
            anchorId: draft.anchorId,
          },
        ],
  );
  const foldByRunId = new Map<RunId, QuietRoutineFold>();
  for (const fold of folds) for (const runId of fold.runIds) foldByRunId.set(runId, fold);
  return {
    entries: entries.filter((entry) => {
      const runId = options.runIdOf(entry);
      const fold = runId === null ? undefined : foldByRunId.get(runId);
      return fold === undefined || fold.expanded || options.idOf(entry) === fold.anchorId;
    }),
    folds,
  };
}

/**
 * Places each fold's row where its anchor's row is, by the entries' order rather than their time:
 * a collapsed fold's row replaces the anchor's, an expanded one goes right before it. A fold whose
 * anchor no row shows goes before the first row that starts after it.
 */
export function placeQuietRoutineFolds<
  Row extends { readonly id: string; readonly createdAt: string | null },
>(
  rows: ReadonlyArray<Row>,
  folds: ReadonlyArray<QuietRoutineFold>,
  foldRow: (fold: QuietRoutineFold) => Row,
): Row[] {
  const byAnchor = new Map(folds.map((fold) => [fold.anchorId, fold]));
  const placed = new Set<QuietRoutineFold>();
  const result: Row[] = [];
  for (const row of rows) {
    const fold = byAnchor.get(row.id);
    if (fold === undefined || placed.has(fold)) {
      result.push(row);
      continue;
    }
    placed.add(fold);
    result.push(foldRow(fold));
    if (fold.expanded) result.push(row);
  }
  const unplaced = folds.filter((fold) => !placed.has(fold));
  if (unplaced.length === 0) return result;
  const merged: Row[] = [];
  let next = 0;
  for (const row of result) {
    while (
      next < unplaced.length &&
      row.createdAt !== null &&
      Date.parse(row.createdAt) > Date.parse(unplaced[next]!.startedAt)
    ) {
      merged.push(foldRow(unplaced[next]!));
      next += 1;
    }
    merged.push(row);
  }
  for (; next < unplaced.length; next += 1) merged.push(foldRow(unplaced[next]!));
  return merged;
}

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * visible: not quiet, or it said something, got another message, failed or stopped. quiet-active:
 * still running. quiet-empty: completed with nothing but the marker. unknown: the projection does
 * not hold the run, all of its entries or its final reply yet.
 */
export type QuietRoutineRunVerdict = "visible" | "quiet-active" | "quiet-empty" | "unknown";

// A thread structure (the web's quiet projection) leaves a reply's text to its message.
type RunProjection = Pick<
  ThreadStructure,
  "runs" | "attempts" | "nodes" | "messages" | "turnItems"
>;
type TurnItem = ThreadStructureTurnItem;

/**
 * The only kinds of entries an empty quiet run may hold besides its prompt and the agent's replies:
 * work the user sees only by opening it. Any other kind, including one added later, shows the run.
 */
const QUIET_ROUTINE_WORK_ITEM_TYPES: ReadonlySet<string> = new Set([
  "reasoning",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "checkpoint",
]);

// A tool whose output the timeline shows inline: an HTML render, an MCP app, a viewed image, a
// message sent to the user, a delegated task. Mirrors the server's inline work output check.
const INLINE_TOOL_OUTPUT =
  /htmlRender|t3McpApp|viewedImagePath|sentMessage|delegate.task|send.to.user|html.render/i;

function showsToolOutput(item: Extract<TurnItem, { readonly type: "dynamic_tool" }>): boolean {
  if (item.viewedImagePath != null) return true;
  try {
    const json = JSON.stringify([item.toolName, item.input, item.output]);
    return json === undefined || INLINE_TOOL_OUTPUT.test(json);
  } catch {
    return true;
  }
}

/** What classifying a projection's runs reads, indexed once. */
interface RunIndex {
  readonly projection: RunProjection;
  readonly items: ReadonlyMap<string, ReadonlyArray<TurnItem>>;
  readonly roots: ReadonlyMap<string, ReadonlySet<string>>;
  readonly nodes: Lookup<RunProjection["nodes"][number]>;
  readonly messages: Lookup<RunProjection["messages"][number]>;
}

type Lookup<V> = { readonly get: (key: string) => V | undefined };

function indexRuns(projection: RunProjection): RunIndex {
  const items = new Map<string, TurnItem[]>();
  for (const item of projection.turnItems) {
    if (item.runId === null) continue;
    const list = items.get(item.runId);
    if (list === undefined) items.set(item.runId, [item]);
    else list.push(item);
  }
  // A steer restart gets a fresh root; every attempt's root is the run's own agent.
  const roots = new Map<string, Set<string>>();
  for (const attempt of projection.attempts) {
    const set = roots.get(attempt.runId);
    if (set === undefined) roots.set(attempt.runId, new Set([attempt.rootNodeId]));
    else set.add(attempt.rootNodeId);
  }
  return {
    projection,
    items,
    roots,
    nodes: new Map<string, RunProjection["nodes"][number]>(
      projection.nodes.map((node) => [node.id, node]),
    ),
    messages: new Map<string, RunProjection["messages"][number]>(
      projection.messages.map((message) => [message.id, message]),
    ),
  };
}

/**
 * Who wrote an entry, by its node: the run's own agent (its node hangs under a root of one of the
 * run's attempts), a subagent (a subagent node sits on the way up), or unknown.
 */
function entryAuthor(
  index: RunIndex,
  roots: ReadonlySet<string>,
  nodeId: string | null,
): "agent" | "subagent" | "unknown" {
  if (nodeId === null) return "agent";
  let current: string | null = nodeId;
  for (let depth = 0; current !== null && depth < 64; depth += 1) {
    if (roots.has(current)) return "agent";
    const node = index.nodes.get(current);
    if (node === undefined) return "unknown";
    if (node.kind === "subagent") return "subagent";
    current = node.parentNodeId;
  }
  return "unknown";
}

/**
 * A message entry's text; a deduplicated one is read from its message, null when not held.
 * A thread structure keeps a still-streaming message's text stale, so that text is not read.
 */
function entryText(
  index: RunIndex,
  item: { readonly messageId: string; readonly text?: string; readonly textOmitted?: unknown },
): string | null {
  const own = item.textOmitted === true ? undefined : item.text;
  if (own !== undefined) return own;
  const message = index.messages.get(item.messageId);
  return message === undefined || message.streaming ? null : message.text;
}

/** A message entry carries an attachment, on the entry or on its message. */
function hasAttachments(
  index: RunIndex,
  item: { readonly messageId: string; readonly attachments?: ReadonlyArray<unknown> | undefined },
): boolean {
  if ((item.attachments?.length ?? 0) > 0) return true;
  return (index.messages.get(item.messageId)?.attachments?.length ?? 0) > 0;
}

/**
 * Where a work entry's state leaves it. Done: completed, or failed with the agent going on (an
 * ordinary non-zero exit or failed tool call). Unsettled: still going, which only shows the run
 * once the run itself has ended. Anything else is something the user should see: waiting on the
 * user, declined or blocked by permissions, cancelled, interrupted, or a state added later.
 */
function workState(item: TurnItem): "done" | "unsettled" | "visible" {
  if (item.toolNonExecutionKind !== undefined) return "visible";
  if (item.status === "completed" || item.status === "failed") return "done";
  return item.status === "pending" || item.status === "running" ? "unsettled" : "visible";
}

/**
 * quiet: nothing to see. marker: the agent's empty-run reply. pending: not final yet.
 * unsettled: work still going, which shows the run once the run has ended.
 */
function entryVerdict(
  index: RunIndex,
  roots: ReadonlySet<string>,
  item: TurnItem,
): "quiet" | "marker" | "pending" | "unsettled" | "visible" {
  const author = entryAuthor(index, roots, item.nodeId);
  // Anything the user or the system added to the run, a steer included, is something to see.
  if (item.type === "user_message") {
    return author === "subagent" && !hasAttachments(index, item) ? "quiet" : "visible";
  }
  if (item.type === "assistant_message") {
    if (author !== "agent") {
      return author === "subagent" && !hasAttachments(index, item) ? "quiet" : "visible";
    }
    if (hasAttachments(index, item)) return "visible";
    if (item.streaming) return "pending";
    const text = entryText(index, item);
    if (text === null) return "pending";
    if (isQuietRoutineEmptyReply(text)) return "marker";
    return text.trim() === "" ? "quiet" : "visible";
  }
  if (!QUIET_ROUTINE_WORK_ITEM_TYPES.has(item.type)) return "visible";
  if (item.type === "dynamic_tool" && showsToolOutput(item)) return "visible";
  const state = workState(item);
  return state === "done" ? "quiet" : state;
}

type DetailedRunVerdict = QuietRoutineRunVerdict | "quiet-native";

function hasNonEmptyRunMessage(
  index: RunIndex,
  run: OrchestrationV2Run,
): "none" | "pending" | "visible" {
  let pending = false;
  for (const message of index.projection.messages) {
    if (message.runId !== run.id || message.id === run.userMessageId) continue;
    if ((message.attachments?.length ?? 0) > 0) return "visible";
    if (message.streaming) {
      pending = true;
      continue;
    }
    if (message.text.trim() !== "") return "visible";
  }
  return pending ? "pending" : "none";
}

function classifyRunDetail(index: RunIndex, run: OrchestrationV2Run): DetailedRunVerdict {
  const items = index.items.get(run.id) ?? [];
  const prompt = items.find(
    (item) => item.type === "user_message" && item.messageId === run.userMessageId,
  );
  // A prompt outside the bounded projection's window leaves the run's entries unknown.
  if (prompt === undefined || prompt.type !== "user_message") return "unknown";
  const promptText = entryText(index, prompt);
  if (promptText === null) return "unknown";
  const promptMessage = index.messages.get(prompt.messageId);
  const scheduled = isScheduledPrompt({
    id: prompt.messageId,
    role: "user",
    text: promptText,
    scheduledTaskId: prompt.scheduledTaskId ?? promptMessage?.scheduledTaskId,
  });
  if (!scheduled) return "visible";
  const tagged = promptText.includes(QUIET_ROUTINE_TAG);
  if (run.output !== undefined) return "visible";
  const roots = new Set(index.roots.get(run.id));
  if (run.rootNodeId !== null) roots.add(run.rootNodeId);
  if (hasAttachments(index, prompt)) return "visible";
  let markers = 0;
  let pending = false;
  let unsettled = false;
  for (const item of items) {
    if (item === prompt) continue;
    const verdict = entryVerdict(index, roots, item);
    if (verdict === "visible") return "visible";
    if (verdict === "marker") markers += 1;
    else if (verdict === "pending") pending = true;
    else if (verdict === "unsettled") unsettled = true;
  }
  if (ACTIVE_RUN_STATUSES.has(run.status)) return tagged ? "quiet-active" : "visible";
  // A subagent or other work still going after the run ended is not an empty run.
  if (run.status !== "completed" || unsettled) return "visible";
  if (pending) return "unknown";
  if (tagged && markers > 0) return "quiet-empty";
  if (markers > 0) return "visible";
  // Matches the server's native quiet check only when no run message carries text or attachments.
  const messageState = hasNonEmptyRunMessage(index, run);
  if (messageState === "visible") return "visible";
  if (messageState === "pending") return "unknown";
  return "quiet-native";
}

function classifyRun(index: RunIndex, run: OrchestrationV2Run): QuietRoutineRunVerdict {
  const verdict = classifyRunDetail(index, run);
  return verdict === "quiet-native" ? "visible" : verdict;
}

/**
 * Tells a run by its entries: quiet only when its prompt is a quiet routine's, nothing in it carries
 * an attachment, and every other entry is the agent's marker or blank reply, a subagent's, or work
 * of a kind listed in `QUIET_ROUTINE_WORK_ITEM_TYPES` showing nothing inline that completed or
 * failed on its own (see `workState`).
 */
export function classifyQuietRoutineRun(
  projection: RunProjection,
  runId: RunId,
): QuietRoutineRunVerdict {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  return run === undefined ? "unknown" : classifyRun(indexRuns(projection), run);
}

/**
 * A completed run's verdict with what telling it read: its entries, its roots, and each node and
 * message looked up by id. The projection replaces only what changes, so while all of these are
 * the same objects the verdict stands, and a stream's updates do not tell finished runs again.
 */
interface TellingRead {
  readonly items: ReadonlyArray<TurnItem>;
  readonly roots: ReadonlySet<string> | undefined;
  readonly lookups: ReadonlyArray<readonly ["node" | "message", string, unknown]>;
  readonly verdict: QuietRoutineRunVerdict;
}

const toldRuns = new WeakMap<OrchestrationV2Run, TellingRead>();

function sameItems(left: ReadonlyArray<TurnItem>, right: ReadonlyArray<TurnItem>): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return false;
  return true;
}

function sameRoots(left: ReadonlySet<string> | undefined, right: ReadonlySet<string> | undefined) {
  if (left === undefined || right === undefined) return left === right;
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

function classifyRunCached(index: RunIndex, run: OrchestrationV2Run): QuietRoutineRunVerdict {
  const items = index.items.get(run.id) ?? [];
  const roots = index.roots.get(run.id);
  const told = toldRuns.get(run);
  if (
    told !== undefined &&
    sameItems(told.items, items) &&
    sameRoots(told.roots, roots) &&
    told.lookups.every(([kind, id, value]) =>
      kind === "node" ? index.nodes.get(id) === value : index.messages.get(id) === value,
    )
  ) {
    return told.verdict;
  }
  const lookups: Array<readonly ["node" | "message", string, unknown]> = [];
  const recording: RunIndex = {
    ...index,
    nodes: {
      get: (id) => {
        const node = index.nodes.get(id);
        lookups.push(["node", id, node]);
        return node;
      },
    },
    messages: {
      get: (id) => {
        const message = index.messages.get(id);
        lookups.push(["message", id, message]);
        return message;
      },
    },
  };
  const verdict = classifyRun(recording, run);
  toldRuns.set(run, { items, roots, lookups, verdict });
  return verdict;
}

/** The runs an open thread folds away: completed quiet runs that found nothing. */
function quietRoutineEmptyRunIds(projection: RunProjection): ReadonlySet<RunId> {
  const runIds = new Set<RunId>();
  let index: RunIndex | null = null;
  for (const run of projection.runs) {
    if (run.status !== "completed") continue;
    index ??= indexRuns(projection);
    if (classifyRunCached(index, run) === "quiet-empty") runIds.add(run.id);
  }
  return runIds;
}

function isoOrNull(value: DateTime.Utc | null): string | null {
  return value === null ? null : DateTime.formatIso(value);
}

function runSummary(run: OrchestrationV2Run): ThreadRunSummary {
  return {
    runId: run.id,
    status: run.status,
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: isoOrNull(run.startedAt),
    completedAt: isoOrNull(run.completedAt),
    assistantMessageId: null,
  };
}

/**
 * What the bot showed before `runId`'s quiet runs: the newest earlier run that is not a quiet empty
 * run. "none" only when every run back to the thread's first is in the projection and quiet; a gap
 * in the run ordinals, or a run whose entries the bounded projection left out, reads as "truncated".
 */
export type PreviousVisibleRun =
  | { readonly kind: "found"; readonly run: ThreadRunSummary }
  | { readonly kind: "none" }
  | { readonly kind: "truncated" };

export function previousVisibleRun(projection: RunProjection, runId: RunId): PreviousVisibleRun {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return { kind: "truncated" };
  const earlier = projection.runs
    .filter((candidate) => candidate.ordinal < run.ordinal)
    .sort((left, right) => right.ordinal - left.ordinal);
  const index = indexRuns(projection);
  let expected = run.ordinal - 1;
  for (const candidate of earlier) {
    if (candidate.ordinal !== expected) return { kind: "truncated" };
    const verdict = classifyRunDetail(index, candidate);
    if (verdict === "unknown") return { kind: "truncated" };
    if (verdict !== "quiet-empty" && verdict !== "quiet-native") {
      return { kind: "found", run: runSummary(candidate) };
    }
    expected -= 1;
  }
  return expected <= 0 ? { kind: "none" } : { kind: "truncated" };
}

/** The bot's own thread: Add bot gives it an id made from its project's id. */
export function isBotOwnThread(thread: Pick<EnvironmentThreadShell, "id" | "projectId">): boolean {
  return thread.id === botThreadIdFor(thread.projectId);
}

type NeedShell = Pick<
  EnvironmentThreadShell,
  | "latestRun"
  | "lastVisitedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "latestUserMessageAt"
> & {
  readonly source?: { readonly latestRunQuiet?: boolean | undefined } | undefined;
};

export type QuietRoutineNeed =
  | {
      readonly kind: "visible";
      readonly runId: RunId | null;
      readonly run: ThreadRunSummary | null;
      /** True when the server marked the shell's latest run quiet (`latestRunQuiet`). */
      readonly nativeQuiet?: boolean;
    }
  | {
      readonly kind: "resolve";
      readonly runId: RunId;
      readonly phase: "start" | "end";
      /** The shell's summary of the run; null when the run is not the shell's latest. */
      readonly run: ThreadRunSummary | null;
      /** The shell's latest user message; a later one during the run is a steer. */
      readonly userMessageAt: string | null;
      /** True when the server marked the shell's latest run quiet (`latestRunQuiet`). */
      readonly nativeQuiet?: boolean;
      /** When reading gives up, if it started before this need, as for a completion held earlier. */
      readonly deadline?: number;
    };

const visibleNeed = (shell: Pick<NeedShell, "latestRun" | "source"> | null): QuietRoutineNeed => ({
  kind: "visible",
  runId: shell?.latestRun?.runId ?? null,
  run: shell?.latestRun ?? null,
  ...(shell?.source?.latestRunQuiet === true ? { nativeQuiet: true as const } : {}),
});

function parseMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Whether the shell's latest run must be read from the thread to be told quiet, and at which
 * end of the run. Anything the shell alone shows as visible needs no read. The shell cannot tell
 * a routine's prompt from the user's (a routine made in settings is the user's too), so every
 * other run is read.
 */
export function quietRoutineNeed(shell: NeedShell | null): QuietRoutineNeed {
  if (shell === null || shell.latestRun === null) return visibleNeed(shell);
  // Waiting on the user always shows.
  if (
    shell.hasPendingApprovals ||
    shell.hasPendingUserInput ||
    shell.pendingSubagentRequest != null ||
    (shell.pendingGuestMessageCount ?? 0) > 0
  ) {
    return visibleNeed(shell);
  }
  const nativeQuiet = shell.source?.latestRunQuiet === true;
  // A run with no prompt at all is no routine's, unless the server already marked it quiet.
  if (!nativeQuiet && parseMs(shell.latestUserMessageAt) === null) return visibleNeed(shell);
  const run = shell.latestRun;
  if (ACTIVE_RUN_STATUSES.has(run.status)) {
    return {
      kind: "resolve",
      runId: run.runId,
      phase: "start",
      run,
      userMessageAt: shell.latestUserMessageAt ?? null,
    };
  }
  if (run.status !== "completed") return visibleNeed(shell);
  // A completion already seen shows nothing either way.
  const completedAt = parseMs(run.completedAt);
  const visitedAt = parseMs(shell.lastVisitedAt);
  if (completedAt !== null && visitedAt !== null && completedAt <= visitedAt)
    return visibleNeed(shell);
  return {
    kind: "resolve",
    runId: run.runId,
    phase: "end",
    run,
    userMessageAt: shell.latestUserMessageAt ?? null,
    ...(nativeQuiet ? { nativeQuiet: true as const } : {}),
  };
}

/**
 * visible: show the shell as it is. pending: being told; the dot keeps what it showed and the
 * notification waits. quiet: with `previousKnown` the run hides behind `previousVisibleRun`;
 * without it (history cut off, nothing remembered) only the notification stays silent.
 */
export type QuietRoutineView =
  | {
      readonly kind: "visible";
      readonly runId: RunId | null;
      /** True when the run's end was read and proved visible, overriding server `latestRunQuiet`. */
      readonly overridesNativeQuiet?: boolean;
    }
  | { readonly kind: "pending"; readonly runId: RunId }
  | {
      readonly kind: "quiet";
      readonly runId: RunId;
      /** False while the run's end is still being told; a notification waits on it. */
      readonly settled: boolean;
      readonly previousKnown: boolean;
      readonly previousVisibleRun: ThreadRunSummary | null;
    };

/** What the resolver remembers of the latest run, so a told run is never read again. */
export interface QuietRoutineMemo {
  readonly runId: RunId | null;
  readonly start: "visible" | "quiet" | null;
  readonly end: "visible" | "quiet" | null;
  readonly endConfirmedVisible?: boolean;
  /** What the run hides behind once told quiet; null while that is not known. */
  readonly previous: { readonly run: ThreadRunSummary | null } | null;
  /**
   * The run the shell last showed as visible, kept across runs for a cut-off history while every
   * run since it was seen; null once a run is not told behind it. `priorVisibleRun` freezes that
   * run as of when this memo's run was first seen, so an untagged run visible while running can
   * still fall back to it if it finishes natively quiet.
   */
  readonly lastVisibleRun: ThreadRunSummary | null;
  readonly priorVisibleRun?: ThreadRunSummary | null;
  /**
   * The latest run whose end this client told (shown after it ended, or told quiet at its end), and
   * that run as of when this memo's run was first seen. Seeing only a run's start is not enough.
   */
  readonly lastEndedRunId: RunId | null;
  readonly priorRunId: RunId | null;
  /** The phase being read and when reading it gives up, as `${runId}:${phase}`. */
  readonly reading: { readonly key: string; readonly deadline: number } | null;
}

const EMPTY_MEMO: QuietRoutineMemo = {
  runId: null,
  start: null,
  end: null,
  previous: null,
  lastVisibleRun: null,
  lastEndedRunId: null,
  priorRunId: null,
  reading: null,
};

export type QuietRoutineSnapshot =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly projection: RunProjection };

export interface QuietRoutineStep {
  readonly memo: QuietRoutineMemo;
  readonly view: QuietRoutineView;
  /** The thread must be read; call again with its snapshot. */
  readonly read: boolean;
  /** When to look again if nothing else changes. */
  readonly deadline: number | null;
}

function viewOf(
  memo: QuietRoutineMemo,
  runId: RunId,
  phase: "start" | "end",
  nativeQuiet: boolean,
): QuietRoutineView {
  if (memo.end === "visible") {
    return memo.endConfirmedVisible === true
      ? { kind: "visible", runId, overridesNativeQuiet: true }
      : { kind: "visible", runId };
  }
  if (memo.end === "quiet") {
    return {
      kind: "quiet",
      runId,
      settled: true,
      previousKnown: memo.previous !== null,
      previousVisibleRun: memo.previous?.run ?? null,
    };
  }
  if (memo.start === "visible" && !(phase === "end" && nativeQuiet)) {
    return { kind: "visible", runId };
  }
  if (memo.start === "quiet") {
    return {
      kind: "quiet",
      runId,
      settled: phase === "start",
      previousKnown: memo.previous !== null,
      previousVisibleRun: memo.previous?.run ?? null,
    };
  }
  return { kind: "pending", runId };
}

/**
 * Keeps `lastVisibleRun` on what the shell shows: the visible run, or a quiet run's stand-in, and
 * drops it when a quiet run could not be told behind it. Keeps the latest run whose end was told.
 */
function remember(step: QuietRoutineStep, need: QuietRoutineNeed): QuietRoutineStep {
  const { memo, view } = step;
  const unconfirmedNativeQuiet =
    need.nativeQuiet === true && view.kind === "visible" && view.overridesNativeQuiet !== true;
  let lastVisibleRun = memo.lastVisibleRun;
  if (view.kind === "visible" && need.run !== null && need.runId === view.runId) {
    lastVisibleRun = unconfirmedNativeQuiet ? null : need.run;
  } else if (view.kind === "quiet") {
    lastVisibleRun = view.previousKnown ? view.previousVisibleRun : null;
  } else if (need.run !== null && lastVisibleRun?.runId === need.run.runId) {
    lastVisibleRun = need.run;
  }
  const endTold =
    need.run !== null &&
    need.runId === need.run.runId &&
    (view.kind === "visible"
      ? !ACTIVE_RUN_STATUSES.has(need.run.status) && !unconfirmedNativeQuiet
      : view.kind === "quiet" && need.kind === "resolve" && need.phase === "end" && view.settled);
  const lastEndedRunId = endTold ? need.run.runId : memo.lastEndedRunId;
  return lastVisibleRun === memo.lastVisibleRun && lastEndedRunId === memo.lastEndedRunId
    ? step
    : { ...step, memo: { ...memo, lastVisibleRun, lastEndedRunId } };
}

/**
 * One step of telling a run quiet or visible. Without a snapshot it says whether a read is
 * needed; with one it tells the run, or waits for the projection to catch up until the deadline,
 * after which the run shows as visible.
 */
export function stepQuietRoutine(input: {
  readonly memo: QuietRoutineMemo | null;
  readonly need: QuietRoutineNeed;
  readonly snapshot: QuietRoutineSnapshot | null;
  readonly now: number;
  readonly timeoutMs?: number;
}): QuietRoutineStep {
  return remember(tell(input), input.need);
}

function tell(input: {
  readonly memo: QuietRoutineMemo | null;
  readonly need: QuietRoutineNeed;
  readonly snapshot: QuietRoutineSnapshot | null;
  readonly now: number;
  readonly timeoutMs?: number;
}): QuietRoutineStep {
  const { need, snapshot, now } = input;
  const timeoutMs = input.timeoutMs ?? QUIET_ROUTINE_RESOLVE_TIMEOUT_MS;
  if (need.kind === "visible") {
    return {
      memo: input.memo ?? EMPTY_MEMO,
      view: { kind: "visible", runId: need.runId },
      read: false,
      deadline: null,
    };
  }
  let memo: QuietRoutineMemo =
    input.memo !== null && input.memo.runId === need.runId
      ? input.memo
      : {
          ...EMPTY_MEMO,
          runId: need.runId,
          lastVisibleRun: input.memo?.lastVisibleRun ?? null,
          priorVisibleRun: input.memo?.lastVisibleRun ?? null,
          lastEndedRunId: input.memo?.lastEndedRunId ?? null,
          priorRunId: input.memo?.lastEndedRunId ?? null,
        };
  const told = (verdict: "visible" | "quiet") =>
    need.phase === "start" ? { start: verdict } : { end: verdict };
  const nativeQuiet = need.nativeQuiet === true;
  // A user message after the run was requested steered it: it shows at once, with no read, even
  // before the projection holds it. A routine's own prompt is stamped with the run's requestedAt.
  // Never short-circuit server `latestRunQuiet` without confirming the completed projection.
  if (!nativeQuiet && wroteAfterRequest(need.userMessageAt, need.run)) {
    memo = {
      ...memo,
      start: "visible",
      ...(need.phase === "end" ? { end: "visible" as const, endConfirmedVisible: true } : {}),
      reading: null,
    };
  }
  // A server-marked native quiet run still needs its end read, even if it was visible while running.
  const settledFor = (value: QuietRoutineMemo) =>
    value.end !== null ||
    (need.phase === "end" && nativeQuiet ? false : value.start === "visible") ||
    (need.phase === "start" && value.start !== null);
  if (settledFor(memo)) {
    return {
      memo: { ...memo, reading: null },
      view: viewOf(memo, need.runId, need.phase, nativeQuiet),
      read: false,
      deadline: null,
    };
  }
  const key = `${need.runId}:${need.phase}`;
  const reading =
    memo.reading?.key === key ? memo.reading : { key, deadline: need.deadline ?? now + timeoutMs };
  memo = { ...memo, reading };
  const giveUp = (confirmedVisible: boolean): QuietRoutineStep => {
    const next: QuietRoutineMemo = {
      ...memo,
      ...told("visible"),
      ...(need.phase === "end" ? { endConfirmedVisible: confirmedVisible } : {}),
      reading: null,
    };
    return {
      memo: next,
      view:
        need.phase === "end" && confirmedVisible
          ? { kind: "visible", runId: need.runId, overridesNativeQuiet: true }
          : { kind: "visible", runId: need.runId },
      read: false,
      deadline: null,
    };
  };
  if (now >= reading.deadline) return giveUp(false);
  const waiting: QuietRoutineStep = {
    memo,
    view: viewOf(memo, need.runId, need.phase, nativeQuiet),
    read: true,
    deadline: reading.deadline,
  };
  if (snapshot === null || snapshot.kind === "loading") return waiting;
  if (snapshot.kind === "failed") return giveUp(false);
  const run = snapshot.projection.runs.find((candidate) => candidate.id === need.runId);
  if (run === undefined) return waiting;
  // The shell says the run completed, so wait until the details projection catches up to a
  // completed run instead of settling or overriding native quiet on an active or mismatched state.
  if (need.phase === "end" && run.status !== "completed") return waiting;
  const verdict = classifyRunDetail(indexRuns(snapshot.projection), run);
  if (verdict === "unknown") return waiting;
  if (verdict === "visible") return giveUp(true);
  const found = previousVisibleRun(snapshot.projection, need.runId);
  const remembered =
    memo.lastVisibleRun !== null && memo.lastVisibleRun.runId !== need.runId
      ? memo.lastVisibleRun
      : (memo.priorVisibleRun ?? null);
  const previous =
    found.kind === "found"
      ? { run: found.run }
      : found.kind === "none"
        ? { run: null }
        : remembered !== null &&
            remembered.runId !== need.runId &&
            seenWithoutGap(snapshot.projection, need.runId, memo.priorRunId)
          ? { run: remembered }
          : null;
  const next: QuietRoutineMemo = {
    ...memo,
    ...(verdict === "quiet-native" ? {} : { start: "quiet" as const }),
    ...(need.phase === "end" || verdict === "quiet-native" ? { end: "quiet" as const } : {}),
    previous,
    reading: null,
  };
  return {
    memo: next,
    view: viewOf(next, need.runId, need.phase, nativeQuiet),
    read: false,
    deadline: null,
  };
}

/** The shell's latest user message came after the run was requested. */
function wroteAfterRequest(latest: string | null, run: ThreadRunSummary | null): boolean {
  const latestMs = parseMs(latest);
  const requestedMs = parseMs(run?.requestedAt);
  return latestMs !== null && requestedMs !== null && latestMs > requestedMs;
}

/**
 * Whether the run just before `runId` is the last run whose end this client told, so no run, nor
 * any run's end, went by unseen since `lastVisibleRun` was remembered (as while the connection is
 * down).
 */
function seenWithoutGap(
  projection: RunProjection,
  runId: RunId,
  priorRunId: RunId | null,
): boolean {
  if (priorRunId === null) return false;
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return false;
  const prior = projection.runs.find((candidate) => candidate.ordinal === run.ordinal - 1);
  return prior !== undefined && prior.id === priorRunId;
}

type ShellForHiding = Pick<EnvironmentThreadShell, "latestRun" | "runtime"> & {
  readonly source?: { readonly latestRunQuiet?: boolean | undefined } | undefined;
};

/** The shell as it was before the quiet run: its run hidden behind the previous visible one. */
export function hideQuietRoutineRun<T extends ShellForHiding>(
  shell: T,
  previous: ThreadRunSummary | null,
): T {
  return {
    ...shell,
    ...(shell.source?.latestRunQuiet === true
      ? { source: { ...shell.source, latestRunQuiet: false } }
      : {}),
    latestRun: previous,
    runtime:
      shell.runtime === null || previous === null
        ? null
        : {
            ...shell.runtime,
            status: previous.status,
            activeRunId: null,
            activityStartedAt: null,
          },
  };
}

/**
 * The shell a bot's strip icon shows: hidden behind the previous visible run while a quiet run
 * goes or after it found nothing. Pending reads as null; callers keep what they showed.
 */
export function quietRoutineShell<T extends ShellForHiding>(
  shell: T,
  view: QuietRoutineView,
): T | null {
  if (view.kind === "visible") {
    if (
      view.overridesNativeQuiet === true &&
      view.runId !== null &&
      shell.latestRun?.runId === view.runId &&
      shell.source?.latestRunQuiet === true
    ) {
      return {
        ...shell,
        source: { ...shell.source, latestRunQuiet: false },
      };
    }
    return shell;
  }
  if (view.kind === "pending") return null;
  if (!view.previousKnown) return shell;
  return hideQuietRoutineRun(shell, view.previousVisibleRun);
}

function snapshotOf(
  result: AsyncResult.AsyncResult<EnvironmentThreadState, unknown>,
): QuietRoutineSnapshot {
  if (AsyncResult.isFailure(result)) return { kind: "failed" };
  const state = AsyncResult.getOrElse(result, () => null);
  if (state === null) return { kind: "loading" };
  if (state.status === "deleted" || Option.isSome(state.error)) return { kind: "failed" };
  if (Option.isNone(state.data)) return { kind: "loading" };
  return { kind: "ready", projection: state.data.value };
}

interface ResolverState {
  readonly memo: QuietRoutineMemo;
  readonly view: QuietRoutineView;
}

const NO_RUN_IDS: ReadonlySet<RunId> = new Set();

/**
 * How a bot's runs show, per thread. The thread is read only while a run starts or ends untold:
 * the thread's state atom drops its subscription as soon as this stops reading it.
 */
export function createQuietRoutineAtoms(input: {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly threadStateAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, unknown>>;
  readonly timeoutMs?: number;
}) {
  const resolver = (ref: ScopedThreadRef, needOf: (get: Atom.AtomContext) => QuietRoutineNeed) =>
    Atom.make((get): ResolverState => {
      const previous = Option.getOrNull(get.self<ResolverState>());
      const stepInput = {
        memo: previous?.memo ?? null,
        need: needOf(get),
        // oxlint-disable-next-line effecttsgo/global-date -- an atom read, outside an Effect runtime.
        now: Date.now(),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      };
      let step = stepQuietRoutine({ ...stepInput, snapshot: null });
      if (step.read) {
        step = stepQuietRoutine({
          ...stepInput,
          memo: step.memo,
          snapshot: snapshotOf(get(input.threadStateAtom(ref))),
        });
        if (!step.read) {
          // Told: build once more without reading, so the thread's subscription closes now.
          let current = true;
          get.addFinalizer(() => {
            current = false;
          });
          queueMicrotask(() => {
            if (current) get.refreshSelf();
          });
        }
      }
      if (step.deadline !== null) {
        get.addFinalizer(deadlineStore(step.deadline).subscribe(() => get.refreshSelf()));
      }
      const view =
        previous !== null && sameView(previous.view, step.view) ? previous.view : step.view;
      return { memo: step.memo, view };
    });
  const stateFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return resolver(ref, (get) => {
      const shell = get(input.threadShellAtom(ref));
      return shell !== null && isBotOwnThread(shell) ? quietRoutineNeed(shell) : visibleNeed(shell);
    }).pipe(Atom.withLabel(`quiet-routine:${key}`));
  });
  const viewFamily = Atom.family((key: string) =>
    Atom.make((get) => get(stateFamily(key)).view).pipe(
      Atom.withLabel(`quiet-routine-view:${key}`),
    ),
  );
  // One earlier run's end, told on its own once the shell's latest run has moved past it, by the
  // deadline its reading started with.
  const runEndFamily = Atom.family((key: string) => {
    const [scoped, runId, deadline] = JSON.parse(key) as [string, RunId, number];
    const ref = parseThreadKey(scoped);
    const need: QuietRoutineNeed = {
      kind: "resolve",
      runId,
      phase: "end",
      run: null,
      userMessageAt: null,
      deadline,
    };
    return resolver(ref, () => need).pipe(
      Atom.map((state) => state.view),
      Atom.withLabel(`quiet-routine-run:${key}`),
    );
  });
  const quietRunIdsFamily = Atom.family((key: string) =>
    Atom.make((get): ReadonlySet<RunId> => {
      const snapshot = snapshotOf(get(input.threadStateAtom(parseThreadKey(key))));
      const ids =
        snapshot.kind === "ready" ? quietRoutineEmptyRunIds(snapshot.projection) : NO_RUN_IDS;
      const previous = Option.getOrNull(get.self<ReadonlySet<RunId>>());
      return previous !== null && sameIds(previous, ids) ? previous : ids;
    }).pipe(Atom.withLabel(`quiet-routine-empty-runs:${key}`)),
  );
  return {
    viewAtom: (ref: ScopedThreadRef) => viewFamily(threadKey(ref)),
    /**
     * How `runId` showed at its end, for a completion held since `heldSince` while the shell moved
     * on; reading gives up when it would have for the shell's own run, not later.
     */
    runEndViewAtom: (ref: ScopedThreadRef, runId: RunId, heldSince: number) =>
      runEndFamily(
        JSON.stringify([
          threadKey(ref),
          runId,
          heldSince + (input.timeoutMs ?? QUIET_ROUTINE_RESOLVE_TIMEOUT_MS),
        ]),
      ),
    /** The open thread's quiet runs that found nothing: only these fold. */
    quietRunIdsAtom: (ref: ScopedThreadRef) => quietRunIdsFamily(threadKey(ref)),
  };
}

function sameIds(left: ReadonlySet<RunId>, right: ReadonlySet<RunId>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

function sameView(left: QuietRoutineView, right: QuietRoutineView): boolean {
  if (left.kind !== right.kind || left.runId !== right.runId) return false;
  if (left.kind === "visible" && right.kind === "visible") {
    return left.overridesNativeQuiet === right.overridesNativeQuiet;
  }
  if (left.kind !== "quiet" || right.kind !== "quiet") return true;
  return (
    left.settled === right.settled &&
    left.previousKnown === right.previousKnown &&
    left.previousVisibleRun?.runId === right.previousVisibleRun?.runId &&
    left.previousVisibleRun?.status === right.previousVisibleRun?.status &&
    left.previousVisibleRun?.completedAt === right.previousVisibleRun?.completedAt
  );
}

/**
 * What a bot thread's completion notification does: show it, hold it while the run is being told
 * (the view may still describe an earlier run), or silence a quiet run that found nothing.
 */
export function quietRoutineNotification(
  need: QuietRoutineNeed,
  view: QuietRoutineView,
): "show" | "hold" | "silence" {
  if (need.kind === "visible") return need.nativeQuiet === true ? "silence" : "show";
  if (need.phase === "start") return "show";
  if (view.runId !== need.runId) return "hold";
  if (view.kind === "visible") {
    return need.nativeQuiet === true && view.overridesNativeQuiet !== true ? "silence" : "show";
  }
  if (view.kind === "pending" || !view.settled) return "hold";
  return "silence";
}
