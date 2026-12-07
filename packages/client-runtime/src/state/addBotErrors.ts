// Fork: bots (see FORK.md). How Add bot reads server errors after RPC. No imports, so the server's
// test of these against its own error classes can load this file.

/**
 * Whether an error or a link of its `cause` chain is one of `names`, by a class's tag or, after
 * RPC, a decoded cause's name; or has a message containing `text`.
 */
function errorNamed(error: unknown, names: ReadonlyArray<string>, text?: string): boolean {
  const seen = new Set<unknown>();
  for (let link = error; typeof link === "object" && link !== null;) {
    if (seen.has(link)) return false;
    seen.add(link);
    const { _tag, name, message, cause } = link as Record<string, unknown>;
    if (
      names.includes(String(_tag)) ||
      names.includes(String(name)) ||
      (text !== undefined && typeof message === "string" && message.includes(text))
    ) {
      return true;
    }
    link = cause;
  }
  return false;
}

/**
 * A project create the server turned down without making it: a refused permission, or a command
 * it rejected as invalid or as taking another project's folder. A dropped connection isn't one.
 */
export function isProjectCreateRefused(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { _tag, cause } = error as { readonly _tag?: unknown; readonly cause?: unknown };
  return (
    _tag === "EnvironmentAuthorizationError" ||
    (_tag === "ProjectMutationError" &&
      errorNamed(cause, ["ProjectInvalidError", "ProjectConflictError"]))
  );
}

/**
 * The server's refusal of a thread ID it has seen, a deleted thread's included. Over RPC it arrives
 * as the launch error's `cause` chain, each link decoded as a plain `Error` named after its class.
 */
export function isThreadIdTaken(error: unknown): boolean {
  return errorNamed(
    error,
    ["OrchestratorThreadAlreadyExistsError"],
    "already exists. Use a new thread id",
  );
}
