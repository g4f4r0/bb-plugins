import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

describe("routine execution safety documentation", () => {
  it("describes terminal target-thread failures", async () => {
    const documentation = await readFile(
      new URL(
        "../skills/routines/references/runtime.md",
        import.meta.url,
      ),
      "utf8",
    );
    const normalized = documentation.replace(/\s+/g, " ");

    expect(normalized).toContain("unavailable target thread");
    expect(normalized).toContain("does not retry");
    expect(normalized).toContain("does not use the failure count");
    expect(normalized).toContain(
      "disables every enabled routine that targets the thread",
    );
  });
});
