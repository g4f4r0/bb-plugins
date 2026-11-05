import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { WEBHOOK_TEMPLATE_VALUE_MAX_CHARS } from "./limits.js";
import type { WebhookFilter } from "./rpc-types.js";

/** Public and listener path prefix for routine webhooks. */
export const WEBHOOK_ROUTES_PREFIX = "/webhooks/routines/";
/** Path prefix the tunnel publishes; everything under it goes to the listener. */
export const WEBHOOK_MOUNT_PATH = "/webhooks";
export const DEFAULT_WEBHOOK_PROMPT = "Handle this webhook:\n{{request}}";
export const GITHUB_SIGNATURE_HEADER = "x-hub-signature-256";

/** Headers never exposed to prompts or the deliveries log. */
const HIDDEN_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "x-bb-plugin-token",
]);
const HIDDEN_QUERY = new Set<string>();

export function createWebhookSecret(): string {
  return randomBytes(32).toString("hex");
}

/** Constant-time string comparison that does not leak length. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(left, right) && a.length === b.length;
}

/** Path of a routine's webhook, e.g. `/webhooks/routines/rtn_abc`. */
export function webhookPath(routineId: string): string {
  return `${WEBHOOK_ROUTES_PREFIX}${encodeURIComponent(routineId)}`;
}

/** Routine id from a listener path, or null when the path is not a routine webhook. */
export function routineIdFromPath(pathname: string): string | null {
  if (!pathname.startsWith(WEBHOOK_ROUTES_PREFIX)) return null;
  const rest = pathname.slice(WEBHOOK_ROUTES_PREFIX.length).replace(/\/$/u, "");
  if (rest === "" || rest.includes("/")) return null;
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

/** `<publicBaseUrl>/webhooks/routines/<id>`, or null without a public base. */
export function webhookUrl(
  publicBaseUrl: string,
  routineId: string,
): string | null {
  const base = publicBaseUrl.trim().replace(/\/+$/u, "");
  return base === "" ? null : `${base}${webhookPath(routineId)}`;
}

export type SignatureCheck =
  | { ok: true }
  | { ok: false; reason: string };

/** Verifies GitHub's `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>`. */
export function verifyGithubSignature(args: {
  secret: string;
  header: string;
  rawBody: Uint8Array;
}): boolean {
  const expected = `sha256=${createHmac("sha256", args.secret)
    .update(args.rawBody)
    .digest("hex")}`;
  return constantTimeEqual(args.header.trim().toLowerCase(), expected);
}

/**
 * Authenticates a request with the routine's secret, the two common ways:
 * `Authorization: Bearer <secret>` from any sender, or GitHub's
 * `X-Hub-Signature-256` signature of the raw body.
 */
export function verifyWebhookAuth(args: {
  secret: string;
  headers: Headers;
  rawBody: Uint8Array;
}): SignatureCheck {
  const authorization = args.headers.get("authorization")?.trim() ?? "";
  if (authorization !== "") {
    const bearer = /^Bearer\s+(.+)$/iu.exec(authorization)?.[1]?.trim();
    if (bearer === undefined) {
      return { ok: false, reason: "Authorization must be Bearer <secret>" };
    }
    return constantTimeEqual(bearer, args.secret)
      ? { ok: true }
      : { ok: false, reason: "invalid bearer secret" };
  }
  const signature = args.headers.get(GITHUB_SIGNATURE_HEADER)?.trim() ?? "";
  if (signature !== "") {
    return verifyGithubSignature({ secret: args.secret, header: signature, rawBody: args.rawBody })
      ? { ok: true }
      : { ok: false, reason: "invalid signature in X-Hub-Signature-256" };
  }
  return {
    ok: false,
    reason: "missing secret: send Authorization: Bearer <secret> or X-Hub-Signature-256",
  };
}

export interface WebhookRequest {
  method: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  /** Parsed JSON or form fields, else the raw text. */
  body: unknown;
  rawBody: string;
}

export function visibleHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (!HIDDEN_HEADERS.has(key)) result[key] = value;
  });
  return result;
}

/**
 * Replaces the routine secret wherever a sender put it in a header or query
 * value, so a misplaced secret never reaches prompts or the deliveries log.
 */
export function redactSecret(
  values: Record<string, string>,
  secret: string,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(values)) {
    result[name] = value.includes(secret)
      ? value.split(secret).join("[redacted]")
      : value;
  }
  return result;
}

export function visibleQuery(url: URL): Record<string, string> {
  const result: Record<string, string> = {};
  url.searchParams.forEach((value, name) => {
    if (!HIDDEN_QUERY.has(name)) result[name] = value;
  });
  return result;
}

export function parseWebhookBody(
  contentType: string | undefined,
  rawBody: string,
): unknown {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "application/x-www-form-urlencoded") {
    const fields: Record<string, string> = {};
    new URLSearchParams(rawBody).forEach((value, name) => {
      fields[name] = value;
    });
    return fields;
  }
  if (type === "application/json" || type.endsWith("+json") || type === "") {
    try {
      return JSON.parse(rawBody) as unknown;
    } catch {
      return rawBody;
    }
  }
  return rawBody;
}

const MISSING = Symbol("missing");

