import { describe, expect, it, vi } from "vitest";
import { MAX_ATTEMPTS, validationDelaySeconds } from "../../src/core/backoff";
import { allowedAuthorities, caaAllows, lookupCaa, parseCaa } from "../../src/core/caa";
import { explainCaError } from "../../src/core/ca-errors";
import { DohResolver, memoize, parseTxt } from "../../src/core/dns";
import { normalizeHostname } from "../../src/core/hostname";
import { STATUSES, transition, type LifecycleEvent } from "../../src/core/lifecycle";
import { CloudflareProvider } from "../../src/providers/cloudflare";
import { ProviderError } from "../../src/providers/types";
import { zone } from "./helpers";

describe("hostname", () => {
  it.each([
    ["https://Shop.Example.com/path?x=1", "shop.example.com"],
    ["shop.example.com.", "shop.example.com"],
    ["*.Example.com", "*.example.com"],
    ["bücher.example", "xn--bcher-kva.example"]
  ])("normalizes %s", (a, b) => expect(normalizeHostname(a)).toBe(b));
  it.each(["", "localhost", "127.0.0.1", "a b.com", "user@x.com", "-a.com", "a..com", "x.com:8080", "[::1]", "*.*.com", `${"a".repeat(64)}.com`])(
    "rejects %j",
    (h) => expect(() => normalizeHostname(h)).toThrow()
  );
});

describe("caa", () => {
  const p = (s: string) => parseCaa(s)!;
  it("parses presentation and generic forms alike", () => {
    expect(p('0 issue "pki.goog"')).toEqual({ flags: 0, tag: "issue", value: "pki.goog" });
    const hex = Buffer.from("\x00\x05issuepki.goog", "latin1").toString("hex").match(/../g)!.join(" ");
    expect(p(`\\# 15 ${hex}`)).toEqual({ flags: 0, tag: "issue", value: "pki.goog" });
  });
  it.each(["", "garbage", "\\# 3 00 ff 61", "\\# 99 00 05"])("rejects %j", (s) => expect(parseCaa(s)).toBeNull());
  it("follows RFC 8659 semantics", () => {
    expect(caaAllows([p('0 issue ";"')], "google", false)).toBe(false);
    expect(caaAllows([p('0 iodef "mailto:a@b.c"')], "google", false)).toBe(true);
    expect(caaAllows([p('0 issue "pki.goog; cansignhttpexchanges=yes"')], "google", false)).toBe(true);
    expect(caaAllows([p('0 issue "pki.goog"'), p('0 issuewild "ssl.com"')], "google", true)).toBe(false);
    expect(caaAllows([p('0 issue "pki.goog"'), p('0 issuewild "ssl.com"')], "google", false)).toBe(true);
    expect(caaAllows([p('0 issue "pki.goog"')], "google", true)).toBe(true);
    expect(caaAllows([p('0 issuewild "ssl.com"')], "google", false)).toBe(true);
    expect(caaAllows([p('0 issue "pki.goog"'), p('128 future "x"')], "google", false)).toBe(false);
    expect(caaAllows([p('0 issue "notpki.goog"')], "google", false)).toBe(false);
    expect(allowedAuthorities([p('0 issue "ssl.com"'), p('0 issue "letsencrypt.org"')], "a.b.c")).toEqual(["lets_encrypt", "ssl_com"]);
  });
  it("stops climbing at the closest set", async () => {
    const z = zone(["a.acme.test", "CAA", '0 issue "ssl.com"'], ["acme.test", "CAA", '0 issue "pki.goog"']);
    expect(await lookupCaa(z, "x.a.acme.test")).toMatchObject({ kind: "found", at: "a.acme.test" });
  });
  it("fails closed when CAA cannot be read", async () => {
    expect(await lookupCaa(zone(["acme.test", "FAULT", "x"]), "a.acme.test")).toMatchObject({ kind: "failed" });
  });
});

