import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { Bot } from "@t3tools/client-runtime/state/bots";
import { quietRoutineShell } from "@t3tools/client-runtime/state/quiet-routine";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import { type NavigationProp, useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";

import * as Dialog from "../../components/ui/Dialog";
import { useQuietThreadShell } from "../../state/entities";
import { quietRoutine } from "../../state/threads";
import { useEnvironments } from "../../state/environments";
import { resolveThreadListRowStatus, threadHasUnseenCompletion } from "../threads/threadList";
import { AddBotButton } from "./AddBotSheet";
import { BotIcon } from "./BotIcon";
import { choseOtherPage, shownPage } from "./botTapChoice";
import { confirmFinishBot, lookUpBotThread, startBot } from "./createBot";
import { useBots } from "./useBots";

const DOT_CLASS_NAME = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  unread: "bg-adaptive-emerald-700-300",
  working: "bg-adaptive-sky-600-400",
} as const;

const DOT_LABEL = {
  attention: msg({ context: "bot status, read after its name" })`needs you`,
  failed: msg({ context: "bot status, read after its name" })`failed`,
  unread: msg({ context: "bot status, read after its name" })`done`,
  working: msg({ context: "bot status, read after its name" })`working`,
} as const;

function resolveBotDot(thread: EnvironmentThreadShell): keyof typeof DOT_CLASS_NAME | null {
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

/**
 * Bots as one row of icons above the thread list, ending in "+" to add one. Without a paired
 * server there is nowhere to add a bot, so nothing renders.
 */
export function BotStrip(props: {
  readonly onOpen: (bot: Bot) => void;
  /** Set in the wide layout's list column, which stays on screen while a thread is open. */
  readonly sidebar?: boolean;
  /** The list row key of the thread open beside the sidebar, so its bot shows as selected. */
  readonly selectedThreadKey?: string | null;
  /** Whether the wide layout shows the column, which stays mounted while hidden. */
  readonly visible?: boolean;
}) {
  const gt = useGT();
  const bots = useBots();
  const { environments } = useEnvironments();
  const pending = useRef<PendingTap>({ tap: 0, stop: null });
  // A bot can open only after a read, so the answer to an earlier tap must not win over a later one.
  const startTap = (): StripTap => {
    dropPendingTap(pending.current);
    const tap = pending.current.tap;
    const isLatest = () => tap === pending.current.tap;
    return {
      isLatest,
      keepUntilDropped: (stop) => {
        if (isLatest()) pending.current.stop = stop;
        else stop();
      },
      drop: () => {
        if (isLatest()) dropPendingTap(pending.current);
      },
    };
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops a pending tap when the wide layout hides the column, which keeps the strip mounted
  useLayoutEffect(() => {
    if (props.visible === false) dropPendingTap(pending.current);
  }, [props.visible]);
  if (bots.length === 0 && environments.length === 0) return null;
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  return (
    <View className="bg-header">
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityLabel={gt`Bots`}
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
            environmentName={environmentLabelById.get(bot.project.environmentId) ?? null}
            startTap={startTap}
            sidebar={props.sidebar === true}
            selected={
              props.selectedThreadKey === scopedThreadKey(bot.project.environmentId, bot.threadId)
            }
            onOpen={() => props.onOpen(bot)}
          />
        ))}
        <AddBotButton />
      </ScrollView>
    </View>
  );
}

