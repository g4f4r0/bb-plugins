import {
  PluginCliError,
  cliCommand,
  defineCli,
  type BbPluginApi,
  type PluginCliContext,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { RoutineService } from "./service.js";
import type {
  AgentEnvironment,
  AgentExecutionUpdate,
  RoutineDetailResponse,
  RoutineReadProblem,
  RoutineReadResult,
  RoutineResponse,
  RoutineRunResponse,
  CreateRoutineInput,
  PermissionMode,
  ReasoningLevel,
  ResolvedCreateRoutineInput,
  UpdateRoutineInput,
} from "./rpc-types.js";
import {
  providerRoutingForEnvironment,
  resolvePermissionMode,
} from "./provider-permissions.js";
import {
  ROUTINE_RUNS_LIMIT_DEFAULT,
  ROUTINE_RUNS_LIMIT_MAX,
} from "./limits.js";
import {
  permissionModeSchema,
  reasoningLevelSchema,
} from "./rpc-types.js";
import {
  ExposeError,
  exposeOff,
  exposeOn,
  exposeStatus,
  type ExposeDeps,
  type ExposeReport,
} from "./expose.js";
import {
  DEFAULT_WEBHOOK_PROMPT,
  formatWebhookFilter,
  parseWebhookFilter,
} from "./webhook.js";
import {
  WEBHOOK_DELIVERIES_LIMIT_DEFAULT,
  WEBHOOK_DELIVERIES_LIMIT_MAX,
} from "./limits.js";
import type {
  RoutineTrigger,
  RoutineWebhookDelivery,
  RoutineWebhookTrigger,
  WebhookFilter,
} from "./rpc-types.js";

const DURATION_PATTERN =
  /^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/iu;
const hostListSchema = z.array(
  z
    .object({
      id: z.string().optional(),
      status: z.string().optional(),
      connected: z.boolean().optional(),
    })
    .passthrough(),
);

const DESCRIPTION = `Routines run an agent prompt on a schedule, once, or whenever their
webhook URL is called. Each run starts a new thread or re-prompts a target
thread.`;

const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

const PROJECT_OPTION = {
  type: "string",
  placeholder: "id",
  description:
    "Required. Project that owns the routine; `bb project list --include-personal --json` lists ids",
} as const;

const ROUTINE_ID_POSITIONAL = {
  name: "routineId",
  description: "Routine id from `bb routine list`",
  required: true,
} as const;

const SCHEDULE_OPTIONS = {
  cron: {
    type: "string",
    placeholder: "expression",
    description:
      "Five-field cron expression, at most 100 characters; requires --timezone",
  },
  timezone: {
    type: "string",
    placeholder: "iana-timezone",
    description:
      "IANA timezone for --cron, for example America/New_York; only used with --cron",
  },
  at: {
    type: "string",
    placeholder: "datetime",
    description:
      "One-shot run time in the future, preferably ISO 8601 (2026-01-31T09:00:00Z)",
  },
  in: {
    type: "string",
    placeholder: "duration",
    description: "One-shot delay from now: 30s, 5m, 2h, or 1d",
  },
  webhook: {
    type: "boolean",
    description:
      "Run whenever the routine's webhook URL is called instead of on a schedule; such routines cannot be run manually",
  },
} as const;

const WEBHOOK_OPTIONS = {
  secret: {
    type: "string",
    placeholder: "secret",
    stdin: true,
    description:
      "The routine's webhook secret, 16-256 characters; one is generated and shown once when omitted. Senders pass it as Authorization: Bearer <secret>, or as the GitHub webhook secret. Prefer --secret-stdin",
  },
  filter: {
    type: "string",
    placeholder: "rule",
    repeatable: true,
    description:
      'Run only when every filter matches: "headers.x-github-event=pull_request", "body.action in opened,reopened", or "body.pull_request exists"',
  },
  "clear-filters": {
    type: "boolean",
    description: "Remove every webhook filter",
  },
  "dedupe-key": {
    type: "string",
    placeholder: "template",
    description:
      "Ignore repeats of this rendered key for 7 days, such as {{headers.x-github-delivery}}",
  },
  "clear-dedupe-key": {
    type: "boolean",
    description: "Stop ignoring repeated webhook deliveries",
  },
} as const;

const AGENT_OPTIONS = {
  prompt: {
    type: "string",
    placeholder: "text",
    description: "Prompt the agent runs when the routine is due",
  },
  provider: {
    type: "string",
    placeholder: "id",
    description: "Provider id, for example claude-code or codex",
  },
  model: {
    type: "string",
    placeholder: "model",
    description: "Model id the provider accepts",
  },
  reasoning: {
    type: "string",
    placeholder: "level",
    description:
      "Reasoning level id the model lists, for example low, medium, or high; new routines default to medium",
  },
  "service-tier": {
    type: "string",
    placeholder: "tier",
    description:
      "Service tier id the provider lists for the model, such as default or fast",
  },
  "clear-service-tier": {
    type: "boolean",
    description: "Leave the routine without a service tier",
  },
  "permission-mode": {
    type: "enum",
    values: permissionModeSchema.options,
    description:
      "Permission mode; defaults to the provider's best of auto then full",
  },
  "target-thread": {
    type: "string",
    placeholder: "thread-id",
    description: "Re-prompt this existing thread instead of spawning one",
  },
  environment: {
    type: "string",
    placeholder: "id-or-path",
    description:
      "Existing environment id, or a workspace path to run in on a connected host",
  },
  "new-environment": {
    type: "enum",
    values: ["worktree"],
    description: "Create a fresh environment of this kind for each run",
  },
  "base-branch": {
    type: "string",
    placeholder: "branch",
    description: "Base branch for --new-environment worktree",
  },
} as const;

interface ScheduleOptionValues {
  cron: string | undefined;
  timezone: string | undefined;
  at: string | undefined;
  in: string | undefined;
  webhook: boolean | undefined;
}

interface WebhookOptionValues {
  secret: string | undefined;
  filter: readonly string[] | undefined;
  "clear-filters": boolean | undefined;
  "dedupe-key": string | undefined;
  "clear-dedupe-key": boolean | undefined;
}

const WEBHOOK_CONFIG_OPTION_NAMES = [
  "filter",
  "clear-filters",
  "dedupe-key",
  "clear-dedupe-key",
] as const;

function hasWebhookConfigOptions(options: WebhookOptionValues): boolean {
  return WEBHOOK_CONFIG_OPTION_NAMES.some((name) => {
    const value = options[name];
    return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false;
  });
}

function parseFilters(values: readonly string[] | undefined): WebhookFilter[] {
  return (values ?? []).map((value) => {
    try {
      return parseWebhookFilter(value);
    } catch (error) {
      throw cliError(
        error instanceof Error ? error.message : String(error),
        "invalid_value",
      );
    }
  });
}

function buildWebhookTrigger(
  options: WebhookOptionValues,
  current: RoutineWebhookTrigger | undefined,
): RoutineWebhookTrigger {
  if (options["clear-filters"] && (options.filter?.length ?? 0) > 0) {
    throw cliError(
      "Cannot combine --filter and --clear-filters.",
      "unexpected_argument",
    );
  }
  if (options["clear-dedupe-key"] && options["dedupe-key"] !== undefined) {
    throw cliError(
      "Cannot combine --dedupe-key and --clear-dedupe-key.",
      "unexpected_argument",
    );
  }
  const filters = options["clear-filters"]
    ? []
    : (options.filter?.length ?? 0) > 0
      ? parseFilters(options.filter)
      : (current?.filters ?? []);
  const dedupeKey = options["clear-dedupe-key"]
    ? undefined
    : (options["dedupe-key"] ?? current?.dedupeKey);
  return {
    triggerType: "webhook",
    filters,
    ...(dedupeKey === undefined ? {} : { dedupeKey }),
  };
}

interface AgentOptionValues {
  prompt: string | undefined;
  provider: string | undefined;
  model: string | undefined;
  reasoning: ReasoningLevel | undefined;
  "service-tier": string | undefined;
  "clear-service-tier": boolean | undefined;
  "permission-mode": PermissionMode | undefined;
  "target-thread": string | undefined;
  environment: string | undefined;
  "new-environment": "worktree" | undefined;
  "base-branch": string | undefined;
}

type ExecutionOptionValues = AgentOptionValues;

type UpdateOptionValues = ExecutionOptionValues &
  ScheduleOptionValues &
  WebhookOptionValues & {
    project: string | undefined;
    name: string | undefined;
  };

function cliError(message: string, code: string): PluginCliError {
  return new PluginCliError(message, { code });
}

async function attempt(
  work: () => Promise<PluginCliResult>,
): Promise<PluginCliResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PluginCliError) throw error;
    throw new PluginCliError(
      error instanceof Error ? error.message : String(error),
      { code: "routine_failed" },
    );
  }
}

