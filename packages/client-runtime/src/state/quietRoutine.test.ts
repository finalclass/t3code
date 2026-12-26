import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { botFiles } from "./bots.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveProjectFolderDot } from "./threadListLayout.ts";
import { hasUnseenCompletion } from "./threadStatus.ts";
import {
  classifyQuietRoutineRun,
  createQuietRoutineAtoms,
  foldQuietRoutineEntries,
  hideQuietRoutineRun,
  placeQuietRoutineFolds,
  isQuietRoutineEmptyReply,
  isQuietRoutinePrompt,
  previousVisibleRun,
  QUIET_ROUTINE_EMPTY_REPLY,
  QUIET_ROUTINE_PROMPT_SENTENCE,
  QUIET_ROUTINE_TAG,
  quietRoutineNeed,
  quietRoutineNotification,
  quietRoutineShell,
  stepQuietRoutine,
} from "./quietRoutine.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE, type EnvironmentThreadState } from "./threadState.ts";

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-10T07:${String(minute).padStart(2, "0")}:00.000Z`);
const iso = (minute: number) => DateTime.formatIso(at(minute));

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    userMessageId: MessageId.make(`prompt-${ordinal}`),
    rootNodeId: NodeId.make(`node-${ordinal}`),
    status,
    requestedAt: at(ordinal * 2),
    startedAt: at(ordinal * 2),
    completedAt: status === "running" ? null : at(ordinal * 2 + 1),
    ...extra,
  } as OrchestrationV2Run;
}

function message(
  fields: Omit<Partial<OrchestrationV2ConversationMessage>, "id"> & {
    readonly id: string;
    readonly role: OrchestrationV2ConversationMessage["role"];
    readonly text: string;
  },
): OrchestrationV2ConversationMessage {
  return {
    runId: null,
    nodeId: null,
    streaming: false,
    createdAt: at(0),
    updatedAt: at(0),
    ...fields,
    id: MessageId.make(fields.id),
  } as OrchestrationV2ConversationMessage;
}

const taskId = ScheduledTaskId.make("task-1");
const quietPrompt = (ordinal: number) =>
  message({
    id: `prompt-${ordinal}`,
    role: "user",
    text: `Sprawdź skrzynkę. ${QUIET_ROUTINE_PROMPT_SENTENCE}`,
    scheduledTaskId: taskId,
  });
const nativeScheduledPrompt = (ordinal: number) =>
  message({
    id: `prompt-${ordinal}`,
    role: "user",
    text: "Sprawdź skrzynkę i jeśli nic nie ma, zakończ bez odpowiedzi.",
    scheduledTaskId: taskId,
  });
const userPrompt = (ordinal: number) =>
  message({ id: `prompt-${ordinal}`, role: "user", text: "Co nowego?" });
const reply = (
  ordinal: number,
  text: string,
  extra: Partial<OrchestrationV2ConversationMessage> = {},
) =>
  message({
    id: `reply-${ordinal}-${text.length}`,
    role: "assistant",
    text,
    runId: RunId.make(`run-${ordinal}`),
    nodeId: NodeId.make(`node-${ordinal}`),
    createdAt: at(ordinal * 2 + 1),
    ...extra,
  });

function node(
  id: string,
  fields: Omit<Partial<OrchestrationV2ExecutionNode>, "rootNodeId"> & {
    readonly rootNodeId: string;
  },
): OrchestrationV2ExecutionNode {
  return {
    threadId: ThreadId.make("thread-1"),
    runId: null,
    parentNodeId: null,
    kind: "assistant_message",
    status: "completed",
    countsForRun: true,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: null,
    completedAt: null,
    ...fields,
    id: NodeId.make(id),
    rootNodeId: NodeId.make(fields.rootNodeId),
  } as OrchestrationV2ExecutionNode;
}

function attempt(ordinal: number, attemptOrdinal: number, rootNodeId: string) {
  return {
    id: `attempt-${ordinal}-${attemptOrdinal}`,
    runId: RunId.make(`run-${ordinal}`),
    attemptOrdinal,
    rootNodeId: NodeId.make(rootNodeId),
    reason: attemptOrdinal === 1 ? "initial" : "steering_restart",
    status: "completed",
  } as unknown as OrchestrationV2RunAttempt;
}

/** A turn item of any kind, in a run; `fields` sets its kind and the rest. */
function item(
  id: string,
  runId: RunId | null,
  fields: Record<string, unknown> & { readonly type: OrchestrationV2TurnItem["type"] },
): OrchestrationV2TurnItem {
  return {
    id,
    threadId: ThreadId.make("thread-1"),
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: at(0),
    completedAt: at(0),
    updatedAt: at(0),
    ...fields,
  } as unknown as OrchestrationV2TurnItem;
}

/** The turn item a message shows as: a prompt goes in the run whose prompt it is. */
function itemOf(
  message: OrchestrationV2ConversationMessage,
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2TurnItem {
  const runId = message.runId ?? runs.find((run) => run.userMessageId === message.id)?.id ?? null;
  const common = { nodeId: message.nodeId, messageId: message.id, text: message.text };
  if (message.role === "assistant") {
    return item(`item-${message.id}`, runId, {
      ...common,
      type: "assistant_message",
      streaming: message.streaming,
    });
  }
  if (message.role === "system") {
    return item(`item-${message.id}`, runId, { type: "system_notice", message: message.text });
  }
  return item(`item-${message.id}`, runId, {
    ...common,
    type: "user_message",
    inputIntent: "turn_start",
    attachments: [],
    ...(message.scheduledTaskId === undefined ? {} : { scheduledTaskId: message.scheduledTaskId }),
  });
}

/**
 * A projection holding just what the classifier reads: each message as its turn item, then
 * `items`. `turnItems` replaces the items made from messages, as a bounded projection's window.
 */
function projection(fields: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly nodes?: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly items?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
}) {
  const { items = [], turnItems, ...rest } = fields;
  return {
    attempts: [],
    nodes: [],
    ...rest,
    turnItems: turnItems ?? [
      ...fields.messages.map((message) => itemOf(message, fields.runs)),
      ...items,
    ],
  };
}

const FIXED_NOW = 1_800_000_000_000;

afterEach(() => {
  vi.useRealTimers();
});

describe("the contract", () => {
  it("is what the bot template tells a new bot", () => {
    const [agents] = botFiles("Cosmos");
    expect(agents.contents).toContain(QUIET_ROUTINE_PROMPT_SENTENCE);
    expect(agents.contents).toContain(`dokładnie \`${QUIET_ROUTINE_EMPTY_REPLY}\``);
  });

  it("states the tag and the marker in one sentence", () => {
    expect(QUIET_ROUTINE_PROMPT_SENTENCE).toContain(QUIET_ROUTINE_TAG);
    expect(QUIET_ROUTINE_PROMPT_SENTENCE).toContain(QUIET_ROUTINE_EMPTY_REPLY);
    // A check that could not run is reported, never hidden behind the marker.
    expect(QUIET_ROUTINE_PROMPT_SENTENCE).toContain(
      "Jeśli sprawdzenia nie udało się wykonać, napisz o tym normalnie.",
    );
  });

  it("takes only a scheduled task's prompt carrying the tag as quiet", () => {
    expect(isQuietRoutinePrompt(quietPrompt(1))).toBe(true);
    expect(
      isQuietRoutinePrompt(
        message({
          id: "scheduled-task-message:task-1:1:scheduled",
          role: "user",
          text: QUIET_ROUTINE_TAG,
        }),
      ),
    ).toBe(true);
    expect(isQuietRoutinePrompt(message({ id: "m", role: "user", text: QUIET_ROUTINE_TAG }))).toBe(
      false,
    );
    expect(isQuietRoutinePrompt({ ...quietPrompt(1), text: "Sprawdź skrzynkę." })).toBe(false);
    expect(isQuietRoutinePrompt({ ...quietPrompt(1), role: "assistant" })).toBe(false);
  });

  it("takes only the marker alone as an empty reply", () => {
    expect(isQuietRoutineEmptyReply(QUIET_ROUTINE_EMPTY_REPLY)).toBe(true);
    expect(isQuietRoutineEmptyReply(`  ${QUIET_ROUTINE_EMPTY_REPLY}\n`)).toBe(true);
    expect(isQuietRoutineEmptyReply(`\`${QUIET_ROUTINE_EMPTY_REPLY}\``)).toBe(true);
    expect(isQuietRoutineEmptyReply(`${QUIET_ROUTINE_EMPTY_REPLY}.`)).toBe(false);
    expect(isQuietRoutineEmptyReply(`Nic nowego. ${QUIET_ROUTINE_EMPTY_REPLY}`)).toBe(false);
    expect(isQuietRoutineEmptyReply("")).toBe(false);
    expect(isQuietRoutineEmptyReply("Nic nowego.")).toBe(false);
  });

  // C1-8: trimming and one pair of inline backticks are all the leeway there is.
  it("rejects the marker with other text, in a code block or repeated", () => {
    for (const text of [
      `\`${QUIET_ROUTINE_EMPTY_REPLY}\` i coś`,
      `\`${QUIET_ROUTINE_EMPTY_REPLY} i coś\``,
      `\`\`\`\n${QUIET_ROUTINE_EMPTY_REPLY}\n\`\`\``,
      `\`\`\`${QUIET_ROUTINE_EMPTY_REPLY}\`\`\``,
      `${QUIET_ROUTINE_EMPTY_REPLY} ${QUIET_ROUTINE_EMPTY_REPLY}`,
      `${QUIET_ROUTINE_EMPTY_REPLY}\n${QUIET_ROUTINE_EMPTY_REPLY}`,
      `> ${QUIET_ROUTINE_EMPTY_REPLY}`,
    ]) {
      expect(isQuietRoutineEmptyReply(text), text).toBe(false);
    }
  });
});

