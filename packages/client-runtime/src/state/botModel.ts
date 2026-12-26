// Fork: bots (see FORK.md). The model a new bot starts with, the same in the web client and the
// Android app. The provider choice mirrors apps/web/src/providerInstances.ts, which
// apps/web/src/components/bots/botModel.test.ts keeps in step.
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled, type ServerSettings } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import type { BotThreadDefaults } from "./addBot.ts";

interface Entry {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly enabled: boolean;
  readonly snapshot: ServerProvider;
}

const isSelectable = (entry: Entry) =>
  entry.enabled && entry.snapshot.availability !== "unavailable";

/** A warning still counts when a sub-provider without a problem of its own offers models. */
function isHealthy(entry: Entry): boolean {
  if (!isSelectable(entry)) return false;
  const { status, subProviders, models } = entry.snapshot;
  if (status === "ready") return true;
  if (status !== "warning") return false;
  const usable = new Set(
    subProviders?.flatMap((subProvider) =>
      subProvider.unavailableReason === undefined ? [subProvider.name] : [],
    ),
  );
  return models.some((model) => model.subProvider !== undefined && usable.has(model.subProvider));
}

function selectableEntry(
  entries: ReadonlyArray<Entry>,
  instanceId: ProviderInstanceId | undefined,
): Entry | undefined {
  if (instanceId !== undefined) {
    const requested = entries.find((entry) => entry.instanceId === instanceId);
    if (requested && isSelectable(requested)) return requested;
  }
  return (
    entries.find(isHealthy) ??
    entries.find((entry) => isSelectable(entry) && entry.snapshot.status !== "error")
  );
}

function defaultModel(entry: Entry): string | undefined {
  const { models } = entry.snapshot;
  return (
    models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    models.find((model) => !model.isCustom)?.slug ??
    models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[entry.driverKind]
  );
}

function toSelection(entry: Entry | undefined): ModelSelection | null {
  const model = entry ? defaultModel(entry) : undefined;
  return entry && model ? { instanceId: entry.instanceId, model } : null;
}

const entriesOf = (providers: ReadonlyArray<ServerProvider>): ReadonlyArray<Entry> =>
  providers.map((snapshot) => ({
    instanceId: snapshot.instanceId,
    driverKind: snapshot.driver,
    enabled: snapshot.enabled,
    snapshot,
  }));

/** The remembered pick if its provider can still be used, else a usable provider's default. */
function rememberedSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null,
): ModelSelection | null {
  const entry = selectableEntry(entriesOf(providers), selection?.instanceId);
  if (entry === undefined) return null;
  if (selection?.instanceId === entry.instanceId) return selection;
  return toSelection(entry);
}

/**
 * The project's usable provider in picker order: the first driver group wins before any other,
 * and each group lists its default instance before its custom ones.
 */
function projectProviderSelection(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettings,
  projectId: ProjectId,
): ModelSelection | null {
  const byKind = new Map<ProviderDriverKind, Entry[]>();
  for (const entry of entriesOf(providers)) {
    const enabled = resolveReportedProviderEnabled(settings, projectId, entry.snapshot);
    const bucket = byKind.get(entry.driverKind) ?? [];
    bucket.push(enabled === entry.enabled ? entry : { ...entry, enabled });
    byKind.set(entry.driverKind, bucket);
  }
  const entries = [...byKind.values()].flatMap((bucket) => [
    ...bucket.filter((entry) => entry.instanceId === defaultInstanceIdForDriver(entry.driverKind)),
    ...bucket.filter((entry) => entry.instanceId !== defaultInstanceIdForDriver(entry.driverKind)),
  ]);
  return toSelection(
    selectableEntry(
      entries.filter((entry) => entry.driverKind === entries[0]?.driverKind),
      undefined,
    ) ?? selectableEntry(entries, undefined),
  );
}

/**
 * The model and runtime mode a bot's thread starts with: the project's default model, else the
 * composer's remembered pick, else the first usable provider's default, then the usage-limit
 * fallback, as the web client resolves a new thread.
 */
export function botThreadDefaultsFor(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId;
  /** Null without a remembered provider; `selection` is that provider's remembered model. */
  readonly sticky: { readonly selection: ModelSelection | null } | null;
  readonly now: number;
}): BotThreadDefaults {
  const { settings, providers, projectId } = input;
  const projectSettings = resolveProjectSettings(settings, projectId, undefined).settings;
  const defaultSelection =
    projectSettings.defaultModelSelection ??
    (input.sticky === null ? null : rememberedSelection(providers, input.sticky.selection)) ??
    projectProviderSelection(providers, settings, projectId);
  return {
    modelSelection: resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection: settings.fallbackModelSelection ?? null,
      providers,
      settings,
      projectId,
      now: input.now,
    }).selection,
    runtimeMode: projectSettings.defaultRuntimeMode,
  };
}
