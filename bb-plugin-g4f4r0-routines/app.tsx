import { QueryClient, useQuery } from "@tanstack/react-query";
import { composerCustomization, CREATE_ROUTINE_PROMPT } from "./composer";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  definePluginApp,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_THREAD_INFO_SECTION_GROUPS,
  useBbNavigate,
  useRealtime,
  useRpc,
  type ExperimentalThreadInfoProps,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import type { routineRpcContract } from "./src/rpc.js";
import { toast } from "sonner";
import type {
  RoutineDetailReadResult,
  RoutineDetailResponse,
  RoutineResponse,
  AgentExecutionUpdate,
  RoutineReadResult,
  RoutineRunListResponse,
  RoutineRunResponse,
  RoutinesOverviewResponse,
} from "./src/rpc-types";
import type {
  RoutineWebhookDelivery,
  RoutineWebhookDeliveryListResponse,
} from "./src/rpc-types";
import { RoutineDetailView, routineIconName } from "./detail-view";
import type { RoutineDeliveriesViewState } from "./webhook-view";
import {
  RoutineOverviewView,
  routineProblemLabel,
  routineProjectLabel,
  type RoutineCollectionMode,
} from "./overview-view";
import {
  formatScheduleStatusLabel,
  PERSONAL_PROJECT_ID,
} from "./lib/format-schedule";
import { Icon } from "@/components/ui/icon";
import { buildRoutineEditThreadPrompt } from "./lib/edit-prompt";
import { Button } from "@/components/ui/button";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ResourceListState } from "@/components/ui/resource-list";
import { cn } from "@/lib/utils";

const PANEL_PATH = "routines";
type OverviewEntry = RoutinesOverviewResponse["routines"][number];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface DetailRoute {
  projectId: string;
  routineId: string;
}

interface DeleteTarget {
  route: DetailRoute;
  name: string;
}

interface ParsedDetailRoute {
  route: DetailRoute;
  editing: boolean;
}

function parseSubPath(subPath: string): ParsedDetailRoute | null {
  const parts = subPath.split("/").filter((p) => p.length > 0);
  if (parts.length === 2 || (parts.length === 3 && parts[2] === "edit")) {
    return {
      route: { projectId: parts[0], routineId: parts[1] },
      editing: parts[2] === "edit",
    };
  }
  return null;
}

interface RoutineSignal {
  projectId: string;
  kind: "routines-changed" | "routine-runs-changed" | "routine-deliveries-changed";
}

function asSignal(payload: unknown): RoutineSignal | null {
  if (payload === null || typeof payload !== "object") return null;
  const record = payload as { projectId?: unknown; kind?: unknown };
  if (
    typeof record.projectId !== "string" ||
    (record.kind !== "routines-changed" &&
      record.kind !== "routine-runs-changed" &&
      record.kind !== "routine-deliveries-changed")
  ) {
    return null;
  }
  return { projectId: record.projectId, kind: record.kind };
}

function useOverview(): {
  entries: OverviewEntry[] | null;
  error: string | null;
  refetch: () => void;
} {
  const rpc = useRpc<typeof routineRpcContract>();
  const [state, setState] = useState<{
    entries: OverviewEntry[] | null;
    error: string | null;
  }>({ entries: null, error: null });
  const refetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestInFlightRef = useRef(false);
  const trailingRefetchRef = useRef(false);

  const runRefetch = useCallback(
    function requestOverview(showLoading: boolean) {
      if (requestInFlightRef.current) {
        trailingRefetchRef.current = true;
        return;
      }
      requestInFlightRef.current = true;
      if (showLoading) {
        setState({ entries: null, error: null });
      }
      rpc
        .call("routines_overview")
        .then(
          (result) => {
            const data = result as RoutinesOverviewResponse;
            setState({ entries: data.routines, error: null });
          },
          (error: unknown) =>
            setState((current) =>
              !showLoading && current.entries !== null
                ? current
                : { entries: null, error: errorText(error) },
            ),
        )
        .finally(() => {
          requestInFlightRef.current = false;
          if (trailingRefetchRef.current) {
            trailingRefetchRef.current = false;
            requestOverview(false);
          }
        });
    },
    [rpc],
  );
  const refetch = useCallback(() => runRefetch(true), [runRefetch]);

  useEffect(() => {
    refetch();
  }, [refetch]);
  useEffect(
    () => () => {
      if (refetchTimerRef.current !== null) {
        clearTimeout(refetchTimerRef.current);
      }
    },
    [],
  );
  const scheduleRefetch = useCallback(() => {
    if (requestInFlightRef.current) {
      trailingRefetchRef.current = true;
      return;
    }
    if (refetchTimerRef.current !== null) return;
    refetchTimerRef.current = setTimeout(() => {
      refetchTimerRef.current = null;
      runRefetch(false);
    }, 75);
  }, [runRefetch]);
  useRealtime("routines", (payload) => {
    if (asSignal(payload) !== null) scheduleRefetch();
  });
  return { ...state, refetch };
}