function BotButton({
  bot,
  environmentLabel,
  environmentName,
  startTap,
  sidebar,
  selected,
  onOpen,
}: {
  readonly bot: Bot;
  /** Set when several servers are paired, where bots can share a name. */
  readonly environmentLabel: string | null;
  /** The bot's environment, named in the confirm before finishing its setup. */
  readonly environmentName: string | null;
  readonly startTap: () => StripTap;
  readonly sidebar: boolean;
  readonly selected: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { project } = bot;
  // Only this bot's shell, so other threads' updates do not repaint its status.
  const threadRef = scopeThreadRef(project.environmentId, bot.threadId);
  const thread = useQuietThreadShell(threadRef);
  // Fork: a quiet routine run shows as the run before it; while it is being told, the dot holds.
  const routine = useAtomValue(quietRoutine.viewAtom(threadRef));
  const shown = thread === null ? null : quietRoutineShell(thread, routine);
  const resolvedDot = shown === null ? null : resolveBotDot(shown);
  const [heldDot, setHeldDot] = useState(resolvedDot);
  const holding = thread !== null && shown === null;
  if (!holding && heldDot !== resolvedDot) setHeldDot(resolvedDot);
  const dot = holding ? heldDot : resolvedDot;
  const label =
    environmentLabel === null
      ? project.title
      : gt`${{ bot: project.title }} on ${{ environment: environmentLabel }}`;

  const hides = useRef(0);
  const lastTap = useRef<StripTap | null>(null);
  // A second tap while the setup runs would start the bot's thread twice.
  const starting = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops a pending server read when the button unmounts or another tab hides it, which does not blur Home
  useLayoutEffect(
    () => () => {
      hides.current += 1;
      lastTap.current?.drop();
    },
    [],
  );

  const openBot = async () => {
    const tap = startTap();
    lastTap.current = tap;
    if (thread !== null) {
      onOpen();
      return;
    }
    // No live shell: settled below the snapshot's cut, archived, deleted, or setup stopped before
    // the thread. The thread route turns a thread that can't load into a draft in another project.
    const hidesAtTap = hides.current;
    const watch = sidebar ? watchPageChoice(navigation) : watchHomeBlur(navigation);
    tap.keepUntilDropped(watch.stop);
    const stillWanted = () => tap.isLatest() && hides.current === hidesAtTap && !watch.left();
    // A dropped tap still lets a started setup finish; it only no longer opens the bot.
    await lookUpBotThread(bot)
      .then((action) => {
        // Home's blur counts only during the read; the sidebar watches until the setup is done.
        if (!sidebar) watch.stop();
        return finishTap(action, stillWanted);
      })
      .finally(watch.stop);
  };

  const finishTap = async (
    action: Awaited<ReturnType<typeof lookUpBotThread>>,
    stillWanted: () => boolean,
  ) => {
    if (!stillWanted()) return;
    switch (action) {
      case "open":
        onOpen();
        return;
      case "finish":
        // Unlike the web client's strip, asks first: the thread may have been deleted on purpose.
        if (starting.current) return;
        starting.current = true;
        if (!(await confirmFinishBot(bot, environmentName))) {
          starting.current = false;
          return;
        }
        const failure = await startBot(project);
        starting.current = false;
        if (failure !== null) {
          Dialog.alert(gt`Couldn't start the bot`, failure);
          return;
        }
        if (stillWanted()) onOpen();
        return;
      case "error":
        Dialog.alert(
          gt`Couldn't open the bot`,
          gt`Check the connection to its server and try again.`,
        );
    }
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={dot ? `${label}, ${m(DOT_LABEL[dot])}` : label}
      accessibilityState={sidebar ? { selected } : undefined}
      className={`h-[44px] w-[44px] items-center justify-center rounded-xl ${selected ? "bg-thread-selected" : "active:bg-subtle"}`}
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

/** The strip's latest tap and the listener it keeps until it is decided or dropped. */
interface PendingTap {
  tap: number;
  stop: (() => void) | null;
}

function dropPendingTap(pending: PendingTap) {
  pending.tap += 1;
  pending.stop?.();
  pending.stop = null;
}

/** One tap on the strip; a newer tap, the column hiding or the button unmounting drops it. */
interface StripTap {
  readonly isLatest: () => boolean;
  /** Calls `stop` once the tap is dropped, or now if it already was. */
  readonly keepUntilDropped: (stop: () => void) => void;
  readonly drop: () => void;
}

function once(stop: () => void) {
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    stop();
  };
}

type Navigation = Pick<
  NavigationProp<ReactNavigation.RootParamList>,
  "addListener" | "isFocused"
> & {
  readonly getState: () => Parameters<typeof shownPage>[0];
};

/** Tells whether the user left a pending tap behind; stop it once the tap is decided. */
interface TapWatch {
  readonly left: () => boolean;
  readonly stop: () => void;
}

/** On a phone, Home loses focus when the user goes elsewhere. */
function watchHomeBlur(navigation: Navigation): TapWatch {
  let blurred = false;
  const stop = once(
    navigation.addListener("blur", () => {
      blurred = true;
    }),
  );
  return { left: () => blurred || !navigation.isFocused(), stop };
}

/** The sidebar keeps focus while pages open beside it, so it watches which page is shown. */
function watchPageChoice(navigation: Navigation): TapWatch {
  let shown = shownPage(navigation.getState());
  let choseOther = false;
  const stop = once(
    navigation.addListener("state", (event) => {
      const next = shownPage(event.data.state);
      if (choseOtherPage(shown, next)) choseOther = true;
      shown = next;
    }),
  );
  return { left: () => choseOther, stop };
}
