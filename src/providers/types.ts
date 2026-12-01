import type { CertificateAuthority, DcvMethod } from "../core/types";

export interface ProviderHostname {
  id: string;
  status: "pending" | "active" | "moved" | "blocked" | "deleted";
  sslStatus: string;
  ownershipToken?: string;
  dcvTokens: string[];
  delegationTarget?: string;
  errors: string[];
}

export interface CreateInput {
  hostname: string;
  method: DcvMethod;
  ca: CertificateAuthority;
}

/**
 * create() and remove() must be idempotent: workflow steps are retried, and a
 * retry may follow a request that already succeeded on the other side.
 */
export interface HostnameProvider {
  create(input: CreateInput): Promise<ProviderHostname>;
  get(id: string): Promise<ProviderHostname | null>;
  remove(id: string): Promise<void>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message);
  }
}
