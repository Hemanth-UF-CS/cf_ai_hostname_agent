import type { CertificateAuthority, DcvMethod, Report } from "../core/types";
import { transition, type LifecycleEvent, type Status } from "../core/lifecycle";
import { seedRecords, type ZoneRecord } from "../core/scenarios";
import type { SandboxRow, SandboxStore } from "../providers/sandbox";

export interface HostnameRow {
  hostname: string;
  status: Status;
  version: number;
  method: DcvMethod;
  ca: CertificateAuthority;
  providerId: string | null;
  ownershipToken: string | null;
  dcvTokens: string[];
  delegationTarget: string | null;
  /** The only workflow instance allowed to change this row. */
  workflowId: string | null;
  attempt: number;
  report: Report | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ActivityRow {
  id: string;
  hostname: string;
  event: string;
  from: string | null;
  to: string | null;
  detail: string | null;
  at: number;
}

export interface Note {
  id: number;
  text: string;
  at: number;
}

export class StaleWorkflowError extends Error {}
export class IllegalTransitionError extends Error {}

export type Patch = Partial<
  Pick<
    HostnameRow,
    | "method"
    | "ca"
    | "providerId"
    | "ownershipToken"
    | "dcvTokens"
    | "delegationTarget"
    | "workflowId"
    | "attempt"
    | "report"
    | "error"
  >
>;

const COLUMNS: Record<keyof Patch, string> = {
  method: "method",
  ca: "ca",
  providerId: "provider_id",
  ownershipToken: "ownership_token",
  dcvTokens: "dcv_tokens",
  delegationTarget: "delegation_target",
  workflowId: "workflow_id",
  attempt: "attempt",
  report: "report",
  error: "error"
};

type Raw = Record<string, string | number | null>;

const hydrate = (r: Raw): HostnameRow => ({
  hostname: r.hostname as string,
  status: r.status as Status,
  version: r.version as number,
  method: r.method as DcvMethod,
  ca: r.ca as CertificateAuthority,
  providerId: r.provider_id as string | null,
  ownershipToken: r.ownership_token as string | null,
  dcvTokens: JSON.parse((r.dcv_tokens as string) ?? "[]"),
  delegationTarget: r.delegation_target as string | null,
  workflowId: r.workflow_id as string | null,
  attempt: r.attempt as number,
  report: r.report ? JSON.parse(r.report as string) : null,
  error: r.error as string | null,
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number
});

export class Store {
  constructor(private storage: DurableObjectStorage) {
    const sql = storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS hostnames (
      hostname TEXT PRIMARY KEY, status TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
      method TEXT NOT NULL, ca TEXT NOT NULL, provider_id TEXT, ownership_token TEXT,
      dcv_tokens TEXT NOT NULL DEFAULT '[]', delegation_target TEXT, workflow_id TEXT,
      attempt INTEGER NOT NULL DEFAULT 0, report TEXT, error TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS activity (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, hostname TEXT NOT NULL,
      event TEXT NOT NULL, from_status TEXT, to_status TEXT, detail TEXT, at INTEGER NOT NULL)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS activity_by_host ON activity(hostname, seq)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL UNIQUE, at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, turns INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS sim_records (name TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS sim_hostnames (
      id TEXT PRIMARY KEY, hostname TEXT NOT NULL UNIQUE, method TEXT NOT NULL,
      ownership_token TEXT NOT NULL, dcv_token TEXT NOT NULL)`);
    if (sql.exec("SELECT 1 FROM sim_records LIMIT 1").toArray().length === 0) this.setRecords(seedRecords());
  }

  private rows(q: string, ...args: (string | number | null)[]): Raw[] {
    return this.storage.sql.exec(q, ...args).toArray() as Raw[];
  }

  list(): HostnameRow[] {
    return this.rows("SELECT * FROM hostnames ORDER BY updated_at DESC").map(hydrate);
  }

  get(hostname: string): HostnameRow | null {
    const r = this.rows("SELECT * FROM hostnames WHERE hostname = ?", hostname)[0];
    return r ? hydrate(r) : null;
  }

  activity(limit = 30, hostname?: string): ActivityRow[] {
    const rows = hostname
      ? this.rows("SELECT * FROM activity WHERE hostname = ? ORDER BY seq DESC LIMIT ?", hostname, limit)
      : this.rows("SELECT * FROM activity ORDER BY seq DESC LIMIT ?", limit);
    return rows.map((r) => ({
      id: r.id as string,
      hostname: r.hostname as string,
      event: r.event as string,
      from: r.from_status as string | null,
      to: r.to_status as string | null,
      detail: r.detail as string | null,
      at: r.at as number
    }));
  }

  /**
   * Applies one lifecycle event. `key` makes it exactly-once: a retried workflow
   * step replays the same key and gets the current row back unchanged. `fence`
   * rejects writers that a newer onboarding has replaced.
   */
  apply(
    hostname: string,
    event: LifecycleEvent,
    key: string,
    opts: { patch?: Patch; detail?: string; fence?: string; now?: number } = {}
  ): HostnameRow {
    const now = opts.now ?? Date.now();
    return this.storage.transactionSync(() => {
      const row = this.get(hostname);
      if (opts.fence !== undefined && row?.workflowId !== opts.fence)
        throw new StaleWorkflowError(`${hostname} is owned by another workflow`);
      if (this.rows("SELECT 1 FROM activity WHERE id = ?", key).length > 0 && row) return row;

      const to = transition(row?.status ?? null, event);
      if (!to) throw new IllegalTransitionError(`Cannot ${event} ${hostname} while it is ${row?.status ?? "unknown"}`);

      if (!row) {
        this.rows(
          "INSERT INTO hostnames (hostname, status, method, ca, created_at, updated_at) VALUES (?, ?, 'http', 'google', ?, ?)",
          hostname,
          to,
          now,
          now
        );
      } else {
        this.rows("UPDATE hostnames SET status = ?, version = version + 1, updated_at = ? WHERE hostname = ?", to, now, hostname);
      }
      if (opts.patch) this.patch(hostname, opts.patch, now);
      this.log(hostname, event, key, row?.status ?? null, to, opts.detail, now);
      return this.get(hostname)!;
    });
  }

  /** Updates data without changing status. */
  patch(hostname: string, patch: Patch, now = Date.now()): void {
    for (const key of Object.keys(patch) as (keyof Patch)[]) {
      const v = patch[key];
      const value = v === null || typeof v === "string" || typeof v === "number" ? v : JSON.stringify(v);
      this.rows(`UPDATE hostnames SET ${COLUMNS[key]} = ?, updated_at = ? WHERE hostname = ?`, value ?? null, now, hostname);
    }
  }

  log(hostname: string, event: string, key: string, from: string | null, to: string | null, detail?: string, now = Date.now()) {
    this.rows(
      "INSERT OR IGNORE INTO activity (id, hostname, event, from_status, to_status, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      key,
      hostname,
      event,
      from,
      to,
      detail ?? null,
      now
    );
  }

  notes(): Note[] {
    return this.rows("SELECT * FROM notes ORDER BY id DESC LIMIT 20") as unknown as Note[];
  }

  addNote(text: string, now = Date.now()): void {
    this.rows("INSERT OR IGNORE INTO notes (text, at) VALUES (?, ?)", text, now);
    this.rows("DELETE FROM notes WHERE id NOT IN (SELECT id FROM notes ORDER BY id DESC LIMIT 20)");
  }

  removeNote(id: number): void {
    this.rows("DELETE FROM notes WHERE id = ?", id);
  }

  /** Counts a model turn and reports whether it is within today's budget. */
  spendTurn(limit: number, now = new Date()): boolean {
    const day = now.toISOString().slice(0, 10);
    this.rows("INSERT INTO usage (day, turns) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET turns = turns + 1", day);
    return (this.rows("SELECT turns FROM usage WHERE day = ?", day)[0].turns as number) <= limit;
  }

  records(): ZoneRecord[] {
    return this.rows("SELECT name, type, data FROM sim_records") as unknown as ZoneRecord[];
  }

  setRecords(records: ZoneRecord[]): void {
    this.storage.transactionSync(() => {
      this.rows("DELETE FROM sim_records");
      for (const r of records) this.rows("INSERT INTO sim_records (name, type, data) VALUES (?, ?, ?)", r.name, r.type, r.data);
    });
  }

  sandbox(): SandboxStore {
    const read = (r: Raw | undefined): SandboxRow | null =>
      r
        ? {
            id: r.id as string,
            hostname: r.hostname as string,
            method: r.method as string,
            ownershipToken: r.ownership_token as string,
            dcvToken: r.dcv_token as string
          }
        : null;
    return {
      byHostname: (h) => read(this.rows("SELECT * FROM sim_hostnames WHERE hostname = ?", h)[0]),
      byId: (id) => read(this.rows("SELECT * FROM sim_hostnames WHERE id = ?", id)[0]),
      insert: (r) =>
        void this.rows(
          "INSERT INTO sim_hostnames (id, hostname, method, ownership_token, dcv_token) VALUES (?, ?, ?, ?, ?)",
          r.id,
          r.hostname,
          r.method,
          r.ownershipToken,
          r.dcvToken
        ),
      remove: (id) => void this.rows("DELETE FROM sim_hostnames WHERE id = ?", id)
    };
  }
}