const routineQueryClient = new QueryClient();

function useRoutine(route: DetailRoute | null): {
  routine: RoutineDetailReadResult | null;
  error: string | null;
  refetch: () => void;
} {
  const rpc = useRpc<typeof routineRpcContract>();
  const queryKey = [
    "routine",
    route?.projectId ?? null,
    route?.routineId ?? null,
  ];
  const query = useQuery(
    {
      queryKey,
      queryFn: () => {
        if (!route) throw new Error("Routine route required");
        return rpc.call("routines_get", route);
      },
      enabled: route !== null,
      staleTime: 30_000,
      retry: false,
    },
    routineQueryClient,
  );
  useRealtime("routines", (payload) => {
    const signal = asSignal(payload);
    if (route && signal?.projectId === route.projectId) {
      void routineQueryClient.invalidateQueries(
        { queryKey },
        { cancelRefetch: false },
      );
    }
  });
  return {
    routine: query.data ?? null,
    error: query.error ? errorText(query.error) : null,
    refetch: () => {
      void query.refetch();
    },
  };
}

const THREAD_INFO_ROUTINE_LIMIT = 3;

function useTargetThreadRoutines(
  threadId: string,
): readonly RoutineReadResult[] {
  const rpc = useRpc<typeof routineRpcContract>();
  const queryKey = ["routines-targeting-thread", threadId];
  const query = useQuery(
    {
      queryKey,
      queryFn: () => rpc.call("routines_list", { targetThreadId: threadId }),
      staleTime: 30_000,
      retry: false,
    },
    routineQueryClient,
  );
  useRealtime("routines", (payload) => {
    if (asSignal(payload)?.kind === "routines-changed") {
      void routineQueryClient.invalidateQueries(
        { queryKey },
        { cancelRefetch: false },
      );
    }
  });
  return query.data ?? [];
}

function RoutineThreadInfoRow({
  routine,
}: {
  routine: RoutineReadResult;
}) {
  const navigate = useBbNavigate();
  const problem = "problem" in routine;
  const repairable = problem && routine.problem === "missing-agent-prompt";
  const status = problem
    ? routineProblemLabel(routine)
    : formatScheduleStatusLabel(routine);
  return (
    <InfoListRow
      leading={
        <Icon
          name={
            problem
              ? repairable
                ? "AlertCircle"
                : "CircleX"
              : routineIconName(routine)
          }
          className="size-3 text-subtle-foreground"
          aria-hidden
        />
      }
      name={routine.name}
      title={routine.name}
      trailing={
        <span className="shrink-0 text-2xs text-subtle-foreground tabular-nums">
          {status}
        </span>
      }
      onSelect={() =>
        navigate.toPluginPanel(PANEL_PATH, {
          subPath: `${routine.projectId}/${routine.id}${
            repairable ? "/edit" : ""
          }`,
        })
      }
    />
  );
}

function RoutinesThreadInfoSection({
  threadId,
}: ExperimentalThreadInfoProps) {
  const routines = useTargetThreadRoutines(threadId);
  if (routines.length === 0) return null;
  return (
    <InfoSection label="Routines" count={routines.length}>
      <InfoList
        items={routines}
        getKey={(routine) => routine.id}
        limit={THREAD_INFO_ROUTINE_LIMIT}
        renderItem={(routine) => (
          <RoutineThreadInfoRow routine={routine} />
        )}
      />
    </InfoSection>
  );
}

