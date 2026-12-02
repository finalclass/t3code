import {
  BOT_SEARCH_TOOL_FILE,
  botFilePlan,
  botFiles,
  botFirstMessage,
  botFolderInUse,
  botFolderName,
  botFolderTaken,
  botsRootFor,
  botThreadIdFor,
  botWorkspaceRoot,
} from "@t3tools/client-runtime/state/bots";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type ProjectIconOverride,
  type ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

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

class AddBotError extends Schema.TaggedError<AddBotError>()("AddBotError", {
  message: Schema.String,
}) {}

export const isAddBotError = Schema.is(AddBotError);

/** Why the name cannot make a bot on that environment, or null when it can. */
export function botNameProblem(input: {
  readonly name: string;
  readonly environmentId: EnvironmentId | null;
  readonly newProjectsRoot: string | null | undefined;
  readonly projects: ReadonlyArray<EnvironmentProject>;
}) {
  const { environmentId } = input;
  const trimmed = input.name.trim();
  if (trimmed.length === 0) return { problem: "empty" as const };
  const folder = botFolderName(trimmed);
  if (folder === null) return { problem: "no-folder-name" as const };
  const botsRoot = botsRootFor(input.newProjectsRoot);
  if (environmentId === null || botsRoot === null) return { problem: "no-home" as const };
  const workspaceRoot = botWorkspaceRoot(botsRoot, folder);
  if (botFolderTaken({ projects: input.projects, environmentId, workspaceRoot })) {
    return { problem: "taken" as const, folder };
  }
  return { problem: null, folder, workspaceRoot };
}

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

function failureText(failure: Parameters<typeof squashAtomCommandFailure>[0]): string {
  return thrownErrorMessage(squashAtomCommandFailure(failure), m) ?? m(msg("An error occurred."));
}

async function run<W, A, E>(
  command: Parameters<typeof runAtomCommand<W, A, E>>[1],
  value: W,
  label: string,
) {
  return runAtomCommand(appAtomRegistry, command, value, { label, reportFailure: false });
}

function reportStepFailure(title: string, failure: Parameters<typeof failureText>[0]) {
  toastManager.add({ type: "error", title, description: failureText(failure) });
}

/** What is on disk at each path, or null when nothing is; null overall when it can't be read. */
async function readOnDisk(environmentId: EnvironmentId, paths: ReadonlyArray<string>) {
  if (!readEnvironmentScope(environmentId, AuthFilesystemReadScope)) return null;
  const result = await executeAtomQuery(
    appAtomRegistry,
    filesystemEnvironment.getMetadata({ environmentId, input: { paths: [...paths] } }),
    { label: "Add bot: check folder", reportFailure: false, refresh: true },
  );
  return result._tag === "Success" ? result.value.entries : null;
}

function noModelError() {
  return new AddBotError({
    message: m(msg("No model is available on that environment to start the bot.")),
  });
}

const FENCE_LANGUAGES: Readonly<Record<string, string>> = {
  json: "json",
  md: "markdown",
  py: "python",
};

function fenceLanguage(relativePath: string): string {
  return FENCE_LANGUAGES[relativePath.split(".").pop() ?? ""] ?? "";
}

/**
 * The files the bot's first message asks the agent to create because the client could not. The
 * client may not know whether they exist, so the agent creates each only if it is missing. The
 * search tool is too long to paste, so the message only says it is unavailable.
 */
function fileFallbackInstruction(name: string, unwritten: ReadonlyArray<string>): string {
  const files = unwritten.filter((relativePath) => relativePath !== BOT_SEARCH_TOOL_FILE);
  const lines = [""];
  if (files.length > 0) {
    lines.push(
      "",
      "Najpierw utwórz w katalogu roboczym te z poniższych plików, których jeszcze nie ma. Pliku, który już istnieje, nie zmieniaj ani nie nadpisuj.",
    );
  }
  files.forEach((relativePath, index) => {
    const contents = botFiles(name).find((file) => file.relativePath === relativePath)?.contents;
    lines.push(
      ...(contents
        ? [
            `${index + 1}. \`${relativePath}\`, jeśli nie istnieje, z poniższą treścią (bez zmian):`,
            "",
            "````" + fenceLanguage(relativePath),
            contents.trimEnd(),
            "````",
            "",
          ]
        : [`${index + 1}. Pusty plik \`${relativePath}\`, jeśli nie istnieje.`]),
    );
  });
  if (files.length < unwritten.length) {
    lines.push(
      "",
      `Nie udało się zapisać \`${BOT_SEARCH_TOOL_FILE}\`, więc wyszukiwarka pamięci jest niedostępna.`,
    );
  }
  return lines.join("\n").trimEnd();
}

