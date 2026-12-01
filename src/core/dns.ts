import type { DnsAnswer, DnsResolver, DnsResponse, DnsStatus, RecordType } from "./types";
import { stripDot } from "./hostname";

const TYPE_NUM: Record<RecordType, number> = { A: 1, CNAME: 5, SOA: 6, TXT: 16, AAAA: 28, CAA: 257 };
const NUM_TYPE = new Map(Object.entries(TYPE_NUM).map(([k, v]) => [v, k as RecordType]));
const RCODE: Record<number, DnsStatus> = { 0: "NOERROR", 2: "SERVFAIL", 3: "NXDOMAIN", 5: "REFUSED" };

/** TXT data arrives as one or more quoted chunks; a resolver joins them. */
export function parseTxt(data: string): string {
  const chunks = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, "$1"));
  return chunks.length ? chunks.join("") : data;
}

interface DohJson {
  Status: number;
  Answer?: { name: string; type: number; TTL: number; data: string }[];
  Comment?: string[] | string;
}

export class DohResolver implements DnsResolver {
  constructor(
    private fetcher: typeof fetch = (...a) => fetch(...a),
    private timeoutMs = 4000,
    private retries = 1
  ) {}

  async query(name: string, type: RecordType, opts: { checkingDisabled?: boolean } = {}): Promise<DnsResponse> {
    const url = new URL("https://cloudflare-dns.com/dns-query");
    url.searchParams.set("name", name);
    url.searchParams.set("type", type);
    if (opts.checkingDisabled) url.searchParams.set("cd", "1");

    let last = "";
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        const res = await this.fetcher(url.toString(), {
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(this.timeoutMs)
        });
        if (!res.ok) {
          last = `resolver returned HTTP ${res.status}`;
          continue;
        }
        return this.decode((await res.json()) as DohJson);
      } catch (e) {
        last = e instanceof Error ? e.message : String(e);
      }
    }
    // A lookup we could not make is not the same as an empty answer.
    return { status: "ERROR", answers: [], comment: last };
  }

  private decode(json: DohJson): DnsResponse {
    const answers: DnsAnswer[] = [];
    for (const a of json.Answer ?? []) {
      const type = NUM_TYPE.get(a.type);
      if (!type) continue;
      let data = a.data;
      if (type === "TXT") data = parseTxt(data);
      else if (type === "CNAME") data = stripDot(data);
      answers.push({ name: stripDot(a.name), type, ttl: a.TTL, data });
    }
    const comment = Array.isArray(json.Comment) ? json.Comment.join("; ") : json.Comment;
    return { status: RCODE[json.Status] ?? "ERROR", answers, comment };
  }
}

/** Collapses the repeated lookups a single diagnosis makes. */
export function memoize(inner: DnsResolver): DnsResolver {
  const cache = new Map<string, Promise<DnsResponse>>();
  return {
    query(name, type, opts = {}) {
      const key = `${stripDot(name)}|${type}|${opts.checkingDisabled ? 1 : 0}`;
      let hit = cache.get(key);
      if (!hit) cache.set(key, (hit = inner.query(stripDot(name), type, opts)));
      return hit;
    }
  };
}
