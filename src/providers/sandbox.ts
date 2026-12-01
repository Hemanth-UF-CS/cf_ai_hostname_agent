import type { Report } from "../core/types";
import type { CreateInput, HostnameProvider, ProviderHostname } from "./types";

export interface SandboxRow {
  id: string;
  hostname: string;
  method: string;
  ownershipToken: string;
  dcvToken: string;
}

export interface SandboxStore {
  byHostname(hostname: string): SandboxRow | null;
  byId(id: string): SandboxRow | null;
  insert(row: SandboxRow): void;
  remove(id: string): void;
}

/**
 * Stands in for the custom hostnames API. Status is derived from the same DNS
 * evidence the real service would look at, so a hostname only goes active when
 * its records are right.
 */
export class SandboxProvider implements HostnameProvider {
  constructor(
    private store: SandboxStore,
    private check: (row: SandboxRow) => Promise<Report>
  ) {}

  private async view(row: SandboxRow): Promise<ProviderHostname> {
    const report = await this.check(row);
    return {
      id: row.id,
      status: report.ownershipProven ? "active" : "pending",
      sslStatus: report.ownershipProven && report.certificateIssuable ? "active" : "pending_validation",
      ...this.tokens(row),
      errors: report.findings.filter((f) => f.severity === "blocker").map((f) => `${f.title}: ${f.evidence}`)
    };
  }

  private tokens(row: SandboxRow) {
    return {
      ownershipToken: row.ownershipToken,
      dcvTokens: row.method === "txt" ? [row.dcvToken] : [],
      delegationTarget: row.method === "delegated" ? `${row.hostname.replace(/^\*\./, "")}.${row.id}.dcv.saas-demo.test` : undefined
    };
  }

  async create(input: CreateInput): Promise<ProviderHostname> {
    let row = this.store.byHostname(input.hostname);
    if (!row) {
      row = {
        id: crypto.randomUUID().replaceAll("-", ""),
        hostname: input.hostname,
        method: input.method,
        ownershipToken: crypto.randomUUID(),
        dcvToken: crypto.randomUUID().replaceAll("-", "")
      };
      this.store.insert(row);
    }
    return { id: row.id, status: "pending", sslStatus: "initializing", ...this.tokens(row), errors: [] };
  }

  async get(id: string): Promise<ProviderHostname | null> {
    const row = this.store.byId(id);
    return row ? this.view(row) : null;
  }

  async remove(id: string): Promise<void> {
    this.store.remove(id);
  }
}
