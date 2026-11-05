---
name: routines
description: "Schedule or manage recurring, one-shot, and webhook-triggered BB agent routines."
---

# Routines

A routine runs an agent prompt on a schedule, once, or whenever its webhook URL is called. Each run spawns a thread with the prompt, or re-prompts a target thread.

Use the top-level `bb routine` command. The CLI routes it to this plugin.

Pass `--project` explicitly for every routine command. Inside a thread, routines are stamped origin `agent` and record the creating thread automatically. Routine-spawned threads cannot create routines.

Personal supports routines with `--project proj_personal`. Use `bb project list --include-personal --json` to include it in discovery; an empty default project list does not mean Personal is unavailable.

Creating:

```bash
bb routine create --project <id> --name "..." [schedule flags] --prompt "..." --provider <id> --model <model>
```

For creation flags and defaults, read
[references/creation.md](references/creation.md).

For routines started by another service (GitHub, CI, any HTTP POST), read
[references/webhooks.md](references/webhooks.md) for `--webhook`, signatures,
filters, dedupe, prompt placeholders and the deliveries log.

Read [references/runtime.md](references/runtime.md) before you diagnose
retries, restarts, or target-thread failures.

Managing:

```bash
bb routine list --project <id>
bb routine list --target-thread <threadId>
bb routine show <routineId> --project <id>
bb routine update <routineId> --project <id> [--name <name>] [schedule flags] [partial agent flags | --prompt --provider --model]
bb routine pause <routineId> --project <id>
bb routine resume <routineId> --project <id>
bb routine run <routineId> --project <id> [--idempotency-key <key>]
bb routine runs <routineId> --project <id> [--limit <count>]
bb routine deliveries <routineId> --project <id> [--limit <count>] [--prompt <deliveryId>]
bb routine rotate-secret <routineId> --project <id>
bb routine expose --via tailscale|cloudflare [--hostname <h>] | --status | --via <tool> --off
bb routine delete <routineId> --project <id> --yes
```

`list --target-thread` returns routines in any project that re-prompt that
thread; the thread's Info tab shows the same list. It does not include
routines the thread merely created.

For partial updates, mode replacement, execution targets, or damaged records,
read [references/updates.md](references/updates.md). Every command supports `--json`.

`bb routine <command> --help` prints that command's exact arguments, options,
accepted values, and rules. Unknown commands, unknown options, and stray
arguments are rejected rather than ignored, and a failure under `--json` also
prints a `{"ok":false,"error":{"code","message","hint"}}` envelope on stdout.
