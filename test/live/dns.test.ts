import { expect, it } from "vitest";
import { diagnose } from "../../src/core/diagnose";
import { DohResolver } from "../../src/core/dns";

// Real domains through 1.1.1.1. Not part of `npm test`: third-party DNS changes.
const cases = [
  ["www.github.com", "github.com", []],
  ["dnssec-failed.org", "github.com", ["dnssec_bogus"]],
  ["example.com", "github.com", ["apex_not_routed"]],
  ["www.google.com", "github.com", ["not_routed"]],
  ["this-name-should-not-exist-7f3a.google.com", "github.com", ["nxdomain"]],
  // This zone uses compact denial of existence: NOERROR, no data, for a missing name.
  ["this-name-should-not-exist-7f3a.example.com", "github.com", ["not_routed"]]
] as const;

it.each(cases)("%s against %s", async (host, target, expected) => {
  const t = Date.now();
  const r = await diagnose(new DohResolver(), host, { target, providerZone: "saas.example", method: "http", ca: "google" });
  console.log(host, r.verdict, `${Date.now() - t}ms`, r.findings.map((f) => `${f.code}: ${f.evidence}`));
  const codes = r.findings.map((f) => f.code);
  for (const c of expected) expect(codes).toContain(c);
  if (expected.length === 0) expect(r.routed).toBe(true);
});
