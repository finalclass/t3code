import type { Bot } from "@t3tools/client-runtime/state/bots";
import { lazy, Suspense } from "react";
import { View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";

const LucideBotIcon = lazy(() => import("./LucideBotIcon"));

/** The bot's icon as picked in the web client. ProjectFavicon draws Lucide icons as initials. */
export function BotIcon({
  project,
  size,
}: {
  readonly project: Bot["project"];
  readonly size: number;
}) {
  const { projectIcon } = project;
  const favicon = (
    <ProjectFavicon
      environmentId={project.environmentId}
      faviconPath={project.faviconPath}
      projectIcon={projectIcon}
      projectTitle={project.title}
      size={size}
      workspaceRoot={project.workspaceRoot}
    />
  );
  if (projectIcon?.kind !== "lucide") return favicon;
  return (
    <Suspense fallback={<View style={{ width: size, height: size }} />}>
      <LucideBotIcon
        name={projectIcon.name}
        color={projectIcon.color}
        size={size}
        fallback={favicon}
      />
    </Suspense>
  );
}
