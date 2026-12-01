import { introspectWorkflow, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostnameAgent } from "../../src/agent/agent";
import { IllegalTransitionError, StaleWorkflowError } from "../../src/agent/store";
import { SIM_TARGET } from "../../src/core/scenarios";

type Stub = DurableObjectStub<HostnameAgent>;
const open = (): Promise<Stub> => getAgentByName(env.HostnameAgent, crypto.randomUUID()) as unknown as Promise<Stub>;
const use = <T>(stub: Stub, fn: (a: HostnameAgent) => T | Promise<T>) => runInDurableObject(stub, fn as never) as Promise<T>;
const status = (stub: Stub, h: string) => use(stub, (a) => a.store.get(h)?.status);
const reaches = (stub: Stub, h: string, s: string) =>
  vi.waitFor(async () => expect(await status(stub, h)).toBe(s), { timeout: 15_000, interval: 50 });

let onboarding: Awaited<ReturnType<typeof introspectWorkflow>>;
let removal: Awaited<ReturnType<typeof introspectWorkflow>>;

beforeEach(async () => {
  onboarding = await introspectWorkflow(env.ONBOARDING);
  removal = await introspectWorkflow(env.REMOVAL);
  await removal.modifyAll(async (m) => m.disableSleeps());
});
afterEach(async () => {
  await onboarding.dispose();
  await removal.dispose();
});

async function activate(stub: Stub, host = "docs.ready.test") {
  await use(stub, (a) => a.startOnboarding(host));
  await use(stub, (a) => a.decide(host, true));
  await reaches(stub, host, "active");
}

describe("onboarding", () => {
  it("creates nothing at the provider until a person approves", async () => {
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("docs.ready.test"));
    await vi.waitFor(async () => expect(await use(stub, (a) => a.store.get("docs.ready.test")?.report?.verdict)).toBe("ready"));
    expect(await status(stub, "docs.ready.test")).toBe("awaiting_approval");
    expect(await use(stub, (a) => a.store.sandbox().byHostname("docs.ready.test"))).toBeNull();
    await use(stub, (a) => a.decide("docs.ready.test", true));
    await reaches(stub, "docs.ready.test", "active");
  });

  it("stays validating with a blocker, then goes active after the customer fixes DNS", async () => {
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("pay.caalock.test"));
    await use(stub, (a) => a.decide("pay.caalock.test", true));
    await reaches(stub, "pay.caalock.test", "validating");
    await vi.waitFor(async () => expect(await use(stub, (a) => a.store.get("pay.caalock.test")?.error)).toContain("CAA"));
    await use(stub, (a) => a.applyCustomerFix("pay.caalock.test"));
    await reaches(stub, "pay.caalock.test", "active");
  });

  it("needs the ownership TXT for an apex that only matches by address", async () => {
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("orchid.test"));
    await use(stub, (a) => a.decide("orchid.test", true));
    await reaches(stub, "orchid.test", "validating");
    await use(stub, (a) => a.applyCustomerFix("orchid.test"));
    expect(await status(stub, "orchid.test")).toBe("validating");
    await use(stub, (a) => a.applyCustomerFix("orchid.test"));
    await reaches(stub, "orchid.test", "active");
  });

  it("activates delegated wildcards once the delegation exists", async () => {
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("*.ready.test"));
    expect(await use(stub, (a) => a.store.get("*.ready.test")?.method)).toBe("delegated");
    await use(stub, (a) => a.decide("*.ready.test", true));
    await reaches(stub, "*.ready.test", "validating");
    await use(stub, (a) => a.applyCustomerFix("*.ready.test"));
    await reaches(stub, "*.ready.test", "active");
  });

  it("records a rejection and allows another attempt", async () => {
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("docs.ready.test"));
    await use(stub, (a) => a.decide("docs.ready.test", false));
    await reaches(stub, "docs.ready.test", "rejected");
    await activate(stub);
  });

  it("gives up after the whole backoff schedule", async () => {
    await onboarding.modifyAll(async (m) => m.disableSleeps());
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("shop.aurora.test"));
    await use(stub, (a) => a.decide("shop.aurora.test", true));
    await reaches(stub, "shop.aurora.test", "timed_out");
    expect(await use(stub, (a) => a.store.get("shop.aurora.test")?.attempt)).toBe(75);
  });

  it("stops a cancelled onboarding and cleans up at the provider", async () => {
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("shop.aurora.test"));
    await use(stub, (a) => a.decide("shop.aurora.test", true));
    await reaches(stub, "shop.aurora.test", "validating");
    await use(stub, (a) => a.cancel("shop.aurora.test"));
    expect(await status(stub, "shop.aurora.test")).toBe("cancelled");
    expect(await use(stub, (a) => a.store.sandbox().byHostname("shop.aurora.test"))).toBeNull();
  });

  it("refuses duplicates, real domains and its own target in the sandbox", async () => {
    const stub = await open();
    await use(stub, (a) => a.startOnboarding("docs.ready.test"));
    await use(stub, async (a) => {
      await expect(a.startOnboarding("docs.ready.test")).rejects.toBeInstanceOf(IllegalTransitionError);
      await expect(a.startOnboarding("shop.example.com")).rejects.toThrow(/Sandbox/);
      await expect(a.startOnboarding(SIM_TARGET)).rejects.toThrow(/own target/);
    });
  });
});

