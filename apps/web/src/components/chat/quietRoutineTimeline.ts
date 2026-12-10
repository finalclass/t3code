// Fork: a bot's quiet routine runs that found nothing fold into one row of the open thread; see
// FORK.md. Neighbouring runs share the row; it expands like a turn fold, through `expandedRunIds`.
import type { RunId } from "@t3tools/contracts";
import {
  foldQuietRoutineEntries,
  placeQuietRoutineFolds,
} from "@t3tools/client-runtime/state/quiet-routine";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

interface QuietRoutineRowsInput {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly expandedRunIds?: ReadonlySet<RunId>;
  readonly runningRunId?: RunId | null;
}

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

/** Builds the rows with collapsed quiet routine runs left out, then places one row per fold. */
export function deriveQuietRoutineTimelineRows<Input extends QuietRoutineRowsInput>(
  input: Input,
  deriveRows: (input: Input) => MessagesTimelineRow[],
  resolve: MessageResolver,
): MessagesTimelineRow[] {
  const { entries, folds } = foldQuietRoutineEntries(input.timelineEntries, {
    runIdOf: entryRunId,
    messageOf: (entry) => (entry.kind === "message" ? entry.message : null),
    activeRunId: input.runningRunId ?? null,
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
