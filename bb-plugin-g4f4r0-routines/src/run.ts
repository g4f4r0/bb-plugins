import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  closeRoutineRun,
  disableRoutinesForTargetThread,
  getRoutine,
  listRunningRoutineRuns,
  listRunningRoutineRunsByThread,
  markRoutineThread,
  setRoutineEnabled,
  setRoutineRunThread,
  type RoutineRow,
  type RoutineRunRow,
  type Db,
} from "./data.js";
import { publishRoutineChange } from "./realtime.js";
import type { RoutineExecution } from "./rpc-types.js";

type RunFailureHandler = (error: unknown) => void;
type AgentThreadsSdk = {
  get(
    args: Parameters<BbPluginApi["sdk"]["threads"]["get"]>[0],
  ): Promise<unknown>;
  send(
    args: Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0],
  ): Promise<unknown>;
  spawn(
    args: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0],
  ): Promise<unknown>;
};
export type AgentRunApi = Pick<BbPluginApi, "realtime" | "log"> & {
  sdk: { threads: AgentThreadsSdk };
};

const sdkThreadSchema = z
  .object({
    id: z.string(),
    archivedAt: z.number().nullable(),
    deletedAt: z.number().nullable(),
    status: z.enum([
      "pending",
      "idle",
      "active",
      "starting",
      "stopping",
      "error",
    ]),
  })
  .passthrough();
type SdkThread = z.infer<typeof sdkThreadSchema>;

const projectGoneErrorSchema = z
  .object({
    status: z.literal(404),
    code: z.enum(["project_not_found", "project_unavailable"]),
  })
  .passthrough();

const threadGoneErrorSchema = z
  .object({ status: z.literal(404) })
  .passthrough();

function isThreadGoneError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return threadGoneErrorSchema.safeParse(error).success;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProjectGoneError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return projectGoneErrorSchema.safeParse(error).success;
}

function renderRoutineDueMessage(args: {
  routineId: string;
  prompt: string;
}): string {
  return `[bb routine due:${args.routineId}]\n\n${args.prompt}`;
}

function unusableThreadReason(thread: SdkThread): string | null {
  if (thread.deletedAt !== null) return "was deleted";
  if (thread.archivedAt !== null) return "was archived";
  switch (thread.status) {
    case "idle":
    case "active":
      return null;
    case "error":
      return "is in an error state";
    case "pending":
    case "starting":
    case "stopping":
      return `is ${thread.status}`;
  }
}

interface AgentRunArgs {
  routine: RoutineRow;
  run: RoutineRunRow;
  execution: RoutineExecution;
  onFailure: RunFailureHandler;
}

export async function executeAgentRun(
  bb: AgentRunApi,
  db: Db,
  args: AgentRunArgs,
): Promise<void> {
  try {
    if (args.routine.targetThreadId !== null) {
      await reuseTargetThreadForRun(bb, db, {
        ...args,
        targetThreadId: args.routine.targetThreadId,
      });
      return;
    }
    const thread = sdkThreadSchema.parse(
      await bb.sdk.threads.spawn({
        projectId: args.routine.projectId,
        environment: args.execution.environment,
        prompt: renderRoutineDueMessage({
          routineId: args.routine.id,
          prompt: args.execution.prompt,
        }),
        title: args.routine.name,
        providerId: args.execution.providerId,
        model: args.execution.model,
        reasoningLevel: args.execution.reasoningLevel,
        ...(args.execution.serviceTier === undefined
          ? {}
          : { serviceTier: args.execution.serviceTier }),
        permissionMode: args.execution.permissionMode,
      }),
    );
    setRoutineRunThread(db, { runId: args.run.id, threadId: thread.id });
    markRoutineThread(db, {
      routineId: args.routine.id,
      runId: args.run.id,
      threadId: thread.id,
      now: Date.now(),
    });
  } catch (error) {
    settleDispatchFailure(bb, db, args, error);
  } finally {
    publishRoutineChange(bb, args.routine.projectId, [
      "routines-changed",
      "routine-runs-changed",
    ]);
  }
}

function settleDispatchFailure(
  bb: Pick<BbPluginApi, "log">,
  db: Db,
  args: AgentRunArgs,
  error: unknown,
): void {
  const message = errorMessage(error);
  if (isProjectGoneError(error)) {
    setRoutineEnabled(db, {
      projectId: args.routine.projectId,
      routineId: args.routine.id,
      enabled: false,
      nextRunAt: null,
      lastError: message,
    });
    closeRoutineRun(db, {
      runId: args.run.id,
      status: "failed",
      error: message,
      now: Date.now(),
    });
  } else {
    args.onFailure(error);
  }
  bb.log.error(
    `Failed to dispatch routine ${args.routine.id}: ${message}`,
  );
}

