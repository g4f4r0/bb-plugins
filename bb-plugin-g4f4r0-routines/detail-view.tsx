import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, UIEvent } from "react";
import type {
  AgentEnvironment,
  RoutineDetailResponse,
  RoutineExecution,
  RoutineResponse,
  RoutineRunResponse,
  RoutineRunStatus,
  AgentExecutionUpdate,
} from "./src/rpc-types";
import {
  experimental_PermissionModePicker as PermissionModePicker,
  experimental_ProviderIcon as ProviderIcon,
  experimental_ProviderModelPicker as ProviderModelPicker,
  type ExperimentalProviderModelPickerRouting,
  type ExperimentalProviderModelPickerValue,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { HOVER_REVEAL_NO_HOVER_VISIBLE_CLASS } from "@/components/ui/hover-reveal";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import { Icon, type IconName } from "@/components/ui/icon";
import {
  ResourceActionButton,
  ResourceActivitySection,
  ResourceDefinitionSection,
  ResourceDetailCollection,
  ResourceDetailPage,
  ResourceDetailPanel,
  ResourcePromptPreview,
  ResourceDetailStack,
  ResourceMeta,
} from "@/components/ui/resource-list";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import { OptionDisplay } from "@/components/ui/option-display";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn, formatHomePathForDisplay } from "@/lib/utils";
import {
  formatRoutineTrigger,
  formatDetailScheduleStatusLabel,
  formatScheduleRunTime,
  formatScheduleStatusLabel,
  getOneShotLifecycle,
  oneShotLifecycleAllowsToggle,
  PERSONAL_PROJECT_ID,
} from "./lib/format-schedule";
import { RoutineMetadataItem, routineErrorMessage } from "./metadata";
import { RoutineActionsMenu } from "./actions-menu";
import {
  DeliveriesSection,
  WebhookTriggerSection,
  type RoutineDeliveriesViewState,
} from "./webhook-view";

const WEBHOOK_RUN_DISABLED_REASON =
  "Webhook routines run only when their URL is called.";

interface RoutineRunsViewState {
  runs: readonly RoutineRunResponse[];
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMore: () => void;
  retry: () => void;
}

interface RoutineDetailViewProps {
  routine: RoutineDetailResponse;
  projectLabel: string;
  runsState: RoutineRunsViewState;
  actionPending: boolean;
  editing: boolean;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onCancelEdit: () => void;
  onUpdateAgent: (update: AgentExecutionUpdate) => Promise<void>;
  onRunNow: () => void;
  onDelete: () => void;
  onOpenThread: (threadId: string) => void;
  deliveriesState?: RoutineDeliveriesViewState;
  onRotateWebhookSecret?: () => void;
  onCopyWebhookSecret?: () => void;
  onCopyText?: (text: string) => void;
  footer?: ReactNode;
}

function providerModelValue(
  execution: Extract<RoutineExecution, { mode: "agent" }>,
): ExperimentalProviderModelPickerValue {
  return {
    providerId: execution.providerId,
    model: execution.model,
    reasoningLevel: execution.reasoningLevel,
    ...(execution.serviceTier === undefined
      ? {}
      : { serviceTier: execution.serviceTier }),
  };
}

function providerModelRouting(
  environment: AgentEnvironment,
): ExperimentalProviderModelPickerRouting | undefined {
  if (environment.type === "reuse") {
    return { kind: "environment", environmentId: environment.environmentId };
  }
  if (environment.type === "host" && environment.hostId !== undefined) {
    return { kind: "host", hostId: environment.hostId };
  }
  return undefined;
}

function ignoreProviderModelChange(): void {}
function ignorePermissionModeChange(): void {}

interface RoutineLifecycleControlProps {
  checked: boolean;
  disabled?: boolean;
  disabledReason?: string;
  label: string;
  onCheckedChange: (checked: boolean) => void;
}

