import { z } from "zod";
import {
  ROUTINE_IDEMPOTENCY_KEY_MAX_LENGTH,
  ROUTINE_NAME_MAX_LENGTH,
  ROUTINE_RUNS_LIMIT_DEFAULT,
  ROUTINE_RUNS_LIMIT_MAX,
  SCHEDULE_CRON_MAX_LENGTH,
  SCHEDULE_TIMEZONE_MAX_LENGTH,
  WEBHOOK_DELIVERIES_LIMIT_DEFAULT,
  WEBHOOK_DELIVERIES_LIMIT_MAX,
  WEBHOOK_FILTERS_MAX,
  WEBHOOK_SECRET_MAX_LENGTH,
  WEBHOOK_SECRET_MIN_LENGTH,
  WEBHOOK_TEMPLATE_MAX_LENGTH,
} from "./limits.js";

export { ROUTINE_RUNS_LIMIT_MAX } from "./limits.js";

export const permissionModeSchema = z.enum(["accept-edits", "auto", "full"]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;
export const reasoningLevelSchema = z.string().min(1);
export type ReasoningLevel = z.infer<typeof reasoningLevelSchema>;
export const serviceTierSchema = z.string().min(1);
export type ServiceTier = z.infer<typeof serviceTierSchema>;

export const unmanagedBranchSpecSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("existing"), name: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("new"), baseBranch: z.string().min(1) }).strict(),
]);

export const workspaceArgsSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("unmanaged"),
      path: z.string().min(1).nullable(),
      branch: unmanagedBranchSpecSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("managed-worktree"),
      baseBranch: z.discriminatedUnion("kind", [
        z
          .object({ kind: z.literal("named"), name: z.string().min(1) })
          .strict(),
        z.object({ kind: z.literal("default") }).strict(),
      ]),
    })
    .strict(),
  z.object({ type: z.literal("personal") }).strict(),
]);

export const reuseEnvironmentSchema = z
  .object({
    type: z.literal("reuse"),
    environmentId: z.string().min(1),
  })
  .strict();

export const hostEnvironmentSchema = z
  .object({
    type: z.literal("host"),
    hostId: z.string().min(1).optional(),
    workspace: workspaceArgsSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.workspace.type !== "personal" && value.hostId === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "hostId is required unless workspace.type is personal",
        path: ["hostId"],
      });
    }
  });

export const projectDefaultEnvironmentSchema = z
  .object({ type: z.literal("project-default") })
  .strict();

export const agentEnvironmentSchema = z.discriminatedUnion("type", [
  reuseEnvironmentSchema,
  hostEnvironmentSchema,
  projectDefaultEnvironmentSchema,
]);
export type AgentEnvironment = z.infer<typeof agentEnvironmentSchema>;

export const routineOriginSchema = z.enum(["human", "app", "agent"]);
export type RoutineOrigin = z.infer<typeof routineOriginSchema>;
export const routineRunStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "skipped",
]);
export type RoutineRunStatus = z.infer<typeof routineRunStatusSchema>;
export const routineRunTriggerSchema = z.enum([
  "schedule",
  "manual",
  "webhook",
]);
export type RoutineRunTrigger = z.infer<typeof routineRunTriggerSchema>;
const routineScheduleTriggerSchema = z
  .object({
    triggerType: z.literal("schedule"),
    cron: z.string().min(1).max(SCHEDULE_CRON_MAX_LENGTH),
    timezone: z.string().min(1).max(SCHEDULE_TIMEZONE_MAX_LENGTH),
  })
  .strict();
const routineOnceTriggerSchema = z
  .object({
    triggerType: z.literal("once"),
    runAt: z.number().int().positive(),
  })
  .strict();
export const WEBHOOK_VALUE_PATH_PATTERN =
  /^(?:body|headers|query)(?:\.[^.\s{}]+)+$/u;
const webhookValuePathSchema = z
  .string()
  .max(WEBHOOK_TEMPLATE_MAX_LENGTH)
  .regex(WEBHOOK_VALUE_PATH_PATTERN, {
    message:
      "A filter path starts with body., headers. or query., for example headers.x-github-event",
  });
