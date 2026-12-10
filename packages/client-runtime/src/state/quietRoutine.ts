// Fork: a bot's quiet routine run that finds nothing leaves nothing to notice (FORK.md, "Quiet
// routine runs"). A scheduled prompt carrying QUIET_ROUTINE_TAG is quiet; an empty run replies
// exactly QUIET_ROUTINE_EMPTY_REPLY. Anything else is a visible run; doubt resolves to visible.
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  RunId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { deadlineStore } from "../clock.ts";
import { botThreadIdFor } from "./bots.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentThreadShell, ThreadRunSummary } from "./models.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

/** Marks a scheduled task's prompt as a quiet routine. */
export const QUIET_ROUTINE_TAG = "[[cicha-rutyna]]";
/** The whole reply of a quiet routine run that found nothing. */
export const QUIET_ROUTINE_EMPTY_REPLY = "[[nic-nowego]]";
/** The sentence to add to a routine's prompt to make it quiet. */
export const QUIET_ROUTINE_PROMPT_SENTENCE = `${QUIET_ROUTINE_TAG} Jeśli nie znajdziesz nic nowego, odpowiedz wyłącznie ${QUIET_ROUTINE_EMPTY_REPLY}, bez żadnego innego tekstu.`;
/** How long a bot's dot and notification wait for a run to be told quiet or visible. */
const QUIET_ROUTINE_RESOLVE_TIMEOUT_MS = 4_000;

const SCHEDULED_TASK_MESSAGE_PREFIX = "scheduled-task-message:";

interface PromptMessage {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly scheduledTaskId?: unknown;
}

