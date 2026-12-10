import { EnvironmentId, RunId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

// C3-1: the open thread's folds come from the full thread state, which holds the final text of
// entries loaded with older history; the thread structure leaves that text out.
const state = vi.hoisted(() => ({ refs: [] as Array<unknown>, atom: null as unknown }));

vi.mock("../../state/threads", () => ({
  quietRoutine: {
    quietRunIdsAtom: (ref: unknown) => {
      state.refs.push(ref);
      return state.atom;
    },
  },
}));

import { useQuietRoutineRunIds } from "./quietRoutineTimeline";

function Ids({ threadRef }: { readonly threadRef: ScopedThreadRef | null }) {
  const ids = useQuietRoutineRunIds(threadRef);
  return <output>{[...ids].join(",") || "none"}</output>;
}

it("folds the runs the full thread state lists for the open thread", async () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("bot") };
  state.atom = Atom.make<ReadonlySet<RunId>>(new Set([RunId.make("run-1")]));
  await using screen = await render(<Ids threadRef={ref} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("run-1");
  expect(state.refs).toContainEqual(ref);
});

it("folds nothing without an open thread", async () => {
  state.refs = [];
  await using screen = await render(<Ids threadRef={null} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("none");
  expect(state.refs).toEqual([]);
});
