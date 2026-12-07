import type { Bot } from "@t3tools/client-runtime/state/bots";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { type ComponentProps, lazy, memo, Suspense } from "react";

import { ProjectFavicon } from "../../components/ProjectFavicon";

const LucideBotIcon = lazy(() => import("./LucideBotIcon"));

/**
 * ProjectFavicon that also draws the Lucide icon picked in the web client, which ProjectFavicon
 * can't. Thread rows use it too, so bots in the wide layout's list show their icons.
 */
export const LucideAwareProjectFavicon = memo(function LucideAwareProjectFavicon(
  props: ComponentProps<typeof ProjectFavicon>,
) {
  const lucideIcon = props.projectIcon?.kind === "lucide" ? props.projectIcon : null;
  const favicon = (
    <ProjectFavicon
      {...props}
      // Explicit initials, because ProjectFavicon draws a symbol for some Lucide names.
      projectIcon={
        lucideIcon
          ? { kind: "monogram", text: projectMonogram(props.projectTitle), color: lucideIcon.color }
          : props.projectIcon
      }
    />
  );
  if (lucideIcon === null) return favicon;
  return (
    <Suspense fallback={favicon}>
      <LucideBotIcon
        name={lucideIcon.name}
        color={lucideIcon.color}
        size={props.size ?? 42}
        fallback={favicon}
      />
    </Suspense>
  );
});

/** The bot's icon as picked in the web client. */
export function BotIcon({
  project,
  size,
}: {
  readonly project: Bot["project"];
  readonly size: number;
}) {
  return (
    <LucideAwareProjectFavicon
      environmentId={project.environmentId}
      faviconPath={project.faviconPath}
      projectIcon={project.projectIcon}
      projectTitle={project.title}
      size={size}
      workspaceRoot={project.workspaceRoot}
    />
  );
}
