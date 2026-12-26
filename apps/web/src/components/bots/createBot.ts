import {
  type AddBotClient,
  createBotProject as createSharedBotProject,
  finishBot as finishSharedBot,
} from "@t3tools/client-runtime/state/add-bot";
import { botThreadDefaultsFor } from "@t3tools/client-runtime/state/bot-model";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectIconOverride } from "@t3tools/contracts/project";

import { getMessages } from "gt-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { newMessageId, newProjectId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, readThreadShell, waitForProject } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { filesystemEnvironment } from "../../state/filesystem";
import { threadTitlesRead } from "../../state/orchestration";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { toastManager } from "../ui/toast";

// Fork: the steps live in client-runtime's add-bot, shared with the mobile client.
export { botNameProblem, isAddBotError } from "@t3tools/client-runtime/state/add-bot";

/** The bot's model and runtime mode, by the rule shared with the mobile client. */
function botModelSelection(environmentId: EnvironmentId, projectId: ProjectId) {
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  if (!settings) return null;
  const { stickyActiveProvider, stickyModelSelectionByProvider } = useComposerDraftStore.getState();
  return botThreadDefaultsFor({
    settings,
    providers: readEnvironmentProviders(environmentId) ?? [],
    projectId,
    sticky:
      stickyActiveProvider === null
        ? null
        : { selection: stickyModelSelectionByProvider[stickyActiveProvider] ?? null },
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

const baseClient: Omit<AddBotClient, "m"> = {
  readProjects,
  readNewProjectsRoot: (environmentId) =>
    readEnvironment(environmentId)?.serverConfig?.newProjectsRoot,
  hasScope: readEnvironmentScope,
  waitForProject: (ref) => waitForProject(ref).catch(() => null),
  readThread: (ref) => {
    const thread = readThreadShell(ref);
    return thread === null ? null : { pinned: thread.pinnedAt !== null };
  },
  readThreadTitles: (environmentId, threadIds) =>
    run(threadTitlesRead, { environmentId, input: { threadIds } }, "Add bot: look up thread"),
  threadDefaults: botModelSelection,
  newProjectId,
  newMessageId,
  reportStepFailure: (title, description) =>
    toastManager.add({ type: "error", title, description }),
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

/**
 * Creates the bot's project in an empty folder and returns once the server accepts it. Everything
 * after it, waiting for the project to load included, is `finishBot`, which a retry runs again on
 * the same project.
 */
export async function createBotProject(input: {
  readonly name: string;
  readonly environmentId: EnvironmentId;
}): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }> {
  const m: MessageResolver = await getMessages();
  return createSharedBotProject({ ...baseClient, m }, input);
}

/**
 * Sets the icon, writes the missing files and starts the bot's thread unless it exists. Safe to
 * run again on a bot whose setup stopped part way.
 */
export async function finishBot(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly icon: ProjectIconOverride | null;
}): Promise<ScopedThreadRef> {
  const m: MessageResolver = await getMessages();
  return finishSharedBot({ ...baseClient, m }, input);
}