describe("classifyQuietRoutineRun", () => {
  const run1 = RunId.make("run-1");

  it("tells a quiet run that found nothing by its reply", () => {
    const quiet = projection({
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY)],
    });
    expect(classifyQuietRoutineRun(quiet, run1)).toBe("quiet-empty");
  });

  it("shows a quiet run that said something", () => {
    const spoke = projection({
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, `Jest nowy mail. ${QUIET_ROUTINE_EMPTY_REPLY}`)],
    });
    expect(classifyQuietRoutineRun(spoke, run1)).toBe("visible");
  });

  // C1-1: one reply with words is enough, wherever it falls in the run.
  it("shows a run where any reply of the agent says something besides the marker", () => {
    const before = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, "Sprawdzam."),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY, { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(before, run1)).toBe("visible");
    const after = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY),
        reply(1, "Jednak jest nowy mail.", { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(after, run1)).toBe("visible");
    const blank = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        reply(1, "  "),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY, { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(blank, run1)).toBe("quiet-empty");
  });

  // C1-3: a steer joins the run under the same run id.
  it("shows a run the user steered", () => {
    const steered = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        message({ id: "steer-1", role: "user", text: "A sprawdź też spam.", runId: run1 }),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY, { createdAt: at(4) }),
      ],
    });
    expect(classifyQuietRoutineRun(steered, run1)).toBe("visible");
    const system = projection({
      runs: [run(1, "completed")],
      messages: [
        quietPrompt(1),
        message({ id: "system-1", role: "system", text: "Wznowiono.", runId: run1 }),
        reply(1, QUIET_ROUTINE_EMPTY_REPLY),
      ],
    });
    expect(classifyQuietRoutineRun(system, run1)).toBe("visible");
  });

  // C1-4: whose reply it is follows the nodes, in each provider's shape.
  describe("tells the run's own replies by their nodes", () => {
    const emptyWith = (
      nodes: ReadonlyArray<OrchestrationV2ExecutionNode>,
      replies: ReadonlyArray<OrchestrationV2ConversationMessage>,
      attempts: ReadonlyArray<OrchestrationV2RunAttempt> = [],
    ) =>
      classifyQuietRoutineRun(
        projection({
          runs: [run(1, "completed")],
          messages: [quietPrompt(1), ...replies],
          nodes,
          attempts,
        }),
        run1,
      );

    it("Claude and ACP: the reply's node hangs straight under the turn's root", () => {
      const nodes = [
        node("msg-1", { runId: run1, parentNodeId: NodeId.make("node-1"), rootNodeId: "node-1" }),
      ];
      expect(
        emptyWith(nodes, [reply(1, QUIET_ROUTINE_EMPTY_REPLY, { nodeId: NodeId.make("msg-1") })]),
      ).toBe("quiet-empty");
      expect(emptyWith(nodes, [reply(1, "Nowy mail.", { nodeId: NodeId.make("msg-1") })])).toBe(
        "visible",
      );
    });

    it("Codex: the reply's node may sit deeper under the root", () => {
      const nodes = [
        node("tool-1", {
          runId: run1,
          parentNodeId: NodeId.make("node-1"),
          rootNodeId: "node-1",
          kind: "tool_call",
        }),
        node("msg-1", { runId: run1, parentNodeId: NodeId.make("tool-1"), rootNodeId: "node-1" }),
      ];
      expect(
        emptyWith(nodes, [reply(1, QUIET_ROUTINE_EMPTY_REPLY, { nodeId: NodeId.make("msg-1") })]),
      ).toBe("quiet-empty");
    });

    it("a steer restart: the new attempt's root is the run's agent too", () => {
      const nodes = [
        node("msg-2", { runId: run1, parentNodeId: NodeId.make("root-b"), rootNodeId: "root-b" }),
      ];
      const attempts = [attempt(1, 1, "node-1"), attempt(1, 2, "root-b")];
      expect(
        emptyWith(
          nodes,
          [reply(1, "Po restarcie: nowy mail.", { nodeId: NodeId.make("msg-2") })],
          attempts,
        ),
      ).toBe("visible");
      expect(
        emptyWith(
          nodes,
          [reply(1, QUIET_ROUTINE_EMPTY_REPLY, { nodeId: NodeId.make("msg-2") })],
          attempts,
        ),
      ).toBe("quiet-empty");
    });

    it("leaves a subagent's replies out", () => {
      const nodes = [
        node("sub-1", {
          runId: run1,
          parentNodeId: NodeId.make("node-1"),
          rootNodeId: "node-1",
          kind: "subagent",
        }),
        node("sub-msg", { runId: run1, parentNodeId: NodeId.make("sub-1"), rootNodeId: "node-1" }),
      ];
      expect(
        emptyWith(nodes, [
          reply(1, QUIET_ROUTINE_EMPTY_REPLY),
          reply(1, "Raport subagenta", { nodeId: NodeId.make("sub-msg"), createdAt: at(9) }),
        ]),
      ).toBe("quiet-empty");
    });

    it("shows a reply whose node it cannot place", () => {
      expect(
        emptyWith(
          [],
          [
            reply(1, QUIET_ROUTINE_EMPTY_REPLY),
            reply(1, "Skąd to?", { nodeId: NodeId.make("elsewhere"), createdAt: at(9) }),
          ],
        ),
      ).toBe("visible");
    });
  });

  it("shows failed, interrupted and reply-less quiet runs", () => {
    for (const status of ["failed", "interrupted", "cancelled"] as const) {
      const ended = projection({
        runs: [run(1, status)],
        messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY)],
      });
      expect(classifyQuietRoutineRun(ended, run1)).toBe("visible");
    }
    expect(
      classifyQuietRoutineRun(
        projection({ runs: [run(1, "completed")], messages: [quietPrompt(1)] }),
        run1,
      ),
    ).toBe("visible");
  });

  it("waits for a run or a reply the projection does not hold yet", () => {
    expect(classifyQuietRoutineRun(projection({ runs: [], messages: [] }), run1)).toBe("unknown");
    const streaming = projection({
      runs: [run(1, "completed")],
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY, { streaming: true })],
    });
    expect(classifyQuietRoutineRun(streaming, run1)).toBe("unknown");
  });

  // C2-1: a run is empty only when every item besides the prompt is listed as harmless.
  describe("takes a run as empty only when all its items are harmless", () => {
    const withItems = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
      classifyQuietRoutineRun(
        projection({
          runs: [run(1, "completed")],
          messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY)],
          items,
        }),
        run1,
      );
    const tool = (id: string, fields: Record<string, unknown>) =>
      item(id, run1, { type: "dynamic_tool", toolName: "read_mail", input: {}, ...fields });

    it("folds a run of work that shows nothing", () => {
      expect(
        withItems([
          item("reasoning", run1, { type: "reasoning", text: "Sprawdzam." }),
          item("command", run1, { type: "command_execution", command: "ls", output: "" }),
          item("search", run1, { type: "web_search", query: "poczta" }),
          tool("tool", { output: { content: [{ type: "text", text: "0 nowych" }] } }),
          item("checkpoint", run1, { type: "checkpoint" }),
        ]),
      ).toBe("quiet-empty");
    });

    it("shows a provider's notice, a question, an error or any other kind", () => {
      for (const type of [
        "system_notice",
        "user_input_request",
        "approval_request",
        "error",
        "notification",
        "proposed_plan",
        "secret_request",
        "handoff",
      ] as const) {
        expect(withItems([item(type, run1, { type, message: "Uwaga." })]), type).toBe("visible");
      }
    });

    it("shows a tool whose output the timeline shows inline", () => {
      expect(
        withItems([tool("sent", { toolName: "send_to_user", input: { message: "Hej" } })]),
      ).toBe("visible");
      expect(withItems([tool("html", { output: { htmlRender: { html: "<p>" } } })])).toBe(
        "visible",
      );
      expect(withItems([tool("image", { viewedImagePath: "/tmp/a.png" })])).toBe("visible");
    });

    // C2-1: a kind on the list still shows the run when its state asks something of the user.
    it("shows work waiting on the user, declined, stopped or left going after the run", () => {
      for (const status of ["waiting", "cancelled", "interrupted", "idle"] as const) {
        expect(withItems([tool("tool", { status })]), status).toBe("visible");
        expect(withItems([item("cmd", run1, { type: "command_execution", status })]), status).toBe(
          "visible",
        );
      }
      for (const status of ["pending", "running"] as const) {
        expect(withItems([tool("tool", { status })]), status).toBe("visible");
        expect(withItems([item("agent", run1, { type: "subagent", status })]), status).toBe(
          "visible",
        );
      }
      // Declined or blocked by permissions, whatever state the provider gave it.
      for (const status of ["failed", "completed", "cancelled"] as const) {
        expect(
          withItems([tool("tool", { status, toolNonExecutionKind: "user-rejected" })]),
          status,
        ).toBe("visible");
      }
    });

    it("folds a failed call the agent went on from and a subagent that finished", () => {
      expect(
        withItems([
          item("cmd", run1, { type: "command_execution", command: "false", status: "failed" }),
          tool("tool", { status: "failed" }),
          item("agent", run1, { type: "subagent", status: "completed" }),
        ]),
      ).toBe("quiet-empty");
    });

    it("waits out work still going while the run runs", () => {
      expect(
        classifyQuietRoutineRun(
          projection({
            runs: [run(1, "running")],
            messages: [quietPrompt(1)],
            items: [item("agent", run1, { type: "subagent", status: "running" })],
          }),
          run1,
        ),
      ).toBe("quiet-active");
      expect(
        classifyQuietRoutineRun(
          projection({
            runs: [run(1, "running")],
            messages: [quietPrompt(1)],
            items: [tool("ask", { status: "waiting" })],
          }),
          run1,
        ),
      ).toBe("visible");
    });

    it("shows a run where anything carries an attachment", () => {
      const runs = [run(1, "completed")];
      const file = [{ type: "image", id: "a", name: "a.png", mimeType: "image/png", sizeBytes: 1 }];
      const marker = reply(1, QUIET_ROUTINE_EMPTY_REPLY);
      const markerItem = itemOf(marker, runs);
      const classify = (turnItems: ReadonlyArray<OrchestrationV2TurnItem>, withFile = false) =>
        classifyQuietRoutineRun(
          projection({
            runs,
            messages: [quietPrompt(1), withFile ? { ...marker, attachments: file } : marker],
            turnItems,
          }),
          run1,
        );
      const prompt = itemOf(quietPrompt(1), runs);
      expect(classify([prompt, markerItem])).toBe("quiet-empty");
      expect(classify([prompt, { ...markerItem, attachments: file } as never])).toBe("visible");
      expect(classify([prompt, markerItem], true)).toBe("visible");
      expect(classify([{ ...prompt, attachments: file } as never, markerItem])).toBe("visible");
    });

    it("reads an omitted reply from its message, and waits when the message is not there", () => {
      const omitted = item("reply", run1, {
        type: "assistant_message",
        nodeId: NodeId.make("node-1"),
        messageId: MessageId.make("reply-long"),
        text: "",
        textOmitted: true,
        streaming: false,
      });
      const window = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
        classifyQuietRoutineRun(
          projection({
            runs: [run(1, "completed")],
            messages,
            turnItems: [itemOf(quietPrompt(1), [run(1, "completed")]), omitted],
          }),
          run1,
        );
      expect(
        window([quietPrompt(1), reply(1, "Przyszedł mail.", { id: MessageId.make("reply-long") })]),
      ).toBe("visible");
      expect(
        window([
          quietPrompt(1),
          reply(1, QUIET_ROUTINE_EMPTY_REPLY, { id: MessageId.make("reply-long") }),
        ]),
      ).toBe("quiet-empty");
      expect(window([quietPrompt(1)])).toBe("unknown");
      // A thread structure leaves a streaming message's text stale.
      expect(
        window([
          quietPrompt(1),
          reply(1, QUIET_ROUTINE_EMPTY_REPLY, {
            id: MessageId.make("reply-long"),
            streaming: true,
          }),
        ]),
      ).toBe("unknown");
    });

    // The web's quiet projection keeps a reply's text only in its message.
    it("reads a reply without its text, as the web's thread structure holds it", () => {
      const runs = [run(1, "completed")];
      const structure = (text: string) => {
        const { text: _text, ...bare } = itemOf(
          reply(1, text, { id: MessageId.make("r") }),
          runs,
        ) as {
          readonly text: string;
        };
        return projection({
          runs,
          messages: [quietPrompt(1), reply(1, text, { id: MessageId.make("r") })],
          turnItems: [itemOf(quietPrompt(1), runs), bare as unknown as OrchestrationV2TurnItem],
        });
      };
      expect(classifyQuietRoutineRun(structure(QUIET_ROUTINE_EMPTY_REPLY), run1)).toBe(
        "quiet-empty",
      );
      expect(classifyQuietRoutineRun(structure("Nowy mail."), run1)).toBe("visible");
    });
  });

  it("tells a running quiet run and a user's run", () => {
    expect(
      classifyQuietRoutineRun(
        projection({ runs: [run(1, "running")], messages: [quietPrompt(1)] }),
        run1,
      ),
    ).toBe("quiet-active");
    expect(
      classifyQuietRoutineRun(
        projection({ runs: [run(1, "running")], messages: [userPrompt(1)] }),
        run1,
      ),
    ).toBe("visible");
    // A prompt paged out of the projection leaves the run unknown, never quiet (C1-5).
    expect(
      classifyQuietRoutineRun(projection({ runs: [run(1, "running")], messages: [] }), run1),
    ).toBe("unknown");
  });
});

