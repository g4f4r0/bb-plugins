import { randomBytes } from "node:crypto";

function createId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("base64url").toLowerCase()}`;
}

export function createRoutineId(): string {
  return createId("rtn");
}

export function createRoutineRunId(): string {
  return createId("rrun");
}

export function createWebhookDeliveryId(): string {
  return createId("rwhd");
}
