// Fork: how a client adds a bot, shared by the web and mobile clients so both make the same bot.
// Each client passes its own state reads and commands in `AddBotClient`.
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FilesystemEntryMetadata } from "@t3tools/contracts/filesystem";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProjectIconOverride } from "@t3tools/contracts/project";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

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
import { isProjectCreateRefused, isThreadIdTaken } from "./addBotErrors.ts";

class AddBotError extends Schema.TaggedError<AddBotError>()("AddBotError", {
  message: Schema.String,
  /** The server refused the project's create, so it didn't make the project. */
  refused: Schema.optional(Schema.Boolean),
}) {}

export const isAddBotError = Schema.is(AddBotError);

/** Whether the server refused the project, so a retry may send another name or environment. */
export const isAddBotRefusal = (error: unknown): boolean =>
  isAddBotError(error) && error.refused === true;

/** The model and runtime mode a new thread in the project starts with. */
export interface BotThreadDefaults {
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
}

type CommandResult = AtomCommandResult<unknown, unknown>;

/** What adding a bot needs from the client's state and commands. */
export interface AddBotClient {
  readonly m: M;
  readonly readProjects: () => ReadonlyArray<EnvironmentProject>;
  readonly readNewProjectsRoot: (environmentId: EnvironmentId) => string | null | undefined;
  readonly hasScope: (environmentId: EnvironmentId, scope: AuthEnvironmentScope) => boolean;
  /** Null when the project hasn't loaded in time. */
  readonly waitForProject: (ref: ScopedProjectRef) => Promise<EnvironmentProject | null>;
  /** The thread as the client's state has it, or null when the client has no such thread. */
  readonly readThread: (ref: ScopedThreadRef) => { readonly pinned: boolean } | null;
  /** `orchestration.getThreadTitles`: the listed threads' titles by ID; deleted ones are left out. */
  readonly readThreadTitles: (
    environmentId: EnvironmentId,
    threadIds: ReadonlyArray<ScopedThreadRef["threadId"]>,
  ) => Promise<AtomCommandResult<Readonly<Record<string, string>>, unknown>>;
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
 * Creates the bot's project and returns once the server accepts it; `finishBot` does the rest. A
 * retry passes back the ID `onSending` got as `projectId`, so a project made without an answer is
 * returned instead of its folder being refused as taken.
 */
export async function createBotProject(
  client: AddBotClient,
  input: {
    readonly name: string;
    readonly environmentId: EnvironmentId;
    /** The ID an earlier try sent; that try may or may not have made the project. */
    readonly projectId?: ProjectId;
    readonly onSending?: (projectId: ProjectId) => void;
  },
): Promise<{ readonly environmentId: EnvironmentId; readonly projectId: ProjectId }> {
  const { m } = client;
  const { environmentId } = input;
  const name = input.name.trim();
  if (input.projectId !== undefined) {
    const ref = scopeProjectRef(environmentId, input.projectId);
    if ((await client.waitForProject(ref)) !== null) {
      return { environmentId, projectId: input.projectId };
    }
  }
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
  const projectId = input.projectId ?? client.newProjectId();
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
        msg`The folder ${{ folder: check.workspaceRoot }} already exists. Pick another name or move the folder away.`,
      ),
    });
  }
  input.onSending?.(projectId);
  const created = await client.createProject(environmentId, {
    projectId,
    title: name,
    workspaceRoot: check.workspaceRoot,
    createWorkspaceRootIfMissing: true,
    defaultModelSelection: null,
  });
  if (created._tag === "Failure") {
    throw new AddBotError({
      message: failureText(client, created),
      // A refusal of a retried ID may mean the earlier try made the project, so it stays unknown.
      refused:
        input.projectId === undefined && isProjectCreateRefused(squashAtomCommandFailure(created)),
    });
  }
  return { environmentId, projectId };
}

type FinishBotInput = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly icon: ProjectIconOverride | null;
};

const finishing = new WeakMap<AddBotClient, Map<string, Promise<ScopedThreadRef>>>();

/**
 * Sets the icon, writes the missing files, starts the bot's thread unless it exists and pins it
 * unless it is pinned. Safe to run again on a bot whose setup stopped part way. A call while
 * another for the same bot runs in this client joins it, so two never write the same files; the
 * joining call's icon is dropped.
 */
export function finishBot(client: AddBotClient, input: FinishBotInput): Promise<ScopedThreadRef> {
  let running = finishing.get(client);
  if (running === undefined) {
    running = new Map();
    finishing.set(client, running);
  }
  const key = `${input.environmentId}\u0000${input.projectId}`;
  const current = running.get(key);
  if (current !== undefined) return current;
  const started = finishBotOnce(client, input).finally(() => running.delete(key));
  running.set(key, started);
  return started;
}

/** Best effort: a failed pin is reported and the bot still opens; a later finish pins it. */
async function pinBotThread(client: AddBotClient, threadRef: ScopedThreadRef): Promise<void> {
  const pinned = await client.pinThread(threadRef.environmentId, { threadId: threadRef.threadId });
  if (pinned._tag === "Failure") {
    client.reportStepFailure(
      client.m(msg("Couldn't pin the bot's thread")),
      failureText(client, pinned),
    );
  }
}

async function finishBotOnce(
  client: AddBotClient,
  input: FinishBotInput,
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
  const existing = client.readThread(threadRef);
  if (existing !== null) {
    // The thread started but the pin never landed, as when the connection dropped in between.
    if (!existing.pinned) await pinBotThread(client, threadRef);
    return threadRef;
  }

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
    // Checked again just before writing, as another client may be adding the same bot. The server
    // truncates on write, so this narrows that race but cannot close it (see FORK.md).
    const now = await readOnDisk(client, environmentId, [`${workspaceRoot}/${file.relativePath}`]);
    if (now === null) {
      unwritten.push(file.relativePath);
      continue;
    }
    if ((now[0] ?? null) !== null) continue;
    const written = await client.writeFile(environmentId, { cwd: workspaceRoot, ...file });
    if (written._tag !== "Success") unwritten.push(file.relativePath);
  }

  // oxlint-disable-next-line effecttsgo/global-date -- a promise flow, outside an Effect runtime.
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
    if (isThreadIdTaken(squashAtomCommandFailure(started))) {
      // Another client may have just started it, which this client's list may not show yet. A
      // thread the server doesn't list is deleted: the server keeps deleted threads' IDs.
      const titles = await client.readThreadTitles(environmentId, [threadRef.threadId]);
      if (titles._tag === "Failure") {
        throw new AddBotError({ message: failureText(client, titles) });
      }
      if (Object.hasOwn(titles.value, threadRef.threadId)) {
        if (client.readThread(threadRef)?.pinned !== true) await pinBotThread(client, threadRef);
        return threadRef;
      }
      throw new AddBotError({
        message: m(
          msg(
            "The server already had this bot's thread, most likely deleted, and won't start it again. Archive this bot and add a new one.",
          ),
        ),
      });
    }
    throw new AddBotError({ message: failureText(client, started) });
  }
  // Pinned threads stay in every shell snapshot, so the strip keeps the bot's status dot.
  await pinBotThread(client, threadRef);
  return threadRef;
}
