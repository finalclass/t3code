import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { botFiles } from "./bots.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  classifyQuietRoutineRun,
  createQuietRoutineAtoms,
  foldQuietRoutineEntries,
  hideQuietRoutineRun,
  placeQuietRoutineFolds,
  isQuietRoutineEmptyReply,
  isQuietRoutinePrompt,
  previousVisibleRun,
  QUIET_ROUTINE_EMPTY_REPLY,
  QUIET_ROUTINE_PROMPT_SENTENCE,
  QUIET_ROUTINE_TAG,
  quietRoutineNeed,
  quietRoutineNotification,
  quietRoutineShell,
  stepQuietRoutine,
} from "./quietRoutine.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-10T07:${String(minute).padStart(2, "0")}:00.000Z`);
const iso = (minute: number) => DateTime.formatIso(at(minute));

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    userMessageId: MessageId.make(`prompt-${ordinal}`),
    rootNodeId: NodeId.make(`node-${ordinal}`),
    status,
    requestedAt: at(ordinal * 2),
    startedAt: at(ordinal * 2),
    completedAt: status === "running" ? null : at(ordinal * 2 + 1),
    ...extra,
  } as OrchestrationV2Run;
}

function message(
  fields: Omit<Partial<OrchestrationV2ConversationMessage>, "id"> & {
    readonly id: string;
    readonly role: OrchestrationV2ConversationMessage["role"];
    readonly text: string;
  },
): OrchestrationV2ConversationMessage {
  return {
    runId: null,
    nodeId: null,
    streaming: false,
    createdAt: at(0),
    updatedAt: at(0),
    ...fields,
    id: MessageId.make(fields.id),
  } as OrchestrationV2ConversationMessage;
}

const taskId = ScheduledTaskId.make("task-1");
const quietPrompt = (ordinal: number) =>
  message({
    id: `prompt-${ordinal}`,
    role: "user",
    text: `Sprawdź skrzynkę. ${QUIET_ROUTINE_PROMPT_SENTENCE}`,
    scheduledTaskId: taskId,
  });
const userPrompt = (ordinal: number) =>
  message({ id: `prompt-${ordinal}`, role: "user", text: "Co nowego?" });
const reply = (
  ordinal: number,
  text: string,
  extra: Partial<OrchestrationV2ConversationMessage> = {},
) =>
  message({
    id: `reply-${ordinal}-${text.length}`,
    role: "assistant",
    text,
    runId: RunId.make(`run-${ordinal}`),
    nodeId: NodeId.make(`node-${ordinal}`),
    createdAt: at(ordinal * 2 + 1),
    ...extra,
  });

describe("the contract", () => {
  it("is what the bot template tells a new bot", () => {
    const [agents] = botFiles("Cosmos");
    expect(agents.contents).toContain(QUIET_ROUTINE_PROMPT_SENTENCE);
    expect(agents.contents).toContain(`dokładnie \`${QUIET_ROUTINE_EMPTY_REPLY}\``);
  });

  it("states the tag and the marker in one sentence", () => {
    expect(QUIET_ROUTINE_PROMPT_SENTENCE).toContain(QUIET_ROUTINE_TAG);
    expect(QUIET_ROUTINE_PROMPT_SENTENCE).toContain(QUIET_ROUTINE_EMPTY_REPLY);
  });

  it("takes only a scheduled task's prompt carrying the tag as quiet", () => {
    expect(isQuietRoutinePrompt(quietPrompt(1))).toBe(true);
    expect(
      isQuietRoutinePrompt(
        message({
          id: "scheduled-task-message:task-1:1:scheduled",
          role: "user",
          text: QUIET_ROUTINE_TAG,
        }),
      ),
    ).toBe(true);
    expect(isQuietRoutinePrompt(message({ id: "m", role: "user", text: QUIET_ROUTINE_TAG }))).toBe(
      false,
    );
    expect(isQuietRoutinePrompt({ ...quietPrompt(1), text: "Sprawdź skrzynkę." })).toBe(false);
    expect(isQuietRoutinePrompt({ ...quietPrompt(1), role: "assistant" })).toBe(false);
  });

  it("takes only the marker alone as an empty reply", () => {
    expect(isQuietRoutineEmptyReply(QUIET_ROUTINE_EMPTY_REPLY)).toBe(true);
    expect(isQuietRoutineEmptyReply(`  ${QUIET_ROUTINE_EMPTY_REPLY}\n`)).toBe(true);
    expect(isQuietRoutineEmptyReply(`\`${QUIET_ROUTINE_EMPTY_REPLY}\``)).toBe(true);
    expect(isQuietRoutineEmptyReply(`${QUIET_ROUTINE_EMPTY_REPLY}.`)).toBe(false);
    expect(isQuietRoutineEmptyReply(`Nic nowego. ${QUIET_ROUTINE_EMPTY_REPLY}`)).toBe(false);
    expect(isQuietRoutineEmptyReply("")).toBe(false);
    expect(isQuietRoutineEmptyReply("Nic nowego.")).toBe(false);
  });
});

