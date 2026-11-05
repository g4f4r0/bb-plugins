import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type {
  RoutineReadProblem,
  RoutineResponse,
  RoutinesOverviewResponse,
} from "./src/rpc-types.js";
import { CREATE_ROUTINE_PROMPT } from "./composer";
import {
  RoutineLifecycleControl,
  routineIconName,
} from "./detail-view.js";
import { Icon } from "@/components/ui/icon";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import {
  ResourcePagination,
  useResourcePagination,
  useResourceViewportPageSize,
} from "@/components/ui/resource-pagination";
import { COARSE_POINTER_ICON_SIZE_SHRINK_CLASS } from "@/components/ui/coarse-pointer-sizing";
import {
  ResourceBrowseGrid,
  ResourceCollectionPage,
  ResourceCollectionViewport,
  ResourceCreateButton,
  ResourceListPanel,
  ResourceListState,
  ResourceFilterMenu,
  ResourceMeta,
  ResourceRow,
  ResourceRowDetailChevron,
  ResourceSortMenu,
  ResourceTemplateBrowseCard,
  ResourceToolbar,
} from "@/components/ui/resource-list";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  type RoutineStatusFilter,
  formatRoutineTrigger,
  formatOverviewScheduleMetadata,
  formatScheduleStatusLabel,
  getOneShotLifecycle,
  matchesRoutineStatusFilters,
  oneShotLifecycleAllowsToggle,
  PERSONAL_PROJECT_ID,
} from "./lib/format-schedule.js";
import { RoutineMetadataItem, routineErrorMessage } from "./metadata.js";
import { RoutineActionsMenu } from "./actions-menu.js";

const ROUTINE_STATUS_FILTER_OPTIONS = [
  { id: "active", label: "Active" },
  { id: "paused", label: "Paused" },
] as const;

export const ROUTINE_CREATE_TEMPLATES = [
  {
    label: "CI failure triage",
    icon: "AlertCircle",
    description:
      "runs every weekday morning, checks failed main-branch CI, and opens fixer threads only for new failures",
    prompt: `${CREATE_ROUTINE_PROMPT}runs every weekday morning, checks failed main-branch CI, and opens fixer threads only for new failures.`,
  },
  {
    label: "Dependency drift",
    icon: "ElectricPlugs",
    description:
      "checks weekly for stale dependencies and opens an update thread when risk is low",
    prompt: `${CREATE_ROUTINE_PROMPT}checks weekly for stale dependencies and opens an update thread when risk is low.`,
  },
  {
    label: "Release readiness",
    icon: "Target",
    description:
      "checks the release branch hourly, summarizes blocking checks, and alerts only when the status changes",
    prompt: `${CREATE_ROUTINE_PROMPT}checks the release branch hourly, summarizes blocking checks, and alerts only when the status changes.`,
  },
  {
    label: "Stale worktrees",
    icon: "FolderGit",
    description:
      "checks daily for stale worktrees and opens cleanup threads only after they exceed the team's retention window",
    prompt: `${CREATE_ROUTINE_PROMPT}checks daily for stale worktrees and opens cleanup threads only after they exceed the team's retention window.`,
  },
] as const;

type OverviewEntry = RoutinesOverviewResponse["routines"][number];
type RoutineProjectFilter = `project:${string}`;
type RoutineSortMode = "project" | "alpha";
type RoutineSortDirection = "asc" | "desc";
export type RoutineCollectionMode = "installed" | "browse";
type ReadableOverviewRoutine =
  | RoutineResponse
  | Extract<RoutineReadProblem, { problem: "missing-agent-prompt" }>;

interface RoutineDetailRoute {
  projectId: string;
  routineId: string;
}

interface RoutineDetailNavigationOptions {
  editing?: boolean;
}

function routeOf(
  routine: Pick<RoutineResponse, "id" | "projectId">,
): RoutineDetailRoute {
  return { projectId: routine.projectId, routineId: routine.id };
}

function RoutineRowLeading({
  routine,
}: {
  routine: RoutineResponse;
}) {
  if (routineErrorMessage(routine) !== null) {
    return (
      <Icon
        name="CircleX"
        className={cn(
          "text-destructive",
          COARSE_POINTER_ICON_SIZE_SHRINK_CLASS,
        )}
        aria-label="Failed"
      />
    );
  }
  if (routine.lastRunStatus === "running") {
    return (
      <Icon
        name="Loading"
        className={cn(
          "animate-spin text-muted-foreground/50",
          COARSE_POINTER_ICON_SIZE_SHRINK_CLASS,
        )}
        aria-label="Running"
      />
    );
  }
  return (
    <Icon
      name={routineIconName(routine)}
      className={cn(
        "text-muted-foreground",
        COARSE_POINTER_ICON_SIZE_SHRINK_CLASS,
      )}
      aria-hidden
    />
  );
}

