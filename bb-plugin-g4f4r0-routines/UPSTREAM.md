# Upstream

Routines is a fork of bb's built-in Automations plugin.

- Source: https://github.com/get-bb/bb/tree/desktop-v0.48.1/plugins/automations
- Commit: e003e9510cbfd3bb6c26a28630b46ffb1c242a44 (tag `desktop-v0.48.1`)
- License: MIT (see `LICENSE`)

## What changed from upstream

- Renamed automation to routine everywhere ("routine" in prose): plugin id
  `g4f4r0-routines`, label "Routines", CLI `bb routine`,
  RPC methods `routines_*`, realtime channel, skill, UI text, script variables
  (`BB_ROUTINE_ID`, `BB_ROUTINE_RUN_ID`), id prefixes (`rtn_`, `rrun_`), and the
  `routine-storage` working-directory value.
- Vendored the `@bb/shared-ui` components it uses into `components/`, `lib/`
  and `hooks/` (same paths as `packages/shared-ui/src`). `components/ui/icon.tsx`
  is the plugin-registry flavor that wraps the SDK icon.
- Standalone package setup: npm dependencies instead of workspace links, `tsc`
  instead of `tsrs`, no `prepare:bundled` script, and no Storybook story.
- `src/composer.test.ts`: mention offsets adjusted for the shorter prompt.

- Added webhook triggers (not in upstream): `src/webhook.ts`,
  `src/webhook-route.ts`, `webhook-view.tsx`, the `webhook` trigger and run
  trigger, three tables in migration 4, and the `rotate-secret` and `deliveries`
  commands. Expect conflicts in `rpc-types.ts`, `service.ts`, `cli.ts`,
  `data.ts` and `detail-view.tsx` when syncing.

- Removed script mode (not in upstream): routines run agent prompts only.
  `script-runner.ts`, `script-files.ts` and `working-directory.ts` are gone,
  and migration 5 deletes script routines and drops `run_mode`, `output` and
  `exit_code`. Skip upstream script patches when syncing.

## Syncing upstream fixes

Diff `plugins/automations` between the tag above and a newer bb tag, then apply
the same automation-to-routine rename to the patch before applying it here.