const webhookFilterValueSchema = z
  .string()
  .min(1)
  .max(WEBHOOK_TEMPLATE_MAX_LENGTH)
  .refine((value) => !value.includes(",") && value.trim() === value, {
    message: "A filter value cannot contain a comma or start or end with a space",
  });
export const webhookFilterSchema = z.discriminatedUnion("op", [
  z
    .object({
      path: webhookValuePathSchema,
      op: z.literal("equals"),
      value: webhookFilterValueSchema,
    })
    .strict(),
  z
    .object({
      path: webhookValuePathSchema,
      op: z.literal("in"),
      values: z.array(webhookFilterValueSchema).min(1).max(50),
    })
    .strict(),
  z.object({ path: webhookValuePathSchema, op: z.literal("exists") }).strict(),
]);
export type WebhookFilter = z.infer<typeof webhookFilterSchema>;

const routineWebhookTriggerSchema = z
  .object({
    triggerType: z.literal("webhook"),
    filters: z.array(webhookFilterSchema).max(WEBHOOK_FILTERS_MAX).default([]),
    dedupeKey: z
      .string()
      .min(1)
      .max(WEBHOOK_TEMPLATE_MAX_LENGTH)
      .refine((value) => /\{\{\s*[^{}\s]+\s*\}\}/u.test(value), {
        message: "A duplicate request key must contain a placeholder such as {{headers.x-github-delivery}}",
      })
      .optional(),
  })
  .strict();
export type RoutineWebhookTrigger = z.infer<typeof routineWebhookTriggerSchema>;

export const routineTriggerSchema = z.discriminatedUnion("triggerType", [
  routineScheduleTriggerSchema,
  routineOnceTriggerSchema,
  routineWebhookTriggerSchema,
]);
export type RoutineTrigger = z.infer<typeof routineTriggerSchema>;

const routineAgentExecutionSchema = z
  .object({
    mode: z.literal("agent"),
    prompt: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    reasoningLevel: reasoningLevelSchema.default("medium"),
    serviceTier: serviceTierSchema.optional(),
    permissionMode: permissionModeSchema,
    environment: agentEnvironmentSchema,
    targetThreadId: z.string().min(1).optional(),
  })
  .strict();

export const routineExecutionSchema = routineAgentExecutionSchema;
export type RoutineExecution = z.infer<typeof routineExecutionSchema>;

const legacyEmptyPromptAgentExecutionSchema =
  routineAgentExecutionSchema.extend({ prompt: z.literal("") });
export const persistedRoutineExecutionSchema = routineExecutionSchema;
export const repairableRoutineExecutionSchema = z.union([
  routineExecutionSchema,
  legacyEmptyPromptAgentExecutionSchema,
]);

const routineExecutionRequestSchema = routineAgentExecutionSchema;
export type RoutineExecutionRequest = z.output<
  typeof routineExecutionRequestSchema
>;

const agentExecutionTargetSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("target-thread"),
      threadId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal("environment"),
      environment: agentEnvironmentSchema,
    })
    .strict(),
]);

