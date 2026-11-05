import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import type { PluginCliRegistration } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  claimRoutineScheduledRun,
  closeRoutineRun,
  createRoutine,
  createManualRun,
  decodeRoutineRow,
  getRoutine,
  toRoutineResponse,
  getRunningRoutineRun,
  listRoutinesForProject,
  listDueRoutines,
  listRoutineRuns,
  migrations,
  setRoutineEnabled,
  setRoutineRunThread,
  ROUTINE_RETRY_BASE_MS,
  type Db,
} from "./data.js";
import { ingestLegacyImport } from "./legacy-import.js";
import {
  computeInitialNextRunAt,
  computeNextScheduledTime,
  validateOnceDefinition,
} from "./schedule-helpers.js";
import { reconcileRunningRoutineRuns } from "./run.js";
import { sweepDueRoutines } from "./sweep.js";
import { createRoutineService } from "./service.js";
import { registerRoutineCli } from "./cli.js";

function createTestDb(): Db {
  const db = new Database(":memory:");
  for (const migration of migrations) db.exec(migration);
  return db;
}

function createScheduledRoutine(
  db: Db,
  nextRunAt: number,
  id = "auto_test",
) {
  return createRoutine(db, {
    id,
    projectId: "proj_test",
    name: "Test",
    enabled: true,
    trigger: {
      triggerType: "schedule",
      cron: "* * * * *",
      timezone: "UTC",
    },
    execution: {
      mode: "agent",
      prompt: "do it",
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
      environment: { type: "project-default" },
    },
    origin: "human",
    createdByThreadId: null,
    nextRunAt,
  });
}

function createOnceRoutine(db: Db, nextRunAt: number, id = "auto_once") {
  return createRoutine(db, {
    id,
    projectId: "proj_test",
    name: "Once",
    enabled: true,
    trigger: {
      triggerType: "once",
      runAt: nextRunAt,
    },
    execution: {
      mode: "agent",
      prompt: "do it once",
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
      environment: { type: "project-default" },
    },
    origin: "human",
    createdByThreadId: null,
    nextRunAt,
  });
}

