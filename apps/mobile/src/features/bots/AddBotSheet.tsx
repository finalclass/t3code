import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import type { EnvironmentId, ProjectIconOverride, ProjectId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { lazy, Suspense, useState } from "react";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, TextInput, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { projectAutoMonogram } from "../../lib/projectIcon";
import * as Dialog from "../../components/ui/Dialog";
import { useProjects, useServerConfigs, useThreadShells } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { BotIcon, LucideAwareProjectFavicon } from "./BotIcon";
import { addBot, botNameProblem, resumeBot } from "./createBot";
import { useBots } from "./useBots";

const BotIconPicker = lazy(() => import("./BotIconPicker"));

/** The web client's default: Lucide's bot in the color the name's initials would get. */
function defaultBotIcon(name: string): ProjectIconOverride {
  const glyph = projectAutoMonogram(name || "bot");
  return { kind: "lucide", name: "bot", color: glyph?.kind === "monogram" ? glyph.color : "blue" };
}

/** The environments, primary first, as the web client's Add bot lists them. */
function useBotEnvironmentOptions() {
  const messages = useMessages();
  const { environments } = useEnvironments();
  return [...environments]
    .map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      isPrimary: environment.entry.target._tag === "PrimaryConnectionTarget",
      available: canCreateProjectInEnvironment(environment.connection.phase),
      status: connectionStatusText(environment.connection, messages),
    }))
    .sort((left, right) =>
      left.isPrimary !== right.isPrimary
        ? left.isPrimary
          ? -1
          : 1
        : left.label.localeCompare(right.label),
    );
}

/**
 * Bots the client has no live thread for: a setup that stopped part way, but also a thread that
 * is archived, deleted or settled below the snapshot's cut, which a tap tells apart.
 */
function useBotsWithoutThread() {
  const bots = useBots();
  const threads = useThreadShells();
  const live = new Set(threads.map((thread) => `${thread.environmentId}:${thread.id}`));
  return bots.filter((bot) => !live.has(`${bot.project.environmentId}:${bot.threadId}`));
}