export function routineProjectLabel(
  project: OverviewEntry["project"],
): string {
  return project.name;
}

function routineProjectFilterId(
  entry: OverviewEntry,
): RoutineProjectFilter {
  const projectId = entry.project.id;
  return `project:${projectId}`;
}

function isRoutineProjectFilter(
  value: string,
): value is RoutineProjectFilter {
  return value.startsWith("project:");
}

function isRoutineStatusFilter(
  value: string,
): value is RoutineStatusFilter {
  return ROUTINE_STATUS_FILTER_OPTIONS.some((option) => option.id === value);
}

function applyRoutineSortDirection(
  result: number,
  direction: RoutineSortDirection,
): number {
  return direction === "asc" ? result : -result;
}

function routineLifecycleSortRank(routine: RoutineResponse): number {
  const oneShotLifecycle = getOneShotLifecycle({
    enabled: routine.enabled,
    trigger: routine.trigger,
    runCount: routine.runCount,
    lastRunStatus: routine.lastRunStatus,
  });
  if (oneShotLifecycle === "completed") return 3;
  if (!routine.enabled && oneShotLifecycle !== "running") return 2;
  if (oneShotLifecycle === "scheduled") return 1;
  return 0;
}

function RoutineRowMetadata({
  routine,
  project,
}: {
  routine: ReadableOverviewRoutine | null;
  project: OverviewEntry["project"];
}) {
  const projectLabel = routineProjectLabel(project);
  const personalProject = project.id === PERSONAL_PROJECT_ID;
  const scheduleMetadata =
    routine === null
      ? null
      : formatOverviewScheduleMetadata({
          enabled: routine.enabled,
          nextRunAt: routine.nextRunAt,
          trigger: routine.trigger,
          runCount: routine.runCount,
          lastRunStatus: routine.lastRunStatus,
        });
  const errorMessage =
    routine === null ? null : routineErrorMessage(routine);
  return (
    <ResourceMeta
      items={[
        <RoutineMetadataItem
          icon="Folder"
          iconLabel={personalProject ? `Project: ${projectLabel}` : "Project"}
          title={projectLabel}
        >
          {projectLabel}
        </RoutineMetadataItem>,
        routine !== null ? (
          <RoutineMetadataItem icon="DateTime" iconLabel="Schedule">
            {formatRoutineTrigger(routine.trigger)}
          </RoutineMetadataItem>
        ) : null,
        routine !== null && scheduleMetadata !== null ? (
          <RoutineMetadataItem
            icon={scheduleMetadata.isNextRun ? "CalendarCheckOut02" : undefined}
            iconLabel={scheduleMetadata.isNextRun ? "Next run" : undefined}
          >
            {scheduleMetadata.text}
          </RoutineMetadataItem>
        ) : null,
        errorMessage !== null ? (
          <span
            data-routine-error=""
            className="text-destructive"
            title={errorMessage}
          >
            {errorMessage}
          </span>
        ) : null,
        routine === null ? "The stored configuration cannot be read." : null,
      ]}
    />
  );
}

export function OverviewRow({
  routine,
  project,
  onNavigate,
  onEnabledChange,
  onRunNow,
  onDelete,
}: {
  routine: RoutineResponse;
  project: OverviewEntry["project"];
  onNavigate: (route: RoutineDetailRoute) => void;
  onEnabledChange: (
    enabled: boolean,
    route: RoutineDetailRoute,
  ) => Promise<void>;
  onRunNow: (route: RoutineDetailRoute) => Promise<void>;
  onDelete: (route: RoutineDetailRoute, name: string) => void;
}) {
  const [togglePending, setTogglePending] = useState(false);
  const [runPending, setRunPending] = useState(false);
  const route = routeOf(routine);
  const oneShotLifecycle = getOneShotLifecycle({
    enabled: routine.enabled,
    trigger: routine.trigger,
    runCount: routine.runCount,
    lastRunStatus: routine.lastRunStatus,
  });
  const lifecycleLocked = !oneShotLifecycleAllowsToggle(oneShotLifecycle);

  return (
    <ResourceRow
      leading={<RoutineRowLeading routine={routine} />}
      title={routine.name}
      description={
        <RoutineRowMetadata routine={routine} project={project} />
      }
      muted={lifecycleLocked}
      onOpen={() => onNavigate(route)}
      actions={
        <RoutineActionsMenu
          name={routine.name}
          pending={runPending}
          onRunNow={() => {
            setRunPending(true);
            void onRunNow(route).finally(() => setRunPending(false));
          }}
          onDelete={() => onDelete(route, routine.name)}
        />
      }
      actionsVisibility="always"
      persistentActions={
        <RoutineLifecycleControl
          checked={routine.enabled && !lifecycleLocked}
          disabled={lifecycleLocked || togglePending}
          disabledReason={
            lifecycleLocked
              ? oneShotLifecycle === "expired"
                ? "Missed its run time. Edit to reschedule."
                : "Already ran. Edit to reschedule."
              : undefined
          }
          label={`${routine.enabled ? "Disable" : "Enable"} ${routine.name}`}
          onCheckedChange={(enabled) => {
            setTogglePending(true);
            void onEnabledChange(enabled, route).finally(() =>
              setTogglePending(false),
            );
          }}
        />
      }
      trailingVisual={<ResourceRowDetailChevron />}
    />
  );
}