describe("classifyQuietRoutineRun", () => {
  it("tells a quiet run that found nothing by its final reply", () => {
    const projection = {
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, "Sprawdzam."),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY, { createdAt: at(4) }),
      ],
    };
    expect(classifyQuietRoutineRun(projection, RunId.make("run-1"))).toBe("quiet-empty");
  });

  it("shows a quiet run that said something", () => {
    const projection = {
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, `Jest nowy mail. ${QUIET_ROUTINE_EMPTY_REPLY}`)],
    };
    expect(classifyQuietRoutineRun(projection, RunId.make("run-1"))).toBe("visible");
  });

  it("ignores subagents' replies", () => {
    const projection = {
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY),
        reply(1, "Raport subagenta", { nodeId: NodeId.make("child"), createdAt: at(9) }),
      ],
    };
    expect(classifyQuietRoutineRun(projection, RunId.make("run-1"))).toBe("quiet-empty");
  });

  it("shows failed, interrupted and reply-less quiet runs", () => {
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      const projection = {
        runs: [run(1, status)],
        messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY)],
      };
      expect(classifyQuietRoutineRun(projection, RunId.make("run-1"))).toBe("visible");
    }
    expect(
      classifyQuietRoutineRun(
        { runs: [run(1, "completed")], messages: [quietPrompt(1)] },
        RunId.make("run-1"),
      ),
    ).toBe("visible");
  });

  it("waits for a run or a reply the projection does not hold yet", () => {
    expect(classifyQuietRoutineRun({ runs: [], messages: [] }, RunId.make("run-1"))).toBe(
      "unknown",
    );
    const streaming = {
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY, { streaming: true })],
    };
    expect(classifyQuietRoutineRun(streaming, RunId.make("run-1"))).toBe("unknown");
  });

  it("tells a running quiet run and a user's run", () => {
    expect(
      classifyQuietRoutineRun(
        { runs: [run(1, "running")], messages: [quietPrompt(1)] },
        RunId.make("run-1"),
      ),
    ).toBe("quiet-active");
    expect(
      classifyQuietRoutineRun(
        { runs: [run(1, "running")], messages: [userPrompt(1)] },
        RunId.make("run-1"),
      ),
    ).toBe("visible");
    // A prompt paged out of the projection is never taken for quiet.
    expect(
      classifyQuietRoutineRun({ runs: [run(1, "running")], messages: [] }, RunId.make("run-1")),
    ).toBe("visible");
  });
});

