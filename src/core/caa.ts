import type { CertificateAuthority, DnsResolver } from "./types";
import { baseName, isWildcard } from "./hostname";

export interface CaaProperty {
  flags: number;
  tag: string;
  value: string;
}

export const CA_IDENTIFIERS: Record<CertificateAuthority, string> = {
  google: "pki.goog",
  lets_encrypt: "letsencrypt.org",
  ssl_com: "ssl.com"
};

export const CA_NAMES: Record<CertificateAuthority, string> = {
  google: "Google Trust Services",
  lets_encrypt: "Let's Encrypt",
  ssl_com: "SSL.com"
};

/** Reads both presentation form and the RFC 3597 generic form some resolvers emit. */
export function parseCaa(data: string): CaaProperty | null {
  const generic = data.match(/^\\#\s+(\d+)\s+([0-9a-f\s]+)$/i);
  if (generic) {
    const hex = generic[2].replace(/\s+/g, "");
    const bytes = (hex.match(/../g) ?? []).map((h) => parseInt(h, 16));
    if (bytes.length !== Number(generic[1]) || bytes.length < 2) return null;
    const tagLen = bytes[1];
    if (tagLen === 0 || 2 + tagLen > bytes.length) return null;
    const text = (from: number, to?: number) => String.fromCharCode(...bytes.slice(from, to));
    return { flags: bytes[0], tag: text(2, 2 + tagLen).toLowerCase(), value: text(2 + tagLen) };
  }
  const m = data.match(/^(\d+)\s+([a-z0-9]+)\s+"?(.*?)"?$/i);
  return m ? { flags: Number(m[1]), tag: m[2].toLowerCase(), value: m[3] } : null;
}

export type CaaLookup =
  | { kind: "none" }
  | { kind: "found"; at: string; properties: CaaProperty[] }
  | { kind: "failed"; at: string; reason: string };

/**
 * RFC 8659 section 3: climb from the name towards the root and stop at the
 * first non-empty RRset. Aliases are followed by the resolver at each level,
 * so a CAA record on a CNAME target counts for the level that pointed to it.
 */
export async function lookupCaa(resolver: DnsResolver, hostname: string): Promise<CaaLookup> {
  const labels = baseName(hostname).split(".");
  for (let i = 0; i < labels.length; i++) {
    const name = labels.slice(i).join(".");
    const res = await resolver.query(name, "CAA");
    if (res.status !== "NOERROR" && res.status !== "NXDOMAIN") {
      return { kind: "failed", at: name, reason: res.comment ? `${res.status}: ${res.comment}` : res.status };
    }
    const records = res.answers.filter((a) => a.type === "CAA");
    const properties = records.map((a) => parseCaa(a.data)).filter((p): p is CaaProperty => p !== null);
    if (records.length > 0 && properties.length < records.length) {
      return { kind: "failed", at: name, reason: "unparseable CAA record" };
    }
    if (properties.length > 0) return { kind: "found", at: records[0].name, properties };
  }
  return { kind: "none" };
}

const KNOWN_TAGS = new Set(["issue", "issuewild", "iodef", "contactemail", "contactphone", "issuemail", "issuevmc"]);

export function caaAllows(properties: CaaProperty[], ca: CertificateAuthority, wildcard: boolean): boolean {
  // An unrecognized property with the critical bit set forbids issuance outright.
  if (properties.some((p) => p.flags & 0x80 && !KNOWN_TAGS.has(p.tag))) return false;
  const wild = properties.filter((p) => p.tag === "issuewild");
  const relevant = wildcard && wild.length > 0 ? wild : properties.filter((p) => p.tag === "issue");
  if (relevant.length === 0) return true;
  return relevant.some((p) => p.value.split(";")[0].trim().toLowerCase() === CA_IDENTIFIERS[ca]);
}

export function allowedAuthorities(properties: CaaProperty[], hostname: string): CertificateAuthority[] {
  return (Object.keys(CA_IDENTIFIERS) as CertificateAuthority[]).filter((ca) =>
    caaAllows(properties, ca, isWildcard(hostname))
  );
}
