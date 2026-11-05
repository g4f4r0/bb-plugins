import type { ComposerDraftSnapshot } from "@get-bb/plugin-sdk/app";
import { describe, expect, it } from "vitest";
import { withCreateRoutinePrompt } from "../composer.js";

describe("withCreateRoutinePrompt", () => {
  it("replaces a leading command, keeps later pills, and is idempotent", () => {
    const draft: ComposerDraftSnapshot = {
      text: "/plan check @spec daily",
      mentions: [
        {
          kind: "command",
          trigger: "/",
          name: "plan",
          source: "command",
          origin: "user",
          argumentHint: null,
          label: "plan",
          from: 0,
          to: 5,
        },
        { kind: "project", projectId: "p", label: "spec", from: 12, to: 17 },
      ],
      attachments: [],
    };

    const next = withCreateRoutinePrompt(draft);

    expect(next.text).toBe("Create a new bb routine to check @spec daily");
    expect(next.mentions).toEqual([
      { kind: "project", projectId: "p", label: "spec", from: 33, to: 38 },
    ]);
    expect(withCreateRoutinePrompt({ ...draft, ...next })).toEqual(next);
  });
});
