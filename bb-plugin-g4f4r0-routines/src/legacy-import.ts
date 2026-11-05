import { readFile, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Db } from "./data.js";
import {
  routineOriginSchema,
  routineRunStatusSchema,
  routineRunTriggerSchema,
  routineTriggerSchema,
  agentEnvironmentSchema,
} from "./rpc-types.js";

/** Legacy exports may still carry script routines; they are skipped. */
const legacyRunModeSchema = z.enum(["agent", "script"]);

const LEGACY_IMPORT_DONE_KEY = "legacy-import-done";

const legacyRoutineRowSchema = z
  .object({
    id: z.string().min(1),
    projectId: z.string().min(1),
    targetThreadId: z.string().min(1).nullable(),
    name: z.string().min(1),
    enabled: z.boolean(),
    triggerType: z.enum(["schedule", "once"]),
    triggerConfig: z.string().min(1),
    runMode: legacyRunModeSchema,
    execution: z.string().min(1),
    environment: z.string().min(1),
    autoArchive: z.boolean(),
    origin: routineOriginSchema,
    createdByThreadId: z.string().min(1).nullable(),
    nextRunAt: z.number().int().nullable(),
    lastRunAt: z.number().int().nullable(),
    runCount: z.number().int().min(0),
    lastRunStatus: routineRunStatusSchema.nullable(),
    lastRunThreadId: z.string().min(1).nullable(),
    lastError: z.string().nullable(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict();

const legacyRunRowSchema = z
  .object({
    id: z.string().min(1),
    routineId: z.string().min(1),
    runMode: legacyRunModeSchema,
    threadId: z.string().min(1).nullable(),
    status: routineRunStatusSchema,
    trigger: routineRunTriggerSchema,
    skipReason: z.string().nullable(),
    error: z.string().nullable(),
    output: z.string().nullable(),
    exitCode: z.number().int().nullable(),
    idempotencyKey: z.string().min(1).nullable(),
    scheduledFor: z.number().int(),
    startedAt: z.number().int(),
    finishedAt: z.number().int().nullable(),
  })
  .strict();

const legacyScriptSchema = z
  .object({
    fileName: z.string().min(1),
    content: z.string(),
  })
  .strict();

const legacyAgentExecutionSchema = z
  .object({
    mode: z.literal("agent"),
    prompt: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    permissionMode: z.enum([
      "accept-edits",
      "auto",
      "full",
      "workspace-write",
      "readonly",
    ]),
    targetThreadId: z.string().min(1).optional(),
  })
  .strict();


export const legacyImportFileSchema = z
  .object({
    routines: z.array(legacyRoutineRowSchema),
    runs: z.array(legacyRunRowSchema),
    scripts: z.record(z.string(), legacyScriptSchema),
  })
  .strict();

type LegacyImportApi = {
  storage: { kv: Pick<BbPluginApi["storage"]["kv"], "get" | "set"> };
  log: Pick<BbPluginApi["log"], "info" | "warn">;
};

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function normalizeExecution(
  row: z.infer<typeof legacyRoutineRowSchema>,
): string {
  const execution = legacyAgentExecutionSchema.parse(
    JSON.parse(row.execution),
  );
  if (
    execution.targetThreadId !== undefined &&
    execution.targetThreadId !== row.targetThreadId
  ) {
    throw new Error(
      `Routine ${row.id} targetThreadId does not match execution`,
    );
  }
  const environment = agentEnvironmentSchema.parse(
    JSON.parse(row.environment),
  );
  const permissionMode =
    execution.permissionMode === "workspace-write" ||
    execution.permissionMode === "readonly"
      ? "accept-edits"
      : execution.permissionMode;
  return JSON.stringify({
    ...execution,
    permissionMode,
    environment,
    ...(row.targetThreadId === null
      ? {}
      : { targetThreadId: row.targetThreadId }),
  });
}

function validateTriggerConfig(
  row: z.infer<typeof legacyRoutineRowSchema>,
): void {
  const trigger = routineTriggerSchema.parse(JSON.parse(row.triggerConfig));
  if (trigger.triggerType !== row.triggerType) {
    throw new Error(
      `Routine ${row.id} triggerType does not match triggerConfig`,
    );
  }
}

export async function ingestLegacyImport(args: {
  bb: LegacyImportApi;
  db: Db;
  pluginDataDir: string;
}): Promise<void> {
  const done = await args.bb.storage.kv.get<boolean>(LEGACY_IMPORT_DONE_KEY);
  const importPath = join(
    args.pluginDataDir,
    "import",
    "legacy-routines.json",
  );
  if (done === true || !(await fileExists(importPath))) return;

  const payload = legacyImportFileSchema.parse(
    JSON.parse(await readFile(importPath, "utf8")),
  );

  const agentRoutines = payload.routines.filter(
    (row) => row.runMode === "agent",
  );
  const agentRoutineIds = new Set(agentRoutines.map((row) => row.id));
  const agentRuns = payload.runs.filter(
    (run) => run.runMode === "agent" && agentRoutineIds.has(run.routineId),
  );
  const skipped = payload.routines.length - agentRoutines.length;
  if (skipped > 0) {
    args.bb.log.warn(
      `Skipped ${skipped} legacy script routines; Routines runs agent prompts only`,
    );
  }

  args.db.transaction(() => {
    for (const row of agentRoutines) {
      validateTriggerConfig(row);
      args.db
        .prepare(
          `INSERT OR IGNORE INTO routines (
             id, project_id, target_thread_id, name, enabled, trigger_type,
             trigger_config, execution, origin,
             created_by_thread_id, next_run_at, last_run_at, run_count,
             last_run_status, last_run_thread_id, last_error, created_at,
             updated_at
           ) VALUES (
             @id, @projectId, @targetThreadId, @name, @enabled, @triggerType,
             @triggerConfig, @execution, @origin,
             @createdByThreadId, @nextRunAt, @lastRunAt, @runCount,
             @lastRunStatus, @lastRunThreadId, @lastError, @createdAt,
             @updatedAt
           )`,
        )
        .run({
          id: row.id,
          projectId: row.projectId,
          targetThreadId: row.targetThreadId,
          name: row.name,
          triggerType: row.triggerType,
          triggerConfig: row.triggerConfig,
          origin: row.origin,
          createdByThreadId: row.createdByThreadId,
          nextRunAt: row.nextRunAt,
          lastRunAt: row.lastRunAt,
          runCount: row.runCount,
          lastRunStatus: row.lastRunStatus,
          lastRunThreadId: row.lastRunThreadId,
          lastError: row.lastError,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          enabled: row.enabled ? 1 : 0,
          execution: normalizeExecution(row),
        });
    }
    for (const run of agentRuns) {
      args.db
        .prepare(
          `INSERT OR IGNORE INTO routine_runs (
             id, routine_id, thread_id, status, trigger,
             skip_reason, error, idempotency_key,
             scheduled_for, started_at, finished_at
           ) VALUES (
             @id, @routineId, @threadId, @status, @trigger,
             @skipReason, @error, @idempotencyKey,
             @scheduledFor, @startedAt, @finishedAt
           )`,
        )
        .run({
          id: run.id,
          routineId: run.routineId,
          threadId: run.threadId,
          status: run.status,
          trigger: run.trigger,
          skipReason: run.skipReason,
          error: run.error,
          idempotencyKey: run.idempotencyKey,
          scheduledFor: run.scheduledFor,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        });
      if (run.threadId !== null) {
        args.db
          .prepare(
            `INSERT OR IGNORE INTO routine_thread_marks (
               thread_id, routine_id, run_id, created_at
             ) VALUES (?, ?, ?, ?)`,
          )
          .run(run.threadId, run.routineId, run.id, run.startedAt);
      }
    }
  })();

  await args.bb.storage.kv.set(LEGACY_IMPORT_DONE_KEY, true);
  await rename(importPath, `${importPath}.imported`);
  args.bb.log.info(
    `Imported ${agentRoutines.length} legacy routines and ${agentRuns.length} runs`,
  );
}
