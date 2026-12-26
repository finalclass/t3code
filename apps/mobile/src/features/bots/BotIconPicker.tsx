// Import lazily: it loads every Lucide icon to search them.
import { ProjectIconColor, type ProjectIconOverride } from "@t3tools/contracts/project";
import { projectMonogram } from "@t3tools/shared/projectMonogram";
import { msg, type Msg, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, TextInput, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { countGlyphs, projectIconColorClassNames } from "../../lib/projectIcon";
import { firstEmoji } from "./botEmoji";
import { lucideIconByName, lucideIconNames, ThemedLucideIcon } from "./LucideBotIcon";

// The web client's picker lists (apps/web/src/projectIconOptions.ts), so both offer the same.
const POPULAR_ICONS: ReadonlyArray<string> = [
  "folder-code",
  "code-2",
  "terminal",
  "globe-2",
  "server",
  "database",
  "bot",
  // oxlint-disable-next-line t3code/no-sparkles-icon -- an icon a user may pick for a bot, as on the web.
  "sparkles",
  "smartphone",
  "monitor",
  "cloud-cog",
  "package",
  "book-open",
  "flask-conical",
  "shield-check",
  "rocket",
  "gamepad-2",
  "music",
  "image",
  "shopping-bag",
  "git-branch",
  "workflow",
  "wrench",
  "layers-3",
];

const EMOJIS: ReadonlyArray<{ readonly emoji: string; readonly label: string | Msg }> = [
  { emoji: "💻", label: msg({ context: "emoji name, project icon" })`Computer` },
  { emoji: "🛠️", label: msg({ context: "emoji name, project icon" })`Tools` },
  { emoji: "🚀", label: msg({ context: "emoji name, project icon" })`Rocket` },
  { emoji: "🤖", label: msg({ context: "emoji name, project icon" })`Robot` },
  { emoji: "✨", label: msg({ context: "emoji name, project icon" })`Sparkles` },
  { emoji: "⚡", label: msg({ context: "emoji name, project icon" })`Lightning` },
  { emoji: "🌐", label: msg({ context: "emoji name, project icon" })`Web` },
  { emoji: "📱", label: msg({ context: "emoji name, project icon" })`Mobile` },
  { emoji: "🖥️", label: msg({ context: "emoji name, project icon" })`Desktop` },
  { emoji: "⌨️", label: msg({ context: "emoji name, project icon" })`Keyboard` },
  { emoji: "⚙️", label: msg({ context: "emoji name, project icon" })`Gear` },
  { emoji: "🗄️", label: msg({ context: "emoji name, project icon" })`Database` },
  { emoji: "☁️", label: msg({ context: "emoji name, project icon" })`Cloud` },
  { emoji: "📦", label: msg({ context: "emoji name, project icon" })`Package` },
  { emoji: "📚", label: msg({ context: "emoji name, project icon" })`Books` },
  { emoji: "🧪", label: msg({ context: "emoji name, project icon" })`Test tube` },
  { emoji: "🔒", label: msg({ context: "emoji name, project icon" })`Lock` },
  { emoji: "🎮", label: msg({ context: "emoji name, project icon" })`Game` },
  { emoji: "🎵", label: msg({ context: "emoji name, project icon" })`Music` },
  { emoji: "🎬", label: msg({ context: "emoji name, project icon" })`Movie` },
  { emoji: "🖼️", label: msg({ context: "emoji name, project icon" })`Picture` },
  { emoji: "🛍️", label: msg({ context: "emoji name, project icon" })`Shopping` },
  { emoji: "🔥", label: msg({ context: "emoji name, project icon" })`Fire` },
  { emoji: "💡", label: msg({ context: "emoji name, project icon" })`Idea` },
  { emoji: "🧩", label: msg({ context: "emoji name, project icon" })`Puzzle` },
  { emoji: "📊", label: msg({ context: "emoji name, project icon" })`Chart` },
  { emoji: "🧠", label: msg({ context: "emoji name, project icon" })`Brain` },
  { emoji: "🦄", label: msg({ context: "emoji name, project icon" })`Unicorn` },
  { emoji: "🐙", label: msg({ context: "emoji name, project icon" })`Octopus` },
  { emoji: "🌱", label: msg({ context: "emoji name, project icon" })`Seedling` },
];

// ProjectMonogramText's pattern; the server also allows at most two glyphs.
const MONOGRAM_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}‌‍]*$/u;

function searchIcons(query: string): ReadonlyArray<string> {
  const normalized = query.trim().toLowerCase().replaceAll(/\s+/g, "-");
  if (!normalized) return POPULAR_ICONS;
  return lucideIconNames()
    .filter((name) => name.includes(normalized))
    .slice(0, 60);
}

type Mode = ProjectIconOverride["kind"];

const MODES: ReadonlyArray<{ readonly mode: Mode; readonly label: string | Msg }> = [
  { mode: "lucide", label: msg({ context: "project icon kind" })`Icon` },
  { mode: "emoji", label: msg({ context: "project icon kind" })`Emoji` },
  { mode: "monogram", label: msg({ context: "project icon kind" })`Initials` },
];

