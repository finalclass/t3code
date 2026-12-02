import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { canCreateProjectInEnvironment } from "@t3tools/client-runtime/operations/projects";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type ProjectIconOverride,
  type ProjectId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { lazy, Suspense, useId, useState } from "react";
import { create } from "zustand";

import { m } from "../../i18n/messages";
import { deriveProjectIdentity } from "../../projectIdentity";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";
import { resolveEnvironmentOptionLabel } from "../BranchToolbar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { botNameProblem, createBotProject, finishBot, isAddBotError } from "./createBot";

const ProjectIconPickerDialog = lazy(() =>
  import("../settings/ProjectIconPickerDialog").then((module) => ({
    default: module.ProjectIconPickerDialog,
  })),
);

const useAddBotDialog = create<{ open: boolean }>(() => ({ open: false }));

export function openAddBotDialog() {
  useAddBotDialog.setState({ open: true });
}

function closeAddBotDialog() {
  useAddBotDialog.setState({ open: false });
}

export function AddBotDialogHost() {
  const open = useAddBotDialog((state) => state.open);
  return open ? <AddBotDialog /> : null;
}

function defaultBotIcon(name: string): ProjectIconOverride {
  return { kind: "lucide", name: "bot", color: deriveProjectIdentity(name || "bot").color };
}

/** The environments, primary first, as the Add project flow lists them; `available` can take a project. */
function useBotEnvironmentOptions() {
  const messages = useMessages();
  const { environments } = useEnvironments();
  return environments
    .map((environment) => {
      const isPrimary = environment.entry.target._tag === "PrimaryConnectionTarget";
      return {
        environmentId: environment.environmentId,
        label: resolveEnvironmentOptionLabel(
          { isPrimary, environmentId: environment.environmentId, runtimeLabel: environment.label },
          messages,
        ),
        isPrimary,
        available: canCreateProjectInEnvironment(environment.connection.phase),
        machine: resolveEnvironmentMachineKind(environment.serverConfig),
        status: connectionStatusText(environment.connection, messages),
      };
    })
    .toSorted((left, right) =>
      left.isPrimary !== right.isPrimary
        ? left.isPrimary
          ? -1
          : 1
        : left.label.localeCompare(right.label),
    );
}

