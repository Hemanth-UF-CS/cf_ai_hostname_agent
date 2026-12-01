# cf_ai_hostname_agent

An AI agent for Cloudflare for SaaS operators. It onboards a customer's hostname, explains from live DNS evidence why one is not working, watches active ones for drift, and removes them without leaving dangling records.

**Live demo:** https://cf-ai-hostname-agent.hemanthufcs.workers.dev

Built on the Agents SDK, Durable Objects (SQLite), Workflows and Workers AI.

| Assignment component | Where |
| --- | --- |
| LLM | Llama 3.3 70B on Workers AI: `src/agent/agent.ts`, `src/agent/tools.ts` |
| Workflow / coordination | Two durable Workflows with human approval, plus scheduled sweeps: `src/workflows.ts` |
| User input | Streaming chat over WebSocket: `src/client/` |
| Memory / state | Per-workspace Durable Object SQLite, chat history and saved notes: `src/agent/store.ts` |

AI prompts used to build it are in [PROMPTS.md](PROMPTS.md).

## Run it

Needs Node 22.18 or newer.

```sh
npm install
npx wrangler login     # Workers AI always runs remotely
npm run dev            # http://localhost:5173
npm run deploy
```

Without a Cloudflare account, `npm run dev:offline` runs everything except the model. No API keys or zone are needed: the default is a sandbox.

## Try it in two minutes

Names ending in `.test` are a simulated customer zone (the TLD is reserved, so it cannot shadow a real domain). The diagnosis code is the same for both.

1. Ask **"Why is pay.caalock.test not working?"** The CAA record is inherited from the parent domain.
2. Ask **"Onboard pay.caalock.test"**, then press **Approve** in the panel. It is created and stays in *Validating* with the CAA error.
3. Press **Play customer: fix DNS**. It goes *Active*.
4. Press **Request removal**, then **Approve removal**. It refuses, because DNS still points here.
5. Press **Play customer: move away** and request removal again. It drains through a grace period and is removed.
6. Ask **"Diagnose www.github.com with target github.com"** for real DNS through 1.1.1.1. `dnssec-failed.org` is a good broken one.

## How it works

```
 Browser ── WebSocket ──> Worker (origin, workspace id, rate limit)
                            │
                            v
              HostnameAgent (one Durable Object per workspace)
              ├─ chat: Llama 3.3 + 7 tools ──> Workers AI
              ├─ SQLite: hostnames, activity log, notes, budget
              ├─ diagnosis ──> DNS over HTTPS (1.1.1.1)
              └─ sweep every 15 min while anything is active
                            ▲
                 RPC, fenced by workflow id
                            │
   OnboardingWorkflow: preflight → approval → create → poll (75 tries) → active
   RemovalWorkflow:    approval → DNS check → grace period → DNS check → delete
```

### The model explains; code decides

Whether a hostname is healthy comes from `src/core/diagnose.ts`, a rule engine with no model in it. Every finding carries the observed record, who has to act, and the exact record to publish. The model picks tools and writes the explanation, and the UI renders the tool's own result next to it, so a wrong sentence cannot hide the evidence.

The model can *open* an onboarding or removal request. It has no tool that approves, cancels or forces one, so text injected through a customer's DNS records cannot get anything created or deleted. Approvals are button presses sent straight to the Durable Object.

### What it checks

- CNAME chain, loops, dangling targets, IPv6 that bypasses the target
- Zone apex, detected from the SOA rather than a public suffix list
- CAA per RFC 8659: tree climbing, alias following, `issuewild`, critical flags, unreadable CAA fails closed
- DNSSEC failure versus dead nameservers, by repeating the query with checking disabled
- Ownership TXT, DCV TXT (every token), DCV delegation, leftover `_acme-challenge` records
- Wildcards over HTTP, 64-character common names, the provider's own zone

A lookup that could not be made is reported as inconclusive. It never counts as "record missing", never marks a hostname as drifted, and never allows a delete.

### Consistency

- **Lifecycle is a table** (`src/core/lifecycle.ts`). Illegal events are rejected. Nothing reaches the provider except through `approve`, and `removed` is reachable only from `draining`.
- **Exactly-once effects.** Workflow steps retry, so each event has an idempotency key, recorded in the same SQLite transaction as the transition. Provider `create` adopts an existing hostname and `remove` accepts a 404.
- **Fencing.** A row stores the one workflow allowed to change it. If a hostname is cancelled and started again, steps from the old workflow are refused.
- **Awaits are yield points.** Durable Objects can interleave other requests during a fetch, so status is re-read after every network call before writing.
- **Workflows own time, the object owns data.** Backoff and grace periods survive restarts; browser state is a read-only projection of SQLite.

### Removal

Deleting a custom hostname while the customer's CNAME still points at you leaves a name that someone else may be able to claim. Removal checks DNS, waits, checks again, and aborts if traffic is still routed or DNS cannot be read. An operator can force it; that is logged.

## Tests

```sh
npm test            # 109 tests: 76 unit, 33 inside workerd with real Durable Objects and Workflows
npm run test:live   # 6 checks against real domains through 1.1.1.1
npm run eval        # 20 prompts against the real model (needs wrangler login, uses neurons)
```

The eval requires the exact set of tools, checks that answers quote the evidence, and fails if the model claims an approval happened. The first run, on 12 prompts with looser checks, scored 10: Llama kept calling tools after it had the answer, once tried to open an onboarding nobody asked for, and once never answered. `src/agent/policy.ts` now limits tools per step and only acts on hostnames the user typed. With that, 20 of 20 pass (12 tuned, 8 held out), the same in four consecutive runs. Turns took 0.8 to 8.7 seconds.

## Live mode

Set the variables in `.dev.vars.example` as secrets to manage a real zone through the custom hostnames API. Live mode turns on only when Cloudflare Access is configured too, and every connection must then carry a valid Access token.

## Limits

- One tool step per message (plus a diagnosis after a lookup), so "check this and then onboard it" takes two messages.
- The model sometimes calls a warning a blocker. The card next to its answer shows the real severity.
- The Cloudflare API adapter is tested with mocked responses, not against a live zone.
- In the sandbox the random workspace id is the only credential, as with an unlisted link.
- One resolver (1.1.1.1) is used. A CA checks from several locations, so split-horizon DNS can look fine here and still fail there.
- Flattened CNAMEs are matched by address. Shared anycast addresses cannot prove ownership, so those hostnames need the TXT record.
- Drift checks are per workspace and sequential, with a limit of 25 hostnames. A large fleet would need sharding by hostname with a queue feeding the checks.
- In the sandbox, validation backoff runs 15 times faster than the documented schedule and the removal grace period is 10 seconds.
