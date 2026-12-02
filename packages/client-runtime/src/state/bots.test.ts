// @effect-diagnostics nodeBuiltinImport:off - The hook tests hash the files and run Python on the hook.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { botClaudeMemoryHook, botClaudeSettings } from "./botClaudeHooks.ts";
import { botSearchTool } from "./botSearchTool.ts";
import {
  botFilePlan,
  botFiles,
  botFolderInUse,
  botFolderName,
  botFolderTaken,
  botsRootFor,
  botThreadIdFor,
  botThreadKeys,
  botThreadLookupAction,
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

function thread(id: string, environmentId = local) {
  return { environmentId, id: ThreadId.make(id) };
}

describe("bot detection", () => {
  it("puts the bots folder beside the projects folder of the T3 home", () => {
    expect(botsRootFor("/home/me/.t3/projects")).toBe(BOTS_ROOT);
    expect(botsRootFor("/srv/t3home/projects/")).toBe("/srv/t3home/boty");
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
    expect(isBotProject(project("a", "/home/other/code/boty/helper"), null)).toBe(false);
  });

  it("treats a backslash as part of a folder name, not a separator", () => {
    expect(isBotProject(project("a", "/home/me/.t3/boty\\helper"), BOTS_ROOT)).toBe(false);
    expect(isBotProject(project("a", "/home/me/.t3/boty\\helper"), null)).toBe(false);
    expect(isBotProject(project("a", "/home/me/.t3\\boty/helper"), null)).toBe(false);
    expect(isBotProject(project("a", "/home/me/.t3/boty/a\\b"), BOTS_ROOT)).toBe(true);
    expect(botsRootFor("C:\\Users\\me\\.t3\\projects")).toBeNull();
  });
});

describe("resolveBots", () => {
  const botsRootFor = (environmentId: EnvironmentId) =>
    environmentId === local ? BOTS_ROOT : "/remote/.t3/boty";

  it("gives each bot project the thread id that follows from its project id", () => {
    const bots = resolveBots({
      projects: [
        project("bot", `${BOTS_ROOT}/helper`),
        project("code", "/home/me/.t3/projects/code"),
      ],
      botsRootFor,
    });
    expect(bots.map((bot) => [bot.project.id, bot.threadId])).toEqual([
      ["bot", botThreadIdFor(ProjectId.make("bot"))],
    ]);
    expect(botThreadIdFor(ProjectId.make("bot"))).toBe("bot-bot");
  });

  it("skips archived bot projects", () => {
    const bots = resolveBots({
      projects: [
        project("fresh", `${BOTS_ROOT}/fresh`),
        project("gone", `${BOTS_ROOT}/gone`, { archivedAt: "2026-01-02T00:00:00.000Z" }),
      ],
      botsRootFor,
    });
    expect(bots.map((bot) => bot.project.id)).toEqual(["fresh"]);
  });

  it("finds bots in every environment by that environment's home", () => {
    const bots = resolveBots({
      projects: [
        project("here", `${BOTS_ROOT}/here`, { createdAt: "2026-01-02T00:00:00.000Z" }),
        project("there", "/remote/.t3/boty/there", { environmentId: remote }),
        project("wrong-home", `${BOTS_ROOT}/wrong`, { environmentId: remote }),
      ],
      botsRootFor,
    });
    expect(bots.map((bot) => bot.key)).toEqual(["remote:there", "local:here"]);
  });
});

describe("withoutBotThreads", () => {
  const bots = resolveBots({
    projects: [project("bot", `${BOTS_ROOT}/helper`), project("code", "/work/code")],
    botsRootFor: () => BOTS_ROOT,
  });
  const keys = botThreadKeys(bots);

  it("drops only the bot's own thread, never another thread of the bot project", () => {
    const threads = [
      thread("earlier-in-bot-project"),
      thread(botThreadIdFor(ProjectId.make("bot"))),
      thread("second-in-bot-project"),
      thread("other"),
    ];
    expect(withoutBotThreads(threads, keys).map((entry) => entry.id)).toEqual([
      "earlier-in-bot-project",
      "second-in-bot-project",
      "other",
    ]);
  });

  it("keeps the bot thread of another environment", () => {
    const threads = [thread(botThreadIdFor(ProjectId.make("bot")), remote)];
    expect(withoutBotThreads(threads, keys)).toBe(threads);
  });

  it("hides nothing and returns the same list when the bot's thread is not loaded", () => {
    const threads = [thread("earlier-in-bot-project"), thread("other")];
    expect(keys.size).toBe(1);
    expect(withoutBotThreads(threads, keys)).toBe(threads);
  });

  it("returns the same list when there are no bots", () => {
    const threads = [thread("other")];
    expect(withoutBotThreads(threads, new Set())).toBe(threads);
  });
});

describe("bot folders", () => {
  it("makes a folder name from the bot name", () => {
    expect(botFolderName("Asystent Łódź")).toBe("asystent-lodz");
    expect(botFolderName("  Mail -- bot!  ")).toBe("mail-bot");
    expect(botFolderName("🤖")).toBeNull();
  });

  it("joins the folder to the bots root", () => {
    expect(botWorkspaceRoot(`${BOTS_ROOT}/`, "mail")).toBe(`${BOTS_ROOT}/mail`);
    expect(botWorkspaceRoot(BOTS_ROOT, "mail")).toBe(`${BOTS_ROOT}/mail`);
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

  it("refuses a folder that already exists on disk", () => {
    const free = { projects: [], environmentId: local, workspaceRoot: `${BOTS_ROOT}/mail` };
    expect(botFolderInUse({ ...free, onDisk: null })).toBe(false);
    expect(botFolderInUse({ ...free, onDisk: { kind: "directory" } })).toBe(true);
    expect(botFolderInUse({ ...free, onDisk: { kind: "file" } })).toBe(true);
    expect(botFolderInUse({ ...free, onDisk: { kind: "other" } })).toBe(true);
    expect(
      botFolderInUse({ ...free, projects: [project("mail", `${BOTS_ROOT}/mail`)], onDisk: null }),
    ).toBe(true);
  });
});

describe("bot thread lookup", () => {
  const threadId = ThreadId.make("bot-mail");

  it("opens a thread the server lists, archived ones included", () => {
    expect(botThreadLookupAction(threadId, { [threadId]: "Mail" })).toBe("open");
  });

  it("finishes setup when the server does not list the thread", () => {
    expect(botThreadLookupAction(threadId, {})).toBe("finish");
    expect(botThreadLookupAction(threadId, { [ThreadId.make("other")]: "Other" })).toBe("finish");
  });

  it("does nothing on a failed read", () => {
    expect(botThreadLookupAction(threadId, null)).toBe("error");
  });
});

describe("bot file plan", () => {
  const files = ["AGENTS.md", "pamiec/.gitkeep"];
  const file = { kind: "file" } as const;

  it("writes only files known to be missing", () => {
    expect(botFilePlan({ files, onDisk: [null, null], canWrite: true })).toEqual({
      write: files,
      fallback: [],
    });
    expect(botFilePlan({ files, onDisk: [file, null], canWrite: true })).toEqual({
      write: ["pamiec/.gitkeep"],
      fallback: [],
    });
  });

  it("leaves files known to exist out of the fallback when the client cannot write", () => {
    expect(botFilePlan({ files, onDisk: [file, null], canWrite: false })).toEqual({
      write: [],
      fallback: ["pamiec/.gitkeep"],
    });
    expect(botFilePlan({ files, onDisk: [file, file], canWrite: false })).toEqual({
      write: [],
      fallback: [],
    });
  });

  it("hands every file to the agent when the metadata could not be read", () => {
    expect(botFilePlan({ files, onDisk: null, canWrite: true })).toEqual({
      write: [],
      fallback: files,
    });
  });
});

describe("bot files", () => {
  const sha256 = (text: string) =>
    NodeCrypto.createHash("sha256").update(text, "utf8").digest("hex");
  const hasPython =
    NodeChildProcess.spawnSync("python3", ["-I", "-c", ""], { stdio: "ignore" }).status === 0;
  const hasFts5 =
    hasPython &&
    NodeChildProcess.spawnSync(
      "python3",
      [
        "-I",
        "-c",
        "import sqlite3; sqlite3.connect(':memory:').execute('create virtual table t using fts5(x)')",
      ],
      { stdio: "ignore" },
    ).status === 0;

  it("lists the instructions, the memory folder, the Claude memory hooks and the search tool", () => {
    expect(botFiles("Cosmos")).toEqual([
      { relativePath: "AGENTS.md", contents: expect.stringContaining("# Bot: Cosmos") },
      { relativePath: "pamiec/.gitkeep", contents: "" },
      { relativePath: ".claude/settings.json", contents: botClaudeSettings },
      { relativePath: ".claude/hooks/pamiec.py", contents: botClaudeMemoryHook },
      { relativePath: "narzedzia/szukaj.py", contents: botSearchTool },
    ]);
  });

  it("writes the search tool only when it is missing", () => {
    const files = botFiles("Cosmos");
    const file = { kind: "file" } as const;
    const onDisk = files.map((entry) =>
      entry.relativePath === "narzedzia/szukaj.py" ? null : file,
    );
    expect(botFilePlan({ files, onDisk, canWrite: true })).toEqual({
      write: [{ relativePath: "narzedzia/szukaj.py", contents: botSearchTool }],
      fallback: [],
    });
    expect(botFilePlan({ files, onDisk: files.map(() => file), canWrite: true })).toEqual({
      write: [],
      fallback: [],
    });
  });

  it("writes only the hook files that are missing", () => {
    const files = botFiles("Cosmos");
    const file = { kind: "file" } as const;
    const onDisk = files.map((entry) =>
      entry.relativePath === ".claude/hooks/pamiec.py" ? null : file,
    );
    expect(botFilePlan({ files, onDisk, canWrite: true })).toEqual({
      write: [{ relativePath: ".claude/hooks/pamiec.py", contents: botClaudeMemoryHook }],
      fallback: [],
    });
  });

  it("asks the bot to keep its current-state entry short", () => {
    const [agents] = botFiles("Cosmos");
    expect(agents.contents).toContain(
      "- Trzymaj `stan-biezacy.md` krótki (najwyżej ok. 8 tys. znaków); szczegóły przenoś do osobnych wpisów.\n",
    );
  });

  it("points the bot to the search tool after the current-state rule", () => {
    const [agents] = botFiles("Cosmos");
    const rule =
      '- Jeśli jest `narzedzia/szukaj.py`, do szukania konkretów w pamięci używaj `python3 -I narzedzia/szukaj.py "słowa kluczowe"` (podawaj też synonimy i inne formy słów) i doczytuj tylko wskazane sekcje `plik:linia`.\n';
    const currentState = "przeczytaj najpierw `stan-biezacy.md`";
    expect(agents.contents).toContain(rule);
    expect(agents.contents).toContain(currentState);
    expect(agents.contents.indexOf(rule)).toBeGreaterThan(agents.contents.indexOf(currentState));
  });

  it("keeps the Claude settings valid, with the compaction window and the hooks", () => {
    const settings = JSON.parse(botClaudeSettings) as Record<string, unknown>;
    expect(settings).toHaveProperty("autoCompactWindow");
    expect(settings).toHaveProperty("hooks");
    expect(Object.keys(settings.hooks as object)).toEqual([
      "SessionStart",
      "PreCompact",
      "UserPromptSubmit",
    ]);
  });

  // The sums of the reference files the hooks were tested with. Update them with the constants.
  it("embeds the hook files without losing a character", () => {
    expect(sha256(botClaudeSettings)).toBe(
      "6c32dbe200d216f8cc91986c6fe9f920eb25dcfa9905d988c7b96b4038cd0ac1",
    );
    expect(sha256(botClaudeMemoryHook)).toBe(
      "29a44aaf184b9438c7ed1916d5e733de0e00ddeb6ba81a6c83705827fbbefbb1",
    );
    expect(sha256(botSearchTool)).toBe(
      "a951f3d87f40f9c9dd234ee5a8725cee318b16bb4760181b0f9635d593d85395",
    );
  });

  it.skipIf(!hasPython)("embeds a memory hook that Python compiles", () => {
    const compiled = NodeChildProcess.spawnSync(
      "python3",
      ["-I", "-c", "import sys; compile(sys.stdin.read(), 'pamiec.py', 'exec')"],
      { input: botClaudeMemoryHook, encoding: "utf8" },
    );
    expect(compiled.stderr).toBe("");
    expect(compiled.status).toBe(0);
  });

  it.skipIf(!hasFts5)("keeps the search index out of the memory hook's entry list", () => {
    const bot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bot-"));
    try {
      for (const file of botFiles("Cosmos")) {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(bot, file.relativePath)), {
          recursive: true,
        });
        NodeFS.writeFileSync(NodePath.join(bot, file.relativePath), file.contents);
      }
      const entry =
        "---\ntytul: Wpis\ndata: 2026-12-02\nopis: Ustalenie o kompakcji.\n---\n\nTreść.\n";
      NodeFS.writeFileSync(NodePath.join(bot, "pamiec", "2026-12-02-wpis.md"), entry);
      NodeFS.writeFileSync(NodePath.join(bot, "pamiec", "stan-biezacy.md"), "Stan.\n");
      const search = NodeChildProcess.spawnSync(
        "python3",
        ["-I", NodePath.join(bot, "narzedzia", "szukaj.py"), "kompakcja"],
        { encoding: "utf8" },
      );
      expect(search.status).toBe(0);
      expect(search.stdout).toContain("2026-12-02-wpis.md:");
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        NodeFS.writeFileSync(NodePath.join(bot, "pamiec", `.indeks.sqlite${suffix}`), "");
      }
      expect(NodeFS.existsSync(NodePath.join(bot, "pamiec", ".indeks.sqlite"))).toBe(true);
      const hook = NodeChildProcess.spawnSync(
        "python3",
        ["-I", NodePath.join(bot, ".claude", "hooks", "pamiec.py"), "session-start"],
        { input: "{}", encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: bot } },
      );
      expect(hook.status).toBe(0);
      expect(hook.stdout).toContain("2026-12-02-wpis.md");
      expect(hook.stdout).not.toContain("indeks");
    } finally {
      NodeFS.rmSync(bot, { recursive: true, force: true });
    }
  });
});
