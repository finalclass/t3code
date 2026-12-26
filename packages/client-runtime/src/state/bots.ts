import { type EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { FilesystemEntryMetadata } from "@t3tools/contracts/filesystem";
import { foldLatinDiacritics } from "@t3tools/shared/path";

import {
  BOT_CLAUDE_MEMORY_HOOK_FILE,
  BOT_CLAUDE_SETTINGS_FILE,
  botClaudeMemoryHook,
  botClaudeSettings,
} from "./botClaudeHooks.ts";
import { BOT_SEARCH_TOOL_FILE, botSearchTool } from "./botSearchTool.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";

export { BOT_SEARCH_TOOL_FILE };

/** Bots live in `<T3 home>/boty/<slug>`. */
const BOTS_DIRECTORY_NAME = "boty";

// POSIX only: a backslash is an ordinary character in a Linux folder name.
function pathSegments(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

/**
 * The folder that holds an environment's bots. The server reports `<T3 home>/projects` as
 * `newProjectsRoot`; older or stripped configs omit it, and detection then falls back to the
 * `.t3/boty` folder shape.
 */
export function botsRootFor(newProjectsRoot: string | null | undefined): string | null {
  if (!newProjectsRoot) return null;
  const trimmed = newProjectsRoot.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  if (cut < 0) return null;
  return `${trimmed.slice(0, cut)}/${BOTS_DIRECTORY_NAME}`;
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

/**
 * The bot's own thread. Add bot creates the project and its thread with client-made ids, so the
 * thread id follows from the project id and no other thread of the project can be taken for it.
 */
export function botThreadIdFor(projectId: ProjectId): ThreadId {
  return ThreadId.make(`bot-${projectId}`);
}

/**
 * What a click on a bot whose thread shell is not loaded does, from the server's titles for the
 * bot's thread id (null when the read failed). Archived threads are listed; deleted ones and a
 * thread setup never started are not.
 */
export function botThreadLookupAction(
  threadId: ThreadId,
  titles: Readonly<Record<string, string>> | null,
): "open" | "finish" | "error" {
  if (titles === null) return "error";
  return Object.hasOwn(titles, threadId) ? "open" : "finish";
}

export interface Bot {
  readonly key: string;
  readonly project: EnvironmentProject;
  readonly threadId: ThreadId;
}

function projectKey(project: { environmentId: EnvironmentId; id: string }): string {
  return `${project.environmentId}:${project.id}`;
}

export function resolveBots(input: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly botsRootFor: (environmentId: EnvironmentId) => string | null;
}): Bot[] {
  return input.projects
    .filter(
      (project) =>
        project.archivedAt == null &&
        !project.isScratch &&
        isBotProject(project, input.botsRootFor(project.environmentId)),
    )
    .map((project) => ({
      key: projectKey(project),
      project,
      threadId: botThreadIdFor(project.id),
    }))
    .sort(
      (left, right) =>
        left.project.createdAt.localeCompare(right.project.createdAt) ||
        left.key.localeCompare(right.key),
    );
}

export function botThreadKeys(bots: ReadonlyArray<Bot>): ReadonlySet<string> {
  return new Set(bots.map((bot) => `${bot.project.environmentId}:${bot.threadId}`));
}

/** Thread lists leave out each bot's own thread; the bot strip stands in for it. */
export function withoutBotThreads<
  TThread extends Pick<EnvironmentThreadShell, "environmentId" | "id">,
>(threads: ReadonlyArray<TThread>, keys: ReadonlySet<string>): ReadonlyArray<TThread> {
  const isBotThread = (thread: TThread) => keys.has(`${thread.environmentId}:${thread.id}`);
  if (keys.size === 0 || !threads.some(isBotThread)) return threads;
  return threads.filter((thread) => !isBotThread(thread));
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
  return `${botsRoot.replace(/\/+$/, "")}/${folderName}`;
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

/**
 * Whether a new bot must not use the folder: a project already uses it, or something is on disk
 * there (`onDisk` is `filesystem.getMetadata`'s entry, null when nothing is there). Creating a
 * project accepts an existing folder and writing the bot's files would overwrite what it holds.
 */
export function botFolderInUse(input: {
  readonly projects: ReadonlyArray<Pick<EnvironmentProject, "environmentId" | "workspaceRoot">>;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly onDisk: FilesystemEntryMetadata | null;
}): boolean {
  return input.onDisk !== null || botFolderTaken(input);
}

/**
 * Which bot files the client writes and which the first message leaves to the agent. `onDisk` is
 * `filesystem.getMetadata`'s entries in `files` order, null when they could not be read. A file
 * known to exist is left alone; one not known to be missing is never written by the client.
 */
export function botFilePlan<F>(input: {
  readonly files: ReadonlyArray<F>;
  readonly onDisk: ReadonlyArray<FilesystemEntryMetadata | null> | null;
  readonly canWrite: boolean;
}): { readonly write: F[]; readonly fallback: F[] } {
  const write: F[] = [];
  const fallback: F[] = [];
  for (const [index, file] of input.files.entries()) {
    const entry = input.onDisk?.[index];
    if (entry) continue;
    if (input.canWrite && entry === null) write.push(file);
    else fallback.push(file);
  }
  return { write, fallback };
}

const BOT_MEMORY_KEEP_FILE = "pamiec/.gitkeep";

export function botFiles(name: string) {
  return [
    { relativePath: "AGENTS.md", contents: botAgentsFile(name) },
    { relativePath: BOT_MEMORY_KEEP_FILE, contents: "" },
    { relativePath: BOT_CLAUDE_SETTINGS_FILE, contents: botClaudeSettings },
    { relativePath: BOT_CLAUDE_MEMORY_HOOK_FILE, contents: botClaudeMemoryHook },
    { relativePath: BOT_SEARCH_TOOL_FILE, contents: botSearchTool },
  ] as const;
}

function botAgentsFile(name: string): string {
  return `# Bot: ${name}

Jesteś botem-koordynatorem. Ten wątek żyje długo, więc oszczędzaj jego kontekst.

## Delegowanie

- Nie wykonuj sam obliczeń, długich operacji, analiz kodu ani implementacji.
- Każdą taką pracę zleć subagentowi. Nie zakładaj do niej nowych wątków T3.
- Nowy wątek T3 zakładaj tylko wtedy, gdy użytkownik wyraźnie o niego poprosi.
- Sam tylko przyjmujesz polecenia, rozdzielasz pracę, zbierasz wyniki i krótko raportujesz.

## Monitorowanie i czekanie

- Pilnowanie wątku, PR-a, wdrożenia albo innego stanu to nie jest praca do delegowania.
- Uruchom do tego polecenie w tle w tym wątku i wróć do sprawy, gdy da znać.
- Nie zakładaj do monitorowania subagenta ani nowego wątku.

## Ciche rutyny

- Rutynę, której pusty przebieg ma nie być widoczny, oznacz w prompcie \`schedule_task\` dopiskiem: „[[cicha-rutyna]] Jeśli sprawdzenie się powiodło i nie ma nic nowego, odpowiedz wyłącznie [[nic-nowego]], bez żadnego innego tekstu. Jeśli sprawdzenia nie udało się wykonać, napisz o tym normalnie.”
- Gdy w takiej rutynie sprawdzenie się powiedzie i nic nowego nie ma, odpowiedz dokładnie \`[[nic-nowego]]\`, bez żadnego innego tekstu. Gdy sprawdzenia nie udało się wykonać, napisz o tym normalnie. Każda inna odpowiedź jest widoczna jak zwykle.

## Pamięć

- Folder \`pamiec/\` to twoja trwała pamięć. Każdy wpis to osobny dokument Markdown.
- Nazwa pliku: \`RRRR-MM-DD-krotki-slug.md\`.
- Każdy wpis zaczyna się od frontmattera z polami \`tytul\`, \`data\` i \`opis\` (jedno zdanie).
- Zapisuj wpis od razu po każdym istotnym ustaleniu, decyzji lub zmianie stanu.
- Prowadź wpis \`pamiec/stan-biezacy.md\` (jedyny bez daty w nazwie): bieżący stan pracy, otwarte sprawy, pytania czekające na użytkownika i następny krok. Aktualizuj go po każdej istotnej zmianie.
- Trzymaj \`stan-biezacy.md\` krótki (najwyżej ok. 8 tys. znaków); szczegóły przenoś do osobnych wpisów.
- Na początku pracy i po kompresji kontekstu przeczytaj najpierw \`stan-biezacy.md\`, potem przejrzyj opisy pozostałych wpisów i doczytaj tylko potrzebne.
- Jeśli jest \`narzedzia/szukaj.py\`, do szukania konkretów w pamięci używaj \`python3 -IB narzedzia/szukaj.py "słowa kluczowe"\` (podawaj też synonimy i inne formy słów) i doczytuj tylko wskazane sekcje \`plik:linia\`.
`;
}

export function botFirstMessage(name: string): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- the owner's prompt to the agent, kept in Polish
  return `Jesteś botem „${name}”. Przeczytaj AGENTS.md i potwierdź gotowość jednym zdaniem.`;
}