describe("previousVisibleRun", () => {
  it("skips quiet empty runs back to the last run that showed", () => {
    const full = projection({
      runs: [run(1, "completed"), run(2, "completed"), run(3, "completed"), run(4, "running")],
      messages: [
        userPrompt(1),
        reply(1, "Gotowe."),
        quietPrompt(2),
        reply(2, QUIET_ROUTINE_EMPTY_REPLY),
        quietPrompt(3),
        reply(3, QUIET_ROUTINE_EMPTY_REPLY),
        quietPrompt(4),
      ],
    });
    expect(previousVisibleRun(full, RunId.make("run-4"))).toEqual({
      kind: "found",
      run: {
        runId: RunId.make("run-1"),
        status: "completed",
        requestedAt: iso(2),
        startedAt: iso(2),
        completedAt: iso(3),
        assistantMessageId: null,
      },
    });
  });

  it("finds none only when every run back to the first is in the projection", () => {
    const fromFirst = projection({
      runs: [run(1, "completed"), run(2, "running")],
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY), quietPrompt(2)],
    });
    expect(previousVisibleRun(fromFirst, RunId.make("run-2"))).toEqual({ kind: "none" });
  });

  // C1-5: a bounded projection's history may start after the thread's first run.
  it("reads a cut-off history as truncated, never as none", () => {
    const cutOff = projection({
      runs: [run(2, "completed"), run(3, "running")],
      messages: [quietPrompt(2), reply(2, QUIET_ROUTINE_EMPTY_REPLY), quietPrompt(3)],
    });
    expect(previousVisibleRun(cutOff, RunId.make("run-3"))).toEqual({ kind: "truncated" });
    const gap = projection({
      runs: [run(1, "completed"), run(3, "completed"), run(4, "running")],
      messages: [
        userPrompt(1),
        reply(1, "Gotowe."),
        quietPrompt(3),
        reply(3, QUIET_ROUTINE_EMPTY_REPLY),
        quietPrompt(4),
      ],
    });
    expect(previousVisibleRun(gap, RunId.make("run-4"))).toEqual({ kind: "truncated" });
  });
  // C1-5: a bounded projection holds every run but only the window's messages and items.
  it("reads a run whose prompt or reply is paged out as truncated", () => {
    const runs = [run(1, "completed"), run(2, "completed"), run(3, "running")];
    const windowed = (messages: ReadonlyArray<OrchestrationV2ConversationMessage>) =>
      projection({
        runs,
        messages,
        turnItems: messages.map((candidate) => itemOf(candidate, runs)),
      });
    // Run 2's prompt fell out of the window, its reply did not.
    expect(
      previousVisibleRun(
        windowed([reply(2, QUIET_ROUTINE_EMPTY_REPLY), quietPrompt(3)]),
        RunId.make("run-3"),
      ),
    ).toEqual({ kind: "truncated" });
    // Run 2's reply body was left out of the window's messages.
    const promptOnly = projection({
      runs,
      messages: [quietPrompt(2), quietPrompt(3)],
      turnItems: [
        itemOf(quietPrompt(2), runs),
        item("reply-2", RunId.make("run-2"), {
          type: "assistant_message",
          nodeId: NodeId.make("node-2"),
          messageId: MessageId.make("reply-2-long"),
          text: "",
          textOmitted: true,
          streaming: false,
        }),
        itemOf(quietPrompt(3), runs),
      ],
    });
    expect(previousVisibleRun(promptOnly, RunId.make("run-3"))).toEqual({ kind: "truncated" });
  });
});

const latestRun = (status: OrchestrationV2Run["status"], completedAt: string | null = null) => ({
  runId: RunId.make("run-2"),
  status,
  requestedAt: iso(4),
  startedAt: iso(4),
  completedAt,
  assistantMessageId: null,
});

const needShell = {
  latestRun: latestRun("running"),
  lastVisitedAt: iso(1),
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  pendingGuestMessageCount: 0,
  latestUserMessageAt: iso(4),
} satisfies Parameters<typeof quietRoutineNeed>[0];

describe("quietRoutineNeed", () => {
  it("reads a bot's run when it starts and when it ends unseen", () => {
    expect(quietRoutineNeed(needShell)).toEqual({
      kind: "resolve",
      runId: RunId.make("run-2"),
      phase: "start",
      run: needShell.latestRun,
      userMessageAt: iso(4),
    });
    const ended = latestRun("completed", iso(5));
    expect(quietRoutineNeed({ ...needShell, latestRun: ended })).toEqual({
      kind: "resolve",
      runId: RunId.make("run-2"),
      phase: "end",
      run: ended,
      userMessageAt: iso(4),
    });
  });

  // C1-7: a routine made in settings is the user's too, so the shell cannot rule a run out.
  it("reads a run even when its prompt reads as the user's own", () => {
    expect(
      quietRoutineNeed({
        ...needShell,
        latestUserAuthoredMessageAt: iso(4),
      } as Parameters<typeof quietRoutineNeed>[0]).kind,
    ).toBe("resolve");
  });

  it("reads nothing while the thread waits on the user", () => {
    expect(quietRoutineNeed({ ...needShell, hasPendingApprovals: true }).kind).toBe("visible");
    expect(quietRoutineNeed({ ...needShell, hasPendingUserInput: true }).kind).toBe("visible");
    expect(quietRoutineNeed({ ...needShell, pendingSubagentRequest: "approval" }).kind).toBe(
      "visible",
    );
  });

  it("reads nothing for a failed or already seen run", () => {
    expect(quietRoutineNeed({ ...needShell, latestRun: latestRun("failed", iso(5)) }).kind).toBe(
      "visible",
    );
    expect(
      quietRoutineNeed({
        ...needShell,
        latestRun: latestRun("completed", iso(5)),
        lastVisitedAt: iso(6),
      }).kind,
    ).toBe("visible");
  });
});