function legacyRoutineRow(
  overrides: {
    execution?: string;
    runMode?: "agent" | "script";
    targetThreadId?: string | null;
    triggerType?: "schedule" | "once";
  } = {},
) {
  return {
    id: "auto_legacy",
    projectId: "proj_test",
    targetThreadId: null,
    name: "Legacy",
    enabled: true,
    triggerType: "schedule" as const,
    triggerConfig: JSON.stringify({
      triggerType: "schedule",
      cron: "* * * * *",
      timezone: "UTC",
    }),
    runMode: "agent" as const,
    execution: JSON.stringify({
      mode: "agent",
      prompt: "legacy",
      providerId: "codex",
      model: "gpt-5",
      permissionMode: "readonly",
    }),
    environment: JSON.stringify({ type: "project-default" }),
    autoArchive: false,
    origin: "human" as const,
    createdByThreadId: null,
    nextRunAt: 1000,
    lastRunAt: null,
    runCount: 1,
    lastRunStatus: "succeeded" as const,
    lastRunThreadId: "thr_legacy",
    lastError: null,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function createRoutineServiceBb() {
  return {
    sdk: {
      system: {
        config: async (): Promise<{ primaryHostId: string | null }> => ({
          primaryHostId: "host_server",
        }),
      },
      projects: {
        get: async ({ projectId }: { projectId: string }) => {
          const personal = projectId === "proj_personal";
          const remoteOnly = projectId === "proj_remote";
          const sources = personal
            ? []
            : [
                {
                  id: `psrc_${projectId}`,
                  projectId,
                  type: "local_path" as const,
                  hostId: remoteOnly ? "host_remote" : "host_server",
                  path: remoteOnly ? "/remote/project" : "/server/project",
                  isDefault: true,
                  createdAt: 1,
                  updatedAt: 1,
                },
              ];
          return {
            id: projectId,
            kind: personal ? ("personal" as const) : ("standard" as const),
            name: personal ? "Personal" : "Test Project",
            gitRemoteUrl: null,
            createdAt: 1,
            updatedAt: 1,
            sources,
          };
        },
        list: async () => [],
      },
      providers: {
        list: async () =>
          [
            {
              id: "codex",
              capabilities: {
                permissionModes: ["accept-edits", "auto", "full"],
              },
            },
          ] as never,
      },
      threads: {
        get: async () => {
          throw new Error("not expected");
        },
        send: async () => {
          throw new Error("not expected");
        },
        spawn: async () => {
          throw new Error("not expected");
        },
      },
    },
    realtime: { publish: () => undefined },
    log: {
      debug: () => undefined,
      error: () => undefined,
      info: () => undefined,
      warn: () => undefined,
    },
  };
}

describe("data migrations", () => {
  it("migrates stored agent routines to current permission modes", () => {
    const db = new Database(":memory:");
    db.exec(migrations[0] ?? "");
    const insert = db.prepare(
      `INSERT INTO routines (
         id, project_id, name, enabled, trigger_type, trigger_config,
         run_mode, execution, origin, created_at, updated_at
       ) VALUES (?, 'proj_test', ?, 1, 'schedule', ?, 'agent', ?, 'human', 1, 1)`,
    );
    const trigger = JSON.stringify({
      triggerType: "schedule",
      cron: "* * * * *",
      timezone: "UTC",
    });
    for (const mode of ["workspace-write", "readonly"]) {
      insert.run(
        `auto_${mode}`,
        mode,
        trigger,
        JSON.stringify({
          mode: "agent",
          prompt: "legacy",
          providerId: "codex",
          model: "gpt-5",
          permissionMode: mode,
          environment: { type: "project-default" },
        }),
      );
    }

    db.exec(migrations[1] ?? "");

    const modes = db
      .prepare<[], { permissionMode: string }>(
        `SELECT json_extract(execution, '$.permissionMode') AS permissionMode
         FROM routines ORDER BY id`,
      )
      .all()
      .map((row) => row.permissionMode);
    expect(modes).toEqual(["accept-edits", "accept-edits"]);
  });

  it("settles older duplicate running rows so single-flight can be introduced on history", () => {
    const db = new Database(":memory:");
    db.exec(migrations[0] ?? "");
    db.prepare(
      `INSERT INTO routines (
         id, project_id, name, trigger_type, trigger_config, run_mode,
         execution, origin, created_at, updated_at
       ) VALUES (
         'auto_once', 'proj_test', 'Once', 'once', '{}', 'agent', '{}',
         'human', 1, 1
       )`,
    ).run();
    const insertRun = db.prepare(
      `INSERT INTO routine_runs (
         id, routine_id, run_mode, status, trigger, scheduled_for, started_at
       ) VALUES (?, 'auto_once', 'agent', 'running', 'manual', 1000, ?)`,
    );
    insertRun.run("run_first", 1000);
    insertRun.run("run_second", 1001);
    insertRun.run("run_third", 1001);

    db.transaction(() => {
      for (const migration of migrations.slice(1)) db.exec(migration);
    })();

    const rows = db
      .prepare(
        `SELECT id, status, skip_reason AS skipReason, finished_at AS finishedAt
           FROM routine_runs ORDER BY id`,
      )
      .all() as Array<{
      id: string;
      status: string;
      skipReason: string | null;
      finishedAt: number | null;
    }>;
    expect(rows.map((row) => [row.id, row.status])).toEqual([
      ["run_first", "skipped"],
      ["run_second", "skipped"],
      ["run_third", "running"],
    ]);
    expect(rows[0]!.skipReason).toMatch(/single-flight/);
    expect(rows[0]!.finishedAt).not.toBeNull();
    const insertCurrentRun = db.prepare(
      `INSERT INTO routine_runs (
         id, routine_id, status, trigger, scheduled_for, started_at
       ) VALUES (?, 'auto_once', 'running', 'manual', 1000, ?)`,
    );
    expect(() => insertCurrentRun.run("run_fourth", 2000)).toThrow(/UNIQUE/);
  });

  it("signs every webhook: unsigned routines get the GitHub check and a generated secret", () => {
    const db = new Database(":memory:");
    for (const migration of migrations.slice(0, 5)) db.exec(migration);
    const execution = JSON.stringify({
      mode: "agent",
      prompt: "do it",
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      permissionMode: "accept-edits",
      environment: { type: "project-default" },
    });
    const insertRoutine = db.prepare(
      `INSERT INTO routines (
         id, project_id, name, enabled, trigger_type, trigger_config,
         execution, origin, created_at, updated_at
       ) VALUES (?, 'proj_test', ?, 1, 'webhook', ?, ?, 'human', 1, 1)`,
    );
    insertRoutine.run(
      "auto_open",
      "Open",
      JSON.stringify({ triggerType: "webhook", signature: { type: "none" }, filters: [] }),
      execution,
    );
    insertRoutine.run(
      "auto_signed",
      "Signed",
      JSON.stringify({ triggerType: "webhook", signature: { type: "github" }, filters: [] }),
      execution,
    );
    const insertWebhook = db.prepare(
      `INSERT INTO routine_webhooks (
         routine_id, token, signature_secret, created_at, rotated_at
       ) VALUES (?, ?, ?, 1, 1)`,
    );
    insertWebhook.run("auto_open", "url-key-1", null);
    insertWebhook.run("auto_signed", "url-key-2", "kept-secret-0123456789");

    db.transaction(() => {
      for (const migration of migrations.slice(5, 6)) db.exec(migration);
    })();

    for (const id of ["auto_open", "auto_signed"]) {
      const config = JSON.parse(
        (db.prepare("SELECT trigger_config AS c FROM routines WHERE id = ?").get(id) as { c: string }).c,
      ) as { signature?: unknown };
      expect(config.signature).toEqual({ type: "github" });
    }
    db.transaction(() => {
      for (const migration of migrations.slice(6)) db.exec(migration);
    })();

    for (const id of ["auto_open", "auto_signed"]) {
      const row = getRoutine(db, id);
      expect(row).not.toBeNull();
      expect(toRoutineResponse(row!).trigger).toEqual({
        triggerType: "webhook",
        filters: [],
      });
    }
    const secrets = Object.fromEntries(
      (
        db
          .prepare(
            "SELECT routine_id AS id, signature_secret AS secret FROM routine_webhooks",
          )
          .all() as Array<{ id: string; secret: string }>
      ).map((row) => [row.id, row.secret]),
    );
    expect(secrets.auto_open).toMatch(/^[0-9a-f]{64}$/u);
    expect(secrets.auto_signed).toBe("kept-secret-0123456789");
    const columns = (
      db.prepare("PRAGMA table_info(routine_webhooks)").all() as Array<{ name: string }>
    ).map((column) => column.name);
    expect(columns).not.toContain("token");
  });

  it("removes script routines and script-only columns when upgrading to agent-only routines", () => {
    const db = new Database(":memory:");
    for (const migration of migrations.slice(0, 4)) db.exec(migration);
    const insertRoutine = db.prepare(
      `INSERT INTO routines (
         id, project_id, name, enabled, trigger_type, trigger_config,
         run_mode, execution, origin, created_at, updated_at
       ) VALUES (?, 'proj_test', ?, 1, 'schedule', ?, ?, ?, 'human', 1, 1)`,
    );
    const trigger = JSON.stringify({
      triggerType: "schedule",
      cron: "* * * * *",
      timezone: "UTC",
    });
    insertRoutine.run(
      "auto_agent",
      "Agent",
      trigger,
      "agent",
      JSON.stringify({
        mode: "agent",
        prompt: "do it",
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
        environment: { type: "project-default" },
      }),
    );
    insertRoutine.run(
      "auto_script",
      "Script",
      trigger,
      "script",
      JSON.stringify({
        mode: "script",
        scriptFile: "script.sh",
        timeoutMs: 120_000,
      }),
    );
    const insertRun = db.prepare(
      `INSERT INTO routine_runs (
         id, routine_id, run_mode, status, trigger, output, exit_code,
         scheduled_for, started_at, finished_at
       ) VALUES (?, ?, ?, 'succeeded', 'schedule', ?, ?, 1000, 1000, 1001)`,
    );
    insertRun.run("run_agent", "auto_agent", "agent", null, null);
    insertRun.run("run_script", "auto_script", "script", "ok\n", 0);

    db.transaction(() => {
      for (const migration of migrations.slice(4)) db.exec(migration);
    })();

    expect(
      db.prepare("SELECT id FROM routines ORDER BY id").all(),
    ).toEqual([{ id: "auto_agent" }]);
    expect(
      db.prepare("SELECT id, routine_id AS routineId FROM routine_runs").all(),
    ).toEqual([{ id: "run_agent", routineId: "auto_agent" }]);
    expect(getRoutine(db, "auto_agent")).toMatchObject({
      id: "auto_agent",
      name: "Agent",
    });
    const columns = (table: string) =>
      (
        db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
          name: string;
        }>
      ).map((column) => column.name);
    expect(columns("routines")).not.toContain("run_mode");
    for (const dropped of ["run_mode", "output", "exit_code"]) {
      expect(columns("routine_runs")).not.toContain(dropped);
    }
  });
});

describe("startup reconciliation", () => {
  function reconcileBb(threads: {
    get: (args: { threadId: string }) => Promise<unknown>;
  }) {
    const published: unknown[] = [];
    return {
      bb: {
        sdk: {
          threads: {
            get: threads.get,
            send: async () => {
              throw new Error("not expected");
            },
            spawn: async () => {
              throw new Error("not expected");
            },
          },
        },
        realtime: {
          publish: (...args: unknown[]) => void published.push(args),
        },
        log: {
          debug: () => undefined,
          error: () => undefined,
          info: () => undefined,
          warn: () => undefined,
        },
      },
      published,
    };
  }

  function thread(
    threadId: string,
    status: "idle" | "pending" | "active" | "starting" | "stopping" | "error",
    extra: { deletedAt?: number | null; archivedAt?: number | null } = {},
  ) {
    return {
      id: threadId,
      status,
      deletedAt: extra.deletedAt ?? null,
      archivedAt: extra.archivedAt ?? null,
    };
  }

  it("settles threadless agent runs as interrupted", async () => {
    const db = createTestDb();
    const agent = createScheduledRoutine(db, 0, "auto_agent");
    const agentRun = createManualRun(db, {
      routineId: agent.id,
      now: 1000,
    }).run;
    const { bb, published } = reconcileBb({
      get: async () => {
        throw new Error("no thread should be asked about");
      },
    });
    await reconcileRunningRoutineRuns(bb, db);
    const settled = listRoutineRuns(db, {
      routineId: agentRun.routineId,
      limit: 10,
    })[0]!;
    expect(settled.status).toBe("skipped");
    expect(settled.skipReason).toMatch(/interrupted/);
    expect(settled.finishedAt).not.toBeNull();
    expect(getRunningRoutineRun(db, agentRun.routineId)).toBeNull();
    expect(published.length).toBeGreaterThan(0);
  });

  it("settles agent runs by their thread's state and leaves live threads alone", async () => {
    const db = createTestDb();
    const cases = [
      {
        id: "auto_idle",
        thread: thread("thr_idle", "idle"),
        status: "succeeded",
      },
      {
        id: "auto_error",
        thread: thread("thr_error", "error"),
        status: "failed",
      },
      {
        id: "auto_active",
        thread: thread("thr_active", "active"),
        status: "running",
      },
      {
        id: "auto_starting",
        thread: thread("thr_starting", "starting"),
        status: "running",
      },
      {
        id: "auto_pending",
        thread: thread("thr_pending", "pending"),
        status: "running",
      },
      {
        id: "auto_archived",
        thread: thread("thr_archived", "idle", { archivedAt: 5 }),
        status: "skipped",
      },
      { id: "auto_gone", thread: null, status: "skipped" },
      { id: "auto_unreachable", thread: "boom", status: "running" },
    ] as const;
    const threads = new Map<string, unknown>();
    for (const testCase of cases) {
      const routine = createScheduledRoutine(db, 0, testCase.id);
      const run = createManualRun(db, {
        routineId: routine.id,
          now: 1000,
      }).run;
      const threadId = `thr_${testCase.id.slice("auto_".length)}`;
      setRoutineRunThread(db, { runId: run.id, threadId });
      threads.set(threadId, testCase.thread);
    }
    const { bb } = reconcileBb({
      get: async ({ threadId }) => {
        const value = threads.get(threadId);
        if (value === null) {
          throw Object.assign(new Error("not found"), { status: 404 });
        }
        if (value === "boom") throw new Error("connection refused");
        return value;
      },
    });
    await reconcileRunningRoutineRuns(bb, db);
    for (const testCase of cases) {
      const run = listRoutineRuns(db, {
        routineId: testCase.id,
        limit: 10,
      })[0]!;
      expect([testCase.id, run.status]).toEqual([testCase.id, testCase.status]);
    }
    expect(getRoutine(db, "auto_error")!.consecutiveFailures).toBe(1);
    expect(getRoutine(db, "auto_gone")!.consecutiveFailures).toBe(0);
  });
});

describe("schedule helpers", () => {
  it.each([
    [
      "0 9 * * *",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T14:00:00.000Z",
    ],
    [
      "0 3 * * *",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T08:00:00.000Z",
    ],
    [
      "0 1 * * *",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T07:00:00.000Z",
    ],
    [
      "0 9 * * *",
      "America/New_York",
      "2027-03-13T16:00:00Z",
      "2027-03-14T13:00:00.000Z",
    ],
    [
      "0 9 * * *",
      "Europe/London",
      "2027-03-27T16:00:00Z",
      "2027-03-28T08:00:00.000Z",
    ],
    [
      "0 9 * * 0",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T14:00:00.000Z",
    ],
  ])(
    "keeps the spring-forward run for %s in %s",
    (cron, timezone, now, expected) => {
      const next = computeNextScheduledTime({
        cron,
        timezone,
        now: Date.parse(now),
      });
      expect(new Date(next).toISOString()).toBe(expected);
    },
  );

  it("validates and computes once triggers", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(() => validateOnceDefinition({ runAt: now, now })).toThrow(
      "One-shot run time must be in the future",
    );
    expect(
      computeInitialNextRunAt({
        trigger: { triggerType: "once", runAt: now + 1_000 },
        enabled: true,
        now,
      }),
    ).toBe(now + 1_000);
    expect(
      computeInitialNextRunAt({
        trigger: { triggerType: "once", runAt: now + 1_000 },
        enabled: false,
        now,
      }),
    ).toBeNull();
  });
});

