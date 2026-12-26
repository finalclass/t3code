import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AddBotClient,
  type BotThreadDefaults,
  createBotProject as createSharedBotProject,
  finishBot as finishSharedBot,
  isAddBotError,
  isAddBotRefusal,
} from "@t3tools/client-runtime/state/add-bot";
import { botThreadDefaultsFor } from "@t3tools/client-runtime/state/bot-model";
import { botThreadLookupAction, type Bot } from "@t3tools/client-runtime/state/bots";
import {
  createEnvironmentRpcCommand,
  executeAtomQuery,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { connectionAtomRuntime } from "../../connection/runtime";
import type { MessageResolver } from "../../i18n/messages";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { waitForProject } from "../../state/entities";
import { filesystemEnvironment } from "../../state/filesystem";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { stickyComposerModelSelectionAtom } from "../../state/use-composer-drafts";

export { botNameProblem } from "@t3tools/client-runtime/state/add-bot";

function readServerConfig(environmentId: EnvironmentId) {
  return appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
}

/** The bot's model and runtime mode, by the rule shared with the web client. */
function botThreadDefaults(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): BotThreadDefaults | null {
  const config = readServerConfig(environmentId);
  if (!config) return null;
  const sticky = appAtomRegistry.get(stickyComposerModelSelectionAtom);
  return botThreadDefaultsFor({
    settings: config.settings,
    providers: config.providers,
    projectId,
    sticky: sticky === null ? null : { selection: sticky },
    now: Date.now(),
  });
}

async function run<W, A, E>(
  command: Parameters<typeof runAtomCommand<W, A, E>>[1],
  value: W,
  label: string,
) {
  return runAtomCommand(appAtomRegistry, command, value, { label, reportFailure: false });
}

const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

const baseClient: Omit<AddBotClient, "m"> = {
  readProjects: () => appAtomRegistry.get(environmentProjects.projectsAtom),
  readNewProjectsRoot: (environmentId) => readServerConfig(environmentId)?.newProjectsRoot,
  hasScope: readEnvironmentScope,
  waitForProject: (ref) => waitForProject(ref),
  readThread: (ref) => {
    const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
    return thread === null ? null : { pinned: thread.pinnedAt !== null };
  },
  readThreadTitles: (environmentId, threadIds) =>
    run(threadTitlesRead, { environmentId, input: { threadIds } }, "Add bot: look up thread"),
  threadDefaults: botThreadDefaults,
  newProjectId: () => ProjectId.make(uuidv4()),
  newMessageId: () => MessageId.make(uuidv4()),
  reportStepFailure: (title, description) => Dialog.alert(title, description),
  readMetadata: (environmentId, paths) =>
    executeAtomQuery(
      appAtomRegistry,
      filesystemEnvironment.getMetadata({ environmentId, input: { paths: [...paths] } }),
      { label: "Add bot: check folder", reportFailure: false, refresh: true },
    ),
  createProject: (environmentId, input) =>
    run(projectEnvironment.create, { environmentId, input }, "Add bot: create project"),
  updateProject: (environmentId, input) =>
    run(projectEnvironment.update, { environmentId, input }, "Add bot: set icon"),
  writeFile: (environmentId, input) =>
    run(projectEnvironment.writeFile, { environmentId, input }, "Add bot: write file"),
  startTurn: (environmentId, input) =>
    run(threadEnvironment.startTurn, { environmentId, input }, "Add bot: start thread"),
  pinThread: (environmentId, input) =>
    run(threadEnvironment.pin, { environmentId, input }, "Add bot: pin thread"),
};

/** Creates the bot's project; `finishBot` does the rest, and a retry runs only that. */
async function createBotProject(
  input: Parameters<typeof createSharedBotProject>[1],
): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }> {
  const m: MessageResolver = await getMessages();
  return createSharedBotProject({ ...baseClient, m }, input);
}

/** Sets the icon, writes the missing files and starts the bot's thread unless it exists. */
async function finishBot(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly icon: ProjectIconOverride | null;
}): Promise<ScopedThreadRef> {
  const m: MessageResolver = await getMessages();
  return finishSharedBot({ ...baseClient, m }, input);
}

async function errorText(cause: unknown): Promise<string> {
  if (isAddBotError(cause)) return cause.message;
  const m = await getMessages();
  return thrownErrorMessage(cause, m) ?? m(msg("An error occurred."));
}

