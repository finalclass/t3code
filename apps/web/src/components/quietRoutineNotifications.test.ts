import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { QuietRoutineView } from "@t3tools/client-runtime/state/quiet-routine";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createThreadNotificationGate,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { createDeferredRoutineCompletions, routineCompletion } from "./quietRoutineNotifications";

const visible = { archived: false, quiet: false, snoozed: false };
const runA = "run-a" as RunId;
const runB = "run-b" as RunId;

function observation(input: {
  readonly routine: "show" | "hold" | "silence";
  readonly reportsHeld: boolean;
}): ThreadNotificationObservation {
  const { settled, reportsCompletedAt } = routineCompletion({
    completed: true,
    monitorHolds: false,
    routine: input.routine,
  });
  // `reportsHeld: false` is how a held completion reached the gate before C1-6.
  const reports = input.reportsHeld ? reportsCompletedAt : settled;
  return {
    attention: null,
    requestId: null,
    settled,
    completedAt: reports ? 1_000 : null,
    backgroundWake: false,
  };
}

describe("routineCompletion", () => {
  it("settles only a told, unmonitored completion, and reports its time while held", () => {
    expect(routineCompletion({ completed: true, monitorHolds: false, routine: "hold" })).toEqual({
      settled: false,
      reportsCompletedAt: true,
    });
    expect(routineCompletion({ completed: true, monitorHolds: false, routine: "show" })).toEqual({
      settled: true,
      reportsCompletedAt: true,
    });
    expect(routineCompletion({ completed: true, monitorHolds: true, routine: "show" })).toEqual({
      settled: false,
      reportsCompletedAt: false,
    });
    expect(routineCompletion({ completed: false, monitorHolds: false, routine: "show" })).toEqual({
      settled: false,
      reportsCompletedAt: false,
    });
  });

  it("does not notify a completion first seen held once it is told visible", () => {
    const told = (reportsHeld: boolean) => {
      const notify = vi.fn();
      const gate = createThreadNotificationGate<string>(notify);
      const held = observation({ routine: "hold", reportsHeld });
      gate.observe("thread", undefined, held, visible);
      gate.observe("thread", held, observation({ routine: "show", reportsHeld }), visible);
      return notify.mock.calls.length;
    };
    expect(told(true)).toBe(0);
    // Without the held time the gate took the told completion for a new one.
    expect(told(false)).toBe(1);
  });

  it("still notifies a completion held after the thread was already seen", () => {
    const notify = vi.fn();
    const gate = createThreadNotificationGate<string>(notify);
    const working: ThreadNotificationObservation = {
      attention: null,
      requestId: null,
      settled: false,
      completedAt: null,
      backgroundWake: false,
    };
    const held = observation({ routine: "hold", reportsHeld: true });
    gate.observe("thread", undefined, working, visible);
    gate.observe("thread", working, held, visible);
    expect(notify).not.toHaveBeenCalled();
    gate.observe("thread", held, observation({ routine: "show", reportsHeld: true }), visible);
    expect(notify.mock.calls).toEqual([["thread", "completion"]]);
  });
});

function deferredHarness() {
  const views = new Map<RunId, QuietRoutineView>();
  const listeners = new Map<RunId, () => void>();
  const stopped: RunId[] = [];
  const heldSince = new Map<RunId, number>();
  let ready = true;
  const notify = vi.fn((_key: string, _state: string) => ready);
  const deferred = createDeferredRoutineCompletions<string, string>({
    watch: (_key, runId, since, onChange) => {
      heldSince.set(runId, since);
      listeners.set(runId, onChange);
      return {
        read: () => views.get(runId) ?? { kind: "pending", runId },
        stop: () => {
          listeners.delete(runId);
          stopped.push(runId);
        },
      };
    },
    notify,
  });
  const tell = (runId: RunId, view: QuietRoutineView) => {
    views.set(runId, view);
    listeners.get(runId)?.();
  };
  const setReady = (value: boolean) => {
    ready = value;
  };
  return { deferred, notify, tell, listeners, stopped, heldSince, setReady };
}

const quiet = (runId: RunId, settled: boolean): QuietRoutineView => ({
  kind: "quiet",
  runId,
  settled,
  previousKnown: true,
  previousVisibleRun: null,
});