describe("stepQuietRoutine", () => {
  const shellRun = latestRun("running");
  const start = {
    kind: "resolve",
    runId: RunId.make("run-2"),
    phase: "start",
    run: shellRun,
    userMessageAt: iso(4),
  } as const;
  const end = { ...start, phase: "end" } as const;
  const quietRunning = {
    kind: "ready",
    projection: projection({
      runs: [run(1, "completed"), run(2, "running")],
      messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
    }),
  } as const;
  const quietDone = {
    kind: "ready",
    projection: projection({
      runs: [run(1, "completed"), run(2, "completed")],
      messages: [
        userPrompt(1),
        reply(1, "Gotowe."),
        quietPrompt(2),
        reply(2, QUIET_ROUTINE_EMPTY_REPLY),
      ],
    }),
  } as const;

  it("asks to read, waits, then hides a quiet run at its start and its end", () => {
    const first = stepQuietRoutine({ memo: null, need: start, snapshot: null, now: 0 });
    expect(first).toMatchObject({ read: true, deadline: 4_000, view: { kind: "pending" } });
    const loading = stepQuietRoutine({
      memo: first.memo,
      need: start,
      snapshot: { kind: "loading" },
      now: 100,
    });
    expect(loading).toMatchObject({ read: true, deadline: 4_000, view: { kind: "pending" } });
    const started = stepQuietRoutine({
      memo: loading.memo,
      need: start,
      snapshot: quietRunning,
      now: 200,
    });
    expect(started.read).toBe(false);
    expect(started.view).toMatchObject({
      kind: "quiet",
      settled: true,
      previousKnown: true,
      previousVisibleRun: { runId: RunId.make("run-1") },
    });
    // Told runs are never read again.
    expect(
      stepQuietRoutine({ memo: started.memo, need: start, snapshot: null, now: 300 }).read,
    ).toBe(false);
    const ending = stepQuietRoutine({ memo: started.memo, need: end, snapshot: null, now: 400 });
    expect(ending).toMatchObject({ read: true, view: { kind: "quiet", settled: false } });
    const lagging = stepQuietRoutine({
      memo: ending.memo,
      need: end,
      snapshot: quietRunning,
      now: 500,
    });
    expect(lagging).toMatchObject({ read: true, view: { kind: "quiet", settled: false } });
    const ended = stepQuietRoutine({
      memo: lagging.memo,
      need: end,
      snapshot: quietDone,
      now: 600,
    });
    expect(ended).toMatchObject({ read: false, view: { kind: "quiet", settled: true } });
  });

  it("shows a quiet run that ended with words", () => {
    const started = stepQuietRoutine({ memo: null, need: start, snapshot: quietRunning, now: 0 });
    const spoke = {
      kind: "ready",
      projection: projection({
        runs: [run(1, "completed"), run(2, "completed")],
        messages: [quietPrompt(2), reply(2, "Przyszedł nowy mail.")],
      }),
    } as const;
    const ended = stepQuietRoutine({ memo: started.memo, need: end, snapshot: spoke, now: 100 });
    expect(ended).toMatchObject({ read: false, view: { kind: "visible" } });
  });

  // C1-3: a steer after the run was told quiet shows it at once, without reading again.
  it("shows a quiet run as soon as the user writes into it", () => {
    const started = stepQuietRoutine({ memo: null, need: start, snapshot: quietRunning, now: 0 });
    expect(started.view).toMatchObject({ kind: "quiet", settled: true });
    const same = stepQuietRoutine({ memo: started.memo, need: start, snapshot: null, now: 10 });
    expect(same).toMatchObject({ read: false, view: { kind: "quiet" } });
    const steered = { ...start, userMessageAt: iso(5) } as const;
    const step = stepQuietRoutine({ memo: started.memo, need: steered, snapshot: null, now: 20 });
    expect(step).toMatchObject({ read: false, view: { kind: "visible" } });
    const ended = stepQuietRoutine({
      memo: step.memo,
      need: { ...steered, phase: "end" },
      snapshot: quietDone,
      now: 30,
    });
    expect(ended).toMatchObject({ read: false, view: { kind: "visible" } });
    // An end told quiet turns visible the same way.
    const quietEnd = stepQuietRoutine({ memo: null, need: end, snapshot: quietDone, now: 0 });
    expect(quietEnd.view).toMatchObject({ kind: "quiet", settled: true });
    expect(
      stepQuietRoutine({
        memo: quietEnd.memo,
        need: { ...end, userMessageAt: iso(6) },
        snapshot: null,
        now: 10,
      }).view.kind,
    ).toBe("visible");
  });

  // C1-3: a steer the shell shows before the projection holds it is never remembered as quiet.
  it("shows a run the user wrote into before it was first told", () => {
    const steered = { ...start, userMessageAt: iso(5) } as const;
    const step = stepQuietRoutine({ memo: null, need: steered, snapshot: quietRunning, now: 0 });
    expect(step).toMatchObject({ read: false, view: { kind: "visible" } });
    expect(
      stepQuietRoutine({ memo: step.memo, need: steered, snapshot: quietRunning, now: 10 }).view
        .kind,
    ).toBe("visible");
  });

  // C1-5: with history cut off, the run hides behind the last run the shell showed, or not at all.
  describe("with the projection's history cut off", () => {
    const cutOff = {
      kind: "ready",
      projection: projection({
        runs: [run(2, "running")],
        messages: [quietPrompt(2)],
      }),
    } as const;
    const earlier = { ...latestRun("completed", iso(3)), runId: RunId.make("run-1") };
    // Run 1 is held, but its entries are paged out.
    const pagedOut = {
      kind: "ready",
      projection: projection({
        runs: [run(1, "completed"), run(2, "running")],
        messages: [quietPrompt(2)],
      }),
    } as const;

    it("hides the run behind the last run the shell showed", () => {
      const shown = stepQuietRoutine({
        memo: null,
        need: { kind: "visible", runId: earlier.runId, run: earlier },
        snapshot: null,
        now: 0,
      });
      expect(shown.memo.lastVisibleRun).toEqual(earlier);
      const started = stepQuietRoutine({
        memo: shown.memo,
        need: start,
        snapshot: pagedOut,
        now: 10,
      });
      expect(started.view).toEqual({
        kind: "quiet",
        runId: RunId.make("run-2"),
        settled: true,
        previousKnown: true,
        previousVisibleRun: earlier,
      });
    });

    // C1-5: a run that went by unseen (the connection was down) breaks the chain.
    it("does not hide the run behind a remembered run when one went by unseen", () => {
      const shown = stepQuietRoutine({
        memo: null,
        need: { kind: "visible", runId: earlier.runId, run: earlier },
        snapshot: null,
        now: 0,
      });
      const missed = {
        ...start,
        runId: RunId.make("run-3"),
        run: { ...shellRun, runId: RunId.make("run-3") },
      } as const;
      const gap = {
        kind: "ready",
        projection: projection({
          runs: [run(2, "completed"), run(3, "running")],
          messages: [quietPrompt(3)],
        }),
      } as const;
      const started = stepQuietRoutine({ memo: shown.memo, need: missed, snapshot: gap, now: 10 });
      expect(started.view).toMatchObject({ kind: "quiet", previousKnown: false });
      expect(started.memo.lastVisibleRun).toBeNull();
      // The prior run not held at all cannot be vouched for either.
      expect(
        stepQuietRoutine({ memo: shown.memo, need: start, snapshot: cutOff, now: 10 }).view,
      ).toMatchObject({ kind: "quiet", previousKnown: false });
    });

    // C1-5: seeing a run start quiet is not seeing how it ended.
    it("does not hide the next run behind a remembered run when only the start before it was seen", () => {
      // A is seen to its end.
      const shownA = stepQuietRoutine({
        memo: null,
        need: { kind: "visible", runId: earlier.runId, run: earlier },
        snapshot: null,
        now: 0,
      });
      // B is seen to start quiet; then the connection drops and B ends with words, unseen.
      const startedB = stepQuietRoutine({
        memo: shownA.memo,
        need: start,
        snapshot: pagedOut,
        now: 10,
      });
      expect(startedB.view).toMatchObject({ kind: "quiet", previousKnown: true });
      // Back online, C is an empty routine; B's entries are paged out.
      const runC = { ...shellRun, runId: RunId.make("run-3") };
      const startC = { ...start, runId: runC.runId, run: runC } as const;
      const windowC = (status: "running" | "completed") =>
        ({
          kind: "ready",
          projection: projection({
            runs: [run(2, "completed"), run(3, status)],
            messages: [
              quietPrompt(3),
              ...(status === "completed" ? [reply(3, QUIET_ROUTINE_EMPTY_REPLY)] : []),
            ],
          }),
        }) as const;
      const startedC = stepQuietRoutine({
        memo: startedB.memo,
        need: startC,
        snapshot: windowC("running"),
        now: 20,
      });
      expect(startedC.view).toMatchObject({ kind: "quiet", previousKnown: false });
      const endedC = stepQuietRoutine({
        memo: startedC.memo,
        need: { ...startC, phase: "end", run: { ...runC, status: "completed" } },
        snapshot: windowC("completed"),
        now: 30,
      });
      // The shell shows as it is, so B's unseen finish keeps its dot.
      expect(endedC.view).toMatchObject({ kind: "quiet", settled: true, previousKnown: false });
    });

    // C1-5: thirteen empty routines seen one after another still hide behind the visible turn.
    it("keeps hiding quiet runs seen one after another behind the visible run", () => {
      let memo = stepQuietRoutine({
        memo: null,
        need: { kind: "visible", runId: earlier.runId, run: earlier },
        snapshot: null,
        now: 0,
      }).memo;
      for (let ordinal = 2; ordinal <= 14; ordinal += 1) {
        const runId = RunId.make(`run-${ordinal}`);
        const shown = { ...shellRun, runId };
        const need = { ...start, runId, run: shown } as const;
        // A window holding only this run and the one before it.
        const window = (status: "running" | "completed") => ({
          kind: "ready" as const,
          projection: projection({
            runs: [run(ordinal - 1, "completed"), run(ordinal, status)],
            messages: [
              quietPrompt(ordinal),
              ...(status === "completed" ? [reply(ordinal, QUIET_ROUTINE_EMPTY_REPLY)] : []),
            ],
          }),
        });
        const started = stepQuietRoutine({ memo, need, snapshot: window("running"), now: 0 });
        expect(started.view).toMatchObject({ previousKnown: true, previousVisibleRun: earlier });
        const ended = stepQuietRoutine({
          memo: started.memo,
          need: { ...need, phase: "end", run: { ...shown, status: "completed" } },
          snapshot: window("completed"),
          now: 0,
        });
        expect(ended.view).toMatchObject({
          kind: "quiet",
          settled: true,
          previousKnown: true,
          previousVisibleRun: earlier,
        });
        memo = ended.memo;
      }
    });

    it("shows the run when nothing was remembered", () => {
      const started = stepQuietRoutine({ memo: null, need: start, snapshot: cutOff, now: 0 });
      expect(started.view).toMatchObject({ kind: "quiet", previousKnown: false });
      const shell = {
        latestRun: shellRun,
        runtime: null,
      } as unknown as Pick<EnvironmentThreadShell, "latestRun" | "runtime">;
      // The dot keeps the run, never "no runs at all".
      expect(quietRoutineShell(shell, started.view)).toBe(shell);
      // The notification still stays silent at the end of an empty run.
      const ended = stepQuietRoutine({
        memo: started.memo,
        need: end,
        snapshot: {
          kind: "ready",
          projection: projection({
            runs: [run(2, "completed")],
            messages: [quietPrompt(2), reply(2, QUIET_ROUTINE_EMPTY_REPLY)],
          }),
        },
        now: 10,
      });
      expect(quietRoutineNotification(end, ended.view)).toBe("silence");
    });
  });

  it("shows the run once reading fails or times out", () => {
    const failed = stepQuietRoutine({
      memo: null,
      need: start,
      snapshot: { kind: "failed" },
      now: 0,
    });
    expect(failed).toMatchObject({ read: false, view: { kind: "visible" } });
    const first = stepQuietRoutine({
      memo: null,
      need: end,
      snapshot: { kind: "loading" },
      now: 0,
    });
    const late = stepQuietRoutine({ memo: first.memo, need: end, snapshot: null, now: 4_000 });
    expect(late).toMatchObject({ read: false, view: { kind: "visible" } });
    expect(stepQuietRoutine({ memo: late.memo, need: end, snapshot: null, now: 9_000 }).read).toBe(
      false,
    );
  });

  it("never reads a run that needs no telling", () => {
    const step = stepQuietRoutine({
      memo: null,
      need: { kind: "visible", runId: null, run: null },
      snapshot: null,
      now: 0,
    });
    expect(step).toMatchObject({ read: false, view: { kind: "visible" } });
  });
});

describe("hideQuietRoutineRun", () => {
  it("shows the previous visible run and an idle runtime", () => {
    const shell = {
      latestRun: latestRun("running"),
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-2"),
        activityStartedAt: iso(4),
        lastError: null,
      },
      source: { latestRunQuiet: true },
    } as unknown as Pick<EnvironmentThreadShell, "latestRun" | "runtime"> & {
      readonly source: { readonly latestRunQuiet?: boolean };
    };
    const previous = latestRun("completed", iso(3));
    expect(hideQuietRoutineRun(shell, previous)).toMatchObject({
      latestRun: previous,
      runtime: { status: "completed", activeRunId: null, activityStartedAt: null },
      source: { latestRunQuiet: false },
    });
    expect(hideQuietRoutineRun(shell, null)).toMatchObject({
      latestRun: null,
      runtime: null,
    });
    expect(quietRoutineShell(shell, { kind: "visible", runId: null })).toBe(shell);
    expect(quietRoutineShell(shell, { kind: "pending", runId: RunId.make("run-2") })).toBeNull();
    expect(
      quietRoutineShell(shell, {
        kind: "visible",
        runId: RunId.make("run-2"),
        overridesNativeQuiet: true,
      }),
    ).toMatchObject({
      source: { latestRunQuiet: false },
    });
    // Without confirmation from the projection, server `latestRunQuiet` stays intact.
    expect(quietRoutineShell(shell, { kind: "visible", runId: RunId.make("run-2") })).toBe(shell);
  });
});