function AddBotDialog() {
  const gt = useGT();
  const id = useId();
  const navigate = useNavigate();
  const allEnvironmentOptions = useBotEnvironmentOptions();
  const firstAvailableId =
    allEnvironmentOptions.find((option) => option.available)?.environmentId ?? null;
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<ProjectIconOverride | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // Held from the start, so a disconnect never moves the bot to another machine unseen.
  const [chosenEnvironmentId, setChosenEnvironmentId] = useState(firstAvailableId);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once the server accepts the project, so a retry finishes it instead of making another.
  const [created, setCreated] = useState<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  } | null>(null);
  const selectedEnvironmentId = chosenEnvironmentId ?? firstAvailableId;
  const environmentOptions = allEnvironmentOptions.filter(
    (option) => option.available || option.environmentId === selectedEnvironmentId,
  );
  const environment =
    environmentOptions.find((option) => option.environmentId === selectedEnvironmentId) ?? null;
  const environmentId = environment?.environmentId ?? null;
  const environmentUnavailable = environment !== null && !environment.available;
  const shownIcon = icon ?? defaultBotIcon(name.trim());
  const projects = useProjects();
  const { environments } = useEnvironments();
  const check = botNameProblem({
    name,
    environmentId,
    newProjectsRoot: environments.find((entry) => entry.environmentId === environmentId)
      ?.serverConfig?.newProjectsRoot,
    projects,
  });
  // While submitting, the new project's own shell would read as a taken folder.
  const nameError =
    submitting || created !== null
      ? null
      : check.problem === "taken"
        ? gt("A bot with the folder {folder} already exists there.", { folder: check.folder })
        : check.problem === "no-folder-name"
          ? gt("Use at least one letter or digit in the name.")
          : check.problem === "no-home" && environmentId !== null
            ? gt("This environment doesn't say where its T3 Code home is.")
            : null;

  const canSubmit =
    (created !== null || check.problem === null) &&
    environmentId !== null &&
    !environmentUnavailable &&
    !submitting;

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    try {
      const project = created ?? (await createBotProject({ name, environmentId }));
      setCreated(project);
      const threadRef = await finishBot({ ...project, name, icon: shownIcon });
      closeAddBotDialog();
      await navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(threadRef),
      });
    } catch (cause) {
      setError(
        isAddBotError(cause)
          ? cause.message
          : (thrownErrorMessage(cause, m) ?? gt("An error occurred.")),
      );
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) closeAddBotDialog();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Add bot</T>
            </DialogTitle>
            <DialogDescription>
              <T>A bot is a long-lived thread that sits as an icon above your threads.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              <div className="flex min-w-0 flex-col gap-2">
                <Label htmlFor={`${id}-name`}>
                  <T>Name</T>
                </Label>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label={gt("Choose bot icon")}
                    disabled={submitting}
                    onClick={() => setPickerOpen(true)}
                  >
                    <ProjectFavicon
                      project={{
                        environmentId: environmentId ?? ("" as EnvironmentId),
                        workspaceRoot: "",
                        title: name.trim() || "bot",
                        faviconPath: null,
                        projectIcon: shownIcon,
                      }}
                      className="size-4"
                    />
                  </Button>
                  <Input
                    id={`${id}-name`}
                    autoFocus
                    required
                    disabled={submitting || created !== null}
                    value={name}
                    aria-invalid={nameError !== null}
                    onChange={(event) => {
                      setName(event.currentTarget.value);
                      setError(null);
                    }}
                    className="min-w-0 flex-1"
                  />
                </div>
                {nameError ? (
                  <p className="text-destructive-foreground text-xs">{nameError}</p>
                ) : null}
              </div>
              <div className="flex min-w-0 flex-col gap-2">
                <Label>
                  <T>Environment</T>
                </Label>
                {environmentOptions.length > 1 ? (
                  <Select
                    value={environmentId}
                    disabled={submitting || created !== null}
                    onValueChange={(value) => {
                      if (value) setChosenEnvironmentId(value);
                    }}
                    items={environmentOptions.map((option) => ({
                      value: option.environmentId,
                      label: option.label,
                    }))}
                  >
                    <SelectTrigger aria-label={gt("Environment to add the bot to")}>
                      {environment ? (
                        <EnvironmentMachineIcon kind={environment.machine} className="size-3.5" />
                      ) : null}
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {environmentOptions.map((option) => (
                        <SelectItem
                          key={option.environmentId}
                          value={option.environmentId}
                          disabled={!option.available}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <EnvironmentMachineIcon kind={option.machine} className="size-3" />
                            {option.label}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                ) : (
                  <span className="flex min-w-0 items-center gap-1.5 text-sm">
                    {environment ? (
                      <EnvironmentMachineIcon
                        kind={environment.machine}
                        className="size-3.5 shrink-0"
                      />
                    ) : null}
                    <span className="truncate">
                      {environment?.label ?? gt("No environment available")}
                    </span>
                  </span>
                )}
                {environmentUnavailable && environment ? (
                  <p className="text-destructive-foreground text-xs">
                    {gt("{environment} is not connected ({status}). Wait for it or pick another.", {
                      environment: environment.label,
                      status: environment.status,
                    })}
                  </p>
                ) : null}
              </div>
              {created !== null ? (
                <p className="text-muted-foreground text-sm">
                  <T>The bot's project exists. Retrying finishes its setup.</T>
                </p>
              ) : null}
              {error ? <p className="text-destructive-foreground text-sm">{error}</p> : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={closeAddBotDialog}
            >
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {submitting ? <T>Adding…</T> : created !== null ? <T>Retry</T> : <T>Add bot</T>}
            </Button>
          </DialogFooter>
        </form>
        {pickerOpen ? (
          <Suspense fallback={null}>
            <ProjectIconPickerDialog
              current={shownIcon}
              projectName={name.trim() || "bot"}
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              onSelect={setIcon}
            />
          </Suspense>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
