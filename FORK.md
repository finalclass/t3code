# Private fork: bots

This fork is upstream T3 Code v0.1.18 plus one client patch and one small CLI patch. The client
patch adds **bots**: long-lived coordinator threads that sit as one row of icons above the sidebar
thread list. The server, `packages/contracts`, the wire protocol and server-side persistence are
untouched. The patched web client runs against an unmodified v0.1.18 server. The CLI patch
(`t3 thread send --environment` and `--no-answer`, below) changes only the `t3` command line client,
which also runs against the unmodified server.

## What it does

- **Bot strip.** A single, horizontally scrolling row of icons sits above Pinned in the sidebar.
  - Click opens the bot's thread, unarchiving it first if it was archived. If the bot's setup
    stopped before its thread started, click finishes the setup (files, thread, pin) instead.
    Right-click opens the bot's project settings.
  - The tooltip shows the bot name, plus the environment when more than one is connected.
  - The open bot is highlighted, including while one of its child threads is open.
  - A dot shows status, using the same logic as sidebar folders: blue = working, amber = needs you,
    green = finished and unread, red = failed.
  - The last icon is `+` (Add bot). With no bots, the strip is the `+` alone, so the first bot can be
    added without the command palette (on a phone there is no keyboard to open it). The strip is not
    rendered while no environment is known.
- **Bot threads stay out of the list.** A bot's own thread is removed from Pinned, Active, Working,
  Snoozed, Settled and their counts. The strip shows it whatever its state. Other threads in a bot
  project, such as its delegated children, stay in the list as usual.
