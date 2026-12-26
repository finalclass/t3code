import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import {
  resolveThreadListRowStatus,
  threadHasUnseenCompletion,
} from "@t3tools/client-runtime/state/thread-list";

export type BotDotKind = "attention" | "failed" | "unread" | "working";

/** Status dot on a bot strip icon, matching the sidebar's folder dot priority. */
export function resolveBotDot(thread: EnvironmentThreadShell): BotDotKind | null {
  switch (resolveThreadListRowStatus(thread)) {
    case "approval":
    case "input":
    case "action":
    case "request":
    case "limited":
      return "attention";
    case "failed":
      return "failed";
    case "preparing":
    case "working":
      return "working";
    case "ready":
      return threadHasUnseenCompletion(thread) ? "unread" : null;
    case "waiting":
    case "connecting":
    case "reconnecting":
    case "offline":
      return null;
  }
}
