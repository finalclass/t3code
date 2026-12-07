import {
  type AddBotClient,
  createBotProject as createSharedBotProject,
  finishBot as finishSharedBot,
} from "@t3tools/client-runtime/state/add-bot";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectIconOverride,
  ProjectId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { useComposerDraftStore } from "../../composerDraftStore";
import { m } from "../../i18n/messages";
import { newMessageId, newProjectId } from "../../lib/utils";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, readThreadShell, waitForProject } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { filesystemEnvironment } from "../../state/filesystem";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { toastManager } from "../ui/toast";

// Fork: the steps live in client-runtime's add-bot, shared with the mobile client.
export { botNameProblem, isAddBotError } from "@t3tools/client-runtime/state/add-bot";

/**
 * The model a new thread in the project would start with: its configured default, else the
 * composer's sticky pick, else the first available provider's default, then the usage-limit
 * fallback, as `useHandleNewThread` resolves it.
 */
function botModelSelection(environmentId: EnvironmentId, projectId: ProjectId) {
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  const providers = readEnvironmentProviders(environmentId) ?? [];
  if (!settings) return null;
  const projectSettings = resolveProjectSettings(settings, projectId, undefined).settings;
  const { stickyActiveProvider, stickyModelSelectionByProvider } = useComposerDraftStore.getState();
  const sticky =
    stickyActiveProvider === null
      ? null
      : resolveDefaultProviderModelSelection(
          providers,
          stickyModelSelectionByProvider[stickyActiveProvider] ?? null,
        );
  const configured = projectSettings.defaultModelSelection ?? null;
  const defaultSelection: ModelSelection | null =
    configured ??
    sticky ??
    resolveProjectDefaultProviderModelSelection(providers, settings, projectId);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId,
    now: Date.now(),
  });
  return {
    modelSelection: resolution.selection,
    runtimeMode: projectSettings.defaultRuntimeMode,
  };
}

async function run<W, A, E>(
  command: Parameters<typeof runAtomCommand<W, A, E>>[1],
  value: W,
  label: string,
) {
  return runAtomCommand(appAtomRegistry, command, value, { label, reportFailure: false });
}

const client: AddBotClient = {
  m,
  readProjects,
  readNewProjectsRoot: (environmentId) =>
    readEnvironment(environmentId)?.serverConfig?.newProjectsRoot,
  hasScope: readEnvironmentScope,
  waitForProject: (ref) => waitForProject(ref).catch(() => null),
  hasThread: (ref) => readThreadShell(ref) !== null,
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
export function createBotProject(input: {
  readonly name: string;
  readonly environmentId: EnvironmentId;
}): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }> {
  return createSharedBotProject(client, input);
}

/**
 * Sets the icon, writes the missing files and starts the bot's thread unless it exists. Safe to
 * run again on a bot whose setup stopped part way.
 */
export function finishBot(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly icon: ProjectIconOverride | null;
}): Promise<ScopedThreadRef> {
  return finishSharedBot(client, input);
}
