import type Database from "better-sqlite3";
import {
  createRoutineId,
  createRoutineRunId,
  createWebhookDeliveryId,
} from "./ids.js";
import {
  routineExecutionSchema,
  routineResponseSchema,
  routineRunResponseSchema,
  routineTriggerSchema,
  legacyEmptyPromptRoutineResponseSchema,
  persistedRoutineExecutionSchema,
  repairableRoutineExecutionSchema,
  type RoutineExecution,
  type RoutineOrigin,
  type RoutineReadProblem,
  type RoutineResponse,
  type RoutineRunResponse,
  type RoutineRunStatus,
  type RoutineRunTrigger,
  type RoutineTrigger,
  type RoutineWebhookDeliveryStatus,
} from "./rpc-types.js";

const ROUTINE_COLUMNS = `id, project_id AS projectId, target_thread_id AS targetThreadId,
  name, enabled, trigger_type AS triggerType,
  trigger_config AS triggerConfig, execution, origin,
  created_by_thread_id AS createdByThreadId,
  next_run_at AS nextRunAt, last_run_at AS lastRunAt,
  run_count AS runCount, consecutive_failures AS consecutiveFailures,
  last_run_status AS lastRunStatus,
  last_run_thread_id AS lastRunThreadId, last_error AS lastError,
  created_at AS createdAt, updated_at AS updatedAt`;

const ROUTINE_RUN_COLUMNS = `id, routine_id AS routineId,
  thread_id AS threadId, status, trigger, skip_reason AS skipReason,
  error,
  idempotency_key AS idempotencyKey, scheduled_for AS scheduledFor,
  started_at AS startedAt, finished_at AS finishedAt`;

export type Db = Database.Database;

const ROUTINE_MAX_CONSECUTIVE_FAILURES = 3;
export const ROUTINE_RETRY_BASE_MS = 30_000;

