// Fork: bots (see FORK.md). The Add bot steps read server errors that crossed the RPC schema, so
// these encode the server's own error classes as the socket does and check what the client sees.
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts/orchestrationV2";
import { ProjectMutationError } from "@t3tools/contracts/project";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  isProjectCreateRefused,
  isThreadIdTaken,
} from "../../../../packages/client-runtime/src/state/addBotErrors.ts";
import { ProjectConflictError, ProjectInvalidError } from "../project/ProjectService.ts";
import { OrchestratorThreadAlreadyExistsError } from "./Orchestrator.ts";
import { ThreadLaunchError } from "./ThreadLaunchService.ts";

const commandId = CommandId.make("command-1");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-1");

/** The error as the client decodes it after the RPC's error schema carried it over JSON. */
function overTheWire(tag: string, error: unknown): unknown {
  const rpc = WsRpcGroup.requests.get(tag);
  if (rpc === undefined) throw new Error(`No RPC ${tag}`);
  const codec = Schema.toCodecJson(rpc.errorSchema as Schema.Codec<unknown, unknown>);
  const json = JSON.parse(JSON.stringify(Schema.encodeUnknownSync(codec)(error)));
  return Schema.decodeUnknownSync(codec)(json);
}

function launchFailure(cause: unknown) {
  return overTheWire(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    new OrchestrationV2ThreadLaunchError({
      commandId,
      projectId,
      message: "Failed to launch thread",
      cause: new ThreadLaunchError({ operation: "create-thread", commandId, projectId, cause }),
    }),
  );
}

function createFailure(cause: unknown) {
  return overTheWire(
    WS_METHODS.projectsMutate,
    new ProjectMutationError({ commandId, message: "Failed to mutate project.", cause }),
  );
}

describe("Add bot reading server errors after RPC", () => {
  it("finds a taken thread ID inside the launch error's causes", () => {
    const error = launchFailure(new OrchestratorThreadAlreadyExistsError({ commandId, threadId }));
    expect(error).toBeInstanceOf(OrchestrationV2ThreadLaunchError);
    expect(isThreadIdTaken(error)).toBe(true);
  });

  it("doesn't take another launch failure for a taken thread ID", () => {
    expect(isThreadIdTaken(launchFailure(new Error("provider is down")))).toBe(false);
  });

  it.each([
    {
      name: "a folder another project has",
      cause: new ProjectConflictError({
        projectId,
        workspaceRoot: "/w",
        conflictingProjectId: ProjectId.make("project-2"),
      }),
      refused: true,
    },
    {
      name: "an invalid project",
      cause: new ProjectInvalidError({ projectId, detail: "bad" }),
      refused: true,
    },
    { name: "a failure on the server's side", cause: new Error("disk full"), refused: false },
  ])("tells a refused project create from an unknown one: $name", ({ cause, refused }) => {
    expect(isProjectCreateRefused(createFailure(cause))).toBe(refused);
  });
});