describe("previousVisibleRun", () => {
  it("skips quiet empty runs back to the last run that showed", () => {
    const projection = {
      runs: [run(1, "completed"), run(2, "completed"), run(3, "completed"), run(4, "running")],
      messages: [
        userPrompt(1),
        reply(1, "Gotowe."),
        quietPrompt(2),
        reply(2, QUIET_ROUTINE_EMPTY_REPLY),
        quietPrompt(3),
        reply(3, QUIET_ROUTINE_EMPTY_REPLY),
        quietPrompt(4),
      ],
    };
    expect(previousVisibleRun(projection, RunId.make("run-4"))).toEqual({
      runId: RunId.make("run-1"),
      status: "completed",
      requestedAt: iso(2),
      startedAt: iso(2),
      completedAt: iso(3),
      assistantMessageId: null,
    });
    expect(
      previousVisibleRun(
        {
          runs: [run(2, "completed"), run(3, "running")],
          messages: [quietPrompt(2), reply(2, QUIET_ROUTINE_EMPTY_REPLY), quietPrompt(3)],
        },
        RunId.make("run-3"),
      ),
    ).toBeNull();
  });
});

const latestRun = (status: OrchestrationV2Run["status"], completedAt: string | null = null) => ({
  runId: RunId.make("run-2"),
  status,
  requestedAt: iso(4),
  startedAt: iso(4),
  completedAt,
  assistantMessageId: null,
});

const needShell = {
  latestRun: latestRun("running"),
  lastVisitedAt: iso(1),
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  pendingGuestMessageCount: 0,
  latestUserMessageAt: iso(4),
  latestUserAuthoredMessageAt: iso(1),
} satisfies Parameters<typeof quietRoutineNeed>[0];

describe("quietRoutineNeed", () => {
  it("reads a routine's run when it starts and when it ends unseen", () => {
    expect(quietRoutineNeed(needShell)).toEqual({
      kind: "resolve",
      runId: RunId.make("run-2"),
      phase: "start",
    });
    expect(quietRoutineNeed({ ...needShell, latestRun: latestRun("completed", iso(5)) })).toEqual({
      kind: "resolve",
      runId: RunId.make("run-2"),
      phase: "end",
    });
  });

  it("reads nothing for a run answering the user", () => {
    expect(quietRoutineNeed({ ...needShell, latestUserAuthoredMessageAt: iso(4) })).toEqual({
      kind: "visible",
      runId: RunId.make("run-2"),
    });
  });

  it("reads nothing while the thread waits on the user", () => {
    expect(quietRoutineNeed({ ...needShell, hasPendingApprovals: true }).kind).toBe("visible");
    expect(quietRoutineNeed({ ...needShell, hasPendingUserInput: true }).kind).toBe("visible");
    expect(quietRoutineNeed({ ...needShell, pendingSubagentRequest: "approval" }).kind).toBe(
      "visible",
    );
  });

  it("reads nothing for a failed or already seen run", () => {
    expect(quietRoutineNeed({ ...needShell, latestRun: latestRun("failed", iso(5)) }).kind).toBe(
      "visible",
    );
    expect(
      quietRoutineNeed({
        ...needShell,
        latestRun: latestRun("completed", iso(5)),
        lastVisitedAt: iso(6),
      }).kind,
    ).toBe("visible");
  });
});

