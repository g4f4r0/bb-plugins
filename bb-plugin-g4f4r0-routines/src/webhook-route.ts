import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createManualRun,
  decodeRoutineRow,
  findWebhookDedupe,
  getRoutine,
  getRoutineWebhook,
  insertWebhookDelivery,
  recordWebhookDedupe,
  type Db,
  type RoutineRow,
} from "./data.js";
import {
  WEBHOOK_BODY_MAX_BYTES,
  WEBHOOK_DEDUPE_TTL_MS,
  WEBHOOK_DELIVERIES_RETAINED,
  WEBHOOK_DELIVERY_BODY_EXCERPT_CHARS,
  WEBHOOK_DELIVERY_PROMPT_CHARS,
  WEBHOOK_FAILED_SIGNATURES_PER_MINUTE,
  WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE,
  WEBHOOK_RATE_LIMIT_PER_MINUTE,
  WEBHOOK_REJECTION_LOGS_PER_MINUTE,
} from "./limits.js";
import { publishRoutineChange } from "./realtime.js";
import type {
  RoutineWebhookDeliveryStatus,
  RoutineWebhookTrigger,
} from "./rpc-types.js";
import type { RoutineService } from "./service.js";
import {
  DEFAULT_WEBHOOK_PROMPT,
  MinuteRateLimiter,
  evaluateWebhookFilters,
  parseWebhookBody,
  renderDedupeKey,
  renderWebhookPrompt,
  verifyWebhookAuth,
  redactSecret,
  visibleHeaders,
  visibleQuery,
  type WebhookRequest,
} from "./webhook.js";

type WebhookRouteApi = Pick<BbPluginApi, "realtime" | "log">;

