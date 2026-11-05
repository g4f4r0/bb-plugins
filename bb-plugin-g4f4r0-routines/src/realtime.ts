import type { BbPluginApi } from "@get-bb/plugin-sdk";

type RoutineSignalKind =
  | "routines-changed"
  | "routine-runs-changed"
  | "routine-deliveries-changed";

export function publishRoutineChange(
  bb: Pick<BbPluginApi, "realtime">,
  projectId: string,
  kinds: RoutineSignalKind | RoutineSignalKind[],
): void {
  for (const kind of Array.isArray(kinds) ? kinds : [kinds]) {
    bb.realtime.publish("routines", { projectId, kind });
  }
}
