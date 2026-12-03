import type { ExpoConfig } from "expo/config";

/** The fork's own look in place of upstream's brand assets, which TRADEMARK.md keeps out of forks. */
const REPLACEMENTS: Readonly<Record<string, string>> = {
  "../../assets/prod/black-ios-1024.png": "./fork/assets/icon.png",
  "./assets/android-icon-foreground.png": "./fork/assets/icon-foreground.png",
  "./assets/android-icon-mark.png": "./fork/assets/icon-foreground.png",
  "./assets/android-notification-icon.png": "./fork/assets/icon-notification.png",
  "./assets/android-splash-icon-prod.png": "./fork/assets/icon-splash.png",
  // The adaptive icon's background.
  "#000000": "#0F766E",
};

function rebrand<T>(value: T, used: Set<string>): T;
function rebrand(value: unknown, used: Set<string>): unknown {
  if (typeof value === "string") {
    const replacement = REPLACEMENTS[value];
    if (replacement === undefined) return value;
    used.add(value);
    return replacement;
  }
  if (Array.isArray(value)) return value.map((item) => rebrand(item, used));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rebrand(item, used)]));
}

/**
 * Turns upstream's config into the fork's own Android app when `T3CODE_FORK_ANDROID_VERSION_CODE`
 * is set (see FORK.md), and returns it unchanged otherwise. The app installs beside the official
 * one, and never takes over-the-air updates, which would replace the fork's code with upstream's.
 */
export function withForkAndroid(config: ExpoConfig): ExpoConfig {
  const value = process.env.T3CODE_FORK_ANDROID_VERSION_CODE;
  if (!value) return config;
  const versionCode = Number(value);
  if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2_100_000_000) {
    throw new Error("T3CODE_FORK_ANDROID_VERSION_CODE must be a valid Android version code.");
  }

  const used = new Set<string>();
  const rebranded = rebrand(config, used);
  const missing = Object.keys(REPLACEMENTS).filter((original) => !used.has(original));
  if (missing.length > 0) {
    throw new Error(`Upstream no longer uses these brand values: ${missing.join(", ")}`);
  }

  const { intentFilters: _officialAppLinks, ...android } = rebranded.android ?? {};
  return {
    ...rebranded,
    name: "Boty",
    scheme: "t3boty",
    runtimeVersion: `fork-${versionCode}`,
    updates: { enabled: false },
    android: { ...android, package: "com.finalclass.t3boty", versionCode },
  };
}
