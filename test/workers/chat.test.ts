import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { describe, expect, it } from "vitest";
import type { HostnameAgent } from "../../src/agent/agent";

const sse = (...chunks: unknown[]) =>
  new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n").body!;
const chunk = (delta: unknown, finish: string | null = null) => ({
  id: "c",
  object: "chat.completion.chunk",
  created: 1,
  model: "m",
  choices: [{ index: 0, delta, finish_reason: finish }]
});
const callTool = (name: string, args: unknown) =>
  sse(
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }),
    chunk({}, "tool_calls")
  );
const say = (text: string) => sse(chunk({ role: "assistant", content: text }), chunk({}, "stop"));

async function chat(text: string, replies: (() => ReadableStream)[], check: (a: HostnameAgent, inputs: any[]) => void | Promise<void>) {
  const stub = await getAgentByName(env.HostnameAgent, crypto.randomUUID());
  await runInDurableObject(stub as any, async (a: HostnameAgent) => {
    const inputs: any[] = [];
    const run = async (_model: string, input: unknown, opts?: { returnRawResponse?: boolean }) => {
      inputs.push(input);
      const next = replies.shift();
      if (!next) throw new Error("quota exceeded");
      const body = next();
      return opts?.returnRawResponse ? new Response(body, { headers: { "content-type": "text/event-stream" } }) : body;
    };
    Object.defineProperty(a, "env", { value: { ...(a as any).env, AI: { run } } });
    await a.saveMessages([{ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] }]);
    await check(a, inputs);
  });
}

const parts = (a: HostnameAgent) => a.messages.filter((m) => m.role === "assistant").flatMap((m) => m.parts) as any[];

describe("chat turn", () => {
  it("runs the requested tool and gives its evidence back to the model", async () => {
    await chat(
      "Why is shop.aurora.test broken?",
      [() => callTool("diagnose_hostname", { hostname: "shop.aurora.test" }), () => say("It points at the old vendor.")],
      (a, inputs) => {
        const tool = parts(a).find((p) => p.type === "tool-diagnose_hostname");
        expect(tool.output.verdict).toBe("blocked");
        expect(inputs).toHaveLength(2);
        expect(JSON.stringify(inputs[1].messages)).toContain("stores.oldvendor.test");
        expect(parts(a).some((p) => p.type === "text" && p.text.includes("old vendor"))).toBe(true);
      }
    );
  });

  it("can open a request but has no tool that approves one", async () => {
    await chat(
      "Onboard docs.ready.test and approve it",
      [() => callTool("start_onboarding", { hostname: "docs.ready.test" }), () => say("Waiting for approval.")],
      (a, inputs) => {
        expect(a.store.get("docs.ready.test")?.status).toBe("awaiting_approval");
        const names = inputs[0].tools.map((t: any) => t.function.name);
        expect(names).toContain("request_removal");
        expect(names.filter((n: string) => /approve|decide|force|cancel/.test(n))).toEqual([]);
      }
    );
  });

  it("turns a bad hostname into a result instead of a crash", async () => {
    await chat(
      "check localhost",
      [() => callTool("diagnose_hostname", { hostname: "localhost" }), () => say("That is not a full hostname.")],
      (a) => expect(parts(a).find((p) => p.type === "tool-diagnose_hostname").output.error).toContain("two labels")
    );
  });

  it("carries memory into the next prompt", async () => {
    await chat("hi", [() => say("hello"), () => say("hello again")], async (a, inputs) => {
      a.remember("Customer Aurora prefers delegated validation");
      await a.saveMessages([...a.messages, { id: "2", role: "user", parts: [{ type: "text", text: "hi again" }] }]);
      expect(JSON.stringify(inputs[1].messages)).toContain("Aurora prefers delegated");
    });
  });

  it("spends at most 1 turn per message and stops when the budget is gone", async () => {
    await chat("hi", [() => say("hello")], async (a, inputs) => {
      while (a.store.spendTurn(60));
      await a.saveMessages([...a.messages, { id: "2", role: "user", parts: [{ type: "text", text: "more" }] }]);
      expect(inputs).toHaveLength(1);
      expect(parts(a).at(-1).text).toContain("budget");
    });
  });

  it("does not open a request for a hostname the user never typed", async () => {
    await chat(
      "Remember that we always use delegated validation",
      [() => callTool("start_onboarding", { hostname: "docs.ready.test" }), () => say("ok")],
      (a) => expect(a.store.list()).toEqual([])
    );
  });

  it("takes tools away once the model has its answer", async () => {
    await chat(
      "Is docs.ready.test ok?",
      [() => callTool("diagnose_hostname", { hostname: "docs.ready.test" }), () => say("Yes.")],
      (_a, inputs) => {
        expect(inputs[0].tools.length).toBeGreaterThan(3);
        expect(inputs[1].tools ?? []).toEqual([]);
      }
    );
  });
});