type BotProject = { readonly environmentId: EnvironmentId; readonly projectId: ProjectId };

/**
 * The Add bot sheet's submit: creates the project unless an earlier try did, then finishes it.
 * Outside the component, because React Compiler can't compile this try/catch.
 */
export async function addBot(input: {
  /** The project an earlier try sent, which the server may or may not have made. */
  readonly sent: BotProject | null;
  /** Whether the server confirmed `sent`. */
  readonly created: boolean;
  readonly name: string;
  readonly environmentId: EnvironmentId;
  readonly icon: ProjectIconOverride;
  /** Called with the project's ID before the create is sent, so a retry can look for it. */
  readonly onSent: (project: BotProject) => void;
  /** Called once the server accepts the project, so a retry only finishes it. */
  readonly onCreated: () => void;
}): Promise<
  | { readonly _tag: "Success"; readonly threadRef: ScopedThreadRef }
  /** `refused`: the server turned the project down, so nothing of this try is left to find. */
  | { readonly _tag: "Failure"; readonly message: string; readonly refused: boolean }
> {
  try {
    const environmentId = input.sent?.environmentId ?? input.environmentId;
    const project =
      input.created && input.sent !== null
        ? input.sent
        : await createBotProject({
            name: input.name,
            environmentId,
            ...(input.sent === null ? {} : { projectId: input.sent.projectId }),
            onSending: (projectId) => input.onSent({ environmentId, projectId }),
          });
    input.onCreated();
    const threadRef = await finishBot({ ...project, name: input.name, icon: input.icon });
    return { _tag: "Success", threadRef };
  } catch (cause) {
    return { _tag: "Failure", message: await errorText(cause), refused: isAddBotRefusal(cause) };
  }
}

/** Whether the server has the bot's thread ("open"), lacks it ("finish"), or can't say. */
export async function lookUpBotThread(bot: Bot): Promise<"open" | "finish" | "error"> {
  const titles = await runAtomCommand(
    appAtomRegistry,
    threadTitlesRead,
    { environmentId: bot.project.environmentId, input: { threadIds: [bot.threadId] } },
    { label: "Add bot: look up thread", reportFailure: false },
  );
  return botThreadLookupAction(bot.threadId, titles._tag === "Success" ? titles.value : null);
}

/**
 * Asks before finishing a bot whose thread the server doesn't list. That is a setup that stopped
 * part way, or a thread someone deleted: the server hides deleted threads from every read, so the
 * client can't tell the two apart (see FORK.md).
 */
export async function confirmFinishBot(bot: Bot, environment: string | null): Promise<boolean> {
  const m = await getMessages();
  return new Promise((resolve) => {
    Dialog.confirm({
      title:
        environment === null
          ? m(msg`Finish setting up ${{ bot: bot.project.title }}?`)
          : m(msg`Finish setting up ${{ bot: bot.project.title }} on ${{ environment }}?`),
      message: m(
        msg(
          "The server has no thread for this bot. If its setup stopped part way, this writes its missing files and starts it. If its thread was deleted, it can't start again: archive the bot and add a new one instead.",
        ),
      ),
      confirmText: m(msg("Finish setup")),
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

/** Finishes a bot whose setup stopped before its thread; the error's text, or null when done. */
export async function startBot(project: {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
}): Promise<string | null> {
  try {
    await finishBot({
      environmentId: project.environmentId,
      projectId: project.id,
      name: project.title,
      icon: null,
    });
    return null;
  } catch (cause) {
    return errorText(cause);
  }
}

/** A tap on a bot without a live thread, outside the strip: what to show next. */
export async function resumeBot(
  bot: Bot,
  environment: string | null,
): Promise<
  | { readonly _tag: "Open" }
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Failure"; readonly title: string; readonly message: string }
> {
  const action = await lookUpBotThread(bot);
  if (action === "open") return { _tag: "Open" };
  if (action === "error") {
    const m = await getMessages();
    return {
      _tag: "Failure",
      title: m(msg("Couldn't open the bot")),
      message: m(msg("Check the connection to its server and try again.")),
    };
  }
  if (!(await confirmFinishBot(bot, environment))) return { _tag: "Cancelled" };
  const failure = await startBot(bot.project);
  if (failure === null) return { _tag: "Open" };
  const m = await getMessages();
  return { _tag: "Failure", title: m(msg("Couldn't start the bot")), message: failure };
}