function RoutineProblemRow({
  routine,
  project,
  onNavigate,
  onDelete,
}: {
  routine: RoutineReadProblem;
  project: OverviewEntry["project"];
  onNavigate: (
    route: RoutineDetailRoute,
    options?: RoutineDetailNavigationOptions,
  ) => void;
  onDelete: (route: RoutineDetailRoute, name: string) => void;
}) {
  const repairTarget =
    routine.problem === "missing-agent-prompt" ? routine : null;
  const problemLabel = routineProblemLabel(routine);
  const route = routeOf(routine);
  return (
    <ResourceRow
      leading={
        <Icon
          name={repairTarget !== null ? "AlertCircle" : "CircleX"}
          className={cn(
            repairTarget !== null ? "text-warning" : "text-destructive",
            COARSE_POINTER_ICON_SIZE_SHRINK_CLASS,
          )}
          aria-hidden
        />
      }
      title={routine.name}
      state={
        <span
          className={cn(
            "inline-flex shrink-0 self-center items-center whitespace-nowrap rounded-full px-2 py-0.5 text-2xs font-medium",
            repairTarget !== null
              ? "bg-warning/10 text-warning-text"
              : "bg-destructive/10 text-destructive-text",
          )}
        >
          {problemLabel}
        </span>
      }
      description={
        <RoutineRowMetadata routine={repairTarget} project={project} />
      }
      className="items-start"
      onOpen={() =>
        onNavigate(route, repairTarget === null ? undefined : { editing: true })
      }
      actions={
        <RoutineActionsMenu
          name={routine.name}
          pending={false}
          runDisabledReason={
            repairTarget !== null
              ? "Add a prompt before running this routine."
              : "The stored configuration cannot be read."
          }
          onRunNow={() => {}}
          onDelete={() => onDelete(route, routine.name)}
        />
      }
      actionsVisibility="always"
      persistentActions={
        repairTarget !== null ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onNavigate(route, { editing: true })}
          >
            Edit
          </Button>
        ) : undefined
      }
    />
  );
}

export function routineProblemLabel(
  routine: RoutineReadProblem,
): string {
  return routine.problem === "missing-agent-prompt"
    ? "Prompt required"
    : "Invalid data";
}

function routineProblemSearchText(
  routine: RoutineReadProblem,
): string {
  return routine.problem === "missing-agent-prompt"
    ? `${routineProblemLabel(routine)} needs prompt missing prompt`
    : `${routineProblemLabel(routine)} invalid stored data`;
}

function matchesRoutineReadStatusFilters(
  routine: OverviewEntry["routine"],
  statusFilters: readonly RoutineStatusFilter[],
): boolean {
  if ("problem" in routine && routine.problem === "invalid-stored-data") {
    return statusFilters.length === 0;
  }
  return matchesRoutineStatusFilters(routine, statusFilters);
}

function routineSearchValues(
  routine: OverviewEntry["routine"],
  projectName: string,
): string[] {
  const values = [routine.name, projectName];
  if ("problem" in routine) {
    values.push(routineProblemSearchText(routine));
    if (routine.problem === "invalid-stored-data") return values;
  }
  values.push(formatScheduleStatusLabel(routine));
  values.push(formatRoutineTrigger(routine.trigger));
  return values;
}