describe("consistency", () => {
  it("applies a replayed step once", async () => {
    const stub = await open();
    await use(stub, async (a) => {
      a.store.apply("x.acme.test", "start", "k1", { patch: { workflowId: "w" } });
      const first = a.store.apply("x.acme.test", "approve", "k2", { fence: "w" });
      const again = a.store.apply("x.acme.test", "approve", "k2", { fence: "w" });
      expect(again.version).toBe(first.version);
      expect(a.store.activity(10, "x.acme.test")).toHaveLength(2);
    });
  });

  it("fences off a replaced workflow", async () => {
    const stub = await open();
    await use(stub, async (a) => {
      a.store.apply("x.acme.test", "start", "k1", { patch: { workflowId: "old" } });
      a.store.apply("x.acme.test", "reject", "k2");
      a.store.apply("x.acme.test", "start", "k3", { patch: { workflowId: "new" } });
      expect(() => a.store.apply("x.acme.test", "approve", "k4", { fence: "old" })).toThrow(StaleWorkflowError);
      expect(await a.beginProvisioning("x.acme.test", "old")).toBe(false);
      expect(await a.checkValidation("x.acme.test", "old", 0)).toEqual({ state: "done" });
      expect(a.store.get("x.acme.test")?.status).toBe("awaiting_approval");
    });
  });

  it("rolls a failed transition back completely", async () => {
    const stub = await open();
    await use(stub, async (a) => {
      a.store.apply("x.acme.test", "start", "k1");
      expect(() => a.store.apply("x.acme.test", "validated", "k2", { patch: { error: "no" } })).toThrow(IllegalTransitionError);
      expect(a.store.get("x.acme.test")).toMatchObject({ version: 1, error: null });
    });
  });

  it("provisions once when the step is retried after success", async () => {
    const stub = await open();
    await use(stub, async (a) => {
      a.store.apply("docs.ready.test", "start", "k1", { patch: { workflowId: "w" } });
      await a.beginProvisioning("docs.ready.test", "w");
      await a.provision("docs.ready.test", "w");
      const id = a.store.get("docs.ready.test")?.providerId;
      await a.provision("docs.ready.test", "w");
      expect(a.store.get("docs.ready.test")?.providerId).toBe(id);
    });
  });
});

