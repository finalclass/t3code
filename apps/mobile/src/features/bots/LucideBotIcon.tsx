// Import lazily: loading the package evaluates every Lucide icon.
import * as Lucide from "lucide-react-native";
import type { ProjectIconColor } from "@t3tools/contracts/project";
import { createElement, type ReactNode } from "react";
import { withUniwind } from "uniwind";

import { projectIconColorClassNames } from "../../lib/projectIcon";

const lucideExports: Record<string, unknown> = Lucide;

// Same lookup as the web client's lucideIconByName.ts, so every icon picked there resolves here.
export function lucideIconByName(name: string): Lucide.LucideIcon | undefined {
  const exportName = name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const icon = lucideExports[exportName];
  // `Icon` is the package's generic component, which draws nothing by itself.
  return icon === Lucide.Icon ? undefined : (icon as Lucide.LucideIcon | undefined);
}

// Same inverse as the web client's lucideIconByName.ts.
function toKebabName(pascalName: string): string {
  return (pascalName.match(/[A-Z][a-z]*|[0-9]+[a-z]*/g) ?? []).join("-").toLowerCase();
}

let iconNames: ReadonlyArray<string> | null = null;

/** Every icon's current name, without the package's aliases, like the web client's list. */
export function lucideIconNames(): ReadonlyArray<string> {
  iconNames ??= Object.entries(lucideExports).flatMap(([exportName, icon]) =>
    // Each icon's own name is its display name; the other exports are aliases of it.
    icon !== Lucide.Icon && (icon as { displayName?: unknown } | null)?.displayName === exportName
      ? [toKebabName(exportName)]
      : [],
  );
  return iconNames;
}

export const ThemedLucideIcon = withUniwind(
  (props: { readonly icon: Lucide.LucideIcon; readonly size: number; readonly color?: string }) =>
    createElement(props.icon, { size: props.size, color: props.color }),
  { color: { fromClassName: "colorClassName", styleProperty: "accentColor" } },
);

export default function LucideBotIcon(props: {
  readonly name: string;
  readonly color: ProjectIconColor;
  readonly size: number;
  /** Shown for a name this Lucide version does not have. */
  readonly fallback: ReactNode;
}) {
  const icon = lucideIconByName(props.name);
  if (icon === undefined) return props.fallback;
  return (
    <ThemedLucideIcon
      icon={icon}
      size={props.size}
      colorClassName={projectIconColorClassNames(props.color).tint}
    />
  );
}
