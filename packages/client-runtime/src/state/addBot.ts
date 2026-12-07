// Fork: how a client adds a bot, shared by the web and mobile clients so both make the same bot.
// Each client passes its own state reads and commands in `AddBotClient`.
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type FilesystemEntryMetadata,
  type MessageId,
  type ModelSelection,
  type ProjectIconOverride,
  type ProjectId,
  type RuntimeMode,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { scopeProjectRef, scopeThreadRef } from "../environment/scoped.ts";
import { thrownErrorMessage } from "../errors/translatable.ts";
import type {
  CreateProjectInput,
  PinThreadInput,
  StartThreadTurnInput,
  UpdateProjectInput,
} from "../operations/commands.ts";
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
} from "./bots.ts";
import type { EnvironmentProject } from "./models.ts";
import { type AtomCommandResult, squashAtomCommandFailure } from "./runtime.ts";

class AddBotError extends Schema.TaggedError<AddBotError>()("AddBotError", {
  message: Schema.String,
}) {}

export const isAddBotError = Schema.is(AddBotError);

/** The model and runtime mode a new thread in the project starts with. */
export interface BotThreadDefaults {
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
}

type CommandResult = AtomCommandResult<unknown, unknown>;

/** What adding a bot needs from the client's state and commands. */
export interface AddBotClient {
  readonly m: MFunctionType;
  readonly readProjects: () => ReadonlyArray<EnvironmentProject>;
  readonly readNewProjectsRoot: (environmentId: EnvironmentId) => string | null | undefined;
  readonly hasScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean;
  /** Null when the project hasn't loaded in time. */
  readonly waitForProject: (ref: ScopedProjectRef) => Promise<EnvironmentProject | null>;
  readonly hasThread: (ref: ScopedThreadRef) => boolean;
  /** Null when the environment's settings aren't loaded. */
  readonly threadDefaults: (
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) => BotThreadDefaults | null;
  readonly newProjectId: () => ProjectId;
  readonly newMessageId: () => MessageId;
  /** Tells the user about a step that failed without stopping the setup. */
  readonly reportStepFailure: (title: string, description: string) => void;
  /** `filesystem.getMetadata` for the paths, refreshed; its failure as a Failure. */
  readonly readMetadata: (
    environmentId: EnvironmentId,
    paths: ReadonlyArray<string>,
  ) => Promise<
    AtomCommandResult<{ readonly entries: ReadonlyArray<FilesystemEntryMetadata | null> }, unknown>
  >;
  readonly createProject: (
    environmentId: EnvironmentId,
    input: CreateProjectInput,
  ) => Promise<CommandResult>;
  readonly updateProject: (
    environmentId: EnvironmentId,
    input: UpdateProjectInput,
  ) => Promise<CommandResult>;
  readonly writeFile: (
    environmentId: EnvironmentId,
    input: { readonly cwd: string; readonly relativePath: string; readonly contents: string },
  ) => Promise<CommandResult>;
  readonly startTurn: (
    environmentId: EnvironmentId,
    input: StartThreadTurnInput,
  ) => Promise<CommandResult>;
  readonly pinThread: (
    environmentId: EnvironmentId,
    input: PinThreadInput,
  ) => Promise<CommandResult>;
}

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

function failureText(client: AddBotClient, failure: { readonly cause: Cause.Cause<unknown> }) {
  return (
    thrownErrorMessage(squashAtomCommandFailure(failure), client.m) ??
    client.m(msg("An error occurred."))
  );
}

/** What is on disk at each path, or null when nothing is; null overall when it can't be read. */
async function readOnDisk(
  client: AddBotClient,
  environmentId: EnvironmentId,
  paths: ReadonlyArray<string>,
) {
  if (!client.hasScope(environmentId, AuthFilesystemReadScope)) return null;
  const result = await client.readMetadata(environmentId, paths);
  return result._tag === "Success" ? result.value.entries : null;
}