export interface RoutineRow {
  id: string;
  projectId: string;
  targetThreadId: string | null;
  name: string;
  enabled: boolean;
  triggerType: RoutineTrigger["triggerType"];
  triggerConfig: string;
  execution: string;
  origin: RoutineOrigin;
  createdByThreadId: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  runCount: number;
  consecutiveFailures: number;
  lastRunStatus: RoutineRunStatus | null;
  lastRunThreadId: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineRunRow {
  id: string;
  routineId: string;
  threadId: string | null;
  status: RoutineRunStatus;
  trigger: RoutineRunTrigger;
  skipReason: string | null;
  error: string | null;
  idempotencyKey: string | null;
  scheduledFor: number;
  startedAt: number;
  finishedAt: number | null;
}

type DecodedRoutineRow =
  | { routine: RoutineResponse }
  | { routine: RoutineReadProblem; error: Error };

interface RawRoutineRow extends Omit<RoutineRow, "enabled"> {
  enabled: 0 | 1;
}

function boolToInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

function routineRow(raw: RawRoutineRow): RoutineRow {
  return {
    ...raw,
    enabled: raw.enabled === 1,
  };
}

function requiredRoutineRow(value: unknown): RoutineRow {
  return routineRow(value as RawRoutineRow);
}

function optionalRoutineRow(value: unknown): RoutineRow | null {
  return value === undefined ? null : requiredRoutineRow(value);
}

function requiredRunRow(value: unknown): RoutineRunRow {
  return value as RoutineRunRow;
}

function optionalRunRow(value: unknown): RoutineRunRow | null {
  return value === undefined ? null : requiredRunRow(value);
}

export const migrations = [
  `CREATE TABLE IF NOT EXISTS routines (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     target_thread_id TEXT,
     name TEXT NOT NULL,
     enabled INTEGER NOT NULL DEFAULT 1,
     trigger_type TEXT NOT NULL,
     trigger_config TEXT NOT NULL,
     run_mode TEXT NOT NULL,
     execution TEXT NOT NULL,
     -- Legacy compatibility only. The plugin accepts legacy exports carrying
     -- autoArchive but no longer reads or writes this accepted-but-ignored
     -- contract field.
     auto_archive INTEGER NOT NULL DEFAULT 0,
     origin TEXT NOT NULL,
     created_by_thread_id TEXT,
     next_run_at INTEGER,
     last_run_at INTEGER,
     run_count INTEGER NOT NULL DEFAULT 0,
     last_run_status TEXT,
     last_run_thread_id TEXT,
     last_error TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS routines_project_idx
     ON routines(project_id);
   CREATE INDEX IF NOT EXISTS routines_due_idx
     ON routines(enabled, trigger_type, next_run_at);
   CREATE INDEX IF NOT EXISTS routines_target_thread_idx
     ON routines(target_thread_id);
   CREATE TABLE IF NOT EXISTS routine_runs (
     id TEXT PRIMARY KEY,
     routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
     run_mode TEXT NOT NULL,
     thread_id TEXT,
     status TEXT NOT NULL,
     trigger TEXT NOT NULL,
     skip_reason TEXT,
     error TEXT,
     output TEXT,
     exit_code INTEGER,
     idempotency_key TEXT,
     scheduled_for INTEGER NOT NULL,
     started_at INTEGER NOT NULL,
     finished_at INTEGER
   );
   CREATE INDEX IF NOT EXISTS routine_runs_routine_started_idx
     ON routine_runs(routine_id, started_at, id);
   CREATE INDEX IF NOT EXISTS routine_runs_thread_idx
     ON routine_runs(thread_id);
   CREATE UNIQUE INDEX IF NOT EXISTS routine_runs_idempotency_idx
     ON routine_runs(routine_id, idempotency_key)
     WHERE idempotency_key IS NOT NULL;
   CREATE TABLE IF NOT EXISTS routine_thread_marks (
     thread_id TEXT PRIMARY KEY,
     routine_id TEXT NOT NULL,
     run_id TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );`,
  `UPDATE routines
   SET execution = json_set(
     execution,
     '$.permissionMode',
     CASE json_extract(execution, '$.permissionMode')
       WHEN 'workspace-write' THEN 'accept-edits'
       WHEN 'readonly' THEN 'accept-edits'
     END
   )
   WHERE run_mode = 'agent'
     AND json_extract(execution, '$.permissionMode') IN (
       'workspace-write',
       'readonly'
     );`,
  `ALTER TABLE routines
     ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
   -- Databases from before single-flight can hold several running rows for
   -- one routine (manual runs never checked). Keep the newest as the one
   -- live run and settle the rest as interrupted, deterministically, so the
   -- unique index below can be created and startup never fails closed on
   -- history. Startup reconciliation then decides the survivor's fate.
   UPDATE routine_runs
      SET status = 'skipped',
          skip_reason = 'interrupted: another run of this routine was already running when single-flight was introduced',
          finished_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE status = 'running'
      AND id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY routine_id
                   ORDER BY started_at DESC, id DESC
                 ) AS position
            FROM routine_runs
           WHERE status = 'running'
        )
        WHERE position > 1
      );
   CREATE UNIQUE INDEX IF NOT EXISTS routine_runs_single_flight_idx
     ON routine_runs(routine_id)
     WHERE status = 'running';`,
  `CREATE TABLE IF NOT EXISTS routine_webhooks (
     routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
     token TEXT NOT NULL,
     signature_secret TEXT,
     created_at INTEGER NOT NULL,
     rotated_at INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS routine_webhook_deliveries (
     id TEXT PRIMARY KEY,
     routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
     received_at INTEGER NOT NULL,
     status TEXT NOT NULL,
     http_status INTEGER NOT NULL,
     reason TEXT,
     run_id TEXT,
     dedupe_key TEXT,
     prompt TEXT,
     headers TEXT,
     body TEXT,
     body_bytes INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX IF NOT EXISTS routine_webhook_deliveries_routine_idx
     ON routine_webhook_deliveries(routine_id, received_at, id);
   CREATE TABLE IF NOT EXISTS routine_webhook_dedupe (
     routine_id TEXT NOT NULL REFERENCES routines(id) ON DELETE CASCADE,
     dedupe_key TEXT NOT NULL,
     run_id TEXT,
     expires_at INTEGER NOT NULL,
     PRIMARY KEY (routine_id, dedupe_key)
   );`,
  // Routines run agent prompts only. Remove script routines and the columns
  // only scripts used.
  `DELETE FROM routine_thread_marks
     WHERE routine_id IN (SELECT id FROM routines WHERE run_mode = 'script');
   DELETE FROM routine_webhooks
     WHERE routine_id IN (SELECT id FROM routines WHERE run_mode = 'script');
   DELETE FROM routine_webhook_deliveries
     WHERE routine_id IN (SELECT id FROM routines WHERE run_mode = 'script');
   DELETE FROM routine_webhook_dedupe
     WHERE routine_id IN (SELECT id FROM routines WHERE run_mode = 'script');
   DELETE FROM routine_runs
     WHERE run_mode = 'script'
        OR routine_id IN (SELECT id FROM routines WHERE run_mode = 'script');
   DELETE FROM routines WHERE run_mode = 'script';
   ALTER TABLE routines DROP COLUMN run_mode;
   ALTER TABLE routine_runs DROP COLUMN run_mode;
   ALTER TABLE routine_runs DROP COLUMN output;
   ALTER TABLE routine_runs DROP COLUMN exit_code;`,
  // Every webhook is signed and the URL carries no secret: unsigned webhook
  // routines move to the GitHub check with a generated secret, and the URL
  // key column goes away.
  `UPDATE routines
      SET trigger_config = json_set(
            trigger_config, '$.signature', json('{"type":"github"}')
          )
    WHERE trigger_type = 'webhook'
      AND json_extract(trigger_config, '$.signature.type') = 'none';
   UPDATE routine_webhooks
      SET signature_secret = lower(hex(randomblob(32)))
    WHERE signature_secret IS NULL;
   ALTER TABLE routine_webhooks DROP COLUMN token;`,
  // Webhook auth is always a bearer secret or a GitHub signature, so the
  // per-routine signature setting goes away.
  `UPDATE routines
      SET trigger_config = json_remove(trigger_config, '$.signature')
    WHERE trigger_type = 'webhook';`,
];

function routineRetryDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return ROUTINE_RETRY_BASE_MS * 2 ** exponent;
}

