import {
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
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

function node(
  id: string,
  fields: Omit<Partial<OrchestrationV2ExecutionNode>, "rootNodeId"> & {
    readonly rootNodeId: string;
  },
): OrchestrationV2ExecutionNode {
  return {
    threadId: ThreadId.make("thread-1"),
    runId: null,
    parentNodeId: null,
    kind: "assistant_message",
    status: "completed",
    countsForRun: true,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: null,
    completedAt: null,
    ...fields,
    id: NodeId.make(id),
    rootNodeId: NodeId.make(fields.rootNodeId),
  } as OrchestrationV2ExecutionNode;
}

function attempt(ordinal: number, attemptOrdinal: number, rootNodeId: string) {
  return {
    id: `attempt-${ordinal}-${attemptOrdinal}`,
    runId: RunId.make(`run-${ordinal}`),
    attemptOrdinal,
    rootNodeId: NodeId.make(rootNodeId),
    reason: attemptOrdinal === 1 ? "initial" : "steering_restart",
    status: "completed",
  } as unknown as OrchestrationV2RunAttempt;
}

/** A projection holding just what the classifier reads. */
function projection(fields: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly nodes?: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
}) {
  return { attempts: [], nodes: [], ...fields };
}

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

  // C1-8: trimming and one pair of inline backticks are all the leeway there is.
  it("rejects the marker with other text, in a code block or repeated", () => {
    for (const text of [
      `\`${QUIET_ROUTINE_EMPTY_REPLY}\` i coś`,
      `\`${QUIET_ROUTINE_EMPTY_REPLY} i coś\``,
      `\`\`\`\n${QUIET_ROUTINE_EMPTY_REPLY}\n\`\`\``,
      `\`\`\`${QUIET_ROUTINE_EMPTY_REPLY}\`\`\``,
      `${QUIET_ROUTINE_EMPTY_REPLY} ${QUIET_ROUTINE_EMPTY_REPLY}`,
      `${QUIET_ROUTINE_EMPTY_REPLY}\n${QUIET_ROUTINE_EMPTY_REPLY}`,
      `> ${QUIET_ROUTINE_EMPTY_REPLY}`,
    ]) {
      expect(isQuietRoutineEmptyReply(text), text).toBe(false);
    }
  });
});

