import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  createRoutine,
  createManualRun,
  decodeRoutineRow,
  deleteRoutine,
  getRoutineForProject,
  isRoutineSpawnedThread,
  listAllRoutines,
  listRoutineRuns,
  listRoutinesForProject,
  listRoutinesTargetingThread,
  setRoutineEnabled,
  toRoutineResponse,
  toRoutineRunResponse,
  updateRoutine,
  closeRoutineRun,
  deleteRoutineWebhookState,
  getRoutineWebhook,
  listWebhookDeliveries,
  upsertRoutineWebhook,
  type RoutineRow,
  type RoutineRunRow,
  type Db,
} from "./data.js";
import {
  createWebhookSecret,
  webhookPath,
  webhookUrl,
} from "./webhook.js";
import { createRoutineId } from "./ids.js";
import {
  providerRoutingForEnvironment,
  resolvePermissionMode,
} from "./provider-permissions.js";
import { publishRoutineChange } from "./realtime.js";
import {
  ROUTINE_RUNS_LIMIT_MAX,
  routineRunListResponseSchema,
  routinesOverviewResponseSchema,
  type AgentExecutionUpdate,
  type RoutineExecution,
  type RoutineDetailReadResult,
  type RoutineDetailResponse,
  type RoutineReadProblem,
  type RoutineReadResult,
  type RoutineRunListResponse,
  type RoutineRunRpcResponse,
  type RoutineResponse,
  type RoutinesOverviewResponse,
  type ListRoutinesInput,
  type ResolvedCreateRoutineInput,
  type ResolvedRoutineRunsInput,
  type RunRoutineInput,
  type UpdateRoutineInput,
  type ResolvedRoutineWebhookDeliveriesInput,
  type RoutineTrigger,
  type RoutineWebhookDeliveryListResponse,
  type RoutineWebhookInfo,
  routineWebhookDeliveryListResponseSchema,
} from "./rpc-types.js";
import {
  computeInitialNextRunAt,
  computeNextScheduledTime,
  validateOnceDefinition,
  validateScheduleDefinition,
} from "./schedule-helpers.js";
import { errorMessage, executeAgentRun } from "./run.js";
type ServiceApi = Pick<BbPluginApi, "realtime" | "log"> & {
  sdk: {
    system: { config(): Promise<{ primaryHostId: string | null }> };
    projects: Pick<BbPluginApi["sdk"]["projects"], "get" | "list">;
    providers: Pick<BbPluginApi["sdk"]["providers"], "list">;
    threads: Pick<BbPluginApi["sdk"]["threads"], "get" | "send" | "spawn">;
  };
};

export interface RoutineService {
  overview(): Promise<RoutinesOverviewResponse>;
  list(input: ListRoutinesInput): RoutineReadResult[];
  get(input: {
    projectId: string;
    routineId: string;
  }): Promise<RoutineDetailReadResult>;
  create(
    input: ResolvedCreateRoutineInput,
  ): Promise<RoutineDetailResponse>;
  update(input: UpdateRoutineInput): Promise<RoutineDetailResponse>;
  delete(input: {
    projectId: string;
    routineId: string;
  }): Promise<{ ok: true }>;
  pause(input: { projectId: string; routineId: string }): RoutineResponse;
  resume(input: {
    projectId: string;
    routineId: string;
  }): RoutineResponse;
  run(input: RunRoutineInput): Promise<RoutineRunRpcResponse>;
  runs(input: ResolvedRoutineRunsInput): RoutineRunListResponse;
  rotateWebhookSecret(input: {
    projectId: string;
    routineId: string;
  }): Promise<RoutineDetailResponse>;
  revealWebhookSecret(input: {
    projectId: string;
    routineId: string;
  }): { secret: string };
  deliveries(
    input: ResolvedRoutineWebhookDeliveriesInput,
  ): RoutineWebhookDeliveryListResponse;
  /**
   * Starts a run for an already-claimed run row. Used by manual runs and
   * webhook deliveries.
   */
  dispatchRun(args: {
    routine: RoutineRow;
    run: RoutineRunRow;
    execution: RoutineExecution;
  }): void;
}

export interface WebhookServiceConfig {
  /** Loopback origin of the webhook listener, e.g. http://127.0.0.1:38990 */
  listenerUrl: string;
  publicBaseUrl(): Promise<string>;
}

function requireProjectRoutine(
  db: Db,
  args: { projectId: string; routineId: string },
): RoutineRow {
  const routine = getRoutineForProject(db, args);
  if (!routine) throw new Error("Routine not found");
  return routine;
}

