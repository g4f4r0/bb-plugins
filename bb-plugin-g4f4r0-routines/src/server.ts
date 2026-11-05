import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { migrations } from "./data.js";
import { ingestLegacyImport } from "./legacy-import.js";
import { pluginDataDirFromDb } from "./path.js";
import { routineRpcContract, createRpcHandlers } from "./rpc.js";
import {
  closeRoutineRunForSettledThread,
  disableRoutinesForDeletedThreadEvent,
  errorMessage,
  reconcileRunningRoutineRuns,
} from "./run.js";
import { registerRoutineCli } from "./cli.js";
import { createRoutineService } from "./service.js";
import { sleep, sweepDueRoutines, SWEEP_INTERVAL_MS } from "./sweep.js";
import { serveWebhooks } from "./webhook-listener.js";
import { runCommand } from "./expose.js";
import { createWebhookHandler } from "./webhook-route.js";

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    publicBaseUrl: {
      type: "string",
      label: "Public base URL for webhooks",
      description:
        "Public origin whose /webhooks path forwards to the webhook listener, such as https://host.ts.net. `bb routine expose` sets it. Routine URLs are <base>/webhooks/routines/<id>; leave empty to show only the local address.",
      default: "",
    },
    webhookPort: {
      type: "number",
      label: "Webhook listener port",
      description:
        "Loopback port for POST /webhooks/routines/<id>. Your tunnel publishes /webhooks to http://127.0.0.1:<port>/webhooks. Changes apply after `bb plugin reload`.",
      experimental_schema: z.number().int().min(1024).max(65535),
      default: 38990,
    },
  });
  const { webhookPort } = await settings.get();
  const listenerUrl = `http://127.0.0.1:${webhookPort}`;
  const db = bb.storage.database();
  bb.storage.migrate(db, migrations);
  const pluginDataDir = pluginDataDirFromDb(db);
  await ingestLegacyImport({ bb, db, pluginDataDir });

  const service = createRoutineService({
    bb,
    db,
    webhook: {
      listenerUrl,
      publicBaseUrl: async () => (await settings.get()).publicBaseUrl,
    },
  });

  const handleWebhook = createWebhookHandler({ bb, db, service });
  bb.background.service("webhook-listener", {
    async start(signal) {
      await serveWebhooks({
        host: "127.0.0.1",
        port: webhookPort,
        handle: handleWebhook,
        signal,
        onError: (message) => bb.log.error(message),
      });
    },
  });

  bb.rpc.register(routineRpcContract, createRpcHandlers(service));
  registerRoutineCli({
    bb,
    service,
    expose: {
      run: runCommand,
      fetch: (input, init) => fetch(input, init),
      listenerUrl,
      getPublicBaseUrl: async () => (await settings.get()).publicBaseUrl,
      setPublicBaseUrl: async (value) => {
        await settings.experimental_set({ publicBaseUrl: value });
      },
    },
  });

  bb.events.on("thread.idle", ({ thread }) => {
    closeRoutineRunForSettledThread(bb, db, {
      threadId: thread.id,
      status: "idle",
    });
  });
  bb.events.on("thread.failed", ({ thread, error }) => {
    closeRoutineRunForSettledThread(bb, db, {
      threadId: thread.id,
      status: "failed",
      error,
    });
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    disableRoutinesForDeletedThreadEvent(bb, db, thread.id);
  });

  bb.background.service("routine-sweep", {
    async start(signal) {
      try {
        await reconcileRunningRoutineRuns(bb, db);
      } catch (error) {
        bb.log.error(
          `Routine startup reconciliation failed: ${errorMessage(error)}`,
        );
      }
      while (!signal.aborted) {
        try {
          await sweepDueRoutines(bb, db);
        } catch (error) {
          bb.log.error(`Routine sweep failed: ${errorMessage(error)}`);
        }
        await sleep(SWEEP_INTERVAL_MS, signal);
      }
    },
  });
}