describe("stepQuietRoutine", () => {
  const start = { kind: "resolve", runId: RunId.make("run-2"), phase: "start" } as const;
  const end = { kind: "resolve", runId: RunId.make("run-2"), phase: "end" } as const;
  const quietRunning = {
    kind: "ready",
    projection: {
      runs: [run(1, "completed"), run(2, "running")],
      messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
    },
  } as const;
  const quietDone = {
    kind: "ready",
    projection: {
      runs: [run(1, "completed"), run(2, "completed")],
      messages: [
        userPrompt(1),
        reply(1, "Gotowe."),
        quietPrompt(2),
        reply(2, QUIET_ROUTINE_EMPTY_REPLY),
      ],
    },
  } as const;

  it("asks to read, waits, then hides a quiet run at its start and its end", () => {
    const first = stepQuietRoutine({ memo: null, need: start, snapshot: null, now: 0 });
    expect(first).toMatchObject({ read: true, deadline: 4_000, view: { kind: "pending" } });
    const loading = stepQuietRoutine({
      memo: first.memo,
      need: start,
      snapshot: { kind: "loading" },
      now: 100,
    });
    expect(loading).toMatchObject({ read: true, deadline: 4_000, view: { kind: "pending" } });
    const started = stepQuietRoutine({
      memo: loading.memo,
      need: start,
      snapshot: quietRunning,
      now: 200,
    });
    expect(started.read).toBe(false);
    expect(started.view).toMatchObject({
      kind: "quiet",
      settled: true,
      previousVisibleRun: { runId: RunId.make("run-1") },
    });
    // Told runs are never read again.
    expect(
      stepQuietRoutine({ memo: started.memo, need: start, snapshot: null, now: 300 }).read,
    ).toBe(false);
    const ending = stepQuietRoutine({ memo: started.memo, need: end, snapshot: null, now: 400 });
    expect(ending).toMatchObject({ read: true, view: { kind: "quiet", settled: false } });
    const lagging = stepQuietRoutine({
      memo: ending.memo,
      need: end,
      snapshot: quietRunning,
      now: 500,
    });
    expect(lagging).toMatchObject({ read: true, view: { kind: "quiet", settled: false } });
    const ended = stepQuietRoutine({
      memo: lagging.memo,
      need: end,
      snapshot: quietDone,
      now: 600,
    });
    expect(ended).toMatchObject({ read: false, view: { kind: "quiet", settled: true } });
  });

  it("shows a quiet run that ended with words", () => {
    const started = stepQuietRoutine({ memo: null, need: start, snapshot: quietRunning, now: 0 });
    const spoke = {
      kind: "ready",
      projection: {
        runs: [run(1, "completed"), run(2, "completed")],
        messages: [quietPrompt(2), reply(2, "Przyszedł nowy mail.")],
      },
    } as const;
    const ended = stepQuietRoutine({ memo: started.memo, need: end, snapshot: spoke, now: 100 });
    expect(ended).toMatchObject({ read: false, view: { kind: "visible" } });
  });

  it("shows the run once reading fails or times out", () => {
    const failed = stepQuietRoutine({
      memo: null,
      need: start,
      snapshot: { kind: "failed" },
      now: 0,
    });
    expect(failed).toMatchObject({ read: false, view: { kind: "visible" } });
    const first = stepQuietRoutine({
      memo: null,
      need: end,
      snapshot: { kind: "loading" },
      now: 0,
    });
    const late = stepQuietRoutine({ memo: first.memo, need: end, snapshot: null, now: 4_000 });
    expect(late).toMatchObject({ read: false, view: { kind: "visible" } });
    expect(stepQuietRoutine({ memo: late.memo, need: end, snapshot: null, now: 9_000 }).read).toBe(
      false,
    );
  });

  it("never reads a run the user started", () => {
    const step = stepQuietRoutine({
      memo: null,
      need: { kind: "visible", runId: null },
      snapshot: null,
      now: 0,
    });
    expect(step).toMatchObject({ read: false, view: { kind: "visible" } });
  });
});

describe("hideQuietRoutineRun", () => {
  it("shows the previous visible run and an idle runtime", () => {
    const shell = {
      latestRun: latestRun("running"),
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-2"),
        activityStartedAt: iso(4),
        lastError: null,
      },
    } as unknown as Pick<EnvironmentThreadShell, "latestRun" | "runtime">;
    const previous = latestRun("completed", iso(3));
    expect(hideQuietRoutineRun(shell, previous)).toMatchObject({
      latestRun: previous,
      runtime: { status: "completed", activeRunId: null, activityStartedAt: null },
    });
    expect(hideQuietRoutineRun(shell, null)).toMatchObject({
      latestRun: null,
      runtime: { status: "idle", activeRunId: null },
    });
    expect(quietRoutineShell(shell, { kind: "visible", runId: null })).toBe(shell);
    expect(quietRoutineShell(shell, { kind: "pending", runId: RunId.make("run-2") })).toBeNull();
  });
});

