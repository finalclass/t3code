// Fork: a bot's quiet routine run that finds nothing leaves nothing to notice (FORK.md, "Quiet
// routine runs"). A scheduled prompt carrying QUIET_ROUTINE_TAG is quiet; an empty run replies
// exactly QUIET_ROUTINE_EMPTY_REPLY. Anything else is a visible run; doubt resolves to visible.
import type {
  OrchestrationV2ConversationMessage,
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

/** The reply is the empty-run marker alone; surrounding whitespace or one pair of backticks is allowed. */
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
 * Runs an open thread folds away: a quiet routine's prompt whose latest reply is the empty-run
 * marker alone, finished streaming. The active run never folds.
 */
function quietRoutineEmptyRunIds(
  messages: Iterable<QuietRoutineTimelineMessage>,
  activeRunId: RunId | null = null,
): ReadonlySet<RunId> {
  const quietPrompts = new Set<RunId>();
  const latestReply = new Map<RunId, QuietRoutineTimelineMessage>();
  for (const message of messages) {
    if (message.runId === null) continue;
    if (isQuietRoutinePrompt(message)) quietPrompts.add(message.runId);
    else if (message.role === "assistant") latestReply.set(message.runId, message);
  }
  const runIds = new Set<RunId>();
  for (const runId of quietPrompts) {
    const reply = latestReply.get(runId);
    if (
      runId !== activeRunId &&
      reply !== undefined &&
      !reply.streaming &&
      isQuietRoutineEmptyReply(reply.text)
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
}

interface FoldDraft {
  runId: RunId;
  startedAt: string;
  latestAt: string;
  runIds: Set<RunId>;
}

/**
 * Folds an open thread's empty quiet routine runs: returns the entries to show (a collapsed fold's
 * entries left out) and the folds. Anything between two quiet runs keeps them in separate folds.
 */
export function foldQuietRoutineEntries<Entry extends { readonly createdAt: string }>(
  entries: ReadonlyArray<Entry>,
  options: {
    readonly runIdOf: (entry: Entry) => RunId | null;
    readonly messageOf: (entry: Entry) => QuietRoutineTimelineMessage | null;
    readonly activeRunId: RunId | null;
    readonly expandedRunIds: ReadonlySet<RunId> | undefined;
  },
): { readonly entries: ReadonlyArray<Entry>; readonly folds: ReadonlyArray<QuietRoutineFold> } {
  const quietRunIds = quietRoutineEmptyRunIds(
    entries.flatMap((entry) => options.messageOf(entry) ?? []),
    options.activeRunId,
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
    if (draftByRunId.has(runId)) continue;
    if (open === null) {
      open = { runId, startedAt: entry.createdAt, latestAt: entry.createdAt, runIds: new Set() };
      drafts.push(open);
    }
    open.runIds.add(runId);
    open.latestAt = entry.createdAt;
    draftByRunId.set(runId, open);
  }
  const expanded = (draft: FoldDraft) => options.expandedRunIds?.has(draft.runId) ?? false;
  return {
    entries: entries.filter((entry) => {
      const runId = options.runIdOf(entry);
      const draft = runId === null ? undefined : draftByRunId.get(runId);
      return draft === undefined || expanded(draft);
    }),
    folds: drafts.map((draft) => ({ ...draft, expanded: expanded(draft) })),
  };
}

/** Places each fold's row before the first row that starts at or after the fold. */
export function placeQuietRoutineFolds<Row extends { readonly createdAt: string | null }>(
  rows: ReadonlyArray<Row>,
  folds: ReadonlyArray<QuietRoutineFold>,
  foldRow: (fold: QuietRoutineFold) => Row,
): Row[] {
  const result: Row[] = [];
  let next = 0;
  for (const row of rows) {
    while (
      next < folds.length &&
      row.createdAt !== null &&
      Date.parse(row.createdAt) >= Date.parse(folds[next]!.startedAt)
    ) {
      result.push(foldRow(folds[next]!));
      next += 1;
    }
    result.push(row);
  }
  for (; next < folds.length; next += 1) result.push(foldRow(folds[next]!));
  return result;
}

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/**
 * - visible: not a quiet routine, or a quiet routine that said something, failed or stopped.
 * - quiet-active: a quiet routine still running.
 * - quiet-empty: a quiet routine that completed with the empty-run marker alone.
 * - unknown: the projection does not hold the run or its final reply yet.
 */
export type QuietRoutineRunVerdict = "visible" | "quiet-active" | "quiet-empty" | "unknown";

type RunProjection = Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

function finalRootReply(
  projection: RunProjection,
  run: OrchestrationV2Run,
): OrchestrationV2ConversationMessage | null {
  let latest: OrchestrationV2ConversationMessage | null = null;
  for (const message of projection.messages) {
    if (message.runId !== run.id || message.role !== "assistant") continue;
    // Subagents write under their own nodes; only the run's own answer counts.
    if (message.nodeId !== null && message.nodeId !== run.rootNodeId) continue;
    if (
      latest === null ||
      DateTime.toEpochMillis(message.createdAt) >= DateTime.toEpochMillis(latest.createdAt)
    ) {
      latest = message;
    }
  }
  return latest;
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
  if (ACTIVE_RUN_STATUSES.has(run.status)) return "quiet-active";
  if (run.status !== "completed") return "visible";
  const reply = finalRootReply(projection, run);
  if (reply === null) return "visible";
  if (reply.streaming) return "unknown";
  return isQuietRoutineEmptyReply(reply.text) ? "quiet-empty" : "visible";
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
 * The newest run before `runId` that is not a quiet empty run: what the bot showed before the
 * quiet runs. Null when the projection holds none.
 */
export function previousVisibleRun(
  projection: RunProjection,
  runId: RunId,
): ThreadRunSummary | null {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run === undefined) return null;
  const earlier = projection.runs
    .filter((candidate) => candidate.ordinal < run.ordinal)
    .sort((left, right) => right.ordinal - left.ordinal);
  for (const candidate of earlier) {
    if (classifyQuietRoutineRun(projection, candidate.id) !== "quiet-empty") {
      return runSummary(candidate);
    }
  }
  return null;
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
  | "latestUserAuthoredMessageAt"
>;

export type QuietRoutineNeed =
  | { readonly kind: "visible"; readonly runId: RunId | null }
  | { readonly kind: "resolve"; readonly runId: RunId; readonly phase: "start" | "end" };

const visibleNeed = (shell: Pick<NeedShell, "latestRun"> | null): QuietRoutineNeed => ({
  kind: "visible",
  runId: shell?.latestRun?.runId ?? null,
});

function parseMs(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Whether the shell's latest run must be read from the thread to be told quiet, and at which
 * end of the run. Anything the shell alone shows as visible needs no read.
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
  // A routine's prompt is the agent's, not the user's: when the newest user-role message is one
  // the user wrote, the run answers the user.
  const latestUserMessageAt = parseMs(shell.latestUserMessageAt);
  if (latestUserMessageAt === null) return visibleNeed(shell);
  const authoredAt = parseMs(shell.latestUserAuthoredMessageAt);
  if (authoredAt !== null && authoredAt >= latestUserMessageAt) return visibleNeed(shell);
  const run = shell.latestRun;
  if (ACTIVE_RUN_STATUSES.has(run.status)) {
    return { kind: "resolve", runId: run.runId, phase: "start" };
  }
  if (run.status !== "completed") return visibleNeed(shell);
  // A completion already seen shows nothing either way.
  const completedAt = parseMs(run.completedAt);
  const visitedAt = parseMs(shell.lastVisitedAt);
  if (completedAt !== null && visitedAt !== null && completedAt <= visitedAt)
    return visibleNeed(shell);
  return { kind: "resolve", runId: run.runId, phase: "end" };
}

/**
 * - visible: show the shell as it is.
 * - pending: still being told; a bot's dot keeps what it showed and its notification waits.
 * - quiet: show the shell with the run hidden behind `previousVisibleRun`.
 */
export type QuietRoutineView =
  | { readonly kind: "visible"; readonly runId: RunId | null }
  | { readonly kind: "pending"; readonly runId: RunId }
  | {
      readonly kind: "quiet";
      readonly runId: RunId;
      /** False while the run's end is still being told; a notification waits on it. */
      readonly settled: boolean;
      readonly previousVisibleRun: ThreadRunSummary | null;
    };

/** What the resolver remembers of the latest run, so a told run is never read again. */
export interface QuietRoutineMemo {
  readonly runId: RunId | null;
  readonly start: "visible" | "quiet" | null;
  readonly end: "visible" | "quiet" | null;
  readonly previousVisibleRun: ThreadRunSummary | null;
  /** The phase being read and when reading it gives up, as `${runId}:${phase}`. */
  readonly reading: { readonly key: string; readonly deadline: number } | null;
}

const EMPTY_MEMO: QuietRoutineMemo = {
  runId: null,
  start: null,
  end: null,
  previousVisibleRun: null,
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
  return { kind: "quiet", runId, settled, previousVisibleRun: memo.previousVisibleRun };
}

/**
 * One step of telling the shell's latest run quiet or visible. Without a snapshot it says whether
 * a read is needed; with one it tells the run, or waits for the projection to catch up until the
 * deadline, after which the run shows as visible.
 */
export function stepQuietRoutine(input: {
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
      : { ...EMPTY_MEMO, runId: need.runId };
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
  const next: QuietRoutineMemo = {
    ...memo,
    start: "quiet",
    ...(need.phase === "end" ? { end: "quiet" as const } : {}),
    previousVisibleRun: previousVisibleRun(snapshot.projection, need.runId),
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

/**
 * How a bot's latest run shows, per thread. The thread is read only while a run starts or ends
 * untold: the thread's state atom drops its subscription as soon as this stops reading it.
 */
export function createQuietRoutineAtoms(input: {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly threadStateAtom: (
    ref: ScopedThreadRef,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, unknown>>;
  readonly timeoutMs?: number;
}) {
  const stateFamily = Atom.family((key: string) =>
    Atom.make((get): ResolverState => {
      const ref = parseThreadKey(key);
      const shell = get(input.threadShellAtom(ref));
      const previous = Option.getOrNull(get.self<ResolverState>());
      const need =
        shell !== null && isBotOwnThread(shell) ? quietRoutineNeed(shell) : visibleNeed(shell);
      const stepInput = {
        memo: previous?.memo ?? null,
        need,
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
    }).pipe(Atom.withLabel(`quiet-routine:${key}`)),
  );
  const viewFamily = Atom.family((key: string) =>
    Atom.make((get) => get(stateFamily(key)).view).pipe(
      Atom.withLabel(`quiet-routine-view:${key}`),
    ),
  );
  return {
    viewAtom: (ref: ScopedThreadRef) => viewFamily(threadKey(ref)),
  };
}

function sameView(left: QuietRoutineView, right: QuietRoutineView): boolean {
  if (left.kind !== right.kind || left.runId !== right.runId) return false;
  if (left.kind !== "quiet" || right.kind !== "quiet") return true;
  return (
    left.runId === right.runId &&
    left.settled === right.settled &&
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