function useRoutinesPageTitle({ subPath }: PluginNavPanelProps) {
  const parsed = parseSubPath(subPath);
  const { routine } = useRoutine(parsed?.route ?? null);
  return parsed
    ? {
        breadcrumbs: [
          { label: "Installed", to: "/plugins/g4f4r0-routines/routines" },
          { label: routine?.name ?? parsed.route.routineId },
        ],
      }
    : { title: subPath === "browse" ? "Browse" : "Installed" };
}

interface RunsState {
  runs: RoutineRunResponse[];
  nextCursor: string | null;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
}

function useRuns(
  route: DetailRoute,
): RunsState & { loadMore: () => void; retry: () => void } {
  const rpc = useRpc<typeof routineRpcContract>();
  const { projectId, routineId } = route;
  const [state, setState] = useState<RunsState>({
    runs: [],
    nextCursor: null,
    loading: true,
    loadingMore: false,
    error: null,
  });
  const requestRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);

  const loadFirstPage = useCallback(() => {
    const requestId = ++requestRef.current;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    rpc.call("routines_runs", { projectId, routineId }).then(
      (result) => {
        if (requestRef.current !== requestId) return;
        const page = result as RoutineRunListResponse;
        setState({
          runs: page.runs,
          nextCursor: page.nextCursor,
          loading: false,
          loadingMore: false,
          error: null,
        });
      },
      (error: unknown) => {
        if (requestRef.current !== requestId) return;
        setState({
          runs: [],
          nextCursor: null,
          loading: false,
          loadingMore: false,
          error: errorText(error),
        });
      },
    );
  }, [rpc, projectId, routineId]);

  const loadMore = useCallback(() => {
    if (
      state.nextCursor === null ||
      state.loadingMore ||
      loadMoreInFlightRef.current
    ) {
      return;
    }
    const cursor = state.nextCursor;
    const requestId = requestRef.current;
    loadMoreInFlightRef.current = true;
    setState((prev) => ({ ...prev, loadingMore: true }));
    rpc
      .call("routines_runs", { projectId, routineId, cursor })
      .then(
        (result) => {
          if (requestRef.current !== requestId) return;
          const page = result as RoutineRunListResponse;
          setState((current) => ({
            ...current,
            runs: [...current.runs, ...page.runs],
            nextCursor: page.nextCursor,
            loadingMore: false,
          }));
        },
        (error: unknown) => {
          if (requestRef.current !== requestId) return;
          toast.error(errorText(error));
          setState((current) => ({ ...current, loadingMore: false }));
        },
      )
      .finally(() => {
        loadMoreInFlightRef.current = false;
      });
  }, [rpc, projectId, routineId, state.nextCursor, state.loadingMore]);

  useEffect(() => {
    loadFirstPage();
  }, [loadFirstPage]);
  useRealtime("routines", (payload) => {
    const signal = asSignal(payload);
    if (
      signal !== null &&
      signal.kind === "routine-runs-changed" &&
      signal.projectId === projectId
    ) {
      loadFirstPage();
    }
  });
  return { ...state, loadMore, retry: loadFirstPage };
}

function useDeliveries(
  route: DetailRoute,
  enabled: boolean,
): RoutineDeliveriesViewState {
  const rpc = useRpc<typeof routineRpcContract>();
  const { projectId, routineId } = route;
  const [state, setState] = useState<{
    deliveries: readonly RoutineWebhookDelivery[];
    loading: boolean;
    error: string | null;
  }>({ deliveries: [], loading: true, error: null });
  const requestRef = useRef(0);
  const load = useCallback(() => {
    if (!enabled) return;
    const requestId = ++requestRef.current;
    setState((prev) => ({ ...prev, loading: true, error: null }));
    rpc.call("routines_webhook_deliveries", { projectId, routineId }).then(
      (result) => {
        if (requestRef.current !== requestId) return;
        setState({
          deliveries: (result as RoutineWebhookDeliveryListResponse).deliveries,
          loading: false,
          error: null,
        });
      },
      (error: unknown) => {
        if (requestRef.current !== requestId) return;
        setState({ deliveries: [], loading: false, error: errorText(error) });
      },
    );
  }, [rpc, projectId, routineId, enabled]);
  useEffect(() => {
    load();
  }, [load]);
  useRealtime("routines", (payload) => {
    const signal = asSignal(payload);
    if (
      signal !== null &&
      signal.projectId === projectId &&
      (signal.kind === "routine-deliveries-changed" ||
        signal.kind === "routine-runs-changed")
    ) {
      load();
    }
  });
  return { ...state, retry: load };
}