export interface CreateRoutineInput {
  id?: string;
  projectId: string;
  name: string;
  enabled: boolean;
  trigger: RoutineTrigger;
  execution: RoutineExecution;
  origin: RoutineOrigin;
  createdByThreadId: string | null;
  nextRunAt: number | null;
}

export interface UpdateRoutineInput {
  name?: string;
  trigger?: RoutineTrigger;
  execution?: RoutineExecution;
  targetThreadId?: string | null;
  nextRunAt?: number | null;
}

function serializeTrigger(trigger: RoutineTrigger): string {
  return JSON.stringify(trigger);
}

function serializeExecution(execution: RoutineExecution): string {
  return JSON.stringify(routineExecutionSchema.parse(execution));
}

function resolveRoutineUpdate(
  existing: RoutineRow,
  patch: UpdateRoutineInput,
) {
  const trigger =
    patch.trigger ?? parseRoutineTrigger(existing.triggerConfig);
  const execution =
    patch.execution ?? parseRoutineExecution(existing.execution);
  return {
    name: patch.name ?? existing.name,
    trigger,
    execution,
    targetThreadId:
      patch.targetThreadId !== undefined
        ? patch.targetThreadId
        : (execution.targetThreadId ?? null),
    nextRunAt:
      patch.nextRunAt !== undefined ? patch.nextRunAt : existing.nextRunAt,
  };
}

export function parseRoutineTrigger(
  triggerConfig: string,
): RoutineTrigger {
  return routineTriggerSchema.parse(JSON.parse(triggerConfig));
}

export function parseRoutineExecution(
  execution: string,
): RoutineExecution {
  return persistedRoutineExecutionSchema.parse(JSON.parse(execution));
}

function parseRepairableRoutineExecution(
  execution: string,
): RoutineExecution {
  return repairableRoutineExecutionSchema.parse(JSON.parse(execution));
}

function routineResponseValue(
  row: RoutineRow,
  trigger: RoutineTrigger,
  execution: RoutineExecution,
) {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    enabled: row.enabled,
    trigger,
    execution,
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
  };
}

function invalidRoutineRow(
  row: RoutineRow,
  error: Error,
): DecodedRoutineRow {
  return {
    routine: {
      id: row.id,
      projectId: row.projectId,
      name: row.name,
      problem: "invalid-stored-data",
    },
    error,
  };
}

function assertRoutineStoredFields(
  row: RoutineRow,
  trigger: RoutineTrigger,
  execution: RoutineExecution,
): void {
  if (row.triggerType !== trigger.triggerType) {
    throw new Error(`Routine ${row.id} has inconsistent trigger data`);
  }
  const targetThreadId =
    execution.targetThreadId ?? null;
  if (row.targetThreadId !== targetThreadId) {
    throw new Error(`Routine ${row.id} has inconsistent target thread`);
  }
}

export function decodeRoutineRow(row: RoutineRow): DecodedRoutineRow {
  let value: ReturnType<typeof routineResponseValue>;
  try {
    const trigger = parseRoutineTrigger(row.triggerConfig);
    const execution = parseRepairableRoutineExecution(row.execution);
    assertRoutineStoredFields(row, trigger, execution);
    value = routineResponseValue(row, trigger, execution);
  } catch (error) {
    return invalidRoutineRow(
      row,
      error instanceof Error ? error : new Error(String(error)),
    );
  }

  const canonical = routineResponseSchema.safeParse(value);
  if (canonical.success) {
    return { routine: canonical.data };
  }
  const missingPrompt =
    legacyEmptyPromptRoutineResponseSchema.safeParse(value);
  return missingPrompt.success
    ? {
        routine: {
          ...missingPrompt.data,
          problem: "missing-agent-prompt",
        },
        error: canonical.error,
      }
    : invalidRoutineRow(row, canonical.error);
}

export function toRoutineResponse(row: RoutineRow): RoutineResponse {
  const decoded = decodeRoutineRow(row);
  if ("error" in decoded) throw decoded.error;
  return decoded.routine;
}

export function toRoutineRunResponse(
  row: RoutineRunRow,
): RoutineRunResponse {
  return routineRunResponseSchema.parse({
    id: row.id,
    routineId: row.routineId,
    threadId: row.threadId,
    status: row.status,
    trigger: row.trigger,
    skipReason: row.skipReason,
    error: row.error,
    scheduledFor: row.scheduledFor,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  });
}

