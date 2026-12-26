import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { useQuietRoutineRunIds } from "./quietRoutineTimeline";

// C3-1: the open thread's folds come from the full thread state, which holds the final text of
// entries loaded with older history; the thread structure leaves that text out.
function fakeAtoms(ids: ReadonlyArray<RunId>) {
  const refs: ScopedThreadRef[] = [];
  const atom = Atom.make<ReadonlySet<RunId>>(new Set(ids));
  return {
    refs,
    atoms: {
      quietRunIdsAtom: (ref: ScopedThreadRef) => {
        refs.push(ref);
        return atom;
      },
    },
  };
}

function Ids(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly atoms: ReturnType<typeof fakeAtoms>["atoms"];
}) {
  const ids = useQuietRoutineRunIds(props.threadRef, props.atoms);
  return <output>{[...ids].join(",") || "none"}</output>;
}

it("folds the runs the full thread state lists for the open thread", async () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("bot") };
  const { refs, atoms } = fakeAtoms([RunId.make("run-1")]);
  await using screen = await render(<Ids threadRef={ref} atoms={atoms} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("run-1");
  expect(refs).toContainEqual(ref);
});

it("folds nothing without an open thread", async () => {
  const { refs, atoms } = fakeAtoms([RunId.make("run-1")]);
  await using screen = await render(<Ids threadRef={null} atoms={atoms} />);
  await expect.element(screen.getByRole("status")).toHaveTextContent("none");
  expect(refs).toEqual([]);
});
