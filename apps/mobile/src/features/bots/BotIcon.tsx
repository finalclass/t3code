import type { Bot } from "@t3tools/client-runtime/state/bots";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { type ComponentProps, lazy, memo, type ReactNode, Suspense } from "react";

import { View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";

// If the import fails, keep the initials: lazy() remembers a rejection, and throwing it would
// replace the whole thread list with an error screen.
const LucideBotIcon = lazy(() =>
  import("./LucideBotIcon").catch(() => ({
    default: (props: { readonly fallback: ReactNode }) => props.fallback,
  })),
);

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
  const size = props.size ?? 42;
  // Same box for the initials and the icon, so the row doesn't shift when the icon loads.
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Suspense fallback={favicon}>
        <LucideBotIcon
          name={lucideIcon.name}
          color={lucideIcon.color}
          size={size}
          fallback={favicon}
        />
      </Suspense>
    </View>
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