export function createRoutine(
  db: Db,
  input: CreateRoutineInput,
): RoutineRow {
  const now = Date.now();
  const id = input.id ?? createRoutineId();
  db.prepare(
    `INSERT INTO routines (
       id, project_id, target_thread_id, name, enabled, trigger_type,
       trigger_config, execution, origin,
       created_by_thread_id, next_run_at, last_run_at, run_count,
       last_run_status, last_run_thread_id, last_error, created_at, updated_at
     ) VALUES (
       @id, @projectId, @targetThreadId, @name, @enabled, @triggerType,
       @triggerConfig, @execution, @origin,
       @createdByThreadId, @nextRunAt, NULL, 0, NULL, NULL, NULL, @now, @now
     )`,
  ).run({
    id,
    projectId: input.projectId,
    targetThreadId: input.execution.targetThreadId ?? null,
    name: input.name,
    enabled: boolToInt(input.enabled),
    triggerType: input.trigger.triggerType,
    triggerConfig: serializeTrigger(input.trigger),
    execution: serializeExecution(input.execution),
    origin: input.origin,
    createdByThreadId: input.createdByThreadId,
    nextRunAt: input.nextRunAt,
    now,
  });
  const created = getRoutine(db, id);
  if (!created) throw new Error("failed to create routine");
  return created;
}

export function getRoutine(db: Db, id: string): RoutineRow | null {
  return optionalRoutineRow(
    db
      .prepare(
        `SELECT
           ${ROUTINE_COLUMNS}
         FROM routines WHERE id = ?`,
      )
      .get(id),
  );
}

export function getRoutineForProject(
  db: Db,
  args: { projectId: string; routineId: string },
): RoutineRow | null {
  const row = getRoutine(db, args.routineId);
  return row?.projectId === args.projectId ? row : null;
}

export function listRoutinesForProject(
  db: Db,
  projectId: string,
): RoutineRow[] {
  return db
    .prepare(
      `SELECT
         ${ROUTINE_COLUMNS}
       FROM routines
       WHERE project_id = ?
       ORDER BY created_at DESC, id DESC`,
    )
    .all(projectId)
    .map(requiredRoutineRow);
}

export function listRoutinesTargetingThread(
  db: Db,
  targetThreadId: string,
): RoutineRow[] {
  return db
    .prepare(
      `SELECT
         ${ROUTINE_COLUMNS}
       FROM routines
       WHERE target_thread_id = ?
       ORDER BY created_at DESC, id DESC`,
    )
    .all(targetThreadId)
    .map(requiredRoutineRow);
}

export function listAllRoutines(db: Db): RoutineRow[] {
  return db
    .prepare(
      `SELECT
         ${ROUTINE_COLUMNS}
       FROM routines
       ORDER BY created_at DESC, id DESC`,
    )
    .all()
    .map(requiredRoutineRow);
}

export function updateRoutine(
  db: Db,
  args: {
    projectId: string;
    routineId: string;
    patch: UpdateRoutineInput;
  },
): RoutineRow | null {
  const existing = getRoutineForProject(db, args);
  if (!existing) return null;
  const next = resolveRoutineUpdate(existing, args.patch);
  const now = Date.now();
  const updated: RoutineRow = {
    ...existing,
    name: next.name,
    triggerType: next.trigger.triggerType,
    triggerConfig: serializeTrigger(next.trigger),
    execution: serializeExecution(next.execution),
    targetThreadId: next.targetThreadId,
    nextRunAt: next.nextRunAt,
    updatedAt: now,
  };
  toRoutineResponse(updated);
  db.prepare(
    `UPDATE routines SET
       name = @name,
       trigger_type = @triggerType,
       trigger_config = @triggerConfig,
       execution = @execution,
       target_thread_id = @targetThreadId,
       next_run_at = @nextRunAt,
       updated_at = @now
     WHERE id = @routineId AND project_id = @projectId`,
  ).run({
    routineId: updated.id,
    projectId: updated.projectId,
    name: updated.name,
    triggerType: updated.triggerType,
    triggerConfig: updated.triggerConfig,
    execution: updated.execution,
    targetThreadId: updated.targetThreadId,
    nextRunAt: updated.nextRunAt,
    now: updated.updatedAt,
  });
  return updated;
}

