import type { DnsAnswer, DnsResolver, DnsResponse, Finding, RecordType } from "./types";
import { baseName, isSimulated, stripDot } from "./hostname";

/**
 * Simulated customer DNS for the reserved .test TLD. It exists so the whole
 * lifecycle can be exercised without owning a broken domain; the diagnosis code
 * above it is the same code that runs against real DNS.
 */
export interface ZoneRecord {
  name: string;
  type: RecordType | "FAULT";
  data: string;
}

export const SIM_TARGET = "edge.saas-demo.test";
export const SIM_ZONE = "saas-demo.test";
export const SIM_ADDRESS = "192.0.2.10";

export interface Scenario {
  hostname: string;
  summary: string;
}

export const SCENARIOS: Scenario[] = [
  { hostname: "docs.ready.test", summary: "Everything is already correct" },
  { hostname: "shop.aurora.test", summary: "CNAME still points at the previous vendor" },
  { hostname: "pay.caalock.test", summary: "CAA inherited from the parent allows another CA only" },
  { hostname: "login.bogus.test", summary: "DNSSEC chain is broken" },
  { hostname: "orchid.test", summary: "Apex domain with an old A record" },
  { hostname: "app.leftover.test", summary: "Old ACME challenge TXT left behind" }
];

export function seedRecords(): ZoneRecord[] {
  const soa = (name: string): ZoneRecord => ({ name, type: "SOA", data: "ns1.dns.test. admin.dns.test. 1 7200 3600 1209600 300" });
  return [
    { name: SIM_TARGET, type: "A", data: SIM_ADDRESS },
    soa("saas-demo.test"),
    soa("ready.test"),
    { name: "docs.ready.test", type: "CNAME", data: SIM_TARGET },
    soa("aurora.test"),
    { name: "shop.aurora.test", type: "CNAME", data: "stores.oldvendor.test" },
    { name: "stores.oldvendor.test", type: "A", data: "198.51.100.7" },
    soa("caalock.test"),
    { name: "pay.caalock.test", type: "CNAME", data: SIM_TARGET },
    { name: "caalock.test", type: "CAA", data: '0 issue "digicert.com"' },
    soa("bogus.test"),
    { name: "login.bogus.test", type: "CNAME", data: SIM_TARGET },
    { name: "bogus.test", type: "FAULT", data: "dnssec" },
    soa("orchid.test"),
    { name: "orchid.test", type: "A", data: "203.0.113.40" },
    soa("leftover.test"),
    { name: "app.leftover.test", type: "CNAME", data: SIM_TARGET },
    { name: "_acme-challenge.app.leftover.test", type: "TXT", data: "stale-token-from-2024" }
  ];
}

export class ZoneResolver implements DnsResolver {
  constructor(private records: () => ZoneRecord[]) {}

  async query(name: string, type: RecordType, opts: { checkingDisabled?: boolean } = {}): Promise<DnsResponse> {
    const records = this.records();
    const answers: DnsAnswer[] = [];
    let current = stripDot(name);
    for (let hop = 0; hop < 12; hop++) {
      const fault = records.find((r) => r.type === "FAULT" && (current === r.name || current.endsWith(`.${r.name}`)));
      if (fault && !(fault.data === "dnssec" && opts.checkingDisabled))
        return { status: "SERVFAIL", answers: [], comment: fault.data === "dnssec" ? "EDE(6): DNSSEC Bogus" : undefined };

      const here = records.filter((r) => r.name === current);
      const direct = here.filter((r) => r.type === type);
      if (direct.length) {
        for (const r of direct) answers.push({ name: current, type, ttl: 60, data: r.data });
        return { status: "NOERROR", answers };
      }
      const alias = here.find((r) => r.type === "CNAME");
      if (!alias) {
        const exists = here.length > 0 || records.some((r) => r.name.endsWith(`.${current}`));
        return { status: exists ? "NOERROR" : "NXDOMAIN", answers };
      }
      answers.push({ name: current, type: "CNAME", ttl: 60, data: alias.data });
      current = alias.data;
    }
    return { status: "SERVFAIL", answers, comment: "CNAME loop" };
  }
}

/** Routes .test lookups to the simulated zone and everything else to real DNS. */
export function splitResolver(sim: DnsResolver, live: DnsResolver): DnsResolver {
  return { query: (name, type, opts) => (isSimulated(stripDot(name)) ? sim : live).query(name, type, opts) };
}

/** Plays the customer: makes the changes a set of findings asked for. */
export function applyFixes(records: ZoneRecord[], hostname: string, target: string, findings: Finding[]): ZoneRecord[] {
  let next = [...records];
  const base = baseName(hostname);
  const drop = (pred: (r: ZoneRecord) => boolean) => (next = next.filter((r) => !pred(r)));

  for (const f of findings) {
    switch (f.code) {
      case "nxdomain":
      case "not_routed":
      case "cname_loop":
      case "cname_chain_too_long":
        drop((r) => r.name === hostname && ["A", "AAAA", "CNAME"].includes(r.type));
        next.push({ name: hostname, type: "CNAME", data: target });
        break;
      case "apex_not_routed": {
        // What a DNS host that flattens CNAMEs would answer.
        const addr = next.find((r) => r.name === target && r.type === "A")?.data ?? SIM_ADDRESS;
        drop((r) => r.name === hostname && ["A", "AAAA"].includes(r.type));
        next.push({ name: hostname, type: "A", data: addr });
        break;
      }
      case "aaaa_elsewhere":
        drop((r) => r.name === hostname && r.type === "AAAA");
        break;
      case "dnssec_bogus":
      case "servfail":
        drop((r) => r.type === "FAULT" && (base === r.name || base.endsWith(`.${r.name}`)));
        break;
      case "stale_acme_txt":
        drop((r) => r.name === `_acme-challenge.${base}` && r.type === "TXT");
        break;
      default: {
        for (const rec of f.records ?? []) {
          if (rec.type === "CNAME") drop((r) => r.name === rec.name);
          if (f.code === "ownership_txt_mismatch") drop((r) => r.name === rec.name && r.type === "TXT");
          next.push({ name: rec.name, type: rec.type, data: rec.value });
        }
      }
    }
  }
  return next;
}