const agentExecutionUpdateSchema = z
  .object({
    prompt: z.string().min(1).optional(),
    providerId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    reasoningLevel: reasoningLevelSchema.optional(),
    serviceTier: serviceTierSchema.nullable().optional(),
    permissionMode: permissionModeSchema.optional(),
    target: agentExecutionTargetSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.prompt !== undefined ||
      value.providerId !== undefined ||
      value.model !== undefined ||
      value.reasoningLevel !== undefined ||
      value.serviceTier !== undefined ||
      value.permissionMode !== undefined ||
      value.target !== undefined,
    { message: "at least one agent execution field is required" },
  );
export type AgentExecutionUpdate = z.infer<typeof agentExecutionUpdateSchema>;

export const routineResponseSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    trigger: routineTriggerSchema,
    execution: routineExecutionSchema,
    origin: routineOriginSchema,
    createdByThreadId: z.string().min(1).nullable(),
    nextRunAt: z.number().nullable(),
    lastRunAt: z.number().nullable(),
    runCount: z.number().int().min(0),
    lastRunStatus: routineRunStatusSchema.nullable(),
    lastRunThreadId: z.string().min(1).nullable(),
    lastError: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();
export type RoutineResponse = z.infer<typeof routineResponseSchema>;

export const routineWebhookInfoSchema = z
  .object({
    path: z.string().min(1),
    localUrl: z.string().min(1),
    url: z.string().min(1).nullable(),
    secret: z.string().min(1).optional(),
  })
  .strict();
export type RoutineWebhookInfo = z.infer<typeof routineWebhookInfoSchema>;

export const routineDetailResponseSchema = routineResponseSchema.extend({
  execution: routineExecutionSchema,
  webhook: routineWebhookInfoSchema.optional(),
});
export type RoutineDetailResponse = z.infer<
  typeof routineDetailResponseSchema
>;

export const legacyEmptyPromptRoutineResponseSchema =
  routineResponseSchema.extend({
    execution: legacyEmptyPromptAgentExecutionSchema,
  });

const invalidStoredRoutineReadProblemSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    name: z.string(),
    problem: z.literal("invalid-stored-data"),
  })
  .strict();
export const missingAgentPromptRoutineReadProblemSchema =
  legacyEmptyPromptRoutineResponseSchema.extend({
    problem: z.literal("missing-agent-prompt"),
  });
export const routineReadProblemSchema = z.discriminatedUnion("problem", [
  missingAgentPromptRoutineReadProblemSchema,
  invalidStoredRoutineReadProblemSchema,
]);
export type RoutineReadProblem = z.infer<typeof routineReadProblemSchema>;
export const routineReadResultSchema = z.union([
  routineResponseSchema,
  routineReadProblemSchema,
]);
export type RoutineReadResult = z.infer<typeof routineReadResultSchema>;
export const routineDetailReadResultSchema = z.union([
  routineDetailResponseSchema,
  routineReadProblemSchema,
]);
export type RoutineDetailReadResult = z.infer<
  typeof routineDetailReadResultSchema
>;

export const routineRunResponseSchema = z
  .object({
    id: z.string(),
    routineId: z.string(),
    threadId: z.string().min(1).nullable(),
    status: routineRunStatusSchema,
    trigger: routineRunTriggerSchema,
    skipReason: z.string().nullable(),
    error: z.string().nullable(),
    scheduledFor: z.number(),
    startedAt: z.number(),
    finishedAt: z.number().nullable(),
  })
  .strict();
export type RoutineRunResponse = z.infer<typeof routineRunResponseSchema>;

export const projectRoutineInputSchema = z
  .object({
    projectId: z.string().min(1),
    routineId: z.string().min(1),
  })
  .strict();

export const webhookSecretSchema = z
  .string()
  .min(WEBHOOK_SECRET_MIN_LENGTH)
  .max(WEBHOOK_SECRET_MAX_LENGTH);

export const listRoutinesInputSchema = z.union([
  z.object({ projectId: z.string().min(1) }).strict(),
  z.object({ targetThreadId: z.string().min(1) }).strict(),
]);
export type ListRoutinesInput = z.infer<typeof listRoutinesInputSchema>;

export const createRoutineInputSchema = z
  .object({
    projectId: z.string().min(1),
    name: z.string().min(1).max(ROUTINE_NAME_MAX_LENGTH),
    enabled: z.boolean().default(true),
    trigger: routineTriggerSchema,
    execution: routineExecutionRequestSchema,
    secret: webhookSecretSchema.optional(),
    origin: routineOriginSchema,
    createdByThreadId: z.string().min(1).optional(),
  })
  .strict();
export type CreateRoutineInput = z.input<typeof createRoutineInputSchema>;
export type ResolvedCreateRoutineInput = z.output<
  typeof createRoutineInputSchema
>;