export function setRoutineEnabled(
  db: Db,
  args: {
    projectId: string;
    routineId: string;
    enabled: boolean;
    nextRunAt: number | null;
    lastError?: string | null;
    resetConsecutiveFailures?: boolean;
  },
): RoutineRow | null {
  db.prepare(
    `UPDATE routines SET
       enabled = @enabled,
       next_run_at = @nextRunAt,
       last_error = CASE WHEN @hasLastError THEN @lastError ELSE last_error END,
       consecutive_failures = CASE
         WHEN @resetConsecutiveFailures = 1 THEN 0
         ELSE consecutive_failures
       END,
       updated_at = @now
     WHERE id = @routineId AND project_id = @projectId`,
  ).run({
    routineId: args.routineId,
    projectId: args.projectId,
    enabled: boolToInt(args.enabled),
    nextRunAt: args.nextRunAt,
    hasLastError: args.lastError === undefined ? 0 : 1,
    lastError: args.lastError ?? null,
    resetConsecutiveFailures: boolToInt(args.resetConsecutiveFailures ?? false),
    now: Date.now(),
  });
  return getRoutineForProject(db, args);
}

export function deleteRoutine(
  db: Db,
  args: { projectId: string; routineId: string },
): boolean {
  const existing = getRoutineForProject(db, args);
  if (!existing) return false;
  db.prepare(`DELETE FROM routine_runs WHERE routine_id = ?`).run(
    args.routineId,
  );
  db.prepare(`DELETE FROM routine_thread_marks WHERE routine_id = ?`).run(
    args.routineId,
  );
  deleteRoutineWebhookState(db, args.routineId);
  db.prepare(`DELETE FROM routines WHERE id = ? AND project_id = ?`).run(
    args.routineId,
    args.projectId,
  );
  return true;
}

export function listDueRoutines(
  db: Db,
  args: { now: number; limit: number },
): RoutineRow[] {
  if (args.limit <= 0) return [];
  const pageSize = Math.max(args.limit, 100);
  const query = db.prepare(
    `SELECT
       ${ROUTINE_COLUMNS}
     FROM routines
     WHERE enabled = 1
       AND trigger_type IN ('schedule', 'once')
       AND next_run_at IS NOT NULL
       AND next_run_at <= ?
     ORDER BY next_run_at ASC, created_at ASC, id ASC
     LIMIT ? OFFSET ?`,
  );
  const due: RoutineRow[] = [];
  let offset = 0;
  while (due.length < args.limit) {
    const page = query
      .all(args.now, pageSize, offset)
      .map(requiredRoutineRow);
    if (page.length === 0) break;
    offset += page.length;
    for (const row of page) {
      if (!("error" in decodeRoutineRow(row))) due.push(row);
      if (due.length === args.limit) return due;
    }
    if (page.length < pageSize) break;
  }
  return due;
}

type ClaimScheduledRunResult =
  | { advanced: false }
  | { advanced: true; routine: RoutineRow; run: RoutineRunRow };

export function getRunningRoutineRun(
  db: Db,
  routineId: string,
): RoutineRunRow | null {
  return optionalRunRow(
    db
      .prepare(
        `SELECT
           ${ROUTINE_RUN_COLUMNS}
         FROM routine_runs
         WHERE routine_id = ? AND status = 'running'
         ORDER BY started_at DESC, id DESC
         LIMIT 1`,
      )
      .get(routineId),
  );
}

export function claimRoutineScheduledRun(
  db: Db,
  args: {
    routineId: string;
    expectedNextRunAt: number;
    newNextRunAt: number | null;
    now: number;
    skipReason?: string | null;
  },
): ClaimScheduledRunResult {
  return db.transaction((): ClaimScheduledRunResult => {
    const row = getRoutine(db, args.routineId);
    if (
      !row ||
      !row.enabled ||
      (row.triggerType !== "schedule" && row.triggerType !== "once") ||
      row.nextRunAt !== args.expectedNextRunAt
    ) {
      return { advanced: false };
    }
    if (getRunningRoutineRun(db, args.routineId)) {
      return { advanced: false };
    }
    const skip = args.skipReason != null;
    const updated = db
      .prepare(
        `UPDATE routines SET
           enabled = @enabled,
           next_run_at = @newNextRunAt,
           last_run_at = @now,
           run_count = run_count + 1,
           consecutive_failures = CASE
             WHEN @skip = 1 THEN 0
             ELSE consecutive_failures
           END,
           last_run_status = @lastRunStatus,
           last_error = CASE WHEN @skip = 1 THEN NULL ELSE last_error END,
           updated_at = @now
         WHERE id = @routineId AND next_run_at = @expectedNextRunAt
         RETURNING
           ${ROUTINE_COLUMNS}`,
      )
      .get({
        routineId: args.routineId,
        expectedNextRunAt: args.expectedNextRunAt,
        enabled: boolToInt(row.triggerType === "once" ? false : row.enabled),
        newNextRunAt: args.newNextRunAt,
        skip: boolToInt(skip),
        lastRunStatus: skip ? "skipped" : "running",
        now: args.now,
      });
    if (updated === undefined) return { advanced: false };
    const runId = createRoutineRunId();
    db.prepare(
      `INSERT INTO routine_runs (
         id, routine_id, thread_id, status, trigger, skip_reason,
         error, idempotency_key, scheduled_for, started_at,
         finished_at
       ) VALUES (
         @id, @routineId, NULL, @status, 'schedule', @skipReason,
         NULL, NULL, @scheduledFor, @startedAt, @finishedAt
       )`,
    ).run({
      id: runId,
      routineId: args.routineId,
      status: skip ? "skipped" : "running",
      skipReason: args.skipReason ?? null,
      scheduledFor: args.expectedNextRunAt,
      startedAt: args.now,
      finishedAt: skip ? args.now : null,
    });
    const run = getRoutineRun(db, runId);
    if (!run) throw new Error("failed to create routine run");
    return { advanced: true, routine: requiredRoutineRow(updated), run };
  })();
}

