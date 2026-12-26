// Fork: bots (see FORK.md). The Add bot steps against a fake client, with no server.
import { EnvironmentId, MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ThreadLaunchError } from "@t3tools/contracts/orchestrationV2";
import { ProjectMutationError } from "@t3tools/contracts/project";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { type AddBotClient, createBotProject, finishBot, isAddBotRefusal } from "./addBot.ts";
import { botFiles, botFirstMessage, botThreadIdFor } from "./bots.ts";
import type { EnvironmentProject } from "./models.ts";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const modelSelection = { provider: "codex", model: "gpt-test" } as unknown as ModelSelection;
const ok = () => Promise.resolve(AsyncResult.success<unknown, unknown>(undefined));
const failed = () =>
  Promise.resolve(AsyncResult.failure<unknown, unknown>(Cause.fail(new Error("refused"))));

// The errors as the client decodes them off the wire; the server test encodes the real classes.
const launchTaken = Schema.decodeSync(Schema.toCodecJson(OrchestrationV2ThreadLaunchError))({
  _tag: "OrchestrationV2ThreadLaunchError",
  commandId: "command-1",
  projectId: "project-1",
  message: "Failed to launch thread",
  cause: {
    name: "ThreadLaunchError",
    message: "Thread launch command-1 failed during create-thread.",
    cause: {
      name: "OrchestratorThreadAlreadyExistsError",
      message: "Thread x already exists. Use a new thread id.",
    },
  },
});
const folderConflict = Schema.decodeSync(Schema.toCodecJson(ProjectMutationError))({
  _tag: "ProjectMutationError",
  commandId: "command-1",
  message: "Failed to mutate project.",
  cause: { name: "ProjectConflictError", message: "Workspace /w already belongs to project p." },
});
const failWith =
  (error: unknown) =>
  <A>() =>
    Promise.resolve(AsyncResult.failure<A, unknown>(Cause.fail(error)));

function fakeClient(overrides: Partial<AddBotClient> = {}) {
  const calls: Array<{ readonly step: string; readonly input: unknown }> = [];
  const record =
    (step: string, result: typeof ok = ok) =>
    (_environmentId: EnvironmentId, input: unknown) => {
      calls.push({ step, input });
      return result();
    };
  const client: AddBotClient = {
    m: mSource,
    readProjects: () => [],
    readNewProjectsRoot: () => "/home/u/.t3/projects",
    hasScope: () => true,
    waitForProject: (ref) =>
      Promise.resolve({
        id: ref.projectId,
        environmentId: ref.environmentId,
        workspaceRoot: "/home/u/.t3/boty/pomocnik",
      } as unknown as EnvironmentProject),
    readThread: () => null,
    readThreadTitles: () => Promise.resolve(AsyncResult.success({})),
    threadDefaults: () => ({ modelSelection, runtimeMode: "full-access" }),
    newProjectId: () => projectId,
    newMessageId: () => MessageId.make("message-1"),
    reportStepFailure: (title) => calls.push({ step: "report", input: title }),
    readMetadata: (_environmentId, paths) =>
      Promise.resolve(AsyncResult.success({ entries: paths.map(() => null) })),
    createProject: record("createProject"),
    updateProject: record("updateProject"),
    writeFile: record("writeFile"),
    startTurn: record("startTurn"),
    pinThread: record("pinThread"),
    ...overrides,
  };
  return { client, calls };
}