async function reuseTargetThreadForRun(
  bb: AgentRunApi,
  db: Db,
  args: AgentRunArgs & { targetThreadId: string },
): Promise<void> {
  let thread: SdkThread;
  try {
    thread = sdkThreadSchema.parse(
      await bb.sdk.threads.get({ threadId: args.targetThreadId }),
    );
  } catch (error) {
    if (!isThreadGoneError(error)) throw error;
    closeRunForUnusableTargetThread(bb, db, {
      ...args,
      reason: "no longer exists",
    });
    return;
  }

  const unusableReason = unusableThreadReason(thread);
  if (unusableReason !== null) {
    closeRunForUnusableTargetThread(bb, db, {
      ...args,
      reason: unusableReason,
    });
    return;
  }

  setRoutineRunThread(db, {
    runId: args.run.id,
    threadId: args.targetThreadId,
  });
  markRoutineThread(db, {
    routineId: args.routine.id,
    runId: args.run.id,
    threadId: args.targetThreadId,
    now: Date.now(),
  });
  await bb.sdk.threads.send({
    threadId: args.targetThreadId,
    mode: "steer-if-active",
    input: [
      {
        type: "text",
        text: renderRoutineDueMessage({
          routineId: args.routine.id,
          prompt: args.execution.prompt,
        }),
        mentions: [],
      },
    ],
    permissionMode: args.execution.permissionMode,
  });
}

function closeRunForUnusableTargetThread(
  bb: Pick<BbPluginApi, "log">,
  db: Db,
  args: AgentRunArgs & { targetThreadId: string; reason: string },
): void {
  const now = Date.now();
  const error = `Target thread ${args.targetThreadId} ${args.reason}`;
  disableRoutinesForTargetThread(db, {
    threadId: args.targetThreadId,
    error,
    now,
  });
  closeRoutineRun(db, {
    runId: args.run.id,
    status: "failed",
    error,
    now,
  });
  bb.log.error(`Routine ${args.routine.id} paused: ${error}`);
}

export function closeRoutineRunForSettledThread(
  bb: Pick<BbPluginApi, "realtime">,
  db: Db,
  args: { threadId: string; status: "idle" | "failed"; error?: string | null },
): void {
  const runs = listRunningRoutineRunsByThread(db, args.threadId);
  const now = Date.now();
  const changedProjects = new Set<string>();
  for (const run of runs) {
    const closed = closeRoutineRun(db, {
      runId: run.id,
      status: args.status === "idle" ? "succeeded" : "failed",
      error: args.status === "idle" ? null : (args.error ?? "Turn failed"),
      threadId: args.threadId,
      now,
    });
    if (!closed) continue;
    const routine = getRoutine(db, closed.routineId);
    if (routine) changedProjects.add(routine.projectId);
  }
  for (const projectId of changedProjects) {
    publishRoutineChange(bb, projectId, [
      "routines-changed",
      "routine-runs-changed",
    ]);
  }
}

type ReconcileOutcome =
  | { status: "succeeded" }
  | { status: "failed"; error: string }
  | { status: "skipped"; skipReason: string };

export async function reconcileRunningRoutineRuns(
  bb: AgentRunApi,
  db: Db,
): Promise<void> {
  const changedProjects = new Set<string>();
  for (const run of listRunningRoutineRuns(db)) {
    const outcome = await reconcileOutcome(bb, run);
    if (outcome === null) continue;
    const closed = closeRoutineRun(db, {
      runId: run.id,
      ...outcome,
      now: Date.now(),
    });
    if (!closed) continue;
    const routine = getRoutine(db, closed.routineId);
    if (routine) changedProjects.add(routine.projectId);
    bb.log.info(
      `Routine run ${run.id} settled as ${outcome.status} on startup: ${
        outcome.status === "succeeded"
          ? "its thread is idle"
          : outcome.status === "failed"
            ? outcome.error
            : outcome.skipReason
      }`,
    );
  }
  for (const projectId of changedProjects) {
    publishRoutineChange(bb, projectId, [
      "routines-changed",
      "routine-runs-changed",
    ]);
  }
}

async function reconcileOutcome(
  bb: AgentRunApi,
  run: RoutineRunRow,
): Promise<ReconcileOutcome | null> {
  if (run.threadId === null) {
    return {
      status: "skipped",
      skipReason:
        "interrupted: the server restarted before a thread was attached",
    };
  }
  let thread: SdkThread;
  try {
    thread = sdkThreadSchema.parse(
      await bb.sdk.threads.get({ threadId: run.threadId }),
    );
  } catch (error) {
    if (isThreadGoneError(error)) {
      return {
        status: "skipped",
        skipReason: `interrupted: thread ${run.threadId} no longer exists`,
      };
    }
    bb.log.warn(
      `Could not check thread ${run.threadId} for running routine run ${run.id}; leaving it running: ${errorMessage(error)}`,
    );
    return null;
  }
  if (thread.deletedAt !== null || thread.archivedAt !== null) {
    return {
      status: "skipped",
      skipReason: `interrupted: thread ${run.threadId} was ${
        thread.deletedAt !== null ? "deleted" : "archived"
      }`,
    };
  }
  switch (thread.status) {
    case "idle":
      return { status: "succeeded" };
    case "error":
      return {
        status: "failed",
        error: "Turn failed while the routines plugin was not running",
      };
    case "pending":
    case "starting":
    case "active":
    case "stopping":
      return null;
  }
}

export function disableRoutinesForDeletedThreadEvent(
  bb: Pick<BbPluginApi, "realtime">,
  db: Db,
  threadId: string,
): void {
  const disabled = disableRoutinesForTargetThread(db, {
    threadId,
    error: `Target thread ${threadId} was deleted`,
    now: Date.now(),
  });
  for (const routine of disabled) {
    publishRoutineChange(bb, routine.projectId, "routines-changed");
  }
}
