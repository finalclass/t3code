import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { botThreadLookupAction, type Bot } from "@t3tools/client-runtime/state/bots";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useLayoutEffect, useRef } from "react";
import { Pressable, ScrollView, View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveThreadListV2RowStatus, threadHasUnseenCompletion } from "../threads/threadListV2";
import { AddBotButton } from "./AddBotSheet";
import { BotIcon } from "./BotIcon";
import { startBot } from "./createBot";
import { useBots } from "./useBots";

const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

const DOT_CLASS_NAME = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  unread: "bg-adaptive-emerald-700-300",
  working: "bg-adaptive-sky-600-400",
} as const;

const DOT_LABEL = {
  attention: msg("needs you", { $context: "bot status, read after its name" }),
  failed: msg("failed", { $context: "bot status, read after its name" }),
  unread: msg("done", { $context: "bot status, read after its name" }),
  working: msg("working", { $context: "bot status, read after its name" }),
} as const;

function resolveBotDot(thread: EnvironmentThreadShell): keyof typeof DOT_CLASS_NAME | null {
  switch (resolveThreadListV2RowStatus(thread)) {
    case "approval":
    case "input":
    case "request":
    case "limited":
      return "attention";
    case "failed":
      return "failed";
    case "working":
      return "working";
    case "ready":
      return threadHasUnseenCompletion(thread) ? "unread" : null;
    case "waiting":
      return null;
  }
}

/**
 * Bots as one row of icons above the thread list, ending in "+" to add one. Without a paired
 * server there is nowhere to add a bot, so nothing renders.
 */
export function BotStrip(props: { readonly onOpen: (bot: Bot) => void }) {
  const gt = useGT();
  const bots = useBots();
  const { environments } = useEnvironments();
  const lastTap = useRef(0);
  // A bot can open only after a read, so the answer to an earlier tap must not win over a later one.
  const startTap = () => {
    const tap = ++lastTap.current;
    return () => tap === lastTap.current;
  };
  if (bots.length === 0 && environments.length === 0) return null;
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  return (
    <View className="bg-header">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityLabel={gt("Bots")}
        contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 4 }}
      >
        {bots.map((bot) => (
          <BotButton
            key={bot.key}
            bot={bot}
            environmentLabel={
              environments.length > 1
                ? (environmentLabelById.get(bot.project.environmentId) ?? null)
                : null
            }
            startTap={startTap}
            onOpen={() => props.onOpen(bot)}
          />
        ))}
        <AddBotButton variant="icon" />
      </ScrollView>
    </View>
  );
}

function BotButton({
  bot,
  environmentLabel,
  startTap,
  onOpen,
}: {
  readonly bot: Bot;
  /** Set when several servers are paired, where bots can share a name. */
  readonly environmentLabel: string | null;
  /** Returns whether this tap is still the strip's latest. */
  readonly startTap: () => () => boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const readThreadTitles = useAtomCommand(threadTitlesRead, { reportFailure: false });
  const { project } = bot;
  // Only this bot's shell, so other threads' updates do not repaint its status.
  const thread = useQuietThreadShell(scopeThreadRef(project.environmentId, bot.threadId));
  const dot = thread === null ? null : resolveBotDot(thread);
  const label =
    environmentLabel === null
      ? project.title
      : gt("{bot} on {environment}", { bot: project.title, environment: environmentLabel });

  const hides = useRef(0);
  // A second tap while the setup runs would start the bot's thread twice.
  const starting = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops a pending server read when the button unmounts or another tab hides it, which does not blur Home
  useLayoutEffect(
    () => () => {
      hides.current += 1;
    },
    [],
  );

  const openBot = async () => {
    const isLatestTap = startTap();
    if (thread !== null) {
      onOpen();
      return;
    }
    // No live shell: settled below the snapshot's cut, archived, deleted, or setup stopped before
    // the thread. The thread route turns a thread that can't load into a draft in another project.
    const hidesAtTap = hides.current;
    let leftHome = false;
    const stopListening = navigation.addListener("blur", () => {
      leftHome = true;
    });
    const titles = await readThreadTitles({
      environmentId: project.environmentId,
      input: { threadIds: [bot.threadId] },
    });
    stopListening();
    if (!isLatestTap() || hides.current !== hidesAtTap || leftHome || !navigation.isFocused()) {
      return;
    }
    switch (botThreadLookupAction(bot.threadId, titles._tag === "Success" ? titles.value : null)) {
      case "open":
        onOpen();
        return;
      case "finish":
        // As the web client's strip does: write what is missing and start the thread.
        if (starting.current) return;
        starting.current = true;
        const failure = await startBot(project);
        starting.current = false;
        if (failure !== null) {
          Dialog.alert(gt("Couldn't start the bot"), failure);
          return;
        }
        if (isLatestTap() && hides.current === hidesAtTap && navigation.isFocused()) onOpen();
        return;
      case "error":
        Dialog.alert(
          gt("Couldn't open the bot"),
          gt("Check the connection to its server and try again."),
        );
    }
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dot ? `${label}, ${m(DOT_LABEL[dot])}` : label}
      className="h-[44px] w-[44px] items-center justify-center rounded-xl active:bg-subtle"
      onPress={() => void openBot()}
    >
      <View>
        <BotIcon project={project} size={28} />
        {dot ? (
          <View
            className={`absolute -top-0.5 -right-1 h-2.5 w-2.5 rounded-full ${DOT_CLASS_NAME[dot]}`}
          />
        ) : null}
      </View>
    </Pressable>
  );
}