export function RoutineOverviewView({
  entries,
  error,
  onRetry,
  onOpenDetail,
  onEnabledChange,
  onRunNow,
  onDelete,
  onCreateViaChat,
  activeMode,
  onModeChange,
}: {
  entries: OverviewEntry[] | null;
  error: string | null;
  onRetry: () => void;
  onOpenDetail: (
    route: RoutineDetailRoute,
    options?: RoutineDetailNavigationOptions,
  ) => void;
  onEnabledChange: (
    enabled: boolean,
    route: RoutineDetailRoute,
  ) => Promise<void>;
  onRunNow: (route: RoutineDetailRoute) => Promise<void>;
  onDelete: (route: RoutineDetailRoute, name: string) => void;
  onCreateViaChat: (prompt?: string) => void;
  activeMode: RoutineCollectionMode;
  onModeChange: (mode: RoutineCollectionMode) => void;
}) {
  const [query, setQuery] = useState("");
  const [projectFilters, setProjectFilters] = useState<
    RoutineProjectFilter[]
  >([]);
  const [statusFilters, setStatusFilters] = useState<RoutineStatusFilter[]>(
    [],
  );
  const [sortMode, setSortMode] = useState<RoutineSortMode>("alpha");
  const [sortDirection, setSortDirection] =
    useState<RoutineSortDirection>("asc");

  const normalizedQuery = query.trim().toLowerCase();
  const projectCounts = useMemo(() => {
    const counts = new Map<RoutineProjectFilter, number>();
    for (const entry of entries ?? []) {
      const project = routineProjectFilterId(entry);
      counts.set(project, (counts.get(project) ?? 0) + 1);
    }
    return counts;
  }, [entries]);
  const projectBucketCount = projectCounts.size;
  const projectOptions = useMemo(() => {
    const options = new Map<RoutineProjectFilter, string>();
    for (const entry of entries ?? []) {
      options.set(
        routineProjectFilterId(entry),
        routineProjectLabel(entry.project),
      );
    }
    return [...options].map(([id, label]) => ({ id, label }));
  }, [entries]);
  useEffect(() => {
    setProjectFilters((current) =>
      current.filter((project) => projectCounts.has(project)),
    );
  }, [projectCounts]);
  useEffect(() => {
    if (sortMode === "project" && projectBucketCount <= 1) {
      setSortMode("alpha");
      setSortDirection("asc");
    }
  }, [projectBucketCount, sortMode]);
  const filteredEntries = useMemo(() => {
    if (entries === null) return [];
    return entries.filter((entry) => {
      const { routine, project } = entry;
      if (
        projectFilters.length > 0 &&
        !projectFilters.includes(routineProjectFilterId(entry))
      ) {
        return false;
      }
      if (!matchesRoutineReadStatusFilters(routine, statusFilters)) {
        return false;
      }
      return (
        normalizedQuery.length === 0 ||
        routineSearchValues(routine, project.name).some((value) =>
          value.toLowerCase().includes(normalizedQuery),
        )
      );
    });
  }, [entries, normalizedQuery, projectFilters, statusFilters]);
  const visibleEntries = useMemo(() => {
    return [...filteredEntries].sort((left, right) => {
      if ("problem" in left.routine && "problem" in right.routine) {
        return applyRoutineSortDirection(
          left.routine.name.localeCompare(right.routine.name),
          sortDirection,
        );
      }
      if ("problem" in left.routine) return -1;
      if ("problem" in right.routine) return 1;
      const lifecycleOrder =
        routineLifecycleSortRank(left.routine) -
        routineLifecycleSortRank(right.routine);
      if (lifecycleOrder !== 0) return lifecycleOrder;
      const base =
        sortMode === "project"
          ? routineProjectLabel(left.project).localeCompare(
              routineProjectLabel(right.project),
            ) || left.routine.name.localeCompare(right.routine.name)
          : left.routine.name.localeCompare(right.routine.name);
      return applyRoutineSortDirection(base, sortDirection);
    });
  }, [filteredEntries, sortDirection, sortMode]);
  const [installedViewport, setInstalledViewport] =
    useState<HTMLDivElement | null>(null);
  const installedPageSize = useResourceViewportPageSize(installedViewport);
  const installedPagination = useResourcePagination(visibleEntries, {
    pageSize: installedPageSize,
    resetKey: [
      normalizedQuery,
      projectFilters.join(","),
      statusFilters.join(","),
      sortMode,
      sortDirection,
    ].join("\u0000"),
  });
  const hasInstalledPagination =
    error === null &&
    entries !== null &&
    installedPagination.total > installedPagination.pageSize;
  const handleSortChange = useCallback(
    (nextSort: string) => {
      if (nextSort !== "project" && nextSort !== "alpha") return;
      if (nextSort === "project" && projectBucketCount <= 1) return;
      if (nextSort === sortMode) {
        setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
        return;
      }
      setSortMode(nextSort);
      setSortDirection("asc");
    },
    [projectBucketCount, sortMode],
  );

  let body: ReactNode;
  if (error !== null) {
    body = (
      <ResourceListState
        state="error"
        message="Couldn't load routines."
        onRetry={onRetry}
      />
    );
  } else if (entries === null) {
    body = (
      <DelayedLoading>
        <ResourceListState state="loading" message="Loading routines" />
      </DelayedLoading>
    );
  } else if (entries.length === 0) {
    body = (
      <ResourceListState state="empty" message="No routines installed." />
    );
  } else if (visibleEntries.length === 0) {
    body = (
      <ResourceListState
        state="empty"
        message={
          normalizedQuery === ""
            ? "No routines match these filters."
            : projectFilters.length > 0 || statusFilters.length > 0
              ? `No routines match "${query}" with these filters.`
              : `No routines match "${query}"`
        }
      />
    );
  } else {
    body = (
      <ResourceListPanel>
        {installedPagination.items.map((entry) => {
          const { routine, project } = entry;
          return "problem" in routine ? (
            <RoutineProblemRow
              key={routine.id}
              routine={routine}
              project={project}
              onNavigate={onOpenDetail}
              onDelete={onDelete}
            />
          ) : (
            <OverviewRow
              key={routine.id}
              routine={routine}
              project={project}
              onNavigate={onOpenDetail}
              onEnabledChange={onEnabledChange}
              onRunNow={onRunNow}
              onDelete={onDelete}
            />
          );
        })}
      </ResourceListPanel>
    );
  }

  return (
    <ResourceCollectionPage
      id="routines-collection"
      description="Manage scheduled bb work across projects and folders. Routines run recurring or one-time work without manual prompting."
      modes={[
        {
          id: "installed",
          label: "Installed",
          count: entries?.length ?? "pending",
        },
        { id: "browse", label: "Browse" },
      ]}
      activeMode={activeMode}
      onModeChange={onModeChange}
      actions={
        <ResourceCreateButton
          label="New routine"
          shortLabel="New"
          icon="Repeat"
          templates={ROUTINE_CREATE_TEMPLATES}
          onCreate={onCreateViaChat}
        />
      }
    >
      {activeMode === "browse" ? (
        <ResourceCollectionViewport contentClassName="space-y-3">
          <ResourceBrowseGrid>
            {ROUTINE_CREATE_TEMPLATES.map((template) => (
              <ResourceTemplateBrowseCard
                key={template.label}
                title={template.label}
                description={template.description}
                onUse={() => onCreateViaChat(template.prompt)}
              />
            ))}
          </ResourceBrowseGrid>
        </ResourceCollectionViewport>
      ) : (
        <ResourceCollectionViewport
          scrollId="routines-installed-results"
          viewportRef={setInstalledViewport}
          toolbar={
            <ResourceToolbar
              searchValue={query}
              searchPlaceholder="Search routines"
              onSearchChange={setQuery}
              controls={
                <>
                  <ResourceFilterMenu
                    compact
                    groups={[
                      {
                        id: "projects",
                        label: "Projects",
                        options: projectOptions,
                        selectedValues: projectFilters,
                        onChange: (values) =>
                          setProjectFilters(
                            values.filter(isRoutineProjectFilter),
                          ),
                      },
                      {
                        id: "status",
                        label: "Status",
                        options: ROUTINE_STATUS_FILTER_OPTIONS,
                        selectedValues: statusFilters,
                        onChange: (values) =>
                          setStatusFilters(
                            values.filter(isRoutineStatusFilter),
                          ),
                      },
                    ]}
                  />
                  <ResourceSortMenu
                    value={sortMode}
                    direction={sortDirection}
                    compact
                    options={[
                      {
                        id: "project",
                        label: "Project",
                        disabled: projectBucketCount <= 1,
                      },
                      { id: "alpha", label: "Routine name" },
                    ]}
                    onChange={handleSortChange}
                  />
                </>
              }
            />
          }
          footer={
            hasInstalledPagination ? (
              <ResourcePagination
                page={installedPagination.page}
                pageSize={installedPagination.pageSize}
                total={installedPagination.total}
                visibleCount={installedPagination.visibleCount}
                onPageChange={installedPagination.setPage}
                scrollTargetId="routines-installed-results"
              />
            ) : undefined
          }
        >
          {body}
        </ResourceCollectionViewport>
      )}
    </ResourceCollectionPage>
  );
}