/**
 * Creates the bot's project in an empty folder and returns once the server accepts it. Everything
 * after it, waiting for the project to load included, is `finishBot`, which a retry runs again on
 * the same project.
 */
export async function createBotProject(input: {
  readonly name: string;
  readonly environmentId: EnvironmentId;
}): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }> {
  const { environmentId } = input;
  const name = input.name.trim();
  if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
    throw new AddBotError({ message: m(msg("This connection cannot add projects.")) });
  }
  const check = botNameProblem({
    name,
    environmentId,
    newProjectsRoot: readEnvironment(environmentId)?.serverConfig?.newProjectsRoot,
    projects: readProjects(),
  });
  if (check.problem !== null) {
    throw new AddBotError({
      message:
        check.problem === "taken"
          ? m(msg("A bot with this folder name already exists."))
          : m(msg("This bot can't be created on that environment.")),
    });
  }
  const projectId = newProjectId();
  if (botModelSelection(environmentId, projectId)?.modelSelection == null) throw noModelError();
  const onDisk = await readOnDisk(environmentId, [check.workspaceRoot]);
  if (onDisk === null) {
    throw new AddBotError({
      message: m(msg("Couldn't check that the bot's folder is free on that environment.")),
    });
  }
  if (
    botFolderInUse({
      projects: readProjects(),
      environmentId,
      workspaceRoot: check.workspaceRoot,
      onDisk: onDisk[0] ?? null,
    })
  ) {
    throw new AddBotError({
      message: m(
        msg("The folder {folder} already exists. Pick another name or move the folder away.", {
          folder: check.workspaceRoot,
        }),
      ),
    });
  }
  const created = await run(
    projectEnvironment.create,
    {
      environmentId,
      input: {
        projectId,
        title: name,
        workspaceRoot: check.workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
      },
    },
    "Add bot: create project",
  );
  if (created._tag === "Failure") throw new AddBotError({ message: failureText(created) });
  return { environmentId, projectId };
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
  const { environmentId, projectId } = input;
  const name = input.name.trim();
  const threadRef = scopeThreadRef(environmentId, botThreadIdFor(projectId));
  const project = await waitForProject(scopeProjectRef(environmentId, projectId)).catch(() => {
    throw new AddBotError({
      message: m(msg("The bot's project hasn't loaded on that environment. Retry in a moment.")),
    });
  });
  const { workspaceRoot } = project;
  if (input.icon !== null) {
    const updated = await run(
      projectEnvironment.update,
      { environmentId, input: { projectId, projectIcon: input.icon } },
      "Add bot: set icon",
    );
    if (updated._tag === "Failure")
      reportStepFailure(m(msg("Couldn't set the bot's icon")), updated);
  }
  if (readThreadShell(threadRef) !== null) return threadRef;

  const defaults = botModelSelection(environmentId, projectId);
  if (defaults === null || defaults.modelSelection === null) throw noModelError();
  const files = botFiles(name);
  // Never over a file that is there: a retry keeps what the first attempt or the user wrote.
  const plan = botFilePlan({
    files,
    onDisk: await readOnDisk(
      environmentId,
      files.map((file) => `${workspaceRoot}/${file.relativePath}`),
    ),
    canWrite: readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  });
  const unwritten = plan.fallback.map((file) => file.relativePath);
  for (const file of plan.write) {
    const written = await run(
      projectEnvironment.writeFile,
      { environmentId, input: { cwd: workspaceRoot, ...file } },
      "Add bot: write file",
    );
    if (written._tag !== "Success") unwritten.push(file.relativePath);
  }

  const createdAt = new Date().toISOString();
  const text =
    botFirstMessage(name) +
    (unwritten.length === 0 ? "" : fileFallbackInstruction(name, unwritten));
  const started = await run(
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        threadId: threadRef.threadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        modelSelection: defaults.modelSelection,
        runtimeMode: defaults.runtimeMode,
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId,
            title: name,
            modelSelection: defaults.modelSelection,
            runtimeMode: defaults.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
          },
        },
        createdAt,
      },
    },
    "Add bot: start thread",
  );
  if (started._tag === "Failure") throw new AddBotError({ message: failureText(started) });
  // Pinned threads stay in every shell snapshot, so the strip keeps the bot's status dot.
  const pinned = await run(
    threadEnvironment.pin,
    { environmentId, input: { threadId: threadRef.threadId } },
    "Add bot: pin thread",
  );
  if (pinned._tag === "Failure") reportStepFailure(m(msg("Couldn't pin the bot's thread")), pinned);
  return threadRef;
}