async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success("Copied");
  } catch {
    toast.error("Copy failed; select the text and copy it instead");
  }
}

function useMutations() {
  const rpc = useRpc<typeof routineRpcContract>();
  type MutationMethod =
    | "routines_pause"
    | "routines_resume"
    | "routines_run"
    | "routines_delete";
  const call = useCallback(
    (method: MutationMethod, route: DetailRoute) => rpc.call(method, route),
    [rpc],
  );
  return {
    pause: (route: DetailRoute) => call("routines_pause", route),
    resume: (route: DetailRoute) => call("routines_resume", route),
    run: (route: DetailRoute) => call("routines_run", route),
    delete: (route: DetailRoute) => call("routines_delete", route),
    update: (route: DetailRoute, agent: AgentExecutionUpdate) =>
      rpc.call("routines_update", { ...route, agent }),
  };
}

function DeleteRoutineDialog({
  open,
  onOpenChange,
  name,
  pending,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        {open ? (
          <>
            <DialogHeader>
              <DialogTitle>Delete routine?</DialogTitle>
              <DialogDescription>
                &ldquo;{name}&rdquo; and its run history will be permanently
                removed.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={onCancel}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={pending}
                onClick={onConfirm}
              >
                Delete
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function OverviewView({
  onOpenDetail,
  activeMode,
  onModeChange,
}: {
  onOpenDetail: (route: DetailRoute, options?: { editing?: boolean }) => void;
  activeMode: RoutineCollectionMode;
  onModeChange: (mode: RoutineCollectionMode) => void;
}) {
  const navigate = useBbNavigate();
  const { entries, error, refetch } = useOverview();
  const mutations = useMutations();
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);

  const changeEnabled = useCallback(
    async (enabled: boolean, route: DetailRoute) => {
      const method = enabled ? "resume" : "pause";
      try {
        await mutations[method](route);
      } catch (rpcError: unknown) {
        toast.error(`Failed to ${method} routine: ${errorText(rpcError)}`);
      }
    },
    [mutations],
  );

  const runNow = useCallback(
    async (route: DetailRoute) => {
      try {
        await mutations.run(route);
        toast.success("Run started");
      } catch (rpcError: unknown) {
        toast.error(`Failed to run routine: ${errorText(rpcError)}`);
      }
    },
    [mutations],
  );

  const requestDelete = useCallback((route: DetailRoute, name: string) => {
    setDeleteTarget({ route, name });
  }, []);

  const closeDelete = useCallback(() => {
    if (!deleting) setDeleteTarget(null);
  }, [deleting]);

  const confirmDelete = useCallback(() => {
    if (deleteTarget === null) return;
    setDeleting(true);
    mutations
      .delete(deleteTarget.route)
      .then(
        () => {
          toast.success("Routine deleted");
          setDeleteTarget(null);
          refetch();
        },
        (rpcError: unknown) =>
          toast.error(`Failed to delete routine: ${errorText(rpcError)}`),
      )
      .finally(() => setDeleting(false));
  }, [deleteTarget, mutations, refetch]);

  const createViaChat = useCallback(
    (prompt?: string) => {
      navigate.toCompose({
        focusPrompt: true,
        initialPrompt: prompt ?? CREATE_ROUTINE_PROMPT,
      });
    },
    [navigate],
  );

  return (
    <>
      <RoutineOverviewView
        entries={entries}
        error={error}
        onRetry={refetch}
        onOpenDetail={onOpenDetail}
        onEnabledChange={changeEnabled}
        onRunNow={runNow}
        onDelete={requestDelete}
        onCreateViaChat={createViaChat}
        activeMode={activeMode}
        onModeChange={onModeChange}
      />
      <DeleteRoutineDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) closeDelete();
        }}
        name={deleteTarget?.name ?? ""}
        pending={deleting}
        onConfirm={confirmDelete}
        onCancel={closeDelete}
      />
    </>
  );
}