function jsonOutput(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function requireProjectId(
  value: string | undefined,
  ctx: Pick<PluginCliContext, "projectId">,
): string {
  if (value !== undefined && value !== "") return value;
  const known = ctx.projectId;
  throw new PluginCliError("missing required option --project", {
    code: "missing_required",
    hint:
      known === undefined
        ? "Pass --project <id>; `bb project list --include-personal --json` lists project ids."
        : `This thread's project is ${known}; re-run with --project ${known}`,
  });
}

function requireOptionValue(name: string, value: string): string {
  if (value === "") {
    throw cliError(
      `Missing required option --${name} <value>.`,
      "missing_required",
    );
  }
  return value;
}

function parseRunAt(value: string): number {
  const runAt = Date.parse(value);
  if (!Number.isFinite(runAt)) {
    throw cliError(
      "--at must be a valid date/time, preferably ISO 8601.",
      "invalid_value",
    );
  }
  if (runAt <= Date.now()) {
    throw cliError("--at must be in the future.", "invalid_value");
  }
  return runAt;
}

function parseRunIn(value: string): number {
  const match = DURATION_PATTERN.exec(value.trim());
  if (!match) {
    throw cliError(
      "--in must be a duration like 30s, 5m, 2h, or 1d.",
      "invalid_value",
    );
  }
  const amount = Number.parseInt(match[1] ?? "", 10);
  if (amount <= 0) {
    throw cliError("--in must be greater than zero.", "invalid_value");
  }
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = unit.startsWith("s")
    ? 1_000
    : unit.startsWith("m")
      ? 60_000
      : unit.startsWith("h")
        ? 60 * 60_000
        : 24 * 60 * 60_000;
  return Date.now() + amount * multiplier;
}

function buildTrigger(
  options: ScheduleOptionValues & WebhookOptionValues,
): RoutineTrigger {
  const { cron, at, in: runIn, timezone } = options;
  const triggerFlags = [cron, at, runIn, options.webhook || undefined].filter(
    (value) => value !== undefined,
  ).length;
  if (triggerFlags !== 1) {
    throw cliError(
      "Provide exactly one schedule flag: --cron, --at, --in, or --webhook.",
      "missing_required",
    );
  }
  if (options.webhook) {
    if (timezone !== undefined) {
      throw cliError(
        "--timezone is only used with --cron.",
        "unexpected_argument",
      );
    }
    return buildWebhookTrigger(options, undefined);
  }
  if (hasWebhookConfigOptions(options)) {
    throw cliError(
      "Webhook options need --webhook.",
      "unexpected_argument",
    );
  }
  if (cron !== undefined) {
    if (!timezone)
      throw cliError("--cron requires --timezone.", "missing_required");
    return { triggerType: "schedule", cron, timezone };
  }
  if (timezone !== undefined) {
    throw cliError(
      "--timezone is only used with --cron.",
      "unexpected_argument",
    );
  }
  if (at !== undefined) return { triggerType: "once", runAt: parseRunAt(at) };
  if (runIn !== undefined) {
    return { triggerType: "once", runAt: parseRunIn(runIn) };
  }
  throw cliError(
    "Provide exactly one schedule flag: --cron, --at, --in, or --webhook.",
    "missing_required",
  );
}

function validateAgentTargetOptions(options: AgentOptionValues): void {
  if (options["clear-service-tier"] && options["service-tier"] !== undefined) {
    throw cliError(
      "Cannot combine --service-tier and --clear-service-tier.",
      "unexpected_argument",
    );
  }
  const targetThread = options["target-thread"];
  const environment = options.environment;
  const newEnvironment = options["new-environment"];
  if (targetThread !== undefined) {
    requireOptionValue("target-thread", targetThread);
  }
  if (environment !== undefined) requireOptionValue("environment", environment);
  const provided = [targetThread, environment, newEnvironment].filter(
    (value) => value !== undefined,
  );
  if (provided.length > 1) {
    throw cliError(
      "Cannot combine target options: --target-thread, --environment, and --new-environment.",
      "unexpected_argument",
    );
  }
  if (
    options["base-branch"] !== undefined &&
    options["new-environment"] === undefined
  ) {
    throw cliError(
      "--base-branch requires --new-environment worktree.",
      "missing_required",
    );
  }
}

function looksLikePath(value: string): boolean {
  return value.includes("/") || value.startsWith(".") || value.startsWith("~");
}

async function resolveConnectedHostId(
  bb: Pick<BbPluginApi, "sdk">,
): Promise<string> {
  const hosts = hostListSchema.parse(await bb.sdk.hosts.list());
  const host =
    hosts.find((candidate) => candidate.connected === true) ??
    hosts.find((candidate) => candidate.status === "connected") ??
    hosts[0];
  if (!host?.id) {
    throw cliError("No connected host is available.", "no_connected_host");
  }
  return host.id;
}

async function buildAgentEnvironment(
  bb: Pick<BbPluginApi, "sdk">,
  options: AgentOptionValues,
): Promise<AgentEnvironment> {
  const environment = options.environment?.trim();
  const newEnvironment = options["new-environment"];
  const baseBranch = options["base-branch"]?.trim();
  if (environment && newEnvironment) {
    throw cliError(
      "Cannot combine --environment with --new-environment.",
      "unexpected_argument",
    );
  }
  if (newEnvironment) {
    return {
      type: "host",
      hostId: await resolveConnectedHostId(bb),
      workspace: {
        type: "managed-worktree",
        baseBranch: baseBranch
          ? { kind: "named", name: baseBranch }
          : { kind: "default" },
      },
    };
  }
  if (!environment) return { type: "project-default" };
  if (looksLikePath(environment)) {
    return {
      type: "host",
      hostId: await resolveConnectedHostId(bb),
      workspace: { type: "unmanaged", path: environment },
    };
  }
  return { type: "reuse", environmentId: environment };
}

type BuiltExecution = {
  execution: ResolvedCreateRoutineInput["execution"];
};

async function buildExecution(
  bb: Pick<BbPluginApi, "sdk">,
  options: ExecutionOptionValues,
): Promise<BuiltExecution> {
  const prompt = options.prompt;
  if (prompt === undefined) {
    throw cliError(
      "Provide --prompt, --provider and --model.",
      "missing_required",
    );
  }
  const provider = options.provider;
  const model = options.model;
  if (!provider || !model) {
    throw cliError(
      "Routines require --provider and --model alongside --prompt.",
      "missing_required",
    );
  }
  validateAgentTargetOptions(options);
  const environment = await buildAgentEnvironment(bb, options);
  const serviceTier = options["service-tier"];
  return {
    execution: {
      mode: "agent",
      prompt,
      providerId: provider,
      model,
      reasoningLevel: options.reasoning ?? "medium",
      ...(serviceTier === undefined ? {} : { serviceTier }),
      permissionMode: await resolvePermissionMode(
        bb,
        provider,
        options["permission-mode"],
        providerRoutingForEnvironment(environment),
      ),
      environment,
      ...(options["target-thread"]
        ? { targetThreadId: options["target-thread"] }
        : {}),
    },
  };
}

function hasAgentOptions(options: AgentOptionValues): boolean {
  return [
    options.prompt,
    options.provider,
    options.model,
    options.reasoning,
    options["service-tier"],
    options["clear-service-tier"] || undefined,
    options["permission-mode"],
    options["target-thread"],
    options.environment,
    options["new-environment"],
    options["base-branch"],
  ].some((value) => value !== undefined);
}

async function buildAgentExecutionUpdate(
  bb: Pick<BbPluginApi, "sdk">,
  options: AgentOptionValues,
): Promise<AgentExecutionUpdate | undefined> {
  if (!hasAgentOptions(options)) return undefined;

  validateAgentTargetOptions(options);
  const update: AgentExecutionUpdate = {};
  if (options.prompt !== undefined) {
    update.prompt = requireOptionValue("prompt", options.prompt);
  }
  if (options.provider !== undefined) {
    update.providerId = requireOptionValue("provider", options.provider);
  }
  if (options.model !== undefined) {
    update.model = requireOptionValue("model", options.model);
  }
  if (options.reasoning !== undefined) {
    update.reasoningLevel = options.reasoning;
  }
  const serviceTier = options["service-tier"];
  if (options["clear-service-tier"]) {
    update.serviceTier = null;
  } else if (serviceTier !== undefined) {
    update.serviceTier = serviceTier;
  }
  if (options["permission-mode"] !== undefined) {
    update.permissionMode = options["permission-mode"];
  }
  if (options["target-thread"] !== undefined) {
    update.target = {
      type: "target-thread",
      threadId: requireOptionValue("target-thread", options["target-thread"]),
    };
  } else if (
    options.environment !== undefined ||
    options["new-environment"] !== undefined
  ) {
    update.target = {
      type: "environment",
      environment: await buildAgentEnvironment(bb, options),
    };
  }
  return update;
}

async function buildUpdateRequest(
  bb: Pick<BbPluginApi, "sdk">,
  service: Pick<RoutineService, "get">,
  options: UpdateOptionValues,
  routineId: string,
  ctx: Pick<PluginCliContext, "projectId">,
): Promise<{ request: UpdateRoutineInput }> {
  const projectId = requireProjectId(options.project, ctx);
  const request: UpdateRoutineInput = { projectId, routineId };
  if (options.name !== undefined) request.name = options.name;
  if (
    options.cron !== undefined ||
    options.timezone !== undefined ||
    options.at !== undefined ||
    options.in !== undefined ||
    options.webhook
  ) {
    request.trigger = buildTrigger(options);
  } else if (hasWebhookConfigOptions(options)) {
    const current = await service.get({ projectId, routineId });
    if (!("trigger" in current) || current.trigger.triggerType !== "webhook") {
      throw cliError(
        "Webhook options need --webhook unless the routine already has a webhook trigger.",
        "unexpected_argument",
      );
    }
    request.trigger = buildWebhookTrigger(options, current.trigger);
  }
  if (options.secret !== undefined) {
    request.secret = options.secret;
  }
  const replacesAgentExecution =
    options.prompt !== undefined &&
    options.provider !== undefined &&
    options.model !== undefined;
  if (replacesAgentExecution) {
    request.execution = (await buildExecution(bb, options)).execution;
  } else {
    const agentUpdate = await buildAgentExecutionUpdate(bb, options);
    if (agentUpdate !== undefined) request.agent = agentUpdate;
  }
  if (
    request.name === undefined &&
    request.trigger === undefined &&
    request.secret === undefined &&
    request.execution === undefined &&
    request.agent === undefined
  ) {
    throw cliError(
      "No changes requested. Provide --name, schedule or webhook flags, a complete execution (--prompt --provider --model), or partial agent flags.",
      "missing_required",
    );
  }
  return { request };
}

function formatTimestamp(value: number | null): string {
  return value === null ? "-" : new Date(value).toLocaleString();
}

function formatRoutineTrigger(routine: RoutineResponse): string {
  if (routine.trigger.triggerType === "once") {
    return `once at ${formatTimestamp(routine.trigger.runAt)}`;
  }
  if (routine.trigger.triggerType === "webhook") {
    return "on webhook";
  }
  return `${routine.trigger.cron} (${routine.trigger.timezone})`;
}

type PrintableRoutine =
  | RoutineDetailResponse
  | Extract<RoutineReadProblem, { problem: "missing-agent-prompt" }>;

function printRoutine(
  routine: PrintableRoutine,
  status?: string,
): string {
  const lines = [
    "",
    `  ID:        ${routine.id}`,
    `  Name:      ${routine.name}`,
    ...(status === undefined ? [] : [`  Status:    ${status}`]),
    `  Enabled:   ${routine.enabled ? "yes" : "no"}`,
    `  Schedule:  ${formatRoutineTrigger(routine)}`,
    `  Next run:  ${formatTimestamp(routine.nextRunAt)}`,
    `  Last run:  ${formatTimestamp(routine.lastRunAt)}`,
    `  Runs:      ${routine.runCount}`,
    `  Origin:    ${routine.origin}`,
  ];
  {
    lines.push(
      `  Provider:  ${routine.execution.providerId}`,
      `  Model:     ${routine.execution.model}`,
      `  Reasoning: ${routine.execution.reasoningLevel}`,
      `  Tier:      ${routine.execution.serviceTier ?? "-"}`,
      `  Permission: ${routine.execution.permissionMode}`,
    );
  }
  if (routine.trigger.triggerType === "webhook") {
    lines.push(...webhookLines(routine.trigger, "webhook" in routine ? routine.webhook : undefined));
  }
  if (routine.lastError) lines.push(`  Error:     ${routine.lastError}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function webhookLines(
  trigger: RoutineWebhookTrigger,
  info: RoutineDetailResponse["webhook"],
): string[] {
  const lines = [
    `  URL:       ${info?.url ?? "(run `bb routine expose` to publish a public URL)"}`,
    `  Local:     ${info?.localUrl ?? "-"}`,
    "  Auth:      Authorization: Bearer <secret>, or X-Hub-Signature-256 (GitHub)",
  ];
  lines.push(
    `  Secret:    ${info?.secret ? "shown below" : "set (show --reveal-secret prints it)"}`,
    `  Filters:   ${trigger.filters.length === 0 ? "-" : trigger.filters.map(formatWebhookFilter).join("; ")}`,
    `  Dedupe:    ${trigger.dedupeKey ?? "-"}`,
  );
  return lines;
}

function printGeneratedSecret(routine: RoutineDetailResponse): string {
  const secret = routine.webhook?.secret;
  if (secret === undefined) return "";
  return [
    "Webhook secret. Send it as Authorization: Bearer <secret>, or enter it as the GitHub webhook secret:",
    `  ${secret}`,
    "Print it again with `bb routine show <id> --reveal-secret`.",
    "",
  ].join("\n");
}

function printDeliveryTable(deliveries: RoutineWebhookDelivery[]): string {
  return table(
    ["ID", "Received", "Status", "HTTP", "Run", "Reason"],
    deliveries.map((delivery) => [
      delivery.id,
      formatTimestamp(delivery.receivedAt),
      delivery.status,
      String(delivery.httpStatus),
      delivery.runId ?? "-",
      delivery.reason ?? "-",
    ]),
  );
}

function table(head: string[], rows: string[][]): string {
  const widths = head.map((label, index) =>
    Math.max(label.length, ...rows.map((row) => row[index]?.length ?? 0)),
  );
  const format = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join("  ")
      .trimEnd();
  return ["", format(head), ...rows.map(format), ""].join("\n") + "\n";
}

function printRoutineProblem(routine: RoutineReadProblem): string {
  if (routine.problem === "missing-agent-prompt") {
    return printRoutine(routine, "Prompt required");
  }
  return (
    [
      "",
      `  ID:        ${routine.id}`,
      `  Name:      ${routine.name}`,
      "  Status:    Invalid data",
      "",
    ].join("\n") + "\n"
  );
}

function printRoutineTable(routines: RoutineReadResult[]): string {
  return table(
    ["ID", "Name", "Status", "On", "Schedule", "Next run", "Runs", "Origin"],
    routines.map((routine) =>
      "problem" in routine
        ? routine.problem === "missing-agent-prompt"
          ? [
              routine.id,
              routine.name,
              "Prompt required",
              routine.enabled ? "yes" : "no",
              formatRoutineTrigger(routine),
              formatTimestamp(routine.nextRunAt),
              String(routine.runCount),
              routine.origin,
            ]
          : [
              routine.id,
              routine.name,
              "Invalid data",
              "-",
              "-",
              "-",
              "-",
              "-",
            ]
        : [
            routine.id,
            routine.name,
            "-",
            routine.enabled ? "yes" : "no",
            formatRoutineTrigger(routine),
            formatTimestamp(routine.nextRunAt),
            String(routine.runCount),
            routine.origin,
          ],
    ),
  );
}

function printRunTable(runs: RoutineRunResponse[]): string {
  return table(
    ["ID", "Status", "Trigger", "Started", "Thread", "Detail"],
    runs.map((run) => [
      run.id,
      run.status,
      run.trigger,
      formatTimestamp(run.startedAt),
      run.threadId ?? "-",
      run.skipReason ?? run.error ?? "-",
    ]),
  );
}

export function registerRoutineCli(args: {
  bb: Pick<BbPluginApi, "cli" | "sdk">;
  service: RoutineService;
  expose?: ExposeDeps;
}): void {
  const { bb, service } = args;
  const exposeDeps = args.expose;
  bb.cli.register(
    defineCli({
      name: "routine",
      summary:
        "Inspect and manage routines (scheduled or webhook agent runs)",
      description: DESCRIPTION,
      root: cliCommand({
        summary: "Show the routine commands",
        run: (input) => ({ exitCode: 0, stdout: input.help }),
      }),
      commands: {
        list: cliCommand({
          summary: "List routines for a project or a target thread",
          options: {
            project: {
              type: "string",
              placeholder: "id",
              description:
                "Project whose routines to list; required unless --target-thread is given",
            },
            "target-thread": {
              type: "string",
              placeholder: "thread-id",
              description:
                "List routines in any project that re-prompt this thread",
            },
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "at-most-one", options: ["project", "target-thread"] },
          ],
          run: (input, ctx) =>
            attempt(async () => {
              const targetThreadId = input.options["target-thread"];
              const result = service.list(
                targetThreadId === undefined
                  ? {
                      projectId: requireProjectId(input.options.project, ctx),
                    }
                  : {
                      targetThreadId: requireOptionValue(
                        "target-thread",
                        targetThreadId,
                      ),
                    },
              );
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(result)
                  : result.length === 0
                    ? "No routines found\n"
                    : printRoutineTable(result),
              };
            }),
        }),
        create: cliCommand({
          summary: "Create a routine",
          description:
            "Pick exactly one schedule flag (--cron, --at, --in, or --webhook) and the agent to run (--prompt --provider --model; a webhook routine defaults --prompt).",
          options: {
            project: PROJECT_OPTION,
            name: {
              type: "string",
              placeholder: "name",
              required: true,
              description: "Display name, at most 200 characters",
            },
            disabled: {
              type: "boolean",
              description: "Create the routine paused",
            },
            ...SCHEDULE_OPTIONS,
            ...WEBHOOK_OPTIONS,
            ...AGENT_OPTIONS,
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "exactly-one", options: ["cron", "at", "in", "webhook"] },
            { kind: "requires", option: "cron", needs: ["timezone"] },
            { kind: "requires", option: "timezone", needs: ["cron"] },
          ],
          run: (input, ctx) =>
            attempt(async () => {
              const projectId = requireProjectId(input.options.project, ctx);
              const options =
                input.options.webhook && input.options.prompt === undefined
                  ? { ...input.options, prompt: DEFAULT_WEBHOOK_PROMPT }
                  : input.options;
              const trigger = buildTrigger(options);
              const { execution } = await buildExecution(bb, options);
              const secret = input.options.secret;
              const request: ResolvedCreateRoutineInput = {
                projectId,
                name: input.options.name,
                enabled: !input.options.disabled,
                trigger,
                ...(secret === undefined ? {} : { secret }),
                execution,
                origin: ctx.threadId ? "agent" : "human",
                ...(ctx.threadId ? { createdByThreadId: ctx.threadId } : {}),
              };
              const created = await service.create(request);
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(created)
                  : `Routine created: ${created.id}\n${printRoutine(created)}${printGeneratedSecret(created)}`,
              };
            }),
        }),
        show: cliCommand({
          summary: "Show routine details, including a webhook routine's URL",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: {
            project: PROJECT_OPTION,
            "reveal-secret": {
              type: "boolean",
              description: "Also print a webhook routine's signature secret",
            },
            json: JSON_OPTION,
          },
          run: (input, ctx) =>
            attempt(async () => {
              const ref = {
                projectId: requireProjectId(input.options.project, ctx),
                routineId: input.positionals.routineId,
              };
              let found = await service.get(ref);
              if (
                input.options["reveal-secret"] &&
                !("problem" in found) &&
                found.webhook !== undefined
              ) {
                const { secret } = service.revealWebhookSecret(ref);
                found = { ...found, webhook: { ...found.webhook, secret } };
              }
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(found)
                  : "problem" in found
                    ? printRoutineProblem(found)
                    : `${printRoutine(found)}${
                        found.webhook?.secret
                          ? `  Secret value: ${found.webhook.secret}\n`
                          : ""
                      }`,
              };
            }),
        }),
        update: cliCommand({
          summary: "Update routine configuration",
          description:
            "Patch a routine with any subset of its flags; omitted settings keep their values. --prompt --provider --model together replace the execution.",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: {
            project: PROJECT_OPTION,
            name: {
              type: "string",
              placeholder: "name",
              description: "Replacement display name, at most 200 characters",
            },
            ...SCHEDULE_OPTIONS,
            ...WEBHOOK_OPTIONS,
            ...AGENT_OPTIONS,
            json: JSON_OPTION,
          },
          constraints: [
            { kind: "at-most-one", options: ["cron", "at", "in", "webhook"] },
            { kind: "requires", option: "cron", needs: ["timezone"] },
            { kind: "requires", option: "timezone", needs: ["cron"] },
          ],
          run: (input, ctx) =>
            attempt(async () => {
              const { request } = await buildUpdateRequest(
                bb,
                service,
                input.options,
                input.positionals.routineId,
                ctx,
              );
              const updated = await service.update(request);
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(updated)
                  : `Routine ${updated.id} updated\n${printRoutine(updated)}${printGeneratedSecret(updated)}`,
              };
            }),
        }),
        pause: cliCommand({
          summary: "Pause a routine",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: { project: PROJECT_OPTION, json: JSON_OPTION },
          run: (input, ctx) =>
            attempt(async () => {
              const updated = service.pause({
                projectId: requireProjectId(input.options.project, ctx),
                routineId: input.positionals.routineId,
              });
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(updated)
                  : `Routine ${updated.id} paused\n`,
              };
            }),
        }),
        resume: cliCommand({
          summary: "Resume a routine",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: { project: PROJECT_OPTION, json: JSON_OPTION },
          run: (input, ctx) =>
            attempt(async () => {
              const updated = service.resume({
                projectId: requireProjectId(input.options.project, ctx),
                routineId: input.positionals.routineId,
              });
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(updated)
                  : `Routine ${updated.id} resumed\n`,
              };
            }),
        }),
        run: cliCommand({
          summary: "Run a routine now",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: {
            project: PROJECT_OPTION,
            "idempotency-key": {
              type: "string",
              placeholder: "key",
              description:
                "Reuse the run started by an earlier call with this key, at most 200 characters",
            },
            json: JSON_OPTION,
          },
          run: (input, ctx) =>
            attempt(async () => {
              const idempotencyKey = input.options["idempotency-key"];
              const result = await service.run({
                projectId: requireProjectId(input.options.project, ctx),
                routineId: input.positionals.routineId,
                ...(idempotencyKey ? { idempotencyKey } : {}),
              });
              const threadLine = result.run.threadId
                ? `Thread: ${result.run.threadId}\n`
                : "";
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(result)
                  : `Run started: ${result.run.id}\n${threadLine}`,
              };
            }),
        }),
        runs: cliCommand({
          summary: "List routine runs",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: {
            project: PROJECT_OPTION,
            limit: {
              type: "integer",
              min: 1,
              max: ROUTINE_RUNS_LIMIT_MAX,
              default: ROUTINE_RUNS_LIMIT_DEFAULT,
              description: "How many recent runs to read",
            },
            json: JSON_OPTION,
          },
          run: (input, ctx) =>
            attempt(async () => {
              const result = service.runs({
                projectId: requireProjectId(input.options.project, ctx),
                routineId: input.positionals.routineId,
                limit: input.options.limit,
              });
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(result)
                  : result.runs.length === 0
                    ? "No runs found\n"
                    : printRunTable(result.runs),
              };
            }),
        }),
        "rotate-secret": cliCommand({
          summary:
            "Replace a webhook routine's secret and print it once; the old secret stops working",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: { project: PROJECT_OPTION, json: JSON_OPTION },
          run: (input, ctx) =>
            attempt(async () => {
              const rotated = await service.rotateWebhookSecret({
                projectId: requireProjectId(input.options.project, ctx),
                routineId: input.positionals.routineId,
              });
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(rotated)
                  : `Secret rotated for ${rotated.id}\n${printRoutine(rotated)}${printGeneratedSecret(rotated)}`,
              };
            }),
        }),
        deliveries: cliCommand({
          summary: "List recent webhook deliveries for a routine",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: {
            project: PROJECT_OPTION,
            limit: {
              type: "integer",
              min: 1,
              max: WEBHOOK_DELIVERIES_LIMIT_MAX,
              default: WEBHOOK_DELIVERIES_LIMIT_DEFAULT,
              description: "How many recent deliveries to read",
            },
            prompt: {
              type: "string",
              placeholder: "deliveryId",
              description: "Print only the prompt this delivery rendered",
            },
            json: JSON_OPTION,
          },
          run: (input, ctx) =>
            attempt(async () => {
              const result = service.deliveries({
                projectId: requireProjectId(input.options.project, ctx),
                routineId: input.positionals.routineId,
                limit: input.options.limit,
              });
              const promptFor = input.options.prompt;
              if (promptFor) {
                const delivery = result.deliveries.find(
                  (candidate) => candidate.id === promptFor,
                );
                if (!delivery) {
                  throw cliError(
                    `Delivery ${promptFor} not found in returned deliveries. Increase --limit if it is older.`,
                    "not_found",
                  );
                }
                return {
                  exitCode: 0,
                  stdout: input.options.json
                    ? jsonOutput(delivery)
                    : `${delivery.prompt ?? ""}\n`,
                };
              }
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput(result)
                  : result.deliveries.length === 0
                    ? "No deliveries found\n"
                    : printDeliveryTable(result.deliveries),
              };
            }),
        }),
        expose: cliCommand({
          summary:
            "Publish only /webhooks through Tailscale Funnel or a Cloudflare tunnel and save its public URL",
          description:
            "Detects the tunnel tool, mounts only /webhooks, saves publicBaseUrl, then sends a round-trip probe through the public URL. --status reports the current state and probes it; --off removes the mount and clears publicBaseUrl. This changes what is reachable from the internet, so run it only when you mean to.",
          options: {
            via: {
              type: "enum",
              values: ["tailscale", "cloudflare"],
              description: "Tunnel to use; required unless --status",
            },
            hostname: {
              type: "string",
              placeholder: "host",
              description: "Public hostname of an existing Cloudflare named tunnel (cloudflare only)",
            },
            status: { type: "boolean", description: "Show the current exposure and probe it" },
            off: { type: "boolean", description: "Remove the public /webhooks route and clear publicBaseUrl" },
            sudo: {
              type: "boolean",
              description: "Run tailscale through `sudo -n` when it needs root",
            },
            json: JSON_OPTION,
          },
          constraints: [{ kind: "at-most-one", options: ["status", "off"] }],
          run: (input) =>
            attempt(async () => {
              if (exposeDeps === undefined) {
                throw cliError("expose is not available in this host.", "unavailable");
              }
              const { via, hostname, status, off, sudo } = input.options;
              let report: ExposeReport;
              try {
                if (status) {
                  report = await exposeStatus(exposeDeps);
                } else {
                  if (via === undefined) {
                    throw cliError(
                      "Provide --via tailscale|cloudflare, or --status.",
                      "missing_required",
                    );
                  }
                  report = off
                    ? await exposeOff(exposeDeps, { via, sudo: sudo === true })
                    : await exposeOn(exposeDeps, {
                        via,
                        ...(hostname === undefined ? {} : { hostname }),
                        sudo: sudo === true,
                      });
                }
              } catch (error) {
                if (error instanceof ExposeError) {
                  throw new PluginCliError(error.message, {
                    code: "expose_failed",
                    ...(error.hint ? { hint: error.hint } : {}),
                  });
                }
                throw error;
              }
              const text = `${report.lines.join("\n")}\n${
                report.publicBaseUrl
                  ? `Routine URLs: ${report.publicBaseUrl}/webhooks/routines/<id>\n`
                  : ""
              }`;
              return {
                exitCode: report.ok ? 0 : 1,
                stdout: input.options.json ? jsonOutput(report) : text,
              };
            }),
        }),
        delete: cliCommand({
          summary: "Delete a routine",
          positionals: [ROUTINE_ID_POSITIONAL],
          options: {
            project: PROJECT_OPTION,
            yes: {
              type: "boolean",
              description: "Required. Confirms the routine is deleted",
            },
            json: JSON_OPTION,
          },
          run: (input, ctx) =>
            attempt(async () => {
              if (!input.options.yes) {
                throw cliError(
                  "Deletion requires --yes when run through the plugin CLI.",
                  "missing_required",
                );
              }
              const projectId = requireProjectId(input.options.project, ctx);
              const routineId = input.positionals.routineId;
              await service.delete({ projectId, routineId });
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? jsonOutput({ ok: true, id: routineId })
                  : `Routine ${routineId} deleted\n`,
              };
            }),
        }),
      },
    }),
  );
}
