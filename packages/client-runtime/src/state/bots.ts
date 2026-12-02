import { type EnvironmentId, isListedThreadLineage } from "@t3tools/contracts";
import { foldLatinDiacritics } from "@t3tools/shared/path";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";

/** Bots live in `<T3 home>/boty/<slug>`. */
const BOTS_DIRECTORY_NAME = "boty";

const SEPARATOR = /[\\/]+/;

function pathSegments(path: string): string[] {
  return path.split(SEPARATOR).filter((segment) => segment.length > 0);
}

function pathSeparator(path: string): "/" | "\\" {
  return path.includes("/") || !path.includes("\\") ? "/" : "\\";
}

/**
 * The folder that holds an environment's bots. The server reports `<T3 home>/projects` as
 * `newProjectsRoot`; older or stripped configs omit it, and detection then falls back to the
 * `.t3/boty` folder shape.
 */
export function botsRootFor(newProjectsRoot: string | null | undefined): string | null {
  if (!newProjectsRoot) return null;
  const separator = pathSeparator(newProjectsRoot);
  const trimmed = newProjectsRoot.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut < 0) return null;
  return `${trimmed.slice(0, cut)}${separator}${BOTS_DIRECTORY_NAME}`;
}

function sameSegments(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

export function isBotProject(
  project: Pick<EnvironmentProject, "workspaceRoot">,
  botsRoot: string | null,
): boolean {
  const segments = pathSegments(project.workspaceRoot);
  if (segments.length < 2) return false;
  const parent = segments.slice(0, -1);
  if (botsRoot !== null) return sameSegments(parent, pathSegments(botsRoot));
  return parent.at(-1) === BOTS_DIRECTORY_NAME && parent.at(-2) === ".t3";
}

type BotThreadCandidate = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "createdAt"
  | "archivedAt"
  | "deletedAt"
  | "lineage"
  | "delegatedFrom"
  | "workflowRun"
>;

function isTopLevelThread(thread: BotThreadCandidate): boolean {
  return (
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.lineage.parentThreadId === null &&
    isListedThreadLineage(thread.lineage) &&
    thread.delegatedFrom == null &&
    thread.workflowRun == null
  );
}

function createdBefore(left: BotThreadCandidate, right: BotThreadCandidate): boolean {
  const leftMs = Date.parse(left.createdAt);
  const rightMs = Date.parse(right.createdAt);
  if (leftMs !== rightMs) return leftMs < rightMs;
  return left.id < right.id;
}

export interface Bot<TThread extends BotThreadCandidate = EnvironmentThreadShell> {
  readonly key: string;
  readonly project: EnvironmentProject;
  /** Null until the bot's first thread exists or loads. */
  readonly thread: TThread | null;
}

function projectKey(project: { environmentId: EnvironmentId; id: string }): string {
  return `${project.environmentId}:${project.id}`;
}

/** A bot's thread is the earliest-created top-level thread of its project. */
export function resolveBots<TThread extends BotThreadCandidate>(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly threads: ReadonlyArray<TThread>;
  readonly botsRootFor: (environmentId: EnvironmentId) => string | null;
}): Bot<TThread>[] {
  const botProjects = new Map<string, EnvironmentProject>();
  for (const project of input.projects) {
    if (project.archivedAt != null || project.isScratch) continue;
    if (isBotProject(project, input.botsRootFor(project.environmentId))) {
      botProjects.set(projectKey(project), project);
    }
  }
  if (botProjects.size === 0) return [];
  const threadByProject = new Map<string, TThread>();
  for (const thread of input.threads) {
    const key = `${thread.environmentId}:${thread.projectId}`;
    if (!botProjects.has(key) || !isTopLevelThread(thread)) continue;
    const current = threadByProject.get(key);
    if (current === undefined || createdBefore(thread, current)) threadByProject.set(key, thread);
  }
  return [...botProjects]
    .map(([key, project]) => ({ key, project, thread: threadByProject.get(key) ?? null }))
    .sort(
      (left, right) =>
        left.project.createdAt.localeCompare(right.project.createdAt) ||
        left.key.localeCompare(right.key),
    );
}

export function botThreadKeys(bots: ReadonlyArray<Bot<BotThreadCandidate>>): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const bot of bots) {
    if (bot.thread !== null) keys.add(`${bot.thread.environmentId}:${bot.thread.id}`);
  }
  return keys;
}

/** Thread lists leave out each bot's own thread; the bot strip stands in for it. */
export function withoutBotThreads<
  TThread extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(threads: ReadonlyArray<TThread>, keys: ReadonlySet<string>): ReadonlyArray<TThread> {
  if (keys.size === 0) return threads;
  return threads.filter((thread) => !keys.has(`${thread.environmentId}:${thread.id}`));
}

/** The bot's folder name, or null when the name has no letters or digits to make one from. */
export function botFolderName(name: string): string | null {
  const slug = foldLatinDiacritics(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return slug.length === 0 ? null : slug;
}

export function botWorkspaceRoot(botsRoot: string, folderName: string): string {
  return `${botsRoot.replace(/[\\/]+$/, "")}${pathSeparator(botsRoot)}${folderName}`;
}

/** Any project of the environment already at the folder, archived ones included. */
export function botFolderTaken(input: {
  readonly projects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "workspaceRoot">>;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}): boolean {
  const target = pathSegments(input.workspaceRoot);
  return input.projects.some(
    (project) =>
      project.environmentId === input.environmentId &&
      sameSegments(pathSegments(project.workspaceRoot), target),
  );
}

export function botAgentsFile(name: string): string {
  return `# Bot: ${name}

Jesteś botem-koordynatorem. Ten wątek żyje długo, więc oszczędzaj jego kontekst.

## Delegowanie

- Nie wykonuj sam obliczeń, długich operacji, analiz kodu ani implementacji.
- Każdą taką pracę zleć subagentowi albo nowemu wątkowi T3 w odpowiednim projekcie.
- Sam tylko przyjmujesz polecenia, rozdzielasz pracę, zbierasz wyniki i krótko raportujesz.

## Pamięć

- Folder \`pamiec/\` to twoja trwała pamięć. Każdy wpis to osobny dokument Markdown.
- Nazwa pliku: \`RRRR-MM-DD-krotki-slug.md\`.
- Każdy wpis zaczyna się od frontmattera z polami \`tytul\`, \`data\` i \`opis\` (jedno zdanie).
- Zapisuj wpis od razu po każdym istotnym ustaleniu, decyzji lub zmianie stanu.
- Na początku pracy i po kompresji kontekstu przejrzyj opisy wpisów i doczytaj tylko potrzebne.
`;
}

export const BOT_MEMORY_KEEP_FILE = "pamiec/.gitkeep";

export function botFirstMessage(name: string): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- the owner's prompt to the agent, kept in Polish
  return `Jesteś botem „${name}”. Przeczytaj AGENTS.md i potwierdź gotowość jednym zdaniem.`;
}
