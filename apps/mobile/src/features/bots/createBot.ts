import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AddBotClient,
  type BotThreadDefaults,
  createBotProject as createSharedBotProject,
  finishBot as finishSharedBot,
  isAddBotError,
} from "@t3tools/client-runtime/state/add-bot";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  MessageId,
  type ProjectIconOverride,
  ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { msg } from "gt-react-native";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import {
  buildModelOptions,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
} from "../../lib/modelOptions";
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

/**
 * The model a new thread in the project would start with, as the web client picks it for a bot:
 * the project's default, else the composer's sticky pick, else the first available model, then
 * the usage-limit fallback.
 */
function botThreadDefaults(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): BotThreadDefaults | null {
  const config = readServerConfig(environmentId);
  if (!config) return null;
  const projectSettings = resolveProjectSettings(config.settings, projectId).settings;
  const projectDefaultSelection = resolveDefaultableModelSelection(
    config,
    projectSettings.defaultModelSelection ?? null,
    projectId,
  );
  const stickySelection = resolveDefaultableModelSelection(
    config,
    appAtomRegistry.get(stickyComposerModelSelectionAtom),
    projectId,
  );
  const defaultSelection = resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection,
    stickySelection,
    modelOptions: buildModelOptions(
      config,
      projectDefaultSelection ?? stickySelection,
      undefined,
      projectId,
    ),
  });
  return {
    modelSelection: resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection: config.settings.fallbackModelSelection ?? null,
      providers: config.providers,
      settings: config.settings,
      projectId,
      now: Date.now(),
    }).selection,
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
  readProjects: () => appAtomRegistry.get(environmentProjects.projectsAtom),
  readNewProjectsRoot: (environmentId) => readServerConfig(environmentId)?.newProjectsRoot,
  hasScope: readEnvironmentScope,
  waitForProject: (ref) => waitForProject(ref),
  hasThread: (ref) => appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref)) !== null,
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
export function createBotProject(input: {
  readonly name: string;
  readonly environmentId: EnvironmentId;
}): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }> {
  return createSharedBotProject(client, input);
}

/** Sets the icon, writes the missing files and starts the bot's thread unless it exists. */
export function finishBot(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly icon: ProjectIconOverride | null;
}): Promise<ScopedThreadRef> {
  return finishSharedBot(client, input);
}

function errorText(cause: unknown): string {
  return isAddBotError(cause)
    ? cause.message
    : (thrownErrorMessage(cause, m) ?? m(msg("An error occurred.")));
}

type BotProject = { readonly environmentId: EnvironmentId; readonly projectId: ProjectId };

/**
 * The Add bot sheet's submit: creates the project unless an earlier try did, then finishes it.
 * Outside the component, because React Compiler can't compile this try/catch.
 */
export async function addBot(input: {
  readonly created: BotProject | null;
  readonly name: string;
  readonly environmentId: EnvironmentId;
  readonly icon: ProjectIconOverride;
  /** Called once the server accepts the project, so a retry only finishes it. */
  readonly onCreated: (project: BotProject) => void;
}): Promise<
  | { readonly _tag: "Success"; readonly threadRef: ScopedThreadRef }
  | { readonly _tag: "Failure"; readonly message: string }
> {
  try {
    const project =
      input.created ??
      (await createBotProject({ name: input.name, environmentId: input.environmentId }));
    input.onCreated(project);
    const threadRef = await finishBot({ ...project, name: input.name, icon: input.icon });
    return { _tag: "Success", threadRef };
  } catch (cause) {
    return { _tag: "Failure", message: errorText(cause) };
  }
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