describe("createQuietRoutineAtoms", () => {
  const environmentId = EnvironmentId.make("local");
  const projectId = ProjectId.make("p1");
  const threadId = ThreadId.make(`bot-${projectId}`);
  const ref = { environmentId, threadId };

  it("reads the bot's thread only until the run is told", async () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>({
      id: threadId,
      projectId,
      ...needShell,
      runtime: null,
    } as unknown as EnvironmentThreadShell);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    let reads = 0;
    const counted = Atom.make((get) => {
      reads += 1;
      return get(stateAtom);
    });
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => counted,
    });
    // The registry removes idle nodes in tasks it schedules; the test runs them by hand.
    const tasks: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        tasks.push(task);
        return () => {};
      },
    });
    const views: Array<string> = [];
    const unsubscribe = registry.subscribe(atoms.viewAtom(ref), (view) => views.push(view.kind), {
      immediate: true,
    });
    expect(views).toEqual(["pending"]);
    expect(registry.getNodes().has(counted)).toBe(true);

    registry.set(
      stateAtom,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        status: "live",
        data: Option.some({
          runs: [run(1, "completed"), run(2, "running")],
          messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
        } as never),
      }),
    );
    expect(views.at(-1)).toBe("quiet");
    // The rebuild that drops the read runs on the next microtask.
    await Promise.resolve();
    for (const task of tasks.splice(0)) task();
    // The thread's state is no longer read once the run is told.
    expect(registry.getNodes().has(counted)).toBe(false);
    expect(reads).toBeGreaterThan(0);
    unsubscribe();
  });

  it("never reads a thread that is not a bot's own", () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>({
      id: ThreadId.make("other"),
      projectId,
      ...needShell,
      runtime: null,
    } as unknown as EnvironmentThreadShell);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    expect(
      registry.get(atoms.viewAtom({ environmentId, threadId: ThreadId.make("other") })),
    ).toEqual({ kind: "visible", runId: RunId.make("run-2") });
    expect(registry.getNodes().has(stateAtom)).toBe(false);
  });
});

describe("quietRoutineNotification", () => {
  const runId = RunId.make("run-2");
  const end = { kind: "resolve", runId, phase: "end" } as const;
  const quiet = (settled: boolean, id = runId) =>
    ({ kind: "quiet", runId: id, settled, previousVisibleRun: null }) as const;

  it("silences only a told quiet run's end", () => {
    expect(quietRoutineNotification(end, quiet(true))).toBe("silence");
    expect(quietRoutineNotification(end, quiet(false))).toBe("hold");
    expect(quietRoutineNotification(end, { kind: "pending", runId })).toBe("hold");
    expect(quietRoutineNotification(end, { kind: "visible", runId })).toBe("show");
  });

  it("holds while the view still describes an earlier run", () => {
    expect(quietRoutineNotification(end, { kind: "visible", runId: RunId.make("run-1") })).toBe(
      "hold",
    );
    expect(quietRoutineNotification(end, quiet(true, RunId.make("run-1")))).toBe("hold");
  });

  it("shows whatever needs no telling", () => {
    expect(quietRoutineNotification({ kind: "visible", runId }, quiet(true))).toBe("show");
    expect(quietRoutineNotification({ kind: "resolve", runId, phase: "start" }, quiet(true))).toBe(
      "show",
    );
  });
});