/** Resolves `body.a.b`, `headers.name` or `query.name`; `body` alone is raw. */
function resolveValue(
  request: WebhookRequest,
  path: string,
): unknown | typeof MISSING {
  if (path === "request") return requestSnapshot(request);
  if (path === "body") return request.rawBody === "" ? MISSING : request.rawBody;
  const [root, ...rest] = path.split(".");
  if (rest.length === 0) return MISSING;
  if (root === "headers") {
    return request.headers[rest.join(".").toLowerCase()] ?? MISSING;
  }
  if (root === "query") return request.query[rest.join(".")] ?? MISSING;
  if (root !== "body") return MISSING;
  let current: unknown = request.body;
  for (const segment of rest) {
    if (current === null || typeof current !== "object") return MISSING;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return MISSING;
    current = (current as Record<string, unknown>)[segment];
  }
  return current === undefined ? MISSING : current;
}

export function requestSnapshot(request: WebhookRequest): {
  method: string;
  headers: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
} {
  return {
    method: request.method,
    headers: request.headers,
    query: request.query,
    body: request.body,
  };
}

function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null) return "null";
  return JSON.stringify(value, null, 2);
}

const INVISIBLE = "⁠";

/**
 * Neutralizes mention-like syntax in untrusted text: every currency sign and
 * `@`, and a `/` that starts a word, get an invisible word joiner after them,
 * so `$skill`, `@file` and `/command` do not act.
 */
export function neutralizeWebhookText(text: string): string {
  return text
    .replace(/[\p{Sc}@]/gu, (match) => `${match}${INVISIBLE}`)
    .replace(/(^|\s)\/(?=\S)/gu, (_match, lead: string) => `${lead}/${INVISIBLE}`);
}

const PLACEHOLDER = /\{\{\s*([^{}\s]+)\s*\}\}/gu;

function truncate(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n[truncated ${text.length - max} characters]`;
}

/**
 * Renders a prompt template. Each resolved value is wrapped in a
 * `<webhook-data-NONCE>` tag marked untrusted; the nonce is random per render
 * so a value cannot close its own tag. Missing values render empty.
 */
export function renderWebhookPrompt(
  template: string,
  request: WebhookRequest,
  nonce = randomBytes(6).toString("hex"),
): string {
  const tag = `webhook-data-${nonce}`;
  return template.replace(PLACEHOLDER, (_all, path: string) => {
    const value = resolveValue(request, path);
    if (value === MISSING) return "";
    const text = truncate(
      neutralizeWebhookText(valueText(value)),
      WEBHOOK_TEMPLATE_VALUE_MAX_CHARS,
    ).replaceAll(`</${tag}`, `<⁠/${tag}`);
    return `<${tag} source="${path}" trust="untrusted request data">\n${text}\n</${tag}>`;
  });
}

/**
 * Renders a duplicate-request key. Returns null when any placeholder is
 * missing or the render is empty, which skips dedupe for that request.
 */
export function renderDedupeKey(
  template: string,
  request: WebhookRequest,
): string | null {
  let missing = false;
  const rendered = template.replace(PLACEHOLDER, (_all, path: string) => {
    const value = path === "request" ? MISSING : resolveValue(request, path);
    if (value === MISSING || (value !== null && typeof value === "object")) {
      missing = true;
      return "";
    }
    return valueText(value);
  });
  if (missing || rendered.trim() === "") return null;
  return rendered.length <= 512
    ? rendered
    : createHash("sha256").update(rendered).digest("hex");
}

export type FilterResult = { ok: true } | { ok: false; reason: string };

function describeFilter(filter: WebhookFilter): string {
  switch (filter.op) {
    case "equals":
      return `${filter.path}=${filter.value}`;
    case "in":
      return `${filter.path} in ${filter.values.join(",")}`;
    case "exists":
      return `${filter.path} exists`;
  }
}

export function formatWebhookFilter(filter: WebhookFilter): string {
  return describeFilter(filter);
}

/** Every filter must match; the first failure is reported. */
export function evaluateWebhookFilters(
  filters: readonly WebhookFilter[],
  request: WebhookRequest,
): FilterResult {
  for (const filter of filters) {
    const value = resolveValue(request, filter.path);
    let matched: boolean;
    if (filter.op === "exists") {
      matched = value !== MISSING && value !== null;
    } else if (
      value === MISSING ||
      value === null ||
      typeof value === "object"
    ) {
      matched = false;
    } else {
      const text = valueText(value);
      matched =
        filter.op === "equals"
          ? text === filter.value
          : filter.values.includes(text);
    }
    if (!matched) {
      return { ok: false, reason: `filter did not match: ${describeFilter(filter)}` };
    }
  }
  return { ok: true };
}

/**
 * Parses CLI filter syntax: `path=value`, `path in a,b`, or `path exists`.
 */
export function parseWebhookFilter(raw: string): WebhookFilter {
  const text = raw.trim();
  const exists = /^(\S+)\s+exists$/u.exec(text);
  if (exists?.[1]) return { path: exists[1], op: "exists" };
  const inMatch = /^(\S+)\s+in\s+(.+)$/u.exec(text);
  if (inMatch?.[1] && inMatch[2]) {
    return {
      path: inMatch[1],
      op: "in",
      values: inMatch[2].split(",").map((value) => value.trim()),
    };
  }
  const eq = text.indexOf("=");
  if (eq > 0) {
    return {
      path: text.slice(0, eq).trim(),
      op: "equals",
      value: text.slice(eq + 1).trim(),
    };
  }
  throw new Error(
    `Invalid filter ${JSON.stringify(raw)}. Use path=value, "path in a,b", or "path exists".`,
  );
}

/** Sliding one-minute window counter keyed by routine id. */
export class MinuteRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly limit: number) {}

  take(key: string, now = Date.now()): boolean {
    const windowStart = now - 60_000;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > windowStart);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}