function recordRoutineFailure(
  db: Db,
  args: {
    routineId: string;
    retrySchedule: boolean;
    error: string;
    now: number;
  },
): { consecutiveFailures: number; paused: boolean; retryAt: number | null } {
  const routine = getRoutine(db, args.routineId);
  if (!routine) {
    return { consecutiveFailures: 0, paused: false, retryAt: null };
  }
  const consecutiveFailures = routine.consecutiveFailures + 1;
  const paused = consecutiveFailures >= ROUTINE_MAX_CONSECUTIVE_FAILURES;
  const retryAt =
    args.retrySchedule && routine.enabled && !paused
      ? args.now + routineRetryDelayMs(consecutiveFailures)
      : null;
  const lastError = paused
    ? `${args.error} (routine paused after ${consecutiveFailures} consecutive failures)`
    : args.error;
  db.prepare(
    `UPDATE routines SET
       enabled = CASE WHEN @paused = 1 THEN 0 ELSE enabled END,
       next_run_at = CASE
         WHEN @paused = 1 THEN NULL
         WHEN @retryAt IS NOT NULL THEN @retryAt
         ELSE next_run_at
       END,
       consecutive_failures = @consecutiveFailures,
       last_run_status = 'failed',
       last_error = @lastError,
       updated_at = @now
     WHERE id = @routineId`,
  ).run({
    routineId: args.routineId,
    paused: boolToInt(paused),
    retryAt,
    consecutiveFailures,
    lastError,
    now: args.now,
  });
  return { consecutiveFailures, paused, retryAt };
}

export function closeRoutineRun(
  db: Db,
  args: {
    runId: string;
    status: "succeeded" | "failed" | "skipped";
    skipReason?: string | null;
    error?: string | null;
    threadId?: string | null;
    now: number;
  },
): { run: RoutineRunRow; routineId: string } | null {
  return db.transaction(() => {
    const existing = getRoutineRun(db, args.runId);
    if (!existing || existing.status !== "running") return null;
    const settled = db
      .prepare(
        `UPDATE routine_runs SET
         status = @status,
         skip_reason = @skipReason,
         error = @error,
         thread_id = CASE WHEN @hasThreadId THEN @threadId ELSE thread_id END,
         finished_at = @now
       WHERE id = @runId AND status = 'running'`,
      )
      .run({
        runId: args.runId,
        status: args.status,
        skipReason: args.skipReason ?? null,
        error: args.error ?? null,
        hasThreadId: args.threadId === undefined ? 0 : 1,
        threadId: args.threadId ?? null,
        now: args.now,
      });
    if (settled.changes !== 1) return null;
    if (args.status === "failed") {
      recordRoutineFailure(db, {
        routineId: existing.routineId,
        retrySchedule: existing.trigger === "schedule",
        error: args.error ?? "Routine run failed",
        now: args.now,
      });
      db.prepare(
        `UPDATE routines SET
           last_run_thread_id = CASE
             WHEN @threadId IS NOT NULL THEN @threadId
             ELSE last_run_thread_id
           END
         WHERE id = @routineId`,
      ).run({
        routineId: existing.routineId,
        threadId: args.threadId ?? null,
      });
    } else {
      db.prepare(
        `UPDATE routines SET
           consecutive_failures = 0,
           last_run_status = @status,
           last_run_thread_id = CASE
             WHEN @threadId IS NOT NULL THEN @threadId
             ELSE last_run_thread_id
           END,
           last_error = NULL,
           updated_at = @now
         WHERE id = @routineId`,
      ).run({
        routineId: existing.routineId,
        status: args.status,
        threadId: args.threadId ?? null,
        now: args.now,
      });
    }
    const run = getRoutineRun(db, args.runId);
    if (!run) return null;
    return { run, routineId: run.routineId };
  })();
}

