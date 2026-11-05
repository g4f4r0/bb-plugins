Schedule work once or on a repeat, or start it from a webhook, and let bb run it while you do something else. Each run starts an agent thread with the routine's prompt, or re-prompts a thread you pick.

## What you get

- A Routines panel in the sidebar. Create, edit, pause, resume, and run routines there. Each routine shows its run history.
- Three trigger types. Use a cron expression with a timezone for repeating work. Use a date, or a delay such as `2h`, for one-shot work. Use a webhook to run whenever another service, such as GitHub, calls the routine's URL.
- Webhook checks. Every webhook requires its secret, sent as `Authorization: Bearer` or a GitHub signature, and is rate limited. Filter on headers or body fields, ignore repeated deliveries, and rotate the secret. Request values reach the agent marked as untrusted. Each routine keeps a deliveries log with the prompt each request produced.
- Agent settings. Pick the provider, model, reasoning level, and permission mode. Start a new thread, re-prompt an existing thread, or create a new worktree for each run.

## For agents

Agents get the `routines` skill and the `bb routine` command: `create`, `list`, `show`, `update`, `pause`, `resume`, `run`, `runs`, `deliveries`, `rotate-secret`, `expose`, and `delete`. All commands accept `--json`. Threads that a routine starts cannot create routines.

Runs use the providers you already have installed.

Webhook URLs look like `<publicBaseUrl>/webhooks/routines/<id>`. The plugin serves them on its own loopback listener (setting `webhookPort`, default 38990). `bb routine expose --via tailscale|cloudflare` publishes only `/webhooks` through your own tunnel, saves `publicBaseUrl`, and checks the round trip.
