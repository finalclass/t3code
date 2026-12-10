// Fork: quiet routine folds in the open thread; see FORK.md.
import { MessageId, RunId, ScheduledTaskId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import {
  deriveMessagesTimelineRowsWithState,
  type MessagesTimelineRow,
} from "./MessagesTimeline.logic";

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

function rows(
  timelineEntries: TimelineEntry[],
  extra: { expandedRunIds?: ReadonlySet<RunId>; runningRunId?: RunId | null } = {},
): MessagesTimelineRow[] {
  return deriveMessagesTimelineRowsWithState({
    timelineEntries,
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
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
});
