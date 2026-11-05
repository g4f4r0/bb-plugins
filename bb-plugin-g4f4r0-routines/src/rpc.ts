import {
  routineDetailReadResultSchema,
  routineDetailResponseSchema,
  routineListResponseSchema,
  routineResponseSchema,
  routineRunListResponseSchema,
  routineRunRpcResponseSchema,
  routineRunsInputSchema,
  routinesOverviewResponseSchema,
  createRoutineInputSchema,
  listRoutinesInputSchema,
  projectRoutineInputSchema,
  runRoutineInputSchema,
  updateRoutineInputSchema,
  routineRevealWebhookSecretResponseSchema,
  routineWebhookDeliveriesInputSchema,
  routineWebhookDeliveryListResponseSchema,
} from "./rpc-types.js";
import { z } from "zod";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import type { RoutineService } from "./service.js";

export const routineRpcContract = defineRpcContract({
  routines_overview: {
    input: z.null(),
    output: routinesOverviewResponseSchema,
  },
  routines_list: {
    input: listRoutinesInputSchema,
    output: routineListResponseSchema,
  },
  routines_get: {
    input: projectRoutineInputSchema,
    output: routineDetailReadResultSchema,
  },
  routines_create: {
    input: createRoutineInputSchema,
    output: routineDetailResponseSchema,
  },
  routines_update: {
    input: updateRoutineInputSchema,
    output: routineDetailResponseSchema,
  },
  routines_delete: {
    input: projectRoutineInputSchema,
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  routines_pause: {
    input: projectRoutineInputSchema,
    output: routineResponseSchema,
  },
  routines_resume: {
    input: projectRoutineInputSchema,
    output: routineResponseSchema,
  },
  routines_run: {
    input: runRoutineInputSchema,
    output: routineRunRpcResponseSchema,
  },
  routines_runs: {
    input: routineRunsInputSchema,
    output: routineRunListResponseSchema,
  },
  routines_rotate_webhook_secret: {
    input: projectRoutineInputSchema,
    output: routineDetailResponseSchema,
  },
  routines_reveal_webhook_secret: {
    input: projectRoutineInputSchema,
    output: routineRevealWebhookSecretResponseSchema,
  },
  routines_webhook_deliveries: {
    input: routineWebhookDeliveriesInputSchema,
    output: routineWebhookDeliveryListResponseSchema,
  },
});

export function createRpcHandlers(service: RoutineService) {
  return {
    routines_overview() {
      return service.overview();
    },
    routines_list(input: z.output<typeof listRoutinesInputSchema>) {
      return service.list(input);
    },
    routines_get(input: z.output<typeof projectRoutineInputSchema>) {
      return service.get(input);
    },
    routines_create(input: z.output<typeof createRoutineInputSchema>) {
      return service.create(input);
    },
    routines_update(input: z.output<typeof updateRoutineInputSchema>) {
      return service.update(input);
    },
    routines_delete(input: z.output<typeof projectRoutineInputSchema>) {
      return service.delete(input);
    },
    routines_pause(input: z.output<typeof projectRoutineInputSchema>) {
      return service.pause(input);
    },
    routines_resume(input: z.output<typeof projectRoutineInputSchema>) {
      return service.resume(input);
    },
    routines_run(input: z.output<typeof runRoutineInputSchema>) {
      return service.run(input);
    },
    routines_runs(input: z.output<typeof routineRunsInputSchema>) {
      return service.runs(input);
    },
    routines_rotate_webhook_secret(
      input: z.output<typeof projectRoutineInputSchema>,
    ) {
      return service.rotateWebhookSecret(input);
    },
    routines_reveal_webhook_secret(
      input: z.output<typeof projectRoutineInputSchema>,
    ) {
      return service.revealWebhookSecret(input);
    },
    routines_webhook_deliveries(
      input: z.output<typeof routineWebhookDeliveriesInputSchema>,
    ) {
      return service.deliveries(input);
    },
  };
}
