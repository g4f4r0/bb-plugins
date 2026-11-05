# Webhook routines

A webhook routine runs whenever another service calls its URL, for example
GitHub on a new pull request or a CI job that failed. It has no schedule, no
next run time, and it cannot be run manually.

## Create

```bash
bb routine create --project <id> --name "Review PRs" --webhook \
  --secret-stdin \
  --filter "headers.x-github-event=pull_request" \
  --filter "body.action in opened,reopened" \
  --dedupe-key "{{headers.x-github-delivery}}" \
  --prompt "Review this PR: {{body.pull_request.html_url}}" \
  --provider claude-code --model claude-haiku-5-5
```

- Every webhook has one secret, and a request without it never starts a run.
  Senders authenticate the two standard ways: `Authorization: Bearer <secret>`
  (any HTTP client), or GitHub's `X-Hub-Signature-256` HMAC of the raw body
  (enter the secret as the GitHub webhook secret, content type
  `application/json`).
- `--secret` (or `--secret-stdin`) sets the secret, 16 to 256 characters.
  When it is omitted, one is generated and printed once.
  `bb routine show <id> --reveal-secret` prints it again. Never paste a secret
  into chat or logs; if a sender puts it in another header or the query, it is
  redacted before prompts and the log.
- `--filter` is repeatable. Forms: `path=value`, `path in a,b`, and
  `path exists`. Paths start with `body.`, `headers.` or `query.`. A request
  runs only when every filter matches. Values compare as text; an object or a
  list only passes `exists`.
- `--dedupe-key` is a template. A request whose rendered key was accepted in
  the last 7 days is ignored. If any placeholder is missing, dedupe is skipped
  for that request.
- Without `--prompt`, the routine uses `Handle this webhook:\n{{request}}`.

Update the same flags with `bb routine update`. Webhook flags alone patch an
existing webhook trigger; `--clear-filters` and `--clear-dedupe-key` remove
them. A schedule flag (`--cron`, `--at`, `--in`) turns the routine back into a
scheduled one and deletes its URL.

## URL

```text
https://g4f4r0-server.garibaldi-mermaid.ts.net/webhooks/routines/<routineId>
```

The URL is not secret; the secret authenticates the request. The plugin
serves `POST /webhooks/routines/<id>` on its own loopback listener,
`http://127.0.0.1:38990` by default (setting `webhookPort`), and answers 404
for anything else. A tunnel publishes `/webhooks` from that listener, and the
`publicBaseUrl` setting holds the public origin. Without it, `show` prints
only the local URL. bb's hosted `getbb.app` gate does not forward
unauthenticated POSTs, so a public sender needs your own tunnel.

`bb routine rotate-secret <id>` replaces the secret and prints the new one
once. The old secret stops working immediately; the URL never changes.

## Expose

```bash
bb routine expose --via tailscale [--sudo]
bb routine expose --via cloudflare --hostname hooks.example.com
bb routine expose --status
bb routine expose --via tailscale --off
```

`expose` publishes only `/webhooks`, saves `publicBaseUrl`, and probes the
public URL: a POST for an unknown routine must come back as the plugin's own 404,
and `/api/v1/projects` must not be reachable. It exits non-zero when the
probe fails or the tool is missing. It changes what the internet can reach, so
run it only when the user asks.

- Tailscale: mounts `/webhooks` with
  `tailscale funnel --bg --https=443 --set-path=/webhooks http://127.0.0.1:38990/webhooks`
  and removes an older `/hooks` mount. Funnel keeps the rest of the path, so
  `/webhooks/routines/<id>` reaches the listener unchanged. Changing Funnel
  needs root: pass `--sudo` (runs `sudo -n`) or run
  `sudo tailscale set --operator=$USER` once.
- Cloudflare: does not create or edit tunnels. It prints the ingress rule a
  named tunnel needs (path `^/webhooks/` to the listener, then a 404
  catch-all; no rewrite is needed) and saves `publicBaseUrl` only after the
  round trip passes.

## Prompt placeholders

Agent prompts can use `{{body.path}}` (a JSON or form field, with numeric
segments for list items), `{{headers.name}}`, `{{query.name}}`, `{{body}}` (the
raw body) and `{{request}}` (method, headers, query and parsed body). A
placeholder with no value renders empty.

Each value is wrapped in a `<webhook-data-…>` tag marked as untrusted request
data. Inside a value, every currency sign and `@`, and a `/` that starts a
word, get an invisible word joiner after them, so `$skill`, `@file` and
`/command` do not act. This helps the agent separate data from instructions;
it does not guarantee the agent ignores what the text says. A valid signature
proves only which service sent the request, not who wrote its content.

`Authorization` and `Cookie` headers never reach prompts or the log.

## Responses and limits

| Case | HTTP | Logged as |
| --- | --- | --- |
| Run started | 202 | accepted |
| A filter failed | 200 | filtered |
| Repeated dedupe key | 200 | duplicate |
| Unknown routine | 404 | not logged |
| Missing or wrong secret or signature | 401 | rejected |
| Routine paused, or a run still running | 409 | rejected |
| Body over 1 MB | 413 | rejected |
| Rate limit hit | 429 | rate-limited |

Every webhook gets the same limits:

- 600 requests a minute across all routines, including unknown ones, checked
  before any lookup.
- 30 failed-auth requests a minute per routine. Beyond that, bad requests
  get 429; a correctly signed request still goes through, so a flood from
  someone who only knows the routine id cannot block the real sender.
- 60 authenticated requests a minute per routine.
- Bodies up to 1 MB, and one run at a time per routine.

A delivery that arrives while the previous run is still running is rejected
with 409 and its dedupe key is not recorded, so the sender can redeliver it.
Rejected, rate-limited and duplicate log entries are capped at 10 per routine
per minute; the HTTP answer is unchanged. The log keeps the newest 200
deliveries per routine.

## Deliveries

```bash
bb routine deliveries <id> --project <pid> [--limit <n>] [--prompt <deliveryId>] [--json]
```

Each entry records the time, status, HTTP code, reason, run id, dedupe key,
the rendered prompt and the first 4 KB of the body. The routine's detail view
shows the same list under Deliveries.