describe("createBotProject", () => {
  it("creates the project in the bots folder under the T3 home", async () => {
    const { client, calls } = fakeClient();
    const sending: Array<ProjectId> = [];
    const created = await createBotProject(client, {
      name: " Pomocnik ",
      environmentId,
      onSending: (id) => sending.push(id),
    });
    expect(created).toEqual({ environmentId, projectId });
    expect(sending).toEqual([projectId]);
    expect(calls).toEqual([
      {
        step: "createProject",
        input: {
          projectId,
          title: "Pomocnik",
          workspaceRoot: "/home/u/.t3/boty/pomocnik",
          createWorkspaceRootIfMissing: true,
          defaultModelSelection: null,
        },
      },
    ]);
  });

  it("refuses a folder that is already on disk", async () => {
    const { client, calls } = fakeClient({
      readMetadata: () =>
        Promise.resolve(AsyncResult.success({ entries: [{ kind: "directory" } as never] })),
    });
    await expect(createBotProject(client, { name: "Pomocnik", environmentId })).rejects.toThrow(
      "already exists",
    );
    expect(calls).toEqual([]);
  });

  it("returns the project an earlier try made although its answer was lost", async () => {
    const { client, calls } = fakeClient();
    const kept = ProjectId.make("project-kept");
    const created = await createBotProject(client, {
      name: "Pomocnik",
      environmentId,
      projectId: kept,
    });
    expect(created).toEqual({ environmentId, projectId: kept });
    expect(calls).toEqual([]);
  });

  it("creates under the kept ID when the earlier try never reached the server", async () => {
    const { client, calls } = fakeClient({ waitForProject: () => Promise.resolve(null) });
    const kept = ProjectId.make("project-kept");
    await createBotProject(client, {
      name: "Pomocnik",
      environmentId,
      projectId: kept,
    });
    expect(
      calls.map((call) => [call.step, (call.input as { projectId: ProjectId }).projectId]),
    ).toEqual([["createProject", kept]]);
  });

  it("marks a create the server refused, so the form can change", async () => {
    const { client } = fakeClient({ createProject: failWith(folderConflict) });
    const error = await createBotProject(client, { name: "Pomocnik", environmentId }).catch(
      (cause: unknown) => cause,
    );
    expect(isAddBotRefusal(error)).toBe(true);
  });

  it.each([
    { name: "a dropped connection", retry: false, error: new Error("socket closed") },
    {
      name: "a refused retry, which the earlier try may have made",
      retry: true,
      error: folderConflict,
    },
  ])("keeps the try's outcome unknown after $name", async ({ retry, error }) => {
    const { client } = fakeClient({
      waitForProject: () => Promise.resolve(null),
      createProject: failWith(error),
    });
    const caught = await createBotProject(client, {
      name: "Pomocnik",
      environmentId,
      ...(retry ? { projectId } : {}),
    }).catch((cause: unknown) => cause);
    expect(isAddBotRefusal(caught)).toBe(false);
  });

  it("refuses when no model can start the bot", async () => {
    const { client } = fakeClient({ threadDefaults: () => null });
    await expect(createBotProject(client, { name: "Pomocnik", environmentId })).rejects.toThrow(
      "No model",
    );
  });
});