describe("resolver", () => {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  it("joins TXT chunks", () => expect(parseTxt('"ab" "c\\"d"')).toBe('abc"d'));
  it("decodes answers and passes cd=1", async () => {
    const f = vi.fn(async (_u: RequestInfo | URL) =>
      reply({ Status: 0, Answer: [{ name: "A.b.", type: 5, TTL: 5, data: "C.d." }, { name: "a.b", type: 46, TTL: 1, data: "rrsig" }] })
    );
    const r = await new DohResolver(f as typeof fetch).query("a.b", "CNAME", { checkingDisabled: true });
    expect(r.answers).toEqual([{ name: "a.b", type: "CNAME", ttl: 5, data: "c.d" }]);
    expect(String(f.mock.calls[0][0])).toContain("cd=1");
  });
  it("retries once, then reports an error rather than an empty answer", async () => {
    const f = vi.fn(async () => reply({}, 503));
    expect(await new DohResolver(f as typeof fetch).query("a.b", "A")).toMatchObject({ status: "ERROR" });
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("memoizes per name, type and cd flag", async () => {
    const query = vi.fn(async () => ({ status: "NOERROR" as const, answers: [] }));
    const m = memoize({ query });
    await Promise.all([m.query("a.b", "A"), m.query("A.b.", "A"), m.query("a.b", "A", { checkingDisabled: true })]);
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe("lifecycle", () => {
  it("cannot reach a provider without approval", () => {
    const events: LifecycleEvent[] = ["provisioned", "validated", "recover", "drift", "removed", "approve_removal"];
    for (const e of events) expect(transition("awaiting_approval", e)).toBeNull();
  });
  it("deletes only from draining", () => {
    expect(STATUSES.filter((s) => transition(s, "removed") !== null)).toEqual(["draining"]);
  });
  it("creates rows only through start", () => {
    expect(transition(null, "start")).toBe("awaiting_approval");
    expect(transition(null, "approve")).toBeNull();
  });
});

describe("backoff", () => {
  it("matches the documented schedule", () => {
    expect(validationDelaySeconds(0)).toBe(60);
    const firstTen = Array.from({ length: 10 }, (_, i) => validationDelaySeconds(i)).reduce((a, b) => a + b);
    expect(firstTen / 60).toBeCloseTo(12.5, 0);
    expect(validationDelaySeconds(39)).toBeLessThan(14400);
    expect(validationDelaySeconds(40)).toBe(14400);
    const days = Array.from({ length: MAX_ATTEMPTS }, (_, i) => validationDelaySeconds(i)).reduce((a, b) => a + b) / 86400;
    expect(days).toBeGreaterThan(6.5);
    expect(days).toBeLessThan(8);
  });
});

it("recognizes certificate errors", () => {
  expect(explainCaError("dns problem: looking up caa for x: dnssec: bogus")?.id).toBe("dnssec_bogus");
  expect(explainCaError("CAA records block issuance. Please remove all")?.id).toBe("caa_blocked");
  expect(explainCaError("The authority has rate limited these domains.")?.owner).toBe("provider");
  expect(explainCaError("hello")).toBeNull();
});

describe("cloudflare provider", () => {
  const ok = (result: unknown) => Response.json({ success: true, result });
  const input = { hostname: "app.acme.com", method: "http", ca: "google" } as const;
  it("adopts an existing hostname instead of creating it twice", async () => {
    const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
      expect(init?.method).toBe("GET");
      return ok([{ id: "no", hostname: "xapp.acme.com", status: "active" }, { id: "yes", hostname: "app.acme.com", status: "active_redeploying" }]);
    });
    expect(await new CloudflareProvider("z", "t", f as unknown as typeof fetch).create(input)).toMatchObject({ id: "yes", status: "active" });
  });
  it("adopts the winner of a create race", async () => {
    const replies = [ok([]), Response.json({ success: false, errors: [{ code: 1406, message: "dup" }] }, { status: 409 }), ok([{ id: "w", hostname: "app.acme.com", status: "pending" }])];
    const f = vi.fn(async () => replies.shift()!);
    expect((await new CloudflareProvider("z", "t", f as unknown as typeof fetch).create(input)).id).toBe("w");
  });
  it("sends wildcards as a base name with a wildcard certificate", async () => {
    const bodies: any[] = [];
    const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
      if (init?.method === "GET") return ok([]);
      bodies.push(JSON.parse(String(init?.body)));
      return ok({ id: "n", hostname: "acme.com", status: "pending" });
    });
    await new CloudflareProvider("z", "t", f as unknown as typeof fetch).create({ hostname: "*.acme.com", method: "delegated", ca: "google" });
    expect(bodies[0]).toMatchObject({ hostname: "acme.com", ssl: { method: "txt", wildcard: true } });
  });
  it("marks 429 retryable and 4xx not, and treats a second delete as success", async () => {
    const p = (r: Response) => new CloudflareProvider("z", "t", (async () => r) as unknown as typeof fetch);
    await expect(p(new Response("", { status: 429 })).get("x")).rejects.toMatchObject({ retryable: true });
    await expect(p(Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 400 })).get("x")).rejects.toBeInstanceOf(ProviderError);
    await expect(p(Response.json({ success: false }, { status: 404 })).remove("x")).resolves.toBeUndefined();
  });
});
