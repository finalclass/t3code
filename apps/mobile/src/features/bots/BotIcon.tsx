import type { Bot } from "@t3tools/client-runtime/state/bots";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { lazy, Suspense } from "react";

import { ProjectFavicon } from "../../components/ProjectFavicon";

const LucideBotIcon = lazy(() => import("./LucideBotIcon"));

/** The bot's icon as picked in the web client, which ProjectFavicon can't draw if it is Lucide's. */
export function BotIcon({
  project,
  size,
}: {
  readonly project: Bot["project"];
  readonly size: number;
}) {
  const lucideIcon = project.projectIcon?.kind === "lucide" ? project.projectIcon : null;
  const favicon = (
    <ProjectFavicon
      environmentId={project.environmentId}
      faviconPath={project.faviconPath}
      // Explicit initials, because ProjectFavicon draws a symbol for some Lucide names.
      projectIcon={
        lucideIcon
          ? { kind: "monogram", text: projectMonogram(project.title), color: lucideIcon.color }
          : project.projectIcon
      }
      projectTitle={project.title}
      size={size}
      workspaceRoot={project.workspaceRoot}
    />
  );
  if (lucideIcon === null) return favicon;
  return (
    <Suspense fallback={favicon}>
      <LucideBotIcon
        name={lucideIcon.name}
        color={lucideIcon.color}
        size={size}
        fallback={favicon}
      />
    </Suspense>
  );
}