export function createManualRun(
  db: Db,
  args: {
    routineId: string;
    idempotencyKey?: string | null;
    trigger?: Extract<RoutineRunTrigger, "manual" | "webhook">;
    now: number;
  },
): { run: RoutineRunRow; deduped: boolean } {
  return db.transaction(() => {
    if (args.idempotencyKey) {
      const existing = optionalRunRow(
        db
          .prepare(
            `SELECT
               ${ROUTINE_RUN_COLUMNS}
             FROM routine_runs
             WHERE routine_id = ? AND idempotency_key = ?`,
          )
          .get(args.routineId, args.idempotencyKey),
      );
      if (existing) return { run: existing, deduped: true };
    }
    const running = getRunningRoutineRun(db, args.routineId);
    if (running) return { run: running, deduped: true };
    const runId = createRoutineRunId();
    db.prepare(
      `INSERT INTO routine_runs (
         id, routine_id, thread_id, status, trigger, skip_reason,
         error, idempotency_key, scheduled_for, started_at,
         finished_at
       ) VALUES (
         @id, @routineId, NULL, 'running', @trigger, NULL,
         NULL, @idempotencyKey, @now, @now, NULL
       )`,
    ).run({
      id: runId,
      routineId: args.routineId,
      trigger: args.trigger ?? "manual",
      idempotencyKey: args.idempotencyKey ?? null,
      now: args.now,
    });
    const run = getRoutineRun(db, runId);
    if (!run) throw new Error("failed to create manual run");
    return { run, deduped: false };
  })();
}

function getRoutineRun(db: Db, id: string): RoutineRunRow | null {
  return optionalRunRow(
    db
      .prepare(
        `SELECT
           ${ROUTINE_RUN_COLUMNS}
         FROM routine_runs WHERE id = ?`,
      )
      .get(id),
  );
}

export function setRoutineRunThread(
  db: Db,
  args: { runId: string; threadId: string },
): RoutineRunRow | null {
  db.prepare(`UPDATE routine_runs SET thread_id = ? WHERE id = ?`).run(
    args.threadId,
    args.runId,
  );
  return getRoutineRun(db, args.runId);
}

export function markRoutineThread(
  db: Db,
  args: { threadId: string; routineId: string; runId: string; now: number },
): void {
  db.prepare(
    `INSERT OR REPLACE INTO routine_thread_marks (
       thread_id, routine_id, run_id, created_at
     ) VALUES (?, ?, ?, ?)`,
  ).run(args.threadId, args.routineId, args.runId, args.now);
}

export function isRoutineSpawnedThread(db: Db, threadId: string): boolean {
  return (
    db
      .prepare(
        `SELECT thread_id FROM routine_thread_marks WHERE thread_id = ? LIMIT 1`,
      )
      .get(threadId) !== undefined ||
    db
      .prepare(`SELECT id FROM routine_runs WHERE thread_id = ? LIMIT 1`)
      .get(threadId) !== undefined
  );
}

export function listRunningRoutineRuns(db: Db): RoutineRunRow[] {
  return db
    .prepare(
      `SELECT
           ${ROUTINE_RUN_COLUMNS}
         FROM routine_runs
         WHERE status = 'running'
         ORDER BY started_at ASC, id ASC`,
    )
    .all() as RoutineRunRow[];
}

export function listRunningRoutineRunsByThread(
  db: Db,
  threadId: string,
): RoutineRunRow[] {
  return db
    .prepare(
      `SELECT
           ${ROUTINE_RUN_COLUMNS}
         FROM routine_runs
         WHERE thread_id = ? AND status = 'running'
         ORDER BY started_at DESC, id DESC`,
    )
    .all(threadId) as RoutineRunRow[];
}

export function listRoutineRuns(
  db: Db,
  args: {
    routineId: string;
    limit: number;
    cursor?: { startedAt: number; id: string } | null;
  },
): RoutineRunRow[] {
  const rows = args.cursor
    ? db
        .prepare(
          `SELECT
             ${ROUTINE_RUN_COLUMNS}
           FROM routine_runs
           WHERE routine_id = ?
             AND (started_at < ? OR (started_at = ? AND id < ?))
           ORDER BY started_at DESC, id DESC
           LIMIT ?`,
        )
        .all(
          args.routineId,
          args.cursor.startedAt,
          args.cursor.startedAt,
          args.cursor.id,
          args.limit,
        )
    : db
        .prepare(
          `SELECT
             ${ROUTINE_RUN_COLUMNS}
           FROM routine_runs
           WHERE routine_id = ?
           ORDER BY started_at DESC, id DESC
           LIMIT ?`,
        )
        .all(args.routineId, args.limit);
  return rows.map(requiredRunRow);
}

export function disableRoutinesForTargetThread(
  db: Db,
  args: { threadId: string; error: string; now: number },
): RoutineRow[] {
  return db
    .prepare(
      `UPDATE routines SET
         enabled = 0,
         next_run_at = NULL,
         last_error = @error,
         updated_at = @now
       WHERE target_thread_id = @threadId AND enabled = 1
       RETURNING
         ${ROUTINE_COLUMNS}`,
    )
    .all(args)
    .map(requiredRoutineRow);
}