describe("classifyQuietRoutineRun", () => {
  const run1 = RunId.make("run-1");

  it("tells a quiet run that found nothing by its reply", () => {
    const quiet = projection({
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY)],
    });
    expect(classifyQuietRoutineRun(quiet, run1)).toBe("quiet-empty");
  });

  it("shows a quiet run that said something", () => {
    const spoke = projection({
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, `Jest nowy mail. ${QUIET_ROUTINE_EMPTY_REPLY}`)],
    });
    expect(classifyQuietRoutineRun(spoke, run1)).toBe("visible");
  });

  // C1-1: one reply with words is enough, wherever it falls in the run.
  it("shows a run where any reply of the agent says something besides the marker", () => {
    const before = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, "Sprawdzam."),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY, { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(before, run1)).toBe("visible");
    const after = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY),
        reply(1, "Jednak jest nowy mail.", { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(after, run1)).toBe("visible");
    const blank = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, "  "),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY, { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(blank, run1)).toBe("quiet-empty");
  });

  // C1-3: a steer joins the run under the same run id.
  it("shows a run the user steered", () => {
    const steered = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        message({ id: "steer-1", role: "user", text: "A sprawdź też spam.", runId: run1 }),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY, { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(steered, run1)).toBe("visible");
    const system = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        message({ id: "system-1", role: "system", text: "Wznowiono.", runId: run1 }),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY),
      ],
    });
    expect(classifyQuietRoutineRun(system, run1)).toBe("visible");
  });

  // C1-4: whose reply it is follows the nodes, in each provider's shape.
  describe("tells the run's own replies by their nodes", () => {
    const emptyWith = (
      nodes: ReadonlyArray<OrchestrationV2ExecutionNode>,
      replies: ReadonlyArray<OrchestrationV2ConversationMessage>,
      attempts: ReadonlyArray<OrchestrationV2RunAttempt> = [],
    ) =>
      classifyQuietRoutineRun(
        projection({
          runs: [run(1, "completed")],
          messages: [quietPrompt(1), ...replies],
          nodes,
          attempts,
        }),
        run1,
      );

    it("Claude and ACP: the reply's node hangs straight under the turn's root", () => {
      const nodes = [
        node("msg-1", { runId: run1, parentNodeId: NodeId.make("node-1"), rootNodeId: "node-1" }),
      ];
      expect(
        emptyWith(nodes, [reply(1, QUIET_ROUTINE_EMPTY_REPLY, { nodeId: NodeId.make("msg-1") })]),
      ).toBe("quiet-empty");
      expect(emptyWith(nodes, [reply(1, "Nowy mail.", { nodeId: NodeId.make("msg-1") })])).toBe(
        "visible",
      );
    });

    it("Codex: the reply's node may sit deeper under the root", () => {
      const nodes = [
        node("tool-1", {
          runId: run1,
          parentNodeId: NodeId.make("node-1"),
          rootNodeId: "node-1",
          kind: "tool_call",
        }),
        node("msg-1", { runId: run1, parentNodeId: NodeId.make("tool-1"), rootNodeId: "node-1" }),
      ];
      expect(
        emptyWith(nodes, [reply(1, QUIET_ROUTINE_EMPTY_REPLY, { nodeId: NodeId.make("msg-1") })]),
      ).toBe("quiet-empty");
    });

    it("a steer restart: the new attempt's root is the run's agent too", () => {
      const nodes = [
        node("msg-2", { runId: run1, parentNodeId: NodeId.make("root-b"), rootNodeId: "root-b" }),
      ];
      const attempts = [attempt(1, 1, "node-1"), attempt(1, 2, "root-b")];
      expect(
        emptyWith(
          nodes,
          [reply(1, "Po restarcie: nowy mail.", { nodeId: NodeId.make("msg-2") })],
          attempts,
        ),
      ).toBe("visible");
      expect(
        emptyWith(
          nodes,
          [reply(1, QUIET_ROUTINE_EMPTY_REPLY, { nodeId: NodeId.make("msg-2") })],
          attempts,
        ),
      ).toBe("quiet-empty");
    });

    it("leaves a subagent's replies out", () => {
      const nodes = [
        node("sub-1", {
          runId: run1,
          parentNodeId: NodeId.make("node-1"),
          rootNodeId: "node-1",
          kind: "subagent",
        }),
        node("sub-msg", { runId: run1, parentNodeId: NodeId.make("sub-1"), rootNodeId: "node-1" }),
      ];
      expect(
        emptyWith(nodes, [
          reply(1, QUIET_ROUTINE_EMPTY_REPLY),
          reply(1, "Raport subagenta", { nodeId: NodeId.make("sub-msg"), createdAt: at(9) }),
        ]),
      ).toBe("quiet-empty");
    });

    it("shows a reply whose node it cannot place", () => {
      expect(
        emptyWith(
          [],
          [
            reply(1, QUIET_ROUTINE_EMPTY_REPLY),
            reply(1, "Skąd to?", { nodeId: NodeId.make("elsewhere"), createdAt: at(9) }),
          ],
        ),
      ).toBe("visible");
    });
  });

  it("shows failed, interrupted and reply-less quiet runs", () => {
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      const ended = projection({
        runs: [run(1, status)],
        messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY)],
      });
      expect(classifyQuietRoutineRun(ended, run1)).toBe("visible");
    }
    expect(
      classifyQuietRoutineRun(
        projection({ runs: [run(1, "completed")], messages: [quietPrompt(1)] }),
        run1,
      ),
    ).toBe("visible");
  });

  it("waits for a run or a reply the projection does not hold yet", () => {
    expect(classifyQuietRoutineRun(projection({ runs: [], messages: [] }), run1)).toBe("unknown");
    const streaming = projection({
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY, { streaming: true })],
    });
    expect(classifyQuietRoutineRun(streaming, run1)).toBe("unknown");
  });

  it("tells a running quiet run and a user's run", () => {
    expect(
      classifyQuietRoutineRun(
        projection({ runs: [run(1, "running")], messages: [quietPrompt(1)] }),
        run1,
      ),
    ).toBe("quiet-active");
    expect(
      classifyQuietRoutineRun(
        projection({ runs: [run(1, "running")], messages: [userPrompt(1)] }),
        run1,
      ),
    ).toBe("visible");
    // A prompt paged out of the projection is never taken for quiet.
    expect(
      classifyQuietRoutineRun(projection({ runs: [run(1, "running")], messages: [] }), run1),
    ).toBe("visible");
  });
});

