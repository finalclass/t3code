import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { Bot } from "@t3tools/client-runtime/state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg, useGT, useMessages } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { AppText as Text } from "../../components/ui/AppText";
import { useQuietThreadShell } from "../../state/entities";
import { resolveThreadListV2RowStatus, threadHasUnseenCompletion } from "../threads/threadListV2";
import { useBots } from "./useBots";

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

/** Bots as one row of icons above the thread list. Nothing renders without bots. */
export function BotStrip(props: { readonly onOpen: (bot: Bot) => void }) {
  const gt = useGT();
  const bots = useBots();
  if (bots.length === 0) return null;
  return (
    <View className="bg-header">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityLabel={gt("Bots")}
        contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 8 }}
      >
        {bots.map((bot) => (
          <BotButton key={bot.key} bot={bot} onPress={() => props.onOpen(bot)} />
        ))}
      </ScrollView>
    </View>
  );
}

function BotButton({ bot, onPress }: { readonly bot: Bot; readonly onPress: () => void }) {
  const m = useMessages();
  const { project } = bot;
  // Only this bot's shell, so other threads' updates do not repaint its status.
  const thread = useQuietThreadShell(scopeThreadRef(project.environmentId, bot.threadId));
  const dot = thread === null ? null : resolveBotDot(thread);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dot ? `${project.title}, ${m(DOT_LABEL[dot])}` : project.title}
      className="w-[72px] items-center gap-1 rounded-xl px-1 py-2 active:bg-subtle"
      onPress={onPress}
    >
      <View>
        <ProjectFavicon
          environmentId={project.environmentId}
          faviconPath={project.faviconPath}
          projectIcon={project.projectIcon}
          projectTitle={project.title}
          size={28}
          workspaceRoot={project.workspaceRoot}
        />
        {dot ? (
          <View
            className={`absolute -top-0.5 -right-1 h-2.5 w-2.5 rounded-full ${DOT_CLASS_NAME[dot]}`}
          />
        ) : null}
      </View>
      <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
        {project.title}
      </Text>
    </Pressable>
  );
}
