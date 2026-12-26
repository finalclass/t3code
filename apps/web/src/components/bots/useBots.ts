import {
  botsRootFor,
  botThreadKeys,
  isBotProject,
  resolveBots,
  withoutBotThreads,
} from "@t3tools/client-runtime/state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useProjects, useServerConfigs } from "../../state/entities";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

function useBotsRootFor() {
  const serverConfigs = useServerConfigs();
  return (environmentId: EnvironmentId) =>
    botsRootFor(serverConfigs.get(environmentId)?.newProjectsRoot);
}

/** Read from projects alone, so thread updates never resolve bots again. */
export function useBots() {
  const projects = useProjects();
  return resolveBots({ projects, botsRootFor: useBotsRootFor() });
}

/** The sidebar's thread lists without each bot's own thread, which the bot strip shows. */
export function useWithoutBotThreads(
  threads: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  const keys = botThreadKeys(useBots());
  return withoutBotThreads(threads, keys);
}

/** The sidebar's project filter leaves out groups made only of bot projects. */
export function withoutBotGroups<TGroup extends Pick<SidebarProjectSnapshot, "memberProjects">>(
  groups: ReadonlyArray<TGroup>,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly newProjectsRoot?: string }>,
): TGroup[] {
  return groups.filter(
    (group) =>
      group.memberProjects.length === 0 ||
      !group.memberProjects.every((project) =>
        isBotProject(
          project,
          botsRootFor(serverConfigs.get(project.environmentId)?.newProjectsRoot),
        ),
      ),
  );
}

/** `withoutBotGroups` for a component: the sidebar itself holds only the environments' ids. */
export function useWithoutBotGroups() {
  const serverConfigs = useServerConfigs();
  return <TGroup extends Pick<SidebarProjectSnapshot, "memberProjects">>(
    groups: ReadonlyArray<TGroup>,
  ) => withoutBotGroups(groups, serverConfigs);
}
