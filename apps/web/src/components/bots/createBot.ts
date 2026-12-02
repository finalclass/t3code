import {
  BOT_MEMORY_KEEP_FILE,
  botAgentsFile,
  botFirstMessage,
  botFolderName,
  botFolderTaken,
  botsRootFor,
  botWorkspaceRoot,
} from "@t3tools/client-runtime/state/bots";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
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
import { newMessageId, newProjectId, newThreadId } from "../../lib/utils";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readProjects, waitForProject } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";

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

/** The files the bot's first message asks the agent to write when the client could not. */
function fileFallbackInstruction(name: string): string {
  return [
    "",
    "",
    "Najpierw utwórz w katalogu roboczym dokładnie te pliki:",
    `1. \`AGENTS.md\` z poniższą treścią (bez zmian):`,
    "",
    "````markdown",
    botAgentsFile(name).trimEnd(),
    "````",
    "",
    `2. Pusty plik \`${BOT_MEMORY_KEEP_FILE}\`.`,
  ].join("\n");
}

export async function createBot(input: {
  readonly name: string;
  readonly icon: ProjectIconOverride | null;
  readonly environmentId: EnvironmentId;
}): Promise<ScopedThreadRef> {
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
  await waitForProject(scopeProjectRef(environmentId, projectId));
  if (input.icon !== null) {
    // The bot works without its icon, so a failed update leaves the automatic one.
    await run(
      projectEnvironment.update,
      { environmentId, input: { projectId, projectIcon: input.icon } },
      "Add bot: set icon",
    );
  }

  let filesWritten = readEnvironmentScope(environmentId, AuthFilesystemWriteScope);
  for (const [relativePath, contents] of [
    ["AGENTS.md", botAgentsFile(name)],
    [BOT_MEMORY_KEEP_FILE, ""],
  ] as const) {
    if (!filesWritten) break;
    const written = await run(
      projectEnvironment.writeFile,
      { environmentId, input: { cwd: check.workspaceRoot, relativePath, contents } },
      "Add bot: write file",
    );
    filesWritten = written._tag === "Success";
  }

  const defaults = botModelSelection(environmentId, projectId);
  if (defaults === null || defaults.modelSelection === null) {
    throw new AddBotError({
      message: m(msg("No model is available on that environment to start the bot.")),
    });
  }
  const threadId = newThreadId();
  const createdAt = new Date().toISOString();
  const text = botFirstMessage(name) + (filesWritten ? "" : fileFallbackInstruction(name));
  const started = await run(
    threadEnvironment.startTurn,
    {
      environmentId,
      input: {
        threadId,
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
  // Pinned threads stay in every shell snapshot, so a long-settled bot never drops out of it.
  await run(threadEnvironment.pin, { environmentId, input: { threadId } }, "Add bot: pin thread");
  return scopeThreadRef(environmentId, threadId);
}