describe("routine data access", () => {
  it("CAS claims a scheduled run only once", () => {
    const db = createTestDb();
    createScheduledRoutine(db, 1000);
    const first = claimRoutineScheduledRun(db, {
      routineId: "auto_test",
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    const second = claimRoutineScheduledRun(db, {
      routineId: "auto_test",
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    expect(first.advanced).toBe(true);
    expect(second.advanced).toBe(false);
    expect(
      listRoutineRuns(db, { routineId: "auto_test", limit: 10 }),
    ).toHaveLength(1);
  });

  it("settles a running routine exactly once", () => {
    const db = createTestDb();
    const routine = createScheduledRoutine(db, 1000);
    const claim = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");

    const first = closeRoutineRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "first failure",
      now: 1001,
    });
    const duplicate = closeRoutineRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "duplicate failure",
      now: 1002,
    });

    expect(first?.run.status).toBe("failed");
    expect(duplicate).toBeNull();
    expect(getRoutine(db, routine.id)?.consecutiveFailures).toBe(1);
    expect(getRoutine(db, routine.id)?.nextRunAt).toBe(
      1001 + ROUTINE_RETRY_BASE_MS,
    );
    expect(first?.run.error).toBe("first failure");
  });

  it("does not re-enable a manually paused routine after failure", () => {
    const db = createTestDb();
    const routine = createScheduledRoutine(db, 1000);
    const claim = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");
    setRoutineEnabled(db, {
      projectId: routine.projectId,
      routineId: routine.id,
      enabled: false,
      nextRunAt: null,
    });

    closeRoutineRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "failed after pause",
      now: 1001,
    });

    expect(getRoutine(db, routine.id)?.enabled).toBe(false);
    expect(getRoutine(db, routine.id)?.nextRunAt).toBeNull();
  });

  it("auto-pauses after three consecutive scheduled failures", () => {
    const db = createTestDb();
    const routine = createScheduledRoutine(db, 1000);
    let expectedNextRunAt = 1000;

    for (let failure = 1; failure <= 3; failure += 1) {
      const advancedNextRunAt = expectedNextRunAt + 60_000;
      const claim = claimRoutineScheduledRun(db, {
        routineId: routine.id,
        expectedNextRunAt,
        newNextRunAt: advancedNextRunAt,
        now: expectedNextRunAt,
      });
      if (!claim.advanced) throw new Error(`claim ${failure} failed`);
      const failedAt = expectedNextRunAt + 1;
      closeRoutineRun(db, {
        runId: claim.run.id,
        status: "failed",
        error: `dispatch failed ${failure}`,
        now: failedAt,
      });
      const current = getRoutine(db, routine.id);
      expect(current?.consecutiveFailures).toBe(failure);
      if (failure < 3) {
        expectedNextRunAt =
          failedAt + ROUTINE_RETRY_BASE_MS * 2 ** (failure - 1);
        expect(current?.enabled).toBe(true);
        expect(current?.nextRunAt).toBe(expectedNextRunAt);
      } else {
        expect(current?.enabled).toBe(false);
        expect(current?.nextRunAt).toBeNull();
        expect(current?.lastError).toContain(
          "paused after 3 consecutive failures",
        );
      }
    }
  });

  it("enforces one running execution per routine", () => {
    const db = createTestDb();
    const routine = createScheduledRoutine(db, 1000);
    const first = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!first.advanced) throw new Error("first claim failed");

    const overlapping = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: 2000,
      newNextRunAt: 3000,
      now: 2000,
    });
    const manual = createManualRun(db, {
      routineId: routine.id,
      now: 2000,
    });

    expect(overlapping.advanced).toBe(false);
    expect(manual.deduped).toBe(true);
    expect(manual.run.id).toBe(first.run.id);
    expect(getRunningRoutineRun(db, routine.id)?.id).toBe(first.run.id);
  });

  it("resets consecutive failures after a successful run", () => {
    const db = createTestDb();
    const routine = createScheduledRoutine(db, 1000);
    const first = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!first.advanced) throw new Error("first claim failed");
    closeRoutineRun(db, {
      runId: first.run.id,
      status: "failed",
      error: "dispatch failed",
      now: 1001,
    });
    const retryAt = getRoutine(db, routine.id)?.nextRunAt;
    if (retryAt === null || retryAt === undefined) {
      throw new Error("retry was not scheduled");
    }
    const retry = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: retryAt,
      newNextRunAt: retryAt + 60_000,
      now: retryAt,
    });
    if (!retry.advanced) throw new Error("retry claim failed");
    closeRoutineRun(db, {
      runId: retry.run.id,
      status: "succeeded",
      now: retryAt + 1,
    });

    expect(getRoutine(db, routine.id)?.consecutiveFailures).toBe(0);
  });

  it("resets consecutive failures when a scheduled tick is skipped", () => {
    const db = createTestDb();
    const routine = createScheduledRoutine(db, 1000);
    const failed = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: 1000,
      newNextRunAt: 2000,
      now: 1000,
    });
    if (!failed.advanced) throw new Error("claim failed");
    closeRoutineRun(db, {
      runId: failed.run.id,
      status: "failed",
      error: "transient failure",
      now: 1001,
    });
    const retryAt = getRoutine(db, routine.id)?.nextRunAt;
    if (retryAt === null || retryAt === undefined) {
      throw new Error("retry was not scheduled");
    }

    const skipped = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: retryAt,
      newNextRunAt: retryAt + 60_000,
      skipReason: "nothing to do",
      now: retryAt,
    });

    expect(skipped.advanced).toBe(true);
    expect(skipped.advanced && skipped.run.status).toBe("skipped");
    expect(getRoutine(db, routine.id)?.consecutiveFailures).toBe(0);
    expect(getRoutine(db, routine.id)?.lastError).toBeNull();
  });

  it("does not re-arm one-shot routines after dispatch failure", () => {
    const db = createTestDb();
    const routine = createOnceRoutine(db, 1000);
    const claim = claimRoutineScheduledRun(db, {
      routineId: routine.id,
      expectedNextRunAt: 1000,
      newNextRunAt: null,
      now: 1000,
    });
    if (!claim.advanced) throw new Error("claim failed");
    closeRoutineRun(db, {
      runId: claim.run.id,
      status: "failed",
      error: "dispatch failed",
      now: 1001,
    });
    const restored = getRoutine(db, routine.id);
    expect(restored?.enabled).toBe(false);
    expect(restored?.nextRunAt).toBeNull();
    expect(restored?.runCount).toBe(1);
    expect(restored?.consecutiveFailures).toBe(1);
    expect(restored?.lastRunStatus).toBe("failed");
  });

  it.each([1000, 2000])(
    "leaves undispatched agent routines unchanged when next due at %s",
    async (nextRunAt) => {
      const db = createTestDb();
      const routine = createScheduledRoutine(db, nextRunAt);
      const bb = {
        sdk: {
          hosts: {
            list: vi.fn(async () => {
              return [
                {
                  id: "host_test",
                  name: "host",
                  status: "disconnected",
                  lastSeenAt: null,
                  createdAt: 1,
                  updatedAt: 1,
                },
              ];
            }),
          },
          projects: {
            get: async () => {
              throw new Error("not expected");
            },
          },
          system: {
            config: async () => {
              throw new Error("not expected");
            },
          },
          threads: {
            get: async () => {
              throw new Error("not expected");
            },
            send: async () => {
              throw new Error("not expected");
            },
            spawn: async () => {
              throw new Error("not expected");
            },
          },
        },
        realtime: { publish: () => undefined },
        log: {
          debug: () => undefined,
          error: () => undefined,
          info: () => undefined,
          warn: () => undefined,
        },
      };

      await sweepDueRoutines(bb, db, { now: 1000 });

      expect(bb.sdk.hosts.list).toHaveBeenCalledTimes(nextRunAt > 1000 ? 0 : 1);
      expect(getRoutine(db, routine.id)?.runCount).toBe(0);
      expect(
        listRoutineRuns(db, { routineId: routine.id, limit: 10 }),
      ).toHaveLength(0);
    },
  );

  it("does not repeatedly select degraded agent executions for sweeping", () => {
    const db = createTestDb();
    const emptyPrompt = createScheduledRoutine(db, 1000, "auto_empty");
    const invalidJson = createScheduledRoutine(db, 1000, "auto_invalid");
    const healthy = createScheduledRoutine(db, 1000, "auto_healthy");
    db.prepare("UPDATE routines SET execution = ? WHERE id = ?").run(
      JSON.stringify({
        mode: "agent",
        prompt: "",
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
        environment: { type: "project-default" },
      }),
      emptyPrompt.id,
    );
    db.prepare("UPDATE routines SET execution = ? WHERE id = ?").run(
      "not json",
      invalidJson.id,
    );

    expect(
      listDueRoutines(db, { now: 1000, limit: 100 }).map(
        (routine) => routine.id,
      ),
    ).toEqual([healthy.id]);
    expect(getRoutine(db, emptyPrompt.id)).toMatchObject({
      enabled: true,
      nextRunAt: 1000,
    });
    expect(getRoutine(db, invalidJson.id)).toMatchObject({
      enabled: true,
      nextRunAt: 1000,
    });
  });

  it("finds healthy due work after a full batch of malformed rows", () => {
    const db = createTestDb();
    const updateExecution = db.prepare(
      "UPDATE routines SET execution = ?, created_at = 1 WHERE id = ?",
    );
    for (let index = 0; index < 100; index += 1) {
      const id = `auto_invalid_${index.toString().padStart(3, "0")}`;
      createScheduledRoutine(db, 1000, id);
      updateExecution.run(
        JSON.stringify({ mode: "agent", prompt: "incomplete" }),
        id,
      );
    }
    const healthy = createScheduledRoutine(db, 1000, "auto_healthy");
    db.prepare("UPDATE routines SET created_at = 2 WHERE id = ?").run(
      healthy.id,
    );

    expect(
      listDueRoutines(db, { now: 1000, limit: 100 }).map(
        (routine) => routine.id,
      ),
    ).toEqual([healthy.id]);
  });

  it("rejects denormalized fields that disagree with stored JSON", () => {
    const mismatches = [
      "UPDATE routines SET trigger_type = 'once' WHERE id = ?",
      "UPDATE routines SET target_thread_id = 'thr_other' WHERE id = ?",
    ];

    for (const mismatch of mismatches) {
      const db = createTestDb();
      const routine = createScheduledRoutine(db, 1000);
      db.prepare(mismatch).run(routine.id);
      const row = getRoutine(db, routine.id);
      expect(row).not.toBeNull();
      if (row === null) throw new Error("Expected stored routine");

      expect(decodeRoutineRow(row).routine).toEqual({
        id: routine.id,
        projectId: routine.projectId,
        name: routine.name,
        problem: "invalid-stored-data",
      });
    }
  });

  it("dedupes manual runs by idempotency key", () => {
    const db = createTestDb();
    createScheduledRoutine(db, 1000);
    const first = createManualRun(db, {
      routineId: "auto_test",
      idempotencyKey: "same",
      now: 2000,
    });
    const second = createManualRun(db, {
      routineId: "auto_test",
      idempotencyKey: "same",
      now: 3000,
    });
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(second.run.id).toBe(first.run.id);
  });
});

