// Fork: quiet routine folds in the open thread; see FORK.md.
import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { presentQuietRoutineFeed } from "./quietRoutineFeed";
import { deriveThreadFeedPresentation, type ThreadFeedEntry } from "./threadActivity";

const TAG = "[[cicha-rutyna]]";
const EMPTY = "[[nic-nowego]]";

let minute = 0;
function message(
  id: string,
  role: "user" | "assistant",
  text: string,
  runId: RunId,
  scheduled: boolean,
): ThreadFeedEntry {
  const createdAt = new Date(Date.UTC(2026, 11, 10, 8, (minute += 1))).toISOString();
  return {
    type: "message",
    id,
    createdAt,
    message: {
      id: MessageId.make(id),
      role,
      text,
      attachments: [],
      runId,
      streaming: false,
      ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("task:mail") } : {}),
      visibility: "local",
      sourceThreadId: ThreadId.make("bot-project"),
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function routine(n: number, reply: string): ThreadFeedEntry[] {
  const runId = RunId.make(`run:${n}`);
  return [
    message(`scheduled-task-message:${n}`, "user", `Sprawdź pocztę. ${TAG}`, runId, true),
    message(`reply:${n}`, "assistant", reply, runId, false),
  ];
}

function userTurn(n: number): ThreadFeedEntry[] {
  const runId = RunId.make(`run:${n}`);
  return [
    message(`user:${n}`, "user", "Cześć", runId, false),
    message(`reply:${n}`, "assistant", "Odpowiedź", runId, false),
  ];
}

function allRunIds(feed: ReadonlyArray<ThreadFeedEntry>): ReadonlySet<RunId> {
  return new Set(
    feed.flatMap((entry) =>
      entry.type === "message" && entry.message.runId ? [entry.message.runId] : [],
    ),
  );
}

function present(
  feed: ThreadFeedEntry[],
  expanded: ReadonlySet<RunId> = new Set(),
  completed: ReadonlySet<RunId> = allRunIds(feed),
) {
  return presentQuietRoutineFeed(feed, null, expanded, completed, (shown) =>
    deriveThreadFeedPresentation(shown, null, expanded),
  )
    .filter((entry) => entry.type === "message" || entry.type === "run-fold")
    .map((entry) =>
      entry.type === "run-fold" ? `fold:${entry.runId}:${entry.label}:${entry.expanded}` : entry.id,
    );
}

describe("presentQuietRoutineFeed", () => {
  it("folds neighbouring empty quiet runs into one row between visible turns", () => {
    expect(
      present([...userTurn(1), ...routine(2, EMPTY), ...routine(3, EMPTY), ...userTurn(4)]),
    ).toEqual([
      "user:1",
      "reply:1",
      "fold:run:2:2 quiet routine runs: nothing new:false",
      "user:4",
      "reply:4",
    ]);
  });

  it("expands a fold in place and leaves speaking runs alone", () => {
    const feed = [...routine(1, EMPTY), ...routine(2, "Nowy mail")];
    expect(present(feed, new Set([RunId.make("run:1")]))).toEqual([
      "fold:run:1:Quiet routine run: nothing new:true",
      "scheduled-task-message:1",
      "reply:1",
      "scheduled-task-message:2",
      "reply:2",
    ]);
  });

  // C1-2: a run whose completion the thread does not confirm stays as it is.
  it("folds only runs the thread shows as completed", () => {
    const feed = [...routine(1, EMPTY), ...routine(2, EMPTY)];
    expect(present(feed, new Set(), new Set([RunId.make("run:2")]))).toEqual([
      "scheduled-task-message:1",
      "reply:1",
      "fold:run:2:Quiet routine run: nothing new:false",
    ]);
    expect(present(feed, new Set(), new Set())).toEqual([
      "scheduled-task-message:1",
      "reply:1",
      "scheduled-task-message:2",
      "reply:2",
    ]);
  });

  // C1-1 and C1-3: another reply with words, or a steer, keeps the run in the feed.
  it("shows a run with a reply besides the marker or a steer", () => {
    const runId = RunId.make("run:1");
    const spoke = routine(1, EMPTY);
    spoke.splice(1, 0, message("reply:1:first", "assistant", "Sprawdzam.", runId, false));
    // The run's own fold may hide its first reply; no quiet fold may hide the run.
    expect(present(spoke).some((row) => /quiet routine/i.test(row))).toBe(false);
    const steered = routine(1, EMPTY);
    steered.splice(1, 0, message("steer:1", "user", "Sprawdź też spam.", runId, false));
    expect(present(steered).some((row) => /quiet routine/i.test(row))).toBe(false);
  });

  // C1-9: entries sharing one timestamp keep their order around the fold.
  it("keeps the fold where its run was when the entries share a timestamp", () => {
    const same = "2026-12-10T09:00:00.000Z";
    const feed = [...userTurn(1), ...routine(2, EMPTY), ...userTurn(3)].map((entry) =>
      entry.type === "message"
        ? {
            ...entry,
            createdAt: same,
            message: { ...entry.message, createdAt: same, updatedAt: same },
          }
        : entry,
    );
    expect(present(feed)).toEqual([
      "user:1",
      "reply:1",
      "fold:run:2:Quiet routine run: nothing new:false",
      "user:3",
      "reply:3",
    ]);
  });
});
