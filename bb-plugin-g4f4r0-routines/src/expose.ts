import { execFile } from "node:child_process";
import { WEBHOOK_MOUNT_PATH, webhookPath } from "./webhook.js";

const LEGACY_MOUNT_PATH = "/hooks";

/**
 * Publishes only the plugin's /webhooks listener through a tunnel the machine
 * already has, saves the public base URL, and checks the result end to end.
 */

export type ExposeVia = "tailscale" | "cloudflare";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<CommandResult>;

export interface ExposeDeps {
  run: CommandRunner;
  fetch: typeof fetch;
  /** Loopback origin of the webhook listener, e.g. http://127.0.0.1:38990 */
  listenerUrl: string;
  getPublicBaseUrl(): Promise<string>;
  setPublicBaseUrl(value: string | null): Promise<void>;
}

export class ExposeError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function runCommand(
  command: string,
  args: readonly string[],
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: 30_000, maxBuffer: 1_048_576 },
      (error, stdout, stderr) => {
        const code =
          error === null
            ? 0
            : typeof (error as { code?: unknown }).code === "number"
              ? ((error as { code: number }).code)
              : 127;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (error?.message ?? "")) });
      },
    );
  });
}

async function hasCommand(run: CommandRunner, command: string): Promise<boolean> {
  const result = await run(command, ["--version"]).catch(() => null);
  return result !== null && result.code === 0;
}

async function tailscaleHost(run: CommandRunner): Promise<string> {
  const result = await run("tailscale", ["status", "--json"]);
  if (result.code !== 0) {
    throw new ExposeError(
      "Tailscale is installed but not running or not logged in.",
      "Run `tailscale up`, then retry.",
    );
  }
  const host = (JSON.parse(result.stdout) as { Self?: { DNSName?: string } })
    .Self?.DNSName?.replace(/\.$/u, "");
  if (!host) throw new ExposeError("Could not read this machine's Tailscale name.");
  return host;
}

export interface TailscaleState {
  host: string;
  /** Internal target the public /webhooks path forwards to, if mounted. */
  hooksTarget: string | null;
  /** Target of the pre-listener /hooks mount, if still present. */
  legacyTarget: string | null;
  funnelOn: boolean;
}

export async function tailscaleState(run: CommandRunner): Promise<TailscaleState> {
  const host = await tailscaleHost(run);
  const result = await run("tailscale", ["serve", "status", "--json"]);
  const parsed =
    result.code === 0 && result.stdout.trim() !== ""
      ? (JSON.parse(result.stdout) as {
          Web?: Record<string, { Handlers?: Record<string, { Proxy?: string }> }>;
          AllowFunnel?: Record<string, boolean>;
        })
      : {};
  const key = `${host}:443`;
  return {
    host,
    hooksTarget: parsed.Web?.[key]?.Handlers?.[WEBHOOK_MOUNT_PATH]?.Proxy ?? null,
    legacyTarget: parsed.Web?.[key]?.Handlers?.[LEGACY_MOUNT_PATH]?.Proxy ?? null,
    funnelOn: parsed.AllowFunnel?.[key] === true,
  };
}

function withSudo(sudo: boolean, args: string[]): [string, string[]] {
  return sudo ? ["sudo", ["-n", "tailscale", ...args]] : ["tailscale", args];
}

function mountTarget(deps: Pick<ExposeDeps, "listenerUrl">): string {
  return `${deps.listenerUrl.replace(/\/+$/u, "")}${WEBHOOK_MOUNT_PATH}`;
}

async function runFunnel(
  deps: Pick<ExposeDeps, "run">,
  sudo: boolean,
  args: string[],
): Promise<void> {
  const [command, argv] = withSudo(sudo, ["funnel", ...args]);
  const result = await deps.run(command, argv);
  if (result.code !== 0) {
    const output = `${result.stderr}${result.stdout}`;
    throw new ExposeError(
      `tailscale funnel failed: ${output.trim().split("\n")[0] ?? "unknown error"}`,
      /denied|root|sudo|password/iu.test(output) ? deniedHint() : undefined,
    );
  }
}

