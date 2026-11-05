# Routine runtime

Read this file before you diagnose retries, restarts, or target-thread
failures.

Each run starts a new thread with the routine's prompt, or re-prompts its
target thread. The run stays `running` until that thread settles: idle marks
it succeeded, a failed turn marks it failed.

## Execution safety

- A routine has at most one active run. A duplicate tick or manual request
  uses the active run. A webhook delivery that arrives during a run is
  rejected with 409.
- Failed recurring runs retry after 30 seconds and then 60 seconds. The third
  consecutive failure pauses the routine.
- A successful or skipped run clears the failure count. A resume command also
  clears the count.
- An unavailable target thread disables every enabled routine that targets
  the thread immediately. This path does not retry and does not use the failure
  count. The plugin treats a thread as unavailable when it is missing, deleted,
  archived, or cannot accept a run.
- Startup settles runs left open by a crash or forced quit. Runs without a
  thread become skipped. Other runs follow their thread state.
- Scheduled runs wait while no host is connected.
