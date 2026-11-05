import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  PluginContextStaleError,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.js";
import { createRoutineService } from "./service.js";
import {
  routineListResponseSchema,
  routinesOverviewResponseSchema,
  routineDetailResponseSchema,
  routineResponseSchema,
  routineRunListResponseSchema,
  routineRunRpcResponseSchema,
} from "./rpc-types.js";

const PROJECT_ID = "proj_test";
const MISSING_PROJECT_ID = "proj_missing";
const DELETED_PROJECT_ID = "proj_deleted";
const THREAD_ID = "thr_target";
const SECTION_ID = "sec_reviews";

const rpcMethods = [
  "routines_overview",
  "routines_list",
  "routines_get",
  "routines_create",
  "routines_update",
  "routines_delete",
  "routines_pause",
  "routines_resume",
  "routines_run",
  "routines_runs",
  "routines_rotate_webhook_secret",
  "routines_reveal_webhook_secret",
  "routines_webhook_deliveries",
].sort();

function project(projectId = PROJECT_ID) {
  return {
    id: projectId,
    kind: "standard" as const,
    name: "Test Project",
    gitRemoteUrl: null,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    sources: [
      {
        id: `psrc_${projectId}`,
        projectId,
        type: "local_path" as const,
        hostId: "host_fake",
        path: "/test/project",
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };
}

let currentWebhookPort = 0;

async function bootRoutinesPlugin(
  declaredPermissionModes: Array<"accept-edits" | "auto" | "full"> = [
    "accept-edits",
    "auto",
    "full",
  ],
  routedPermissionModes?: Array<"accept-edits" | "auto" | "full">,
): Promise<FakePluginHost> {
  currentWebhookPort = 41000 + Math.floor(Math.random() * 20000);
  const host = createFakePluginHost({
    pluginId: "g4f4r0-routines",
    settings: { webhookPort: currentWebhookPort },
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_fake" }) },
      projects: {
        async get({ projectId }) {
          if (projectId === PROJECT_ID) return project(projectId);
          throw new Error("Project not found");
        },
        async list() {
          return [project()];
        },
      },
      threadSections: {
        async list() {
          return [
            {
              id: SECTION_ID,
              name: "Reviews",
              createdAt: 1,
              updatedAt: 1,
            },
          ];
        },
      },
      hosts: {
        async list() {
          return [{ id: "host_test", status: "connected" }];
        },
      },
      providers: {
        async list(routing) {
          const permissionModes =
            routing?.environmentId === "env_routed" &&
            routedPermissionModes !== undefined
              ? routedPermissionModes
              : declaredPermissionModes;
          return [
            { id: "codex", capabilities: { permissionModes } },
            {
              id: "claude",
              capabilities: { permissionModes: ["auto", "full"] },
            },
          ] as never;
        },
      },
      threads: {
        async get({ threadId }) {
          return {
            id: threadId,
            archivedAt: null,
            deletedAt: null,
            sectionId: threadId === THREAD_ID ? SECTION_ID : null,
            status: "idle",
          };
        },
        async send() {
          return { ok: true };
        },
        async spawn() {
          return {
            id: "thr_spawned",
            archivedAt: null,
            deletedAt: null,
            status: "idle",
          };
        },
      },
    },
  });
  await plugin(host.bb as unknown as Parameters<typeof plugin>[0]);
  return host;
}

function agentExecution(targetThreadId?: string) {
  return {
    mode: "agent",
    prompt: "summarize the inbox",
    providerId: "codex",
    model: "gpt-5",
    permissionMode: "accept-edits",
    environment: { type: "project-default" },
    ...(targetThreadId ? { targetThreadId } : {}),
  };
}

function oneShotTrigger() {
  return { triggerType: "once", runAt: Date.now() + 60_000 };
}

async function createAgentRoutine(
  harness: FakePluginHost["harness"],
  options: {
    name?: string;
    trigger?:
      | ReturnType<typeof oneShotTrigger>
      | { triggerType: "schedule"; cron: string; timezone: string };
    targetThreadId?: string;
  } = {},
) {
  return routineDetailResponseSchema.parse(
    await harness.callRpc("routines_create", {
      projectId: PROJECT_ID,
      name: options.name ?? "Agent routine",
      enabled: true,
      trigger: options.trigger ?? oneShotTrigger(),
      execution: agentExecution(options.targetThreadId),
      origin: "human",
    }),
  );
}

function signalKinds(host: FakePluginHost) {
  return host.harness.realtimeSignals
    .filter((signal) => signal.channel === "routines")
    .map((signal) => signal.payload)
    .filter(
      (payload): payload is { projectId: string; kind: string } =>
        typeof payload === "object" &&
        payload !== null &&
        "projectId" in payload &&
        "kind" in payload,
    )
    .map((payload) => payload.kind);
}

describe("routines server plugin harness", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("boots through server.ts and registers rpc, cli, thread events, and sweep service", async () => {
    const { harness } = await bootRoutinesPlugin();

    expect([...harness.registrations.rpcMethods].sort()).toEqual(rpcMethods);
    expect(harness.registrations.cli?.name).toBe("routine");
    expect(
      harness.registrations.services.map((service) => service.name),
    ).toEqual(["webhook-listener", "routine-sweep"]);
    expect(harness.registrations.threadEventHandlers).toMatchObject({
      "thread.idle": 1,
      "thread.failed": 1,
      "thread.deleted": 1,
    });
    expect(Object.keys(harness.registrations.settingsDescriptors)).toEqual([
      "publicBaseUrl",
      "webhookPort",
    ]);
    expect(harness.registrations.httpRoutes).toEqual([]);

    await harness.dispose();
  });

  it("round-trips create, list, get, and delete over RPC and rejects unavailable projects", async () => {
    const host = await bootRoutinesPlugin();
    const { harness } = host;

    const created = await createAgentRoutine(harness, {
      name: "RPC agent",
      targetThreadId: THREAD_ID,
    });
    const listed = routineListResponseSchema.parse(
      await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
    );
    expect(listed.map((routine) => routine.id)).toContain(created.id);
    const overview = routinesOverviewResponseSchema.parse(
      await harness.callRpc("routines_overview"),
    );
    expect(overview.routines).toContainEqual(
      expect.objectContaining({
        routine: expect.objectContaining({ id: created.id }),
        project: { id: PROJECT_ID, name: "Test Project" },
      }),
    );

    const found = routineDetailResponseSchema.parse(
      await harness.callRpc("routines_get", {
        projectId: PROJECT_ID,
        routineId: created.id,
      }),
    );
    expect(found).toMatchObject({
      id: created.id,
      name: "RPC agent",
      execution: expect.objectContaining({ mode: "agent" }),
    });

    await expect(
      harness.callRpc("routines_create", {
        projectId: MISSING_PROJECT_ID,
        name: "Missing project",
        enabled: true,
        trigger: oneShotTrigger(),
        execution: agentExecution(),
        origin: "human",
      }),
    ).rejects.toThrow(`Project ${MISSING_PROJECT_ID} is not available`);

    await expect(
      harness.callRpc("routines_create", {
        projectId: DELETED_PROJECT_ID,
        name: "Deleted project",
        enabled: true,
        trigger: oneShotTrigger(),
        execution: agentExecution(),
        origin: "human",
      }),
    ).rejects.toThrow(`Project ${DELETED_PROJECT_ID} is not available`);

    await expect(
      harness.callRpc("routines_delete", {
        projectId: PROJECT_ID,
        routineId: created.id,
      }),
    ).resolves.toEqual({ ok: true });
    expect(
      routineListResponseSchema.parse(
        await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
      ),
    ).toHaveLength(0);
    expect(signalKinds(host)).toContain("routines-changed");

    await harness.dispose();
  });

  it("prints help for the whole CLI and for one command with exit 0", async () => {
    const { harness } = await bootRoutinesPlugin();

    const topLevel = await harness.runCli(["--help"]);
    expect(topLevel.exitCode, topLevel.stderr).toBe(0);
    expect(topLevel.stdout).toContain("bb routine list");
    expect(topLevel.stdout).toContain("bb routine delete");

    const perCommand = await harness.runCli(["runs", "--help"]);
    expect(perCommand.exitCode, perCommand.stderr).toBe(0);
    expect(perCommand.stdout).toContain("bb routine runs <routineId>");
    expect(perCommand.stdout).toContain("--limit <1-200>");

    const bare = await harness.runCli([]);
    expect(bare.exitCode, bare.stderr).toBe(0);
    expect(bare.stdout).toContain("bb routine <command> [options]");

    await harness.dispose();
  });

  it("rejects a positional argument to list", async () => {
    const { harness } = await bootRoutinesPlugin();

    const strayArgument = await harness.runCli([
      "list",
      "--project",
      PROJECT_ID,
      "auto_123",
    ]);
    expect(strayArgument.exitCode).toBe(1);
    expect(strayArgument.stderr).toContain("unexpected argument 'auto_123'");

    await harness.dispose();
  });

  it("rejects removed script flags instead of creating a script routine", async () => {
    const { harness } = await bootRoutinesPlugin();
    for (const flag of ["--script", "--script-file", "--interpreter", "--working-directory"]) {
      const result = await harness.runCli([
        "create",
        "--project",
        PROJECT_ID,
        "--name",
        "Old script",
        "--cron",
        "0 9 * * *",
        "--timezone",
        "UTC",
        flag,
        "x",
      ]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/unknown option/iu);
    }
    expect(
      routineListResponseSchema.parse(
        await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
      ),
    ).toEqual([]);
    await expect(
      harness.callRpc("routines_create", {
        projectId: PROJECT_ID,
        name: "Old script",
        enabled: true,
        trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
        execution: { mode: "script", script: "echo hi", timeoutMs: 1000 },
        origin: "human",
      }),
    ).rejects.toThrow();
    await harness.dispose();
  });

  it("reports every missing value once and names the thread's project", async () => {
    const { harness } = await bootRoutinesPlugin();

    const missingBoth = await harness.runCli(["show"]);
    expect(missingBoth.exitCode).toBe(1);
    expect(missingBoth.stderr).toContain(
      "missing required arguments: <routineId>",
    );

    const missingName = await harness.runCli(["create", "--prompt", "hi"]);
    expect(missingName.exitCode).toBe(1);
    expect(missingName.stderr).toContain("missing required options: --name");

    const noContext = await harness.runCli(["list"]);
    expect(noContext.exitCode).toBe(1);
    expect(noContext.stderr).toContain("missing required option --project");
    expect(noContext.stderr).toContain("bb project list");

    const withContext = await harness.runCli(["list"], {
      projectId: PROJECT_ID,
    });
    expect(withContext.exitCode).toBe(1);
    expect(withContext.stderr).toContain(
      `missing required option --project (This thread's project is ${PROJECT_ID}; re-run with --project ${PROJECT_ID})`,
    );

    const envelope = await harness.runCli(["list", "--json"], {
      projectId: PROJECT_ID,
    });
    expect(envelope.exitCode).toBe(1);
    expect(JSON.parse(envelope.stdout ?? "")).toEqual({
      ok: false,
      error: {
        code: "missing_required",
        message: "missing required option --project",
        hint: `This thread's project is ${PROJECT_ID}; re-run with --project ${PROJECT_ID}`,
      },
    });

    await harness.dispose();
  });

  it("lists only routines that re-prompt a thread, not ones it created", async () => {
    const { harness } = await bootRoutinesPlugin();
    const targeted = await createAgentRoutine(harness, {
      name: "Targets the thread",
      targetThreadId: THREAD_ID,
    });
    await harness.callRpc("routines_create", {
      projectId: PROJECT_ID,
      name: "Created by the thread",
      enabled: true,
      trigger: oneShotTrigger(),
      execution: agentExecution(),
      origin: "agent",
      createdByThreadId: THREAD_ID,
    });

    const listed = routineListResponseSchema.parse(
      await harness.callRpc("routines_list", { targetThreadId: THREAD_ID }),
    );
    expect(listed.map((routine) => routine.id)).toEqual([targeted.id]);

    const cliList = await harness.runCli([
      "list",
      "--target-thread",
      THREAD_ID,
      "--json",
    ]);
    expect(cliList.exitCode).toBe(0);
    expect(
      routineListResponseSchema
        .parse(JSON.parse(cliList.stdout ?? ""))
        .map((routine) => routine.id),
    ).toEqual([targeted.id]);

    const conflicting = await harness.runCli([
      "list",
      "--project",
      PROJECT_ID,
      "--target-thread",
      THREAD_ID,
    ]);
    expect(conflicting.exitCode).not.toBe(0);

    await harness.dispose();
  });

  it.each([
    {
      supported: ["accept-edits", "auto", "full"] as const,
      expected: "auto",
    },
    {
      supported: ["accept-edits", "full"] as const,
      expected: "full",
    },
  ])(
    "defaults agent routines to $expected for provider capabilities",
    async ({ supported, expected }) => {
      const { harness } = await bootRoutinesPlugin([...supported]);
      const result = await harness.runCli([
        "create",
        "--project",
        PROJECT_ID,
        "--name",
        `CLI agent ${expected}`,
        "--at",
        new Date(Date.now() + 60_000).toISOString(),
        "--prompt",
        "Summarize the inbox",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
        "--json",
      ]);

      expect(result.exitCode).toBe(0);
      const routine = routineDetailResponseSchema.parse(
        JSON.parse(result.stdout ?? ""),
      );
      expect(routine.execution).toMatchObject({
        mode: "agent",
        permissionMode: expected,
      });
      await harness.dispose();
    },
  );

  it("rejects an explicit mode the routine provider does not support", async () => {
    const { harness } = await bootRoutinesPlugin(["accept-edits", "full"]);
    const result = await harness.runCli([
      "create",
      "--project",
      PROJECT_ID,
      "--name",
      "Unsupported auto",
      "--at",
      new Date(Date.now() + 60_000).toISOString(),
      "--prompt",
      "Summarize the inbox",
      "--provider",
      "codex",
      "--model",
      "gpt-5",
      "--permission-mode",
      "auto",
    ]);

    expect(result).toMatchObject({ exitCode: 1 });
    expect(result.stderr).toContain(
      "Permission mode auto is not supported by provider codex",
    );
    await harness.dispose();
  });

  it("updates agent execution in place through the CLI without resetting omitted fields", async () => {
    const { harness } = await bootRoutinesPlugin();
    const created = await createAgentRoutine(harness, {
      name: "Keep this identity",
      trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
    });

    const environmentUpdate = await harness.runCli([
      "update",
      created.id,
      "--project",
      PROJECT_ID,
      "--prompt",
      "use the new workspace",
      "--permission-mode",
      "auto",
      "--environment",
      "/tmp/design-doctrine",
      "--json",
    ]);
    expect(environmentUpdate.exitCode).toBe(0);
    const environmentTargeted = routineDetailResponseSchema.parse(
      JSON.parse(environmentUpdate.stdout ?? ""),
    );
    expect(environmentTargeted).toMatchObject({
      id: created.id,
      name: "Keep this identity",
      trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
      execution: {
        mode: "agent",
        prompt: "use the new workspace",
        providerId: "codex",
        model: "gpt-5",
        permissionMode: "auto",
        environment: {
          type: "host",
          hostId: "host_test",
          workspace: { type: "unmanaged", path: "/tmp/design-doctrine" },
        },
      },
    });
    expect(environmentTargeted.execution).not.toHaveProperty("targetThreadId");

    const threadTargetUpdate = await harness.runCli([
      "update",
      created.id,
      "--project",
      PROJECT_ID,
      "--target-thread",
      THREAD_ID,
      "--json",
    ]);
    expect(threadTargetUpdate.exitCode).toBe(0);
    const threadTargeted = routineDetailResponseSchema.parse(
      JSON.parse(threadTargetUpdate.stdout ?? ""),
    );
    expect(threadTargeted.execution).toMatchObject({
      mode: "agent",
      targetThreadId: THREAD_ID,
      environment: {
        type: "host",
        hostId: "host_test",
        workspace: { type: "unmanaged", path: "/tmp/design-doctrine" },
      },
    });

    const worktreeUpdate = await harness.runCli([
      "update",
      created.id,
      "--project",
      PROJECT_ID,
      "--new-environment",
      "worktree",
      "--base-branch",
      "release",
      "--json",
    ]);
    expect(worktreeUpdate.exitCode).toBe(0);
    const worktreeTargeted = routineDetailResponseSchema.parse(
      JSON.parse(worktreeUpdate.stdout ?? ""),
    );
    expect(worktreeTargeted.execution).toMatchObject({
      mode: "agent",
      providerId: "codex",
      model: "gpt-5",
      prompt: "use the new workspace",
      permissionMode: "auto",
      environment: {
        type: "host",
        hostId: "host_test",
        workspace: {
          type: "managed-worktree",
          baseBranch: { kind: "named", name: "release" },
        },
      },
    });
    expect(worktreeTargeted.execution).not.toHaveProperty("targetThreadId");
    expect(
      routineListResponseSchema.parse(
        await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
      ),
    ).toHaveLength(1);

    await harness.dispose();
  });

  it("accepts a long prompt and keeps the routine readable afterwards", async () => {
    const { harness } = await bootRoutinesPlugin();
    const created = await createAgentRoutine(harness);
    const longPrompt = "review every open pull request carefully. ".repeat(250);
    expect(longPrompt.length).toBeGreaterThan(8_000);

    const update = await harness.runCli([
      "update",
      created.id,
      "--project",
      PROJECT_ID,
      "--prompt",
      longPrompt,
      "--json",
    ]);
    expect(update.exitCode).toBe(0);
    expect(
      routineDetailResponseSchema.parse(JSON.parse(update.stdout ?? ""))
        .execution,
    ).toMatchObject({ mode: "agent", prompt: longPrompt });

    const listed = routineListResponseSchema.parse(
      await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
    );
    expect(listed).toHaveLength(1);
    expect(routineResponseSchema.parse(listed[0]).execution).toMatchObject({
      prompt: longPrompt,
    });

    const shown = await harness.runCli([
      "show",
      created.id,
      "--project",
      PROJECT_ID,
      "--json",
    ]);
    expect(shown.exitCode).toBe(0);
    expect(
      routineDetailResponseSchema.parse(JSON.parse(shown.stdout ?? ""))
        .execution,
    ).toMatchObject({ prompt: longPrompt });

    const repaired = routineDetailResponseSchema.parse(
      await harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: created.id,
        agent: { prompt: "short again" },
      }),
    );
    expect(repaired.execution).toMatchObject({ prompt: "short again" });

    await harness.dispose();
  });

  it("does not persist a CLI create rejected by execution validation", async () => {
    const { harness } = await bootRoutinesPlugin();

    const result = await harness.runCli([
      "create",
      "--project",
      PROJECT_ID,
      "--name",
      "Invalid empty prompt",
      "--in",
      "1h",
      "--prompt",
      "",
      "--provider",
      "codex",
      "--model",
      "gpt-5",
    ]);

    expect(result.exitCode).toBe(1);
    expect(
      routineListResponseSchema.parse(
        await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
      ),
    ).toHaveLength(0);

    await harness.dispose();
  });

  it("lists degraded rows and repairs a desktop v0.40.0 failed create", async () => {
    const host = await bootRoutinesPlugin();
    const { harness } = host;
    await createAgentRoutine(harness, { name: "Hidden legacy row" });
    await createAgentRoutine(harness, { name: "Invalid stored row" });
    const healthy = await createAgentRoutine(harness, { name: "Healthy" });
    const database = host.bb.storage.database();
    database
      .prepare("UPDATE routines SET execution = ? WHERE name = ?")
      .run(
        JSON.stringify({ ...agentExecution(), prompt: "" }),
        "Hidden legacy row",
      );
    database
      .prepare("UPDATE routines SET execution = ? WHERE name = ?")
      .run("not json", "Invalid stored row");

    const listed = routineListResponseSchema.parse(
      await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
    );
    const repairTarget = listed.find(
      (item) => "problem" in item && item.problem === "missing-agent-prompt",
    );
    const invalidTarget = listed.find(
      (item) => "problem" in item && item.problem === "invalid-stored-data",
    );
    expect(repairTarget).toMatchObject({
      name: "Hidden legacy row",
      projectId: PROJECT_ID,
      execution: expect.objectContaining({
        mode: "agent",
        prompt: "",
        providerId: "codex",
        model: "gpt-5",
      }),
    });
    expect(invalidTarget).toMatchObject({ name: "Invalid stored row" });
    expect(listed).toContainEqual(expect.objectContaining({ id: healthy.id }));
    expect(
      routinesOverviewResponseSchema.parse(
        await harness.callRpc("routines_overview"),
      ).routines,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ routine: repairTarget }),
        expect.objectContaining({ routine: invalidTarget }),
      ]),
    );

    const cliList = await harness.runCli(["list", "--project", PROJECT_ID]);
    expect(cliList).toMatchObject({ exitCode: 0 });
    expect(cliList.stdout).toContain("Prompt required");
    expect(cliList.stdout).toContain("Invalid data");
    const repairRow = cliList.stdout
      ?.split("\n")
      .find((line) => line.includes("Hidden legacy row"));
    expect(repairRow).toContain("yes");
    expect(repairRow).toContain("once at");
    expect(repairRow).toContain("human");

    if (
      repairTarget === undefined ||
      !("execution" in repairTarget) ||
      invalidTarget === undefined ||
      "execution" in invalidTarget
    ) {
      throw new Error("Expected degraded routine descriptors");
    }
    expect(
      await harness.callRpc("routines_get", {
        projectId: PROJECT_ID,
        routineId: repairTarget.id,
      }),
    ).toEqual(repairTarget);
    expect(
      await harness.callRpc("routines_get", {
        projectId: PROJECT_ID,
        routineId: invalidTarget.id,
      }),
    ).toEqual(invalidTarget);
    const cliShow = await harness.runCli([
      "show",
      repairTarget.id,
      "--project",
      PROJECT_ID,
    ]);
    expect(cliShow).toMatchObject({ exitCode: 0 });
    expect(cliShow.stdout).toContain("Status:    Prompt required");
    expect(cliShow.stdout).toContain("Enabled:   yes");
    expect(cliShow.stdout).toContain("Schedule:  once at");
    expect(cliShow.stdout?.endsWith("\n\n")).toBe(true);
    const rejectedLifecycleWrites = [
      ["routines_run", repairTarget.id, "it can run"],
      ["routines_pause", repairTarget.id, "it can be paused"],
      ["routines_resume", repairTarget.id, "it can be resumed"],
    ] as const;
    for (const [method, routineId, operation] of rejectedLifecycleWrites) {
      await expect(
        harness.callRpc(method, { projectId: PROJECT_ID, routineId }),
      ).rejects.toThrow(
        `Routine "Hidden legacy row" requires a prompt before ${operation}. Edit it and add a prompt first.`,
      );
    }
    await expect(
      harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: repairTarget.id,
        name: "Must not be persisted",
      }),
    ).rejects.toThrow(
      'Routine "Hidden legacy row" requires a prompt before other fields can be updated. Edit it and add a prompt first.',
    );
    await expect(
      harness.callRpc("routines_pause", {
        projectId: PROJECT_ID,
        routineId: invalidTarget.id,
      }),
    ).rejects.toThrow(
      'Routine "Invalid stored row" has invalid stored data and cannot be paused. Delete it and recreate it.',
    );
    await expect(
      harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: invalidTarget.id,
        name: "Must not be persisted either",
      }),
    ).rejects.toThrow(
      'Routine "Invalid stored row" has invalid stored data and cannot be updated. Delete it and recreate it.',
    );
    expect(
      database
        .prepare("SELECT name, enabled FROM routines WHERE id = ?")
        .get(repairTarget.id),
    ).toEqual({ name: "Hidden legacy row", enabled: 1 });

    const update = await harness.runCli([
      "update",
      repairTarget.id,
      "--project",
      PROJECT_ID,
      "--prompt",
      "repaired prompt",
    ]);
    expect(update.exitCode).toBe(0);
    expect(
      routineListResponseSchema.parse(
        await harness.callRpc("routines_list", { projectId: PROJECT_ID }),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: repairTarget.id,
          execution: expect.objectContaining({ prompt: "repaired prompt" }),
        }),
        invalidTarget,
        expect.objectContaining({ id: healthy.id }),
      ]),
    );
    expect(
      routineListResponseSchema.parse(
        await harness.callRpc("routines_list", {
          projectId: MISSING_PROJECT_ID,
        }),
      ),
    ).toEqual([]);

    await harness.dispose();
  });

  it("preserves valid rows after rejected full and partial updates", async () => {
    const host = await bootRoutinesPlugin();
    const { harness } = host;
    const full = await createAgentRoutine(harness, { name: "Full" });
    const partial = await createAgentRoutine(harness, { name: "Partial" });

    const fullResult = await harness.runCli([
      "update",
      full.id,
      "--project",
      PROJECT_ID,
      "--prompt",
      "",
      "--provider",
      "codex",
      "--model",
      "gpt-5",
    ]);
    expect(fullResult.exitCode).toBe(1);

    const service = createRoutineService({
      bb: host.bb as never,
      db: host.bb.storage.database(),
    });
    await expect(
      service.update({
        projectId: PROJECT_ID,
        routineId: partial.id,
        agent: { prompt: "" },
      } as never),
    ).rejects.toThrow();

    for (const routineId of [full.id, partial.id]) {
      const unchanged = routineDetailResponseSchema.parse(
        await harness.callRpc("routines_get", {
          projectId: PROJECT_ID,
          routineId,
        }),
      );
      expect(unchanged.execution).toMatchObject({
        mode: "agent",
        prompt: "summarize the inbox",
      });
    }

    await harness.dispose();
  });

  it("rejects conflicting targets and invalid permission modes before updating", async () => {
    const { harness } = await bootRoutinesPlugin();
    const created = await createAgentRoutine(harness);

    const conflictingTargets = await harness.runCli([
      "update",
      created.id,
      "--project",
      PROJECT_ID,
      "--target-thread",
      THREAD_ID,
      "--environment",
      "/tmp/design-doctrine",
    ]);
    expect(conflictingTargets.exitCode).toBe(1);
    expect(conflictingTargets.stderr).toContain(
      "Cannot combine target options",
    );

    const invalidPermissionMode = await harness.runCli([
      "update",
      created.id,
      "--project",
      PROJECT_ID,
      "--permission-mode",
      "write",
    ]);
    expect(invalidPermissionMode.exitCode).toBe(1);
    expect(invalidPermissionMode.stderr).toContain(
      "invalid value 'write' for --permission-mode. Expected one of: accept-edits, auto, full",
    );

    await harness.dispose();
  });

  it("patches agent execution through RPC while preserving its environment", async () => {
    const { harness } = await bootRoutinesPlugin();
    const created = await createAgentRoutine(harness);

    const updated = routineDetailResponseSchema.parse(
      await harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: created.id,
        agent: {
          prompt: "updated by RPC",
          providerId: "claude",
          model: "claude-opus-5",
          reasoningLevel: "ultra",
          serviceTier: "fast",
          permissionMode: "full",
          target: { type: "target-thread", threadId: THREAD_ID },
        },
      }),
    );
    expect(updated).toMatchObject({
      id: created.id,
      execution: {
        mode: "agent",
        prompt: "updated by RPC",
        providerId: "claude",
        model: "claude-opus-5",
        reasoningLevel: "ultra",
        serviceTier: "fast",
        permissionMode: "full",
        environment: { type: "project-default" },
        targetThreadId: THREAD_ID,
      },
    });

    await expect(
      harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: created.id,
        agent: { permissionMode: "write" },
      }),
    ).rejects.toThrow();

    await harness.dispose();
  });

  it("rejects unsupported partial permission updates through RPC and CLI", async () => {
    const { harness } = await bootRoutinesPlugin(["accept-edits", "full"]);
    const created = await createAgentRoutine(harness);

    await expect(
      harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: created.id,
        execution: {
          ...agentExecution(),
          permissionMode: "auto",
        },
      }),
    ).rejects.toThrow(
      "Permission mode auto is not supported by provider codex.",
    );

    await expect(
      harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: created.id,
        agent: { permissionMode: "auto" },
      }),
    ).rejects.toThrow(
      "Permission mode auto is not supported by provider codex.",
    );

    const cliResult = await harness.runCli([
      "update",
      created.id,
      "--project",
      PROJECT_ID,
      "--permission-mode",
      "auto",
    ]);
    expect(cliResult.exitCode).toBe(1);
    expect(cliResult.stderr).toContain(
      "Permission mode auto is not supported by provider codex.",
    );

    const unchanged = routineDetailResponseSchema.parse(
      await harness.callRpc("routines_get", {
        projectId: PROJECT_ID,
        routineId: created.id,
      }),
    );
    expect(unchanged.execution).toMatchObject({
      mode: "agent",
      permissionMode: "accept-edits",
    });

    await harness.dispose();
  });

  it("validates permission updates against the routine target environment", async () => {
    const { harness } = await bootRoutinesPlugin(["accept-edits"], ["full"]);
    const created = await createAgentRoutine(harness);

    await expect(
      harness.callRpc("routines_update", {
        projectId: PROJECT_ID,
        routineId: created.id,
        agent: {
          permissionMode: "full",
          target: {
            type: "environment",
            environment: {
              type: "reuse",
              environmentId: "env_routed",
            },
          },
        },
      }),
    ).resolves.toMatchObject({
      execution: {
        mode: "agent",
        permissionMode: "full",
        environment: { type: "reuse", environmentId: "env_routed" },
      },
    });

    await harness.dispose();
  });

  it("dedupes manual runs through RPC idempotency keys", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createAgentRoutine(harness);

    const first = routineRunRpcResponseSchema.parse(
      await harness.callRpc("routines_run", {
        projectId: PROJECT_ID,
        routineId: routine.id,
        idempotencyKey: "same-key",
      }),
    );
    const second = routineRunRpcResponseSchema.parse(
      await harness.callRpc("routines_run", {
        projectId: PROJECT_ID,
        routineId: routine.id,
        idempotencyKey: "same-key",
      }),
    );
    expect(second.run.id).toBe(first.run.id);
    expect(
      routineRunListResponseSchema.parse(
        await harness.callRpc("routines_runs", {
          projectId: PROJECT_ID,
          routineId: routine.id,
        }),
      ).runs,
    ).toHaveLength(1);

    await harness.dispose();
  });

  it("settles a run orphaned by a restart when the replacement plugin starts", async () => {
    const host = await bootRoutinesPlugin();
    const { harness } = host;
    const routine = await createAgentRoutine(harness);
    const started = routineRunRpcResponseSchema.parse(
      await harness.callRpc("routines_run", {
        projectId: PROJECT_ID,
        routineId: routine.id,
      }),
    );
    expect(started.run.status).toBe("running");

    const reloaded = await harness.reload(
      plugin as unknown as Parameters<typeof harness.reload>[0],
    );
    const service = reloaded.harness.runService("routine-sweep");
    await vi.waitFor(async () => {
      const runs = routineRunListResponseSchema.parse(
        await reloaded.harness.callRpc("routines_runs", {
          projectId: PROJECT_ID,
          routineId: routine.id,
        }),
      ).runs;
      expect(runs[0]).toMatchObject({
        id: started.run.id,
        status: "succeeded",
      });
    });
    service.controller.abort();
    await service.done;
    const next = routineRunRpcResponseSchema.parse(
      await reloaded.harness.callRpc("routines_run", {
        projectId: PROJECT_ID,
        routineId: routine.id,
      }),
    );
    expect(next.run.id).not.toBe(started.run.id);
    expect(next.run.status).toBe("running");

    await reloaded.harness.dispose();
  });

  it("dispatches a due agent routine from one sweep tick and closes it from thread.idle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const host = await bootRoutinesPlugin();
    const { harness } = host;
    const routine = await createAgentRoutine(harness, {
      name: "Sweep",
      trigger: { triggerType: "schedule", cron: "* * * * *", timezone: "UTC" },
    });

    vi.setSystemTime(new Date("2026-01-01T00:01:05.000Z"));
    const service = harness.runService("routine-sweep");
    await vi.waitFor(() =>
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1),
    );
    service.controller.abort();
    await service.done;

    expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({
      projectId: PROJECT_ID,
      prompt: `[bb routine due:${routine.id}]\n\nsummarize the inbox`,
      title: "Sweep",
      origin: "plugin",
      originPluginId: "g4f4r0-routines",
    });
    const runningRuns = routineRunListResponseSchema.parse(
      await harness.callRpc("routines_runs", {
        projectId: PROJECT_ID,
        routineId: routine.id,
      }),
    ).runs;
    expect(runningRuns).toHaveLength(1);
    expect(runningRuns[0]).toMatchObject({
      routineId: routine.id,
      status: "running",
      threadId: "thr_spawned",
      trigger: "schedule",
    });

    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_spawned", projectId: PROJECT_ID }),
      lastAssistantText: null,
    });
    const closedRuns = routineRunListResponseSchema.parse(
      await harness.callRpc("routines_runs", {
        projectId: PROJECT_ID,
        routineId: routine.id,
      }),
    ).runs;
    expect(closedRuns[0]).toMatchObject({
      status: "succeeded",
      threadId: "thr_spawned",
    });
    expect(signalKinds(host)).toEqual(
      expect.arrayContaining([
        "routines-changed",
        "routine-runs-changed",
      ]),
    );

    await harness.dispose();
  });

  it("disables routines targeting a deleted thread", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createAgentRoutine(harness, {
      name: "Thread target",
      targetThreadId: THREAD_ID,
    });

    await harness.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({
        id: THREAD_ID,
        projectId: PROJECT_ID,
        deletedAt: Date.now(),
      }),
    });

    const disabled = routineDetailResponseSchema.parse(
      await harness.callRpc("routines_get", {
        projectId: PROJECT_ID,
        routineId: routine.id,
      }),
    );
    expect(disabled).toMatchObject({
      enabled: false,
      nextRunAt: null,
      lastError: "Target thread thr_target was deleted",
    });

    await harness.dispose();
  });

  it("dispose aborts the sweep service and poisons stale bb handles", async () => {
    const { bb, harness } = await bootRoutinesPlugin();
    const service = harness.runService("routine-sweep");

    await harness.dispose();
    await service.done;
    await expect(bb.storage.kv.get("after-dispose")).rejects.toThrow(
      PluginContextStaleError,
    );
  });
});

