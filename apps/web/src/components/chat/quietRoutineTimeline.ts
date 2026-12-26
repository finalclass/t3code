// Fork: a bot's quiet routine runs that found nothing fold into one row of the open thread; see
// FORK.md. Neighbouring runs share the row; it expands like a turn fold, through `expandedRunIds`.
import { useAtomValue } from "@effect/atom-react";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  foldQuietRoutineEntries,
  placeQuietRoutineFolds,
} from "@t3tools/client-runtime/state/quiet-routine";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { TimelineEntry } from "../../session-logic";
import { quietRoutine } from "../../state/threads";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

interface QuietRoutineRowsInput {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly expandedRunIds?: ReadonlySet<RunId>;
  readonly runningRunId?: RunId | null;
  readonly quietRoutineRunIds?: ReadonlySet<RunId> | undefined;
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
 * one row per fold at its anchor's row. Only runs in `quietRoutineRunIds` fold.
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
    quietRunIds: input.quietRoutineRunIds ?? NO_RUN_IDS,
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
        msg`${plural({ count: fold.runIds.size }, { one: "Quiet routine run: nothing new", other: part`${{ count: fold.runIds.size }} quiet routine runs: nothing new` })}`,
      ),
      expanded: fold.expanded,
    }),
  );
}

const NO_RUN_IDS_ATOM = Atom.make(NO_RUN_IDS).pipe(Atom.withLabel("quiet-routine-empty-runs:none"));

/**
 * The open thread's quiet runs that found nothing, by the same classifier as the dot and alerts.
 * Read from the full thread state, which holds the final text of entries loaded with older
 * history; the thread structure leaves that text out.
 */
export function useQuietRoutineRunIds(
  ref: ScopedThreadRef | null,
  atoms: Pick<typeof quietRoutine, "quietRunIdsAtom"> = quietRoutine,
): ReadonlySet<RunId> {
  return useAtomValue(ref === null ? NO_RUN_IDS_ATOM : atoms.quietRunIdsAtom(ref));
}