describe("removal and drift", () => {
  it("refuses to remove a hostname whose DNS still points here", async () => {
    const stub = await open();
    await activate(stub);
    await use(stub, (a) => a.requestRemoval("docs.ready.test"));
    await use(stub, (a) => a.decide("docs.ready.test", true));
    await reaches(stub, "docs.ready.test", "active");
    await vi.waitFor(async () => expect(await use(stub, (a) => a.store.get("docs.ready.test")?.error)).toContain("still points here"));
    expect(await use(stub, (a) => a.store.sandbox().byHostname("docs.ready.test"))).not.toBeNull();
  });

  it("removes it after the customer has moved away", async () => {
    const stub = await open();
    await activate(stub);
    await use(stub, (a) => a.moveCustomerAway("docs.ready.test"));
    expect(await status(stub, "docs.ready.test")).toBe("drifted");
    await use(stub, (a) => a.requestRemoval("docs.ready.test"));
    await use(stub, (a) => a.decide("docs.ready.test", true));
    await reaches(stub, "docs.ready.test", "removed");
    expect(await use(stub, (a) => a.store.sandbox().byHostname("docs.ready.test"))).toBeNull();
  });

  it("aborts if the customer comes back during the grace period", async () => {
    const stub = await open();
    await activate(stub);
    await use(stub, async (a) => {
      a.store.apply("docs.ready.test", "request_removal", "r1", { patch: { workflowId: "rw" } });
      a.store.apply("docs.ready.test", "approve_removal", "r2", { fence: "rw" });
      await a.finishRemoval("docs.ready.test", "rw", false);
      expect(a.store.get("docs.ready.test")?.status).toBe("drifted");
      expect(a.store.sandbox().byHostname("docs.ready.test")).not.toBeNull();
    });
  });

  it("keeps the hostname when removal is declined", async () => {
    const stub = await open();
    await activate(stub);
    await use(stub, (a) => a.requestRemoval("docs.ready.test"));
    await use(stub, (a) => a.decide("docs.ready.test", false));
    await reaches(stub, "docs.ready.test", "active");
  });

  it("marks drift and recovery during a sweep", async () => {
    const stub = await open();
    await activate(stub);
    await use(stub, async (a) => {
      const good = a.store.records();
      a.store.setRecords(good.map((r) => (r.name === "docs.ready.test" ? { ...r, data: "elsewhere.test" } : r)));
      await a.sweep();
      expect(a.store.get("docs.ready.test")?.status).toBe("drifted");
      a.store.setRecords(good);
      await a.sweep();
      expect(a.store.get("docs.ready.test")?.status).toBe("active");
    });
  });
});

describe("memory and limits", () => {
  it("keeps notes, drops duplicates, refuses credentials", async () => {
    const stub = await open();
    await use(stub, (a) => {
      a.remember("We prefer Let's Encrypt");
      a.remember("We prefer  Let's Encrypt ");
      expect(a.remember("api_key: abc123")).toHaveProperty("error");
      expect(a.store.notes()).toHaveLength(1);
      expect(a.state.notes).toHaveLength(1);
    });
  });
  it("enforces the daily model budget", async () => {
    const stub = await open();
    await use(stub, (a) => {
      expect(a.store.spendTurn(1)).toBe(true);
      expect(a.store.spendTurn(1)).toBe(false);
      expect(a.store.spendTurn(1, new Date(Date.now() + 86400_000))).toBe(true);
    });
  });
  it("does not let browsers write state", async () => {
    const stub = await open();
    await use(stub, (a) => {
      expect(() => a.validateStateChange(a.state, {} as never)).toThrow(/read-only/);
    });
  });
  it("isolates workspaces", async () => {
    const [one, two] = [await open(), await open()];
    await use(one, (a) => a.startOnboarding("docs.ready.test"));
    expect(await use(two, (a) => a.store.list())).toHaveLength(0);
  });
});

describe("edge", () => {
  it("serves health", async () => {
    const r = await SELF.fetch("https://x.test/api/health");
    expect(await r.json()).toMatchObject({ ok: true, mode: "sandbox" });
  });
  it.each(["admin", "1", "00000000-0000-0000-0000-000000000000"])("rejects guessable workspace %s", async (id) => {
    expect((await SELF.fetch(`https://x.test/agents/hostname-agent/${id}`)).status).toBe(404);
  });
  it("rejects cross-origin sockets", async () => {
    const r = await SELF.fetch(`https://x.test/agents/hostname-agent/${crypto.randomUUID()}`, {
      headers: { upgrade: "websocket", origin: "https://evil.test" }
    });
    expect(r.status).toBe(403);
  });
});
