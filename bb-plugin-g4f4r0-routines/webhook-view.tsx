import { useState, type ReactNode } from "react";
import type {
  RoutineDetailResponse,
  RoutineWebhookDelivery,
  RoutineWebhookDeliveryStatus,
  RoutineWebhookTrigger,
  WebhookFilter,
} from "./src/rpc-types";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import {
  ResourceActionButton,
  ResourceActivitySection,
  ResourceDefinitionSection,
  ResourceDetailCollection,
} from "@/components/ui/resource-list";
import { cn } from "@/lib/utils";
import { formatScheduleRunTime } from "./lib/format-schedule";

export interface RoutineDeliveriesViewState {
  deliveries: readonly RoutineWebhookDelivery[];
  loading: boolean;
  error: string | null;
  retry: () => void;
}

function formatFilter(filter: WebhookFilter): string {
  switch (filter.op) {
    case "equals":
      return `${filter.path} = ${filter.value}`;
    case "in":
      return `${filter.path} is one of ${filter.values.join(", ")}`;
    case "exists":
      return `${filter.path} exists`;
  }
}

function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-baseline gap-3 px-2 py-1 text-sm">
      <span className="w-24 shrink-0 text-subtle-foreground">{label}</span>
      <span className="min-w-0 flex-1 break-words text-foreground">
        {children}
      </span>
    </div>
  );
}

export function WebhookTriggerSection({
  routine,
  trigger,
  pending,
  onCopy,
  onCopySecret,
  onRotate,
}: {
  routine: RoutineDetailResponse;
  trigger: RoutineWebhookTrigger;
  pending: boolean;
  onCopy: (text: string) => void;
  onCopySecret: () => void;
  onRotate: () => void;
}) {
  const info = routine.webhook;
  const address = info?.url ?? info?.path ?? null;
  return (
    <ResourceDefinitionSection
      label="Webhook"
      actions={
        <ResourceActionButton
          label="Rotate secret"
          tooltipLabel="Replace the signature secret and copy the new one; the old one stops working"
          icon="ArrowReloadHorizontal"
          disabled={pending || info === undefined}
          onClick={onRotate}
        />
      }
    >
      <div data-routine-webhook="" className="flex flex-col gap-0.5 py-1">
        <div className="flex min-w-0 items-center gap-2 px-2 py-1">
          <Icon
            name="Link"
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-hidden
          />
          <code
            data-routine-webhook-url=""
            className="min-w-0 flex-1 truncate rounded-sm bg-surface-recessed/70 px-2 py-1 font-mono text-xs"
            title={address ?? undefined}
          >
            {address ?? "URL unavailable"}
          </code>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={address === null}
            onClick={() => address !== null && onCopy(address)}
          >
            <Icon name="Copy" className="size-3.5" aria-hidden />
            Copy
          </Button>
        </div>
        {info?.url === null ? (
          <p className="px-2 pb-1 text-xs text-subtle-foreground">
            Only the local path is shown. Run `bb routine expose` to publish
            it and show the public address.
          </p>
        ) : null}
        <Field label="Auth">
          <span className="inline-flex flex-wrap items-center gap-2">
            Bearer secret or GitHub signature
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending || info === undefined}
              onClick={onCopySecret}
            >
              <Icon name="Copy" className="size-3.5" aria-hidden />
              Copy secret
            </Button>
          </span>
        </Field>
        <Field label="Filters">
          {trigger.filters.length === 0
            ? "Every request runs"
            : trigger.filters.map(formatFilter).join(" · ")}
        </Field>
        <Field label="Duplicates">
          {trigger.dedupeKey ? (
            <>
              Ignore repeats of <code className="font-mono text-xs">{trigger.dedupeKey}</code> for 7 days
            </>
          ) : (
            "Not ignored"
          )}
        </Field>
      </div>
    </ResourceDefinitionSection>
  );
}

const DELIVERY_STATUS_VISUALS: Record<
  RoutineWebhookDeliveryStatus,
  { label: string; icon: IconName; className: string }
> = {
  accepted: { label: "Accepted", icon: "CircleCheck", className: "text-success" },
  filtered: {
    label: "Filtered",
    icon: "ArrowTurnForward",
    className: "text-subtle-foreground",
  },
  duplicate: {
    label: "Duplicate",
    icon: "ArrowTurnForward",
    className: "text-subtle-foreground",
  },
  rejected: { label: "Rejected", icon: "CircleX", className: "text-destructive" },
  "rate-limited": {
    label: "Rate limited",
    icon: "CircleX",
    className: "text-destructive",
  },
};

export function DeliveryRow({ delivery }: { delivery: RoutineWebhookDelivery }) {
  const [open, setOpen] = useState(false);
  const visual = DELIVERY_STATUS_VISUALS[delivery.status];
  const detail = delivery.prompt ?? delivery.body;
  return (
    <div className="overflow-hidden rounded-sm" data-routine-delivery={delivery.status}>
      <button
        type="button"
        aria-expanded={open}
        disabled={detail === null}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          "group/delivery flex w-full min-w-0 items-center gap-2.5 rounded-sm px-2 py-1.5 text-left",
          detail !== null &&
            "cursor-pointer hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
        )}
      >
        <span role="img" aria-label={visual.label} className="inline-flex shrink-0">
          <Icon name={visual.icon} className={cn("size-3.5", visual.className)} aria-hidden />
        </span>
        <span className="shrink-0 text-sm text-foreground">
          {formatScheduleRunTime(delivery.receivedAt)}
        </span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {visual.label} · {delivery.httpStatus}
        </span>
        <span className="min-w-0 flex-1 truncate text-xs text-subtle-foreground">
          {delivery.reason ?? (delivery.runId ? `run ${delivery.runId}` : "")}
        </span>
        {detail !== null ? (
          <Icon
            name={open ? "ChevronUp" : "ChevronRight"}
            className="size-3.5 shrink-0 text-subtle-foreground"
            aria-hidden
          />
        ) : null}
      </button>
      {open && detail !== null ? (
        <pre className="mx-2 mb-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-md bg-surface-recessed/70 px-3 py-2 font-mono text-xs leading-relaxed text-foreground">
          {delivery.prompt !== null ? delivery.prompt : delivery.body}
        </pre>
      ) : null}
    </div>
  );
}

export function DeliveriesSection({ state }: { state: RoutineDeliveriesViewState }) {
  return (
    <ResourceActivitySection label="Deliveries">
      <ResourceDetailCollection className="divide-border/60">
        {state.error !== null ? (
          <div className="flex min-w-0 items-center justify-between gap-3 px-2 py-1.5 text-sm">
            <span className="py-1.5 text-muted-foreground">Deliveries unavailable.</span>
            <Button type="button" variant="outline" size="sm" onClick={state.retry}>
              Retry
            </Button>
          </div>
        ) : state.loading && state.deliveries.length === 0 ? (
          <div role="status" className="px-2 py-2.5 text-sm text-muted-foreground">
            Loading deliveries…
          </div>
        ) : state.deliveries.length === 0 ? (
          <div
            data-routine-deliveries-state="empty"
            className="px-2 py-3 text-center text-sm text-muted-foreground"
          >
            No deliveries yet. Requests to the webhook URL appear here.
          </div>
        ) : (
          state.deliveries.map((delivery) => (
            <DeliveryRow key={delivery.id} delivery={delivery} />
          ))
        )}
      </ResourceDetailCollection>
    </ResourceActivitySection>
  );
}