function validateTrigger(
  trigger: ResolvedCreateRoutineInput["trigger"],
  now = Date.now(),
): void {
  if (trigger.triggerType === "schedule") {
    validateScheduleDefinition({
      cron: trigger.cron,
      timezone: trigger.timezone,
    });
  } else if (trigger.triggerType === "once") {
    validateOnceDefinition({ runAt: trigger.runAt, now });
  }
}

function computeNextRunAt(
  trigger: ResolvedCreateRoutineInput["trigger"],
  now: number,
): number | null {
  if (trigger.triggerType === "webhook") return null;
  if (trigger.triggerType === "once") {
    return trigger.runAt;
  }
  return computeNextScheduledTime({
    cron: trigger.cron,
    timezone: trigger.timezone,
    now,
  });
}

function assertNotRecursiveCreation(
  db: Db,
  createdByThreadId: string | undefined,
): void {
  if (createdByThreadId === undefined) return;
  if (isRoutineSpawnedThread(db, createdByThreadId)) {
    throw new Error("Routine-spawned threads cannot create routines");
  }
}

function toStoredRoutineResponse(row: RoutineRow): RoutineResponse {
  return toRoutineResponse(row);
}

type RoutineWriteOperation = "run" | "pause" | "resume" | "update";

const MISSING_PROMPT_OPERATION: Record<RoutineWriteOperation, string> = {
  run: "it can run",
  pause: "it can be paused",
  resume: "it can be resumed",
  update: "other fields can be updated",
};

const INVALID_DATA_OPERATION: Record<RoutineWriteOperation, string> = {
  run: "run",
  pause: "paused",
  resume: "resumed",
  update: "updated",
};

function routineWriteError(
  row: RoutineRow,
  operation: RoutineWriteOperation,
  problem: RoutineReadProblem["problem"],
): Error {
  return problem === "missing-agent-prompt"
    ? new Error(
        `Routine "${row.name}" requires a prompt before ${MISSING_PROMPT_OPERATION[operation]}. Edit it and add a prompt first.`,
      )
    : new Error(
        `Routine "${row.name}" has invalid stored data and cannot be ${INVALID_DATA_OPERATION[operation]}. Delete it and recreate it.`,
      );
}

function requireCanonicalRoutineForWrite(
  row: RoutineRow,
  operation: RoutineWriteOperation,
): RoutineResponse {
  const decoded = decodeRoutineRow(row);
  if ("error" in decoded) {
    throw routineWriteError(row, operation, decoded.routine.problem);
  }
  return decoded.routine;
}

function toStoredRoutineReadResult(
  bb: Pick<ServiceApi, "log">,
  row: RoutineRow,
): RoutineReadResult {
  const decoded = decodeRoutineRow(row);
  if (!("error" in decoded)) return decoded.routine;
  if (decoded.routine.problem === "invalid-stored-data") {
    bb.log.warn(
      `Malformed stored routine ${row.id}: ${decoded.error.message}`,
    );
  }
  return decoded.routine;
}

function encodeRunCursor(startedAt: number, id: string): string {
  return Buffer.from(`${startedAt}:${id}`, "utf8").toString("base64url");
}

function applyAgentExecutionUpdate(
  execution: RoutineExecution,
  update: AgentExecutionUpdate,
): RoutineExecution {
  const next = {
    ...execution,
    ...(update.prompt !== undefined ? { prompt: update.prompt } : {}),
    ...(update.providerId !== undefined
      ? { providerId: update.providerId }
      : {}),
    ...(update.model !== undefined ? { model: update.model } : {}),
    ...(update.reasoningLevel !== undefined
      ? { reasoningLevel: update.reasoningLevel }
      : {}),
    ...(update.permissionMode !== undefined
      ? { permissionMode: update.permissionMode }
      : {}),
  };
  if (update.serviceTier === null) {
    delete next.serviceTier;
  } else if (update.serviceTier !== undefined) {
    next.serviceTier = update.serviceTier;
  }
  if (update.target === undefined) return next;
  if (update.target.type === "target-thread") {
    return { ...next, targetThreadId: update.target.threadId };
  }
  const { targetThreadId: _targetThreadId, ...withoutTargetThread } = next;
  return {
    ...withoutTargetThread,
    environment: update.target.environment,
  };
}

function parseRunCursor(
  cursor: string | undefined,
): { startedAt: number; id: string } | null {
  if (cursor === undefined) return null;
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator <= 0) throw new Error("Invalid runs cursor");
  const startedAt = Number(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (!Number.isFinite(startedAt) || id.length === 0) {
    throw new Error("Invalid runs cursor");
  }
  return { startedAt, id };
}