export function RoutineLifecycleControl({
  checked,
  disabled = false,
  disabledReason,
  label,
  onCheckedChange,
}: RoutineLifecycleControlProps) {
  const control = (
    <Switch
      checked={checked}
      disabled={disabled}
      aria-label={label}
      onCheckedChange={onCheckedChange}
    />
  );

  if (!disabled || disabledReason === undefined) return control;

  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className="inline-flex cursor-not-allowed rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            tabIndex={0}
            aria-label={`${label}. ${disabledReason}`}
          >
            {control}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-64">
          {disabledReason}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function routineIconName(_routine: RoutineResponse): IconName {
  return "Calendar";
}

function routineDetailNextRun(
  routine: RoutineResponse,
): ReactNode | null {
  const label = formatDetailScheduleStatusLabel(routine);
  if (label === null) return null;
  if (!label.startsWith("Next ")) return label;
  return (
    <RoutineMetadataItem icon="CalendarCheckOut02" iconLabel="Next run">
      {label.slice("Next ".length)}
    </RoutineMetadataItem>
  );
}


function routineEnvironmentLabel(
  execution: Extract<RoutineExecution, { mode: "agent" }>,
): string {
  const environment = execution.environment;
  if (environment.type === "reuse") return "Reuse environment";
  if (environment.type === "project-default") return "Project default";
  if (environment.workspace.type === "managed-worktree") return "New worktree";
  if (environment.workspace.type === "personal") return "Personal workspace";
  return environment.workspace.path == null
    ? "Workspace"
    : formatHomePathForDisplay(environment.workspace.path);
}

function routineEnvironmentCompactLabel(
  execution: Extract<RoutineExecution, { mode: "agent" }>,
): string {
  if (execution.targetThreadId !== undefined) return "Thread";
  const environment = execution.environment;
  if (environment.type === "reuse") return "Reuse environment";
  if (environment.type === "project-default") return "Default";
  if (environment.workspace.type === "managed-worktree") return "Worktree";
  if (environment.workspace.type === "personal") return "Personal workspace";
  return environment.workspace.path === null
    ? "Workspace"
    : formatHomePathForDisplay(environment.workspace.path);
}

function RoutineEnvironmentIcon({
  execution,
}: {
  execution: Extract<RoutineExecution, { mode: "agent" }>;
}) {
  const className = "size-3.5 shrink-0";
  if (execution.targetThreadId !== undefined) {
    return <Icon name="MessageSquare" className={className} aria-hidden />;
  }
  const environment = execution.environment;
  if (environment.type === "reuse") {
    return <Icon name="Folder02" className={className} aria-hidden />;
  }
  if (environment.type === "project-default") {
    return <Icon name="Folder" className={className} aria-hidden />;
  }
  const providers = {
    personal: { id: "personal-workspace", fallback: "Folder" },
    "managed-worktree": { id: "git-worktree", fallback: "FolderGit" },
    unmanaged: { id: "project-checkout", fallback: "Laptop" },
  } as const;
  const provider = providers[environment.workspace.type];
  return (
    <ProviderIcon
      providerKind="environment"
      provider={{ id: provider.id }}
      fallback={provider.fallback}
      className={className}
    />
  );
}

function formatRunDuration(run: RoutineRunResponse): string | null {
  if (run.finishedAt === null) return null;
  const seconds = (run.finishedAt - run.startedAt) / 1000;
  if (seconds < 0) return null;
  return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
}

const ROUTINE_RUN_STATUS_VISUALS: Record<
  RoutineRunStatus,
  {
    label: string;
    icon: IconName;
    className: string;
  }
> = {
  running: {
    label: "Running",
    icon: "Loading",
    className: "animate-spin text-muted-foreground",
  },
  failed: {
    label: "Failed",
    icon: "CircleX",
    className: "text-destructive",
  },
  skipped: {
    label: "Skipped",
    icon: "ArrowTurnForward",
    className: "text-subtle-foreground",
  },
  succeeded: {
    label: "Succeeded",
    icon: "CircleCheck",
    className: "text-success",
  },
};

export function RunRow({
  run,
  onOpenThread,
}: {
  run: RoutineRunResponse;
  onOpenThread: (threadId: string) => void;
}) {
  const duration = formatRunDuration(run);
  const showOutput = run.error !== null;
  const visual = ROUTINE_RUN_STATUS_VISUALS[run.status];
  const running = run.status === "running";
  const openable = run.threadId !== null;
  const RowTag = openable ? "button" : "div";
  const line = (
    <RowTag
      {...(openable
        ? {
            type: "button" as const,
            onClick: () => onOpenThread(run.threadId!),
          }
        : {})}
      className={cn(
        "group/run flex w-full min-w-0 items-center gap-2.5 rounded-sm px-2 py-1.5 text-left",
        openable &&
          "cursor-pointer hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default",
        running && "bg-surface-recessed/40",
      )}
    >
      <span
        role="img"
        aria-label={visual.label}
        className="inline-flex shrink-0"
      >
        <Icon
          name={visual.icon}
          className={cn(
            "size-3.5",
            visual.className,
            running && "animate-shine-icon",
          )}
          aria-hidden
        />
      </span>
      <span
        className={cn(
          "min-w-0 shrink-0 text-sm",
          running ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {formatScheduleRunTime(run.startedAt)}
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-xs",
          running
            ? "animate-shine text-muted-foreground"
            : "text-subtle-foreground",
        )}
      >
        {running ? `${visual.label}\u2026` : (duration ?? "")}
        {run.skipReason ? `${duration ? " · " : ""}${run.skipReason}` : ""}
      </span>
      {openable ? (
        <Icon
          name="ChevronRight"
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground opacity-0 transition-opacity group-hover/run:opacity-100 group-focus-visible/run:opacity-100",
            HOVER_REVEAL_NO_HOVER_VISIBLE_CLASS,
          )}
          aria-hidden
        />
      ) : null}
    </RowTag>
  );
  return (
    <div className="overflow-hidden rounded-sm">
      {line}
      {showOutput ? (
        <pre
          className={cn(
            "mx-2 mb-2 whitespace-pre-wrap rounded-md bg-surface-recessed/70 px-3 py-2 font-mono text-xs leading-relaxed",
            "text-foreground",
          )}
        >
          {run.error}
        </pre>
      ) : null}
    </div>
  );
}

