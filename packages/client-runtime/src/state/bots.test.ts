import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  botFolderName,
  botFolderTaken,
  botsRootFor,
  botThreadKeys,
  botWorkspaceRoot,
  isBotProject,
  resolveBots,
  withoutBotThreads,
} from "./bots.ts";
import type { EnvironmentProject } from "./models.ts";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const BOTS_ROOT = "/home/me/.t3/boty";

function project(
  id: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    environmentId: local,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function thread(
  id: string,
  projectId: string,
  createdAt: string,
  overrides: Partial<{
    environmentId: EnvironmentId;
    archivedAt: string | null;
    deletedAt: string | null;
    parentThreadId: ThreadId | null;
    relationshipToParent: "fork" | "subagent" | null;
    sideChat: boolean;
    delegated: boolean;
  }> = {},
) {
  return {
    environmentId: overrides.environmentId ?? local,
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    createdAt,
    archivedAt: overrides.archivedAt ?? null,
    deletedAt: overrides.deletedAt ?? null,
    lineage: {
      rootThreadId: ThreadId.make(id),
      parentThreadId: overrides.parentThreadId ?? null,
      relationshipToParent: overrides.relationshipToParent ?? null,
      ...(overrides.sideChat ? { sideChat: true } : {}),
    },
    delegatedFrom: overrides.delegated
      ? { environmentId: remote, threadId: ThreadId.make("parent"), title: "Parent" }
      : null,
    workflowRun: null,
  };
}

describe("bot detection", () => {
  it("puts the bots folder beside the projects folder of the T3 home", () => {
    expect(botsRootFor("/home/me/.t3/projects")).toBe(BOTS_ROOT);
    expect(botsRootFor("/srv/t3home/projects/")).toBe("/srv/t3home/boty");
    expect(botsRootFor("C:\\Users\\me\\.t3\\projects")).toBe("C:\\Users\\me\\.t3\\boty");
    expect(botsRootFor(undefined)).toBeNull();
  });

  it("matches only projects directly inside the bots folder", () => {
    expect(isBotProject(project("a", "/home/me/.t3/boty/helper"), BOTS_ROOT)).toBe(true);
    expect(isBotProject(project("a", "/home/me/.t3/boty/helper/"), BOTS_ROOT)).toBe(true);
    expect(isBotProject(project("a", "/home/me/.t3/boty/helper/sub"), BOTS_ROOT)).toBe(false);
    expect(isBotProject(project("a", "/home/me/.t3/projects/helper"), BOTS_ROOT)).toBe(false);
    expect(isBotProject(project("a", "/home/me/.t3/boty"), BOTS_ROOT)).toBe(false);
  });

  it("uses the known T3 home over the folder shape", () => {
    expect(isBotProject(project("a", "/srv/t3home/boty/helper"), "/srv/t3home/boty")).toBe(true);
    expect(isBotProject(project("a", "/home/me/.t3/boty/helper"), "/srv/t3home/boty")).toBe(false);
  });

  it("falls back to a .t3/boty parent when the T3 home is unknown", () => {
    expect(isBotProject(project("a", "/home/other/.t3/boty/helper"), null)).toBe(true);
    expect(isBotProject(project("a", "C:\\Users\\me\\.t3\\boty\\helper"), null)).toBe(true);
    expect(isBotProject(project("a", "/home/other/code/boty/helper"), null)).toBe(false);
  });
});

describe("resolveBots", () => {
  const botsRootFor = (environmentId: EnvironmentId) =>
    environmentId === local ? BOTS_ROOT : "/remote/.t3/boty";

  it("picks the earliest top-level thread of each bot project", () => {
    const bots = resolveBots({
      projects: [
        project("bot", `${BOTS_ROOT}/helper`),
        project("code", "/home/me/.t3/projects/code"),
      ],
      threads: [
        thread("later", "bot", "2026-02-02T00:00:00.000Z"),
        thread("earliest", "bot", "2026-02-01T00:00:00.000Z"),
        thread("subagent", "bot", "2026-01-01T00:00:00.000Z", {
          relationshipToParent: "subagent",
          parentThreadId: ThreadId.make("earliest"),
        }),
        thread("fork", "bot", "2026-01-02T00:00:00.000Z", {
          relationshipToParent: "fork",
          parentThreadId: ThreadId.make("earliest"),
        }),
        thread("side", "bot", "2026-01-03T00:00:00.000Z", { sideChat: true }),
        thread("delegated", "bot", "2026-01-04T00:00:00.000Z", { delegated: true }),
        thread("archived", "bot", "2026-01-05T00:00:00.000Z", {
          archivedAt: "2026-01-06T00:00:00.000Z",
        }),
        thread("deleted", "bot", "2026-01-05T00:00:00.000Z", {
          deletedAt: "2026-01-06T00:00:00.000Z",
        }),
        thread("code-thread", "code", "2025-01-01T00:00:00.000Z"),
      ],
      botsRootFor,
    });
    expect(bots.map((bot) => [bot.project.id, bot.thread?.id ?? null])).toEqual([
      ["bot", "earliest"],
    ]);
  });

  it("keeps a bot without a thread and skips archived bot projects", () => {
    const bots = resolveBots({
      projects: [
        project("fresh", `${BOTS_ROOT}/fresh`),
        project("gone", `${BOTS_ROOT}/gone`, { archivedAt: "2026-01-02T00:00:00.000Z" }),
      ],
      threads: [],
      botsRootFor,
    });
    expect(bots.map((bot) => [bot.project.id, bot.thread])).toEqual([["fresh", null]]);
  });

  it("finds bots in every environment by that environment's home", () => {
    const bots = resolveBots({
      projects: [
        project("here", `${BOTS_ROOT}/here`, { createdAt: "2026-01-02T00:00:00.000Z" }),
        project("there", "/remote/.t3/boty/there", { environmentId: remote }),
        project("wrong-home", `${BOTS_ROOT}/wrong`, { environmentId: remote }),
      ],
      threads: [
        thread("there-thread", "there", "2026-01-01T00:00:00.000Z", { environmentId: remote }),
      ],
      botsRootFor,
    });
    expect(bots.map((bot) => [bot.key, bot.thread?.id ?? null])).toEqual([
      ["remote:there", "there-thread"],
      ["local:here", null],
    ]);
  });
});

describe("withoutBotThreads", () => {
  it("drops only each bot's own thread from a list", () => {
    const threads = [
      thread("bot-thread", "bot", "2026-01-01T00:00:00.000Z"),
      thread("second", "bot", "2026-01-02T00:00:00.000Z"),
      thread("other", "code", "2026-01-01T00:00:00.000Z"),
    ];
    const bots = resolveBots({
      projects: [project("bot", `${BOTS_ROOT}/helper`), project("code", "/work/code")],
      threads,
      botsRootFor: () => BOTS_ROOT,
    });
    expect(withoutBotThreads(threads, botThreadKeys(bots)).map((entry) => entry.id)).toEqual([
      "second",
      "other",
    ]);
  });

  it("returns the same list when there are no bots", () => {
    const threads = [thread("other", "code", "2026-01-01T00:00:00.000Z")];
    expect(withoutBotThreads(threads, new Set())).toBe(threads);
  });
});

describe("bot folders", () => {
  it("makes a folder name from the bot name", () => {
    expect(botFolderName("Asystent Łódź")).toBe("asystent-lodz");
    expect(botFolderName("  Mail -- bot!  ")).toBe("mail-bot");
    expect(botFolderName("🤖")).toBeNull();
  });

  it("joins the folder with the bots root's separator", () => {
    expect(botWorkspaceRoot(`${BOTS_ROOT}/`, "mail")).toBe(`${BOTS_ROOT}/mail`);
    expect(botWorkspaceRoot("C:\\t3\\boty", "mail")).toBe("C:\\t3\\boty\\mail");
  });

  it("refuses a folder an environment's project already uses", () => {
    const projects = [
      project("mail", `${BOTS_ROOT}/mail`, { archivedAt: "2026-01-02T00:00:00.000Z" }),
    ];
    expect(
      botFolderTaken({ projects, environmentId: local, workspaceRoot: `${BOTS_ROOT}/mail/` }),
    ).toBe(true);
    expect(
      botFolderTaken({ projects, environmentId: remote, workspaceRoot: `${BOTS_ROOT}/mail` }),
    ).toBe(false);
    expect(
      botFolderTaken({ projects, environmentId: local, workspaceRoot: `${BOTS_ROOT}/news` }),
    ).toBe(false);
  });
});
