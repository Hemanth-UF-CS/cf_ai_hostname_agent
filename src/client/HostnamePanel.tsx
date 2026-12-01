import { useState } from "react";
import type { HostnameRow } from "../agent/store";
import type { WorkspaceState } from "../agent/state";
import { customerRecords } from "../core/diagnose";
import { isSimulated } from "../core/hostname";
import { ReportCard } from "./ReportCard";

export type Call = (method: string, ...args: unknown[]) => Promise<void>;

const LABEL: Record<HostnameRow["status"], string> = {
  awaiting_approval: "Awaiting approval",
  provisioning: "Creating",
  validating: "Validating",
  active: "Active",
  drifted: "Drifted",
  timed_out: "Timed out",
  rejected: "Rejected",
  cancelled: "Cancelled",
  failed: "Failed",
  removal_requested: "Removal requested",
  draining: "Grace period",
  removed: "Removed"
};

function Actions({ row, call }: { row: HostnameRow; call: Call }) {
  const b = (label: string, fn: () => void, kind = "") => (
    <button key={label} className={kind} onClick={fn}>
      {label}
    </button>
  );
  const h = row.hostname;
  const sim = isSimulated(h);
  const serving = row.status === "active" || row.status === "drifted";
  const blocked = row.report?.verdict !== "ready";
  switch (row.status) {
    case "awaiting_approval":
      return <>{[b("Approve", () => call("decide", h, true), "primary"), b("Reject", () => call("decide", h, false))]}</>;
    case "removal_requested":
      return (
        <>
          {[
            b("Approve removal", () => call("decide", h, true), "danger"),
            b("Keep", () => call("decide", h, false)),
            b("Remove anyway", () => call("decide", h, true, true))
          ]}
        </>
      );
    case "validating":
      return (
        <>
          {sim && blocked && b("Play customer: fix DNS", () => call("applyCustomerFix", h), "primary")}
          {b("Check now", () => call("recheck", h))}
          {b("Cancel", () => call("cancel", h))}
        </>
      );
    default:
      if (serving)
        return (
          <>
            {sim && row.status === "drifted" && b("Play customer: fix DNS", () => call("applyCustomerFix", h), "primary")}
            {sim && row.status === "active" && b("Play customer: move away", () => call("moveCustomerAway", h))}
            {b("Check now", () => call("recheck", h))}
            {b("Request removal", () => call("requestRemoval", h))}
          </>
        );
      if (["rejected", "cancelled", "failed", "removed", "timed_out"].includes(row.status))
        return b("Onboard again", () => call("startOnboarding", h));
      return null;
  }
}

function Row({ row, state, call }: { row: HostnameRow; state: WorkspaceState; call: Call }) {
  const [open, setOpen] = useState(row.status === "awaiting_approval" || row.status === "validating");
  const records = customerRecords(row.hostname, {
    target: state.target,
    providerZone: "",
    method: row.method,
    ca: row.ca,
    ownershipToken: row.ownershipToken ?? undefined,
    dcvTokens: row.dcvTokens,
    delegationTarget: row.delegationTarget ?? undefined
  });
  return (
    <li className="host">
      <button className="host-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <code>{row.hostname}</code>
        <span className={`status ${row.status}`}>{LABEL[row.status]}</span>
      </button>
      {row.error && <p className="error">{row.error}</p>}
      <div className="actions">
        <Actions row={row} call={call} />
      </div>
      {open && (
        <div className="host-body">
          <p className="muted">
            {row.method} validation · {row.ca.replaceAll("_", " ")} · check {row.attempt} of 75
          </p>
          <details>
            <summary>Records the customer publishes</summary>
            {records.map((r) => (
              <pre key={r.name + r.value}>
                {r.name} {r.type} {r.value}
              </pre>
            ))}
          </details>
          {row.report && <ReportCard report={row.report} />}
        </div>
      )}
    </li>
  );
}

export function HostnamePanel({ state, call }: { state: WorkspaceState; call: Call }) {
  return (
    <>
      <h2>Hostnames</h2>
      {state.hostnames.length === 0 && <p className="muted">None yet. Ask the agent to onboard one, or pick an example.</p>}
      <ul className="hosts">
        {state.hostnames.map((r) => (
          <Row key={r.hostname} row={r} state={state} call={call} />
        ))}
      </ul>
      {state.notes.length > 0 && (
        <>
          <h2>Remembered</h2>
          <ul className="notes">
            {state.notes.map((n) => (
              <li key={n.id}>
                {n.text}
                <button aria-label={`Forget: ${n.text}`} onClick={() => call("forget", n.id)}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {state.activity.length > 0 && (
        <>
          <h2>Activity</h2>
          <ol className="activity">
            {state.activity.slice(0, 15).map((a) => (
              <li key={a.id}>
                <time>{new Date(a.at).toLocaleTimeString()}</time> <code>{a.hostname}</code> {a.event.replaceAll("_", " ")}
                {a.detail && <span className="muted"> · {a.detail}</span>}
              </li>
            ))}
          </ol>
        </>
      )}
    </>
  );
}