function deniedHint(): string {
  return "Tailscale needs root to change Funnel. Run `sudo tailscale set --operator=$USER` once, or rerun with --sudo.";
}

export interface RoundTrip {
  ok: boolean;
  lines: string[];
}

/**
 * Sends a probe through the public URL. A request for an unknown routine must
 * come back as the plugin's own 404, which proves the path reaches the
 * plugin; for an origin-level mount, a bb API path must not be reachable.
 */
export async function roundTrip(
  deps: Pick<ExposeDeps, "fetch">,
  publicBaseUrl: string,
  checkOrigin: boolean,
): Promise<RoundTrip> {
  const base = publicBaseUrl.replace(/\/+$/u, "");
  const lines: string[] = [];
  let ok = true;
  const probePath = webhookPath("rtn_expose_probe");
  const probe = `${base}${probePath}`;
  try {
    const response = await deps.fetch(probe, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await response.json().catch(() => null)) as { reason?: string } | null;
    if (response.status === 404 && body?.reason === "unknown webhook") {
      lines.push(`ok    POST ${probe} reaches the plugin (404 unknown webhook, as expected)`);
    } else {
      ok = false;
      lines.push(`FAIL  POST ${probe} returned HTTP ${response.status}, not the plugin's 404`);
    }
  } catch (error) {
    ok = false;
    lines.push(`FAIL  POST ${probe}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (checkOrigin) {
    const origin = new URL(base).origin;
    try {
      const response = await deps.fetch(`${origin}/api/v1/projects`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 404) {
        lines.push(`ok    GET ${origin}/api/v1/projects is not exposed (404)`);
      } else {
        ok = false;
        lines.push(`FAIL  GET ${origin}/api/v1/projects returned HTTP ${response.status}; more than /webhooks is public`);
      }
    } catch (error) {
      ok = false;
      lines.push(`FAIL  GET ${origin}/api/v1/projects: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { ok, lines };
}

export interface ExposeReport {
  ok: boolean;
  publicBaseUrl: string | null;
  lines: string[];
}

export async function exposeStatus(deps: ExposeDeps): Promise<ExposeReport> {
  const lines: string[] = [];
  const base = (await deps.getPublicBaseUrl()).trim();
  lines.push(`publicBaseUrl: ${base === "" ? "(not set)" : base}`);
  const tailscale = await hasCommand(deps.run, "tailscale");
  const cloudflare = await hasCommand(deps.run, "cloudflared");
  lines.push(`tailscale: ${tailscale ? "installed" : "not found"}`);
  lines.push(`cloudflared: ${cloudflare ? "installed" : "not found"}`);
  if (tailscale) {
    try {
      const state = await tailscaleState(deps.run);
      const mounted = state.hooksTarget === mountTarget(deps);
      lines.push(
        `funnel: ${state.funnelOn && mounted ? `on, https://${state.host}${WEBHOOK_MOUNT_PATH} -> ${state.hooksTarget}` : state.hooksTarget ? `/webhooks mounted to ${state.hooksTarget}${state.funnelOn ? "" : " (tailnet only)"}` : "/webhooks not mounted"}`,
      );
    } catch (error) {
      lines.push(`funnel: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (base === "") return { ok: false, publicBaseUrl: null, lines };
  const check = await roundTrip(deps, base, true);
  return { ok: check.ok, publicBaseUrl: base, lines: [...lines, ...check.lines] };
}

export async function exposeOn(
  deps: ExposeDeps,
  options: { via: ExposeVia; hostname?: string; sudo?: boolean },
): Promise<ExposeReport> {
  if (options.via === "cloudflare") return exposeCloudflare(deps, options.hostname);
  if (options.hostname !== undefined) {
    throw new ExposeError(
      "--hostname is only used with --via cloudflare; Funnel uses this machine's Tailscale name.",
    );
  }
  if (!(await hasCommand(deps.run, "tailscale"))) {
    throw new ExposeError(
      "Tailscale is not installed on this machine.",
      "Install Tailscale and run `tailscale up`, or use --via cloudflare.",
    );
  }
  const before = await tailscaleState(deps.run);
  const lines: string[] = [];
  if (before.legacyTarget !== null) {
    await runFunnel(deps, options.sudo === true, [
      "--https=443",
      `--set-path=${LEGACY_MOUNT_PATH}`,
      "off",
    ]);
    lines.push(`Removed the old Funnel ${LEGACY_MOUNT_PATH} mount`);
  }
  if (before.funnelOn && before.hooksTarget === mountTarget(deps)) {
    lines.push(`Funnel already serves https://${before.host}${WEBHOOK_MOUNT_PATH}`);
  } else {
    await runFunnel(deps, options.sudo === true, [
      "--bg",
      "--https=443",
      `--set-path=${WEBHOOK_MOUNT_PATH}`,
      mountTarget(deps),
    ]);
    lines.push(`Funnel on: https://${before.host}${WEBHOOK_MOUNT_PATH} -> ${mountTarget(deps)}`);
  }
  const base = `https://${before.host}`;
  await deps.setPublicBaseUrl(base);
  lines.push(`Saved publicBaseUrl = ${base}`);
  const check = await roundTrip(deps, base, true);
  return { ok: check.ok, publicBaseUrl: base, lines: [...lines, ...check.lines] };
}

async function exposeCloudflare(
  deps: ExposeDeps,
  hostname: string | undefined,
): Promise<ExposeReport> {
  if (!(await hasCommand(deps.run, "cloudflared"))) {
    throw new ExposeError(
      "cloudflared is not installed on this machine.",
      "Install cloudflared and create a named tunnel for your domain, or use --via tailscale.",
    );
  }
  if (hostname === undefined || hostname.trim() === "") {
    throw new ExposeError("--via cloudflare needs --hostname <public host>.");
  }
  const host = hostname.trim().replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
  const base = `https://${host}`;
  const lines = [
    "This command does not create or edit Cloudflare tunnels. Configure the named tunnel so only /webhooks is public:",
    `  ingress for ${host}: path "^${WEBHOOK_MOUNT_PATH}/" -> ${deps.listenerUrl}, then a final "http_status:404" rule.`,
  ];
  const check = await roundTrip(deps, base, true);
  if (check.ok) {
    await deps.setPublicBaseUrl(base);
    lines.push(`Saved publicBaseUrl = ${base}`);
  } else {
    lines.push("publicBaseUrl not saved until the round trip passes.");
  }
  return { ok: check.ok, publicBaseUrl: check.ok ? base : null, lines: [...lines, ...check.lines] };
}

export async function exposeOff(
  deps: ExposeDeps,
  options: { via: ExposeVia; sudo?: boolean },
): Promise<ExposeReport> {
  const lines: string[] = [];
  if (options.via === "tailscale") {
    const state = await tailscaleState(deps.run);
    if (state.hooksTarget === null && state.legacyTarget === null) {
      lines.push("Funnel has no /webhooks mount; nothing to turn off.");
    }
    for (const [path, target] of [
      [WEBHOOK_MOUNT_PATH, state.hooksTarget],
      [LEGACY_MOUNT_PATH, state.legacyTarget],
    ] as const) {
      if (target === null) continue;
      await runFunnel(deps, options.sudo === true, ["--https=443", `--set-path=${path}`, "off"]);
      lines.push(`Removed the Funnel ${path} mount on https://${state.host}`);
    }
  } else {
    lines.push("Remove the /webhooks rule from your Cloudflare tunnel yourself; this command does not edit Cloudflare.");
  }
  await deps.setPublicBaseUrl(null);
  lines.push("Cleared publicBaseUrl");
  return { ok: true, publicBaseUrl: null, lines };
}