describe("finishBot", () => {
  const input = {
    environmentId,
    projectId,
    name: "Pomocnik",
    icon: { kind: "lucide", name: "bot", color: "blue" } as const,
  };

  it("sets the icon, writes the template, starts and pins the thread", async () => {
    const { client, calls } = fakeClient();
    const threadRef = await finishBot(client, input);
    expect(threadRef).toEqual({ environmentId, threadId: botThreadIdFor(projectId) });
    expect(calls.map((call) => call.step)).toEqual([
      "updateProject",
      ...botFiles("Pomocnik").map(() => "writeFile"),
      "startTurn",
      "pinThread",
    ]);
    expect(calls.filter((call) => call.step === "writeFile").map((call) => call.input)).toEqual(
      botFiles("Pomocnik").map((file) => ({ cwd: "/home/u/.t3/boty/pomocnik", ...file })),
    );
    const turn = calls.find((call) => call.step === "startTurn")?.input as {
      readonly message: { readonly text: string };
      readonly bootstrap: { readonly createThread: { readonly projectId: ProjectId } };
    };
    expect(turn.message.text).toBe(botFirstMessage("Pomocnik"));
    expect(turn.bootstrap.createThread.projectId).toBe(projectId);
  });

  it("asks the agent for the files it could not write", async () => {
    const { client, calls } = fakeClient({ writeFile: failed });
    await finishBot(client, input);
    const turn = calls.find((call) => call.step === "startTurn")?.input as {
      readonly message: { readonly text: string };
    };
    expect(turn.message.text).toContain("AGENTS.md");
    expect(turn.message.text.startsWith(botFirstMessage("Pomocnik"))).toBe(true);
  });

  it("only sets the icon when the bot's thread already exists and is pinned", async () => {
    const { client, calls } = fakeClient({
      readThread: (_ref: ScopedThreadRef) => ({ pinned: true }),
    });
    await finishBot(client, input);
    expect(calls.map((call) => call.step)).toEqual(["updateProject"]);
  });

  it("pins a thread that started without its pin", async () => {
    const { client, calls } = fakeClient({ readThread: () => ({ pinned: false }) });
    await finishBot(client, input);
    expect(calls.map((call) => call.step)).toEqual(["updateProject", "pinThread"]);
  });

  it("opens the bot despite a failed pin, and a retry pins it", async () => {
    let thread: { readonly pinned: boolean } | null = null;
    let pinFails = true;
    const { client, calls } = fakeClient({
      readThread: () => thread,
      startTurn: (_environmentId, input) => {
        calls.push({ step: "startTurn", input });
        thread = { pinned: false };
        return ok();
      },
      pinThread: (_environmentId, input) => {
        calls.push({ step: "pinThread", input });
        return pinFails ? failed() : ok();
      },
    });
    await expect(finishBot(client, input)).resolves.toEqual({
      environmentId,
      threadId: botThreadIdFor(projectId),
    });
    expect(calls.at(-1)).toEqual({ step: "report", input: "Couldn't pin the bot's thread" });
    pinFails = false;
    calls.length = 0;
    await finishBot(client, input);
    expect(calls.map((call) => call.step)).toEqual(["updateProject", "pinThread"]);
  });

  it("joins a run already finishing the same bot", async () => {
    const { client, calls } = fakeClient();
    const [first, second] = await Promise.all([
      finishBot(client, input),
      finishBot(client, { ...input, icon: null }),
    ]);
    expect(second).toBe(first);
    expect(calls.filter((call) => call.step === "writeFile")).toHaveLength(
      botFiles("Pomocnik").length,
    );
    expect(calls.filter((call) => call.step === "startTurn")).toHaveLength(1);
    // A later call, once the first is done, runs on its own.
    await finishBot(client, input);
    expect(calls.filter((call) => call.step === "startTurn")).toHaveLength(2);
  });

  it("skips a file that appeared after the first check", async () => {
    const { client, calls } = fakeClient({
      readMetadata: (_environmentId, paths) =>
        Promise.resolve(
          AsyncResult.success({
            entries: paths.map((path) =>
              paths.length === 1 && path.endsWith("/AGENTS.md")
                ? ({ kind: "file" } as never)
                : null,
            ),
          }),
        ),
    });
    await finishBot(client, input);
    const written = calls
      .filter((call) => call.step === "writeFile")
      .map((call) => (call.input as { relativePath: string }).relativePath);
    expect(written).not.toContain("AGENTS.md");
    expect(written).toHaveLength(botFiles("Pomocnik").length - 1);
  });

  it("asks the agent for a file it could not check again before writing", async () => {
    const { client, calls } = fakeClient({
      readMetadata: (_environmentId, paths) =>
        paths.length === 1
          ? Promise.resolve(AsyncResult.failure(Cause.fail(new Error("gone"))))
          : Promise.resolve(AsyncResult.success({ entries: paths.map(() => null) })),
    });
    await finishBot(client, input);
    expect(calls.filter((call) => call.step === "writeFile")).toEqual([]);
    const turn = calls.find((call) => call.step === "startTurn")?.input as {
      readonly message: { readonly text: string };
    };
    expect(turn.message.text).toContain("AGENTS.md");
  });

  it("explains a thread ID the server keeps for a deleted thread", async () => {
    const { client } = fakeClient({ startTurn: failWith(launchTaken) });
    await expect(finishBot(client, input)).rejects.toThrow("Archive this bot and add a new one");
  });

  it("opens and pins the thread another client started, which only the server lists yet", async () => {
    const threadId = botThreadIdFor(projectId);
    const { client, calls } = fakeClient({
      startTurn: failWith(launchTaken),
      readThreadTitles: () => Promise.resolve(AsyncResult.success({ [threadId]: "Pomocnik" })),
    });
    await expect(finishBot(client, input)).resolves.toEqual({ environmentId, threadId });
    expect(calls.at(-1)?.step).toBe("pinThread");
  });

  it("doesn't call the thread deleted when the server can't say", async () => {
    const { client } = fakeClient({
      startTurn: failWith(launchTaken),
      readThreadTitles: failWith(new Error("socket closed")),
    });
    const error = await finishBot(client, input).catch((cause: unknown) => cause);
    expect(String(error)).not.toContain("Archive this bot");
  });
});