describe("reconciling server latestRunQuiet with fork results", () => {
  const environmentId = EnvironmentId.make("local");
  const projectId = ProjectId.make("p1");
  const threadId = ThreadId.make(`bot-${projectId}`);
  const ref = { environmentId, threadId };
  const readyState = (data: ReturnType<typeof projection>) =>
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      status: "live",
      data: Option.some(data as never),
    } as EnvironmentThreadState);
  const botShell = (input: {
    readonly latestRun: ReturnType<typeof latestRun> | null;
    readonly lastVisitedAt: string | null;
    readonly latestRunQuiet?: boolean;
    readonly latestUserMessageAt?: string | null;
    readonly lastError?: string | null;
  }) =>
    ({
      id: threadId,
      projectId,
      latestRun: input.latestRun,
      runtime:
        input.latestRun === null
          ? null
          : {
              status: input.latestRun.status,
              activeRunId: input.latestRun.status === "running" ? input.latestRun.runId : null,
              activityStartedAt: input.latestRun.startedAt,
              providerInstanceId: "codex",
              providerName: null,
              lastError: input.lastError ?? null,
              updatedAt: input.latestRun.completedAt ?? input.latestRun.requestedAt ?? iso(0),
            },
      lastVisitedAt: input.lastVisitedAt,
      latestUserMessageAt: input.latestUserMessageAt ?? input.latestRun?.requestedAt ?? null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      pendingGuestMessageCount: 0,
      blockedOnThreadWait: false,
      connectionPhase: "connected",
      remoteWorking: false,
      source: { latestRunQuiet: input.latestRunQuiet ?? false },
    }) as unknown as EnvironmentThreadShell;

  it("keeps inline viewedImagePath visible and unread even when the server sets latestRunQuiet", () => {
    const run2 = RunId.make("run-2");
    const run2Shell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: iso(1),
      latestRunQuiet: true,
    });
    const imageProjection = projection({
      runs: [run(1, "completed"), run(2, "completed")],
      messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
      items: [
        item("view-img", run2, {
          type: "dynamic_tool",
          toolName: "view_image",
          input: {},
          viewedImagePath: "/tmp/report.png",
        }),
      ],
    });
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(
      botShell({
        latestRun: { ...latestRun("running"), runId: run2 },
        lastVisitedAt: iso(1),
      }),
    );
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      readyState(
        projection({
          runs: [run(1, "completed"), run(2, "running")],
          messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
        }),
      ),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const stop = registry.subscribe(atoms.viewAtom(ref), () => undefined);
    // Start of run-2 is quiet while running.
    expect(registry.get(atoms.viewAtom(ref)).kind).toBe("quiet");
    // Completion arrives with server latestRunQuiet=true while projection still lags: held.
    registry.set(shellAtom, run2Shell);
    const heldView = registry.get(atoms.viewAtom(ref));
    expect(quietRoutineNotification(quietRoutineNeed(run2Shell), heldView)).toBe("hold");
    // Projection catches up with viewedImagePath and no text: fork confirms visible.
    registry.set(stateAtom, readyState(imageProjection));
    const resolvedView = registry.get(atoms.viewAtom(ref));
    expect(resolvedView).toEqual({
      kind: "visible",
      runId: run2,
      overridesNativeQuiet: true,
    });
    const shown = quietRoutineShell(run2Shell, resolvedView)!;
    expect(shown.source.latestRunQuiet).toBe(false);
    expect(hasUnseenCompletion(shown)).toBe(true);
    expect(resolveProjectFolderDot([shown])).toBe("unread");
    expect(quietRoutineNotification(quietRoutineNeed(run2Shell), resolvedView)).toBe("show");
    stop();
  });

  it("re-reads an untagged scheduled run at end when server marks latestRunQuiet=true", () => {
    const run2 = RunId.make("run-2");
    const runningShell = botShell({
      latestRun: { ...latestRun("running"), runId: run2 },
      lastVisitedAt: iso(1),
    });
    const endedShell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: iso(1),
      latestRunQuiet: true,
    });
    const started = stepQuietRoutine({
      memo: null,
      need: quietRoutineNeed(runningShell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(1, "completed"), run(2, "running")],
          messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
        }),
      },
      now: 0,
    });
    expect(started.view).toEqual({ kind: "visible", runId: run2 });
    // At completion with latestRunQuiet=true, we must read the end instead of reusing start=visible.
    const readingEnd = stepQuietRoutine({
      memo: started.memo,
      need: quietRoutineNeed(endedShell),
      snapshot: null,
      now: 10,
    });
    expect(readingEnd).toMatchObject({ read: true, view: { kind: "pending", runId: run2 } });
    expect(quietRoutineNotification(quietRoutineNeed(endedShell), readingEnd.view)).toBe("hold");
    const withImage = stepQuietRoutine({
      memo: readingEnd.memo,
      need: quietRoutineNeed(endedShell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(1, "completed"), run(2, "completed")],
          messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
          items: [
            item("img", run2, {
              type: "dynamic_tool",
              toolName: "view_image",
              input: {},
              viewedImagePath: "/tmp/img.png",
            }),
          ],
        }),
      },
      now: 20,
    });
    expect(withImage.view).toEqual({ kind: "visible", runId: run2, overridesNativeQuiet: true });
    expect(hasUnseenCompletion(quietRoutineShell(endedShell, withImage.view)!)).toBe(true);
    expect(quietRoutineNotification(quietRoutineNeed(endedShell), withImage.view)).toBe("show");
  });

  it("keeps a truly empty native routine quiet after the next fork quiet routine starts", () => {
    const run2 = RunId.make("run-2");
    const run3 = RunId.make("run-3");
    const visitedAt = iso(4);
    const nativeEmptyProjection = projection({
      runs: [run(1, "completed"), run(2, "completed")],
      messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
      items: [
        item("tool", run2, {
          type: "dynamic_tool",
          toolName: "check_mail",
          input: {},
          output: { count: 0 },
        }),
      ],
    });
    const nextForkQuietProjection = projection({
      runs: [run(1, "completed"), run(2, "completed"), run(3, "running")],
      messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2), quietPrompt(3)],
      items: [
        item("tool", run2, {
          type: "dynamic_tool",
          toolName: "check_mail",
          input: {},
          output: { count: 0 },
        }),
      ],
    });
    expect(previousVisibleRun(nextForkQuietProjection, run3)).toMatchObject({
      kind: "found",
      run: { runId: RunId.make("run-1") },
    });

    const nativeDoneShell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: visitedAt,
      latestRunQuiet: true,
    });
    const forkStartShell = botShell({
      latestRun: { ...latestRun("running"), runId: run3, requestedAt: iso(6), startedAt: iso(6) },
      lastVisitedAt: visitedAt,
      latestRunQuiet: false,
    });
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(nativeDoneShell);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      readyState(nativeEmptyProjection),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const stop = registry.subscribe(atoms.viewAtom(ref), () => undefined);

    const viewAfterNative = registry.get(atoms.viewAtom(ref));
    expect(viewAfterNative).toMatchObject({
      kind: "quiet",
      runId: run2,
      settled: true,
      previousKnown: true,
      previousVisibleRun: { runId: RunId.make("run-1") },
    });
    const shownAfterNative = quietRoutineShell(nativeDoneShell, viewAfterNative)!;
    expect(hasUnseenCompletion(shownAfterNative)).toBe(false);
    expect(resolveProjectFolderDot([shownAfterNative])).toBeNull();
    expect(quietRoutineNotification(quietRoutineNeed(nativeDoneShell), viewAfterNative)).toBe(
      "silence",
    );
    // Native empty routines do not fold into the fork's [[nic-nowego]] rows.
    expect(registry.get(atoms.quietRunIdsAtom(ref)).size).toBe(0);

    // Next fork quiet routine starts: must stay quiet and must NOT revive run-2 as unseen.
    registry.set(stateAtom, readyState(nextForkQuietProjection));
    registry.set(shellAtom, forkStartShell);
    const viewAfterNextStart = registry.get(atoms.viewAtom(ref));
    expect(viewAfterNextStart).toMatchObject({
      kind: "quiet",
      runId: run3,
      settled: true,
      previousKnown: true,
      previousVisibleRun: { runId: RunId.make("run-1") },
    });
    const shownAfterNextStart = quietRoutineShell(forkStartShell, viewAfterNextStart)!;
    expect(hasUnseenCompletion(shownAfterNextStart)).toBe(false);
    expect(resolveProjectFolderDot([shownAfterNextStart])).toBeNull();
    stop();
  });

  it("stays quiet with no dot when the very first run is an empty native routine followed by a fork quiet routine", () => {
    const run1Id = RunId.make("run-1");
    const run2Id = RunId.make("run-2");
    const nextProjection = projection({
      runs: [run(1, "completed"), run(2, "running")],
      messages: [nativeScheduledPrompt(1), quietPrompt(2)],
    });
    expect(previousVisibleRun(nextProjection, run2Id)).toEqual({ kind: "none" });
    const forkStartShell = botShell({
      latestRun: { ...latestRun("running"), runId: run2Id },
      lastVisitedAt: iso(1),
      latestRunQuiet: false,
    });
    const step = stepQuietRoutine({
      memo: null,
      need: quietRoutineNeed(forkStartShell),
      snapshot: { kind: "ready", projection: nextProjection },
      now: 0,
    });
    const shown = quietRoutineShell(forkStartShell, step.view)!;
    expect(hasUnseenCompletion(shown)).toBe(false);
    expect(resolveProjectFolderDot([shown])).toBeNull();
    expect(step.view).toMatchObject({
      kind: "quiet",
      runId: run2Id,
      previousKnown: true,
      previousVisibleRun: null,
    });
    // Native empty run-1 itself also yields no dot.
    const nativeRun1Shell = botShell({
      latestRun: { ...latestRun("completed", iso(3)), runId: run1Id, requestedAt: iso(2) },
      lastVisitedAt: iso(1),
      latestRunQuiet: true,
    });
    const step1 = stepQuietRoutine({
      memo: null,
      need: quietRoutineNeed(nativeRun1Shell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(1, "completed")],
          messages: [nativeScheduledPrompt(1)],
        }),
      },
      now: 0,
    });
    expect(resolveProjectFolderDot([quietRoutineShell(nativeRun1Shell, step1.view)!])).toBeNull();
  });

  it("preserves an earlier real unread completion and earlier unread failure across native and fork quiet runs", () => {
    const run2 = RunId.make("run-2");
    const run3 = RunId.make("run-3");
    const unreadVisitedAt = iso(1);
    const nativeDoneShell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: unreadVisitedAt,
      latestRunQuiet: true,
    });
    const forkStartShell = botShell({
      latestRun: { ...latestRun("running"), runId: run3, requestedAt: iso(6), startedAt: iso(6) },
      lastVisitedAt: unreadVisitedAt,
      latestRunQuiet: false,
    });

    // Earlier unread visible result (run-1 completed at iso(3) > iso(1)) stays unread.
    const unreadProjection = projection({
      runs: [run(1, "completed"), run(2, "completed"), run(3, "running")],
      messages: [userPrompt(1), reply(1, "Ważny wynik."), nativeScheduledPrompt(2), quietPrompt(3)],
    });
    const afterNative = stepQuietRoutine({
      memo: null,
      need: quietRoutineNeed(nativeDoneShell),
      snapshot: { kind: "ready", projection: unreadProjection },
      now: 0,
    });
    const shownNative = quietRoutineShell(nativeDoneShell, afterNative.view)!;
    expect(hasUnseenCompletion(shownNative)).toBe(true);
    expect(resolveProjectFolderDot([shownNative])).toBe("unread");

    const afterForkStart = stepQuietRoutine({
      memo: afterNative.memo,
      need: quietRoutineNeed(forkStartShell),
      snapshot: { kind: "ready", projection: unreadProjection },
      now: 10,
    });
    const shownForkStart = quietRoutineShell(forkStartShell, afterForkStart.view)!;
    expect(hasUnseenCompletion(shownForkStart)).toBe(true);
    expect(resolveProjectFolderDot([shownForkStart])).toBe("unread");

    // Earlier unread failure (run-1 failed at iso(3) > iso(1)) stays failed.
    const failedProjection = projection({
      runs: [run(1, "failed"), run(2, "completed"), run(3, "running")],
      messages: [userPrompt(1), nativeScheduledPrompt(2), quietPrompt(3)],
    });
    const afterNativeFailed = stepQuietRoutine({
      memo: null,
      need: quietRoutineNeed(nativeDoneShell),
      snapshot: { kind: "ready", projection: failedProjection },
      now: 0,
    });
    expect(
      resolveProjectFolderDot([quietRoutineShell(nativeDoneShell, afterNativeFailed.view)!]),
    ).toBe("failed");
    const afterForkFailed = stepQuietRoutine({
      memo: afterNativeFailed.memo,
      need: quietRoutineNeed(forkStartShell),
      snapshot: { kind: "ready", projection: failedProjection },
      now: 10,
    });
    expect(
      resolveProjectFolderDot([quietRoutineShell(forkStartShell, afterForkFailed.view)!]),
    ).toBe("failed");
  });

  it("keeps native quietness on read timeout or failure without remembering the run as visible", () => {
    const run2 = RunId.make("run-2");
    const run3 = RunId.make("run-3");
    const nativeDoneShell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: iso(1),
      latestRunQuiet: true,
    });
    const need2 = quietRoutineNeed(nativeDoneShell);
    const failed = stepQuietRoutine({
      memo: null,
      need: need2,
      snapshot: { kind: "failed" },
      now: 0,
    });
    expect(failed.view).toEqual({ kind: "visible", runId: run2 });
    expect(failed.memo.lastVisibleRun).toBeNull();
    expect(quietRoutineNotification(need2, failed.view)).toBe("silence");
    const shown = quietRoutineShell(nativeDoneShell, failed.view)!;
    expect(shown.source.latestRunQuiet).toBe(true);
    expect(hasUnseenCompletion(shown)).toBe(false);

    // On a truncated history, the unverified native-quiet run-2 is never recalled as lastVisibleRun.
    const forkStartShell = botShell({
      latestRun: { ...latestRun("running"), runId: run3, requestedAt: iso(6), startedAt: iso(6) },
      lastVisitedAt: iso(1),
    });
    const next = stepQuietRoutine({
      memo: failed.memo,
      need: quietRoutineNeed(forkStartShell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(2, "completed"), run(3, "running")],
          messages: [quietPrompt(3)],
        }),
      },
      now: 10,
    });
    expect(next.view).toMatchObject({ kind: "quiet", runId: run3, previousKnown: false });
  });

  it("keeps earlier visible run on truncated history after a native empty routine ends", () => {
    const earlier = { ...latestRun("completed", iso(3)), runId: RunId.make("run-1") };
    const run2 = RunId.make("run-2");
    const run3 = RunId.make("run-3");
    const shown1 = stepQuietRoutine({
      memo: null,
      need: { kind: "visible", runId: earlier.runId, run: earlier },
      snapshot: null,
      now: 0,
    });
    const nativeDoneShell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: iso(4),
      latestRunQuiet: true,
    });
    const ended2 = stepQuietRoutine({
      memo: shown1.memo,
      need: quietRoutineNeed(nativeDoneShell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(1, "completed"), run(2, "completed")],
          messages: [nativeScheduledPrompt(2)],
        }),
      },
      now: 10,
    });
    expect(ended2.view).toMatchObject({
      kind: "quiet",
      runId: run2,
      settled: true,
      previousKnown: true,
      previousVisibleRun: earlier,
    });
    expect(ended2.memo.lastEndedRunId).toBe(run2);
    const forkStartShell = botShell({
      latestRun: { ...latestRun("running"), runId: run3, requestedAt: iso(6), startedAt: iso(6) },
      lastVisitedAt: iso(4),
    });
    const started3 = stepQuietRoutine({
      memo: ended2.memo,
      need: quietRoutineNeed(forkStartShell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(2, "completed"), run(3, "running")],
          messages: [quietPrompt(3)],
        }),
      },
      now: 20,
    });
    expect(started3.view).toMatchObject({
      kind: "quiet",
      runId: run3,
      settled: true,
      previousKnown: true,
      previousVisibleRun: earlier,
    });
    expect(hasUnseenCompletion(quietRoutineShell(forkStartShell, started3.view)!)).toBe(false);
  });

  it("waits when shell reports completed latestRunQuiet=true while untagged details are still running or mismatched", () => {
    const run2 = RunId.make("run-2");
    const visitedAt = iso(4);
    const runningShell = botShell({
      latestRun: { ...latestRun("running"), runId: run2 },
      lastVisitedAt: visitedAt,
      latestRunQuiet: false,
    });
    const completedShell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: visitedAt,
      latestRunQuiet: true,
    });
    const runningProjection = projection({
      runs: [run(1, "completed"), run(2, "running")],
      messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
    });
    const mismatchedFailedProjection = projection({
      runs: [run(1, "completed"), run(2, "failed")],
      messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
    });
    const emptyCompletedProjection = projection({
      runs: [run(1, "completed"), run(2, "completed")],
      messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
    });
    const imageCompletedProjection = projection({
      runs: [run(1, "completed"), run(2, "completed")],
      messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
      items: [
        item("img-2", run2, {
          type: "dynamic_tool",
          toolName: "view_image",
          input: {},
          viewedImagePath: "/tmp/chart.png",
        }),
      ],
    });

    // Observe untagged run-2 while running -> visible working state.
    const started = stepQuietRoutine({
      memo: null,
      need: quietRoutineNeed(runningShell),
      snapshot: { kind: "ready", projection: runningProjection },
      now: 0,
    });
    expect(started.view).toEqual({ kind: "visible", runId: run2 });

    // Shell updates to completed + latestRunQuiet=true one observation before details catch up.
    const lagging = stepQuietRoutine({
      memo: started.memo,
      need: quietRoutineNeed(completedShell),
      snapshot: { kind: "ready", projection: runningProjection },
      now: 10,
    });
    expect(lagging.read).toBe(true);
    expect(lagging.view).toEqual({ kind: "pending", runId: run2 });
    expect(quietRoutineShell(completedShell, lagging.view)).toBeNull();
    expect(quietRoutineNotification(quietRoutineNeed(completedShell), lagging.view)).toBe("hold");

    // A mismatched non-completed details status also waits instead of overriding native quiet.
    const mismatched = stepQuietRoutine({
      memo: lagging.memo,
      need: quietRoutineNeed(completedShell),
      snapshot: { kind: "ready", projection: mismatchedFailedProjection },
      now: 20,
    });
    expect(mismatched.read).toBe(true);
    expect(mismatched.view).toEqual({ kind: "pending", runId: run2 });

    // Branch A: details catch up as completed empty -> quiet, no override, no dot, no notification.
    const settledEmpty = stepQuietRoutine({
      memo: mismatched.memo,
      need: quietRoutineNeed(completedShell),
      snapshot: { kind: "ready", projection: emptyCompletedProjection },
      now: 30,
    });
    expect(settledEmpty.read).toBe(false);
    expect(settledEmpty.view).toMatchObject({
      kind: "quiet",
      runId: run2,
      settled: true,
      previousKnown: true,
      previousVisibleRun: { runId: RunId.make("run-1") },
    });
    const shownEmpty = quietRoutineShell(completedShell, settledEmpty.view)!;
    expect(hasUnseenCompletion(shownEmpty)).toBe(false);
    expect(resolveProjectFolderDot([shownEmpty])).toBeNull();
    expect(quietRoutineNotification(quietRoutineNeed(completedShell), settledEmpty.view)).toBe(
      "silence",
    );

    // Branch B: details catch up as completed with viewedImagePath -> confirmed override.
    const settledImage = stepQuietRoutine({
      memo: lagging.memo,
      need: quietRoutineNeed(completedShell),
      snapshot: { kind: "ready", projection: imageCompletedProjection },
      now: 30,
    });
    expect(settledImage.read).toBe(false);
    expect(settledImage.view).toEqual({
      kind: "visible",
      runId: run2,
      overridesNativeQuiet: true,
    });
    const shownImage = quietRoutineShell(completedShell, settledImage.view)!;
    expect(shownImage.source.latestRunQuiet).toBe(false);
    expect(hasUnseenCompletion(shownImage)).toBe(true);
    expect(resolveProjectFolderDot([shownImage])).toBe("unread");
    expect(quietRoutineNotification(quietRoutineNeed(completedShell), settledImage.view)).toBe(
      "show",
    );

    // Branch C: details never catch up -> timeout keeps native quiet without override.
    const timedOut = stepQuietRoutine({
      memo: lagging.memo,
      need: quietRoutineNeed(completedShell),
      snapshot: { kind: "ready", projection: runningProjection },
      now: 4_010,
    });
    expect(timedOut.read).toBe(false);
    expect(timedOut.view).toEqual({ kind: "visible", runId: run2 });
    expect(quietRoutineNotification(quietRoutineNeed(completedShell), timedOut.view)).toBe(
      "silence",
    );
    expect(hasUnseenCompletion(quietRoutineShell(completedShell, timedOut.view)!)).toBe(false);
  });

  it("keeps deferred runEndViewAtom pending while untagged details are still running, then resolves cleanly", () => {
    const run2 = RunId.make("run-2");
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      readyState(
        projection({
          runs: [run(1, "completed"), run(2, "running")],
          messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
        }),
      ),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    vi.useFakeTimers({ now: FIXED_NOW });
    const atom = atoms.runEndViewAtom(ref, run2, FIXED_NOW);
    const stop = registry.subscribe(atom, () => undefined);
    expect(registry.get(atom)).toEqual({ kind: "pending", runId: run2 });

    registry.set(
      stateAtom,
      readyState(
        projection({
          runs: [run(1, "completed"), run(2, "completed")],
          messages: [userPrompt(1), reply(1, "Gotowe."), nativeScheduledPrompt(2)],
        }),
      ),
    );
    expect(registry.get(atom)).toMatchObject({
      kind: "quiet",
      runId: run2,
      settled: true,
    });
    stop();
  });

  it("preserves priorVisibleRun on truncated history when an untagged run starts running and ends natively quiet", () => {
    const earlier = { ...latestRun("completed", iso(3)), runId: RunId.make("run-1") };
    const run2 = RunId.make("run-2");
    const shown1 = stepQuietRoutine({
      memo: null,
      need: { kind: "visible", runId: earlier.runId, run: earlier },
      snapshot: null,
      now: 0,
    });
    const runningShell = botShell({
      latestRun: { ...latestRun("running"), runId: run2 },
      lastVisitedAt: iso(1),
    });
    const started2 = stepQuietRoutine({
      memo: shown1.memo,
      need: quietRoutineNeed(runningShell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(1, "completed"), run(2, "running")],
          messages: [nativeScheduledPrompt(2)],
        }),
      },
      now: 10,
    });
    expect(started2.view).toEqual({ kind: "visible", runId: run2 });
    const nativeDoneShell = botShell({
      latestRun: { ...latestRun("completed", iso(5)), runId: run2 },
      lastVisitedAt: iso(1),
      latestRunQuiet: true,
    });
    const ended2 = stepQuietRoutine({
      memo: started2.memo,
      need: quietRoutineNeed(nativeDoneShell),
      snapshot: {
        kind: "ready",
        projection: projection({
          runs: [run(1, "completed"), run(2, "completed")],
          messages: [nativeScheduledPrompt(2)],
        }),
      },
      now: 20,
    });
    expect(ended2.view).toMatchObject({
      kind: "quiet",
      runId: run2,
      settled: true,
      previousKnown: true,
      previousVisibleRun: earlier,
    });
    expect(resolveProjectFolderDot([quietRoutineShell(nativeDoneShell, ended2.view)!])).toBe(
      "unread",
    );
  });
});