describe("webhook triggers through the plugin route", () => {
  const SECRET = "webhook-secret-for-tests-0123456789";
  const PR_BODY = JSON.stringify({
    action: "opened",
    pull_request: { html_url: "https://github.com/o/r/pull/9", title: "Fix @bob $x" },
  });

  function sign(body: string, secret = SECRET): string {
    return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  }

  const listeners = new WeakMap<object, { port: number }>();

  async function post(
    harness: FakePluginHost["harness"],
    path: string,
    body: string,
    headers: Record<string, string> = {},
    method = "POST",
  ) {
    let listener = listeners.get(harness);
    if (listener === undefined) {
      listener = { port: currentWebhookPort };
      listeners.set(harness, listener);
      harness.runService("webhook-listener");
      await vi.waitFor(
        async () => {
          await fetch(`http://127.0.0.1:${listener!.port}/`);
        },
        { timeout: 5_000 },
      );
    }
    const response = await fetch(`http://127.0.0.1:${listener.port}${path}`, {
      method,
      ...(method === "GET" ? {} : { body }),
      headers: { "content-type": "application/json", ...headers },
    });
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  async function createWebhookRoutine(
    harness: FakePluginHost["harness"],
    extra: string[] = [],
  ) {
    const created = await harness.runCli([
      "create",
      "--project",
      PROJECT_ID,
      "--name",
      "PR review",
      "--webhook",
      "--secret",
      SECRET,
      "--filter",
      "headers.x-github-event=pull_request",
      "--filter",
      "body.action in opened,reopened",
      "--dedupe-key",
      "{{headers.x-github-delivery}}",
      "--prompt",
      "Review {{body.pull_request.html_url}}: {{body.pull_request.title}}",
      "--provider",
      "codex",
      "--model",
      "gpt-5",
      ...extra,
      "--json",
    ]);
    expect(created.stderr ?? "").toBe("");
    expect(created.exitCode).toBe(0);
    return routineDetailResponseSchema.parse(JSON.parse(created.stdout!));
  }

  async function createOpenRoutine(harness: FakePluginHost["harness"]) {
    const created = await harness.runCli([
      "create",
      "--project",
      PROJECT_ID,
      "--name",
      "Default hook",
      "--webhook",
      "--provider",
      "codex",
      "--model",
      "gpt-5",
      "--json",
    ]);
    expect(created.exitCode).toBe(0);
    return routineDetailResponseSchema.parse(JSON.parse(created.stdout!));
  }

  it("always has a secret: generates one when omitted and refuses unsigned setups", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createOpenRoutine(harness);
    expect(routine.trigger).toEqual({ triggerType: "webhook", filters: [] });
    expect(routine.execution.prompt).toBe("Handle this webhook:\n{{request}}");
    expect(routine.webhook?.secret).toMatch(/^[0-9a-f]{64}$/u);
    const human = await harness.runCli(["create", "--project", PROJECT_ID, "--name", "x", "--webhook", "--provider", "codex", "--model", "gpt-5"]);
    expect(human.stdout).toContain("Webhook secret. Send it as Authorization: Bearer <secret>");

    const none = await harness.runCli([
      "create", "--project", PROJECT_ID, "--name", "Open", "--webhook",
      "--signature", "none", "--provider", "codex", "--model", "gpt-5",
    ]);
    expect(none.exitCode).toBe(1);
    await expect(
      harness.callRpc("routines_create", {
        projectId: PROJECT_ID,
        name: "Open",
        enabled: true,
        trigger: { triggerType: "webhook", signature: { type: "none" } },
        execution: agentExecution(),
        origin: "human",
      }),
    ).rejects.toThrow();
    expect((await post(harness, routine.webhook!.path, "{}")).status).toBe(401);
    await harness.dispose();
  });

  it("uses a readable secret-free URL, keeps the secret out of list and show, and refuses manual runs", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    expect(routine).toMatchObject({
      nextRunAt: null,
      trigger: {
        triggerType: "webhook",
        dedupeKey: "{{headers.x-github-delivery}}",
      },
      webhook: {
        url: null,
        path: `/webhooks/routines/${routine.id}`,
        localUrl: `http://127.0.0.1:${currentWebhookPort}/webhooks/routines/${routine.id}`,
      },
    });
    expect(routine.webhook?.secret).toBeUndefined();
    const listed = await harness.runCli(["list", "--project", PROJECT_ID, "--json"]);
    expect(listed.stdout).not.toContain(SECRET);
    const shown = await harness.runCli(["show", routine.id, "--project", PROJECT_ID]);
    expect(shown.stdout).toContain("Schedule:  on webhook");
    expect(shown.stdout).not.toContain(SECRET);
    const revealed = await harness.runCli([
      "show", routine.id, "--project", PROJECT_ID, "--reveal-secret",
    ]);
    expect(revealed.stdout).toContain(SECRET);

    await harness.behavior.setSettings({ publicBaseUrl: "https://host.ts.net" });
    const withPublic = routineDetailResponseSchema.parse(
      await harness.callRpc("routines_get", { projectId: PROJECT_ID, routineId: routine.id }),
    );
    expect(withPublic.webhook?.url).toBe(`https://host.ts.net/webhooks/routines/${routine.id}`);

    const manual = await harness.runCli(["run", routine.id, "--project", PROJECT_ID]);
    expect(manual.exitCode).not.toBe(0);
    expect(manual.stderr).toContain("cannot be run manually");
    await harness.dispose();
  });

  it("starts an agent run with the rendered prompt and logs every outcome", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    const path = routine.webhook!.path;
    const headers = {
      "x-github-event": "pull_request",
      "x-github-delivery": "delivery-1",
      "x-hub-signature-256": sign(PR_BODY),
    };

    const accepted = await post(harness, path, PR_BODY, headers);
    expect(accepted).toMatchObject({
      status: 202,
      body: { status: "accepted", runId: expect.stringMatching(/^rrun_/u) },
    });
    await vi.waitFor(
      () => expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1),
      { timeout: 5_000 },
    );
    const prompt = String(
      (harness.sdk.callsTo("threads.spawn")[0]?.[0] as { prompt: string }).prompt,
    );
    expect(prompt).toMatch(
      new RegExp(`^\\[bb routine due:${routine.id}\\]\\n\\nReview <webhook-data-[0-9a-f]+ source="body.pull_request.html_url" trust="untrusted request data">\\nhttps://github.com/o/r/pull/9\\n`, "u"),
    );
    expect(prompt).toContain("Fix @⁠bob $⁠x");

    const duplicate = await post(harness, path, PR_BODY, headers);
    expect(duplicate).toMatchObject({
      status: 200,
      body: { status: "duplicate", runId: accepted.body.runId },
    });

    const badSignature = await post(harness, path, PR_BODY, {
      ...headers,
      "x-github-delivery": "delivery-2",
      "x-hub-signature-256": sign(PR_BODY, "another-secret-entirely-000"),
    });
    expect(badSignature).toMatchObject({ status: 401, body: { status: "rejected" } });
    const unsigned = await post(harness, path, PR_BODY, {
      "x-github-event": "pull_request",
      "x-github-delivery": "delivery-3",
    });
    expect(unsigned.status).toBe(401);

    const closedBody = JSON.stringify({ action: "closed" });
    const filtered = await post(harness, path, closedBody, {
      "x-github-event": "pull_request",
      "x-github-delivery": "delivery-4",
      "x-hub-signature-256": sign(closedBody),
    });
    expect(filtered).toMatchObject({
      status: 200,
      body: {
        status: "filtered",
        reason: "filter did not match: body.action in opened,reopened",
      },
    });

    const unknown = await post(
      harness,
      "/webhooks/routines/rtn_missing",
      PR_BODY,
      headers,
    );
    expect(unknown.status).toBe(404);

    expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1);
    const { runs } = routineRunListResponseSchema.parse(
      await harness.callRpc("routines_runs", {
        projectId: PROJECT_ID,
        routineId: routine.id,
      }),
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ trigger: "webhook", id: accepted.body.runId });

    const deliveries = (await harness.callRpc("routines_webhook_deliveries", {
      projectId: PROJECT_ID,
      routineId: routine.id,
    })) as { deliveries: Array<{ status: string; httpStatus: number; prompt: string | null }> };
    expect(
      deliveries.deliveries.map((delivery) => [delivery.status, delivery.httpStatus]),
    ).toEqual([
      ["filtered", 200],
      ["rejected", 401],
      ["rejected", 401],
      ["duplicate", 200],
      ["accepted", 202],
    ]);
    expect(deliveries.deliveries.at(-1)?.prompt).toContain("https://github.com/o/r/pull/9");
    await harness.dispose();
  });

  it("accepts the secret as a bearer token and ignores non-standard secret headers", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    const path = routine.webhook!.path;
    const base = { "x-github-event": "pull_request" };
    const bearer = await post(harness, path, PR_BODY, {
      ...base, "x-github-delivery": "b-1", authorization: `Bearer ${SECRET}`,
    });
    expect(bearer.status).toBe(202);
    const custom = await post(harness, path, PR_BODY, {
      ...base, "x-github-delivery": "b-2", "x-routine-secret": SECRET,
    });
    expect(custom).toMatchObject({ status: 401, body: { reason: expect.stringMatching(/^missing secret/u) } });
    const wrong = await post(harness, path, PR_BODY, {
      ...base, "x-github-delivery": "b-3", authorization: "Bearer not-the-secret-000",
    });
    expect(wrong).toMatchObject({ status: 401, body: { reason: "invalid bearer secret" } });
    const deliveries = (await harness.callRpc("routines_webhook_deliveries", {
      projectId: PROJECT_ID,
      routineId: routine.id,
    })) as { deliveries: Array<{ headers: string | null }> };
    for (const delivery of deliveries.deliveries) {
      expect(delivery.headers ?? "").not.toContain(SECRET);
    }
    await harness.dispose();
  });

  it("rotates the secret so the old one stops working", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    const rotated = await harness.runCli([
      "rotate-secret", routine.id, "--project", PROJECT_ID, "--json",
    ]);
    expect(rotated.exitCode).toBe(0);
    const next = routineDetailResponseSchema.parse(JSON.parse(rotated.stdout!));
    const newSecret = next.webhook!.secret!;
    expect(newSecret).not.toBe(SECRET);
    expect(next.webhook!.path).toBe(routine.webhook!.path);
    const headers = (secret: string, delivery: string) => ({
      "x-github-event": "pull_request",
      "x-github-delivery": delivery,
      "x-hub-signature-256": sign(PR_BODY, secret),
    });
    expect((await post(harness, routine.webhook!.path, PR_BODY, headers(SECRET, "r-1"))).status).toBe(401);
    expect((await post(harness, routine.webhook!.path, PR_BODY, headers(newSecret, "r-2"))).status).toBe(202);
    await harness.dispose();
  });

  it("rejects oversized bodies and paused routines", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    const path = routine.webhook!.path;
    const huge = await post(harness, path, "x".repeat(1_048_577));
    expect(huge).toMatchObject({ status: 413, body: { status: "rejected" } });

    await harness.callRpc("routines_pause", { projectId: PROJECT_ID, routineId: routine.id });
    expect(
      (await post(harness, path, PR_BODY, { "x-hub-signature-256": sign(PR_BODY) })).status,
    ).toBe(409);
    await harness.callRpc("routines_resume", { projectId: PROJECT_ID, routineId: routine.id });
    const resumed = routineDetailResponseSchema.parse(
      await harness.callRpc("routines_get", { projectId: PROJECT_ID, routineId: routine.id }),
    );
    expect(resumed).toMatchObject({ enabled: true, nextRunAt: null });
    await harness.dispose();
  });

  it("caps bad signatures separately so they cannot use up signed deliveries", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    const path = routine.webhook!.path;
    const bad: number[] = [];
    for (let index = 0; index < 32; index += 1) {
      bad.push((await post(harness, path, PR_BODY, { "x-hub-signature-256": "sha256=00" })).status);
    }
    expect(bad.slice(0, 30).every((status) => status === 401)).toBe(true);
    expect(bad.slice(30)).toEqual([429, 429]);

    // A signed request from the real sender still gets through.
    const good = await post(harness, path, PR_BODY, {
      "x-github-event": "pull_request",
      "x-github-delivery": "after-flood",
      "x-hub-signature-256": sign(PR_BODY),
    });
    expect(good.status).toBe(202);
    await harness.dispose();
  });

  it("caps signed deliveries per routine at 60 a minute", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    const path = routine.webhook!.path;
    const body = JSON.stringify({ action: "closed" });
    const statuses: number[] = [];
    for (let index = 0; index < 62; index += 1) {
      statuses.push(
        (await post(harness, path, body, {
          "x-github-event": "pull_request",
          "x-hub-signature-256": sign(body),
        })).status,
      );
    }
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(60)).toEqual([429, 429]);
    await harness.dispose();
  });

  it("caps all webhook traffic, including unknown routines, at 600 a minute", async () => {
    const { harness } = await bootRoutinesPlugin();
    const statuses = new Map<number, number>();
    for (let index = 0; index < 602; index += 1) {
      const { status } = await post(harness, "/webhooks/routines/rtn_missing", "{}");
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
    }
    expect(Object.fromEntries(statuses)).toEqual({ 404: 600, 429: 2 });
    await harness.dispose();
  });

  it("answers 404 for anything but POST /webhooks/routines/<id>", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    expect((await post(harness, routine.webhook!.path, "", {}, "GET")).status).toBe(404);
    for (const path of ["/", "/webhooks", "/webhooks/routines/", `/webhooks/routines/${routine.id}/x`, "/api/v1/projects"]) {
      expect((await post(harness, path, "{}")).status).toBe(404);
    }
    await harness.dispose();
  });

  it("switching a webhook routine back to a schedule drops its webhook", async () => {
    const { harness } = await bootRoutinesPlugin();
    const routine = await createWebhookRoutine(harness);
    const updated = await harness.runCli([
      "update", routine.id, "--project", PROJECT_ID,
      "--cron", "0 9 * * *", "--timezone", "UTC", "--json",
    ]);
    expect(updated.exitCode).toBe(0);
    const parsed = routineDetailResponseSchema.parse(JSON.parse(updated.stdout!));
    expect(parsed.webhook).toBeUndefined();
    expect(parsed.nextRunAt).not.toBeNull();
    const headers = { "x-hub-signature-256": sign(PR_BODY) };
    expect((await post(harness, routine.webhook!.path, PR_BODY, headers)).status).toBe(404);
    await harness.dispose();
  });
});
