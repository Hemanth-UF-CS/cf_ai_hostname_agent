import { tool } from "ai";
import { z } from "zod";
import { explainCaError } from "../core/ca-errors";
import type { Report } from "../core/types";
import type { HostnameAgent } from "./agent";
import { userNamed } from "./policy";

export type ToolName = keyof ReturnType<typeof buildTools>;

/** The model sees a compact report; the UI gets the same object for its card. */
export function compact(r: Report) {
  return {
    hostname: r.hostname,
    target: r.target,
    verdict: r.verdict,
    path: r.path,
    routed: r.routed,
    certificateIssuable: r.certificateIssuable,
    findings: r.findings.map(({ code, severity, owner, title, evidence, fix, records }) => ({
      code,
      severity,
      owner,
      title,
      evidence,
      fix,
      records
    }))
  };
}

/** Tool failures are results the model can explain, not exceptions. */
async function attempt<T>(fn: () => T | Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

const hostname = z.string().describe("Full hostname, for example shop.example.com");

export function buildTools(agent: HostnameAgent) {
  const requireNamed = (h: string) => {
    if (!userNamed(h, agent.messages)) throw new Error(`The user did not ask about ${h}. No request was opened.`);
  };
  return {
    diagnose_hostname: tool({
      description: "Check a hostname's live DNS, CAA, DNSSEC and validation records and explain what is wrong with it.",
      inputSchema: z.object({
        hostname,
        target: z.string().optional().describe("Only if the user names a different CNAME target")
      }),
      execute: ({ hostname, target }) =>
        attempt(async () => compact(await agent.runDiagnosis(hostname, target || undefined)))
    }),
    start_onboarding: tool({
      description: "Open an onboarding request for a customer hostname. A person must approve it before anything is created.",
      inputSchema: z.object({
        hostname,
        method: z.enum(["http", "txt", "delegated"]).optional().describe("Validation method, only if the user asks for one")
      }),
      execute: ({ hostname, method }) =>
        attempt(async () => {
          requireNamed(hostname);
          const row = await agent.startOnboarding(hostname, method);
          return { hostname: row.hostname, status: row.status, method: row.method, next: "Waiting for a person to approve it in the panel." };
        })
    }),
    list_hostnames: tool({
      description: "List every hostname in this workspace with its current status.",
      inputSchema: z.object({}),
      execute: async () =>
        agent.store.list().map((h) => ({
          hostname: h.hostname,
          status: h.status,
          blockers: h.report?.findings.filter((f) => f.severity === "blocker").map((f) => f.title) ?? []
        }))
    }),
    hostname_history: tool({
      description: "Show what has happened to one hostname, newest first.",
      inputSchema: z.object({ hostname }),
      execute: ({ hostname }) => attempt(() => agent.history(hostname))
    }),
    request_removal: tool({
      description: "Open a request to remove a hostname. A person must approve it; removal is refused while traffic still points here.",
      inputSchema: z.object({ hostname }),
      execute: ({ hostname }) =>
        attempt(async () => {
          requireNamed(hostname);
          const row = await agent.requestRemoval(hostname);
          return { hostname: row.hostname, status: row.status, next: "Waiting for a person to approve it in the panel." };
        })
    }),
    explain_error: tool({
      description: "Look up the meaning of an error message from Cloudflare or a certificate authority.",
      inputSchema: z.object({ message: z.string().max(500) }),
      execute: async ({ message }) => explainCaError(message) ?? { error: "Not a known message. Diagnose the hostname instead." }
    }),
    remember: tool({
      description: "Save a lasting fact or preference the user stated, for future conversations.",
      inputSchema: z.object({ note: z.string().min(3).max(200) }),
      execute: async ({ note }) => agent.remember(note)
    })
  };
}