/** A routine's prompt that asks to be quiet: sent by a scheduled task and carrying the tag. */
export function isQuietRoutinePrompt(message: PromptMessage): boolean {
  if (message.role !== "user") return false;
  const fromSchedule =
    message.scheduledTaskId !== undefined || message.id.startsWith(SCHEDULED_TASK_MESSAGE_PREFIX);
  return fromSchedule && message.text.includes(QUIET_ROUTINE_TAG);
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

/** A message as an open thread's timeline holds it, oldest first. */
export interface QuietRoutineTimelineMessage extends PromptMessage {
  readonly runId: RunId | null;
  readonly streaming: boolean;
}

/**
 * Runs an open thread folds away: completed, not active, with exactly one message besides the
 * agent's (the quiet routine's prompt), and every reply finished and either blank or the empty-run
 * marker, at least one of them the marker. A steer or any other text keeps the run visible.
 */
function quietRoutineEmptyRunIds(
  messages: Iterable<QuietRoutineTimelineMessage>,
  options: { readonly activeRunId: RunId | null; readonly completedRunIds: ReadonlySet<RunId> },
): ReadonlySet<RunId> {
  const runs = new Map<RunId, { prompts: number; others: number; markers: number; bad: boolean }>();
  for (const message of messages) {
    if (message.runId === null) continue;
    let run = runs.get(message.runId);
    if (run === undefined) {
      run = { prompts: 0, others: 0, markers: 0, bad: false };
      runs.set(message.runId, run);
    }
    if (isQuietRoutinePrompt(message)) run.prompts += 1;
    else if (message.role !== "assistant") run.others += 1;
    else if (message.streaming) run.bad = true;
    else if (isQuietRoutineEmptyReply(message.text)) run.markers += 1;
    else if (message.text.trim() !== "") run.bad = true;
  }
  const runIds = new Set<RunId>();
  for (const [runId, run] of runs) {
    if (
      runId !== options.activeRunId &&
      options.completedRunIds.has(runId) &&
      run.prompts === 1 &&
      run.others === 0 &&
      run.markers > 0 &&
      !run.bad
    ) {
      runIds.add(runId);
    }
  }
  return runIds;
}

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
 * in separate folds. Only runs in `completedRunIds` fold; a run of unknown status stays.
 */
export function foldQuietRoutineEntries<Entry extends { readonly createdAt: string }>(
  entries: ReadonlyArray<Entry>,
  options: {
    readonly idOf: (entry: Entry) => string;
    readonly runIdOf: (entry: Entry) => RunId | null;
    readonly messageOf: (entry: Entry) => QuietRoutineTimelineMessage | null;
    readonly activeRunId: RunId | null;
    readonly completedRunIds: ReadonlySet<RunId>;
    readonly expandedRunIds: ReadonlySet<RunId> | undefined;
  },
): { readonly entries: ReadonlyArray<Entry>; readonly folds: ReadonlyArray<QuietRoutineFold> } {
  if (options.completedRunIds.size === 0) return { entries, folds: [] };
  const quietRunIds = quietRoutineEmptyRunIds(
    entries.flatMap((entry) => options.messageOf(entry) ?? []),
    options,
  );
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
 * not hold the run or its final reply yet.
 */
export type QuietRoutineRunVerdict = "visible" | "quiet-active" | "quiet-empty" | "unknown";

type RunProjection = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "nodes" | "messages"
>;

/**
 * Who wrote an agent message, by its node: the run's own agent (its node hangs under a root of one
 * of the run's attempts), a subagent (a subagent node sits on the way up), or unknown.
 */
function replyAuthor(
  projection: RunProjection,
  roots: ReadonlySet<string>,
  nodeId: string | null,
): "agent" | "subagent" | "unknown" {
  if (nodeId === null) return "agent";
  let current: string | null = nodeId;
  for (let depth = 0; current !== null && depth < 64; depth += 1) {
    if (roots.has(current)) return "agent";
    const node = projection.nodes.find((candidate) => candidate.id === current);
    if (node === undefined) return "unknown";
    if (node.kind === "subagent") return "subagent";
    current = node.parentNodeId;
  }
  return "unknown";
}

export function classifyQuietRoutineRun(
  projection: RunProjection,
  runId: RunId,
): QuietRoutineRunVerdict {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return "unknown";
  const prompt = projection.messages.find((message) => message.id === run.userMessageId);
  // A prompt paged out of the bounded projection cannot be told quiet.
  if (prompt === undefined || !isQuietRoutinePrompt(prompt)) return "visible";
  // A steer restart gets a fresh root; every attempt's root is the run's own agent.
  const roots = new Set<string>();
  if (run.rootNodeId !== null) roots.add(run.rootNodeId);
  for (const attempt of projection.attempts) {
    if (attempt.runId === run.id) roots.add(attempt.rootNodeId);
  }
  let markers = 0;
  let streaming = false;
  for (const message of projection.messages) {
    if (message.runId !== run.id || message.id === prompt.id) continue;
    // Anything the user or the system added to the run is something to see.
    if (message.role !== "assistant") return "visible";
    const author = replyAuthor(projection, roots, message.nodeId);
    if (author === "subagent") continue;
    if (author === "unknown") return "visible";
    if (message.streaming) {
      streaming = true;
      continue;
    }
    if (isQuietRoutineEmptyReply(message.text)) markers += 1;
    else if (message.text.trim() !== "") return "visible";
  }
  if (ACTIVE_RUN_STATUSES.has(run.status)) return "quiet-active";
  if (run.status !== "completed") return "visible";
  if (streaming) return "unknown";
  return markers > 0 ? "quiet-empty" : "visible";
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
 * in the run ordinals may be history the bounded projection left out, so it reads as "truncated".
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
  let expected = run.ordinal - 1;
  for (const candidate of earlier) {
    if (candidate.ordinal !== expected) return { kind: "truncated" };
    if (classifyQuietRoutineRun(projection, candidate.id) !== "quiet-empty") {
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
>;

export type QuietRoutineNeed =
  | {
      readonly kind: "visible";
      readonly runId: RunId | null;
      readonly run: ThreadRunSummary | null;
    }
  | {
      readonly kind: "resolve";
      readonly runId: RunId;
      readonly phase: "start" | "end";
      /** The shell's summary of the run; null when the run is not the shell's latest. */
      readonly run: ThreadRunSummary | null;
    };

const visibleNeed = (shell: Pick<NeedShell, "latestRun"> | null): QuietRoutineNeed => ({
  kind: "visible",
  runId: shell?.latestRun?.runId ?? null,
  run: shell?.latestRun ?? null,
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
  // A run with no prompt at all is no routine's.
  if (parseMs(shell.latestUserMessageAt) === null) return visibleNeed(shell);
  const run = shell.latestRun;
  if (ACTIVE_RUN_STATUSES.has(run.status)) {
    return { kind: "resolve", runId: run.runId, phase: "start", run };
  }
  if (run.status !== "completed") return visibleNeed(shell);
  // A completion already seen shows nothing either way.
  const completedAt = parseMs(run.completedAt);
  const visitedAt = parseMs(shell.lastVisitedAt);
  if (completedAt !== null && visitedAt !== null && completedAt <= visitedAt)
    return visibleNeed(shell);
  return { kind: "resolve", runId: run.runId, phase: "end", run };
}

/**
 * visible: show the shell as it is. pending: being told; the dot keeps what it showed and the
 * notification waits. quiet: with `previousKnown` the run hides behind `previousVisibleRun`;
 * without it (history cut off, nothing remembered) only the notification stays silent.
 */
export type QuietRoutineView =
  | { readonly kind: "visible"; readonly runId: RunId | null }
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
  /** What the run hides behind once told quiet; null while that is not known. */
  readonly previous: { readonly run: ThreadRunSummary | null } | null;
  /** The run the shell last showed as visible, kept across runs for a cut-off history. */
  readonly lastVisibleRun: ThreadRunSummary | null;
  /** The phase being read and when reading it gives up, as `${runId}:${phase}`. */
  readonly reading: { readonly key: string; readonly deadline: number } | null;
}

const EMPTY_MEMO: QuietRoutineMemo = {
  runId: null,
  start: null,
  end: null,
  previous: null,
  lastVisibleRun: null,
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

function viewOf(memo: QuietRoutineMemo, runId: RunId, phase: "start" | "end"): QuietRoutineView {
  if (memo.start === "visible" || memo.end === "visible") return { kind: "visible", runId };
  const settled = phase === "start" ? memo.start === "quiet" : memo.end === "quiet";
  if (memo.start !== "quiet" && memo.end !== "quiet") return { kind: "pending", runId };
  return {
    kind: "quiet",
    runId,
    settled,
    previousKnown: memo.previous !== null,
    previousVisibleRun: memo.previous?.run ?? null,
  };
}

/** Keeps `lastVisibleRun` on what the shell shows: the visible run, or a quiet run's stand-in. */
function remember(step: QuietRoutineStep, need: QuietRoutineNeed): QuietRoutineStep {
  const { memo, view } = step;
  let lastVisibleRun = memo.lastVisibleRun;
  if (view.kind === "visible" && need.run !== null && need.runId === view.runId) {
    lastVisibleRun = need.run;
  } else if (view.kind === "quiet" && view.previousVisibleRun !== null) {
    lastVisibleRun = view.previousVisibleRun;
  } else if (need.run !== null && lastVisibleRun?.runId === need.run.runId) {
    lastVisibleRun = need.run;
  }
  return lastVisibleRun === memo.lastVisibleRun
    ? step
    : { ...step, memo: { ...memo, lastVisibleRun } };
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
      : { ...EMPTY_MEMO, runId: need.runId, lastVisibleRun: input.memo?.lastVisibleRun ?? null };
  const told = (verdict: "visible" | "quiet") =>
    need.phase === "start" ? { start: verdict } : { end: verdict };
  const settledFor = (value: QuietRoutineMemo) =>
    value.start === "visible" ||
    value.end === "visible" ||
    (need.phase === "start" ? value.start !== null : value.end !== null);
  if (settledFor(memo)) {
    return {
      memo: { ...memo, reading: null },
      view: viewOf(memo, need.runId, need.phase),
      read: false,
      deadline: null,
    };
  }
  const key = `${need.runId}:${need.phase}`;
  const reading = memo.reading?.key === key ? memo.reading : { key, deadline: now + timeoutMs };
  memo = { ...memo, reading };
  const giveUp = (): QuietRoutineStep => {
    const next = { ...memo, ...told("visible"), reading: null };
    return {
      memo: next,
      view: { kind: "visible", runId: need.runId },
      read: false,
      deadline: null,
    };
  };
  if (now >= reading.deadline) return giveUp();
  const waiting: QuietRoutineStep = {
    memo,
    view: viewOf(memo, need.runId, need.phase),
    read: true,
    deadline: reading.deadline,
  };
  if (snapshot === null || snapshot.kind === "loading") return waiting;
  if (snapshot.kind === "failed") return giveUp();
  const verdict = classifyQuietRoutineRun(snapshot.projection, need.runId);
  if (verdict === "unknown") return waiting;
  if (verdict === "visible") return giveUp();
  // The shell says the run ended, but the projection has not caught up yet.
  if (need.phase === "end" && verdict === "quiet-active") return waiting;
  const found = previousVisibleRun(snapshot.projection, need.runId);
  const remembered = memo.lastVisibleRun;
  const previous =
    found.kind === "found"
      ? { run: found.run }
      : found.kind === "none"
        ? { run: null }
        : remembered !== null && remembered.runId !== need.runId
          ? { run: remembered }
          : null;
  const next: QuietRoutineMemo = {
    ...memo,
    start: "quiet",
    ...(need.phase === "end" ? { end: "quiet" as const } : {}),
    previous,
    reading: null,
  };
  return { memo: next, view: viewOf(next, need.runId, need.phase), read: false, deadline: null };
}

type ShellForHiding = Pick<EnvironmentThreadShell, "latestRun" | "runtime">;

/** The shell as it was before the quiet run: its run hidden behind the previous visible one. */
export function hideQuietRoutineRun<T extends ShellForHiding>(
  shell: T,
  previous: ThreadRunSummary | null,
): T {
  return {
    ...shell,
    latestRun: previous,
    runtime:
      shell.runtime === null
        ? null
        : {
            ...shell.runtime,
            status: previous?.status ?? "idle",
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
  if (view.kind === "visible") return shell;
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
        // @effect-diagnostics-next-line globalDate:off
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
  // One earlier run's end, told on its own once the shell's latest run has moved past it.
  const runEndFamily = Atom.family((key: string) => {
    const separator = key.lastIndexOf("\u0000");
    const ref = parseThreadKey(key.slice(0, separator));
    const runId = key.slice(separator + 1) as RunId;
    const need: QuietRoutineNeed = { kind: "resolve", runId, phase: "end", run: null };
    return resolver(ref, () => need).pipe(
      Atom.map((state) => state.view),
      Atom.withLabel(`quiet-routine-run:${key}`),
    );
  });
  const completedRunIdsFamily = Atom.family((key: string) =>
    Atom.make((get): ReadonlySet<RunId> => {
      const snapshot = snapshotOf(get(input.threadStateAtom(parseThreadKey(key))));
      if (snapshot.kind !== "ready") return NO_RUN_IDS;
      const ids = new Set<RunId>();
      for (const run of snapshot.projection.runs) if (run.status === "completed") ids.add(run.id);
      const previous = Option.getOrNull(get.self<ReadonlySet<RunId>>());
      return previous !== null && sameIds(previous, ids) ? previous : ids;
    }).pipe(Atom.withLabel(`quiet-routine-completed:${key}`)),
  );
  return {
    viewAtom: (ref: ScopedThreadRef) => viewFamily(threadKey(ref)),
    /** How `runId` showed at its end, for a completion held while the shell moved on. */
    runEndViewAtom: (ref: ScopedThreadRef, runId: RunId) =>
      runEndFamily(`${threadKey(ref)}\u0000${runId}`),
    /** The open thread's completed runs: only these fold. */
    completedRunIdsAtom: (ref: ScopedThreadRef) => completedRunIdsFamily(threadKey(ref)),
  };
}

function sameIds(left: ReadonlySet<RunId>, right: ReadonlySet<RunId>): boolean {
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

function sameView(left: QuietRoutineView, right: QuietRoutineView): boolean {
  if (left.kind !== right.kind || left.runId !== right.runId) return false;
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
  if (need.kind === "visible" || need.phase === "start") return "show";
  if (view.runId !== need.runId) return "hold";
  if (view.kind === "visible") return "show";
  if (view.kind === "pending" || !view.settled) return "hold";
  return "silence";
}
