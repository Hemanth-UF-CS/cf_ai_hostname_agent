import { CA_IDENTIFIERS, CA_NAMES, allowedAuthorities, caaAllows, lookupCaa } from "./caa";
import { memoize } from "./dns";
import { baseName, isWildcard, stripDot } from "./hostname";
import type { DiagnoseConfig, DnsResolver, Finding, Report } from "./types";

const MAX_CHAIN = 10;
const show = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n)}…` : s);

interface Chain {
  path: string[];
  error?: string;
  loop: boolean;
  tooLong: boolean;
}

async function followCnames(resolver: DnsResolver, hostname: string): Promise<Chain> {
  const path = [hostname];
  const seen = new Set(path);
  for (;;) {
    const current = path[path.length - 1];
    const res = await resolver.query(current, "CNAME");
    if (res.status === "ERROR") return { path, loop: false, tooLong: false, error: res.comment ?? "no answer" };
    const next = res.answers.find((a) => a.type === "CNAME" && a.name === current)?.data;
    if (!next) return { path, loop: false, tooLong: false };
    if (seen.has(next)) return { path: [...path, next], loop: true, tooLong: false };
    path.push(next);
    seen.add(next);
    if (path.length > MAX_CHAIN) return { path, loop: false, tooLong: true };
  }
}

/**
 * Inspects live DNS for one hostname and explains what stops it from going
 * active. Pure apart from the resolver, so every rule is unit-testable and the
 * model is never asked to decide whether a domain is healthy.
 */
export async function diagnose(
  rawResolver: DnsResolver,
  hostname: string,
  cfg: DiagnoseConfig,
  now = Date.now()
): Promise<Report> {
  const resolver = memoize(rawResolver);
  const findings: Finding[] = [];
  const base = baseName(hostname);
  const wildcard = isWildcard(hostname);
  const target = stripDot(cfg.target);
  const add = (f: Finding) => findings.push(f);

  const done = (partial: Partial<Report>): Report => {
    const blocked = findings.some((f) => f.severity === "blocker");
    const warned = findings.some((f) => f.severity === "warning");
    return {
      hostname,
      target,
      checkedAt: now,
      verdict: blocked ? "blocked" : warned ? "attention" : "ready",
      routed: false,
      ownershipProven: false,
      certificateIssuable: false,
      path: [hostname],
      ...partial,
      findings
    };
  };

  if (base === stripDot(cfg.providerZone)) {
    add({
      code: "zone_collision",
      severity: "blocker",
      owner: "provider",
      title: "Hostname is the provider's own zone",
      evidence: `${hostname} is the zone that serves custom hostnames.`,
      fix: "Pick a hostname that belongs to the customer. Creating this one returns 403."
    });
    return done({});
  }
  if (hostname.length > 64) {
    add({
      code: "name_too_long",
      severity: "warning",
      owner: "provider",
      title: "Name does not fit in a certificate common name",
      evidence: `${hostname.length} characters; the limit is 64.`,
      fix: "Create the hostname with cloudflare_branding enabled so a shorter common name is used."
    });
  }
  if (wildcard && cfg.method === "http") {
    add({
      code: "wildcard_http",
      severity: "blocker",
      owner: "provider",
      title: "Wildcards cannot use HTTP validation",
      evidence: `Method is "http" for ${hostname}.`,
      fix: "Use TXT or delegated DCV for this hostname."
    });
  }

  const [a, aaaa, soa, caa, ownershipTxt, acmeTxt, acmeCname] = await Promise.all([
    resolver.query(hostname, "A"),
    resolver.query(hostname, "AAAA"),
    resolver.query(base, "SOA"),
    lookupCaa(resolver, hostname),
    resolver.query(`_cf-custom-hostname.${base}`, "TXT"),
    resolver.query(`_acme-challenge.${base}`, "TXT"),
    resolver.query(`_acme-challenge.${base}`, "CNAME")
  ]);

  const inconclusive = (detail?: string) => {
    add({
      code: "lookup_failed",
      severity: "blocker",
      owner: "provider",
      title: "DNS could not be checked",
      evidence: show(detail ?? "The resolver did not answer."),
      fix: "Nothing can be concluded about this hostname. Try again shortly."
    });
    return done({});
  };
  const unanswered = [a, aaaa, soa, ownershipTxt, acmeTxt, acmeCname].find((r) => r.status === "ERROR");
  if (unanswered) return inconclusive(unanswered.comment);

  if (a.status === "SERVFAIL" || a.status === "REFUSED") {
    const unchecked = await resolver.query(hostname, "A", { checkingDisabled: true });
    if (unchecked.status === "NOERROR" || unchecked.status === "NXDOMAIN") {
      add({
        code: "dnssec_bogus",
        severity: "blocker",
        owner: "customer",
        title: "DNSSEC validation fails",
        evidence: `${a.status} normally, ${unchecked.status} with checking disabled.${a.comment ? ` ${show(a.comment)}` : ""}`,
        fix: "Correct or remove the DS record at the registrar so it matches the zone's signing key."
      });
    } else {
      add({
        code: "servfail",
        severity: "blocker",
        owner: "customer",
        title: "Nameservers are not answering",
        evidence: `${a.status} for ${hostname}.${a.comment ? ` ${show(a.comment)}` : ""}`,
        fix: "Check that the delegated nameservers are reachable and authoritative for the zone."
      });
    }
    return done({});
  }

  const chain = await followCnames(resolver, hostname);
  if (chain.error) return inconclusive(chain.error);
  const apex = soa.answers.some((r) => r.type === "SOA" && r.name === base) && !wildcard;
  const viaCname = chain.path.slice(1).includes(target);
  const addresses = a.answers.filter((r) => r.type === "A").map((r) => r.data);
  const v6 = aaaa.answers.filter((r) => r.type === "AAAA").map((r) => r.data);

  let viaAddress = false;
  if (!viaCname && (addresses.length > 0 || v6.length > 0)) {
    const [t4, t6] = await Promise.all([resolver.query(target, "A"), resolver.query(target, "AAAA")]);
    const targetAddrs = new Set([...t4.answers, ...t6.answers].map((r) => r.data));
    const own = [...addresses, ...v6];
    viaAddress = addresses.length > 0 && addresses.every((ip) => targetAddrs.has(ip));
    const strays = v6.filter((ip) => !targetAddrs.has(ip));
    if (viaAddress && strays.length > 0) {
      add({
        code: "aaaa_elsewhere",
        severity: "blocker",
        owner: "customer",
        title: "IPv6 traffic goes somewhere else",
        evidence: `AAAA ${strays.join(", ")} is not an address of ${target}.`,
        fix: "Remove the AAAA record, or replace it together with the A record."
      });
      viaAddress = false;
    } else if (viaAddress) {
      add({
        code: "routes_by_address",
        severity: "info",
        owner: "provider",
        title: "Matched by IP address, not by CNAME",
        evidence: `${own.join(", ")} matches ${target}.`,
        fix: "Expected for apex domains and flattened CNAMEs. Shared anycast addresses cannot prove ownership, so ownership is decided by the TXT record."
      });
    }
  }

  const routed = (viaCname || viaAddress) && !chain.loop;

  if (chain.loop || chain.tooLong) {
    add({
      code: chain.loop ? "cname_loop" : "cname_chain_too_long",
      severity: "blocker",
      owner: "customer",
      title: chain.loop ? "CNAME records form a loop" : "CNAME chain is too long",
      evidence: show(chain.path.join(" → "), 200),
      fix: `Point ${hostname} directly at ${target}.`,
      records: [{ name: hostname, type: "CNAME", value: target }]
    });
  } else if (!routed && !findings.some((f) => f.code === "aaaa_elsewhere")) {
    const pointsAt =
      chain.path.length > 1 ? chain.path.slice(1).join(" → ") : [...addresses, ...v6].join(", ") || "nothing";
    if (apex) {
      add({
        code: "apex_not_routed",
        severity: "blocker",
        owner: "customer",
        title: "Apex domain does not reach the target",
        evidence: `${hostname} is a zone apex and points at ${show(pointsAt)}.`,
        fix: `A CNAME is not allowed at an apex. Use CNAME flattening or ALIAS to ${target}, or A records if the provider has apex proxying. Otherwise use www.${hostname}.`
      });
    } else {
      // NXDOMAIN is also what a CNAME to a dead name returns; that record exists.
      const missing = a.status === "NXDOMAIN" && chain.path.length === 1;
      const dangling = a.status === "NXDOMAIN" && !missing;
      add({
        code: missing ? "nxdomain" : "not_routed",
        severity: "blocker",
        owner: "customer",
        title: missing ? "Hostname does not exist in DNS" : "Hostname points somewhere else",
        evidence: missing
          ? `NXDOMAIN for ${hostname}.`
          : `${hostname} points at ${show(pointsAt)}${dangling ? ", which does not exist" : ""}.`,
        fix: `Create a CNAME to ${target}.`,
        records: [{ name: hostname, type: "CNAME", value: target }]
      });
    }
  }

  // Certificate authority authorization
  let caaOk = true;
  if (caa.kind === "failed") {
    caaOk = false;
    add({
      code: "caa_lookup_failed",
      severity: "blocker",
      owner: "customer",
      title: "CAA lookup fails",
      evidence: `${caa.at}: ${show(caa.reason)}`,
      fix: "A CA must refuse to issue when CAA cannot be read. Fix the zone's nameservers or DNSSEC."
    });
  } else if (caa.kind === "found" && !caaAllows(caa.properties, cfg.ca, wildcard)) {
    caaOk = false;
    const others = allowedAuthorities(caa.properties, hostname).map((c) => CA_NAMES[c]);
    const tag = wildcard && caa.properties.some((p) => p.tag === "issuewild") ? "issuewild" : "issue";
    const issuers = caa.properties.filter((p) => p.tag === tag).map((p) => p.value || ";");
    const inherited = caa.at !== base;
    add({
      code: "caa_blocked",
      severity: "blocker",
      owner: "customer",
      title: `CAA forbids ${CA_NAMES[cfg.ca]}`,
      evidence: `${inherited ? "Set at" : "At"} ${caa.at}: ${show(issuers.join(", ") || "critical property not understood")}`,
      fix:
        `Add an ${tag} record for ${CA_IDENTIFIERS[cfg.ca]} at ${caa.at}` +
        (others.length ? `, or switch to ${others.join(" or ")}, already allowed.` : "."),
      records: [{ name: caa.at, type: "CAA", value: `0 ${tag} "${CA_IDENTIFIERS[cfg.ca]}"` }]
    });
  }

  // Hostname ownership
  const txt = ownershipTxt.answers.filter((r) => r.type === "TXT").map((r) => r.data);
  const tokenMatches = cfg.ownershipToken !== undefined && txt.includes(cfg.ownershipToken);
  if (cfg.ownershipToken && txt.length > 0 && !tokenMatches) {
    add({
      code: "ownership_txt_mismatch",
      severity: "warning",
      owner: "customer",
      title: "Ownership TXT is out of date",
      evidence: `_cf-custom-hostname.${base} holds a different value.`,
      fix: "Replace it with the current token. Deleting and recreating a hostname changes the token.",
      records: [{ name: `_cf-custom-hostname.${base}`, type: "TXT", value: cfg.ownershipToken }]
    });
  }
  const ownershipProven = viaCname || tokenMatches;
  if (cfg.ownershipToken && routed && !ownershipProven) {
    add({
      code: "ownership_txt_missing",
      severity: "blocker",
      owner: "customer",
      title: "Ownership is not proven",
      evidence: `No CNAME to ${target} is visible and the ownership TXT was not found.`,
      fix: "Publish the ownership TXT record.",
      records: [{ name: `_cf-custom-hostname.${base}`, type: "TXT", value: cfg.ownershipToken }]
    });
  }

  // Domain control validation
  const acmeValues = acmeTxt.answers.filter((r) => r.type === "TXT").map((r) => r.data);
  const acmeAlias = acmeCname.answers.find((r) => r.type === "CNAME" && r.name === `_acme-challenge.${base}`)?.data;
  let dcvOk = cfg.method === "http" ? routed && !wildcard : false;

  if (cfg.method === "txt") {
    const wanted = cfg.dcvTokens ?? [];
    const missing = wanted.filter((t) => !acmeValues.includes(t));
    dcvOk = wanted.length > 0 && missing.length === 0;
    if (missing.length > 0) {
      add({
        code: "dcv_txt_missing",
        severity: "blocker",
        owner: "customer",
        title: "Certificate validation TXT not found",
        evidence: `${missing.length} of ${wanted.length} values missing at _acme-challenge.${base}.`,
        fix: "Publish every value. Each one is needed.",
        records: missing.map((value) => ({ name: `_acme-challenge.${base}`, type: "TXT" as const, value }))
      });
    }
  }
  if (cfg.method === "delegated") {
    const wanted = cfg.delegationTarget ? stripDot(cfg.delegationTarget) : undefined;
    dcvOk = wanted !== undefined && acmeAlias === wanted;
    if (wanted && !dcvOk) {
      add({
        code: "delegation_missing",
        severity: "blocker",
        owner: "customer",
        title: "DCV delegation is not in place",
        evidence: `_acme-challenge.${base} points at ${show(acmeAlias ?? "nothing")}.`,
        fix: "Create the CNAME once and keep it: renewals depend on it.",
        records: [{ name: `_acme-challenge.${base}`, type: "CNAME", value: wanted }]
      });
    }
  }
  // Only a TXT sitting at the name itself is stale; one seen through a CNAME is
  // the delegated token working as intended.
  if (cfg.method !== "txt" && acmeValues.length > 0 && !acmeAlias) {
    add({
      code: "stale_acme_txt",
      severity: cfg.method === "delegated" ? "blocker" : "warning",
      owner: "customer",
      title: "Leftover ACME challenge TXT",
      evidence: `${acmeValues.length} hard-coded TXT value(s) at _acme-challenge.${base}.`,
      fix: "Remove them. They block DCV delegation and can stall issuance and renewal."
    });
    if (cfg.method === "delegated") dcvOk = false;
  }

  return done({
    routed,
    ownershipProven,
    certificateIssuable: caaOk && dcvOk,
    path: chain.path
  });
}

/** What the customer has to publish, independent of what is already there. */
export function customerRecords(hostname: string, cfg: DiagnoseConfig) {
  const base = baseName(hostname);
  const records: { name: string; type: "CNAME" | "TXT"; value: string; purpose: string }[] = [
    { name: hostname, type: "CNAME", value: cfg.target, purpose: "Routes traffic" }
  ];
  if (cfg.ownershipToken)
    records.push({
      name: `_cf-custom-hostname.${base}`,
      type: "TXT",
      value: cfg.ownershipToken,
      purpose: "Proves ownership before cutover"
    });
  if (cfg.method === "txt")
    for (const value of cfg.dcvTokens ?? [])
      records.push({ name: `_acme-challenge.${base}`, type: "TXT", value, purpose: "Certificate validation" });
  if (cfg.method === "delegated" && cfg.delegationTarget)
    records.push({
      name: `_acme-challenge.${base}`,
      type: "CNAME",
      value: cfg.delegationTarget,
      purpose: "Automatic certificate renewal"
    });
  return records;
}