interface DeliveryRecord {
  status: RoutineWebhookDeliveryStatus;
  httpStatus: number;
  reason: string | null;
  runId?: string | null;
  dedupeKey?: string | null;
  prompt?: string | null;
  request?: WebhookRequest | null;
  bodyBytes?: number;
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function excerpt(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[truncated ${text.length - max} characters]`;
}

class BodyTooLargeError extends Error {}

async function readBodyCapped(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new BodyTooLargeError();
  }
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export interface WebhookHandlerDeps {
  bb: WebhookRouteApi;
  db: Db;
  service: Pick<RoutineService, "dispatchRun">;
  now?: () => number;
  maxBodyBytes?: number;
  rateLimitPerMinute?: number;
  failedSignaturesPerMinute?: number;
  globalRequestsPerMinute?: number;
}

export function createWebhookHandler(deps: WebhookHandlerDeps) {
  const { bb, db, service } = deps;
  const now = deps.now ?? Date.now;
  const maxBodyBytes = deps.maxBodyBytes ?? WEBHOOK_BODY_MAX_BYTES;
  const deliveryLimit = deps.rateLimitPerMinute ?? WEBHOOK_RATE_LIMIT_PER_MINUTE;
  const failureLimit =
    deps.failedSignaturesPerMinute ?? WEBHOOK_FAILED_SIGNATURES_PER_MINUTE;
  const globalLimit =
    deps.globalRequestsPerMinute ?? WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE;
  // Layered limits. The global limit caps all traffic before any lookup, which
  // with the body cap bounds the hashing work. Bad signatures have their own
  // per-routine budget, so a flood from someone who only knows a routine id
  // gets 429 without using up the signed-delivery budget; a correctly signed
  // request still goes through.
  const globalLimiter = new MinuteRateLimiter(globalLimit);
  const failureLimiter = new MinuteRateLimiter(failureLimit);
  const rateLimiter = new MinuteRateLimiter(deliveryLimit);
  // Caps log rows for rejected, rate-limited and duplicate deliveries so a
  // flood cannot grow the log; the HTTP answer is unchanged.
  const noisyLogLimiter = new MinuteRateLimiter(
    WEBHOOK_REJECTION_LOGS_PER_MINUTE,
  );

  function record(routine: RoutineRow, entry: DeliveryRecord): string | null {
    const noisy = entry.status !== "accepted" && entry.status !== "filtered";
    if (noisy && !noisyLogLimiter.take(routine.id, now())) return null;
    const delivery = insertWebhookDelivery(
      db,
      {
        routineId: routine.id,
        receivedAt: now(),
        status: entry.status,
        httpStatus: entry.httpStatus,
        reason: entry.reason,
        runId: entry.runId ?? null,
        dedupeKey: entry.dedupeKey ?? null,
        prompt:
          entry.prompt == null
            ? null
            : excerpt(entry.prompt, WEBHOOK_DELIVERY_PROMPT_CHARS),
        headers: entry.request ? JSON.stringify(entry.request.headers) : null,
        body: entry.request
          ? excerpt(entry.request.rawBody, WEBHOOK_DELIVERY_BODY_EXCERPT_CHARS)
          : null,
        bodyBytes: entry.bodyBytes ?? 0,
      },
      WEBHOOK_DELIVERIES_RETAINED,
    );
    publishRoutineChange(bb, routine.projectId, "routine-deliveries-changed");
    return delivery.id;
  }

  function respond(
    routine: RoutineRow,
    entry: DeliveryRecord,
    extra: Record<string, unknown> = {},
  ): Response {
    const deliveryId = record(routine, entry);
    return json(entry.httpStatus, {
      status: entry.status,
      ...(entry.reason === null ? {} : { reason: entry.reason }),
      ...(entry.runId ? { runId: entry.runId } : {}),
      ...(deliveryId ? { deliveryId } : {}),
      ...extra,
    });
  }

  /** Handles a POST to `/webhooks/routines/<routineId>`. */
  return async function handleWebhook(
    raw: Request,
    routineId: string,
  ): Promise<Response> {
    const url = new URL(raw.url);
    if (!globalLimiter.take("*", now())) {
      return json(429, {
        status: "rate-limited",
        reason: `more than ${globalLimit} webhook requests in a minute`,
      });
    }
    const routine = routineId === "" ? null : getRoutine(db, routineId);
    const webhook = routine === null ? null : getRoutineWebhook(db, routine.id);
    if (routine === null || webhook === null) {
      return json(404, { status: "rejected", reason: "unknown webhook" });
    }

    let rawBody: Uint8Array;
    try {
      rawBody = await readBodyCapped(raw, maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        return respond(routine, {
          status: "rejected",
          httpStatus: 413,
          reason: `body is larger than ${maxBodyBytes} bytes`,
        });
      }
      throw error;
    }
    const rawText = new TextDecoder().decode(rawBody);
    const headers = redactSecret(visibleHeaders(raw.headers), webhook.signatureSecret);
    const request: WebhookRequest = {
      method: raw.method,
      headers,
      query: redactSecret(visibleQuery(url), webhook.signatureSecret),
      body: parseWebhookBody(headers["content-type"], rawText),
      rawBody: rawText,
    };
    const base = { request, bodyBytes: rawBody.byteLength };

    const decoded = decodeRoutineRow(routine);
    if ("error" in decoded) {
      return respond(routine, {
        ...base,
        status: "rejected",
        httpStatus: 409,
        reason: "routine has invalid stored data",
      });
    }
    const { trigger: storedTrigger, execution } = decoded.routine;
    if (storedTrigger.triggerType !== "webhook") {
      return json(404, { status: "rejected", reason: "unknown webhook" });
    }
    const trigger: RoutineWebhookTrigger = storedTrigger;

    const signature = verifyWebhookAuth({
      secret: webhook.signatureSecret,
      headers: raw.headers,
      rawBody,
    });
    if (!signature.ok) {
      if (!failureLimiter.take(routine.id, now())) {
        return respond(routine, {
          ...base,
          status: "rate-limited",
          httpStatus: 429,
          reason: `more than ${failureLimit} failed signatures in a minute`,
        });
      }
      return respond(routine, {
        ...base,
        status: "rejected",
        httpStatus: 401,
        reason: signature.reason,
      });
    }
    if (!rateLimiter.take(routine.id, now())) {
      return respond(routine, {
        ...base,
        status: "rate-limited",
        httpStatus: 429,
        reason: `more than ${deliveryLimit} signed requests in a minute`,
      });
    }
    if (!routine.enabled) {
      return respond(routine, {
        ...base,
        status: "rejected",
        httpStatus: 409,
        reason: "routine is paused",
      });
    }

    const filtered = evaluateWebhookFilters(trigger.filters, request);
    if (!filtered.ok) {
      return respond(routine, {
        ...base,
        status: "filtered",
        httpStatus: 200,
        reason: filtered.reason,
      });
    }

    const dedupeKey =
      trigger.dedupeKey === undefined
        ? null
        : renderDedupeKey(trigger.dedupeKey, request);
    if (dedupeKey !== null) {
      const seen = findWebhookDedupe(db, {
        routineId: routine.id,
        dedupeKey,
        now: now(),
      });
      if (seen !== null) {
        return respond(routine, {
          ...base,
          status: "duplicate",
          httpStatus: 200,
          reason: "duplicate request key seen in the last 7 days",
          dedupeKey,
          runId: seen.runId,
        });
      }
    }

    const prompt = renderWebhookPrompt(
      execution.prompt.trim() === "" ? DEFAULT_WEBHOOK_PROMPT : execution.prompt,
      request,
    );

    const { run, deduped } = createManualRun(db, {
      routineId: routine.id,
      trigger: "webhook",
      now: now(),
    });
    if (deduped) {
      return respond(routine, {
        ...base,
        status: "rejected",
        httpStatus: 409,
        reason: `run ${run.id} is still running; redeliver later`,
        dedupeKey,
      });
    }
    if (dedupeKey !== null) {
      recordWebhookDedupe(db, {
        routineId: routine.id,
        dedupeKey,
        runId: run.id,
        expiresAt: now() + WEBHOOK_DEDUPE_TTL_MS,
      });
    }

    service.dispatchRun({ routine, run, execution: { ...execution, prompt } });
    return respond(routine, {
      ...base,
      status: "accepted",
      httpStatus: 202,
      reason: null,
      runId: run.id,
      dedupeKey,
      prompt,
    });
  };
}
