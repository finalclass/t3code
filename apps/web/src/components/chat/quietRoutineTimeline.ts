// Fork: a bot's quiet routine runs that found nothing fold into one row of the open thread; see
// FORK.md. Neighbouring runs share the row; it expands like a turn fold, through `expandedRunIds`.
import type { RunId } from "@t3tools/contracts";
import {
  foldQuietRoutineEntries,
  placeQuietRoutineFolds,
} from "@t3tools/client-runtime/state/quiet-routine";
import { msg } from "gt-react";
import { useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

interface QuietRoutineRowsInput {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly expandedRunIds?: ReadonlySet<RunId>;
  readonly runningRunId?: RunId | null;
  readonly quietRoutineCompletedRunIds?: ReadonlySet<RunId>;
}

const NO_RUN_IDS: ReadonlySet<RunId> = new Set();

function entryRunId(entry: TimelineEntry): RunId | null {
  switch (entry.kind) {
    case "message":
      return entry.message.runId;
    case "proposed-plan":
      return entry.proposedPlan.runId;
    case "work":
      return entry.entry.runId ?? null;
    case "event":
      return entry.projectedItem.item.runId ?? null;
    default:
      return entry.runId;
  }
}

/**
 * Builds the rows with collapsed quiet routine runs left out but for each fold's anchor, then puts
 * one row per fold at its anchor's row. Only runs in `quietRoutineCompletedRunIds` fold.
 */
export function deriveQuietRoutineTimelineRows<Input extends QuietRoutineRowsInput>(
  input: Input,
  deriveRows: (input: Input) => MessagesTimelineRow[],
  resolve: MessageResolver,
): MessagesTimelineRow[] {
  const { entries, folds } = foldQuietRoutineEntries(input.timelineEntries, {
    idOf: (entry) => entry.id,
    runIdOf: entryRunId,
    messageOf: (entry) => (entry.kind === "message" ? entry.message : null),
    activeRunId: input.runningRunId ?? null,
    completedRunIds: input.quietRoutineCompletedRunIds ?? NO_RUN_IDS,
    expandedRunIds: input.expandedRunIds,
  });
  if (folds.length === 0) return deriveRows(input);
  return placeQuietRoutineFolds(
    deriveRows({ ...input, timelineEntries: entries }),
    folds,
    (fold): MessagesTimelineRow => ({
      kind: "turn-fold",
      id: `turn-fold:quiet:${fold.runId}`,
      createdAt: fold.latestAt,
      runId: fold.runId,
      label: resolve(
        msg(
          "{count, plural, one {Quiet routine run: nothing new} other {{count} quiet routine runs: nothing new}}",
          { count: fold.runIds.size },
        ),
      ),
      expanded: fold.expanded,
    }),
  );
}

interface RunWithStatus {
  readonly id: RunId;
  readonly status?: string;
}

/** The runs that completed, as `previous` when the set is the same, so rows derive again only on change. */
export function quietRoutineCompletedRunIds(
  runs: ReadonlyArray<RunWithStatus>,
  previous: ReadonlySet<RunId>,
): ReadonlySet<RunId> {
  const ids = new Set<RunId>();
  for (const run of runs) if (run.status === "completed") ids.add(run.id);
  if (ids.size !== previous.size) return ids.size === 0 ? NO_RUN_IDS : ids;
  for (const id of ids) if (!previous.has(id)) return ids;
  return previous;
}

/** The thread's completed runs from its projection's runs; only these quiet runs fold. */
export function useQuietRoutineCompletedRunIds(
  runs: ReadonlyArray<RunWithStatus>,
): ReadonlySet<RunId> {
  const [state, setState] = useState<{
    readonly source: ReadonlyArray<RunWithStatus> | null;
    readonly value: ReadonlySet<RunId>;
  }>({ source: null, value: NO_RUN_IDS });
  if (state.source === runs) return state.value;
  const value = quietRoutineCompletedRunIds(runs, state.value);
  setState({ source: runs, value });
  return value;
}