describe("foldQuietRoutineEntries", () => {
  interface Entry {
    readonly id: string;
    readonly createdAt: string;
    readonly runId: RunId | null;
    readonly message: {
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly scheduledTaskId?: ScheduledTaskId;
      readonly runId: RunId | null;
      readonly streaming: boolean;
    } | null;
  }
  let minute = 0;
  const createdAt = () => `2026-12-10T08:${String((minute += 1)).padStart(2, "0")}:00.000Z`;
  const run = (
    n: number,
    reply: string,
    options: { quiet?: boolean; streaming?: boolean } = {},
  ) => {
    const runId = RunId.make(`run:${n}`);
    const entries: Entry[] = [
      {
        id: `prompt:${n}`,
        createdAt: createdAt(),
        runId,
        message: {
          id: `scheduled-task-message:${n}`,
          role: "user",
          text:
            options.quiet === false ? "Sprawdź pocztę." : `Sprawdź pocztę. ${QUIET_ROUTINE_TAG}`,
          scheduledTaskId: ScheduledTaskId.make("task:mail"),
          runId,
          streaming: false,
        },
      },
      { id: `work:${n}`, createdAt: createdAt(), runId, message: null },
      {
        id: `reply:${n}`,
        createdAt: createdAt(),
        runId,
        message: {
          id: `reply:${n}`,
          role: "assistant",
          text: reply,
          runId,
          streaming: options.streaming ?? false,
        },
      },
    ];
    return entries;
  };
  const fold = (
    entries: ReadonlyArray<Entry>,
    options: { activeRunId?: RunId | null; expandedRunIds?: ReadonlySet<RunId> } = {},
  ) =>
    foldQuietRoutineEntries(entries, {
      runIdOf: (entry) => entry.runId,
      messageOf: (entry) => entry.message,
      activeRunId: options.activeRunId ?? null,
      expandedRunIds: options.expandedRunIds,
    });

  it("folds neighbouring empty runs into one and leaves their entries out", () => {
    const visible = run(3, "Nowy mail");
    const entries = [
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
      ...visible,
    ];
    const result = fold(entries);
    expect(result.entries).toEqual(visible);
    expect(result.folds).toHaveLength(1);
    expect(result.folds[0]).toMatchObject({
      runId: RunId.make("run:1"),
      startedAt: entries[0]!.createdAt,
      latestAt: entries[3]!.createdAt,
      expanded: false,
    });
    expect([...result.folds[0]!.runIds]).toEqual([RunId.make("run:1"), RunId.make("run:2")]);
  });

  it("keeps an expanded fold's entries", () => {
    const entries = run(1, QUIET_ROUTINE_EMPTY_REPLY);
    const result = fold(entries, { expandedRunIds: new Set([RunId.make("run:1")]) });
    expect(result.entries).toEqual(entries);
    expect(result.folds[0]?.expanded).toBe(true);
  });

  it("never folds a run that speaks, streams, is untagged or still runs", () => {
    const entries = [
      ...run(1, `${QUIET_ROUTINE_EMPTY_REPLY} i jeszcze coś`),
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY, { streaming: true }),
      ...run(3, QUIET_ROUTINE_EMPTY_REPLY, { quiet: false }),
      ...run(4, QUIET_ROUTINE_EMPTY_REPLY),
    ];
    const result = fold(entries, { activeRunId: RunId.make("run:4") });
    expect(result.folds).toEqual([]);
    expect(result.entries).toBe(entries);
  });

  it("splits folds around anything else", () => {
    const note: Entry = { id: "note", createdAt: createdAt(), runId: null, message: null };
    const entries = [
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      note,
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
    ];
    const result = fold(entries);
    expect(result.entries).toEqual([note]);
    expect(result.folds.map((candidate) => candidate.runId)).toEqual([
      RunId.make("run:1"),
      RunId.make("run:2"),
    ]);
  });

  it("places each fold before the first row at or after its start", () => {
    const folds = fold([
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      { id: "note", createdAt: createdAt(), runId: null, message: null },
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
    ]).folds;
    const rows = [
      { id: "before", createdAt: "2026-12-10T07:00:00.000Z" },
      { id: "setup", createdAt: null },
      { id: "after", createdAt: folds[1]!.startedAt },
    ];
    const placed = placeQuietRoutineFolds(rows, folds, (candidate) => ({
      id: `fold:${candidate.runId}`,
      createdAt: candidate.latestAt,
    }));
    expect(placed.map((row) => row.id)).toEqual([
      "before",
      "setup",
      "fold:run:1",
      "fold:run:2",
      "after",
    ]);
  });
});