describe("createDeferredRoutineCompletions", () => {
  it("tells a held completion once its thread has moved on to another run", () => {
    const { deferred, notify, tell, listeners } = deferredHarness();
    deferred.track("thread", {
      runId: runA,
      held: true,
      state: "a-done",
      notifiable: true,
      now: 0,
    });
    expect(listeners.size).toBe(0);
    deferred.track("thread", {
      runId: runB,
      held: false,
      state: "b-running",
      notifiable: true,
      now: 0,
    });
    expect(listeners.has(runA)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    tell(runA, { kind: "visible", runId: runA });
    expect(notify.mock.calls).toEqual([["thread", "a-done"]]);
    tell(runA, { kind: "visible", runId: runA });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("drops a held completion told quiet", () => {
    const { deferred, notify, tell, stopped } = deferredHarness();
    deferred.track("thread", {
      runId: runA,
      held: true,
      state: "a-done",
      notifiable: true,
      now: 0,
    });
    deferred.track("thread", {
      runId: runB,
      held: false,
      state: "b-running",
      notifiable: true,
      now: 0,
    });
    tell(runA, quiet(runA, false));
    expect(stopped).toEqual([]);
    tell(runA, quiet(runA, true));
    expect(stopped).toEqual([runA]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("never tells a completion first seen held", () => {
    const { deferred, notify, tell } = deferredHarness();
    deferred.track("thread", {
      runId: runA,
      held: true,
      state: "a-done",
      notifiable: false,
      now: 0,
    });
    deferred.track("thread", {
      runId: runB,
      held: false,
      state: "b-running",
      notifiable: true,
      now: 0,
    });
    tell(runA, { kind: "visible", runId: runA });
    expect(notify).not.toHaveBeenCalled();
  });

  it("leaves the latest run to the gate once it is no longer held", () => {
    const { deferred, notify, listeners } = deferredHarness();
    deferred.track("thread", {
      runId: runA,
      held: true,
      state: "a-held",
      notifiable: true,
      now: 0,
    });
    deferred.track("thread", {
      runId: runA,
      held: false,
      state: "a-told",
      notifiable: true,
      now: 0,
    });
    deferred.track("thread", {
      runId: runB,
      held: false,
      state: "b-running",
      notifiable: true,
      now: 0,
    });
    expect(listeners.size).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });

  it("stops watching threads that left, and everything on clear", () => {
    const { deferred, stopped } = deferredHarness();
    deferred.track("one", { runId: runA, held: true, state: "a", notifiable: true, now: 0 });
    deferred.track("one", { runId: runB, held: false, state: "b", notifiable: true, now: 0 });
    deferred.track("two", { runId: runA, held: true, state: "a", notifiable: true, now: 0 });
    deferred.track("two", { runId: runB, held: false, state: "b", notifiable: true, now: 0 });
    deferred.retain(new Set(["two"]));
    expect(stopped).toEqual([runA]);
    deferred.clear();
    expect(stopped).toEqual([runA, runA]);
  });
  // C2-2: while the snapshot is stale the completion stays, and is told on the fresh one.
  it("keeps a completion the coordinator cannot tell yet and tells it on recheck", () => {
    const { deferred, notify, tell, setReady } = deferredHarness();
    deferred.track("thread", {
      runId: runA,
      held: true,
      state: "a-done",
      notifiable: true,
      now: 0,
    });
    deferred.track("thread", { runId: runB, held: false, state: "b", notifiable: true, now: 0 });
    setReady(false);
    tell(runA, { kind: "visible", runId: runA });
    expect(notify).toHaveBeenCalledTimes(1);
    setReady(true);
    deferred.recheck();
    expect(notify).toHaveBeenCalledTimes(2);
    deferred.recheck();
    expect(notify).toHaveBeenCalledTimes(2);
  });

  // C2-4: the run's end is read until the deadline counted from when it was first held.
  it("watches a run from when its completion was first held", () => {
    const { deferred, heldSince } = deferredHarness();
    deferred.track("thread", { runId: runA, held: true, state: "a", notifiable: true, now: 100 });
    deferred.track("thread", { runId: runA, held: true, state: "a", notifiable: true, now: 900 });
    deferred.track("thread", {
      runId: runB,
      held: false,
      state: "b",
      notifiable: true,
      now: 3_000,
    });
    expect(heldSince.get(runA)).toBe(100);
  });

  it("notifies a deferred native-quiet completion only when the projection proves it visible", () => {
    const confirmed = deferredHarness();
    confirmed.deferred.track("thread", {
      runId: runA,
      held: true,
      state: "a-image",
      notifiable: true,
      nativeQuiet: true,
      now: 0,
    });
    confirmed.deferred.track("thread", {
      runId: runB,
      held: false,
      state: "b-running",
      notifiable: true,
      now: 10,
    });
    confirmed.tell(runA, { kind: "visible", runId: runA, overridesNativeQuiet: true });
    expect(confirmed.notify.mock.calls).toEqual([["thread", "a-image"]]);

    const timedOut = deferredHarness();
    timedOut.deferred.track("thread", {
      runId: runA,
      held: true,
      state: "a-timeout",
      notifiable: true,
      nativeQuiet: true,
      now: 0,
    });
    timedOut.deferred.track("thread", {
      runId: runB,
      held: false,
      state: "b-running",
      notifiable: true,
      now: 10,
    });
    timedOut.tell(runA, { kind: "visible", runId: runA });
    expect(timedOut.notify).not.toHaveBeenCalled();
    expect(timedOut.stopped).toEqual([runA]);
  });
});
