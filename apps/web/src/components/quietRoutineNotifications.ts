// Fork: completion notifications of a bot's quiet routine runs (FORK.md, "Quiet routine runs").
// A completion waits while its run is told; one the thread moves past is told on its own, by run.
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { QuietRoutineView } from "@t3tools/client-runtime/state/quiet-routine";

/**
 * How a completed run reaches the notification gate. A held completion is not settled yet, but
 * its time is still reported, so a first sighting records it as seen and the gate never tells it
 * again once the run is told.
 */
export function routineCompletion(input: {
  readonly completed: boolean;
  readonly monitorHolds: boolean;
  readonly routine: "show" | "hold" | "silence";
}): { readonly settled: boolean; readonly reportsCompletedAt: boolean } {
  const ended = input.completed && !input.monitorHolds;
  return { settled: ended && input.routine !== "hold", reportsCompletedAt: ended };
}

interface HeldCompletion<State> {
  readonly runId: RunId;
  /** When the completion was first held: its run's end is read until the same deadline (C2-4). */
  readonly heldSince: number;
  state: State;
  /** False for a completion first seen held, or while the thread was silenced: it never notifies. */
  readonly notifiable: boolean;
  /** True when the server marked the run `latestRunQuiet`; only a confirmed-visible end overrides it. */
  readonly nativeQuiet: boolean;
  watch: { readonly read: () => QuietRoutineView; readonly stop: () => void } | null;
}

/**
 * Completions held while their run is told, by thread and run. While the run is the thread's
 * latest, the gate tells it; once the thread moves on, the run's own end is watched here and a
 * visible run goes to `notify`, a quiet one is dropped. `notify` returns false to keep the
 * completion for `recheck`, as while the snapshot is stale.
 */
export function createDeferredRoutineCompletions<Key, State>(options: {
  readonly watch: (
    key: Key,
    runId: RunId,
    heldSince: number,
    onChange: () => void,
  ) => { readonly read: () => QuietRoutineView; readonly stop: () => void };
  readonly notify: (key: Key, state: State) => boolean;
}) {
  const held = new Map<Key, Map<RunId, HeldCompletion<State>>>();
  const forget = (key: Key, runId: RunId) => {
    const runs = held.get(key);
    const completion = runs?.get(runId);
    if (runs === undefined || completion === undefined) return;
    completion.watch?.stop();
    runs.delete(runId);
    if (runs.size === 0) held.delete(key);
  };
  const check = (key: Key, completion: HeldCompletion<State>) => {
    const view = completion.watch?.read();
    if (view === undefined || view.runId !== completion.runId) return;
    if (view.kind === "visible") {
      if (
        completion.notifiable &&
        !(completion.nativeQuiet && view.overridesNativeQuiet !== true) &&
        !options.notify(key, completion.state)
      ) {
        return;
      }
      forget(key, completion.runId);
    } else if (view.kind === "quiet" && view.settled) {
      forget(key, completion.runId);
    }
  };
  return {
    /** Takes a thread's latest observation: its run, whether its completion is held, and its state. */
    track(
      key: Key,
      latest: {
        readonly runId: RunId | null;
        readonly held: boolean;
        readonly state: State;
        readonly notifiable: boolean;
        readonly nativeQuiet?: boolean;
        readonly now: number;
      },
    ): void {
      if (latest.held && latest.runId !== null) {
        let runs = held.get(key);
        if (runs === undefined) {
          runs = new Map();
          held.set(key, runs);
        }
        const existing = runs.get(latest.runId);
        if (existing === undefined) {
          runs.set(latest.runId, {
            runId: latest.runId,
            heldSince: latest.now,
            state: latest.state,
            notifiable: latest.notifiable,
            nativeQuiet: latest.nativeQuiet === true,
            watch: null,
          });
        } else {
          existing.state = latest.state;
        }
      }
      for (const completion of held.get(key)?.values() ?? []) {
        if (completion.runId === latest.runId) {
          // The gate tells the latest run once it is no longer held.
          if (!latest.held) forget(key, completion.runId);
          continue;
        }
        if (completion.watch === null) {
          const runId = completion.runId;
          completion.watch = options.watch(key, runId, completion.heldSince, () => {
            const current = held.get(key)?.get(runId);
            if (current !== undefined) check(key, current);
          });
        }
        check(key, completion);
      }
    },
    /** Tells again the watched completions a stale snapshot kept back. */
    recheck(): void {
      for (const [key, runs] of held) {
        for (const completion of runs.values()) {
          if (completion.watch !== null) check(key, completion);
        }
      }
    },
    /** Forgets threads that left the snapshot. */
    retain(keys: ReadonlySet<Key>): void {
      for (const [key, runs] of held) {
        if (keys.has(key)) continue;
        for (const runId of runs.keys()) forget(key, runId);
      }
    },
    clear(): void {
      for (const [key, runs] of held) for (const runId of runs.keys()) forget(key, runId);
    },
  };
}
