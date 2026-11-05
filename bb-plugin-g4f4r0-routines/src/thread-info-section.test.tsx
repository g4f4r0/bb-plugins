// @vitest-environment jsdom

import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import type { RoutineResponse } from "./rpc-types.js";

const app = await loadPluginApp(() => import("../app"));

afterEach(cleanup);

function routine(
  overrides: Partial<RoutineResponse> = {},
): RoutineResponse {
  return {
    id: "auto_1",
    projectId: "proj_1",
    name: "Check CI",
    enabled: true,
    trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
    execution: {
      mode: "agent",
      prompt: "Check CI.",
      providerId: "claude",
      model: "claude-opus-5",
      reasoningLevel: "medium",
      permissionMode: "auto",
      environment: { type: "project-default" },
      targetThreadId: "thr_1",
    },
    origin: "agent",
    createdByThreadId: null,
    nextRunAt: null,
    lastRunAt: null,
    runCount: 0,
    lastRunStatus: null,
    lastRunThreadId: null,
    lastError: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("routines thread Info section", () => {
  it("lists the thread's routines, refreshes on any project's routine change but not run-only signals, and opens one", async () => {
    const section = app.threadInfoSections[0];
    if (section === undefined) throw new Error("missing Info section");
    let listed: RoutineResponse[] = [];
    const slot = renderSlot(
      section,
      { threadId: "thr_1", projectId: "proj_1", environment: null },
      { rpc: { routines_list: () => listed } },
    );

    await waitFor(() => {
      expect(slot.inspection.rpcCalls).toEqual([
        { method: "routines_list", input: { targetThreadId: "thr_1" } },
      ]);
    });
    expect(screen.queryByRole("region", { name: "Routines" })).toBeNull();

    await slot.behavior.emitRealtime("routines", {
      projectId: "proj_1",
      kind: "routine-runs-changed",
    });
    expect(slot.inspection.rpcCalls).toHaveLength(1);

    listed = [
      routine({
        trigger: { triggerType: "once", runAt: 1_700_000_000_000 },
        enabled: false,
        runCount: 1,
        lastRunStatus: "succeeded",
      }),
      routine({
        id: "auto_2",
        projectId: "proj_other",
        name: "Paused check",
        enabled: false,
      }),
    ];
    await slot.behavior.emitRealtime("routines", {
      projectId: "proj_other",
      kind: "routines-changed",
    });

    expect(
      await screen.findByRole("region", { name: "Routines" }),
    ).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.getByText("Paused")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Paused check" }));
    expect(slot.inspection.navigateCalls).toEqual([
      {
        method: "toPluginPanel",
        path: "routines",
        options: { subPath: "proj_other/auto_2" },
      },
    ]);
  });
});