function AddBotSheet(props: { readonly onClose: () => void }) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  const allEnvironmentOptions = useBotEnvironmentOptions();
  const firstAvailableId =
    allEnvironmentOptions.find((option) => option.available)?.environmentId ?? null;
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<ProjectIconOverride | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Held from the start, so a disconnect never moves the bot to another machine unseen.
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState(firstAvailableId);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Kept from just before the create is sent, so a retry after a lost answer finds that project
  // instead of refusing its folder as taken; `created` once the server confirmed it.
  const [sent, setSent] = useState<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null>(null);
  const [created, setCreated] = useState(false);
  const [resuming, setResuming] = useState(false);
  const botsWithoutThread = useBotsWithoutThread();
  const environmentName = (id: EnvironmentId) =>
    allEnvironmentOptions.find((option) => option.environmentId === id)?.label ?? null;
  const selectedEnvironmentId = sent?.environmentId ?? chosenEnvironmentId ?? firstAvailableId;
  const environmentOptions = allEnvironmentOptions.filter(
    (option) => option.available || option.environmentId === selectedEnvironmentId,
  );
  const environment =
    environmentOptions.find((option) => option.environmentId === selectedEnvironmentId) ?? null;
  const environmentId = environment?.environmentId ?? null;
  const environmentUnavailable = environment !== null && !environment.available;
  const shownIcon = icon ?? defaultBotIcon(name.trim());
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  const check = botNameProblem({
    name,
    environmentId,
    newProjectsRoot:
      environmentId === null ? null : serverConfigs.get(environmentId)?.newProjectsRoot,
    projects,
  });
  // While submitting, the new project's own shell would read as a taken folder.
  const nameError =
    submitting || sent !== null
      ? null
      : check.problem === "taken"
        ? gt("A bot with the folder {folder} already exists there.", { folder: check.folder })
        : check.problem === "no-folder-name"
          ? gt("Use at least one letter or digit in the name.")
          : check.problem === "no-home" && environmentId !== null
            ? gt("This environment doesn't say where its T3 Code home is.")
            : null;

  const canSubmit =
    (sent !== null || check.problem === null) &&
    environmentId !== null &&
    !environmentUnavailable &&
    !submitting &&
    !resuming;

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    const result = await addBot({
      sent,
      created,
      name,
      environmentId,
      icon: shownIcon,
      onSent: setSent,
      onCreated: () => setCreated(true),
    });
    if (result._tag === "Failure") {
      setError(result.message);
      // A refused project left nothing to find, so the name and environment can change again.
      if (result.refused) setSent(null);
      setSubmitting(false);
      return;
    }
    props.onClose();
    selectDetail({
      name: "Thread",
      params: {
        environmentId: String(result.threadRef.environmentId),
        threadId: String(result.threadRef.threadId),
      },
    });
  };

  const close = () => {
    if (!submitting && !resuming) props.onClose();
  };

  const resume = async (bot: (typeof botsWithoutThread)[number]) => {
    if (submitting || resuming) return;
    setResuming(true);
    const result = await resumeBot(bot, environmentName(bot.project.environmentId));
    setResuming(false);
    if (result._tag === "Failure") {
      Dialog.alert(result.title, result.message);
      return;
    }
    if (result._tag === "Cancelled") return;
    props.onClose();
    selectDetail({
      name: "Thread",
      params: {
        environmentId: String(bot.project.environmentId),
        threadId: String(bot.threadId),
      },
    });
  };

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={close}>
      {/* A Modal is its own native hierarchy, so it measures its own safe area. */}
      <SafeAreaProvider style={{ flex: 1 }}>
        <View className="flex-1 bg-screen">
          <SafeAreaView style={{ flex: 1 }}>
            <SheetHeader
              presentation="inline"
              title={gt("Add bot")}
              onCancel={close}
              dismissDisabled={submitting || resuming}
              confirm={{
                label: submitting ? gt("Adding…") : sent !== null ? gt("Retry") : gt("Add bot"),
                onPress: () => void submit(),
                disabled: !canSubmit,
                loading: submitting,
              }}
            />
            <KeyboardAvoidingView behavior="height" style={{ flex: 1 }}>
              <ScrollView
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ padding: 20, gap: 20 }}
              >
                <Text className="text-sm text-foreground-muted">
                  <T>A bot is a long-lived thread that sits as an icon above your threads.</T>
                </Text>

                <View className="gap-2">
                  <Text className="text-sm font-t3-medium text-foreground">
                    <T>Name</T>
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt("Choose bot icon")}
                      accessibilityState={{ expanded: pickerOpen, disabled: submitting }}
                      disabled={submitting}
                      onPress={() => setPickerOpen((open) => !open)}
                      className="h-[44px] w-[44px] items-center justify-center rounded-xl border border-input-border bg-input active:bg-subtle"
                    >
                      {environmentId === null ? (
                        <SymbolView name="plus" size={20} tintColorClassName="accent-foreground" />
                      ) : (
                        <LucideAwareProjectFavicon
                          environmentId={environmentId}
                          projectTitle={name.trim() || "bot"}
                          projectIcon={shownIcon}
                          workspaceRoot={null}
                          size={28}
                        />
                      )}
                    </Pressable>
                    <TextInput
                      accessibilityLabel={gt("Name")}
                      autoFocus
                      editable={!submitting && sent === null}
                      placeholderTextColorClassName="accent-placeholder"
                      selectionColorClassName="accent-focus/32"
                      cursorColorClassName="accent-focus"
                      selectionHandleColorClassName="accent-focus"
                      className="min-h-[44px] min-w-0 flex-1 rounded-xl border border-input-border bg-input px-3 font-sans text-base text-foreground"
                      value={name}
                      returnKeyType="done"
                      onSubmitEditing={() => void submit()}
                      onChangeText={(text) => {
                        setName(text);
                        setError(null);
                      }}
                    />
                  </View>
                  {nameError ? (
                    <Text className="text-sm text-danger-foreground">{nameError}</Text>
                  ) : null}
                </View>

                {pickerOpen ? (
                  <Suspense fallback={null}>
                    <BotIconPicker name={name} value={shownIcon} onChange={setIcon} />
                  </Suspense>
                ) : null}

                <View className="gap-2">
                  <Text className="text-sm font-t3-medium text-foreground">
                    <T>Environment</T>
                  </Text>
                  {environmentOptions.length === 0 ? (
                    <Text className="text-sm text-foreground-muted">
                      {gt("No environment available")}
                    </Text>
                  ) : (
                    <View
                      accessibilityRole="radiogroup"
                      accessibilityLabel={gt("Environment to add the bot to")}
                      className="overflow-hidden rounded-xl"
                    >
                      {environmentOptions.map((option, index) => (
                        <ListChoiceRow
                          key={option.environmentId}
                          label={option.label}
                          selected={option.environmentId === environmentId}
                          separated={index > 0}
                          disabled={!option.available || submitting || sent !== null}
                          onPress={() => setChosenEnvironmentId(option.environmentId)}
                        />
                      ))}
                    </View>
                  )}
                  {environmentUnavailable && environment ? (
                    <Text className="text-sm text-danger-foreground">
                      {gt(
                        "{environment} is not connected ({status}). Wait for it or pick another.",
                        { environment: environment.label, status: environment.status },
                      )}
                    </Text>
                  ) : null}
                </View>

                {created ? (
                  <Text className="text-sm text-foreground-muted">
                    <T>The bot's project exists. Retrying finishes its setup.</T>
                  </Text>
                ) : sent !== null && !submitting ? (
                  <Text className="text-sm text-foreground-muted">
                    <T>
                      The server may have made the bot's project without answering. Retrying looks
                      for it and finishes its setup.
                    </T>
                  </Text>
                ) : null}
                {error ? <Text className="text-sm text-danger-foreground">{error}</Text> : null}

                {botsWithoutThread.length > 0 ? (
                  <View className="gap-2">
                    <Text className="text-sm font-t3-medium text-foreground">
                      <T>Finish a bot's setup</T>
                    </Text>
                    <Text className="text-sm text-foreground-muted">
                      <T>
                        These bots have no thread in your list. Tap one to open it, or to finish its
                        setup if it stopped part way.
                      </T>
                    </Text>
                    <View className="overflow-hidden rounded-xl">
                      {botsWithoutThread.map((bot, index) => (
                        <ListChoiceRow
                          key={bot.key}
                          label={bot.project.title}
                          description={environmentName(bot.project.environmentId) ?? undefined}
                          leading={<BotIcon project={bot.project} size={24} />}
                          selected={false}
                          separated={index > 0}
                          disabled={submitting || resuming}
                          onPress={() => void resume(bot)}
                        />
                      ))}
                    </View>
                  </View>
                ) : null}
              </ScrollView>
            </KeyboardAvoidingView>
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

/**
 * Opens the Add bot sheet: a "+" icon at the end of the bot strip, or a labelled button above the
 * wide layout's thread list.
 */
export function AddBotButton(props: { readonly variant: "icon" | "button" }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <>
      {props.variant === "icon" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Add bot")}
          className="h-[44px] w-[44px] items-center justify-center rounded-xl active:bg-subtle"
          onPress={() => setOpen(true)}
        >
          <SymbolView name="plus" size={22} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      ) : (
        <Button
          tone="secondary"
          size="compact"
          icon="plus"
          label={gt("Add bot")}
          onPress={() => setOpen(true)}
        />
      )}
      {open ? <AddBotSheet onClose={() => setOpen(false)} /> : null}
    </>
  );
}