export function AgentRoutineDefinition({
  execution,
  editing,
  personalProject,
  projectContextLabel,
  pending,
  onCancel,
  onUpdate,
}: {
  execution: Extract<RoutineExecution, { mode: "agent" }>;
  editing: boolean;
  personalProject: boolean;
  projectContextLabel: string;
  pending: boolean;
  onCancel: () => void;
  onUpdate: (update: AgentExecutionUpdate) => Promise<void>;
}) {
  const [prompt, setPrompt] = useState(execution.prompt);
  const [providerModel, setProviderModel] = useState(() =>
    providerModelValue(execution),
  );
  const [permissionMode, setPermissionMode] = useState(
    execution.permissionMode,
  );
  useEffect(() => {
    setPrompt(execution.prompt);
    setProviderModel(providerModelValue(execution));
    setPermissionMode(execution.permissionMode);
    // oxlint-disable-next-line react/exhaustive-deps
  }, [
    execution.model,
    execution.permissionMode,
    execution.prompt,
    execution.providerId,
    execution.reasoningLevel,
    execution.serviceTier,
  ]);
  const pickerRouting = providerModelRouting(execution.environment);
  const trimmedPrompt = prompt.trim();
  const dirty =
    prompt !== execution.prompt ||
    providerModel.providerId !== execution.providerId ||
    providerModel.model !== execution.model ||
    providerModel.reasoningLevel !== execution.reasoningLevel ||
    providerModel.serviceTier !== execution.serviceTier ||
    permissionMode !== execution.permissionMode;
  const promptFooter = (
    <div
      data-routine-prompt-footer=""
      className="flex min-h-6 min-w-0 items-center justify-between gap-2 border-t border-border/70 px-3.5 py-1.5 text-xs text-muted-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
        {!personalProject ? (
          <OptionDisplay
            label="Project"
            value={projectContextLabel}
            compactValue={projectContextLabel}
            leading={
              <Icon name="Folder" className="size-3.5 shrink-0" aria-hidden />
            }
            className="shrink-0"
          />
        ) : null}
        <OptionDisplay
          label="Environment"
          value={
            execution.targetThreadId !== undefined
              ? "Existing thread"
              : routineEnvironmentLabel(execution)
          }
          compactValue={routineEnvironmentCompactLabel(execution)}
          leading={<RoutineEnvironmentIcon execution={execution} />}
        />
      </div>
      {editing ? (
        <PermissionModePicker
          providerId={providerModel.providerId}
          value={permissionMode}
          onChange={setPermissionMode}
          {...(pickerRouting === undefined ? {} : { routing: pickerRouting })}
          disabled={pending}
          className="h-6 shrink-0"
        />
      ) : (
        <PermissionModePicker
          providerId={execution.providerId}
          value={execution.permissionMode}
          onChange={ignorePermissionModeChange}
          {...(pickerRouting === undefined ? {} : { routing: pickerRouting })}
          disabled
          className="h-6 shrink-0"
        />
      )}
    </div>
  );

  const promptBox = editing ? (
    <form
      className="overflow-hidden rounded-xl border border-border bg-background shadow-lift"
      onSubmit={(event) => {
        event.preventDefault();
        if (!dirty || trimmedPrompt.length === 0) return;
        void onUpdate({
          prompt: trimmedPrompt,
          providerId: providerModel.providerId,
          model: providerModel.model,
          reasoningLevel: providerModel.reasoningLevel,
          serviceTier: providerModel.serviceTier ?? null,
          permissionMode,
        });
      }}
    >
      <Textarea
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        aria-label="Routine prompt"
        disabled={pending}
        className="min-h-28 resize-none border-0 bg-transparent px-4 pb-1 pr-14 pt-3 text-sm leading-relaxed shadow-none focus-visible:ring-0"
      />
      <div
        data-routine-prompt-action-row=""
        className="flex min-w-0 shrink-0 items-center gap-3 pb-2 pl-3.5 pr-2 pt-1.5"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <ProviderModelPicker
            value={providerModel}
            onChange={setProviderModel}
            {...(pickerRouting === undefined ? {} : { routing: pickerRouting })}
            allowProviderChange={execution.targetThreadId === undefined}
            disabled={pending}
            className="h-6 max-w-full"
          />
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto shrink-0"
          disabled={pending || dirty}
          onClick={onCancel}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          className="shrink-0"
          disabled={pending || !dirty || trimmedPrompt.length === 0}
        >
          <Icon name="Check" className="size-3.5" aria-hidden />
          Save Prompt
        </Button>
      </div>
      {promptFooter}
    </form>
  ) : (
    <ResourcePromptPreview
      disabled
      className="rounded-none border-0 bg-transparent"
      context={[
        {
          label: (
            <ProviderModelPicker
              value={providerModelValue(execution)}
              onChange={ignoreProviderModelChange}
              {...(pickerRouting === undefined
                ? {}
                : { routing: pickerRouting })}
              disabled
              className="h-6 max-w-full"
            />
          ),
        },
      ]}
    >
      {execution.prompt}
    </ResourcePromptPreview>
  );

  return (
    <div data-promptbox-shell="" className="min-w-0">
      {editing ? (
        promptBox
      ) : (
        <div
          data-routine-prompt-readonly-shell=""
          className="overflow-hidden rounded-xl border border-border bg-surface-recessed/55"
        >
          {promptBox}
          {promptFooter}
        </div>
      )}
    </div>
  );
}


