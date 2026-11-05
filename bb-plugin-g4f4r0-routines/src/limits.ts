export const ROUTINE_NAME_MAX_LENGTH = 200;
export const SCHEDULE_CRON_MAX_LENGTH = 100;
export const SCHEDULE_TIMEZONE_MAX_LENGTH = 100;
export const ROUTINE_IDEMPOTENCY_KEY_MAX_LENGTH = 200;
export const ROUTINE_RUNS_LIMIT_DEFAULT = 50;
export const ROUTINE_RUNS_LIMIT_MAX = 200;
export const WEBHOOK_BODY_MAX_BYTES = 1_048_576;
/** Signed deliveries per routine per minute. */
export const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
/** Requests with a missing or bad signature per routine per minute. */
export const WEBHOOK_FAILED_SIGNATURES_PER_MINUTE = 30;
/** All webhook requests, any routine or none, per minute. */
export const WEBHOOK_GLOBAL_REQUESTS_PER_MINUTE = 600;
export const WEBHOOK_REJECTION_LOGS_PER_MINUTE = 10;
export const WEBHOOK_DEDUPE_TTL_MS = 7 * 24 * 60 * 60_000;
export const WEBHOOK_DELIVERIES_RETAINED = 200;
export const WEBHOOK_DELIVERIES_LIMIT_DEFAULT = 20;
export const WEBHOOK_DELIVERIES_LIMIT_MAX = 200;
export const WEBHOOK_DELIVERY_BODY_EXCERPT_CHARS = 4_096;
export const WEBHOOK_DELIVERY_PROMPT_CHARS = 16_384;
export const WEBHOOK_TEMPLATE_VALUE_MAX_CHARS = 100_000;
export const WEBHOOK_FILTERS_MAX = 20;
export const WEBHOOK_TEMPLATE_MAX_LENGTH = 500;
export const WEBHOOK_SECRET_MIN_LENGTH = 16;
export const WEBHOOK_SECRET_MAX_LENGTH = 256;
