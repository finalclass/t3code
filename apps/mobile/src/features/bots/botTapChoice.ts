import {
  draftRouteIdentity,
  isDraftThreadRoute,
  type NewTaskDraftRouteParams,
} from "../threads/thread-route-state";

type RouteLike = { readonly name: string; readonly key?: string; readonly params?: object };

/** The page the wide layout shows beside its list column: the top of the stack holding Home. */
export function shownPage(
  state: { readonly index: number; readonly routes: readonly RouteLike[] } | undefined,
): RouteLike | undefined {
  return state?.routes[state.index];
}

function pageIdentity(page: RouteLike | undefined): string {
  if (page === undefined || page.name === "Home") return "Home";
  const params = (page.params ?? {}) as Readonly<Record<string, unknown>>;
  if (page.name !== "Thread") return JSON.stringify([page.name, params]);
  const draft = params.draft as NewTaskDraftRouteParams | undefined;
  return draft
    ? JSON.stringify(["Draft", draftRouteIdentity(draft)])
    : JSON.stringify(["Thread", params.environmentId, params.threadId]);
}

/** A sent draft's route after `submittedThreadParams` merged in: a thread, `draft` set to undefined. */
function isSubmittedDraft(page: RouteLike | undefined) {
  const params = (page?.params ?? {}) as Readonly<Record<string, unknown>>;
  return (
    page?.name === "Thread" &&
    "draft" in params &&
    params.draft === undefined &&
    typeof params.environmentId === "string" &&
    typeof params.threadId === "string"
  );
}

/**
 * Whether going from `before` to `after` means the user picked another page, which a pending bot
 * tap must not override. New params for the same thread don't count, and neither does a sent
 * draft turning into its thread on the same route. Another draft always counts.
 */
export function choseOtherPage(before: RouteLike | undefined, after: RouteLike | undefined) {
  if (pageIdentity(before) === pageIdentity(after)) return false;
  const draftBecameItsThread =
    isDraftThreadRoute(before) && before?.key === after?.key && isSubmittedDraft(after);
  return !draftBecameItsThread;
}
