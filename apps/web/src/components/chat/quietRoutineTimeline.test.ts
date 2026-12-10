// Fork: quiet routine folds in the open thread; see FORK.md.
import { isQuietRoutineEmptyReply } from "@t3tools/client-runtime/state/quiet-routine";
import { MessageId, RunId, ScheduledTaskId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import {
  deriveMessagesTimelineRowsWithState,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";
import { stableQuietRoutineRunIds } from "./quietRoutineTimeline";

const TAG = "[[cicha-rutyna]]";
const EMPTY = "[[nic-nowego]]";

let clock = Date.parse("2026-12-10T08:00:00.000Z");
function at(): string {
  clock += 60_000;
  return new Date(clock).toISOString();
}

function entry(
  id: string,
  message: Omit<ChatMessage, "id" | "createdAt" | "updatedAt" | "streaming"> & {
    streaming?: boolean;
  },
): TimelineEntry {
  const createdAt = at();
  return {
    id,
    kind: "message",
    createdAt,
    message: {
      streaming: false,
      ...message,
      id: MessageId.make(id),
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function routine(n: number, reply: string, quiet = true): TimelineEntry[] {
  const runId = RunId.make(`run:${n}`);
  return [
    entry(`scheduled-task-message:${n}`, {
      role: "user",
      text: quiet ? `Sprawdź pocztę. ${TAG}` : "Sprawdź pocztę.",
      runId,
      scheduledTaskId: ScheduledTaskId.make("task:mail"),
    }),
    entry(`reply:${n}`, { role: "assistant", text: reply, runId }),
  ];
}

function userTurn(n: number, reply: string): TimelineEntry[] {
  const runId = RunId.make(`run:${n}`);
  return [
    entry(`user:${n}`, { role: "user", text: "Cześć", runId }),
    entry(`reply:${n}`, { role: "assistant", text: reply, runId }),
  ];
}

// Stands in for the classifier, which client-runtime tests: runs replying with the marker alone.
function emptyRunIds(entries: ReadonlyArray<TimelineEntry>): ReadonlySet<RunId> {
  return new Set(
    entries.flatMap((candidate) =>
      candidate.kind === "message" &&
      candidate.message.role === "assistant" &&
      candidate.message.runId &&
      isQuietRoutineEmptyReply(candidate.message.text)
        ? [candidate.message.runId]
        : [],
    ),
  );
}

function rows(
  timelineEntries: TimelineEntry[],
  extra: {
    expandedRunIds?: ReadonlySet<RunId>;
    runningRunId?: RunId | null;
    quietRoutineRunIds?: ReadonlySet<RunId>;
  } = {},
): MessagesTimelineRow[] {
  return deriveMessagesTimelineRowsWithState({
    timelineEntries,
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    quietRoutineRunIds: emptyRunIds(timelineEntries),
    ...extra,
  }).rows;
}

const describeRow = (row: MessagesTimelineRow) =>
  row.kind === "turn-fold"
    ? `fold:${row.runId}:${row.label}:${row.expanded}`
    : row.kind === "message"
      ? `message:${row.message.id}`
      : row.kind;

describe("quiet routine folds", () => {
  it("folds neighbouring empty quiet runs into one row between visible turns", () => {
    const shown = rows([
      ...userTurn(1, "Odpowiedź"),
      ...routine(2, EMPTY),
      ...routine(3, ` \`${EMPTY}\` `),
      ...routine(4, EMPTY),
      ...userTurn(5, "Druga"),
    ]).filter((row) => row.kind === "turn-fold" || row.kind === "message");
    expect(shown.map(describeRow)).toEqual([
      "message:user:1",
      "message:reply:1",
      "fold:run:2:3 quiet routine runs: nothing new:false",
      "message:user:5",
      "message:reply:5",
    ]);
  });

  it("keeps a single quiet run as its own row and expands it in place", () => {
    const entries = [...routine(1, EMPTY), ...userTurn(2, "Odpowiedź")];
    expect(rows(entries).map(describeRow)).toContain(
      "fold:run:1:Quiet routine run: nothing new:false",
    );
    const expanded = rows(entries, { expandedRunIds: new Set([RunId.make("run:1")]) })
      .filter((row) => row.kind === "turn-fold" || row.kind === "message")
      .map(describeRow);
    expect(expanded.slice(0, 3)).toEqual([
      "fold:run:1:Quiet routine run: nothing new:true",
      "message:scheduled-task-message:1",
      "message:reply:1",
    ]);
  });

  it("shows routine runs that said something, are untagged or still answer", () => {
    const entries = [
      ...routine(1, `${EMPTY} ale jednak jest mail`),
      ...routine(2, EMPTY, false),
      ...routine(3, EMPTY),
    ];
    const shown = rows(entries, { runningRunId: RunId.make("run:3") });
    expect(shown.some((row) => row.kind === "turn-fold")).toBe(false);
  });

  it("splits folds around a visible routine run", () => {
    const folds = rows([...routine(1, EMPTY), ...routine(2, "Nowy mail"), ...routine(3, EMPTY)])
      .filter((row) => row.kind === "turn-fold")
      .map(describeRow);
    expect(folds).toEqual([
      "fold:run:1:Quiet routine run: nothing new:false",
      "fold:run:3:Quiet routine run: nothing new:false",
    ]);
  });

  // C2-1: the classifier decides which runs fold; the timeline folds those and nothing else.
  it("folds only the runs the classifier lists", () => {
    const entries = [...routine(1, EMPTY), ...routine(2, EMPTY)];
    const shown = rows(entries, { quietRoutineRunIds: new Set([RunId.make("run:2")]) })
      .filter((row) => row.kind === "turn-fold" || row.kind === "message")
      .map(describeRow);
    expect(shown).toEqual([
      "message:scheduled-task-message:1",
      "message:reply:1",
      "fold:run:2:Quiet routine run: nothing new:false",
    ]);
    expect(
      rows(entries, { quietRoutineRunIds: new Set() }).some((row) => row.kind === "turn-fold"),
    ).toBe(false);
  });

  // C1-9: entries sharing one timestamp keep their order around the fold.
  it("keeps the fold where its run was when the rows share a timestamp", () => {
    const same = "2026-12-10T09:00:00.000Z";
    const entries = [...userTurn(1, "Przed"), ...routine(2, EMPTY), ...userTurn(3, "Po")].map(
      (candidate) =>
        candidate.kind === "message"
          ? {
              ...candidate,
              createdAt: same,
              message: { ...candidate.message, createdAt: same, updatedAt: same },
            }
          : candidate,
    );
    const shown = rows(entries)
      .filter((row) => row.kind === "turn-fold" || row.kind === "message")
      .map(describeRow);
    expect(shown).toEqual([
      "message:user:1",
      "message:reply:1",
      "fold:run:2:Quiet routine run: nothing new:false",
      "message:user:3",
      "message:reply:3",
    ]);
  });

  it("takes the runs from the classifier and keeps the set while it stays the same", () => {
    const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 11, 10, 8, minute));
    const runOf = (n: number, status: string) => ({
      id: RunId.make(`run:${n}`),
      ordinal: n,
      userMessageId: MessageId.make(`prompt:${n}`),
      rootNodeId: `node:${n}`,
      status,
      requestedAt: at(n),
    });
    const itemOf = (id: string, n: number, fields: Record<string, unknown>) => ({
      id,
      runId: RunId.make(`run:${n}`),
      nodeId: null,
      status: "completed",
      ...fields,
    });
    const prompt = (n: number) =>
      itemOf(`prompt:${n}`, n, {
        type: "user_message",
        messageId: MessageId.make(`prompt:${n}`),
        text: `Sprawdź pocztę. ${TAG}`,
        scheduledTaskId: ScheduledTaskId.make("task:mail"),
      });
    const answer = (n: number) =>
      itemOf(`reply:${n}`, n, {
        type: "assistant_message",
        messageId: MessageId.make(`reply:${n}`),
        text: EMPTY,
        streaming: false,
      });
    const projection = (extra: ReadonlyArray<Record<string, unknown>>) =>
      ({
        runs: [runOf(1, "completed"), runOf(2, "completed")],
        attempts: [],
        nodes: [],
        messages: [],
        turnItems: [prompt(1), answer(1), prompt(2), answer(2), ...extra],
      }) as unknown as Parameters<typeof stableQuietRoutineRunIds>[0];
    const notice = itemOf("notice", 2, { type: "system_notice", message: "Uwaga" });
    const first = stableQuietRoutineRunIds(projection([notice]), new Set());
    expect([...first]).toEqual([RunId.make("run:1")]);
    expect(stableQuietRoutineRunIds(projection([notice]), first)).toBe(first);
    expect(stableQuietRoutineRunIds(null, first).size).toBe(0);
  });
});