function DetailView({
  route,
  initialEditing,
  onBack,
}: {
  route: DetailRoute;
  initialEditing: boolean;
  onBack: () => void;
}) {
  const navigate = useBbNavigate();
  const { routine, error, refetch } = useRoutine(route);
  const [editingRequested, setEditingRequested] = useState(initialEditing);
  const overviewState = useOverview();
  const runsState = useRuns(route);
  const isWebhook =
    routine !== null &&
    "trigger" in routine &&
    routine.trigger.triggerType === "webhook";
  const deliveriesState = useDeliveries(route, isWebhook);
  const rotateRpc = useRpc<typeof routineRpcContract>();
  const mutations = useMutations();
  const [actionPending, setActionPending] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const openThread = useCallback(
    (threadId: string) => navigate.toThread(threadId),
    [navigate],
  );

  const editViaThread = useCallback(
    (target: RoutineResponse) => {
      navigate.toCompose({
        focusPrompt: true,
        initialPrompt: buildRoutineEditThreadPrompt({
          name: target.name,
          projectId: route.projectId,
          routineId: route.routineId,
        }),
      });
    },
    [navigate, route],
  );

  const runAction = useCallback(
    (method: "pause" | "resume" | "run") => {
      setActionPending(true);
      mutations[method](route)
        .then(
          () => {
            if (method === "run") toast.success("Run started");
          },
          (rpcError: unknown) =>
            toast.error(
              `Failed to ${method} routine: ${errorText(rpcError)}`,
            ),
        )
        .finally(() => setActionPending(false));
    },
    [mutations, route],
  );

  const openEdit = useCallback(() => {
    if (routine === null || "problem" in routine) return;
    if (routine.execution.mode === "agent") {
      setEditingRequested(true);
      return;
    }
    editViaThread(routine);
  }, [routine, editViaThread]);

  const updateAgent = useCallback(
    async (agent: AgentExecutionUpdate) => {
      setActionPending(true);
      try {
        await mutations.update(route, agent);
        toast.success("Routine updated");
        setEditingRequested(false);
        refetch();
      } catch (rpcError: unknown) {
        toast.error(`Failed to update routine: ${errorText(rpcError)}`);
        throw rpcError;
      } finally {
        setActionPending(false);
      }
    },
    [mutations, refetch, route],
  );

  const confirmDelete = useCallback(() => {
    setDeleting(true);
    mutations
      .delete(route)
      .then(
        () => {
          toast.success("Routine deleted");
          setDeleteOpen(false);
          onBack();
        },
        (rpcError: unknown) =>
          toast.error(`Failed to delete routine: ${errorText(rpcError)}`),
      )
      .finally(() => setDeleting(false));
  }, [mutations, route, onBack]);

  if (error !== null) {
    return (
      <ResourceListState
        state="error"
        message={`Couldn't load routine: ${error}`}
        layout="detail"
        onRetry={refetch}
      />
    );
  }

  if (routine === null) {
    return (
      <DelayedLoading>
        <ResourceListState
          state="loading"
          message="Loading routine"
          layout="detail"
        />
      </DelayedLoading>
    );
  }

  const deleteDialog = (
    <DeleteRoutineDialog
      open={deleteOpen}
      onOpenChange={setDeleteOpen}
      name={routine.name}
      pending={deleting}
      onConfirm={confirmDelete}
      onCancel={() => setDeleteOpen(false)}
    />
  );

  if ("problem" in routine && routine.problem === "invalid-stored-data") {
    return (
      <>
        <div className="mx-auto w-full max-w-3xl space-y-3">
          <ResourceListState
            state="error"
            message="The stored routine configuration cannot be read."
            layout="detail"
            onRetry={refetch}
          />
          <div className="flex justify-center">
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={deleting}
              onClick={() => setDeleteOpen(true)}
            >
              Delete routine
            </Button>
          </div>
        </div>
        {deleteDialog}
      </>
    );
  }

  const requiresPrompt =
    routine.execution.mode === "agent" && routine.execution.prompt === "";
  const readableRoutine: RoutineDetailResponse = routine;

  const overviewEntry = overviewState.entries?.find(
    (entry) =>
      entry.routine.projectId === route.projectId &&
      entry.routine.id === route.routineId,
  );
  const projectLabel =
    overviewEntry !== undefined
      ? routineProjectLabel(overviewEntry.project)
      : route.projectId === PERSONAL_PROJECT_ID
        ? "Personal"
        : route.projectId;

  return (
    <RoutineDetailView
      routine={readableRoutine}
      projectLabel={projectLabel}
      runsState={runsState}
      actionPending={actionPending}
      editing={requiresPrompt || editingRequested}
      onToggle={(checked) => runAction(checked ? "resume" : "pause")}
      onEdit={openEdit}
      onCancelEdit={requiresPrompt ? onBack : () => setEditingRequested(false)}
      onUpdateAgent={updateAgent}
      onRunNow={() => runAction("run")}
      onDelete={() => setDeleteOpen(true)}
      onOpenThread={openThread}
      deliveriesState={deliveriesState}
      onCopyText={(text) => void copyToClipboard(text)}
      onCopyWebhookSecret={() => {
        rotateRpc.call("routines_reveal_webhook_secret", route).then(
          (result) => void copyToClipboard(result.secret),
          (rpcError: unknown) =>
            toast.error(`Failed to read secret: ${errorText(rpcError)}`),
        );
      }}
      onRotateWebhookSecret={() => {
        setActionPending(true);
        rotateRpc
          .call("routines_rotate_webhook_secret", route)
          .then(
            async (rotated) => {
              const secret = rotated.webhook?.secret;
              if (secret !== undefined) await copyToClipboard(secret);
              toast.success(
                "Secret rotated and copied. Paste it into the sender; the old secret no longer works",
              );
              refetch();
            },
            (rpcError: unknown) =>
              toast.error(`Failed to rotate secret: ${errorText(rpcError)}`),
          )
          .finally(() => setActionPending(false));
      }}
      footer={deleteDialog}
    />
  );
}

