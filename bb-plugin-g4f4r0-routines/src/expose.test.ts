import { describe, expect, it } from "vitest";
import {
  ExposeError,
  exposeOff,
  exposeOn,
  exposeStatus,
  type CommandResult,
  type ExposeDeps,
} from "./expose.js";

const HOST = "box.tailnet.ts.net";
const LISTENER = "http://127.0.0.1:38990";
const TARGET = `${LISTENER}/webhooks`;

function fakeDeps(options: {
  tailscale?: boolean;
  cloudflared?: boolean;
  mounted?: boolean;
  legacy?: boolean;
  funnel?: boolean;
  funnelResult?: CommandResult;
  probeStatus?: number;
  probeReason?: string;
  apiStatus?: number;
  base?: string;
}) {
  const calls: string[][] = [];
  let base = options.base ?? "";
  const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
  const missing: CommandResult = { code: 127, stdout: "", stderr: "ENOENT" };
  const deps: ExposeDeps = {
    listenerUrl: LISTENER,
    getPublicBaseUrl: async () => base,
    setPublicBaseUrl: async (value) => {
      base = value ?? "";
    },
    run: async (command, args) => {
      calls.push([command, ...args]);
      const tool = command === "sudo" ? args[1] : command;
      const rest = command === "sudo" ? args.slice(2) : args;
      if (tool === "tailscale" && !options.tailscale) return missing;
      if (tool === "cloudflared") return options.cloudflared ? ok("cloudflared 2026") : missing;
      if (rest[0] === "--version") return ok("1.104.5");
      if (rest[0] === "status") return ok(JSON.stringify({ Self: { DNSName: `${HOST}.` } }));
      if (rest[0] === "serve") {
        return ok(
          JSON.stringify({
            Web: options.mounted
              ? { [`${HOST}:443`]: { Handlers: { "/webhooks": { Proxy: TARGET }, ...(options.legacy ? { "/hooks": { Proxy: "old" } } : {}) } } }
              : options.legacy
              ? { [`${HOST}:443`]: { Handlers: { "/hooks": { Proxy: "old" } } } }
              : {},
            AllowFunnel: options.funnel ? { [`${HOST}:443`]: true } : {},
          }),
        );
      }
      if (rest[0] === "funnel") return options.funnelResult ?? ok();
      return missing;
    },
    fetch: (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/webhooks/routines/rtn_expose_probe")) {
        return new Response(
          JSON.stringify({ status: "rejected", reason: options.probeReason ?? "unknown webhook" }),
          { status: options.probeStatus ?? 404 },
        );
      }
      return new Response("not found", { status: options.apiStatus ?? 404 });
    }) as typeof fetch,
  };
  return { deps, calls, base: () => base };
}

describe("bb routine expose", () => {
  it("mounts only /webhooks through Funnel, saves the base URL and proves the round trip", async () => {
    const fake = fakeDeps({ tailscale: true });
    const report = await exposeOn(fake.deps, { via: "tailscale" });
    expect(fake.calls).toContainEqual([
      "tailscale", "funnel", "--bg", "--https=443", "--set-path=/webhooks", TARGET,
    ]);
    expect(fake.base()).toBe(`https://${HOST}`);
    expect(report.ok).toBe(true);
    expect(report.lines.join("\n")).toContain("reaches the plugin");
    expect(report.lines.join("\n")).toContain("/api/v1/projects is not exposed (404)");
  });

  it("leaves an existing mount alone and uses sudo -n only when asked", async () => {
    const existing = fakeDeps({ tailscale: true, mounted: true, funnel: true });
    await exposeOn(existing.deps, { via: "tailscale" });
    expect(existing.calls.some((call) => call.includes("funnel"))).toBe(false);

    const sudo = fakeDeps({ tailscale: true });
    await exposeOn(sudo.deps, { via: "tailscale", sudo: true });
    expect(sudo.calls).toContainEqual([
      "sudo", "-n", "tailscale", "funnel", "--bg", "--https=443", "--set-path=/webhooks", TARGET,
    ]);
  });

  it("explains how to grant access when Funnel needs root", async () => {
    const fake = fakeDeps({
      tailscale: true,
      funnelResult: { code: 1, stdout: "", stderr: "sending serve config: Access denied: serve config denied" },
    });
    const error = await exposeOn(fake.deps, { via: "tailscale" }).catch((caught) => caught);
    expect(error).toBeInstanceOf(ExposeError);
    expect((error as ExposeError).hint).toContain("--operator=$USER");
    expect(fake.base()).toBe("");
  });

  it("fails with guidance when the chosen tool is missing", async () => {
    const none = fakeDeps({});
    await expect(exposeOn(none.deps, { via: "tailscale" })).rejects.toThrow(
      "Tailscale is not installed",
    );
    await expect(
      exposeOn(none.deps, { via: "cloudflare", hostname: "hooks.example.com" }),
    ).rejects.toThrow("cloudflared is not installed");
  });

  it("reports failure when the probe does not reach the plugin or more than /hooks is public", async () => {
    const wrongPath = fakeDeps({ tailscale: true, probeReason: "Not Found" });
    expect((await exposeOn(wrongPath.deps, { via: "tailscale" })).ok).toBe(false);
    const leaky = fakeDeps({ tailscale: true, apiStatus: 200 });
    const report = await exposeOn(leaky.deps, { via: "tailscale" });
    expect(report.ok).toBe(false);
    expect(report.lines.join("\n")).toContain("more than /webhooks is public");
  });

  it("only saves a Cloudflare base once the round trip passes", async () => {
    const failing = fakeDeps({ cloudflared: true, probeStatus: 502 });
    const report = await exposeOn(failing.deps, { via: "cloudflare", hostname: "hooks.example.com" });
    expect(report.ok).toBe(false);
    expect(failing.base()).toBe("");
    expect(report.lines.join("\n")).toContain(`path "^/webhooks/" -> ${LISTENER}`);
    const passing = fakeDeps({ cloudflared: true });
    await exposeOn(passing.deps, { via: "cloudflare", hostname: "https://hooks.example.com/" });
    expect(passing.base()).toBe("https://hooks.example.com");
  });

  it("removes the old /hooks mount when moving to /webhooks", async () => {
    const fake = fakeDeps({ tailscale: true, legacy: true });
    await exposeOn(fake.deps, { via: "tailscale" });
    expect(fake.calls).toContainEqual(["tailscale", "funnel", "--https=443", "--set-path=/hooks", "off"]);
    expect(fake.calls).toContainEqual([
      "tailscale", "funnel", "--bg", "--https=443", "--set-path=/webhooks", TARGET,
    ]);
  });

  it("reports status and turns the mount off", async () => {
    const fake = fakeDeps({ tailscale: true, mounted: true, funnel: true, base: `https://${HOST}` });
    const status = await exposeStatus(fake.deps);
    expect(status.ok).toBe(true);
    expect(status.lines.join("\n")).toContain(`funnel: on, https://${HOST}/webhooks -> ${TARGET}`);
    await exposeOff(fake.deps, { via: "tailscale" });
    expect(fake.calls).toContainEqual(["tailscale", "funnel", "--https=443", "--set-path=/webhooks", "off"]);
    expect(fake.base()).toBe("");
    expect((await exposeStatus(fake.deps)).ok).toBe(false);
  });
});