describe("createQuietRoutineAtoms", () => {
  const environmentId = EnvironmentId.make("local");
  const projectId = ProjectId.make("p1");
  const threadId = ThreadId.make(`bot-${projectId}`);
  const ref = { environmentId, threadId };

  it("reads the bot's thread only until the run is told", async () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>({
      id: threadId,
      projectId,
      ...needShell,
      runtime: null,
    } as unknown as EnvironmentThreadShell);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    let reads = 0;
    const counted = Atom.make((get) => {
      reads += 1;
      return get(stateAtom);
    });
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => counted,
    });
    // The registry removes idle nodes in tasks it schedules; the test runs them by hand.
    const tasks: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        tasks.push(task);
        return () => {};
      },
    });
    const views: Array<string> = [];
    const unsubscribe = registry.subscribe(atoms.viewAtom(ref), (view) => views.push(view.kind), {
      immediate: true,
    });
    expect(views).toEqual(["pending"]);
    expect(registry.getNodes().has(counted)).toBe(true);

    registry.set(
      stateAtom,
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        status: "live",
        data: Option.some(
          projection({
            runs: [run(1, "completed"), run(2, "running")],
            messages: [userPrompt(1), reply(1, "Gotowe."), quietPrompt(2)],
          }) as never,
        ),
      }),
    );
    expect(views.at(-1)).toBe("quiet");
    // The rebuild that drops the read runs on the next microtask.
    await Promise.resolve();
    for (const task of tasks.splice(0)) task();
    // The thread's state is no longer read once the run is told.
    expect(registry.getNodes().has(counted)).toBe(false);
    expect(reads).toBeGreaterThan(0);
    unsubscribe();
  });

  const readyState = (data: ReturnType<typeof projection>) =>
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      status: "live",
      data: Option.some(data as never),
    } as EnvironmentThreadState);

  it("tells an earlier run's end on its own, whatever the shell shows now", () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      readyState(
        projection({
          runs: [run(1, "completed"), run(2, "completed"), run(3, "running")],
          messages: [
            quietPrompt(1),
            reply(1, QUIET_ROUTINE_EMPTY_REPLY),
            quietPrompt(2),
            reply(2, "Nowy mail."),
            userPrompt(3),
          ],
        }),
      ),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    vi.useFakeTimers({ now: FIXED_NOW });
    const now = FIXED_NOW;
    expect(registry.get(atoms.runEndViewAtom(ref, RunId.make("run-1"), now))).toMatchObject({
      kind: "quiet",
      runId: RunId.make("run-1"),
      settled: true,
    });
    expect(registry.get(atoms.runEndViewAtom(ref, RunId.make("run-2"), now))).toEqual({
      kind: "visible",
      runId: RunId.make("run-2"),
      overridesNativeQuiet: true,
    });
  });

  // C2-4: the read keeps the deadline counted from when the notification was first held.
  it("gives up on an earlier run's end by the deadline it was first held for", () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const runId = RunId.make("run-1");
    vi.useFakeTimers({ now: FIXED_NOW });
    const now = FIXED_NOW;
    expect(registry.get(atoms.runEndViewAtom(ref, runId, now)).kind).toBe("pending");
    expect(registry.get(atoms.runEndViewAtom(ref, runId, now - 60_000))).toEqual({
      kind: "visible",
      runId,
    });
  });

  // C2-1: the timeline folds exactly the runs the classifier takes as empty.
  it("lists the open thread's empty quiet runs, keeping the set while it stays the same", () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>(null);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const seen: Array<ReadonlySet<RunId>> = [];
    const unsubscribe = registry.subscribe(atoms.quietRunIdsAtom(ref), (ids) => seen.push(ids), {
      immediate: true,
    });
    expect(seen.at(-1)?.size).toBe(0);
    const runs = [run(1, "completed"), run(2, "completed"), run(3, "failed"), run(4, "running")];
    const messages = [
      quietPrompt(1),
      reply(1, QUIET_ROUTINE_EMPTY_REPLY),
      quietPrompt(2),
      reply(2, QUIET_ROUTINE_EMPTY_REPLY),
      quietPrompt(3),
      reply(3, QUIET_ROUTINE_EMPTY_REPLY),
      quietPrompt(4),
    ];
    const notice = item("notice", RunId.make("run-2"), { type: "system_notice", message: "!" });
    registry.set(stateAtom, readyState(projection({ runs, messages, items: [notice] })));
    expect([...seen.at(-1)!]).toEqual([RunId.make("run-1")]);
    const first = seen.at(-1);
    registry.set(
      stateAtom,
      readyState(projection({ runs, messages: [...messages, userPrompt(5)], items: [notice] })),
    );
    expect(seen.at(-1)).toBe(first);
    unsubscribe();
  });

  // C4-1: a stream's updates do not tell the finished runs again.
  it("tells a finished run once while its entries stay the same", () => {
    let serialized = 0;
    const output = {
      toJSON: () => {
        serialized += 1;
        return { content: [] };
      },
    };
    const runs = [run(1, "completed")];
    const base = projection({
      runs,
      messages: [quietPrompt(1), reply(1, QUIET_ROUTINE_EMPTY_REPLY)],
      items: [
        item("tool", RunId.make("run-1"), {
          type: "dynamic_tool",
          toolName: "read_mail",
          input: {},
          output,
        }),
      ],
    });
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(readyState(base));
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => Atom.make<EnvironmentThreadShell | null>(null),
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const seen: Array<ReadonlySet<RunId>> = [];
    const unsubscribe = registry.subscribe(atoms.quietRunIdsAtom(ref), (ids) => seen.push(ids), {
      immediate: true,
    });
    expect([...seen.at(-1)!]).toEqual([RunId.make("run-1")]);
    expect(serialized).toBe(1);
    // A later run streams: run 1's entries are the same objects.
    const streaming = (text: string) =>
      readyState({
        ...base,
        runs: [...runs, run(2, "running")],
        messages: [...base.messages, quietPrompt(2)],
        turnItems: [
          ...base.turnItems,
          itemOf(quietPrompt(2), [run(2, "running")]),
          itemOf(reply(2, text, { streaming: true }), [run(2, "running")]),
        ],
      });
    registry.set(stateAtom, streaming("Spraw"));
    registry.set(stateAtom, streaming("Sprawdzam"));
    expect(serialized).toBe(1);
    expect([...seen.at(-1)!]).toEqual([RunId.make("run-1")]);
    // A changed entry of run 1 is told again.
    registry.set(
      stateAtom,
      readyState({
        ...base,
        turnItems: base.turnItems.map((entry) =>
          entry.type === "assistant_message" ? { ...entry, text: "Nowy mail." } : entry,
        ),
      }),
    );
    expect(seen.at(-1)?.size).toBe(0);
    unsubscribe();
  });

  it("tells a finished run again when the message it read its reply from changes", () => {
    const runs = [run(1, "completed")];
    const marker = reply(1, QUIET_ROUTINE_EMPTY_REPLY, { id: MessageId.make("r") });
    const omitted = { ...itemOf(marker, runs), text: "", textOmitted: true } as never;
    const base = projection({
      runs,
      messages: [quietPrompt(1), marker],
      turnItems: [itemOf(quietPrompt(1), runs), omitted],
    });
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(readyState(base));
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => Atom.make<EnvironmentThreadShell | null>(null),
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    const unsubscribe = registry.subscribe(atoms.quietRunIdsAtom(ref), () => undefined);
    expect(registry.get(atoms.quietRunIdsAtom(ref)).size).toBe(1);
    registry.set(
      stateAtom,
      readyState({ ...base, messages: [base.messages[0]!, { ...marker, text: "Nowy mail." }] }),
    );
    expect(registry.get(atoms.quietRunIdsAtom(ref)).size).toBe(0);
    unsubscribe();
  });

  // C3-1: older history loads entries with their text but without their messages.
  it("lists a run loaded with older history, which a thread structure could not tell", () => {
    const runs = [run(1, "completed")];
    const loaded = [
      itemOf(quietPrompt(1), runs),
      itemOf(reply(1, QUIET_ROUTINE_EMPTY_REPLY), runs),
    ];
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      readyState(projection({ runs, messages: [], turnItems: loaded })),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => Atom.make<EnvironmentThreadShell | null>(null),
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    expect([...registry.get(atoms.quietRunIdsAtom(ref))]).toEqual([RunId.make("run-1")]);
    // The thread structure drops a reply's text, and the message is not there to read it from.
    const { text: _text, ...bare } = loaded[1] as { readonly text: string };
    expect(
      classifyQuietRoutineRun(
        projection({ runs, messages: [], turnItems: [loaded[0]!, bare as never] }),
        RunId.make("run-1"),
      ),
    ).toBe("unknown");
  });

  it("never reads a thread that is not a bot's own", () => {
    const shellAtom = Atom.make<EnvironmentThreadShell | null>({
      id: ThreadId.make("other"),
      projectId,
      ...needShell,
      runtime: null,
    } as unknown as EnvironmentThreadShell);
    const stateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
      AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE),
    );
    const atoms = createQuietRoutineAtoms({
      threadShellAtom: () => shellAtom,
      threadStateAtom: () => stateAtom,
    });
    const registry = AtomRegistry.make();
    expect(
      registry.get(atoms.viewAtom({ environmentId, threadId: ThreadId.make("other") })),
    ).toEqual({ kind: "visible", runId: RunId.make("run-2") });
    expect(registry.getNodes().has(stateAtom)).toBe(false);
  });
});