export interface RoutineWebhookRow {
  routineId: string;
  signatureSecret: string;
  createdAt: number;
  rotatedAt: number;
}

export function getRoutineWebhook(
  db: Db,
  routineId: string,
): RoutineWebhookRow | null {
  const row = db
    .prepare(
      `SELECT routine_id AS routineId,
              signature_secret AS signatureSecret,
              created_at AS createdAt, rotated_at AS rotatedAt
         FROM routine_webhooks WHERE routine_id = ?`,
    )
    .get(routineId);
  return row === undefined ? null : (row as RoutineWebhookRow);
}

/** Creates a routine's webhook secret, or replaces it on rotation. */
export function upsertRoutineWebhook(
  db: Db,
  args: { routineId: string; signatureSecret: string; now: number },
): RoutineWebhookRow {
  db.prepare(
    `INSERT INTO routine_webhooks (
       routine_id, signature_secret, created_at, rotated_at
     ) VALUES (@routineId, @signatureSecret, @now, @now)
     ON CONFLICT(routine_id) DO UPDATE SET
       signature_secret = excluded.signature_secret,
       rotated_at = excluded.rotated_at`,
  ).run(args);
  const row = getRoutineWebhook(db, args.routineId);
  if (!row) throw new Error("failed to store routine webhook");
  return row;
}

export function deleteRoutineWebhookState(db: Db, routineId: string): void {
  db.prepare(`DELETE FROM routine_webhooks WHERE routine_id = ?`).run(routineId);
  db.prepare(
    `DELETE FROM routine_webhook_deliveries WHERE routine_id = ?`,
  ).run(routineId);
  db.prepare(`DELETE FROM routine_webhook_dedupe WHERE routine_id = ?`).run(
    routineId,
  );
}

export interface RoutineWebhookDeliveryRow {
  id: string;
  routineId: string;
  receivedAt: number;
  status: RoutineWebhookDeliveryStatus;
  httpStatus: number;
  reason: string | null;
  runId: string | null;
  dedupeKey: string | null;
  prompt: string | null;
  headers: string | null;
  body: string | null;
  bodyBytes: number;
}

export function insertWebhookDelivery(
  db: Db,
  delivery: Omit<RoutineWebhookDeliveryRow, "id">,
  retain: number,
): RoutineWebhookDeliveryRow {
  const id = createWebhookDeliveryId();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO routine_webhook_deliveries (
         id, routine_id, received_at, status, http_status, reason, run_id,
         dedupe_key, prompt, headers, body, body_bytes
       ) VALUES (
         @id, @routineId, @receivedAt, @status, @httpStatus, @reason, @runId,
         @dedupeKey, @prompt, @headers, @body, @bodyBytes
       )`,
    ).run({ id, ...delivery });
    db.prepare(
      `DELETE FROM routine_webhook_deliveries
        WHERE routine_id = @routineId
          AND id NOT IN (
            SELECT id FROM routine_webhook_deliveries
             WHERE routine_id = @routineId
             ORDER BY received_at DESC, id DESC
             LIMIT @retain
          )`,
    ).run({ routineId: delivery.routineId, retain });
  })();
  return { id, ...delivery };
}

export function listWebhookDeliveries(
  db: Db,
  args: { routineId: string; limit: number },
): RoutineWebhookDeliveryRow[] {
  return db
    .prepare(
      `SELECT id, routine_id AS routineId, received_at AS receivedAt, status,
              http_status AS httpStatus, reason, run_id AS runId,
              dedupe_key AS dedupeKey, prompt, headers, body,
              body_bytes AS bodyBytes
         FROM routine_webhook_deliveries
        WHERE routine_id = ?
        ORDER BY received_at DESC, id DESC
        LIMIT ?`,
    )
    .all(args.routineId, args.limit) as RoutineWebhookDeliveryRow[];
}

/** Returns the run id recorded for a live dedupe key, if any. */
export function findWebhookDedupe(
  db: Db,
  args: { routineId: string; dedupeKey: string; now: number },
): { runId: string | null } | null {
  db.prepare(`DELETE FROM routine_webhook_dedupe WHERE expires_at <= ?`).run(
    args.now,
  );
  const row = db
    .prepare(
      `SELECT run_id AS runId FROM routine_webhook_dedupe
        WHERE routine_id = ? AND dedupe_key = ?`,
    )
    .get(args.routineId, args.dedupeKey);
  return row === undefined ? null : (row as { runId: string | null });
}

export function recordWebhookDedupe(
  db: Db,
  args: { routineId: string; dedupeKey: string; runId: string; expiresAt: number },
): void {
  db.prepare(
    `INSERT OR REPLACE INTO routine_webhook_dedupe (
       routine_id, dedupe_key, run_id, expires_at
     ) VALUES (?, ?, ?, ?)`,
  ).run(args.routineId, args.dedupeKey, args.runId, args.expiresAt);
}
