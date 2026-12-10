import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { botThreadLookupAction, type Bot } from "@t3tools/client-runtime/state/bots";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { quietRoutineShell } from "@t3tools/client-runtime/state/quiet-routine";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { m } from "../../i18n/messages";
import { useClientSettings } from "../../hooks/useSettings";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { refreshArchivedThreadsForEnvironment } from "../../lib/archivedThreadsState";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { threadTitlesRead } from "../../state/orchestration";
import { quietRoutine, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useUiStateStore } from "../../uiStateStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebar } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { openAddBotDialog } from "./AddBotDialog";
import { finishBot, isAddBotError } from "./createBot";
import { useBots } from "./useBots";

const DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const DOT_LABEL = {
  attention: msg("needs you", { $context: "bot status, read after its name" }),
  failed: msg("failed", { $context: "bot status, read after its name" }),
  unread: msg("done", { $context: "bot status, read after its name" }),
  working: msg("working", { $context: "bot status, read after its name" }),
} as const;

const BUTTON_CLASS_NAME =
  "relative flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

/**
 * Bots as one row of icons above the thread list, ending in Add bot. With no bots it is Add bot
 * alone, the only way in without a keyboard; nothing renders until an environment is known.
 */
export function BotStrip() {
  const gt = useGT();
  const bots = useBots();
  const threads = useQuietThreadShells();
  const environments = useEnvironmentIdentities();
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  if (environments.length === 0) return null;

  const openThreadKey =
    routeTarget?.kind === "server"
      ? scopedThreadKey(resolveListedAncestorThreadRef(routeTarget.threadRef, threads))
      : null;
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const showEnvironment = environments.length > 1;

  return (
    <nav
      aria-label={gt("Bots")}
      className="mt-1 flex items-center gap-0.5 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {bots.map((bot) => {
        const environmentLabel = environmentLabelById.get(bot.project.environmentId) ?? null;
        return (
          <BotButton
            key={bot.key}
            bot={bot}
            openThreadKey={openThreadKey}
            label={
              showEnvironment && environmentLabel !== null
                ? gt("{bot} on {environment}", {
                    bot: bot.project.title,
                    environment: environmentLabel,
                  })
                : bot.project.title
            }
          />
        );
      })}
      <SharedTooltipTrigger
        label={gt("Add bot")}
        side="bottom"
        render={
          <button
            type="button"
            aria-label={gt("Add bot")}
            onClick={openAddBotDialog}
            className={cn(
              BUTTON_CLASS_NAME,
              "text-sidebar-muted-foreground hover:text-sidebar-foreground",
            )}
          />
        }
      >
        <PlusIcon className="size-4" />
      </SharedTooltipTrigger>
    </nav>
  );
}

async function startBot(bot: Bot): Promise<boolean> {
  try {
    await finishBot({
      environmentId: bot.project.environmentId,
      projectId: bot.project.id,
      name: bot.project.title,
      icon: null,
    });
    return true;
  } catch (cause) {
    toastManager.add({
      type: "error",
      title: m(msg("Couldn't start the bot")),
      description: isAddBotError(cause)
        ? cause.message
        : (thrownErrorMessage(cause, m) ?? m(msg("An error occurred."))),
    });
    return false;
  }
}

function BotButton({
  bot,
  label,
  openThreadKey,
}: {
  readonly bot: Bot;
  readonly label: string;
  readonly openThreadKey: string | null;
}) {
  const messages = useMessages();
  const router = useRouter();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const { isMobile, setOpenMobile } = useSidebar();
  const threadRef = scopeThreadRef(bot.project.environmentId, bot.threadId);
  const threadKey = scopedThreadKey(threadRef);
  // Only this bot's shell, so other threads' updates do not repaint its status.
  const thread = useQuietThreadShell(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[threadKey]);
  const readThreadTitles = useAtomCommand(threadTitlesRead);
  const unarchiveThread = useAtomCommand(threadEnvironment.unarchive, { reportFailure: false });
  const [starting, setStarting] = useState(false);
  const isOpen = threadKey === openThreadKey;
  // Fork: a quiet routine run shows as the run before it; while it is being told, the dot holds.
  const routine = useAtomValue(quietRoutine.viewAtom(threadRef));
  const shown = thread === null ? null : quietRoutineShell(thread, routine);
  const resolvedDot =
    shown === null
      ? null
      : resolveSidebarFolderDot([
          {
            ...shown,
            lastVisitedAt: resolveThreadLastVisitedAt(shown.lastVisitedAt, localLastVisitedAt),
          },
        ]);
  const [heldDot, setHeldDot] = useState(resolvedDot);
  const holding = thread !== null && shown === null;
  if (!holding && heldDot !== resolvedDot) setHeldDot(resolvedDot);
  const dot = holding ? heldDot : resolvedDot;

  const openThread = () =>
    router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  const openBot = async () => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) clearSelection();
    if (isMobile) setOpenMobile(false);
    if (thread !== null && thread.archivedAt === null) {
      await openThread();
      return;
    }
    // No live shell: settled below the snapshot's cut, archived, or setup stopped before the thread.
    setStarting(true);
    const titles = await readThreadTitles({
      environmentId: bot.project.environmentId,
      input: { threadIds: [bot.threadId] },
    });
    const action = botThreadLookupAction(
      bot.threadId,
      titles._tag === "Success" ? titles.value : null,
    );
    if (action === "error") {
      setStarting(false);
      toastManager.add({ type: "error", title: m(msg("Couldn't open the bot")) });
      return;
    }
    if (action === "open") {
      // The thread route shows no archived thread. One settled below the cut is refused as not
      // archived, and opens as it is.
      const unarchived = await unarchiveThread({
        environmentId: bot.project.environmentId,
        input: { threadId: bot.threadId },
      });
      if (unarchived._tag === "Success") {
        refreshArchivedThreadsForEnvironment(bot.project.environmentId);
      }
    }
    const ready = action === "open" || (await startBot(bot));
    setStarting(false);
    if (ready) await openThread();
  };
  const openBotSettings = () => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({
      to: "/projects/$projectKey",
      params: { projectKey: deriveLogicalProjectKeyFromSettings(bot.project, groupingSettings) },
    });
  };

  return (
    <SharedTooltipTrigger
      label={label}
      side="bottom"
      render={
        <button
          type="button"
          data-testid="sidebar-bot"
          disabled={starting}
          aria-current={isOpen ? "page" : undefined}
          aria-label={dot ? `${label}, ${messages(DOT_LABEL[dot])}` : label}
          onClick={() => void openBot()}
          onContextMenu={(event) => {
            event.preventDefault();
            openBotSettings();
          }}
          className={cn(
            BUTTON_CLASS_NAME,
            isOpen &&
              "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70",
          )}
        />
      }
    >
      <ProjectFavicon project={bot.project} className="size-4" />
      {dot ? (
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full ring-2 ring-sidebar",
            DOT_CLASS_NAME[dot],
          )}
        />
      ) : null}
    </SharedTooltipTrigger>
  );
}