describe("quietRoutineNotification", () => {
  const runId = RunId.make("run-2");
  const end = { kind: "resolve", runId, phase: "end", run: null, userMessageAt: null } as const;
  const quiet = (settled: boolean, id = runId) =>
    ({ kind: "quiet", runId: id, settled, previousKnown: true, previousVisibleRun: null }) as const;

  it("silences only a told quiet run's end", () => {
    expect(quietRoutineNotification(end, quiet(true))).toBe("silence");
    expect(quietRoutineNotification(end, quiet(false))).toBe("hold");
    expect(quietRoutineNotification(end, { kind: "pending", runId })).toBe("hold");
    expect(quietRoutineNotification(end, { kind: "visible", runId })).toBe("show");
  });

  it("holds while the view still describes an earlier run", () => {
    expect(quietRoutineNotification(end, { kind: "visible", runId: RunId.make("run-1") })).toBe(
      "hold",
    );
    expect(quietRoutineNotification(end, quiet(true, RunId.make("run-1")))).toBe("hold");
  });

  it("shows whatever needs no telling", () => {
    expect(quietRoutineNotification({ kind: "visible", runId, run: null }, quiet(true))).toBe(
      "show",
    );
    expect(quietRoutineNotification({ ...end, phase: "start" }, quiet(true))).toBe("show");
  });
});

