import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { routineIdFromPath } from "./webhook.js";

export type WebhookRequestHandler = (
  request: Request,
  routineId: string,
) => Promise<Response>;

function toRequest(req: IncomingMessage, origin: string): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url ?? "/", origin), {
    method: req.method ?? "GET",
    headers,
    ...(hasBody
      ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }
      : {}),
  } as RequestInit);
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.end(Buffer.from(await response.arrayBuffer()));
}

function notFound(): Response {
  return new Response(JSON.stringify({ status: "rejected", reason: "not found" }), {
    status: 404,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Serves `POST /webhooks/routines/<id>` on a loopback port that a tunnel
 * publishes. Every other method or path is a 404. Resolves when the signal
 * aborts and the server has closed.
 */
export function serveWebhooks(args: {
  host: string;
  port: number;
  handle: WebhookRequestHandler;
  signal: AbortSignal;
  onError: (message: string) => void;
}): Promise<void> {
  const origin = `http://${args.host}:${args.port}`;
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const routineId = routineIdFromPath(new URL(req.url ?? "/", origin).pathname);
        if (req.method !== "POST" || routineId === null) {
          req.resume();
          await send(res, notFound());
          return;
        }
        await send(res, await args.handle(toRequest(req, origin), routineId));
      } catch (error) {
        args.onError(`Webhook request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
        }
        res.end(JSON.stringify({ status: "rejected", reason: "internal error" }));
      }
    })();
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(args.port, args.host, () => {
      server.off("error", reject);
      server.on("error", (error) => args.onError(`Webhook listener error: ${error.message}`));
    });
    const close = () => server.close(() => resolve());
    if (args.signal.aborted) close();
    else args.signal.addEventListener("abort", close, { once: true });
  });
}
