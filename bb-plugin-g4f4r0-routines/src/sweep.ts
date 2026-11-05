import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  claimRoutineScheduledRun,
  closeRoutineRun,
  listDueRoutines,
  parseRoutineExecution,
  parseRoutineTrigger,
  type RoutineRow,
  type RoutineRunRow,
  type Db,
} from "./data.js";
import { publishRoutineChange } from "./realtime.js";
import { computeNextScheduledTime } from "./schedule-helpers.js";
import { errorMessage, executeAgentRun, type AgentRunApi } from "./run.js";

const DUE_ROUTINE_BATCH_SIZE = 100;
export const SWEEP_INTERVAL_MS = 10_000;

const hostListSchema = z.array(
  z.object({ status: z.enum(["connected", "disconnected"]) }).passthrough(),
);
type SweepApi = AgentRunApi & {
  sdk: { hosts: { list(): Promise<unknown> } };
};

function buildScheduleFailureHandler(
  db: Db,
  args: {
    run: RoutineRunRow;
  },
): (error: unknown) => void {
  return (error) => {
    closeRoutineRun(db, {
      runId: args.run.id,
      status: "failed",
      error: errorMessage(error),
      now: Date.now(),
    });
  };
}

async function processDueRoutine(
  bb: SweepApi,
  db: Db,
  args: {
    routine: RoutineRow;
    now: number;
    agentHostsAvailable: boolean;
  },
): Promise<void> {
  if (args.routine.nextRunAt === null) return;
  const expectedNextRunAt = args.routine.nextRunAt;
  let newNextRunAt: number | null;
  let execution;
  try {
    const trigger = parseRoutineTrigger(args.routine.triggerConfig);
    execution = parseRoutineExecution(args.routine.execution);
    newNextRunAt =
      trigger.triggerType === "schedule"
        ? computeNextScheduledTime({
            cron: trigger.cron,
            now: args.now,
            timezone: trigger.timezone,
          })
        : null;
  } catch (error) {
    bb.log.error(
      `Skipping due routine ${args.routine.id} with invalid stored configuration: ${errorMessage(error)}`,
    );
    return;
  }

  if (!args.agentHostsAvailable) return;

  const claim = claimRoutineScheduledRun(db, {
    routineId: args.routine.id,
    expectedNextRunAt,
    newNextRunAt,
    now: args.now,
  });
  if (!claim.advanced) return;
  publishRoutineChange(bb, args.routine.projectId, [
    "routines-changed",
    "routine-runs-changed",
  ]);
  const onFailure = buildScheduleFailureHandler(db, {
    run: claim.run,
  });
  await executeAgentRun(bb, db, {
    routine: args.routine,
    run: claim.run,
    execution,
    onFailure,
  });
}

async function hasConnectedHost(
  bb: Pick<BbPluginApi, "log"> & {
    sdk: { hosts: { list(): Promise<unknown> } };
  },
): Promise<boolean> {
  try {
    return hostListSchema
      .parse(await bb.sdk.hosts.list())
      .some((host) => host.status === "connected");
  } catch (error) {
    bb.log.warn(
      `Failed to list hosts for routine sweep: ${errorMessage(error)}`,
    );
    return false;
  }
}

export async function sweepDueRoutines(
  bb: SweepApi,
  db: Db,
  args: { now?: number } = {},
): Promise<void> {
  const now = args.now ?? Date.now();
  const due = listDueRoutines(db, { now, limit: DUE_ROUTINE_BATCH_SIZE });
  if (due.length === 0) return;
  const agentHostsAvailable = await hasConnectedHost(bb);
  for (const routine of due) {
    try {
      await processDueRoutine(bb, db, { routine, now, agentHostsAvailable });
    } catch (error) {
      bb.log.error(
        `Failed to process due routine ${routine.id}: ${errorMessage(error)}`,
      );
    }
  }
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const settle = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const timeout = setTimeout(settle, ms);
    signal.addEventListener("abort", settle, { once: true });
  });
}
