import type { AnyRouter } from "@tanstack/react-router";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  createQuietRoutineAtoms,
  QUIET_ROUTINE_EMPTY_REPLY,
  QUIET_ROUTINE_PROMPT_SENTENCE,
} from "@t3tools/client-runtime/state/quiet-routine";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  onlyWhenNeeded: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
vi.mock(import("../state/shell"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentShell: {
      ...actual.environmentShell,
      stateValueAtom: ((id: string) => shellAtom(id)) as never,
    },
  };
});
vi.mock(import("../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      // Read lazily: the factory runs before this module's own bindings exist.
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
    quietRoutine: {
      viewAtom: ((ref: Parameters<typeof testQuietRoutine.viewAtom>[0]) =>
        testQuietRoutine.viewAtom(ref)) as never,
      runEndViewAtom: ((
        ref: Parameters<typeof testQuietRoutine.runEndViewAtom>[0],
        runId: Parameters<typeof testQuietRoutine.runEndViewAtom>[1],
        heldSince: number,
      ) => testQuietRoutine.runEndViewAtom(ref, runId, heldSince)) as never,
      quietRunIdsAtom: ((ref: Parameters<typeof testQuietRoutine.quietRunIdsAtom>[0]) =>
        testQuietRoutine.quietRunIdsAtom(ref)) as never,
    },
  };
});
vi.mock(import("../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      get projectsAtom() {
        return projectsAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
    notificationsOnlyWhenNeeded: state.onlyWhenNeeded,
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { useRightPanelStore } from "../rightPanelStore";
import { useUiStateStore } from "../uiStateStore";
import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const shellAtom = Atom.family((_id: string) => Atom.make<unknown>(null));
const threadStateByKeyAtom = Atom.family((_key: string) =>
  Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState, unknown>>(
    AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
  ),
);
const testQuietRoutine = createQuietRoutineAtoms({
  threadShellAtom: (ref) =>
    Atom.make((get) => {
      const value = get(shellAtom(ref.environmentId)) as {
        readonly status?: string;
        readonly snapshot?: Option.Option<{
          readonly threads: ReadonlyArray<Record<string, unknown>>;
        }>;
      } | null;
      if (value?.status !== "live" || !value.snapshot || Option.isNone(value.snapshot)) return null;
      const raw = value.snapshot.value.threads.find((candidate) => candidate.id === ref.threadId);
      return raw ? presentThreadShell(ref.environmentId, raw as never) : null;
    }),
  threadStateAtom: (ref) => threadStateByKeyAtom(`${ref.environmentId}:${ref.threadId}`),
});
const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
const noRequestsAtom = Atom.make<ReadonlyMap<string, "approval" | "user_input">>(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
const projectsAtom = Atom.make(
  ["project", "other"].map((id) => ({
    id,
    environmentId: "one",
    title: id,
    workspaceRoot: `/repo/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-09-13T07:00:00.000Z",
    updatedAt: "2026-09-13T07:00:00.000Z",
    scripts: [],
  })),
);
state.shells = { set: (id, value) => registry.set(shellAtom(id), value) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.onlyWhenNeeded = false;
  state.settingsListeners.clear();
  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  stack.defer(() => useUiStateStore.setState({ sidebarProjectScopeKeys: [] }));
  registry.set(environmentIdsAtom, ["one", "two"]);
  registry.set(noRequestsAtom, new Map());
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("notifies for a request added while a cursor-only snapshot keeps the thread list", async () => {
  await using app = setup();
  const initial = shell();
  app.setEnvironmentIds(["one"]);
  state.shells.set("one", initial);
  app.start();

  state.shells.set("one", {
    ...initial,
    snapshot: Option.map(initial.snapshot, (value) => ({ ...value, snapshotSequence: 1 })),
  });
  registry.set(noRequestsAtom, new Map([["thread", "approval"]]));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Approval needed");
});

it.each(["hasPendingApprovals"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    const title = flag === "hasPendingApprovals" ? "Approval needed" : "Input needed";
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([title, title]);
  },
);

it.each([false])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const titles = () => TestNotification.sent.map(({ title }) => title);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
    expect(titles()).toEqual(["Thread completed"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(titles()).toEqual(["Thread completed"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(titles()).toEqual(["Thread completed"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(titles()).toEqual(["Thread completed"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
    expect(titles()).toEqual(["Thread completed", "Thread completed"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", hasPendingApprovals: true };
    const offline = { id: "offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(3));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title }) => title)).toEqual([
      "Approval needed",
      "Thread completed",
      flag === "hasPendingApprovals" ? "Approval needed" : "Input needed",
    ]);
  },
);

it("closes a completion notification once the thread is read on another client", async () => {
  await using app = setup();
  app.start();
  const completedAt = "2026-09-13T07:05:00.000Z";
  const completed = (lastVisitedAt: string | null) => ({
    status: "live",
    snapshot: Option.some({
      threads: [
        {
          ...toV2ThreadShell({
            ...thread,
            latestTurn: { turnId: "turn", state: "completed", completedAt },
          }),
          lastVisitedAt: lastVisitedAt === null ? null : DateTime.makeUnsafe(lastVisitedAt),
        },
      ],
    }),
  });
  state.shells.set("one", completed(null));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const notification = TestNotification.sent[0]!;
  expect(notification.title).toBe("Thread completed");
  expect(state.badge).toHaveBeenLastCalledWith(1);

  state.shells.set("one", completed("2026-09-13T07:06:00.000Z"));
  expect(notification.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("stays quiet for finished turns but still alerts approvals when only notifying on need", async () => {
  await using app = setup();
  state.mode = "notifications-and-sound";
  state.onlyWhenNeeded = true;
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    }),
  );
  state.shells.set("two", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Approval needed");
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(state.sound).toHaveBeenCalledWith("input", expect.any(Function));
});

it("clears the macOS badge on focus without withdrawing the clickable banner", async () => {
  await using app = setup();
  const onNotificationBadgeClear = vi.fn<(_listener: () => void) => () => void>(() => () => {});
  using _bridge = stubGlobal("desktopBridge", {
    getClientPlatform: () => "darwin",
    onNotificationBadgeClear,
    revealWindow: async () => {},
  });
  app.start();
  state.shells.set("one", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  const first = TestNotification.sent[0]!;
  onNotificationBadgeClear.mock.calls[0]![0]();
  window.dispatchEvent(new Event("focus"));
  expect(state.badge).toHaveBeenLastCalledWith(0);
  expect(first.close).not.toHaveBeenCalled();

  state.shells.set("two", shell({ hasPendingApprovals: true }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(state.badge).toHaveBeenLastCalledWith(1);
  window.dispatchEvent(new Event("focus"));
  expect(first.close).not.toHaveBeenCalled();
  first.dispatchEvent(new Event("click"));
  expect(first.close).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
  const second = TestNotification.sent[1]!;
  expect(second.close).not.toHaveBeenCalled();
  state.shells.set("two", shell({ hasPendingApprovals: true, pendingRequestId: "request-2" }));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(3));
  const replacement = TestNotification.sent[2]!;
  expect(replacement.tag).not.toBe(second.tag);
  second.dispatchEvent(new Event("close"));
  expect(state.badge).toHaveBeenLastCalledWith(1);
  window.dispatchEvent(new Event("focus"));
  app.openThread("two", "thread");
  expect(replacement.close).toHaveBeenCalledOnce();
});

it("gives each Windows notification for a thread its own tag and closes the previous one", async () => {
  await using app = setup();
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  app.start();
  const waiting = (pendingRequestId: string) =>
    shell({ hasPendingApprovals: true, pendingRequestId });
  state.shells.set("one", waiting("request-1"));
  state.shells.set("one", waiting("request-2"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  const [first, second] = TestNotification.sent;
  expect(second!.tag).not.toBe(first!.tag);
  expect(first!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(1);
  second!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
  });
});

it("follows this tab's project filter without replaying suppressed alerts", async () => {
  await using app = setup();
  app.start();
  const completed = (turnId: string, completedAt: string) =>
    shell({ latestTurn: { turnId, state: "completed", completedAt } });
  const titles = () => TestNotification.sent.map(({ title }) => title);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  state.shells.set("one", completed("turn", "2026-09-13T07:00:01.000Z"));
  expect(titles()).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();

  useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  expect(titles()).toEqual([]);

  state.shells.set(
    "one",
    shell({ latestTurn: { turnId: "next", state: "running", completedAt: null } }),
  );
  state.shells.set("one", completed("next", "2026-09-13T07:00:05.000Z"));
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(titles()).toEqual(["Thread completed"]);

  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
  expect(state.badge).toHaveBeenLastCalledWith(0);
});

it("notifies like the sidebar when the filtered project has not loaded", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["offline:/repo/elsewhere"] });
  app.start();
  state.shells.set(
    "one",
    shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
    }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map(({ title }) => title)).toEqual(["Thread completed"]);
});

const sideChat = (latestTurn: (typeof thread)["latestTurn"], hasPendingApprovals = false) => ({
  status: "live",
  snapshot: Option.some({
    threads: [
      toV2ThreadShell({ ...thread, id: "parent" }),
      {
        ...toV2ThreadShell({
          ...thread,
          id: "side-chat",
          title: "Side question",
          latestTurn,
          hasPendingApprovals,
        }),
        lineage: {
          rootThreadId: "parent",
          parentThreadId: "parent",
          relationshipToParent: "fork",
          sideChat: true,
        },
      },
    ],
  }),
});

it("notifies when a side chat finishes", async () => {
  await using app = setup();
  state.shells.set("one", sideChat(thread.latestTurn));
  app.start();
  // Its requests notify through the parent, so only the result is its own.
  state.shells.set("one", sideChat(thread.latestTurn, true));
  state.shells.set(
    "one",
    sideChat({ turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent[0]?.title).toBe("Thread completed");
  expect(TestNotification.sent[0]?.options.body).toBe("Side question");
  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: EnvironmentId.make("one"), threadId: "parent" },
  });
});

it.each(["macOS notification", "toast"])(
  "closes a side chat's %s when its parent opens with it in the panel",
  async (surface) => {
    await using app = setup();
    using _bridge = stubGlobal("desktopBridge", {
      getClientPlatform: () => "darwin",
      onNotificationBadgeClear: () => () => {},
      revealWindow: async () => {},
    });
    const parentRef = {
      environmentId: EnvironmentId.make("one"),
      threadId: ThreadId.make("parent"),
    };
    useRightPanelStore.getState().openThread(parentRef, ThreadId.make("side-chat"));
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => useRightPanelStore.getState().removeThread(parentRef));
    state.inApp = true;
    focused = surface === "toast";
    state.toast.mockReturnValue("side-chat-toast");
    state.shells.set("one", sideChat(thread.latestTurn));
    app.start();
    app.openThread("one", "elsewhere");
    state.shells.set(
      "one",
      sideChat({ turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" }),
    );
    const sent = () => (surface === "toast" ? state.toast.mock.calls : TestNotification.sent);
    await vi.waitFor(() => expect(sent()).toHaveLength(1));

    focused = true;
    window.dispatchEvent(new Event("focus"));
    app.openThread("one", "parent");
    if (surface === "toast") expect(state.closeToast).toHaveBeenCalledWith("side-chat-toast");
    else expect(TestNotification.sent[0]!.close).toHaveBeenCalledOnce();
  },
);

// Fork: the bot strip ignores the project filter, so a bot's notifications do too; see FORK.md.
it("notifies about a bot outside this tab's project filter", async () => {
  await using app = setup();
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["one:/repo/other"] });
  const bot = (latestTurn: typeof thread.latestTurn) =>
    shell({ latestTurn }, { id: "bot-project", title: "Bot", latestTurn });
  state.shells.set("one", bot({ turnId: "turn", state: "running", completedAt: null }));
  app.start();
  state.shells.set(
    "one",
    bot({ turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" }),
  );
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map(({ options }) => options.body)).toEqual([
    expect.stringContaining("Bot"),
  ]);
});

// Fork: reconciles server latestRunQuiet with fork-visible inline outputs (R1-1a/b).
it("notifies for a bot quiet routine with viewedImagePath despite latestRunQuiet, and silences truly empty native routines", async () => {
  await using app = setup();
  const botThreadId = ThreadId.make("bot-project");
  const envId = EnvironmentId.make("one");
  const stateKey = `${envId}:${botThreadId}`;
  const requestedAt = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");
  const completedAt = "2026-09-13T07:00:05.000Z";
  const makeShell = (threads: ReadonlyArray<Record<string, unknown>>) => ({
    status: "live",
    snapshot: Option.some({ threads }),
  });
  const makeBotShell = (overrides: {
    readonly turnId: string;
    readonly state: "running" | "completed";
    readonly completedAt: string | null;
    readonly latestRunQuiet?: boolean;
  }) => ({
    ...toV2ThreadShell({
      ...thread,
      id: botThreadId,
      title: "Bot",
      latestTurn: {
        turnId: overrides.turnId,
        state: overrides.state,
        completedAt: overrides.completedAt,
      },
    }),
    latestUserMessageAt: requestedAt,
    latestRunQuiet: overrides.latestRunQuiet ?? false,
  });
  const setProjection = (data: {
    readonly runs: OrchestrationV2ThreadProjection["runs"];
    readonly messages: OrchestrationV2ThreadProjection["messages"];
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  }) => {
    registry.set(
      threadStateByKeyAtom(stateKey),
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        status: "live",
        data: Option.some({
          attempts: [],
          nodes: [],
          ...data,
        } as unknown as OrchestrationV2ThreadProjection),
      }),
    );
  };

  // Non-bot thread with latestRunQuiet=true stays silent (stock upstream behavior).
  const ordinaryRunning = {
    ...toV2ThreadShell({
      ...thread,
      id: "ordinary",
      title: "Ordinary",
      latestTurn: { turnId: "ord-1", state: "running", completedAt: null },
    }),
    latestUserMessageAt: requestedAt,
    latestRunQuiet: false,
  };
  const ordinaryQuietDone = {
    ...toV2ThreadShell({
      ...thread,
      id: "ordinary",
      title: "Ordinary",
      latestTurn: { turnId: "ord-1", state: "completed", completedAt },
    }),
    latestUserMessageAt: requestedAt,
    latestRunQuiet: true,
  };

  // Start with both threads running; bot starts a [[cicha-rutyna]] run.
  const run1 = RunId.make("run-image");
  const prompt1Id = MessageId.make("prompt-image");
  const prompt1 = {
    id: prompt1Id,
    runId: run1,
    nodeId: null,
    role: "user" as const,
    text: `Sprawdź wykres. ${QUIET_ROUTINE_PROMPT_SENTENCE}`,
    scheduledTaskId: ScheduledTaskId.make("task-1"),
    streaming: false,
    createdAt: requestedAt,
    updatedAt: requestedAt,
  };
  const prompt1Item = {
    id: "item-prompt-1",
    threadId: botThreadId,
    runId: run1,
    nodeId: null,
    type: "user_message",
    messageId: prompt1Id,
    text: prompt1.text,
    scheduledTaskId: prompt1.scheduledTaskId,
    attachments: [],
    status: "completed",
    createdAt: requestedAt,
    updatedAt: requestedAt,
  } as unknown as OrchestrationV2TurnItem;
  setProjection({
    runs: [
      {
        id: run1,
        ordinal: 1,
        userMessageId: prompt1Id,
        rootNodeId: NodeId.make("node-1"),
        status: "running",
        requestedAt,
        startedAt: requestedAt,
        completedAt: null,
      } as never,
    ],
    messages: [prompt1 as never],
    turnItems: [prompt1Item],
  });
  state.shells.set(
    "one",
    makeShell([
      ordinaryRunning,
      makeBotShell({ turnId: run1, state: "running", completedAt: null }),
    ]),
  );
  app.start();

  // Case (a): bot completes with viewedImagePath and no text; stock server marks latestRunQuiet=true.
  state.shells.set(
    "one",
    makeShell([
      ordinaryQuietDone,
      makeBotShell({ turnId: run1, state: "completed", completedAt, latestRunQuiet: true }),
    ]),
  );
  // While projection still shows running, completion is held (not silently dropped).
  expect(TestNotification.sent).toHaveLength(0);
  setProjection({
    runs: [
      {
        id: run1,
        ordinal: 1,
        userMessageId: prompt1Id,
        rootNodeId: NodeId.make("node-1"),
        status: "completed",
        requestedAt,
        startedAt: requestedAt,
        completedAt: DateTime.makeUnsafe(completedAt),
      } as never,
    ],
    messages: [prompt1 as never],
    turnItems: [
      prompt1Item,
      {
        id: "item-image-1",
        threadId: botThreadId,
        runId: run1,
        nodeId: NodeId.make("node-1"),
        type: "dynamic_tool",
        toolName: "view_image",
        input: {},
        viewedImagePath: "/tmp/chart.png",
        status: "completed",
      } as unknown as OrchestrationV2TurnItem,
    ],
  });
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));
  expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
    ["Thread completed", "Bot"],
  ]);

  // Case (b): truly empty native routine completes with latestRunQuiet=true, then a fork quiet
  // routine completes with [[nic-nowego]]; neither notifies.
  const run2 = RunId.make("run-native-empty");
  const prompt2Id = MessageId.make("prompt-native-empty");
  const prompt2 = {
    id: prompt2Id,
    runId: run2,
    nodeId: null,
    role: "user" as const,
    text: "Sprawdź stan i nic nie pisz, jeśli brak zmian.",
    scheduledTaskId: ScheduledTaskId.make("task-2"),
    streaming: false,
    createdAt: DateTime.makeUnsafe("2026-09-13T07:01:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-09-13T07:01:00.000Z"),
  };
  const prompt2Item = {
    id: "item-prompt-2",
    threadId: botThreadId,
    runId: run2,
    nodeId: null,
    type: "user_message",
    messageId: prompt2Id,
    text: prompt2.text,
    scheduledTaskId: prompt2.scheduledTaskId,
    attachments: [],
    status: "completed",
  } as unknown as OrchestrationV2TurnItem;
  const run2CompletedAt = "2026-09-13T07:01:05.000Z";
  setProjection({
    runs: [
      {
        id: run1,
        ordinal: 1,
        userMessageId: prompt1Id,
        rootNodeId: NodeId.make("node-1"),
        status: "completed",
        requestedAt,
        startedAt: requestedAt,
        completedAt: DateTime.makeUnsafe(completedAt),
      } as never,
      {
        id: run2,
        ordinal: 2,
        userMessageId: prompt2Id,
        rootNodeId: NodeId.make("node-2"),
        status: "completed",
        requestedAt: prompt2.createdAt,
        startedAt: prompt2.createdAt,
        completedAt: DateTime.makeUnsafe(run2CompletedAt),
      } as never,
    ],
    messages: [prompt1 as never, prompt2 as never],
    turnItems: [prompt1Item, prompt2Item],
  });
  state.shells.set(
    "one",
    makeShell([
      ordinaryQuietDone,
      makeBotShell({
        turnId: run2,
        state: "completed",
        completedAt: run2CompletedAt,
        latestRunQuiet: true,
      }),
    ]),
  );

  const run3 = RunId.make("run-fork-empty");
  const prompt3Id = MessageId.make("prompt-fork-empty");
  const reply3Id = MessageId.make("reply-fork-empty");
  const prompt3 = {
    id: prompt3Id,
    runId: run3,
    nodeId: null,
    role: "user" as const,
    text: `Sprawdź ponownie. ${QUIET_ROUTINE_PROMPT_SENTENCE}`,
    scheduledTaskId: ScheduledTaskId.make("task-3"),
    streaming: false,
    createdAt: DateTime.makeUnsafe("2026-09-13T07:02:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-09-13T07:02:00.000Z"),
  };
  const reply3 = {
    id: reply3Id,
    runId: run3,
    nodeId: NodeId.make("node-3"),
    role: "assistant" as const,
    text: QUIET_ROUTINE_EMPTY_REPLY,
    streaming: false,
    createdAt: DateTime.makeUnsafe("2026-09-13T07:02:05.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-09-13T07:02:05.000Z"),
  };
  setProjection({
    runs: [
      {
        id: run1,
        ordinal: 1,
        userMessageId: prompt1Id,
        rootNodeId: NodeId.make("node-1"),
        status: "completed",
        requestedAt,
        startedAt: requestedAt,
        completedAt: DateTime.makeUnsafe(completedAt),
      } as never,
      {
        id: run2,
        ordinal: 2,
        userMessageId: prompt2Id,
        rootNodeId: NodeId.make("node-2"),
        status: "completed",
        requestedAt: prompt2.createdAt,
        startedAt: prompt2.createdAt,
        completedAt: DateTime.makeUnsafe(run2CompletedAt),
      } as never,
      {
        id: run3,
        ordinal: 3,
        userMessageId: prompt3Id,
        rootNodeId: NodeId.make("node-3"),
        status: "completed",
        requestedAt: prompt3.createdAt,
        startedAt: prompt3.createdAt,
        completedAt: reply3.createdAt,
      } as never,
    ],
    messages: [prompt1 as never, prompt2 as never, prompt3 as never, reply3 as never],
    turnItems: [
      prompt1Item,
      prompt2Item,
      {
        id: "item-prompt-3",
        threadId: botThreadId,
        runId: run3,
        nodeId: null,
        type: "user_message",
        messageId: prompt3Id,
        text: prompt3.text,
        scheduledTaskId: prompt3.scheduledTaskId,
        attachments: [],
        status: "completed",
      } as unknown as OrchestrationV2TurnItem,
      {
        id: "item-reply-3",
        threadId: botThreadId,
        runId: run3,
        nodeId: NodeId.make("node-3"),
        type: "assistant_message",
        messageId: reply3Id,
        text: QUIET_ROUTINE_EMPTY_REPLY,
        streaming: false,
        status: "completed",
      } as unknown as OrchestrationV2TurnItem,
    ],
  });
  state.shells.set(
    "one",
    makeShell([
      ordinaryQuietDone,
      makeBotShell({
        turnId: run3,
        state: "completed",
        completedAt: "2026-09-13T07:02:05.000Z",
        latestRunQuiet: false,
      }),
    ]),
  );
  await Promise.resolve();
  expect(TestNotification.sent).toHaveLength(1);

  // Deferred case (a): viewedImagePath + latestRunQuiet=true completes and is held while the next
  // run starts before the projection catches up; deferred resolution must still notify once told.
  const run4 = RunId.make("run-deferred-image");
  const prompt4Id = MessageId.make("prompt-deferred-image");
  const prompt4At = DateTime.makeUnsafe("2026-09-13T07:03:00.000Z");
  const run4CompletedAt = "2026-09-13T07:03:05.000Z";
  const run5 = RunId.make("run-after-deferred");
  const prompt4 = {
    id: prompt4Id,
    runId: run4,
    nodeId: null,
    role: "user" as const,
    text: `Sprawdź ponownie. ${QUIET_ROUTINE_PROMPT_SENTENCE}`,
    scheduledTaskId: ScheduledTaskId.make("task-4"),
    streaming: false,
    createdAt: prompt4At,
    updatedAt: prompt4At,
  };
  const prompt4Item = {
    id: "item-prompt-4",
    threadId: botThreadId,
    runId: run4,
    nodeId: null,
    type: "user_message",
    messageId: prompt4Id,
    text: prompt4.text,
    scheduledTaskId: prompt4.scheduledTaskId,
    attachments: [],
    status: "completed",
  } as unknown as OrchestrationV2TurnItem;
  // Projection does not hold run4 yet when run4 completes (held) and run5 starts right after.
  state.shells.set(
    "one",
    makeShell([
      ordinaryQuietDone,
      makeBotShell({
        turnId: run4,
        state: "completed",
        completedAt: run4CompletedAt,
        latestRunQuiet: true,
      }),
    ]),
  );
  state.shells.set(
    "one",
    makeShell([
      ordinaryQuietDone,
      makeBotShell({
        turnId: run5,
        state: "running",
        completedAt: null,
        latestRunQuiet: false,
      }),
    ]),
  );
  expect(TestNotification.sent).toHaveLength(1);
  setProjection({
    runs: [
      {
        id: run4,
        ordinal: 4,
        userMessageId: prompt4Id,
        rootNodeId: NodeId.make("node-4"),
        status: "completed",
        requestedAt: prompt4At,
        startedAt: prompt4At,
        completedAt: DateTime.makeUnsafe(run4CompletedAt),
      } as never,
    ],
    messages: [prompt4 as never],
    turnItems: [
      prompt4Item,
      {
        id: "item-image-4",
        threadId: botThreadId,
        runId: run4,
        nodeId: NodeId.make("node-4"),
        type: "dynamic_tool",
        toolName: "view_image",
        input: {},
        viewedImagePath: "/tmp/deferred.png",
        status: "completed",
      } as unknown as OrchestrationV2TurnItem,
    ],
  });
  await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
  expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
    ["Thread completed", "Bot"],
    ["Thread completed", "Bot"],
  ]);
});

// Fork: regression R2-1 — shell completed/latestRunQuiet=true arriving before details catch up
// for an untagged scheduled routine must wait instead of caching overridesNativeQuiet=true.
it("waits when an untagged native quiet run reports completed before details catch up, silencing empty runs and notifying inline images once", async () => {
  await using app = setup();
  const botThreadId = ThreadId.make("bot-project");
  const envId = EnvironmentId.make("one");
  const stateKey = `${envId}:${botThreadId}`;
  const makeShell = (threads: ReadonlyArray<Record<string, unknown>>) => ({
    status: "live",
    snapshot: Option.some({ threads }),
  });
  const makeBotShell = (overrides: {
    readonly turnId: string;
    readonly state: "running" | "completed";
    readonly requestedAt: DateTime.Utc;
    readonly completedAt: string | null;
    readonly latestRunQuiet?: boolean;
  }) => ({
    ...toV2ThreadShell({
      ...thread,
      id: botThreadId,
      title: "Bot",
      latestTurn: {
        turnId: overrides.turnId,
        state: overrides.state,
        completedAt: overrides.completedAt,
      },
    }),
    latestRunRequestedAt: overrides.requestedAt,
    latestRunStartedAt: overrides.requestedAt,
    latestUserMessageAt: overrides.requestedAt,
    latestRunQuiet: overrides.latestRunQuiet ?? false,
  });
  const setProjection = (data: {
    readonly runs: OrchestrationV2ThreadProjection["runs"];
    readonly messages: OrchestrationV2ThreadProjection["messages"];
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  }) => {
    registry.set(
      threadStateByKeyAtom(stateKey),
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        status: "live",
        data: Option.some({
          attempts: [],
          nodes: [],
          ...data,
        } as unknown as OrchestrationV2ThreadProjection),
      }),
    );
  };

  // Keep a BotStrip-like subscriber on viewAtom before startThreadNotifications subscribes to the
  // shell atom, ensuring viewAtom notifications never observe a stale shell in reobserve().
  const stopViewWatch = registry.subscribe(
    testQuietRoutine.viewAtom({ environmentId: envId, threadId: botThreadId }),
    () => undefined,
  );
  try {
    // Run 1: untagged run completes with latestRunQuiet=true while details are still running, then
    // details catch up with inline viewedImagePath -> notifies exactly once (baseline = 1).
    const run1 = RunId.make("run-r2-img-1");
    const prompt1Id = MessageId.make("prompt-r2-1");
    const prompt1At = DateTime.makeUnsafe("2026-09-13T08:00:00.000Z");
    const run1CompletedAt = "2026-09-13T08:00:05.000Z";
    const prompt1 = {
      id: prompt1Id,
      runId: run1,
      nodeId: null,
      role: "user" as const,
      text: "Sprawdź wykres bez tagu.",
      scheduledTaskId: ScheduledTaskId.make("task-r2-1"),
      streaming: false,
      createdAt: prompt1At,
      updatedAt: prompt1At,
    };
    const prompt1Item = {
      id: "item-r2-prompt-1",
      threadId: botThreadId,
      runId: run1,
      nodeId: null,
      type: "user_message",
      messageId: prompt1Id,
      text: prompt1.text,
      scheduledTaskId: prompt1.scheduledTaskId,
      attachments: [],
      status: "completed",
    } as unknown as OrchestrationV2TurnItem;
    const image1Item = {
      id: "item-r2-image-1",
      threadId: botThreadId,
      runId: run1,
      nodeId: NodeId.make("node-r2-1"),
      type: "dynamic_tool",
      toolName: "view_image",
      input: {},
      viewedImagePath: "/tmp/r2-chart-1.png",
      status: "completed",
    } as unknown as OrchestrationV2TurnItem;
    const run1Running = {
      id: run1,
      ordinal: 1,
      userMessageId: prompt1Id,
      rootNodeId: NodeId.make("node-r2-1"),
      status: "running",
      requestedAt: prompt1At,
      startedAt: prompt1At,
      completedAt: null,
    } as never;
    const run1Completed = {
      id: run1,
      ordinal: 1,
      userMessageId: prompt1Id,
      rootNodeId: NodeId.make("node-r2-1"),
      status: "completed",
      requestedAt: prompt1At,
      startedAt: prompt1At,
      completedAt: DateTime.makeUnsafe(run1CompletedAt),
    } as never;

    setProjection({ runs: [run1Running], messages: [prompt1 as never], turnItems: [prompt1Item] });
    state.shells.set(
      "one",
      makeShell([
        makeBotShell({
          turnId: run1,
          state: "running",
          requestedAt: prompt1At,
          completedAt: null,
        }),
      ]),
    );
    app.start();

    // Shell reports completed + latestRunQuiet=true BEFORE details projection catches up.
    state.shells.set(
      "one",
      makeShell([
        makeBotShell({
          turnId: run1,
          state: "completed",
          requestedAt: prompt1At,
          completedAt: run1CompletedAt,
          latestRunQuiet: true,
        }),
      ]),
    );
    await Promise.resolve();
    expect(TestNotification.sent).toHaveLength(0);

    // Details catch up with viewedImagePath: notification fires exactly once.
    setProjection({
      runs: [run1Completed],
      messages: [prompt1 as never],
      turnItems: [prompt1Item, image1Item],
    });
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(1));

    // Run 2: untagged native empty routine. Shell reports completed + latestRunQuiet=true WHILE
    // details still show run 2 running, then details catch up as completed empty -> no 2nd notice.
    const run2 = RunId.make("run-r2-empty-2");
    const prompt2Id = MessageId.make("prompt-r2-2");
    const prompt2At = DateTime.makeUnsafe("2026-09-13T08:01:00.000Z");
    const run2CompletedAt = "2026-09-13T08:01:05.000Z";
    const prompt2 = {
      id: prompt2Id,
      runId: run2,
      nodeId: null,
      role: "user" as const,
      text: "Sprawdź stan bez tagu i nic nie pisz, jeśli brak zmian.",
      scheduledTaskId: ScheduledTaskId.make("task-r2-2"),
      streaming: false,
      createdAt: prompt2At,
      updatedAt: prompt2At,
    };
    const prompt2Item = {
      id: "item-r2-prompt-2",
      threadId: botThreadId,
      runId: run2,
      nodeId: null,
      type: "user_message",
      messageId: prompt2Id,
      text: prompt2.text,
      scheduledTaskId: prompt2.scheduledTaskId,
      attachments: [],
      status: "completed",
    } as unknown as OrchestrationV2TurnItem;
    const run2Running = {
      id: run2,
      ordinal: 2,
      userMessageId: prompt2Id,
      rootNodeId: NodeId.make("node-r2-2"),
      status: "running",
      requestedAt: prompt2At,
      startedAt: prompt2At,
      completedAt: null,
    } as never;
    const run2Completed = {
      id: run2,
      ordinal: 2,
      userMessageId: prompt2Id,
      rootNodeId: NodeId.make("node-r2-2"),
      status: "completed",
      requestedAt: prompt2At,
      startedAt: prompt2At,
      completedAt: DateTime.makeUnsafe(run2CompletedAt),
    } as never;

    setProjection({
      runs: [run1Completed, run2Running],
      messages: [prompt1 as never, prompt2 as never],
      turnItems: [prompt1Item, image1Item, prompt2Item],
    });
    state.shells.set(
      "one",
      makeShell([
        makeBotShell({
          turnId: run2,
          state: "running",
          requestedAt: prompt2At,
          completedAt: null,
        }),
      ]),
    );
    // Shell finishes natively quiet while details STILL report run2 running.
    state.shells.set(
      "one",
      makeShell([
        makeBotShell({
          turnId: run2,
          state: "completed",
          requestedAt: prompt2At,
          completedAt: run2CompletedAt,
          latestRunQuiet: true,
        }),
      ]),
    );
    expect(
      registry.get(testQuietRoutine.viewAtom({ environmentId: envId, threadId: botThreadId })),
    ).toEqual({ kind: "pending", runId: run2 });

    // Details catch up as completed empty: must settle quiet without sending a 2nd notification.
    setProjection({
      runs: [run1Completed, run2Completed],
      messages: [prompt1 as never, prompt2 as never],
      turnItems: [prompt1Item, image1Item, prompt2Item],
    });
    expect(
      registry.get(testQuietRoutine.viewAtom({ environmentId: envId, threadId: botThreadId })),
    ).toMatchObject({ kind: "quiet", runId: run2, settled: true });

    // Run 3: deferred untagged native empty run — shell completes with latestRunQuiet=true while
    // details still show running, then run 4 starts before run 3 details catch up as empty.
    const run3 = RunId.make("run-r2-deferred-empty-3");
    const prompt3Id = MessageId.make("prompt-r2-3");
    const prompt3At = DateTime.makeUnsafe("2026-09-13T08:02:00.000Z");
    const run3CompletedAt = "2026-09-13T08:02:05.000Z";
    const prompt3 = {
      id: prompt3Id,
      runId: run3,
      nodeId: null,
      role: "user" as const,
      text: "Kolejne sprawdzenie bez tagu.",
      scheduledTaskId: ScheduledTaskId.make("task-r2-3"),
      streaming: false,
      createdAt: prompt3At,
      updatedAt: prompt3At,
    };
    const prompt3Item = {
      id: "item-r2-prompt-3",
      threadId: botThreadId,
      runId: run3,
      nodeId: null,
      type: "user_message",
      messageId: prompt3Id,
      text: prompt3.text,
      scheduledTaskId: prompt3.scheduledTaskId,
      attachments: [],
      status: "completed",
    } as unknown as OrchestrationV2TurnItem;
    const run3Running = {
      id: run3,
      ordinal: 3,
      userMessageId: prompt3Id,
      rootNodeId: NodeId.make("node-r2-3"),
      status: "running",
      requestedAt: prompt3At,
      startedAt: prompt3At,
      completedAt: null,
    } as never;
    const run3Completed = {
      id: run3,
      ordinal: 3,
      userMessageId: prompt3Id,
      rootNodeId: NodeId.make("node-r2-3"),
      status: "completed",
      requestedAt: prompt3At,
      startedAt: prompt3At,
      completedAt: DateTime.makeUnsafe(run3CompletedAt),
    } as never;

    const run4 = RunId.make("run-r2-img-4");
    const prompt4Id = MessageId.make("prompt-r2-4");
    const prompt4At = DateTime.makeUnsafe("2026-09-13T08:03:00.000Z");
    const run4CompletedAt = "2026-09-13T08:03:05.000Z";
    const prompt4 = {
      id: prompt4Id,
      runId: run4,
      nodeId: null,
      role: "user" as const,
      text: "Sprawdź drugi wykres bez tagu.",
      scheduledTaskId: ScheduledTaskId.make("task-r2-4"),
      streaming: false,
      createdAt: prompt4At,
      updatedAt: prompt4At,
    };
    const prompt4Item = {
      id: "item-r2-prompt-4",
      threadId: botThreadId,
      runId: run4,
      nodeId: null,
      type: "user_message",
      messageId: prompt4Id,
      text: prompt4.text,
      scheduledTaskId: prompt4.scheduledTaskId,
      attachments: [],
      status: "completed",
    } as unknown as OrchestrationV2TurnItem;
    const image4Item = {
      id: "item-r2-image-4",
      threadId: botThreadId,
      runId: run4,
      nodeId: NodeId.make("node-r2-4"),
      type: "dynamic_tool",
      toolName: "view_image",
      input: {},
      viewedImagePath: "/tmp/r2-chart-4.png",
      status: "completed",
    } as unknown as OrchestrationV2TurnItem;
    const run4Running = {
      id: run4,
      ordinal: 4,
      userMessageId: prompt4Id,
      rootNodeId: NodeId.make("node-r2-4"),
      status: "running",
      requestedAt: prompt4At,
      startedAt: prompt4At,
      completedAt: null,
    } as never;
    const run4Completed = {
      id: run4,
      ordinal: 4,
      userMessageId: prompt4Id,
      rootNodeId: NodeId.make("node-r2-4"),
      status: "completed",
      requestedAt: prompt4At,
      startedAt: prompt4At,
      completedAt: DateTime.makeUnsafe(run4CompletedAt),
    } as never;

    setProjection({
      runs: [run1Completed, run2Completed, run3Running],
      messages: [prompt1 as never, prompt2 as never, prompt3 as never],
      turnItems: [prompt1Item, image1Item, prompt2Item, prompt3Item],
    });
    state.shells.set(
      "one",
      makeShell([
        makeBotShell({
          turnId: run3,
          state: "completed",
          requestedAt: prompt3At,
          completedAt: run3CompletedAt,
          latestRunQuiet: true,
        }),
      ]),
    );
    state.shells.set(
      "one",
      makeShell([
        makeBotShell({
          turnId: run4,
          state: "running",
          requestedAt: prompt4At,
          completedAt: null,
        }),
      ]),
    );
    // Run 3 details catch up as completed empty while run 4 is running -> deferred drops silently.
    setProjection({
      runs: [run1Completed, run2Completed, run3Completed, run4Running],
      messages: [prompt1 as never, prompt2 as never, prompt3 as never, prompt4 as never],
      turnItems: [prompt1Item, image1Item, prompt2Item, prompt3Item, prompt4Item],
    });
    // Run 4 completes with latestRunQuiet=true while details still show run 4 running, then catches
    // up with viewedImagePath -> fires the 2nd notification total (proving run 2 & run 3 sent 0).
    state.shells.set(
      "one",
      makeShell([
        makeBotShell({
          turnId: run4,
          state: "completed",
          requestedAt: prompt4At,
          completedAt: run4CompletedAt,
          latestRunQuiet: true,
        }),
      ]),
    );
    expect(TestNotification.sent).toHaveLength(1);
    setProjection({
      runs: [run1Completed, run2Completed, run3Completed, run4Completed],
      messages: [prompt1 as never, prompt2 as never, prompt3 as never, prompt4 as never],
      turnItems: [prompt1Item, image1Item, prompt2Item, prompt3Item, prompt4Item, image4Item],
    });
    await vi.waitFor(() => expect(TestNotification.sent).toHaveLength(2));
    expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
      ["Thread completed", "Bot"],
      ["Thread completed", "Bot"],
    ]);
  } finally {
    stopViewWatch();
  }
});
