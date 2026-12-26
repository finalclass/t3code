import {
  createQuietRoutineAtoms,
  QUIET_ROUTINE_EMPTY_REPLY,
  QUIET_ROUTINE_PROMPT_SENTENCE,
  quietRoutineShell,
} from "@t3tools/client-runtime/state/quiet-routine";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import { resolveBotDot } from "./botStripDot";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("p1");
const threadId = ThreadId.make(`bot-${projectId}`);
const ref = { environmentId, threadId };
const taskId = ScheduledTaskId.make("task-1");

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-10T07:${String(minute).padStart(2, "0")}:00.000Z`);
const iso = (minute: number) => DateTime.formatIso(at(minute));

function makeRun(ordinal: number, status: OrchestrationV2Run["status"]): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    userMessageId: MessageId.make(`prompt-${ordinal}`),
    rootNodeId: NodeId.make(`node-${ordinal}`),
    status,
    requestedAt: at(ordinal * 2),
    startedAt: at(ordinal * 2),
    completedAt: status === "running" ? null : at(ordinal * 2 + 1),
  } as OrchestrationV2Run;
}

function makeMessage(fields: {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly runId?: RunId | null;
  readonly nodeId?: NodeId | null;
  readonly scheduledTaskId?: ScheduledTaskId;
}): OrchestrationV2ConversationMessage {
  return {
    runId: fields.runId ?? null,
    nodeId: fields.nodeId ?? null,
    streaming: false,
    createdAt: at(0),
    updatedAt: at(0),
    ...fields,
    id: MessageId.make(fields.id),
  } as OrchestrationV2ConversationMessage;
}

function makeTurnItem(
  message: OrchestrationV2ConversationMessage,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2TurnItem {
  const runId = message.runId ?? runs.find((run) => run.userMessageId === message.id)?.id ?? null;
  if (message.role === "assistant") {
    return {
      id: `item-${message.id}`,
      threadId,
      runId,
      nodeId: message.nodeId,
      type: "assistant_message",
      messageId: message.id,
      text: message.text,
      streaming: false,
      status: "completed",
    } as unknown as OrchestrationV2TurnItem;
  }
  return {
    id: `item-${message.id}`,
    threadId,
    runId,
    nodeId: null,
    type: "user_message",
    messageId: message.id,
    text: message.text,
    attachments: [],
    status: "completed",
    ...(message.scheduledTaskId === undefined ? {} : { scheduledTaskId: message.scheduledTaskId }),
  } as unknown as OrchestrationV2TurnItem;
}

function makeReadyState(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly extraItems?: ReadonlyArray<OrchestrationV2TurnItem>;
}): AsyncResult.AsyncResult<EnvironmentThreadState> {
  return AsyncResult.success({
    ...EMPTY_ENVIRONMENT_THREAD_STATE,
    status: "live",
    data: Option.some({
      attempts: [],
      nodes: [],
      runs: input.runs,
      messages: input.messages,
      turnItems: [
        ...input.messages.map((message) => makeTurnItem(message, input.runs)),
        ...(input.extraItems ?? []),
      ],
    } as unknown as OrchestrationV2ThreadProjection),
  });
}

function makeBotShell(input: {
  readonly runId: RunId;
  readonly status: "running" | "completed" | "failed";
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly lastVisitedAt: string;
  readonly latestRunQuiet?: boolean;
}): EnvironmentThreadShell {
  return makeThreadShellFixture({
    environmentId,
    id: threadId,
    projectId,
    title: "Bot",
    lastVisitedAt: input.lastVisitedAt,
    latestUserMessageAt: input.requestedAt,
    latestRun: {
      runId: input.runId,
      status: input.status,
      requestedAt: input.requestedAt,
      startedAt: input.requestedAt,
      completedAt: input.completedAt,
      assistantMessageId: null,
    },
    runtime: {
      status: input.status,
      activeRunId: input.status === "running" ? input.runId : null,
      activityStartedAt: input.requestedAt,
      providerInstanceId: "codex" as never,
      providerName: null,
      lastError: input.status === "failed" ? "boom" : null,
      updatedAt: input.completedAt ?? input.requestedAt,
    },
    source: makeRawThreadShell({
      id: threadId,
      projectId,
      latestRunQuiet: input.latestRunQuiet ?? false,
    }),
  });
}

describe("mobile BotStrip dot with native latestRunQuiet", () => {
  it("shows the unread green dot when a quiet routine displays an inline image despite latestRunQuiet", () => {
    const run1 = makeRun(1, "completed");
    const run2 = makeRun(2, "completed");
    const shell = makeBotShell({
      runId: run2.id,
      status: "completed",
      requestedAt: iso(4),
      completedAt: iso(5),
      lastVisitedAt: iso(1),
      latestRunQuiet: true,
    });
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(shell);
    const stateAtom = Atom.make(
      makeReadyState({
        runs: [run1, run2],
        messages: [
          makeMessage({ id: "prompt-1", role: "user", text: "Start" }),
          makeMessage({
            id: "reply-1",
            role: "assistant",
            text: "Gotowy.",
            runId: run1.id,
            nodeId: NodeId.make("node-1"),
          }),
          makeMessage({
            id: "prompt-2",
            role: "user",
            text: `Sprawdź wykres. ${QUIET_ROUTINE_PROMPT_SENTENCE}`,
            scheduledTaskId: taskId,
          }),
        ],
        extraItems: [
          {
            id: "img-2",
            threadId,
            runId: run2.id,
            nodeId: NodeId.make("node-2"),
            type: "dynamic_tool",
            toolName: "view_image",
            input: {},
            viewedImagePath: "/tmp/chart.png",
            status: "completed",
          } as unknown as OrchestrationV2TurnItem,
        ],
      }),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const stop = registry.subscribe(atoms.viewAtom(ref), () => undefined);
    const shown = quietRoutineShell(shell, registry.get(atoms.viewAtom(ref)))!;
    expect(resolveBotDot(shown)).toBe("unread");
    stop();
  });

  it("keeps a truly empty native routine quiet even after the next fork quiet routine starts, while preserving earlier unread results and failures", () => {
    const run1 = makeRun(1, "completed");
    const run2 = makeRun(2, "completed");
    const run3 = makeRun(3, "running");
    const nativeEmptyMessages = [
      makeMessage({ id: "prompt-1", role: "user", text: "Start" }),
      makeMessage({
        id: "reply-1",
        role: "assistant",
        text: "Ważny wynik.",
        runId: run1.id,
        nodeId: NodeId.make("node-1"),
      }),
      makeMessage({
        id: "prompt-2",
        role: "user",
        text: "Sprawdź stan bez odpowiedzi przy braku zmian.",
        scheduledTaskId: taskId,
      }),
      makeMessage({
        id: "prompt-3",
        role: "user",
        text: `Sprawdź ponownie. ${QUIET_ROUTINE_PROMPT_SENTENCE}`,
        scheduledTaskId: taskId,
      }),
    ];

    // Visited run-1 -> empty native run-2 -> fork quiet run-3 starts: dot stays null.
    const nativeDoneVisited = makeBotShell({
      runId: run2.id,
      status: "completed",
      requestedAt: iso(4),
      completedAt: iso(5),
      lastVisitedAt: iso(4),
      latestRunQuiet: true,
    });
    const forkRunningVisited = makeBotShell({
      runId: run3.id,
      status: "running",
      requestedAt: iso(6),
      completedAt: null,
      lastVisitedAt: iso(4),
      latestRunQuiet: false,
    });
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(nativeDoneVisited);
    const stateAtom = Atom.make(
      makeReadyState({
        runs: [run1, run2],
        messages: nativeEmptyMessages.slice(0, 3),
      }),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const stop = registry.subscribe(atoms.viewAtom(ref), () => undefined);
    expect(
      resolveBotDot(quietRoutineShell(nativeDoneVisited, registry.get(atoms.viewAtom(ref)))!),
    ).toBeNull();
    registry.set(
      stateAtom,
      makeReadyState({ runs: [run1, run2, run3], messages: nativeEmptyMessages }),
    );
    registry.set(shellAtom, forkRunningVisited);
    expect(
      resolveBotDot(quietRoutineShell(forkRunningVisited, registry.get(atoms.viewAtom(ref)))!),
    ).toBeNull();

    // Unread run-1 -> empty native run-2 -> fork quiet run-3 ends empty: green dot stays lit.
    const run3Done = makeRun(3, "completed");
    const forkDoneUnread = makeBotShell({
      runId: run3Done.id,
      status: "completed",
      requestedAt: iso(6),
      completedAt: iso(7),
      lastVisitedAt: iso(1),
      latestRunQuiet: false,
    });
    registry.set(
      stateAtom,
      makeReadyState({
        runs: [run1, run2, run3Done],
        messages: [
          ...nativeEmptyMessages,
          makeMessage({
            id: "reply-3",
            role: "assistant",
            text: QUIET_ROUTINE_EMPTY_REPLY,
            runId: run3Done.id,
            nodeId: NodeId.make("node-3"),
          }),
        ],
      }),
    );
    registry.set(shellAtom, forkDoneUnread);
    expect(
      resolveBotDot(quietRoutineShell(forkDoneUnread, registry.get(atoms.viewAtom(ref)))!),
    ).toBe("unread");

    // Earlier unread failure stays failed across native empty run-2 and fork quiet run-3.
    const failedRun1 = makeRun(1, "failed");
    const failedStateAtom = Atom.make(
      makeReadyState({
        runs: [failedRun1, run2, run3],
        messages: [nativeEmptyMessages[0]!, nativeEmptyMessages[2]!, nativeEmptyMessages[3]!],
      }),
    );
    const failedShellAtom = Atom.make<EnvironmentThreadShell | null>({
      ...forkRunningVisited,
      lastVisitedAt: iso(1),
    });
    const failedAtoms = createQuietRoutineAtoms({
      threadShellAtom: () => failedShellAtom,
      threadStateAtom: () => failedStateAtom,
    });
    const stopFailed = registry.subscribe(failedAtoms.viewAtom(ref), () => undefined);
    expect(
      resolveBotDot(
        quietRoutineShell(registry.get(failedShellAtom)!, registry.get(failedAtoms.viewAtom(ref)))!,
      ),
    ).toBe("failed");

    stopFailed();
    stop();
  });

  it("waits when shell reports completed latestRunQuiet=true while untagged details are still running, then resolves empty vs inline image and preserves prior unread/failed dots", () => {
    const run1 = makeRun(1, "completed");
    const run2Running = makeRun(2, "running");
    const run2Done = makeRun(2, "completed");
    const baseMessages = [
      makeMessage({ id: "prompt-1", role: "user", text: "Start" }),
      makeMessage({
        id: "reply-1",
        role: "assistant",
        text: "Ważny wynik.",
        runId: run1.id,
        nodeId: NodeId.make("node-1"),
      }),
      makeMessage({
        id: "prompt-2",
        role: "user",
        text: "Sprawdź stan bez tagu i nic nie pisz, jeśli brak zmian.",
        scheduledTaskId: taskId,
      }),
    ];

    // 1. Visited run-1 -> untagged run-2 shell completes with latestRunQuiet=true while details
    // still show run-2 running -> details catch up empty: dot must be null (never stuck unread).
    const visitedCompletedShell = makeBotShell({
      runId: run2Done.id,
      status: "completed",
      requestedAt: iso(4),
      completedAt: iso(5),
      lastVisitedAt: iso(4),
      latestRunQuiet: true,
    });
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(
      makeBotShell({
        runId: run2Running.id,
        status: "running",
        requestedAt: iso(4),
        completedAt: null,
        lastVisitedAt: iso(4),
        latestRunQuiet: false,
      }),
    );
    const stateAtom = Atom.make(
      makeReadyState({ runs: [run1, run2Running], messages: baseMessages }),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const stop = registry.subscribe(atoms.viewAtom(ref), () => undefined);
    expect(
      resolveBotDot(
        quietRoutineShell(registry.get(shellAtom)!, registry.get(atoms.viewAtom(ref)))!,
      ),
    ).toBe("working");

    // Shell completes natively quiet one observation before details catch up: held (null shell).
    registry.set(shellAtom, visitedCompletedShell);
    expect(quietRoutineShell(visitedCompletedShell, registry.get(atoms.viewAtom(ref)))).toBeNull();

    // Details catch up as completed empty: dot resolves to null.
    registry.set(stateAtom, makeReadyState({ runs: [run1, run2Done], messages: baseMessages }));
    const shownEmpty = quietRoutineShell(visitedCompletedShell, registry.get(atoms.viewAtom(ref)))!;
    expect(resolveBotDot(shownEmpty)).toBeNull();
    stop();

    // 2. Same race, but details catch up with inline dynamic_tool.viewedImagePath -> unread dot.
    const imageShellAtom = Atom.make<EnvironmentThreadShell | null>(visitedCompletedShell);
    const imageStateAtom = Atom.make(
      makeReadyState({ runs: [run1, run2Running], messages: baseMessages }),
    );
    const imageAtoms = createQuietRoutineAtoms({
      threadShellAtom: () => imageShellAtom,
      threadStateAtom: () => imageStateAtom,
    });
    const stopImage = registry.subscribe(imageAtoms.viewAtom(ref), () => undefined);
    expect(
      quietRoutineShell(visitedCompletedShell, registry.get(imageAtoms.viewAtom(ref))),
    ).toBeNull();
    registry.set(
      imageStateAtom,
      makeReadyState({
        runs: [run1, run2Done],
        messages: baseMessages,
        extraItems: [
          {
            id: "img-r2-2",
            threadId,
            runId: run2Done.id,
            nodeId: NodeId.make("node-2"),
            type: "dynamic_tool",
            toolName: "view_image",
            input: {},
            viewedImagePath: "/tmp/r2-mobile.png",
            status: "completed",
          } as unknown as OrchestrationV2TurnItem,
        ],
      }),
    );
    const shownImage = quietRoutineShell(
      visitedCompletedShell,
      registry.get(imageAtoms.viewAtom(ref)),
    )!;
    expect(resolveBotDot(shownImage)).toBe("unread");
    stopImage();

    // 3. Same race with earlier real unread result (run-1 unseen) -> preserves unread dot.
    const unreadCompletedShell = makeBotShell({
      runId: run2Done.id,
      status: "completed",
      requestedAt: iso(4),
      completedAt: iso(5),
      lastVisitedAt: iso(1),
      latestRunQuiet: true,
    });
    const unreadShellAtom = Atom.make<EnvironmentThreadShell | null>(unreadCompletedShell);
    const unreadStateAtom = Atom.make(
      makeReadyState({ runs: [run1, run2Running], messages: baseMessages }),
    );
    const unreadAtoms = createQuietRoutineAtoms({
      threadShellAtom: () => unreadShellAtom,
      threadStateAtom: () => unreadStateAtom,
    });
    const stopUnread = registry.subscribe(unreadAtoms.viewAtom(ref), () => undefined);
    expect(
      quietRoutineShell(unreadCompletedShell, registry.get(unreadAtoms.viewAtom(ref))),
    ).toBeNull();
    registry.set(
      unreadStateAtom,
      makeReadyState({ runs: [run1, run2Done], messages: baseMessages }),
    );
    expect(
      resolveBotDot(
        quietRoutineShell(unreadCompletedShell, registry.get(unreadAtoms.viewAtom(ref)))!,
      ),
    ).toBe("unread");
    stopUnread();

    // 4. Same race with earlier unread failure (run-1 failed) -> preserves failed dot.
    const failedRun1 = makeRun(1, "failed");
    const failedShellAtom = Atom.make<EnvironmentThreadShell | null>(unreadCompletedShell);
    const failedStateAtom = Atom.make(
      makeReadyState({
        runs: [failedRun1, run2Running],
        messages: [baseMessages[0]!, baseMessages[2]!],
      }),
    );
    const failedAtoms = createQuietRoutineAtoms({
      threadShellAtom: () => failedShellAtom,
      threadStateAtom: () => failedStateAtom,
    });
    const stopFailedRace = registry.subscribe(failedAtoms.viewAtom(ref), () => undefined);
    expect(
      quietRoutineShell(unreadCompletedShell, registry.get(failedAtoms.viewAtom(ref))),
    ).toBeNull();
    registry.set(
      failedStateAtom,
      makeReadyState({
        runs: [failedRun1, run2Done],
        messages: [baseMessages[0]!, baseMessages[2]!],
      }),
    );
    expect(
      resolveBotDot(
        quietRoutineShell(unreadCompletedShell, registry.get(failedAtoms.viewAtom(ref)))!,
      ),
    ).toBe("failed");
    stopFailedRace();
  });
});