function RoutinesPageFrame({
  fill,
  children,
}: {
  fill: boolean;
  children: ReactNode;
}) {
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div
        className={cn(
          "mx-auto box-border min-h-full w-full max-w-5xl px-4 pb-4 pt-3 md:px-5 md:pt-4",
          fill && "h-full",
        )}
      >
        {children}
      </div>
    </div>
  );
}

function RoutinesPanel({ subPath }: PluginNavPanelProps) {
  const navigate = useBbNavigate();
  const parsedRoute = useMemo(() => parseSubPath(subPath), [subPath]);
  const collectionMode: RoutineCollectionMode =
    subPath === "browse" ? "browse" : "installed";
  const openDetail = useCallback(
    (next: DetailRoute, options?: { editing?: boolean }) => {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: `${next.projectId}/${next.routineId}${
          options?.editing ? "/edit" : ""
        }`,
      });
    },
    [navigate],
  );
  const backToList = useCallback(() => {
    navigate.toPluginPanel(PANEL_PATH, { subPath: "" });
  }, [navigate]);
  const changeCollectionMode = useCallback(
    (mode: RoutineCollectionMode) => {
      navigate.toPluginPanel(PANEL_PATH, {
        subPath: mode === "browse" ? "browse" : "",
      });
    },
    [navigate],
  );
  if (parsedRoute !== null) {
    return (
      <RoutinesPageFrame fill={false}>
        <DetailView
          route={parsedRoute.route}
          initialEditing={parsedRoute.editing}
          onBack={backToList}
        />
      </RoutinesPageFrame>
    );
  }
  return (
    <RoutinesPageFrame fill>
      <OverviewView
        onOpenDetail={openDetail}
        activeMode={collectionMode}
        onModeChange={changeCollectionMode}
      />
    </RoutinesPageFrame>
  );
}

export default definePluginApp((app) => {
  app.composer.customize(composerCustomization);
  app.slots.navPanel({
    id: "routines",
    title: "Routines",
    icon: "Repeat",
    path: PANEL_PATH,
    component: RoutinesPanel,
    experimental_usePageTitle: useRoutinesPageTitle,
  });
  app.slots.experimental_threadInfoSection({
    id: "routines",
    group: experimental_THREAD_INFO_SECTION_GROUPS.related,
    order: 0,
    component: RoutinesThreadInfoSection,
  });
});
