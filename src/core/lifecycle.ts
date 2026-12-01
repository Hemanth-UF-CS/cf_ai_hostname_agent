export const STATUSES = [
  "awaiting_approval",
  "provisioning",
  "validating",
  "active",
  "drifted",
  "timed_out",
  "rejected",
  "cancelled",
  "failed",
  "removal_requested",
  "draining",
  "removed"
] as const;
export type Status = (typeof STATUSES)[number];

export type LifecycleEvent =
  | "start"
  | "approve"
  | "reject"
  | "cancel"
  | "provisioned"
  | "provision_failed"
  | "validated"
  | "timeout"
  | "drift"
  | "recover"
  | "request_removal"
  | "reject_removal"
  | "approve_removal"
  | "abort_removal"
  | "removed";

const TABLE: Record<Status, Partial<Record<LifecycleEvent, Status>>> = {
  awaiting_approval: { approve: "provisioning", reject: "rejected", cancel: "cancelled" },
  provisioning: { provisioned: "validating", provision_failed: "failed" },
  validating: { validated: "active", timeout: "timed_out", cancel: "cancelled" },
  active: { drift: "drifted", request_removal: "removal_requested" },
  drifted: { recover: "active", request_removal: "removal_requested" },
  timed_out: { start: "awaiting_approval", request_removal: "removal_requested" },
  // A refused removal goes back to "drifted"; the next sweep promotes it to
  // active if it is healthy. That avoids remembering a status that went stale
  // while the request was open.
  removal_requested: { reject_removal: "drifted", approve_removal: "draining" },
  draining: { removed: "removed", abort_removal: "drifted" },
  rejected: { start: "awaiting_approval" },
  cancelled: { start: "awaiting_approval" },
  failed: { start: "awaiting_approval" },
  removed: { start: "awaiting_approval" }
};

/** Returns the next status, or null when the event is illegal in this state. */
export function transition(from: Status | null, event: LifecycleEvent): Status | null {
  if (from === null) return event === "start" ? "awaiting_approval" : null;
  return TABLE[from][event] ?? null;
}

export const isServing = (s: Status) => s === "active" || s === "drifted";