describe("foldQuietRoutineEntries", () => {
  interface Entry {
    readonly id: string;
    readonly createdAt: string;
    readonly runId: RunId | null;
    readonly message: {
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly scheduledTaskId?: ScheduledTaskId;
      readonly runId: RunId | null;
      readonly streaming: boolean;
    } | null;
  }
  let minute = 0;
  const createdAt = () => `2026-12-10T08:${String((minute += 1)).padStart(2, "0")}:00.000Z`;
  const run = (
    n: number,
    reply: string,
    options: { quiet?: boolean; streaming?: boolean } = {},
  ) => {
    const runId = RunId.make(`run:${n}`);
    const entries: Entry[] = [
      {
        id: `prompt:${n}`,
        createdAt: createdAt(),
        runId,
        message: {
          id: `scheduled-task-message:${n}`,
          role: "user",
          text:
            options.quiet === false ? "Sprawdź pocztę." : `Sprawdź pocztę. ${QUIET_ROUTINE_TAG}`,
          scheduledTaskId: ScheduledTaskId.make("task:mail"),
          runId,
          streaming: false,
        },
      },
      { id: `work:${n}`, createdAt: createdAt(), runId, message: null },
      {
        id: `reply:${n}`,
        createdAt: createdAt(),
        runId,
        message: {
          id: `reply:${n}`,
          role: "assistant",
          text: reply,
          runId,
          streaming: options.streaming ?? false,
        },
      },
    ];
    return entries;
  };
  // Stands in for the classifier: the runs that replied with the marker alone.
  const emptyRunIds = (entries: ReadonlyArray<Entry>) =>
    new Set(
      entries.flatMap((entry) =>
        entry.runId !== null &&
        entry.message?.role === "assistant" &&
        isQuietRoutineEmptyReply(entry.message.text)
          ? [entry.runId]
          : [],
      ),
    );
  const fold = (
    entries: ReadonlyArray<Entry>,
    options: {
      activeRunId?: RunId | null;
      expandedRunIds?: ReadonlySet<RunId>;
      quietRunIds?: ReadonlySet<RunId>;
    } = {},
  ) =>
    foldQuietRoutineEntries(entries, {
      idOf: (entry) => entry.id,
      runIdOf: (entry) => entry.runId,
      messageOf: (entry) => entry.message,
      activeRunId: options.activeRunId ?? null,
      quietRunIds: options.quietRunIds ?? emptyRunIds(entries),
      expandedRunIds: options.expandedRunIds,
    });

  it("folds neighbouring empty runs into one, keeping only the first prompt as its anchor", () => {
    const visible = run(3, "Nowy mail");
    const entries = [
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
      ...visible,
    ];
    const result = fold(entries);
    expect(result.entries).toEqual([entries[0], ...visible]);
    expect(result.folds).toHaveLength(1);
    expect(result.folds[0]).toMatchObject({
      runId: RunId.make("run:1"),
      startedAt: entries[0]!.createdAt,
      latestAt: entries[3]!.createdAt,
      expanded: false,
      anchorId: "prompt:1",
    });
    expect([...result.folds[0]!.runIds]).toEqual([RunId.make("run:1"), RunId.make("run:2")]);
  });

  it("keeps an expanded fold's entries", () => {
    const entries = run(1, QUIET_ROUTINE_EMPTY_REPLY);
    const result = fold(entries, { expandedRunIds: new Set([RunId.make("run:1")]) });
    expect(result.entries).toEqual(entries);
    expect(result.folds[0]?.expanded).toBe(true);
  });

  // C2-1: what a run holds is the classifier's to judge; the fold only trusts its list.
  it("never folds an untagged run or one that still runs", () => {
    const entries = [
      ...run(3, QUIET_ROUTINE_EMPTY_REPLY, { quiet: false }),
      ...run(4, QUIET_ROUTINE_EMPTY_REPLY),
    ];
    const result = fold(entries, { activeRunId: RunId.make("run:4") });
    expect(result.folds).toEqual([]);
    expect(result.entries).toEqual(entries);
  });

  it("folds only the runs the classifier lists", () => {
    const entries = [...run(1, QUIET_ROUTINE_EMPTY_REPLY), ...run(2, QUIET_ROUTINE_EMPTY_REPLY)];
    const onlyFirst = fold(entries, { quietRunIds: new Set([RunId.make("run:1")]) });
    expect(onlyFirst.folds.map((candidate) => [...candidate.runIds])).toEqual([
      [RunId.make("run:1")],
    ]);
    expect(onlyFirst.entries).toEqual([entries[0], ...entries.slice(3)]);
    const none = fold(entries, { quietRunIds: new Set() });
    expect(none).toEqual({ entries, folds: [] });
  });

  it("splits folds around anything else", () => {
    const note: Entry = { id: "note", createdAt: createdAt(), runId: null, message: null };
    const entries = [
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      note,
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
    ];
    const result = fold(entries);
    expect(result.entries.map((entry) => entry.id)).toEqual(["prompt:1", "note", "prompt:2"]);
    expect(result.folds.map((candidate) => candidate.runId)).toEqual([
      RunId.make("run:1"),
      RunId.make("run:2"),
    ]);
  });

  // C1-9: rows sharing a timestamp keep the entries' order.
  it("puts a collapsed fold in its anchor's row and an expanded one right before it", () => {
    const same = "2026-12-10T07:00:00.000Z";
    const entries = [
      ...run(1, "Nowy mail"),
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
      ...run(3, "Drugi mail"),
    ].map((entry) => ({ ...entry, createdAt: same }));
    const foldRow = (candidate: { readonly runId: RunId; readonly latestAt: string }) => ({
      id: `fold:${candidate.runId}`,
      createdAt: candidate.latestAt,
    });
    const collapsed = fold(entries);
    const collapsedRows = collapsed.entries.map((entry) => ({ id: entry.id, createdAt: same }));
    expect(
      placeQuietRoutineFolds(collapsedRows, collapsed.folds, foldRow).map((row) => row.id),
    ).toEqual(["prompt:1", "work:1", "reply:1", "fold:run:2", "prompt:3", "work:3", "reply:3"]);
    const expanded = fold(entries, { expandedRunIds: new Set([RunId.make("run:2")]) });
    const expandedRows = expanded.entries.map((entry) => ({ id: entry.id, createdAt: same }));
    expect(
      placeQuietRoutineFolds(expandedRows, expanded.folds, foldRow).map((row) => row.id),
    ).toEqual([
      "prompt:1",
      "work:1",
      "reply:1",
      "fold:run:2",
      "prompt:2",
      "work:2",
      "reply:2",
      "prompt:3",
      "work:3",
      "reply:3",
    ]);
  });

  it("places a fold whose anchor has no row before the first row after its start", () => {
    const folds = fold([
      ...run(1, QUIET_ROUTINE_EMPTY_REPLY),
      { id: "note", createdAt: createdAt(), runId: null, message: null },
      ...run(2, QUIET_ROUTINE_EMPTY_REPLY),
    ]).folds;
    const rows = [
      { id: "before", createdAt: "2026-12-10T07:00:00.000Z" },
      { id: "setup", createdAt: null },
      { id: "after", createdAt: "2026-12-10T09:00:00.000Z" },
    ];
    const placed = placeQuietRoutineFolds(rows, folds, (candidate) => ({
      id: `fold:${candidate.runId}`,
      createdAt: candidate.latestAt,
    }));
    expect(placed.map((row) => row.id)).toEqual([
      "before",
      "setup",
      "fold:run:1",
      "fold:run:2",
      "after",
    ]);
  });
});
