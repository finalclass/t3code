import { describe, expect, it } from "vite-plus/test";

import { submittedThreadParams } from "../threads/thread-route-state";
import { choseOtherPage, shownPage } from "./botTapChoice";

const thread = (threadId: string, key = "thread-route", extra: object = {}) => ({
  name: "Thread",
  key,
  params: { environmentId: "env-1", threadId, ...extra },
});
const draft = { name: "Thread", key: "thread-route", params: { draft: { requestId: "r1" } } };

describe("choseOtherPage", () => {
  it.each([
    { name: "the same thread", before: thread("t1"), after: thread("t1") },
    {
      name: "new params for the same thread",
      before: thread("t1"),
      after: thread("t1", "thread-route", { messageId: "m1" }),
    },
    {
      name: "a sent draft turning into its thread",
      before: draft,
      after: { ...draft, params: { ...draft.params, ...submittedThreadParams("env-1", "t9") } },
    },
    { name: "Home staying Home", before: { name: "Home" }, after: { name: "Home", params: {} } },
  ])("keeps the tap for $name", ({ before, after }) => {
    expect(choseOtherPage(before, after)).toBe(false);
  });

  it.each([
    {
      name: "another thread in the reused route",
      before: thread("t1"),
      after: thread("t2"),
    },
    { name: "a thread opened from Home", before: { name: "Home" }, after: thread("t1") },
    { name: "a new draft", before: thread("t1"), after: draft },
    {
      name: "a new draft under the last draft's route",
      before: draft,
      after: { ...draft, params: { draft: { requestId: "r2" } } },
    },
    {
      name: "a new draft merged into the last draft's route",
      before: draft,
      after: { ...draft, params: { draft: { requestId: "r2" }, environmentId: "env-1" } },
    },
    {
      name: "a thread without a cleared draft under the last draft's route",
      before: draft,
      after: thread("t9"),
    },
    {
      name: "a sent draft's thread under another route",
      before: draft,
      after: { ...draft, key: "other", params: submittedThreadParams("env-1", "t9") },
    },
    {
      name: "a thread picked from the list while a draft is open",
      before: draft,
      after: thread("t2"),
    },
    { name: "Settings", before: thread("t1"), after: { name: "Settings", key: "s" } },
    {
      name: "another pull request in the reused route",
      before: { name: "PullRequest", key: "pr", params: { number: 1 } },
      after: { name: "PullRequest", key: "pr", params: { number: 2 } },
    },
  ])("drops the tap for $name", ({ before, after }) => {
    expect(choseOtherPage(before, after)).toBe(true);
  });
});

describe("shownPage", () => {
  it("is the route on top of the stack", () => {
    expect(shownPage({ index: 1, routes: [{ name: "Home" }, thread("t1")] })).toEqual(thread("t1"));
  });
});
