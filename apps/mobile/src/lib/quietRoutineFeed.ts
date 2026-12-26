// Fork: a bot's quiet routine runs that found nothing fold into one row of the open thread; see
// FORK.md. Neighbouring runs share the row; it expands like a run fold, through `expandedRunIds`.
import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  foldQuietRoutineEntries,
  placeQuietRoutineFolds,
} from "@t3tools/client-runtime/state/quiet-routine";
import { msg, mSource, part, plural } from "gt-react-native";

import type { MessageResolver } from "../i18n/messages";
import {
  threadFeedRunIsUnsettled,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "@t3tools/client-runtime/work-log/thread-feed";

/**
 * Presents the feed with collapsed quiet routine runs left out but for each fold's anchor, then
 * puts one row per fold at its anchor's row. Only runs in `quietRunIds` (the classifier's empty runs) fold.
 */
export function presentQuietRoutineFeed(
  feed: ReadonlyArray<ThreadFeedEntry>,
  latestRun: ThreadFeedLatestRun | null,
  expandedRunIds: ReadonlySet<RunId>,
  quietRunIds: ReadonlySet<RunId>,
  present: (feed: ReadonlyArray<ThreadFeedEntry>) => ThreadFeedEntry[],
  resolve: MessageResolver = mSource,
): ThreadFeedEntry[] {
  const { entries, folds } = foldQuietRoutineEntries(feed, {
    idOf: (entry) => entry.id,
    runIdOf: (entry) => (entry.type === "message" ? entry.message.runId : entry.runId),
    messageOf: (entry) => (entry.type === "message" ? entry.message : null),
    activeRunId: threadFeedRunIsUnsettled(latestRun) ? latestRun.runId : null,
    quietRunIds,
    expandedRunIds,
  });
  if (folds.length === 0) return present(feed);
  return placeQuietRoutineFolds(present(entries), folds, (fold): ThreadFeedEntry => ({
    type: "run-fold",
    id: `run-fold:quiet:${fold.runId}`,
    createdAt: fold.latestAt,
    runId: fold.runId,
    label: resolve(
      msg`${plural({ count: fold.runIds.size }, { one: "Quiet routine run: nothing new", other: part`${{ count: fold.runIds.size }} quiet routine runs: nothing new` })}`,
    ),
    expanded: fold.expanded,
  }));
}
