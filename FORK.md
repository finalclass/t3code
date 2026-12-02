# Private fork: bots

This fork is upstream T3 Code v0.1.13 plus one client-only patch. The patch adds **bots**: long-lived
coordinator threads that sit as one row of icons above the sidebar thread list. The server,
`packages/contracts`, the wire protocol and server-side persistence are untouched. The patched web
client runs against an unmodified v0.1.13 server.

## What it does

- **Bot strip.** A single, horizontally scrolling row of icons sits above Pinned in the sidebar.
  - Click opens the bot's thread. Right-click opens the bot's project settings.
  - The tooltip shows the bot name, plus the environment when more than one is connected.
  - The open bot is highlighted, including while one of its child threads is open.
  - A dot shows status, using the same logic as sidebar folders: blue = working, amber = needs you,
    green = finished and unread, red = failed.
  - The last icon is `+` (Add bot). With no bots, the strip is not rendered at all.
- **Bot threads stay out of the list.** A bot's own thread is removed from Pinned, Active, Working,
  Snoozed, Settled and their counts. The strip shows it whatever its state. Other threads in a bot
  project, such as its delegated children, stay in the list as usual.
- **Project filter.** The sidebar's project filter does not offer bot projects. Bots stay reachable
  from Settings → Projects, or by right-clicking the icon.
- **Add bot.** The dialog opens from the strip's `+` or from the command palette entry "Add bot". It
  asks for a name, an icon (the stock project icon picker) and an environment (the stock environment
  list, primary first). On submit it, in order:
  1. Creates the project at `<T3 home>/boty/<slug>`, refusing a slug that a project in that
     environment already uses.
  2. Sets the icon.
  3. Writes `AGENTS.md` (Polish template) and `pamiec/.gitkeep` through the `projects.writeFile`
     RPC. If the client lacks filesystem write scope or a write fails, it does not write the files;
     instead it appends the file contents to the first message and asks the agent to create them.
  4. Starts a thread with the default model and the message
     `Jesteś botem „<nazwa>”. Przeczytaj AGENTS.md i potwierdź gotowość jednym zdaniem.`
  5. Pins that thread and opens it.

  Only existing client commands are used.

## How a bot is detected

A bot is a project whose workspace root is directly inside `<T3 home>/boty`. The logic is in
`packages/client-runtime/src/state/bots.ts` and is pure and unit-tested in `bots.test.ts`.

- **T3 home.** Each environment's `serverConfig.newProjectsRoot` is `<T3 home>/projects`, so the
  bots root is its sibling `boty` (`botsRootFor`). When an environment does not report
  `newProjectsRoot`, `isBotProject` falls back to the folder shape: the parent folder is `boty` and
  its parent is `.t3`.
- **The bot's thread** is the earliest-created top-level thread of the project. A top-level thread is
  not archived, not deleted, not a subagent, fork or side chat, not delegated, and not a workflow run
  (`resolveBots`).
- **Name and icon.** The bot's name is the project title, and its icon is the project icon. Both are
  edited in project settings.

The bot's thread is pinned when it is created. Shell snapshots drop older settled threads unless they
are pinned, and pinning keeps the bot in the strip after it settles. The pin is invisible because bot
threads are filtered out of Pinned.

## Files

New files (all of the logic):

- `packages/client-runtime/src/state/bots.ts`, `bots.test.ts`: detection, thread choice, folder
  names, templates.
- `apps/web/src/components/bots/useBots.ts`: hooks that feed the sidebar and strip.
- `apps/web/src/components/bots/BotStrip.tsx`: the icon row.
- `apps/web/src/components/bots/AddBotDialog.tsx`: the dialog and its open/close store.
- `apps/web/src/components/bots/createBot.ts`: the create sequence and default-model choice.
- `apps/web/src/components/bots/addBotPaletteItem.tsx`: the command palette entry.

Upstream files touched (keep these in mind when rebasing):

| File                                         | Lines   | Why                                                                                                                                                                                                                                            |
| -------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/components/Sidebar.tsx`        | +5 / −2 | Two imports. Wraps `useQuietThreadShells()` with `useWithoutBotThreads` to hide bot threads from every section and count. Wraps `projectGroups` with `withoutBotGroups` in the project filter. Renders `<BotStrip />` under the thread header. |
| `apps/web/src/components/CommandPalette.tsx` | +2      | One import, plus pushing the "Add bot" action after "Add project".                                                                                                                                                                             |
| `apps/web/src/routes/__root.tsx`             | +2      | One import, plus mounting `<AddBotDialogHost />` beside the other dialog hosts.                                                                                                                                                                |
| `packages/client-runtime/package.json`       | +4      | Export entry for `./state/bots`.                                                                                                                                                                                                               |

New UI strings are wrapped for gt-react, but the translation catalogs were not regenerated, to avoid
touching ten upstream JSON files. They render in English in every locale. The first message and the
`AGENTS.md` template are deliberately Polish.

## Build and install

Use the toolchain pinned for this checkout (Node 26.13.1, pnpm 12.14.0):

```sh
cd ~/.t3/projects/t3
mise exec node@26.13.1 pnpm@12.14.0 -- pnpm install --frozen-lockfile
cd apps/web
mise exec node@26.13.1 pnpm@12.14.0 -- env PATH="$PWD/../../node_modules/.bin:$PATH" vp build
```

The output goes to `apps/web/dist/`, which has the same layout as the installed client. To install,
replace the runtime's client folder with it, keeping a backup:

```sh
RT=~/.t3/runtime/versions/0.1.13
mv "$RT/client" "$RT/client.upstream"
cp -a ~/.t3/projects/t3/apps/web/dist "$RT/client"
```

Then reload the T3 Code tab. If the old client still loads, restart the service.

To roll back, move `client.upstream` back into place.

Only the web client changes, so the runtime's server (`t3`, `lib/`) stays the stock v0.1.13 build.
An upstream update installs a fresh `versions/<new>/client`, which drops the patch. Rebase this
branch onto the new tag, rebuild, and copy again.

Checks for the touched packages: `vp run check:changed` from the repo root.