export function RoutineDetailView({
  routine,
  projectLabel,
  runsState,
  actionPending,
  editing,
  onToggle,
  onEdit,
  onCancelEdit,
  onUpdateAgent,
  onRunNow,
  onDelete,
  onOpenThread,
  deliveriesState,
  onRotateWebhookSecret,
  onCopyWebhookSecret,
  onCopyText,
  footer,
}: RoutineDetailViewProps) {
  const webhookTrigger =
    routine.trigger.triggerType === "webhook" ? routine.trigger : null;
  const oneShotLifecycle = getOneShotLifecycle({
    enabled: routine.enabled,
    trigger: routine.trigger,
    runCount: routine.runCount,
    lastRunStatus: routine.lastRunStatus,
  });
  const requiresPrompt =
    routine.execution.mode === "agent" && routine.execution.prompt === "";
  const lifecycleLocked =
    requiresPrompt || !oneShotLifecycleAllowsToggle(oneShotLifecycle);
  const lifecycleDisabledReason = requiresPrompt
    ? "Add a prompt before changing this routine."
    : lifecycleLocked
      ? oneShotLifecycle === "expired"
        ? "Missed its run time. Edit to reschedule."
        : "Already ran. Edit to reschedule."
      : undefined;
  const execution = routine.execution;
  const projectContextLabel = projectLabel;
  const personalProject = routine.projectId === PERSONAL_PROJECT_ID;
  const errorMessage = routineErrorMessage(routine);

  return (
    <ResourceDetailPage
      leading={
        <Icon
          name={routineIconName(routine)}
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      }
      title={routine.name}
      metadata={
        <>
          <ResourceMeta
            items={[
              <RoutineMetadataItem
                icon="Folder"
                iconLabel={
                  personalProject
                    ? `Project: ${projectContextLabel}`
                    : "Project"
                }
                title={projectContextLabel}
              >
                {projectContextLabel}
              </RoutineMetadataItem>,
              <RoutineMetadataItem icon="DateTime" iconLabel="Schedule">
                {formatRoutineTrigger(routine.trigger)}
              </RoutineMetadataItem>,
              routineDetailNextRun(routine),
            ]}
          />
          {errorMessage !== null ? (
            <p
              data-routine-error=""
              className="mt-1.5 flex min-w-0 items-start gap-1.5 text-destructive"
            >
              <Icon
                name="CircleX"
                className="mt-px size-3.5 shrink-0"
                aria-hidden
              />
              <span
                className="min-w-0 break-words line-clamp-3"
                title={errorMessage}
              >
                {errorMessage}
              </span>
            </p>
          ) : null}
        </>
      }
      lifecycleControl={
        <RoutineLifecycleControl
          checked={routine.enabled}
          disabled={actionPending || lifecycleLocked}
          disabledReason={lifecycleDisabledReason}
          label={
            requiresPrompt
              ? "Add a prompt before changing this routine"
              : oneShotLifecycle === "expired"
                ? "Expired routine; edit to reschedule"
                : lifecycleLocked
                  ? `${formatScheduleStatusLabel(routine)} routine`
                  : routine.enabled
                    ? "Pause routine"
                    : "Resume routine"
          }
          onCheckedChange={onToggle}
        />
      }
      overflowMenu={
        <RoutineActionsMenu
          name={routine.name}
          pending={actionPending}
          runDisabledReason={
            requiresPrompt
              ? "Add a prompt before running this routine."
              : webhookTrigger !== null
                ? WEBHOOK_RUN_DISABLED_REASON
                : undefined
          }
          onRunNow={onRunNow}
          onDelete={onDelete}
        />
      }
    >
      <ResourceDetailStack>
        <ResourceDefinitionSection
          label="Prompt"
          actions={
            <ResourceActionButton
              label="Edit prompt"
              tooltipLabel="Edit prompt"
              icon="Edit"
              disabled={editing}
              onClick={onEdit}
            />
          }
        >
          <AgentRoutineDefinition
            execution={execution}
            editing={editing}
            pending={actionPending}
            personalProject={personalProject}
            projectContextLabel={projectContextLabel}
            onCancel={onCancelEdit}
            onUpdate={onUpdateAgent}
          />
        </ResourceDefinitionSection>

        {webhookTrigger !== null ? (
          <WebhookTriggerSection
            routine={routine}
            trigger={webhookTrigger}
            pending={actionPending}
            onCopy={(text) => onCopyText?.(text)}
            onCopySecret={() => onCopyWebhookSecret?.()}
            onRotate={() => onRotateWebhookSecret?.()}
          />
        ) : null}

        <ResourceActivitySection label="Runs">
          {runsState.error !== null ? (
            <ResourceDetailCollection>
              <div
                data-routine-runs-state="error"
                className="flex min-w-0 items-center justify-between gap-3 px-2 py-1.5 text-left text-sm"
              >
                <span className="py-1.5 text-muted-foreground">
                  Runs unavailable.
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={runsState.retry}
                >
                  Retry
                </Button>
              </div>
            </ResourceDetailCollection>
          ) : runsState.loading ? (
            <DelayedLoading>
              <ResourceDetailCollection>
                <div
                  data-routine-runs-state="loading"
                  role="status"
                  aria-label="Loading runs"
                  className="flex min-w-0 items-center gap-2.5 px-2 py-2.5"
                >
                  <Skeleton className="size-3.5 shrink-0 rounded-full" />
                  <Skeleton className="h-3 w-28 rounded-sm" />
                  <Skeleton className="h-3 w-10 rounded-sm" />
                </div>
              </ResourceDetailCollection>
            </DelayedLoading>
          ) : runsState.runs.length === 0 ? (
            <ResourceDetailCollection>
              <div
                data-routine-runs-state="empty"
                className="flex min-w-0 flex-col items-center gap-2 px-2 py-3 text-center text-sm"
              >
                <span className="text-muted-foreground">
                  {webhookTrigger !== null
                    ? "No runs yet. Call the webhook URL to start one."
                    : "No runs yet."}
                </span>
                {webhookTrigger === null ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={actionPending || requiresPrompt}
                    onClick={onRunNow}
                  >
                    <Icon name="Play" className="size-3.5" aria-hidden />
                    Run now
                  </Button>
                ) : null}
              </div>
            </ResourceDetailCollection>
          ) : (
            <div>
              <ResourceDetailCollection className="divide-border/60">
                {runsState.runs.map((run) => (
                  <RunRow key={run.id} run={run} onOpenThread={onOpenThread} />
                ))}
              </ResourceDetailCollection>
              {runsState.nextCursor !== null ? (
                <div className="flex justify-center pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={runsState.loadingMore}
                    onClick={runsState.loadMore}
                  >
                    {runsState.loadingMore ? "Loading…" : "Load more"}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </ResourceActivitySection>

        {webhookTrigger !== null && deliveriesState !== undefined ? (
          <DeliveriesSection state={deliveriesState} />
        ) : null}
      </ResourceDetailStack>
      {footer}
    </ResourceDetailPage>
  );
}
