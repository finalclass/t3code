// Fork: bots (see FORK.md). The shared bot model rule must pick what the web client picked before
// it moved to client-runtime, which was this file's `webRule` built on providerInstances.ts.
import { botThreadDefaultsFor } from "@t3tools/client-runtime/state/bot-model";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";

const projectId = ProjectId.make("project-1");
const now = Date.parse("2026-12-07T12:00:00.000Z");

function webRule(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sticky: { readonly selection: ModelSelection | null } | null;
}) {
  const { settings, providers } = input;
  const projectSettings = resolveProjectSettings(settings, projectId, undefined).settings;
  const sticky =
    input.sticky === null
      ? null
      : resolveDefaultProviderModelSelection(providers, input.sticky.selection);
  const defaultSelection =
    projectSettings.defaultModelSelection ??
    sticky ??
    resolveProjectDefaultProviderModelSelection(providers, settings, projectId);
  return {
    modelSelection: resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection: settings.fallbackModelSelection ?? null,
      providers,
      settings,
      projectId,
      now,
    }).selection,
    runtimeMode: projectSettings.defaultRuntimeMode,
  };
}

function provider(input: {
  readonly driver: string;
  readonly instanceId: string;
  readonly enabled?: boolean;
  readonly status?: ServerProvider["status"];
  readonly availability?: ServerProvider["availability"];
  readonly models: ReadonlyArray<{ readonly slug: string; readonly isDefault?: boolean }>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: true,
    version: null,
    status: input.status ?? "ready",
    ...(input.availability ? { availability: input.availability } : {}),
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.slug,
      isCustom: false,
      ...(model.isDefault ? { isDefault: true } : {}),
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  };
}

const codexCustom = provider({
  driver: "codex",
  instanceId: "codex_work",
  models: [{ slug: "gpt-work" }],
});
const claude = provider({
  driver: "claudeAgent",
  instanceId: "claudeAgent",
  models: [{ slug: "claude-a" }, { slug: "claude-b", isDefault: true }],
});
const codex = provider({
  driver: "codex",
  instanceId: "codex",
  models: [{ slug: "gpt-a", isDefault: true }],
});

const cases: ReadonlyArray<{
  readonly name: string;
  readonly settings?: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sticky?: { readonly selection: ModelSelection | null } | null;
}> = [
  {
    name: "the first driver group, default instance first",
    providers: [codexCustom, claude, codex],
  },
  {
    name: "another group when the first has no usable instance",
    providers: [{ ...codexCustom, enabled: false }, claude, { ...codex, status: "error" }],
  },
  {
    name: "an unavailable instance is skipped",
    providers: [{ ...codex, availability: "unavailable" }, codexCustom, claude],
  },
  {
    name: "the remembered pick",
    providers: [codex, claude],
    sticky: {
      selection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-a" },
    },
  },
  {
    name: "a remembered provider that is gone",
    providers: [codex, claude],
    sticky: { selection: { instanceId: ProviderInstanceId.make("cursor"), model: "x" } },
  },
  {
    name: "a remembered provider without a remembered model",
    providers: [claude, codex],
    sticky: { selection: null },
  },
  {
    name: "the project's own default",
    providers: [codex, claude],
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-a",
          },
        },
      },
    } as unknown as ServerSettings,
  },
  { name: "no providers", providers: [] },
];

describe("botThreadDefaultsFor", () => {
  it.each(cases)("picks what the web client picked: $name", (testCase) => {
    const input = {
      settings: testCase.settings ?? DEFAULT_SERVER_SETTINGS,
      providers: testCase.providers,
      sticky: testCase.sticky ?? null,
    };
    expect(botThreadDefaultsFor({ ...input, projectId, now })).toEqual(webRule(input));
  });

  it("really reaches the cases above", () => {
    const pick = (testCase: (typeof cases)[number] | undefined) =>
      botThreadDefaultsFor({
        settings: testCase?.settings ?? DEFAULT_SERVER_SETTINGS,
        providers: testCase?.providers ?? [],
        sticky: testCase?.sticky ?? null,
        projectId,
        now,
      }).modelSelection;
    expect(pick(cases[0])).toEqual({ instanceId: "codex", model: "gpt-a" });
    expect(pick(cases[1])).toEqual({ instanceId: "claudeAgent", model: "claude-b" });
    expect(pick(cases[5])).toEqual({ instanceId: "claudeAgent", model: "claude-b" });
    expect(pick(cases[6])).toEqual({ instanceId: "claudeAgent", model: "claude-a" });
  });
});