- **Project filter.** The sidebar's project filter does not offer bot projects. Bots stay reachable
  from Settings → Projects, or by right-clicking the icon.
  A stored filter that points at a bot project (for example from a thread's project chip) is
  ignored and reads as "All projects", the same way a filter on a removed project does.
  Opening another thread of a bot project while a filter hides it resets the filter to "All
  projects", as upstream does for an archived project's thread.
- **Add bot.** The dialog opens from the strip's `+` or from the command palette entry "Add bot". It
  asks for a name, an icon (the stock project icon picker) and an environment (the stock environment
  list, primary first). The chosen environment is held: if it disconnects while the dialog is open,
  the dialog says so and Add bot stays disabled until it reconnects or another is picked. On submit
  it, in order:
  1. Resolves the default model, and stops with "No model is available" before creating anything.
  2. Refuses the folder `<T3 home>/boty/<slug>` if a project in that environment uses it or anything
     exists there on disk (`filesystem.getMetadata`; a client without filesystem read scope cannot
     check, so it refuses too). Stock project creation accepts an existing folder, and this keeps
     the bot's files from overwriting someone else's.
  3. Creates the project there.
  4. Sets the icon.
  5. Writes `AGENTS.md` (Polish template), `pamiec/.gitkeep`, the Claude Code memory hooks
     (`.claude/settings.json`, `.claude/hooks/pamiec.py`, for every provider) and the memory search
     tool `narzedzia/szukaj.py` through `projects.writeFile`, each only when `filesystem.getMetadata` shows it missing. Files it could not write (no write scope,
     unreadable metadata, failed write) are listed in the first message, with their contents, for
     the agent to create only if missing; files the metadata shows to exist are never listed. The
     search tool is not pasted: the message only says it could not be written and search is off.
  6. Starts the bot's thread (id below) with the default model and the message
     `Jesteś botem „<nazwa>”. Przeczytaj AGENTS.md i potwierdź gotowość jednym zdaniem.`
  7. Pins that thread and opens it.

  A failed icon update or pin shows an error toast and the bot still opens. A later `finishBot` run
  for the bot pins an existing unpinned thread, but the strip runs one only for a thread the server
  doesn't list, so until then the thread stays unpinned and its status dot can drop out of
  snapshots. If a later step fails after the server accepts the project, including the project
  being slow to load, the dialog keeps that project and offers Retry, which repeats steps 4–7 on
  it: files already there are left alone, a thread that already exists is not started again, and
  one that exists unpinned is pinned. Name, icon and environment are
  locked while a submit or retry runs. Only existing client commands are used.

  Known limit: Add bot checks the files' metadata and then writes them with `projects.writeFile`,
  which has no create-if-missing mode. One client runs one setup of a bot at a time (a second
  call joins the first) and checks each file again just before writing it, which narrows the gap
  to that moment; another client, such as the app, writing the same file then can still be
  overwritten. Closing it needs a conditional write on the server, which this fork does not change.

## How a bot is detected

A bot is a project whose workspace root is directly inside `<T3 home>/boty`. The logic is in
`packages/client-runtime/src/state/bots.ts` and is pure and unit-tested in `bots.test.ts`.

- **T3 home.** Each environment's `serverConfig.newProjectsRoot` is `<T3 home>/projects`, so the
  bots root is its sibling `boty` (`botsRootFor`). When an environment does not report
  `newProjectsRoot`, `isBotProject` falls back to the folder shape: the parent folder is `boty` and
  its parent is `.t3`.
- **The bot's thread** has the id `bot-<project id>` (`botThreadIdFor`). Add bot makes both ids on
  the client, and the server accepts any non-empty thread id. Only that thread is hidden from the
  list, so nothing else in a bot project is ever mistaken for it. The hidden set depends on projects
  alone, and a bot whose thread is not loaded still appears in the strip.
- **Name and icon.** The bot's name is the project title, and its icon is the project icon. Both are
  edited in project settings.

The bot's thread is pinned when it is created; a later finish pins one that started without its pin. Shell snapshots drop older settled threads
unless they are pinned; the pin keeps the thread's shell loaded, so the strip can show its status dot.
Identity does not depend on it. Without a loaded shell the icon has no dot, and a click asks the
server for that thread id (`orchestration.getThreadTitles`, which lists archived threads but not
deleted ones): a listed thread opens, after an unarchive because the stock thread route shows no
archived thread (a thread that is not archived refuses the unarchive harmlessly); an unlisted one
gets its setup finished, and a failed read shows an error toast. The pin is invisible because bot threads are filtered out of Pinned.

A deleted bot thread cannot be recreated: the server keeps deleted ids reserved. When the start
is refused with "already exists" (found anywhere in the error's `cause` chain, which is how it
arrives over RPC), the client asks the server for the thread: a listed one, started by another
client first, opens and is pinned; an unlisted one is deleted, and the message says to archive the
bot's project and add a new bot. If the server can't be asked, its error shows instead.

## Files

New files (all of the logic):

- `packages/client-runtime/src/state/bots.ts`, `bots.test.ts`: detection, the bot's thread id,
  folder names and the existing-folder rule, templates.
- `packages/client-runtime/src/state/botClaudeHooks.ts`: the Claude Code hook files, verbatim. After a
  compaction they give a Claude bot its `pamiec/stan-biezacy.md` again.
- `packages/client-runtime/src/state/addBot.ts`, `addBot.test.ts`: the Add bot steps shared by the web client and the
  Android app: name check, project creation and the resumable finish step (`createBotProject`,
  `finishBot`). Each client passes an `AddBotClient` with its own commands, default model and error
  display, so both create the same bot from the same template. `finishBot` pins a bot's thread that
  started without its pin; a failed pin is reported through the client's error display and does
  not stop the bot from opening. A second call for the same bot in the same client joins the
  running one.
- `packages/client-runtime/src/state/addBotErrors.ts`: how Add bot reads a taken thread ID and a
  refused project create in an error's `cause` chain; it has no imports, so the server test loads it.
- `apps/server/src/orchestration-v2/BotAddErrors.test.ts`: encodes the server's own launch and
  project errors with the RPC error schemas and checks how `addBot.ts` reads them on the client.
- `packages/client-runtime/src/state/botModel.ts`: the model and runtime mode a new bot starts
  with, the same in both clients. It mirrors `apps/web/src/providerInstances.ts`;
  `apps/web/src/components/bots/botModel.test.ts` checks it picks what the web client's own rule
  picks, so rerun that test after an upstream change to `providerInstances.ts`.
- `packages/client-runtime/src/state/botSearchTool.ts`: the memory search tool `narzedzia/szukaj.py`,
  verbatim (Python standard library only). Each call builds an SQLite FTS5 index of `pamiec/*.md`
  in memory, searches it and exits; it reads the entries and writes no file. Bots run it as
  `python3 -IB narzedzia/szukaj.py "…"`; `-B` keeps Python from writing `__pycache__`.
- `apps/web/src/components/bots/useBots.ts`: hooks that feed the sidebar and strip.
- `apps/web/src/components/bots/BotStrip.tsx`: the icon row.
- `apps/web/src/components/bots/AddBotDialog.tsx`: the dialog and its open/close store.
- `apps/web/src/components/bots/createBot.ts`: the web client's `AddBotClient` (commands, toasts)
  and default-model choice around `addBot.ts` (`finishBot` is also used by the strip).
- `apps/web/src/components/bots/addBotPaletteItem.tsx`: the command palette entry.

Upstream files touched (keep these in mind when rebasing):

| File                                         | Lines    | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/components/Sidebar.tsx`        | +13 / −4 | Two imports. Wraps `useQuietThreadShells()` with `useWithoutBotThreads` to hide bot threads from every section and count. Wraps the groups given to `resolveSidebarProjectScope` (the stored filter), to the search for the group a route reveal adds to that filter and to `<SidebarProjectScopeMenu scopeGroups>` (the filter's options) with `useWithoutBotGroups`: the sidebar itself holds only the environments' ids, not their configs. Renders `<BotStrip />` under the thread header. |
| `apps/web/src/components/CommandPalette.tsx` | +2       | One import, plus pushing the "Add bot" action after "Add project".                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `apps/web/src/routes/__root.tsx`             | +2       | One import, plus mounting `<AddBotDialogHost />` beside the other dialog hosts.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `packages/client-runtime/package.json`       | +3       | Export entries for `./state/bots`, `./state/bot-model` and `./state/add-bot`.                                                                                                                                                                                                                                                                                                                                                                                                                  |

The Android app's files are listed in [its own section](#android-app).

`knip.jsonc` ignores `apps/mobile-nitro/scripts/ios-release-identity.ts`: only upstream's
`mobile-nitro-cd.yml` runs it, and merges into the fork drop that workflow.

**Translations.** The fork's UI strings are in upstream's catalogs
(`apps/{web,mobile}/src/i18n/translations/*.json`), because `check:changed` fails on a missing key.
Their values are English in every language. They sit in one block at the top of each file, and
upstream's keys keep upstream's order, so a merge rarely conflicts. `vp run i18n:generate` reorders
the whole file, so after changing the fork's strings, or when a merge leaves keys missing, run it,
take the new keys from its output, restore the files, add those keys to the top block and run
`vp fmt` on them. `vp run i18n:check` must pass. The first message and the `AGENTS.md` template are
deliberately Polish.

## Quiet routine runs

A bot often runs watch routines (`schedule_task`), most of which find nothing. A **quiet** routine's
empty run leaves nothing to notice: no dot on the bot's icon, no web notification, and in the open
thread one collapsed row instead of the prompt and the answer. Only the clients do this; the server
is unchanged, so the Android push the server sends still arrives.

**Contract** (one definition, `packages/client-runtime/src/state/quietRoutine.ts`):

- A routine is quiet when the prompt its scheduled task sends contains `[[cicha-rutyna]]`. The
  sentence to append to the prompt is `QUIET_ROUTINE_PROMPT_SENTENCE`: „[[cicha-rutyna]] Jeśli
  sprawdzenie się powiodło i nie ma nic nowego, odpowiedz wyłącznie [[nic-nowego]], bez żadnego
  innego tekstu. Jeśli sprawdzenia nie udało się wykonać, napisz o tym normalnie.” A check that
  could not run is therefore an ordinary, visible answer.
- A quiet run is empty when it **completed** and every answer of the run's main agent is either
  `[[nic-nowego]]` or blank, with at least one `[[nic-nowego]]`. The marker is compared after
  `trim()`, and one pair of backticks around it is allowed (`` `[[nic-nowego]]` ``), because models
  often wrap a token in inline code. Nothing else matches: other text before or after it, a fenced
  code block, the marker twice or in another case (`isQuietRoutineEmptyReply`).
- The rule is an allow-list: a run is empty only when every entry besides its prompt is of a kind
  known to show nothing. Those are: the main agent's answers that are the marker or blank; any
  entry of a subagent (under a `subagent` node); and work entries of the types in
  `QUIET_ROUTINE_WORK_ITEM_TYPES` (`reasoning`, `command_execution`, `file_change`, `file_search`,
  `web_search`, `dynamic_tool`, `subagent`, `checkpoint`), except a `dynamic_tool` whose output the
  timeline shows inline (an HTML render, an MCP app, a viewed image, a message sent to the user, a
  delegated task; `showsToolOutput`). A listed work entry also has to have ended on its own:
  `completed`, or `failed` with the agent going on (an ordinary non-zero exit or a failed tool call
  does not show the run). These states show it (`workState`): `waiting` (waiting on the user, e.g.
  an approval), `cancelled`, `interrupted`, `idle` or any state added later, and any entry with
  `toolNonExecutionKind` (declined or blocked by permissions), whatever its state. Work still
  `pending` or `running`, a subagent included, waits while the run runs and shows the run once the
  run has ended. An attachment anywhere in the run (on the prompt, on any message entry or on its
  message) shows it too. Every other entry (a `system_notice`, a question card, an
  approval, an error, a notification, a plan, a handoff, any type added later) makes the run visible.
  The same classifier (`quietRoutineEmptyRunIds`) decides both the notification and the folding,
  in both clients.
- Anything else is a visible run: any other answer of the main agent (one is enough), any other
  message in the run (a steer, which keeps the `runId`, or a system message), a failure, an
  interruption, a stopped run, a question or an approval it waits on. Every doubt resolves to
  visible. An entry whose text the client does not hold (paged out, or a message still streaming)
  leaves the run unknown, never empty.
- Whose answer it is comes from the run's nodes, not from message order: an answer belongs to the
  main agent when its node's root is the root of one of the run's attempts (so a steering or retry
  restart counts too); answers under a `subagent` node are left out. This covers Claude and ACP
  (the answer node is the root's child) and Codex (deeper, under a tool call). An answer whose node
  is unknown counts as visible. ACP's echo of the prompt is swallowed by its adapter, so a `user`
  message inside the run really is another message. Known limitation: should an ACP agent echo the
  prompt under another message id, the echo counts as another message and the run shows.
- The `AGENTS.md` template of Add bot tells new bots both rules (section „Ciche rutyny”).

**Bot strip and web notifications** (bot threads only; `isBotOwnThread`):

- The thread shell does not say what a run's prompt was. `createQuietRoutineAtoms` reads the bot
  thread's details on demand: when a run starts, and when it ends unseen. The read is dropped as
  soon as the run is told, so the subscription closes (the details atom has an idle TTL of 0).
- **Trade-off:** a run is never told quiet from the shell alone. Routines created from the settings
  screen send their prompt as `createdBy: "user"`, so the shell cannot tell them from a message the
  user typed. Every run in a bot thread is therefore read once at its start and once at an unseen
  end (at once while the thread is open, otherwise one read of at most 4 s). A run told visible at
  its start needs no read at its end.
- While a run is being told, the strip keeps its previous dot and the notification waits. After
  `QUIET_ROUTINE_RESOLVE_TIMEOUT_MS` (4 s), or when the read fails, the run counts as visible.
- A steer shows the run at once: whenever the shell's `latestUserMessageAt` is later than the run's
  `requestedAt`, at the first telling too (the projection may not hold the steer yet), the run
  counts as visible without another read and is never remembered as quiet (a routine's own prompt
  is stamped with `requestedAt`, so it never looks like a steer).
- A quiet run shows as the last visible run before it (`previousVisibleRun`): no working dot while
  it runs, no finished dot after it, and an earlier unseen finish still lights. Waiting on the user
  always shows. When the loaded history is cut off (a gap in run ordinals, or no run 1), the
  resolver uses the last visible run it remembers (`lastVisibleRun`), but only when the history it
  saw is unbroken: this client must itself have told the end of the run right before this one (by
  ordinal), quiet or visible (`lastEndedRunId`, as `priorRunId`). Seeing only that run's start is
  not enough: it may have ended with words while the connection was down. Otherwise, or with
  nothing remembered, the view says `previousKnown: false` and the shell shows as it is, so a
  cut-off history never clears a dot. Only the notification stays silent. A run whose prompt or answer is paged out is told
  `unknown` and read as a cut-off history: it never becomes `lastVisibleRun`.
- **Native quiet runs (`latestRunQuiet`):** upstream's server marks any completed scheduled run
  without text, attachments, `run.output`, `sentMessage` or `htmlRender` as `latestRunQuiet`. For a
  bot thread, the clients still read such a run's end: a run carrying fork-visible output (such as
  an inline `dynamic_tool.viewedImagePath`) overrides `latestRunQuiet` on both the strip dot and
  web notifications, while a truly empty native routine stays quiet, hides behind
  `previousVisibleRun` (preserving earlier unread results and failures), and is skipped by
  `previousVisibleRun` when a later quiet routine starts. On a read failure or timeout,
  `latestRunQuiet` is respected and the run is not remembered as `lastVisibleRun`. Native empty runs
  do not fold into the open thread's `[[nic-nowego]]` rows.
- `ThreadNotificationCoordinator` holds a bot's completion until it is told and passes an empty
  quiet run to the gate as `quiet`, so it neither toasts nor plays a sound. A held completion still
  reports its time (`routineCompletion`), so a thread first seen with a held completion records it
  as seen and is not notified again once told. A completion still held when the thread's next run
  starts is kept by run (`createDeferredRoutineCompletions`): its own end is watched through
  `runEndViewAtom`, a visible end notifies (unless the thread is archived or snoozed by then), a
  quiet one is dropped. The end's 4 s deadline counts from when the completion was first held. A
  deferred end goes through the same gate (`observePast`): one woken by background work is dropped,
  as the gate drops it once the thread's completion moves on; and while the environment reconnects
  it waits and is told on the next fresh snapshot (`recheck`). A completion first seen held, or
  seen while silenced, never notifies.

**Open thread** (web and Android): empty quiet runs fold into one row, „Quiet routine run: nothing
new”, and neighbouring empty runs share it („3 quiet routine runs: nothing new”). Anything between
two such runs starts a new row. Only runs the classifier lists as empty fold (both
read `quietRunIdsAtom` over the full thread state; web through `useQuietRoutineRunIds`). The full
state holds the final text of entries loaded with older history, which the thread structure leaves
out (it drops an answer's text and the loaded entries have no message to read it from), so a run
loaded later still folds. A message still streaming is never read for its text. Known limitation:
when an older run has left the snapshot's window, a page of older history adds its entries without
the run record, so such an empty run is not told and stays expanded (the safe side). A finished
run's verdict is kept with the objects telling it read (its entries, roots, nodes and messages), so
a stream's updates do not tell finished runs again while those stay the same. A running run,
or one with any entry not on the allow-list above, never folds. The row takes
the place of the first run's prompt (its anchor), found by entry order, not by time, so runs with
equal timestamps keep their order. Tapping the row expands the runs in place; it uses the same
expanded-run set as upstream's turn folds, and the scroll anchor is the row's own id
(`turn-fold:quiet:<runId>` / `run-fold:quiet:<runId>`). This applies in any thread, but only
scheduled prompts carrying the tag can fold.

New files:

- `packages/client-runtime/src/state/quietRoutine.ts`, `quietRoutine.test.ts`: the contract, the
  run classification, the on-demand atoms (`viewAtom`, `runEndViewAtom`, `quietRunIdsAtom`),
  the notification decision and the open-thread folding (`foldQuietRoutineEntries`,
  `placeQuietRoutineFolds`).
- `apps/web/src/components/chat/quietRoutineTimeline.ts`, `quietRoutineTimeline.test.ts`,
  `quietRoutineTimeline.browser.test.tsx`: the web
  timeline's fold rows (`turn-fold` rows with id `turn-fold:quiet:<runId>`) and the hook reading
  the empty quiet runs.
- `apps/web/src/components/quietRoutineNotifications.ts`, `quietRoutineNotifications.test.ts`: how
  a held completion reaches the gate, and held completions kept by run.
- `apps/mobile/src/lib/quietRoutineFeed.ts`, `quietRoutineFeed.test.ts`: the Android feed's fold
  rows (`run-fold` rows with id `run-fold:quiet:<runId>`).

Upstream files touched (all marked `// Fork:`):

| File                                                                  | Lines      | Why                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web/src/state/threads.ts`                                       | +6         | One import and the `quietRoutine` atoms built on the thread shell and details atoms.                                                                                                                                                                                                                                                                                |
| `apps/mobile/src/state/threads.ts`                                    | +6         | The same for Android.                                                                                                                                                                                                                                                                                                                                               |
| `apps/web/src/components/ThreadNotificationCoordinator.tsx`           | +123 / −16 | Watches each bot thread's quiet routine view, holds a completion while it is told, marks an empty quiet run `quiet` for the gate, and keeps held completions by run. Upstream also silences threads outside the tab's project filter; a bot's own thread always counts as inside it, and a stored filter on a bot project reads as all projects, as in the sidebar. |
| `apps/web/src/components/ThreadNotificationCoordinator.logic.ts`      | +10        | `observePast`: the gate tells a deferred completion, dropping one woken by background work.                                                                                                                                                                                                                                                                         |
| `apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts` | +23        | Two tests of `observePast`.                                                                                                                                                                                                                                                                                                                                         |
| `apps/web/src/components/ChatView.tsx`                                | +5         | One import; lists the empty quiet runs from the full thread state and passes them to `MessagesTimeline`.                                                                                                                                                                                                                                                            |
| `apps/web/src/components/chat/MessagesTimeline.logic.ts`              | +10 / −1   | One import, the `quietRoutineRunIds` input; `deriveMessagesTimelineRowsWithState` builds rows through `deriveQuietRoutineTimelineRows`.                                                                                                                                                                                                                             |
| `apps/web/src/components/chat/MessagesTimeline.tsx`                   | +9 / −3    | The `quietRoutineRunIds` prop, passed to the row derivation; a turn fold's toggle anchors on the clicked row's id.                                                                                                                                                                                                                                                  |
| `apps/web/src/components/chat/timelineRowContext.ts`                  | +2 / −1    | `onToggleTurnFold` takes the row's id as an optional anchor.                                                                                                                                                                                                                                                                                                        |
| `apps/web/src/components/chat/MessagesTimeline.browser.test.tsx`      | +22        | One test: a quiet fold's toggle anchors on its own row.                                                                                                                                                                                                                                                                                                             |
| `apps/mobile/src/features/threads/ThreadFeed.tsx`                     | +44 / −23  | Imports; `useThreadFeedPresentation` presents the feed through `presentQuietRoutineFeed` with the empty quiet runs; a run fold's toggle anchors on the row's id.                                                                                                                                                                                                    |
| `packages/client-runtime/package.json`                                | +1         | Export entry for `./state/quiet-routine`.                                                                                                                                                                                                                                                                                                                           |

Two upstream tests changed as well: `ThreadNotificationCoordinator.badge.browser.test.ts` gained a test
that a bot outside the tab's project filter still notifies, and the `../state/threads` mock in
`apps/mobile/src/lib/filePreview.test.ts` gained the `quietRoutine` atoms the feed reads.

The fork's own `BotStrip.tsx` files (web and Android) and the template in `bots.ts` changed too.

Merging: when upstream changes one of these files, keep its version and re-add the marked lines. In
`MessagesTimeline.logic.ts` and `ThreadFeed.tsx` the wrapper must stay around the full row
derivation, so a fold's rows are left out before turn folds, work groups and the live row are
built. If upstream renames `turn-fold`/`run-fold` rows or their `expandedRunIds` toggle, update the
two fold-row files. If upstream adds fields to the thread shell that the strip's dot reads, check
`hideQuietRoutineRun` still rewinds them to the previous visible run. If upstream changes the
notification gate's `completedAt` handling, rerun `quietRoutineNotifications.test.ts`, which drives
the real gate.

## `t3 thread send --environment` and `--no-answer`

`t3 thread send --environment <environmentId> <thread> <message>` sends to a thread in a **linked**
environment (another machine joined with `t3_environment_link`). The `czujka-botow` daemon uses it
to wake a bot that lives on another machine. Without the flag the command behaves exactly as
upstream.

How it works: the CLI already talks to the running server's MCP endpoint as a client. With the flag
it adds `environmentId` to each tool call it makes (`t3_thread_read`, `t3_pending_request`,
`t3_thread_send`, and with `--wait` the waits too), the same argument an agent passes to `t3_thread_send`. The server's tool
routing (`McpToolAccess` → `PeerForwarding`) then forwards the call over the link. No server change
is needed. Refusals come from the server and are prefixed with `Linked environment <id>:`
(an unknown or unlinked environment, linked environments switched off, the peer offline, no such
thread); the command exits non-zero. An empty id is rejected before stdin is read. Before sending,
the CLI asks the server for its own id (`t3_environment_read`) and refuses that id: the server
routes it to its local handler, so it would reach a local thread with the same id.

**A thread that waits on a question.** Since v0.1.16 upstream's `send` answers the thread's pending
question with the message instead of queueing it, with or without `--environment`: it prints
`Answered.`, or with `--json` `{threadId, requestId, delivery: "answered"}` (no `runId`). When
several questions wait at once it sends nothing and exits `1`. An automatic sender must therefore
pass `--no-answer` (below), or its message is taken as the user's answer.

Exit codes with `--environment`:

- `0`: sent (with `--wait`, the run completed).
- `1`: the send was not confirmed, or with `--wait` the run ended without completing (the message
  says which). An unconfirmed send may still have arrived (its answer was lost), so a retry is
  allowed but can deliver the message twice.
- `2`: with `--wait`, the run waits for an answer (as upstream).
- `3`: with `--wait`, the message was delivered but the wait broke off (the link or the server
  stopped answering). The message names the run id (or says the question was answered), and with
  `--json` stdout holds the send result. Retry the wait, not the send. Without `--environment`, a broken wait still exits `1`.
- `4`: with `--no-answer`, the thread waits on a question; nothing was sent or answered (below).

Delivery is **at least once**. When the send's answer is lost (exit `1` after the server already
queued the message), a retry delivers it again. The receiving bot recognises a repeat by an id the
sender puts in the message text.

### `--no-answer`

`t3 thread send --no-answer …` never answers a question. If the thread waits on one or more
questions, the command sends nothing, answers nothing, prints nothing on stdout, writes
`Not sent: thread <id> is waiting for an answer to a question, and --no-answer is set.` to stderr
and exits `4`, with or without `--environment`, `--wait` and `--json`. Otherwise it sends as usual.
If the list of questions cannot be read (the peer is offline, or its server lacks
`t3_pending_request`), it sends nothing and exits `1`. `czujka-botow` should always pass the flag
and keep the message for a later try on `4`.

With upstream's `--fresh` (a new provider session, since v0.1.18), a thread that waits on a question
still exits `4`: the flag is checked before upstream's own refusal of `--fresh`, which exits `1`.

The check is upstream's own: `send` lists the pending questions to decide whether the message is an
answer, and the flag refuses at that point. The list and the send are two calls, so a question asked
between them is not seen. The message is then **queued** behind that question as an ordinary
message, never given as its answer: only `t3_pending_request` with `respond` answers, the flag
never reaches that call, and `t3_thread_send` with `mode: "queue"` leaves questions open. The list is
the last call before the send, so the gap is one request to the server (over the link with
`--environment`). Closing it fully would need a server change, and the servers run upstream's build.

Permission approvals are not questions: as upstream, a message to a thread that waits on an approval
is queued and does not approve it.

### Files

Upstream files touched (each change marked `// Fork:`):

- `apps/server/src/cli/thread.ts`: `noAnswerFlag`, `ThreadAwaitsAnswerError` (exit code 4) with its
  entry in `ThreadCliError`, and the `noAnswer` argument of `answerPendingQuestion`; and for
  `--environment` the flag, `decodeEnvironmentId`,
  `refuseOwnEnvironment`, `inLinkedEnvironment` (wraps the tool client), `waitAfterDelivery` (around
  both waits: after a send and after an answer) and `ThreadWaitInterruptedError` (exit code 3) with
  its entry in `ThreadCliError`; about 170 lines.
- `apps/server/src/cli/thread.test.ts`: tests at the end of the file.

**Merging upstream:** if upstream adds its own `--environment` to `thread send`, drop this patch and
check the flag name `czujka-botow` uses (`src/wake.ts` there). If upstream renames `withThreadTools`
or the `ThreadTools` shape, re-apply the wrapper at the start of the send handler. If upstream moves
the answering into the server's `t3_thread_send`, the `--no-answer` check in the CLI no longer
covers it: move the refusal there before merging.

**Install.** The runtime binary (`~/.t3/runtime/versions/<v>/t3`, called by `~/.local/bin/t3`) comes
from the upstream release and the weekly update replaces it, so install the fork's CLI beside it
instead of over it. Build the bundle (the version must match the running server):

```sh
cd ~/.t3/projects/t3/apps/server
APP_VERSION=0.1.18 mise exec node@26.15.1 -- ../../node_modules/.bin/vp pack
```

`dist/bin.mjs` loads its external packages from the checkout's `node_modules`, so run it in place
through a launcher, for example `~/.local/bin/t3-fork`:

```sh
#!/bin/sh
exec /home/sel/.local/share/mise/installs/node/26.15.1/bin/node \
  /home/sel/.t3/projects/t3/apps/server/dist/bin.mjs "$@"
```

Point the daemon at it by reinstalling it with `CZUJKA_T3=$HOME/.local/bin/t3-fork czujka-botow
instaluj`, which writes the path into the unit's `CZUJKA_T3` and `--allow-run` and restarts only the
daemon. T3's services need no restart: the CLI starts afresh on every call. To roll back, reinstall
with `CZUJKA_T3=$HOME/.local/bin/t3`.

After an upstream update, rebase, rebuild with the new `APP_VERSION`, and check
`t3-fork thread send --help` before relying on it: a CLI older than the server may not match its
state.

## Build and install

Use the toolchain pinned for this checkout (Node 26.15.1, pnpm 12.26.0):

```sh
cd ~/.t3/projects/t3
mise exec node@26.15.1 pnpm@12.26.0 -- pnpm install --frozen-lockfile
cd apps/web
mise exec node@26.15.1 pnpm@12.26.0 -- env PATH="$PWD/../../node_modules/.bin:$PATH" vp build
```

The output goes to `apps/web/dist/`, which has the same layout as the installed client. To install,
replace the runtime's client folder with it, keeping a backup:

```sh
RT=~/.t3/runtime/versions/0.1.18
mv "$RT/client" "$RT/client.upstream"
cp -a ~/.t3/projects/t3/apps/web/dist "$RT/client"
```

Then reload the T3 Code tab. If the old client still loads, restart the service.

To roll back, move `client.upstream` back into place.

Only the web client is copied, so the runtime's server (`t3`, `lib/`) stays the stock v0.1.18 build.
The CLI patch is installed separately (see `t3 thread send --environment` and `--no-answer`).
An upstream update installs a fresh `versions/<new>/client`, which drops the patch. Rebase this
branch onto the new tag, rebuild, and copy again.

Checks, from the repo root: `vp run check` (format, lint and types of the whole workspace) and
`vp run check:changed v0.1.18` (the weekly update runs this one with the merged tag; it adds knip,
translations and tests).

## Android app

The fork builds its own Android app, **Boty** (`com.finalclass.t3boty`), which installs beside the
official one. It is upstream's React Native app (`apps/mobile`) with the fork's name and icon, plus
the bot strip above the thread list. Upstream's second mobile client, `apps/mobile-nitro`, is a
trial and has none of the fork's changes. The app holds no server address: pair it with a server in the app.

- **Download:** <https://github.com/finalclass/t3code/releases/latest/download/boty.apk>. The fork is
  public, so the APK is too.
- **Build:** `gh workflow run fork-android-apk.yml -R finalclass/t3code`. Pushes do not build, because
  most only change the web client. Each run publishes a release with a higher version code.
- **Signing key:** `~/.config/t3-android/` on ROG (`release.p12`, `keystore-password`), copied to the
  GitHub secrets `ANDROID_KEYSTORE_BASE64` and `ANDROID_KEYSTORE_PASSWORD`. Android only installs
  updates signed with the same key, so losing it means uninstalling the app first. Keep a backup.
  The workflow publishes only APKs signed with the certificate in its `SIGNING_CERT_SHA256`.
- **Not in this build:** T3 Connect and push notifications, which need upstream's accounts, and
  over-the-air updates, which would replace the fork's code. Only arm64 phones are supported.
- **Bots in the app:** tapping a bot opens its thread. For a bot whose thread the server doesn't
  list, the app asks first and then finishes its setup, as the web client's strip does without
  asking. The strip ends in `+`, which opens Add bot; with no bots the strip is the `+` alone. The
  wide (tablet) layout on Android shows the same strip at the top of its list column, as the web
  client shows it at the top of its sidebar, and leaves bot threads out of that list's rows too;
  the count of loaded threads behind "Show more" still includes them, as on a phone. The open bot's icon is
  highlighted like a selected row. A tap that waits for the server, or for the setup it confirms,
  is dropped there once the user picks another page beside the column (`botTapChoice.ts`) or
  hides the column: new params for the open thread or a sent draft becoming its thread don't
  count, another draft does. A newer tap, the button unmounting or the column hiding drops the
  tap and stops its navigation listener at once. Picking another page only marks the tap dropped:
  its listener stays until the server's answer or the setup ends. A setup it started still ends. On a phone it is
  dropped when Home loses focus during the read. The iOS wide layout has no strip and lists bots
  as ordinary threads. Add bot (`AddBotSheet.tsx`, `createBot.ts`) runs the same steps, template and
  model choice (`botModel.ts`) as the web client (`addBot.ts`): name, environment and icon (Lucide,
  emoji or initials, `BotIconPicker.tsx`; pasted emoji by `botEmoji.ts`), then opens the new bot's
  thread. The sheet keeps the new project's ID from just before it is sent, so a retry after a lost
  answer finds that project instead of calling its folder taken; name and environment stay locked
  while that try's outcome is unknown. A refusal from the server (a permission, an invalid project
  or a folder another project has) on the first send unlocks them and drops the ID. The ID lives
  only in the open sheet: after it is closed, a bot whose project was made without an answer is
  finished from "Finish a bot's setup" once the client sees its project. That list, in both
  layouts, shows bots with no thread in the list, with their environment; a tap opens one or
  finishes its setup, and the confirm names the environment. A failed icon update or pin shows an
  alert instead of a toast. The strip does not unarchive a bot's
  thread; do that in the app under Settings → Archive.
- **Pasted emoji:** `botEmoji.ts` follows the web client's `firstEmoji` without `Intl.Segmenter`,
  which Hermes lacks: it joins modifiers, selectors, keycaps, ZWJ sequences and flags itself, then
  accepts the same pictographs, flags and keycaps. A grapheme the web client would join by other
  rules, such as a combining mark after an emoji, is cut there.
- **Bot icons:** the strip and the thread list's rows, in both layouts, draw the Lucide icon, emoji
  or monogram picked in the web client (`BotIcon.tsx`). The rows do this for ordinary projects'
  threads as well. Only a project with no picked icon
  (no `projectIcon`) shows its favicon, or initials if there is no favicon. Lucide icons come from
  `lucide-react-native`; while they load, and for names it doesn't have, initials are shown. Other
  places, such as project pickers, still show initials for nearly all Lucide icons.
- **Known limitation, adding the same bot from two clients:** one client never runs two setups of
  the same bot at once, and it checks each template file again just before writing it. Two
  clients, such as the web client and the app, can still both write a file in the moment between
  that check and the write, because the server's `writeFile` truncates. Closing that needs a
  create-only write on the server.
- **Known limitation, deleted bot threads:** the server hides deleted threads from every read the
  client has, so a deleted bot's thread looks like a setup that stopped before its thread. The app
  asks before finishing it; finishing writes any missing template files, then the server refuses
  the thread because it keeps deleted threads' IDs, and the app says to archive the bot and add a
  new one. Telling the two apart needs the server to report deleted IDs.
- **Known limitation:** if a bot's thread exists but its details can't be read, for example because
  the connection dropped, upstream's thread screen (`ThreadRouteScreen.tsx`) may open a new thread
  draft in the server's first project, as it does for any thread. The fork leaves that file alone.

When moving to a new upstream tag:

1. Carry over the new files: `.github/workflows/fork-android-apk.yml`, `apps/mobile/fork/` and
   `apps/mobile/src/features/bots/`.
2. Reapply the small edits under `apps/mobile/`: `app.config.ts` (import and last line),
   `src/features/home/HomeRouteScreen.tsx` (strip, thread filter and `loadedThreads`),
   `src/features/home/HomeScreen.tsx` (the `loadedThreads` prop passed to `useThreadList`),
   `src/features/threads/thread-list-items.tsx` (the `ProjectFavicon` import, which points to
   `BotIcon.tsx`), `src/features/threads/ThreadNavigationSidebar.tsx` (three imports, the thread filter on
   Android, `loadedThreads` and the strip above the Android list),
   `src/features/threads/useThreadList.ts` (the optional `loadedThreads` input for the count of
   unloaded settled threads), and the brand in
   `src/components/{brandAssets.ts,BrandMark.tsx,CompactBrandTitle.tsx}` and
   `src/lib/mobileBranding.ts`. `TRADEMARK.md` asks forks to replace the T3 Code brand. The build
   stops if upstream renamed or dropped the icons that `apps/mobile/fork/androidConfig.ts` replaces
   (v0.1.16 dropped the splash image). No check or test covers that, so run it before building:
   `T3CODE_FORK_ANDROID_VERSION_CODE=1 vp exec expo config --json` in `apps/mobile`.
3. Keep `lucide-react-native` in `apps/mobile/package.json` at the same version as `lucide-react` in
   `apps/web/package.json`, so the app has every icon the web client offers. Then run `pnpm install`.
4. Compare the toolchain and `gradlew` flags with upstream's `apps/mobile/eas.json`.
5. Turn off any workflow upstream added. All of upstream's are disabled in the fork:

   ```sh
   gh workflow list -R finalclass/t3code --json id,name \
     -q '.[] | select(.name != "Fork Android APK") | .id' |
     xargs -rn1 gh workflow disable -R finalclass/t3code
   ```