async function projectNameById(
  bb: Pick<ServiceApi, "sdk" | "log">,
): Promise<Map<string, string>> {
  try {
    const projects = projectSummaryListSchema.parse(
      await bb.sdk.projects.list({ includePersonal: true }),
    );
    return new Map(
      projects
        .filter(
          (project) =>
            project.deletedAt === undefined || project.deletedAt === null,
        )
        .map((project) => [project.id, project.name ?? project.id]),
    );
  } catch (error) {
    bb.log.warn(
      `Failed to list projects for routines overview: ${errorMessage(error)}`,
    );
    return new Map();
  }
}

const projectAvailableSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["standard", "personal"]),
    sources: z.array(z.unknown()),
  })
  .passthrough();
const projectSummarySchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    deletedAt: z.number().nullable().optional(),
  })
  .passthrough();
const projectSummaryListSchema = z.array(projectSummarySchema);

async function requireProjectAvailable(
  bb: Pick<ServiceApi, "sdk">,
  projectId: string,
): Promise<z.infer<typeof projectAvailableSchema>> {
  try {
    return projectAvailableSchema.parse(
      await bb.sdk.projects.get({ projectId }),
    );
  } catch (error) {
    throw new Error(
      `Project ${projectId} is not available: ${errorMessage(error)}`,
    );
  }
}

const DEFAULT_WEBHOOK_CONFIG: WebhookServiceConfig = {
  listenerUrl: "http://127.0.0.1:38990",
  publicBaseUrl: async () => "",
};

