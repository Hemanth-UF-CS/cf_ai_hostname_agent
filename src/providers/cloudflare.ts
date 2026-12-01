import { baseName, isWildcard } from "../core/hostname";
import { type CreateInput, type HostnameProvider, ProviderError, type ProviderHostname } from "./types";

interface ApiHostname {
  id: string;
  hostname: string;
  status: string;
  verification_errors?: string[];
  ownership_verification?: { value?: string };
  ssl?: {
    status?: string;
    dcv_delegation_records?: { cname_target?: string }[];
    validation_records?: { txt_value?: string }[];
    validation_errors?: { message: string }[];
  };
}

interface Envelope<T> {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
}

const API = "https://api.cloudflare.com/client/v4";

function map(h: ApiHostname): ProviderHostname {
  const status = h.status.startsWith("active") ? "active" : h.status;
  return {
    id: h.id,
    status: (["pending", "active", "moved", "blocked", "deleted"].includes(status)
      ? status
      : "pending") as ProviderHostname["status"],
    sslStatus: h.ssl?.status ?? "initializing",
    ownershipToken: h.ownership_verification?.value,
    dcvTokens: (h.ssl?.validation_records ?? []).flatMap((r) => (r.txt_value ? [r.txt_value] : [])),
    delegationTarget: h.ssl?.dcv_delegation_records?.[0]?.cname_target,
    errors: [...(h.verification_errors ?? []), ...(h.ssl?.validation_errors ?? []).map((e) => e.message)]
  };
}

export class CloudflareProvider implements HostnameProvider {
  constructor(
    private zoneId: string,
    private token: string,
    private fetcher: typeof fetch = (...a) => fetch(...a)
  ) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: Envelope<T> }> {
    let res: Response;
    try {
      res = await this.fetcher(`${API}/zones/${this.zoneId}/custom_hostnames${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000)
      });
    } catch (e) {
      throw new ProviderError(`Cloudflare API unreachable: ${e instanceof Error ? e.message : e}`, true);
    }
    if (res.status === 429 || res.status >= 500) throw new ProviderError(`Cloudflare API returned ${res.status}`, true);
    const data = (await res.json().catch(() => null)) as Envelope<T> | null;
    if (!data) throw new ProviderError("Cloudflare API returned an unreadable body", true);
    return { status: res.status, data };
  }

  private fail(data: Envelope<unknown>): never {
    const e = data.errors?.[0];
    throw new ProviderError(e ? `${e.message} (${e.code})` : "Cloudflare API rejected the request", false);
  }

  private async find(hostname: string): Promise<ApiHostname | null> {
    const { data } = await this.call<ApiHostname[]>("GET", `?hostname=${encodeURIComponent(hostname)}`);
    if (!data.success) this.fail(data);
    // The hostname filter matches substrings.
    return data.result.find((h) => h.hostname === hostname) ?? null;
  }

  async create(input: CreateInput): Promise<ProviderHostname> {
    // The API models *.example.com as example.com with a wildcard certificate.
    const name = baseName(input.hostname);
    const existing = await this.find(name);
    if (existing) return map(existing);
    const { data } = await this.call<ApiHostname>("POST", "", {
      hostname: name,
      ssl: {
        // Delegated DCV is TXT validation answered through the customer's CNAME.
        method: input.method === "http" ? "http" : "txt",
        type: "dv",
        certificate_authority: input.ca,
        wildcard: isWildcard(input.hostname),
        cloudflare_branding: input.hostname.length > 64,
        settings: { min_tls_version: "1.2" }
      }
    });
    if (data.success) return map(data.result);
    // Lost a race with another creator: adopt theirs.
    const raced = await this.find(name);
    if (raced) return map(raced);
    this.fail(data);
  }

  async get(id: string): Promise<ProviderHostname | null> {
    const { status, data } = await this.call<ApiHostname>("GET", `/${id}`);
    if (status === 404) return null;
    if (!data.success) this.fail(data);
    return map(data.result);
  }

  async remove(id: string): Promise<void> {
    const { status, data } = await this.call<unknown>("DELETE", `/${id}`);
    if (status !== 404 && !data.success) this.fail(data);
  }
}