describe("previousVisibleRun", () => {
  it("skips quiet empty runs back to the last run that showed", () => {
    const full = projection({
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
    });
    expect(previousVisibleRun(full, RunId.make("run-4"))).toEqual({
      kind: "found",
      run: {
        runId: RunId.make("run-1"),
        status: "completed",
        requestedAt: iso(2),
        startedAt: iso(2),
        completedAt: iso(3),
        assistantMessageId: null,
      },
    });
  });

  it("finds none only when every run back to the first is in the projection", () => {
    const fromFirst = projection({
      runs: [run(1, "completed"), run(2, "running")],
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY), quietPrompt(2)],
    });
    expect(previousVisibleRun(fromFirst, RunId.make("run-2"))).toEqual({ kind: "none" });
  });

  // C1-5: a bounded projection's history may start after the thread's first run.
  it("reads a cut-off history as truncated, never as none", () => {
    const cutOff = projection({
      runs: [run(2, "completed"), run(3, "running")],
      messages: [quietPrompt(2), reply(2, QUIET_ROUTINE_EMPTY_REPLY), quietPrompt(3)],
    });
    expect(previousVisibleRun(cutOff, RunId.make("run-3"))).toEqual({ kind: "truncated" });
    const gap = projection({
      runs: [run(1, "completed"), run(3, "completed"), run(4, "running")],
      messages: [
        userPrompt(1),
        reply(1, "Gotowe."),
        quietPrompt(3),
        reply(3, QUIET_ROUTINE_EMPTY_REPLY),
        quietPrompt(4),
      ],
    });
    expect(previousVisibleRun(gap, RunId.make("run-4"))).toEqual({ kind: "truncated" });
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
} satisfies Parameters<typeof quietRoutineNeed>[0];

describe("quietRoutineNeed", () => {
  it("reads a bot's run when it starts and when it ends unseen", () => {
    expect(quietRoutineNeed(needShell)).toEqual({
      kind: "resolve",
      runId: RunId.make("run-2"),
      phase: "start",
      run: needShell.latestRun,
    });
    const ended = latestRun("completed", iso(5));
    expect(quietRoutineNeed({ ...needShell, latestRun: ended })).toEqual({
      kind: "resolve",
      runId: RunId.make("run-2"),
      phase: "end",
      run: ended,
    });
  });

  // C1-7: a routine made in settings is the user's too, so the shell cannot rule a run out.
  it("reads a run even when its prompt reads as the user's own", () => {
    expect(
      quietRoutineNeed({
        ...needShell,
        latestUserAuthoredMessageAt: iso(4),
      } as Parameters<typeof quietRoutineNeed>[0]).kind,
    ).toBe("resolve");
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
  const shellRun = latestRun("running");
  const start = {
    kind: "resolve",
    runId: RunId.make("run-2"),
    phase: "start",
    run: shellRun,
  } as const;
  const end = { kind: "resolve", runId: RunId.make("run-2"), phase: "end", run: shellRun } as const;
  const quietRunning = {
    kind: "ready",
    projection: projection({
      runs: [run(1, "completed"), run(2, "running")],
      messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
    }),
  } as const;
  const quietDone = {
    kind: "ready",
    projection: projection({
      runs: [run(1, "completed"), run(2, "completed")],
      messages: [
        userPrompt(1),
        reply(1, "Gotowe."),
        quietPrompt(2),
        reply(2, QUIET_ROUTINE_EMPTY_REPLY),
      ],
    }),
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
      previousKnown: true,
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
      projection: projection({
        runs: [run(1, "completed"), run(2, "completed")],
        messages: [quietPrompt(2), reply(2, "Przyszedł nowy mail.")],
      }),
    } as const;
    const ended = stepQuietRoutine({ memo: started.memo, need: end, snapshot: spoke, now: 100 });
    expect(ended).toMatchObject({ read: false, view: { kind: "visible" } });
  });

  // C1-5: with history cut off, the run hides behind the last run the shell showed, or not at all.
  describe("with the projection's history cut off", () => {
    const cutOff = {
      kind: "ready",
      projection: projection({
        runs: [run(2, "running")],
        messages: [quietPrompt(2)],
      }),
    } as const;
    const earlier = { ...latestRun("completed", iso(3)), runId: RunId.make("run-1") };

    it("hides the run behind the last run the shell showed", () => {
      const shown = stepQuietRoutine({
        memo: null,
        need: { kind: "visible", runId: earlier.runId, run: earlier },
        snapshot: null,
        now: 0,
      });
      expect(shown.memo.lastVisibleRun).toEqual(earlier);
      const started = stepQuietRoutine({
        memo: shown.memo,
        need: start,
        snapshot: cutOff,
        now: 10,
      });
      expect(started.view).toEqual({
        kind: "quiet",
        runId: RunId.make("run-2"),
        settled: true,
        previousKnown: true,
        previousVisibleRun: earlier,
      });
    });

    it("shows the run when nothing was remembered", () => {
      const started = stepQuietRoutine({ memo: null, need: start, snapshot: cutOff, now: 0 });
      expect(started.view).toMatchObject({ kind: "quiet", previousKnown: false });
      const shell = {
        latestRun: shellRun,
        runtime: null,
      } as unknown as Pick<EnvironmentThreadShell, "latestRun" | "runtime">;
      // The dot keeps the run, never "no runs at all".
      expect(quietRoutineShell(shell, started.view)).toBe(shell);
      // The notification still stays silent at the end of an empty run.
      const ended = stepQuietRoutine({
        memo: started.memo,
        need: end,
        snapshot: {
          kind: "ready",
          projection: projection({
            runs: [run(2, "completed")],
            messages: [quietPrompt(2), reply(2, QUIET_ROUTINE_EMPTY_REPLY)],
          }),
        },
        now: 10,
      });
      expect(quietRoutineNotification(end, ended.view)).toBe("silence");
    });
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

  it("never reads a run that needs no telling", () => {
    const step = stepQuietRoutine({
      memo: null,
      need: { kind: "visible", runId: null, run: null },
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
        data: Option.some(
          projection({
            runs: [run(1, "completed"), run(2, "running")],
            messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
          }) as never,
        ),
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

  const readyState = (data: ReturnType<typeof projection>) =>
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      status: "live",
      data: Option.some(data as never),
    } as EnvironmentThreadState);

  it("tells an earlier run's end on its own, whatever the shell shows now", () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      readyState(
        projection({
          runs: [run(1, "completed"), run(2, "completed"), run(3, "running")],
          messages: [
            quietPrompt(1),
            reply(1, QUIET_ROUTINE_EMPTY_REPLY),
            quietPrompt(2),
            reply(2, "Nowy mail."),
            userPrompt(3),
          ],
        }),
      ),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    expect(registry.get(atoms.runEndViewAtom(ref, RunId.make("run-1")))).toMatchObject({
      kind: "quiet",
      runId: RunId.make("run-1"),
      settled: true,
    });
    expect(registry.get(atoms.runEndViewAtom(ref, RunId.make("run-2")))).toEqual({
      kind: "visible",
      runId: RunId.make("run-2"),
    });
  });

  it("lists the open thread's completed runs, keeping the set while it stays the same", () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const seen: Array<ReadonlySet<RunId>> = [];
    const unsubscribe = registry.subscribe(
      atoms.completedRunIdsAtom(ref),
      (ids) => seen.push(ids),
      {
        immediate: true,
      },
    );
    expect(seen.at(-1)?.size).toBe(0);
    const runs = [run(1, "completed"), run(2, "failed"), run(3, "running")];
    registry.set(stateAtom, readyState(projection({ runs, messages: [] })));
    expect([...seen.at(-1)!]).toEqual([RunId.make("run-1")]);
    const first = seen.at(-1);
    registry.set(stateAtom, readyState(projection({ runs, messages: [userPrompt(1)] })));
    expect(seen.at(-1)).toBe(first);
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
  const end = { kind: "resolve", runId, phase: "end", run: null } as const;
  const quiet = (settled: boolean, id = runId) =>
    ({ kind: "quiet", runId: id, settled, previousKnown: true, previousVisibleRun: null }) as const;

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
    expect(quietRoutineNotification({ kind: "visible", runId, run: null }, quiet(true))).toBe(
      "show",
    );
    expect(
      quietRoutineNotification({ kind: "resolve", runId, phase: "start", run: null }, quiet(true)),
    ).toBe("show");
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
  const allRunIds = (entries: ReadonlyArray<Entry>) =>
    new Set(entries.flatMap((entry) => (entry.runId === null ? [] : [entry.runId])));
  const fold = (
    entries: ReadonlyArray<Entry>,
    options: {
      activeRunId?: RunId | null;
      expandedRunIds?: ReadonlySet<RunId>;
      completedRunIds?: ReadonlySet<RunId>;
    } = {},
  ) =>
    foldQuietRoutineEntries(entries, {
      idOf: (entry) => entry.id,
      runIdOf: (entry) => entry.runId,
      messageOf: (entry) => entry.message,
      activeRunId: options.activeRunId ?? null,
      completedRunIds: options.completedRunIds ?? allRunIds(entries),
      expandedRunIds: options.expandedRunIds,
    });

  it("folds neighbouring empty runs into one, keeping only the first prompt as its anchor", () => {
    const visible = run(3, "Nowy mail");
    const entries = [
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
      ...visible,
    ];
    const result = fold(entries);
    expect(result.entries).toEqual([entries[0], ...visible]);
    expect(result.folds).toHaveLength(1);
    expect(result.folds[0]).toMatchObject({
      runId: RunId.make("run:1"),
      startedAt: entries[0]!.createdAt,
      latestAt: entries[3]!.createdAt,
      expanded: false,
      anchorId: "prompt:1",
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

  // C1-2: an ended run that did not complete, or whose status is not known, stays.
  it("folds only runs known to have completed", () => {
    const entries = [...run(1, QUIET_ROUTINE_EMPTY_REPLY), ...run(2, QUIET_ROUTINE_EMPTY_REPLY)];
    const onlyFirst = fold(entries, { completedRunIds: new Set([RunId.make("run:1")]) });
    expect(onlyFirst.folds.map((candidate) => [...candidate.runIds])).toEqual([
      [RunId.make("run:1")],
    ]);
    expect(onlyFirst.entries).toEqual([entries[0], ...entries.slice(3)]);
    const unknown = fold(entries, { completedRunIds: new Set() });
    expect(unknown).toEqual({ entries, folds: [] });
  });

  // C1-1 and C1-3 on the timeline: any reply with words, or a steer, keeps the run.
  it("never folds a run with another reply that speaks or a steer", () => {
    const twoReplies = run(1, QUIET_ROUTINE_EMPTY_REPLY);
    const runId = RunId.make("run:1");
    twoReplies.splice(1, 0, {
      id: "reply:1:first",
      createdAt: twoReplies[0]!.createdAt,
      runId,
      message: {
        id: "reply:1:first",
        role: "assistant",
        text: "Sprawdzam.",
        runId,
        streaming: false,
      },
    });
    expect(fold(twoReplies).folds).toEqual([]);
    const steered = run(2, QUIET_ROUTINE_EMPTY_REPLY);
    const steerRunId = RunId.make("run:2");
    steered.splice(1, 0, {
      id: "steer:2",
      createdAt: steered[0]!.createdAt,
      runId: steerRunId,
      message: {
        id: "steer:2",
        role: "user",
        text: "Sprawdź też spam.",
        runId: steerRunId,
        streaming: false,
      },
    });
    expect(fold(steered).folds).toEqual([]);
  });

  it("splits folds around anything else", () => {
    const note: Entry = { id: "note", createdAt: createdAt(), runId: null, message: null };
    const entries = [
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      note,
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
    ];
    const result = fold(entries);
    expect(result.entries.map((entry) => entry.id)).toEqual(["prompt:1", "note", "prompt:2"]);
    expect(result.folds.map((candidate) => candidate.runId)).toEqual([
      RunId.make("run:1"),
      RunId.make("run:2"),
    ]);
  });

  // C1-9: rows sharing a timestamp keep the entries' order.
  it("puts a collapsed fold in its anchor's row and an expanded one right before it", () => {
    const same = "2026-12-10T07:00:00.000Z";
    const entries = [
      ...run(1, "Nowy mail"),
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
      ...run(3, "Drugi mail"),
    ].map((entry) => ({ ...entry, createdAt: same }));
    const foldRow = (candidate: { readonly runId: RunId; readonly latestAt: string }) => ({
      id: `fold:${candidate.runId}`,
      createdAt: candidate.latestAt,
    });
    const collapsed = fold(entries);
    const collapsedRows = collapsed.entries.map((entry) => ({ id: entry.id, createdAt: same }));
    expect(
      placeQuietRoutineFolds(collapsedRows, collapsed.folds, foldRow).map((row) => row.id),
    ).toEqual(["prompt:1", "work:1", "reply:1", "fold:run:2", "prompt:3", "work:3", "reply:3"]);
    const expanded = fold(entries, { expandedRunIds: new Set([RunId.make("run:2")]) });
    const expandedRows = expanded.entries.map((entry) => ({ id: entry.id, createdAt: same }));
    expect(
      placeQuietRoutineFolds(expandedRows, expanded.folds, foldRow).map((row) => row.id),
    ).toEqual([
      "prompt:1",
      "work:1",
      "reply:1",
      "fold:run:2",
      "prompt:2",
      "work:2",
      "reply:2",
      "prompt:3",
      "work:3",
      "reply:3",
    ]);
  });

  it("places a fold whose anchor has no row before the first row after its start", () => {
    const folds = fold([
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      { id: "note", createdAt: createdAt(), runId: null, message: null },
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
    ]).folds;
    const rows = [
      { id: "before", createdAt: "2026-12-10T07:00:00.000Z" },
      { id: "setup", createdAt: null },
      { id: "after", createdAt: "2026-12-10T09:00:00.000Z" },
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
