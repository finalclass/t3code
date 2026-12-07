// Fork: bots (see FORK.md). The Add bot steps against a fake client, with no server.
import {
  EnvironmentId,
  MessageId,
  type ModelSelection,
  ProjectId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { type AddBotClient, createBotProject, finishBot } from "./addBot.ts";
import { botFiles, botFirstMessage, botThreadIdFor } from "./bots.ts";
import type { EnvironmentProject } from "./models.ts";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const modelSelection = { provider: "codex", model: "gpt-test" } as unknown as ModelSelection;
const ok = () => Promise.resolve(AsyncResult.success<unknown, unknown>(undefined));
const failed = () =>
  Promise.resolve(AsyncResult.failure<unknown, unknown>(Cause.fail(new Error("refused"))));

function fakeClient(overrides: Partial<AddBotClient> = {}) {
  const calls: Array<{ readonly step: string; readonly input: unknown }> = [];
  const record =
    (step: string, result: typeof ok = ok) =>
    (_environmentId: EnvironmentId, input: unknown) => {
      calls.push({ step, input });
      return result();
    };
  const client: AddBotClient = {
    m: ((message: string) => message) as unknown as AddBotClient["m"],
    readProjects: () => [],
    readNewProjectsRoot: () => "/home/u/.t3/projects",
    hasScope: () => true,
    waitForProject: (ref) =>
      Promise.resolve({
        id: ref.projectId,
        environmentId: ref.environmentId,
        workspaceRoot: "/home/u/.t3/boty/pomocnik",
      } as unknown as EnvironmentProject),
    hasThread: () => false,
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
    const created = await createBotProject(client, { name: " Pomocnik ", environmentId });
    expect(created).toEqual({ environmentId, projectId });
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

  it("only sets the icon when the bot's thread already exists", async () => {
    const { client, calls } = fakeClient({ hasThread: (_ref: ScopedThreadRef) => true });
    await finishBot(client, input);
    expect(calls.map((call) => call.step)).toEqual(["updateProject"]);
  });

  it("reports a failed pin and still returns the thread", async () => {
    const { client, calls } = fakeClient({ pinThread: failed });
    await finishBot(client, input);
    expect(calls.at(-1)).toEqual({ step: "report", input: "Couldn't pin the bot's thread" });
  });
});
