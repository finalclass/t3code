import { botsRootFor, resolveBots } from "@t3tools/client-runtime/state/bots";

import { useProjects, useServerConfigs } from "../../state/entities";

/** The mobile counterpart of the web client's `useBots`. */
export function useBots() {
  const projects = useProjects();
  const serverConfigs = useServerConfigs();
  return resolveBots({
    projects,
    botsRootFor: (environmentId) => botsRootFor(serverConfigs.get(environmentId)?.newProjectsRoot),
  });
}