function noModelError(client: AddBotClient) {
  return new AddBotError({
    message: client.m(msg("No model is available on that environment to start the bot.")),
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
export async function createBotProject(
  client: AddBotClient,
  input: { readonly name: string; readonly environmentId: EnvironmentId },
): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }> {
  const { m } = client;
  const { environmentId } = input;
  const name = input.name.trim();
  if (!client.hasScope(environmentId, AuthOrchestrationOperateScope)) {
    throw new AddBotError({ message: m(msg("This connection cannot add projects.")) });
  }
  const check = botNameProblem({
    name,
    environmentId,
    newProjectsRoot: client.readNewProjectsRoot(environmentId),
    projects: client.readProjects(),
  });
  if (check.problem !== null) {
    throw new AddBotError({
      message:
        check.problem === "taken"
          ? m(msg("A bot with this folder name already exists."))
          : m(msg("This bot can't be created on that environment.")),
    });
  }
  const projectId = client.newProjectId();
  if (client.threadDefaults(environmentId, projectId)?.modelSelection == null) {
    throw noModelError(client);
  }
  const onDisk = await readOnDisk(client, environmentId, [check.workspaceRoot]);
  if (onDisk === null) {
    throw new AddBotError({
      message: m(msg("Couldn't check that the bot's folder is free on that environment.")),
    });
  }
  if (
    botFolderInUse({
      projects: client.readProjects(),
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
  const created = await client.createProject(environmentId, {
    projectId,
    title: name,
    workspaceRoot: check.workspaceRoot,
    createWorkspaceRootIfMissing: true,
    defaultModelSelection: null,
  });
  if (created._tag === "Failure") {
    throw new AddBotError({ message: failureText(client, created) });
  }
  return { environmentId, projectId };
}

/**
 * Sets the icon, writes the missing files and starts the bot's thread unless it exists. Safe to
 * run again on a bot whose setup stopped part way.
 */
export async function finishBot(
  client: AddBotClient,
  input: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly name: string;
    readonly icon: ProjectIconOverride | null;
  },
): Promise<ScopedThreadRef> {
  const { m } = client;
  const { environmentId, projectId } = input;
  const name = input.name.trim();
  const threadRef = scopeThreadRef(environmentId, botThreadIdFor(projectId));
  const project = await client.waitForProject(scopeProjectRef(environmentId, projectId));
  if (project === null) {
    throw new AddBotError({
      message: m(msg("The bot's project hasn't loaded on that environment. Retry in a moment.")),
    });
  }
  const { workspaceRoot } = project;
  if (input.icon !== null) {
    const updated = await client.updateProject(environmentId, {
      projectId,
      projectIcon: input.icon,
    });
    if (updated._tag === "Failure") {
      client.reportStepFailure(m(msg("Couldn't set the bot's icon")), failureText(client, updated));
    }
  }
  if (client.hasThread(threadRef)) return threadRef;

  const defaults = client.threadDefaults(environmentId, projectId);
  if (defaults === null || defaults.modelSelection === null) throw noModelError(client);
  const files = botFiles(name);
  // Never over a file that is there: a retry keeps what the first attempt or the user wrote.
  const plan = botFilePlan({
    files,
    onDisk: await readOnDisk(
      client,
      environmentId,
      files.map((file) => `${workspaceRoot}/${file.relativePath}`),
    ),
    canWrite: client.hasScope(environmentId, AuthFilesystemWriteScope),
  });
  const unwritten = plan.fallback.map((file) => file.relativePath);
  for (const file of plan.write) {
    const written = await client.writeFile(environmentId, { cwd: workspaceRoot, ...file });
    if (written._tag !== "Success") unwritten.push(file.relativePath);
  }

  // @effect-diagnostics-next-line globalDate:off - a promise flow, outside an Effect runtime.
  const createdAt = new Date().toISOString();
  const text =
    botFirstMessage(name) +
    (unwritten.length === 0 ? "" : fileFallbackInstruction(name, unwritten));
  const started = await client.startTurn(environmentId, {
    threadId: threadRef.threadId,
    message: { messageId: client.newMessageId(), role: "user", text, attachments: [] },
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
  });
  if (started._tag === "Failure") {
    throw new AddBotError({ message: failureText(client, started) });
  }
  // Pinned threads stay in every shell snapshot, so the strip keeps the bot's status dot.
  const pinned = await client.pinThread(environmentId, { threadId: threadRef.threadId });
  if (pinned._tag === "Failure") {
    client.reportStepFailure(m(msg("Couldn't pin the bot's thread")), failureText(client, pinned));
  }
  return threadRef;
}