export function createRoutineService(args: {
  bb: ServiceApi;
  db: Db;
  webhook?: WebhookServiceConfig;
}): RoutineService {
  const { bb, db } = args;
  const webhookConfig = args.webhook ?? DEFAULT_WEBHOOK_CONFIG;

  async function webhookInfo(
    routineId: string,
    revealSecret?: string,
  ): Promise<RoutineWebhookInfo | undefined> {
    const row = getRoutineWebhook(db, routineId);
    if (row === null) return undefined;
    const path = webhookPath(routineId);
    let base = "";
    try {
      base = await webhookConfig.publicBaseUrl();
    } catch (error) {
      bb.log.warn(`Failed to read publicBaseUrl: ${errorMessage(error)}`);
    }
    return {
      path,
      localUrl: `${webhookConfig.listenerUrl}${path}`,
      url: webhookUrl(base, routineId),
      ...(revealSecret === undefined ? {} : { secret: revealSecret }),
    };
  }

  async function withWebhookInfo<T extends RoutineDetailResponse>(
    detail: T,
    revealSecret?: string,
  ): Promise<T> {
    if (detail.trigger.triggerType !== "webhook") return detail;
    const info = await webhookInfo(detail.id, revealSecret);
    return info === undefined ? detail : { ...detail, webhook: info };
  }

  /**
   * Reconciles the webhook credentials row with a routine's trigger. Returns
   * the signature secret when one was generated, so the caller can show it
   * once.
   */
  function syncWebhookState(args: {
    routineId: string;
    trigger: RoutineTrigger;
    signatureSecret: string | undefined;
    now: number;
  }): string | undefined {
    if (args.trigger.triggerType !== "webhook") {
      if (args.signatureSecret !== undefined) {
        throw new Error("A webhook secret needs a webhook trigger");
      }
      deleteRoutineWebhookState(db, args.routineId);
      return undefined;
    }
    const existing = getRoutineWebhook(db, args.routineId);
    if (args.signatureSecret === undefined && existing !== null) {
      return undefined;
    }
    const generated =
      args.signatureSecret === undefined ? createWebhookSecret() : undefined;
    upsertRoutineWebhook(db, {
      routineId: args.routineId,
      signatureSecret: args.signatureSecret ?? generated!,
      now: args.now,
    });
    return generated;
  }

  function dispatchRun(dispatch: {
    routine: RoutineRow;
    run: RoutineRunRow;
    execution: RoutineExecution;
  }): void {
    const { routine, run, execution } = dispatch;
    publishRoutineChange(bb, routine.projectId, "routine-runs-changed");
    const closeFailedRun = (error: unknown): void => {
      closeRoutineRun(db, {
        runId: run.id,
        status: "failed",
        error: errorMessage(error),
        now: Date.now(),
      });
    };
    void (async () => {
      try {
        await executeAgentRun(bb, db, {
          routine,
          run,
          execution,
          onFailure: closeFailedRun,
        });
      } catch (error) {
        closeFailedRun(error);
        bb.log.error(
          `Routine run ${run.id} failed unexpectedly: ${errorMessage(error)}`,
        );
        publishRoutineChange(bb, routine.projectId, [
          "routines-changed",
          "routine-runs-changed",
        ]);
      }
    })();
  }

  return {
    async overview() {
      const projects = await projectNameById(bb);
      const routines: RoutinesOverviewResponse["routines"] = [];
      for (const row of listAllRoutines(db)) {
        const projectName = projects.get(row.projectId);
        if (projects.size > 0 && projectName === undefined) continue;
        routines.push({
          routine: toStoredRoutineReadResult(bb, row),
          project: {
            id: row.projectId,
            name: projectName ?? row.projectId,
          },
        });
      }
      return routinesOverviewResponseSchema.parse({ routines });
    },

    list(input) {
      const rows =
        "projectId" in input
          ? listRoutinesForProject(db, input.projectId)
          : listRoutinesTargetingThread(db, input.targetThreadId);
      return rows.map((row) =>
        toStoredRoutineReadResult(bb, row),
      );
    },

    async get(input) {
      const result = toStoredRoutineReadResult(
        bb,
        requireProjectRoutine(db, input),
      );
      return "problem" in result ? result : withWebhookInfo(result);
    },

    async create(payload) {
      await requireProjectAvailable(bb, payload.projectId);
      const now = Date.now();
      validateTrigger(payload.trigger, now);
      assertNotRecursiveCreation(db, payload.createdByThreadId);
      await resolvePermissionMode(
        bb,
        payload.execution.providerId,
        payload.execution.permissionMode,
        providerRoutingForEnvironment(payload.execution.environment),
      );
      if (
        payload.secret !== undefined &&
        payload.trigger.triggerType !== "webhook"
      ) {
        throw new Error("A webhook secret needs a webhook trigger");
      }
      const routineId = createRoutineId();
      let generatedSecret: string | undefined;
      const created = db.transaction(() => {
          const row = createRoutine(db, {
          id: routineId,
          projectId: payload.projectId,
          name: payload.name,
          enabled: payload.enabled,
          trigger: payload.trigger,
          execution: payload.execution,
          origin: payload.origin,
          createdByThreadId: payload.createdByThreadId ?? null,
          nextRunAt: computeInitialNextRunAt({
            trigger: payload.trigger,
            enabled: payload.enabled,
            now,
          }),
          });
          generatedSecret = syncWebhookState({
            routineId,
            trigger: payload.trigger,
            signatureSecret: payload.secret,
            now,
          });
          return row;
        })();
      publishRoutineChange(bb, payload.projectId, "routines-changed");
      return withWebhookInfo(toStoredRoutineResponse(created), generatedSecret);
    },

    async update(input) {
      await requireProjectAvailable(bb, input.projectId);
      const current = requireProjectRoutine(db, input);
      const currentRoutine = decodeRoutineRow(current).routine;
      if (
        "problem" in currentRoutine &&
        currentRoutine.problem === "invalid-stored-data"
      ) {
        throw routineWriteError(
          current,
          "update",
          currentRoutine.problem,
        );
      }
      if (
        input.execution !== undefined &&
        input.agent !== undefined
      ) {
        throw new Error("execution and agent updates cannot be combined");
      }
      const now = Date.now();
      const currentExecution = currentRoutine.execution;
      const patch: Parameters<typeof updateRoutine>[1]["patch"] = {};
      if (input.name !== undefined) patch.name = input.name;
      if (input.trigger !== undefined) {
        validateTrigger(input.trigger, now);
        patch.trigger = input.trigger;
        patch.nextRunAt = current.enabled
          ? computeNextRunAt(input.trigger, now)
          : null;
      }
      if (input.execution !== undefined) {
        await resolvePermissionMode(
          bb,
          input.execution.providerId,
          input.execution.permissionMode,
          providerRoutingForEnvironment(input.execution.environment),
        );
        patch.execution = input.execution;
      }
      if (input.agent !== undefined) {
        const updatedExecution = applyAgentExecutionUpdate(
          currentExecution,
          input.agent,
        );
        if (
          input.agent.providerId !== undefined ||
          input.agent.permissionMode !== undefined ||
          input.agent.target?.type === "environment"
        ) {
          await resolvePermissionMode(
            bb,
            updatedExecution.providerId,
            updatedExecution.permissionMode,
            providerRoutingForEnvironment(updatedExecution.environment),
          );
        }
        patch.execution = updatedExecution;
      }
      if (
        "problem" in currentRoutine &&
        currentRoutine.problem === "missing-agent-prompt" &&
        (patch.execution === undefined ||
          patch.execution.prompt === "")
      ) {
        throw routineWriteError(
          current,
          "update",
          currentRoutine.problem,
        );
      }
      let generatedSecret: string | undefined;
      const updated = db.transaction(() => {
          const row = updateRoutine(db, {
            projectId: input.projectId,
            routineId: input.routineId,
            patch,
          });
          if (
            row !== null &&
            (input.trigger !== undefined || input.secret !== undefined)
          ) {
            generatedSecret = syncWebhookState({
              routineId: row.id,
              trigger: patch.trigger ?? currentRoutine.trigger,
              signatureSecret: input.secret,
              now,
            });
          }
          return row;
        })();
      if (!updated) throw new Error("Routine not found");
      publishRoutineChange(bb, input.projectId, "routines-changed");
      return withWebhookInfo(toStoredRoutineResponse(updated), generatedSecret);
    },

    async delete(input) {
      requireProjectRoutine(db, input);
      deleteRoutine(db, input);
      publishRoutineChange(bb, input.projectId, [
        "routines-changed",
        "routine-runs-changed",
      ]);
      return { ok: true };
    },

    pause(input) {
      const current = requireProjectRoutine(db, input);
      requireCanonicalRoutineForWrite(current, "pause");
      const updated = setRoutineEnabled(db, {
        projectId: input.projectId,
        routineId: current.id,
        enabled: false,
        nextRunAt: null,
      });
      if (!updated) throw new Error("Routine not found");
      publishRoutineChange(bb, input.projectId, "routines-changed");
      return toStoredRoutineResponse(updated);
    },

    resume(input) {
      const current = requireProjectRoutine(db, input);
      const canonical = requireCanonicalRoutineForWrite(current,
        "resume",
      );
      const { trigger } = canonical;
      const now = Date.now();
      validateTrigger(trigger, now);
      const updated = setRoutineEnabled(db, {
        projectId: input.projectId,
        routineId: current.id,
        enabled: true,
        nextRunAt: computeNextRunAt(trigger, now),
        lastError: null,
        resetConsecutiveFailures: true,
      });
      if (!updated) throw new Error("Routine not found");
      publishRoutineChange(bb, input.projectId, "routines-changed");
      return toStoredRoutineResponse(updated);
    },

    async run(input) {
      const routine = requireProjectRoutine(db, input);
      const { execution, trigger } = requireCanonicalRoutineForWrite(routine,
        "run",
      );
      if (trigger.triggerType === "webhook") {
        throw new Error(
          "Webhook routines run only when their URL is called; they cannot be run manually",
        );
      }
      const now = Date.now();
      const { run, deduped } = createManualRun(db, {
        routineId: routine.id,
        idempotencyKey: input.idempotencyKey ?? null,
        now,
      });
      if (!deduped) dispatchRun({ routine, run, execution });
      return { run: toRoutineRunResponse(run) };
    },

    runs(input) {
      requireProjectRoutine(db, input);
      const limit = Math.min(input.limit, ROUTINE_RUNS_LIMIT_MAX);
      const runs = listRoutineRuns(db, {
        routineId: input.routineId,
        limit: limit + 1,
        cursor: parseRunCursor(input.cursor),
      });
      const hasMore = runs.length > limit;
      const page = hasMore ? runs.slice(0, limit) : runs;
      const last = page[page.length - 1];
      return routineRunListResponseSchema.parse({
        runs: page.map(toRoutineRunResponse),
        nextCursor:
          hasMore && last ? encodeRunCursor(last.startedAt, last.id) : null,
      });
    },

    async rotateWebhookSecret(input) {
      const routine = requireProjectRoutine(db, input);
      if (getRoutineWebhook(db, routine.id) === null) {
        throw new Error(`Routine "${routine.name}" is not a webhook routine`);
      }
      const signatureSecret = createWebhookSecret();
      upsertRoutineWebhook(db, {
        routineId: routine.id,
        signatureSecret,
        now: Date.now(),
      });
      publishRoutineChange(bb, input.projectId, "routines-changed");
      return withWebhookInfo(
        requireCanonicalRoutineForWrite(routine, "update"),
        signatureSecret,
      );
    },

    revealWebhookSecret(input) {
      const routine = requireProjectRoutine(db, input);
      const row = getRoutineWebhook(db, routine.id);
      if (row === null) {
        throw new Error(`Routine "${routine.name}" is not a webhook routine`);
      }
      return { secret: row.signatureSecret };
    },

    deliveries(input) {
      requireProjectRoutine(db, input);
      return routineWebhookDeliveryListResponseSchema.parse({
        deliveries: listWebhookDeliveries(db, {
          routineId: input.routineId,
          limit: input.limit,
        }),
      });
    },

    dispatchRun,
  };
}
