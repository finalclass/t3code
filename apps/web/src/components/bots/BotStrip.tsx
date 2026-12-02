import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { Bot } from "@t3tools/client-runtime/state/bots";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { resolveListedAncestorThreadRef } from "@t3tools/client-runtime/state/threads";
import { useRouter } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useClientSettings } from "../../hooks/useSettings";
import { useShownThreadRouteTarget } from "../../hooks/useShownThreadRouteTarget";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentIdentities } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useThreadSelectionStore } from "../../threadSelectionStore";
import { useUiStateStore } from "../../uiStateStore";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveSidebarFolderDot, resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useSidebar } from "../ui/sidebar";
import { openAddBotDialog } from "./AddBotDialog";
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

/** Bots as one row of icons above the thread list; renders nothing until a bot exists. */
export function BotStrip() {
  const gt = useGT();
  const messages = useMessages();
  const router = useRouter();
  const bots = useBots();
  const threads = useQuietThreadShells();
  const environments = useEnvironmentIdentities();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const clearSelection = useThreadSelectionStore((state) => state.clearSelection);
  const { handleNewThread } = useHandleNewThread();
  const { isMobile, setOpenMobile } = useSidebar();
  const routeTarget = useShownThreadRouteTarget().shownTarget;
  if (bots.length === 0) return null;

  const openThreadKey =
    routeTarget?.kind === "server"
      ? scopedThreadKey(resolveListedAncestorThreadRef(routeTarget.threadRef, threads))
      : null;
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const showEnvironment = environments.length > 1;

  const openBot = (bot: Bot) => {
    if (useThreadSelectionStore.getState().selectedThreadKeys.size > 0) clearSelection();
    if (isMobile) setOpenMobile(false);
    if (bot.thread === null) {
      void handleNewThread(scopeProjectRef(bot.project.environmentId, bot.project.id));
      return;
    }
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(bot.thread.environmentId, bot.thread.id)),
    });
  };
  const openBotSettings = (bot: Bot) => {
    if (isMobile) setOpenMobile(false);
    void router.navigate({
      to: "/projects/$projectKey",
      params: { projectKey: deriveLogicalProjectKeyFromSettings(bot.project, groupingSettings) },
    });
  };

  return (
    <nav
      aria-label={gt("Bots")}
      className="mt-1 flex items-center gap-0.5 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {bots.map((bot) => {
        const thread = bot.thread;
        const threadKey =
          thread === null ? null : scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        const isOpen = threadKey !== null && threadKey === openThreadKey;
        const dot =
          thread === null || threadKey === null
            ? null
            : resolveSidebarFolderDot([
                {
                  ...thread,
                  lastVisitedAt: resolveThreadLastVisitedAt(
                    thread.lastVisitedAt,
                    localLastVisitedAtById[threadKey],
                  ),
                },
              ]);
        const environmentLabel = environmentLabelById.get(bot.project.environmentId) ?? null;
        const label =
          showEnvironment && environmentLabel !== null
            ? gt("{bot} on {environment}", {
                bot: bot.project.title,
                environment: environmentLabel,
              })
            : bot.project.title;
        return (
          <SharedTooltipTrigger
            key={bot.key}
            label={label}
            side="bottom"
            render={
              <button
                type="button"
                data-testid="sidebar-bot"
                aria-current={isOpen ? "page" : undefined}
                aria-label={dot ? `${label}, ${messages(DOT_LABEL[dot])}` : label}
                onClick={() => openBot(bot)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openBotSettings(bot);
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