describe("routine service", () => {

  it("validates project availability before creating a routine", async () => {
    const db = createTestDb();
    const bb = {
      sdk: {
        system: { config: async () => ({ primaryHostId: null }) },
        projects: {
          get: async () => {
            throw new Error("Project not found");
          },
          list: async () => [],
        },
        providers: {
          list: async () => [],
        },
        threadSections: {
          list: async () => [],
        },
        threads: {
          get: async () => {
            throw new Error("not expected");
          },
          send: async () => {
            throw new Error("not expected");
          },
          spawn: async () => {
            throw new Error("not expected");
          },
        },
      },
      realtime: { publish: () => undefined },
      log: {
        debug: () => undefined,
        error: () => undefined,
        info: () => undefined,
        warn: () => undefined,
      },
    };
    const service = createRoutineService({ bb, db });

    await expect(
      service.create({
        projectId: "proj_missing",
        name: "Missing project",
        enabled: true,
        trigger: { triggerType: "once", runAt: Date.now() + 60_000 },
        execution: {
          mode: "agent",
          prompt: "hello",
          providerId: "codex",
          model: "gpt-5",
          reasoningLevel: "medium",
          permissionMode: "accept-edits",
          environment: { type: "project-default" },
        },
        origin: "human",
      }),
    ).rejects.toThrow("Project proj_missing is not available");
    expect(listRoutinesForProject(db, "proj_missing")).toHaveLength(0);
  });
});

