import { describe, expect, it } from "vitest";
import { buildRoutineEditThreadPrompt } from "../lib/edit-prompt.js";

describe("routine edit thread prompt", () => {
  it("gives the thread an unambiguous writable routine locator", () => {
    expect(
      buildRoutineEditThreadPrompt({
        name: "Daily triage",
        projectId: "proj_123",
        routineId: "auto_456",
      }),
    ).toBe(
      'Edit the bb routine "Daily triage" (ID auto_456) in project proj_123. I want to ',
    );
  });
});