function Choice(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.selected }}
      onPress={props.onPress}
      className={cn(
        "h-[44px] w-[44px] items-center justify-center rounded-xl active:bg-subtle",
        props.selected && "bg-subtle-strong",
      )}
    >
      {props.children}
    </Pressable>
  );
}

const inputClassName =
  "min-h-[44px] rounded-xl border border-input-border bg-input px-3 font-sans text-base text-foreground";

/** The web client's icon picker for the add-bot sheet: a Lucide icon, an emoji or initials. */
export default function BotIconPicker(props: {
  readonly name: string;
  readonly value: ProjectIconOverride;
  readonly onChange: (icon: ProjectIconOverride) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { value, onChange } = props;
  const [query, setQuery] = useState("");
  const [pasted, setPasted] = useState("");
  const [initials, setInitials] = useState(() => projectMonogram(props.name.trim() || "bot"));
  const color = value.kind === "emoji" ? "blue" : value.color;
  const initialsValid = MONOGRAM_PATTERN.test(initials.trim()) && countGlyphs(initials.trim()) <= 2;

  const pickMode = (mode: Mode) => {
    if (mode === value.kind) return;
    if (mode === "lucide") onChange({ kind: "lucide", name: "bot", color });
    if (mode === "emoji") onChange({ kind: "emoji", emoji: "🤖" });
    if (mode === "monogram" && initialsValid) {
      onChange({ kind: "monogram", text: initials.trim(), color });
    }
  };

  return (
    <View className="gap-3">
      <View accessibilityRole="radiogroup" className="flex-row gap-2">
        {MODES.map((entry) => (
          <Pressable
            key={entry.mode}
            accessibilityRole="radio"
            accessibilityState={{ checked: value.kind === entry.mode }}
            onPress={() => pickMode(entry.mode)}
            className={cn(
              "min-h-[40px] items-center justify-center rounded-full px-4",
              value.kind === entry.mode ? "bg-primary" : "bg-secondary",
            )}
          >
            <Text
              className={cn(
                "text-sm font-t3-medium",
                value.kind === entry.mode ? "text-primary-foreground" : "text-secondary-foreground",
              )}
            >
              {m(entry.label)}
            </Text>
          </Pressable>
        ))}
      </View>

      {value.kind === "lucide" ? (
        <>
          <TextInput
            accessibilityLabel={gt`Search icons`}
            placeholder={gt`Search icons`}
            placeholderTextColorClassName="accent-placeholder"
            cursorColorClassName="accent-focus"
            autoCapitalize="none"
            autoCorrect={false}
            className={inputClassName}
            value={query}
            onChangeText={setQuery}
          />
          <View className="flex-row flex-wrap">
            {searchIcons(query).map((name) => {
              const icon = lucideIconByName(name);
              if (icon === undefined) return null;
              return (
                <Choice
                  key={name}
                  label={name}
                  selected={value.name === name}
                  onPress={() => onChange({ kind: "lucide", name, color })}
                >
                  <ThemedLucideIcon
                    icon={icon}
                    size={24}
                    colorClassName={projectIconColorClassNames(color).tint}
                  />
                </Choice>
              );
            })}
          </View>
        </>
      ) : null}

      {value.kind === "emoji" ? (
        <>
          <View className="flex-row flex-wrap">
            {EMOJIS.map((entry) => (
              <Choice
                key={entry.emoji}
                label={m(entry.label)}
                selected={value.emoji === entry.emoji}
                onPress={() => onChange({ kind: "emoji", emoji: entry.emoji })}
              >
                <Text className="text-2xl">{entry.emoji}</Text>
              </Choice>
            ))}
          </View>
          <TextInput
            accessibilityLabel={gt`Paste another emoji`}
            placeholder={gt`Paste another emoji`}
            placeholderTextColorClassName="accent-placeholder"
            cursorColorClassName="accent-focus"
            className={inputClassName}
            value={pasted}
            onChangeText={(text) => {
              setPasted(text);
              const emoji = firstEmoji(text);
              if (emoji !== null) onChange({ kind: "emoji", emoji });
            }}
          />
        </>
      ) : null}

      {value.kind === "monogram" ? (
        <>
          <TextInput
            accessibilityLabel={gt`Initials`}
            placeholder={gt`Initials`}
            placeholderTextColorClassName="accent-placeholder"
            cursorColorClassName="accent-focus"
            autoCorrect={false}
            className={inputClassName}
            value={initials}
            onChangeText={(text) => {
              setInitials(text);
              const trimmed = text.trim();
              if (MONOGRAM_PATTERN.test(trimmed) && countGlyphs(trimmed) <= 2) {
                onChange({ kind: "monogram", text: trimmed, color });
              }
            }}
          />
          {initialsValid ? null : (
            <Text className="text-sm text-danger-foreground">
              {gt`Use one or two letters or digits.`}
            </Text>
          )}
        </>
      ) : null}

      {value.kind === "emoji" ? null : (
        <View accessibilityRole="radiogroup" className="flex-row flex-wrap">
          {ProjectIconColor.literals.map((option) => (
            <Choice
              key={option}
              label={option}
              selected={color === option}
              onPress={() => onChange({ ...value, color: option })}
            >
              <Text className={cn("text-3xl", projectIconColorClassNames(option).text)}>●</Text>
            </Choice>
          ))}
        </View>
      )}
    </View>
  );
}