describe("routine CLI", () => {
  function setup() {
    const db = createTestDb();
    const serviceBb = createRoutineServiceBb();
    const service = createRoutineService({ bb: serviceBb, db });
    const sdk = {
      ...serviceBb.sdk,
      hosts: {
        list: async () => [
          { id: "host_server", name: "server" },
          { id: "host_laptop", name: "Laptop" },
        ],
      },
      threads: {
        ...serviceBb.sdk.threads,
        get: async ({ threadId }: { threadId: string }) =>
          threadId === "thr_env"
            ? { id: threadId, environment: { hostId: "host_laptop" } }
            : { id: threadId, environment: null },
      },
    };
    let cli: PluginCliRegistration | undefined;
    registerRoutineCli({
      bb: {
        sdk: sdk as never,
        cli: {
          register: (registration) => {
            cli = registration;
          },
        },
      },
      service,
    });
    if (!cli) throw new Error("routine CLI was not registered");
    return { cli, db };
  }

  it("preserves a tier named none and clears it with a separate flag", async () => {
    const t = setup();
    const created = await t.cli.run(
      [
        "create",
        "--project",
        "proj_test",
        "--name",
        "tier-test",
        "--in",
        "30m",
        "--prompt",
        "Check the build",
        "--provider",
        "codex",
        "--model",
        "test-model",
        "--permission-mode",
        "auto",
        "--target-thread",
        "thr_env",
        "--service-tier",
        "none",
        "--json",
      ],
      {},
    );
    expect(created.exitCode).toBe(0);
    const routine = JSON.parse(created.stdout ?? "");
    expect(routine.execution.serviceTier).toBe("none");
    const conflict = await t.cli.run(
      [
        "update",
        routine.id,
        "--project",
        "proj_test",
        "--service-tier",
        "none",
        "--clear-service-tier",
      ],
      {},
    );
    expect(conflict.exitCode).not.toBe(0);
    expect(conflict.stderr).toContain(
      "Cannot combine --service-tier and --clear-service-tier",
    );
    const cleared = await t.cli.run(
      [
        "update",
        routine.id,
        "--project",
        "proj_test",
        "--clear-service-tier",
        "--json",
      ],
      {},
    );
    expect(cleared.exitCode).toBe(0);
    expect(
      JSON.parse(cleared.stdout ?? "").execution.serviceTier,
    ).toBeUndefined();
    const updated = await t.cli.run(
      [
        "update",
        routine.id,
        "--project",
        "proj_test",
        "--service-tier",
        "none",
        "--json",
      ],
      {},
    );
    expect(updated.exitCode).toBe(0);
    expect(JSON.parse(updated.stdout ?? "").execution.serviceTier).toBe(
      "none",
    );
  });
});