export const updateRoutineInputSchema = z
  .object({
    projectId: z.string().min(1),
    routineId: z.string().min(1),
    name: z.string().min(1).max(ROUTINE_NAME_MAX_LENGTH).optional(),
    trigger: routineTriggerSchema.optional(),
    secret: webhookSecretSchema.optional(),
    execution: routineExecutionRequestSchema.optional(),
    agent: agentExecutionUpdateSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.name !== undefined ||
      value.trigger !== undefined ||
      value.secret !== undefined ||
      value.execution !== undefined ||
      value.agent !== undefined,
    { message: "at least one field is required" },
  )
  .refine(
    (value) =>
      [value.execution, value.agent].filter(
        (entry) => entry !== undefined,
      ).length <= 1,
    {
      message: "execution and agent updates cannot be combined",
    },
  );
export type UpdateRoutineInput = z.infer<typeof updateRoutineInputSchema>;

export const runRoutineInputSchema = projectRoutineInputSchema
  .extend({
    idempotencyKey: z
      .string()
      .min(1)
      .max(ROUTINE_IDEMPOTENCY_KEY_MAX_LENGTH)
      .optional(),
  })
  .strict();
export type RunRoutineInput = z.infer<typeof runRoutineInputSchema>;

export const routineRunsInputSchema = projectRoutineInputSchema
  .extend({
    limit: z
      .number()
      .int()
      .positive()
      .max(ROUTINE_RUNS_LIMIT_MAX)
      .default(ROUTINE_RUNS_LIMIT_DEFAULT),
    cursor: z.string().min(1).optional(),
  })
  .strict();
export type ResolvedRoutineRunsInput = z.output<
  typeof routineRunsInputSchema
>;

export const routineListResponseSchema = z.array(routineReadResultSchema);

export const routineRunListResponseSchema = z
  .object({
    runs: z.array(routineRunResponseSchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type RoutineRunListResponse = z.infer<
  typeof routineRunListResponseSchema
>;

export const routineRunRpcResponseSchema = z
  .object({ run: routineRunResponseSchema })
  .strict();
export type RoutineRunRpcResponse = z.infer<
  typeof routineRunRpcResponseSchema
>;

const routinesOverviewEntrySchema = z
  .object({
    routine: routineReadResultSchema,
    project: z.object({ id: z.string(), name: z.string() }).strict(),
  })
  .strict();
export const routinesOverviewResponseSchema = z
  .object({ routines: z.array(routinesOverviewEntrySchema) })
  .strict();
export type RoutinesOverviewResponse = z.infer<
  typeof routinesOverviewResponseSchema
>;

export const routineWebhookDeliveryStatusSchema = z.enum([
  "accepted",
  "filtered",
  "duplicate",
  "rejected",
  "rate-limited",
]);
export type RoutineWebhookDeliveryStatus = z.infer<
  typeof routineWebhookDeliveryStatusSchema
>;

export const routineWebhookDeliverySchema = z
  .object({
    id: z.string(),
    routineId: z.string(),
    receivedAt: z.number(),
    status: routineWebhookDeliveryStatusSchema,
    httpStatus: z.number().int(),
    reason: z.string().nullable(),
    runId: z.string().nullable(),
    dedupeKey: z.string().nullable(),
    prompt: z.string().nullable(),
    headers: z.string().nullable(),
    body: z.string().nullable(),
    bodyBytes: z.number().int().min(0),
  })
  .strict();
export type RoutineWebhookDelivery = z.infer<
  typeof routineWebhookDeliverySchema
>;

export const routineWebhookDeliveriesInputSchema = projectRoutineInputSchema
  .extend({
    limit: z
      .number()
      .int()
      .positive()
      .max(WEBHOOK_DELIVERIES_LIMIT_MAX)
      .default(WEBHOOK_DELIVERIES_LIMIT_DEFAULT),
  })
  .strict();
export type ResolvedRoutineWebhookDeliveriesInput = z.output<
  typeof routineWebhookDeliveriesInputSchema
>;

export const routineWebhookDeliveryListResponseSchema = z
  .object({ deliveries: z.array(routineWebhookDeliverySchema) })
  .strict();
export type RoutineWebhookDeliveryListResponse = z.infer<
  typeof routineWebhookDeliveryListResponseSchema
>;

export const routineRevealWebhookSecretResponseSchema = z
  .object({ secret: z.string() })
  .strict();