describe("legacy import", () => {
  function legacyRunRow(overrides: {
    id: string;
    routineId: string;
    runMode: "agent" | "script";
    threadId: string | null;
  }) {
    return {
      status: "succeeded",
      trigger: "schedule",
      skipReason: null,
      error: null,
      output: null,
      exitCode: null,
      idempotencyKey: null,
      scheduledFor: 1000,
      startedAt: 1000,
      finishedAt: 1001,
      ...overrides,
    };
  }

  it("imports legacy agent routines once and skips script routines with a warning", async () => {
    const db = createTestDb();
    const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-plugin-"));
    try {
      await mkdir(join(pluginDataDir, "import"), { recursive: true });
      await writeFile(
        join(pluginDataDir, "import", "legacy-routines.json"),
        JSON.stringify({
          routines: [
            legacyRoutineRow(),
            {
              ...legacyRoutineRow(),
              id: "auto_legacy_script",
              name: "Legacy script",
              runMode: "script",
              execution: JSON.stringify({
                mode: "script",
                scriptFile: "script.sh",
                timeoutMs: 120_000,
              }),
              lastRunThreadId: null,
            },
          ],
          runs: [
            legacyRunRow({
              id: "arun_legacy",
              routineId: "auto_legacy",
              runMode: "agent",
              threadId: "thr_legacy",
            }),
            {
              ...legacyRunRow({
                id: "arun_legacy_script",
                routineId: "auto_legacy_script",
                runMode: "script",
                threadId: null,
              }),
              output: "ok\n",
              exitCode: 0,
            },
          ],
          scripts: {
            auto_legacy_script: { fileName: "script.sh", content: "echo ok\n" },
          },
        }),
      );
      const kv = new Map<string, unknown>();
      const warnings: string[] = [];
      const bb = {
        storage: {
          kv: {
            get: async <T>(key: string) => kv.get(key) as T | undefined,
            set: async (key: string, value: unknown) => {
              kv.set(key, value);
            },
          },
        },
        log: {
          info: () => undefined,
          warn: (message: string) => void warnings.push(message),
        },
      };

      await ingestLegacyImport({ bb, db, pluginDataDir });
      await ingestLegacyImport({ bb, db, pluginDataDir });

      const imported = getRoutine(db, "auto_legacy");
      expect(imported).not.toBeNull();
      expect(JSON.parse(imported?.execution ?? "{}")).toMatchObject({
        mode: "agent",
        permissionMode: "accept-edits",
        environment: { type: "project-default" },
      });
      expect(
        listRoutineRuns(db, { routineId: "auto_legacy", limit: 10 }),
      ).toHaveLength(1);
      expect(getRoutine(db, "auto_legacy_script")).toBeNull();
      expect(
        db
          .prepare("SELECT id FROM routine_runs WHERE routine_id = ?")
          .all("auto_legacy_script"),
      ).toEqual([]);
      expect(warnings).toEqual([
        "Skipped 1 legacy script routines; Routines runs agent prompts only",
      ]);
      const files = await readdir(pluginDataDir, { recursive: true });
      expect(files.filter((file) => file.endsWith("script.sh"))).toEqual([]);
      expect(kv.get("legacy-import-done")).toBe(true);
    } finally {
      await rm(pluginDataDir, { recursive: true, force: true });
    }
  });

  it("rejects legacy rows with inconsistent execution metadata", async () => {
    const cases = [
      {
        name: "trigger type",
        row: legacyRoutineRow({ triggerType: "once" }),
      },
      {
        name: "target thread",
        row: legacyRoutineRow({
          targetThreadId: "thr_row",
          execution: JSON.stringify({
            mode: "agent",
            prompt: "legacy",
            providerId: "codex",
            model: "gpt-5",
            permissionMode: "readonly",
            targetThreadId: "thr_execution",
          }),
        }),
      },
    ];

    for (const testCase of cases) {
      const db = createTestDb();
      const pluginDataDir = await mkdtemp(join(tmpdir(), "bb-auto-plugin-"));
      try {
        await mkdir(join(pluginDataDir, "import"), { recursive: true });
        await writeFile(
          join(pluginDataDir, "import", "legacy-routines.json"),
          JSON.stringify({
            routines: [testCase.row],
            runs: [],
            scripts: {},
          }),
        );
        const kv = new Map<string, unknown>();
        const bb = {
          storage: {
            kv: {
              get: async <T>(key: string) => kv.get(key) as T | undefined,
              set: async (key: string, value: unknown) => {
                kv.set(key, value);
              },
            },
          },
          log: { info: () => undefined, warn: () => undefined },
        };

        await expect(
          ingestLegacyImport({ bb, db, pluginDataDir }),
          testCase.name,
        ).rejects.toThrow(/does not match/u);
        expect(getRoutine(db, "auto_legacy"), testCase.name).toBeNull();
      } finally {
        await rm(pluginDataDir, { recursive: true, force: true });
      }
    }
  });
});
