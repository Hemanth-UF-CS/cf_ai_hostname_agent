import { AIChatAgent, type OnChatMessageOptions } from "@cloudflare/ai-chat";
import { callable, type Connection } from "agents";
import { createAI } from "agents/models/ai-sdk";
import { type UIMessage, convertToModelMessages, createUIMessageStream, createUIMessageStreamResponse, pruneMessages, stepCountIs, streamText } from "ai";
import { MAX_ATTEMPTS, validationDelaySeconds } from "../core/backoff";
import { diagnose } from "../core/diagnose";
import { DohResolver } from "../core/dns";
import { HostnameError, baseName, isSimulated, isWildcard, normalizeHostname } from "../core/hostname";
import { isServing } from "../core/lifecycle";
import { SIM_TARGET, SIM_ZONE, ZoneResolver, applyFixes, splitResolver } from "../core/scenarios";
import type { CertificateAuthority, DcvMethod, DiagnoseConfig, DnsResolver, Report } from "../core/types";
import { CloudflareProvider } from "../providers/cloudflare";
import { SandboxProvider } from "../providers/sandbox";
import type { HostnameProvider } from "../providers/types";
import { isLive } from "../access";
import { toolsForStep, userText } from "./policy";
import { systemPrompt } from "./prompt";
import type { WorkspaceState } from "./state";
import { type HostnameRow, StaleWorkflowError, Store } from "./store";
import { buildTools } from "./tools";

const MAX_HOSTNAMES = 25;
const DAILY_TURNS = 60;
const SWEEP_SECONDS = 15 * 60;

export type CheckResult = { state: "done" } | { state: "wait"; seconds: number } | { state: "exhausted" };

/** One pasted log should not push the conversation out of a 24k context window. */
function clip(messages: UIMessage[]): UIMessage[] {
  return messages.map((m) => ({
    ...m,
    parts: m.parts.map((p) => (p.type === "text" && p.text.length > 4000 ? { ...p, text: `${p.text.slice(0, 4000)}…` } : p))
  }));
}

export class HostnameAgent extends AIChatAgent<Env, WorkspaceState> {
  maxPersistedMessages = 80;

  initialState: WorkspaceState = { mode: "sandbox", target: SIM_TARGET, ca: "google", hostnames: [], activity: [], notes: [] };

  store = new Store(this.ctx.storage);

  private resolver: DnsResolver = splitResolver(new ZoneResolver(() => this.store.records()), new DohResolver());

  /** State is a projection of SQL; browsers may read it but never write it. */
  validateStateChange(_next: WorkspaceState, source: Connection | "server") {
    if (source !== "server") throw new Error("State is read-only for clients");
  }

  async onStart() {
    this.sync();
  }

  private get live(): boolean {
    return isLive(this.env);
  }

  private sync() {
    const live = this.live;
    this.setState({
      mode: live ? "live" : "sandbox",
      target: live ? this.env.CF_SAAS_TARGET! : SIM_TARGET,
      ca: this.state.ca,
      hostnames: this.store.list(),
      activity: this.store.activity(30),
      notes: this.store.notes()
    });
  }

  private provider(): HostnameProvider {
    if (this.live) return new CloudflareProvider(this.env.CF_ZONE_ID!, this.env.CF_API_TOKEN!);
    const store = this.store;
    return new SandboxProvider(store.sandbox(), (row) => {
      const known = store.get(row.hostname);
      return diagnose(this.resolver, row.hostname, {
        ...this.config(known),
        method: row.method as DcvMethod,
        ownershipToken: row.ownershipToken,
        dcvTokens: row.method === "txt" ? [row.dcvToken] : [],
        delegationTarget: known?.delegationTarget ?? undefined
      });
    });
  }

  private config(row: HostnameRow | null, target?: string): DiagnoseConfig {
    return {
      target: target ?? (this.live ? this.env.CF_SAAS_TARGET! : SIM_TARGET),
      providerZone: this.live ? this.env.CF_ZONE_NAME! : SIM_ZONE,
      method: row?.method ?? "http",
      ca: row?.ca ?? this.state.ca,
      ownershipToken: row?.ownershipToken ?? undefined,
      dcvTokens: row?.dcvTokens,
      delegationTarget: row?.delegationTarget ?? undefined
    };
  }

  // ---- chat -------------------------------------------------------------

  async onChatMessage(_onFinish: unknown, options?: OnChatMessageOptions) {
    if (!options?.continuation && !this.store.spendTurn(DAILY_TURNS)) {
      return this.say("This workspace has used its model budget for today. The check box and the hostname panel still work.");
    }
    const asked = userText(this.messages.findLast((m) => m.role === "user") ?? { id: "", role: "user", parts: [] });
    const ai = createAI({ binding: this.env.AI });
    const result = streamText({
      model: ai(this.env.MODEL),
      system: systemPrompt(this.state),
      messages: pruneMessages({
        messages: await convertToModelMessages(clip(this.messages.slice(-16))),
        toolCalls: "before-last-3-messages"
      }),
      tools: buildTools(this),
      prepareStep: ({ steps }) => ({ activeTools: toolsForStep(steps.map((s) => s.toolCalls.map((t) => t.toolName)), asked) }),
      temperature: 0.1,
      maxOutputTokens: 700,
      stopWhen: stepCountIs(5),
      maxRetries: 1,
      abortSignal: options?.abortSignal
    });
    return result.toUIMessageStreamResponse({
      onError: (e) => {
        console.error("model_error", e instanceof Error ? e.message : String(e));
        return "The language model is unavailable. The check box and the hostname panel work without it.";
      }
    });
  }

  private say(text: string): Response {
    return createUIMessageStreamResponse({
      stream: createUIMessageStream({
        execute: ({ writer }) => {
          writer.write({ type: "text-start", id: "t" });
          writer.write({ type: "text-delta", id: "t", delta: text });
          writer.write({ type: "text-end", id: "t" });
        }
      })
    });
  }

  remember(note: string) {
    const text = note.replace(/\s+/g, " ").trim().slice(0, 200);
    if (/(api[_ -]?key|token|password|secret)\s*[:=]/i.test(text)) return { error: "That looks like a credential, so it was not saved." };
    this.store.addNote(text);
    this.sync();
    return { saved: text };
  }

  // ---- operations shared by tools and the panel ---------------------------

  @callable()
  async runDiagnosis(input: string, target?: string): Promise<Report> {
    const hostname = normalizeHostname(input);
    const row = this.store.get(hostname);
    const custom = target ? normalizeHostname(target) : undefined;
    const report = await diagnose(this.resolver, hostname, this.config(row, custom));
    if (row && (!custom || custom === this.state.target)) {
      this.store.patch(hostname, { report });
      this.sync();
    }
    return report;
  }

  @callable()
  async startOnboarding(input: string, method?: DcvMethod): Promise<HostnameRow> {
    const hostname = normalizeHostname(input);
    const target = this.config(null).target;
    if (hostname === target) throw new HostnameError("That is the provider's own target.");
    if (!this.live && !isSimulated(hostname))
      throw new HostnameError("Sandbox mode only onboards .test names. Real domains can still be diagnosed.");
    if (!this.store.get(hostname) && this.store.list().length >= MAX_HOSTNAMES)
      throw new HostnameError(`This workspace is limited to ${MAX_HOSTNAMES} hostnames.`);
    if (method !== undefined && !["http", "txt", "delegated"].includes(method)) throw new HostnameError("Unknown validation method.");
    const chosen: DcvMethod = method ?? (isWildcard(hostname) ? "delegated" : "http");
    if (chosen === "http" && isWildcard(hostname)) throw new HostnameError("Wildcards need TXT or delegated validation.");

    const id = crypto.randomUUID();
    this.store.apply(hostname, "start", `${id}:start`, {
      patch: {
        method: chosen,
        ca: this.state.ca,
        workflowId: id,
        attempt: 0,
        error: null,
        report: null,
        ownershipToken: null,
        dcvTokens: [],
        delegationTarget: null
      }
    });
    this.sync();
    try {
      await this.runWorkflow("ONBOARDING", { hostname }, { id, metadata: { hostname } });
    } catch (e) {
      // Nothing will ever pick the request up, so do not leave it pending.
      this.store.apply(hostname, "cancel", `${id}:start-failed`, { patch: { error: "Could not start the workflow" } });
      this.sync();
      throw e;
    }
    return this.store.get(hostname)!;
  }

  @callable()
  async decide(input: string, approved: boolean, force = false): Promise<void> {
    const row = this.mustGet(input);
    if (row.status !== "awaiting_approval" && row.status !== "removal_requested")
      throw new Error(`${row.hostname} is not waiting for a decision.`);
    if (!row.workflowId) throw new Error(`${row.hostname} has no workflow.`);
    if (approved) await this.approveWorkflow(row.workflowId, { metadata: { force } });
    else await this.rejectWorkflow(row.workflowId, { reason: "Rejected in the panel" });
  }

  @callable()
  async cancel(input: string): Promise<void> {
    const row = this.mustGet(input);
    const waiting = row.status === "awaiting_approval";
    const after = this.store.apply(row.hostname, "cancel", `${row.workflowId}:cancel`);
    this.sync();
    if (waiting && row.workflowId) await this.rejectWorkflow(row.workflowId, { reason: "Cancelled" });
    if (after.providerId) {
      await this.provider().remove(after.providerId);
      this.store.patch(row.hostname, { providerId: null });
      this.sync();
    }
  }

  @callable()
  async recheck(input: string): Promise<void> {
    const row = this.mustGet(input);
    if (row.status === "validating" && row.workflowId) await this.checkValidation(row.hostname, row.workflowId, row.attempt, false);
    else if (isServing(row.status)) await this.checkHealth(row);
    else await this.runDiagnosis(row.hostname);
  }

  @callable()
  async requestRemoval(input: string): Promise<HostnameRow> {
    const row = this.mustGet(input);
    const id = crypto.randomUUID();
    this.store.apply(row.hostname, "request_removal", `${id}:request`, { patch: { workflowId: id, error: null } });
    this.sync();
    try {
      await this.runWorkflow("REMOVAL", { hostname: row.hostname }, { id, metadata: { hostname: row.hostname } });
    } catch (e) {
      this.store.apply(row.hostname, "reject_removal", `${id}:start-failed`, { patch: { error: "Could not start the workflow" } });
      this.sync();
      throw e;
    }
    return this.store.get(row.hostname)!;
  }

  @callable()
  async applyCustomerFix(input: string): Promise<Report> {
    const row = this.mustGet(input);
    if (!isSimulated(row.hostname)) throw new Error("Only simulated domains can be changed from here.");
    const before = await diagnose(this.resolver, row.hostname, this.config(row));
    this.store.setRecords(applyFixes(this.store.records(), row.hostname, this.config(row).target, before.findings));
    this.store.log(row.hostname, "customer_fix", crypto.randomUUID(), null, null, before.findings.map((f) => f.code).join(", "));
    await this.recheck(row.hostname);
    return (await diagnose(this.resolver, row.hostname, this.config(this.store.get(row.hostname))));
  }

  /** Simulated customer points their domain away, as they would when churning. */
  @callable()
  async moveCustomerAway(input: string): Promise<void> {
    const row = this.mustGet(input);
    if (!isSimulated(row.hostname)) throw new Error("Only simulated domains can be changed from here.");
    const kept = this.store
      .records()
      .filter((r) => !(r.name === row.hostname && ["A", "AAAA", "CNAME"].includes(r.type)) && r.name !== `_cf-custom-hostname.${baseName(row.hostname)}`);
    this.store.setRecords([...kept, { name: row.hostname, type: "A", data: "198.51.100.7" }]);
    this.store.log(row.hostname, "customer_moved", crypto.randomUUID(), null, null, "Customer changed DNS");
    await this.recheck(row.hostname);
  }

  @callable()
  async setAuthority(ca: CertificateAuthority): Promise<void> {
    if (!["google", "lets_encrypt", "ssl_com"].includes(ca)) throw new Error("Unknown certificate authority.");
    this.setState({ ...this.state, ca });
  }

  @callable()
  async forget(noteId: number): Promise<void> {
    this.store.removeNote(noteId);
    this.sync();
  }

  history(input: string) {
    return this.store
      .activity(15, this.mustGet(input).hostname)
      .map((a) => ({ at: new Date(a.at).toISOString(), event: a.event, from: a.from, to: a.to, detail: a.detail }));
  }

  private mustGet(input: string): HostnameRow {
    const hostname = normalizeHostname(input);
    const row = this.store.get(hostname);
    if (!row) throw new Error(`${hostname} is not in this workspace.`);
    return row;
  }

  // ---- steps called by the workflows ----------------------------------------
  // Each one tolerates being run twice and refuses to act for a replaced workflow.

  async preflight(hostname: string, workflowId: string): Promise<Report["verdict"] | "stale"> {
    const row = this.owned(hostname, workflowId);
    if (!row) return "stale";
    const report = await diagnose(this.resolver, hostname, this.config(row));
    if (!this.owned(hostname, workflowId)) return "stale";
    this.store.patch(hostname, { report });
    this.sync();
    return report.verdict;
  }

  async finishWithoutApproval(hostname: string, workflowId: string, reason: string): Promise<void> {
    if (this.owned(hostname, workflowId)?.status === "awaiting_approval") {
      this.store.apply(hostname, "reject", `${workflowId}:reject`, { fence: workflowId, detail: reason });
    }
    this.sync();
  }

  /** False means a cancel won the race, so the workflow must not go on. */
  async beginProvisioning(hostname: string, workflowId: string): Promise<boolean> {
    const row = this.owned(hostname, workflowId);
    if (!row || (row.status !== "awaiting_approval" && row.status !== "provisioning")) return false;
    this.store.apply(hostname, "approve", `${workflowId}:approve`, { fence: workflowId });
    this.sync();
    return true;
  }

  async provision(hostname: string, workflowId: string): Promise<void> {
    const row = this.owned(hostname, workflowId);
    if (!row) throw new StaleWorkflowError(`${hostname} is owned by another workflow`);
    if (row.status !== "provisioning") return;
    const created = await this.provider().create({ hostname, method: row.method, ca: row.ca });
    this.store.apply(hostname, "provisioned", `${workflowId}:provisioned`, {
      fence: workflowId,
      patch: {
        providerId: created.id,
        ownershipToken: created.ownershipToken ?? null,
        dcvTokens: created.dcvTokens,
        delegationTarget: created.delegationTarget ?? null
      }
    });
    this.sync();
  }

  async provisionFailed(hostname: string, workflowId: string, error: string): Promise<void> {
    if (this.owned(hostname, workflowId)?.status === "provisioning")
      this.store.apply(hostname, "provision_failed", `${workflowId}:provision_failed`, { fence: workflowId, patch: { error } });
    this.sync();
  }

  async checkValidation(hostname: string, workflowId: string, attempt: number, scheduled = true): Promise<CheckResult> {
    const row = this.owned(hostname, workflowId);
    if (!row || row.status !== "validating" || !row.providerId) return { state: "done" };

    const remote = await this.provider().get(row.providerId);
    const tokens = remote && {
      ownershipToken: remote.ownershipToken ?? row.ownershipToken,
      dcvTokens: remote.dcvTokens,
      delegationTarget: remote.delegationTarget ?? row.delegationTarget
    };
    const report = await diagnose(this.resolver, hostname, this.config({ ...row, ...tokens }));

    // Both calls above yield, so the row may have changed underneath us.
    if (this.owned(hostname, workflowId)?.status !== "validating") return { state: "done" };
    this.store.patch(hostname, {
      report,
      ...tokens,
      ...(scheduled ? { attempt: attempt + 1 } : {}),
      error: remote ? (remote.errors[0] ?? null) : "The hostname no longer exists at the provider."
    });
    if (remote?.status === "active" && remote.sslStatus === "active") {
      this.store.apply(hostname, "validated", `${workflowId}:validated`, { fence: workflowId, patch: { error: null } });
      await this.ensureSweep();
      this.sync();
      return { state: "done" };
    }
    if (!remote || remote.status === "blocked" || remote.status === "deleted" || attempt + 1 >= MAX_ATTEMPTS) {
      if (!scheduled) {
        this.sync();
        return { state: "wait", seconds: 60 };
      }
      this.store.apply(hostname, "timeout", `${workflowId}:timeout`, { fence: workflowId });
      this.sync();
      return { state: "exhausted" };
    }
    this.sync();
    const speed = this.live ? 1 : Math.max(1, Number(this.env.SANDBOX_SPEED) || 1);
    return { state: "wait", seconds: Math.max(2, Math.ceil(validationDelaySeconds(attempt) / speed)) };
  }

  async finishRemovalRejected(hostname: string, workflowId: string): Promise<void> {
    if (this.owned(hostname, workflowId)?.status === "removal_requested")
      this.store.apply(hostname, "reject_removal", `${workflowId}:reject`, { fence: workflowId });
    const row = this.store.get(hostname);
    if (row?.status === "drifted") await this.checkHealth(row);
    this.sync();
  }

  /**
   * Deleting a hostname whose DNS still points here leaves a dangling CNAME that
   * somebody else could claim, so this refuses unless the operator forces it.
   */
  async beginDraining(hostname: string, workflowId: string, force: boolean): Promise<{ ok: boolean; graceSeconds: number }> {
    const row = this.owned(hostname, workflowId);
    if (!row) return { ok: false, graceSeconds: 0 };
    if (row.status === "draining") return { ok: true, graceSeconds: this.grace() };
    if (row.status !== "removal_requested") return { ok: false, graceSeconds: 0 };
    const report = await diagnose(this.resolver, hostname, this.config(row));
    if (this.owned(hostname, workflowId)?.status !== "removal_requested") return { ok: false, graceSeconds: 0 };
    if (!force && this.unsafeToRemove(report)) {
      const error = this.unsafeToRemove(report)!;
      this.store.apply(hostname, "reject_removal", `${workflowId}:unsafe`, { fence: workflowId, patch: { report }, detail: error });
      await this.checkHealth(this.store.get(hostname)!);
      // After the health check, which clears the previous error on recovery.
      this.store.patch(hostname, { error });
      this.sync();
      return { ok: false, graceSeconds: 0 };
    }
    this.store.apply(hostname, "approve_removal", `${workflowId}:drain`, {
      fence: workflowId,
      patch: { report },
      detail: force ? "Forced while DNS may still point here" : undefined
    });
    this.sync();
    return { ok: true, graceSeconds: this.grace() };
  }

  private grace(): number {
    const configured = Number(this.env.REMOVAL_GRACE_SECONDS) || 86400;
    return this.live ? configured : 10;
  }

  /** Unknown counts as unsafe: a failed lookup must not authorize a delete. */
  private unsafeToRemove(report: Report): string | null {
    if (report.routed) return "Not removed: its DNS still points here. Ask the customer to remove the record first.";
    if (report.findings.some((f) => ["lookup_failed", "servfail", "dnssec_bogus"].includes(f.code)))
      return "Not removed: its DNS could not be checked, so it may still point here.";
    return null;
  }

  async finishRemoval(hostname: string, workflowId: string, force: boolean): Promise<void> {
    const row = this.owned(hostname, workflowId);
    if (!row || row.status !== "draining") return;
    if (!force) {
      const report = await diagnose(this.resolver, hostname, this.config(row));
      if (this.owned(hostname, workflowId)?.status !== "draining") return;
      const unsafe = this.unsafeToRemove(report);
      if (unsafe) {
        this.store.apply(hostname, "abort_removal", `${workflowId}:abort`, { fence: workflowId, patch: { report, error: unsafe }, detail: unsafe });
        await this.ensureSweep();
        this.sync();
        return;
      }
    }
    if (row.providerId) await this.provider().remove(row.providerId);
    this.store.apply(hostname, "removed", `${workflowId}:removed`, {
      fence: workflowId,
      patch: { providerId: null, ownershipToken: null, dcvTokens: [], delegationTarget: null, error: null }
    });
    this.sync();
  }

  private owned(hostname: string, workflowId: string): HostnameRow | null {
    const row = this.store.get(hostname);
    return row && row.workflowId === workflowId ? row : null;
  }

  // ---- monitoring -----------------------------------------------------------

  private async ensureSweep() {
    await this.scheduleEvery(SWEEP_SECONDS, "sweep");
  }

  async sweep() {
    const serving = this.store.list().filter((h) => isServing(h.status));
    if (serving.length === 0) {
      for (const s of await this.listSchedules()) if (s.callback === "sweep") await this.cancelSchedule(s.id);
      return;
    }
    for (const row of serving) {
      try {
        await this.checkHealth(row);
      } catch (e) {
        console.error("sweep_failed", row.hostname, e instanceof Error ? e.message : String(e));
      }
    }
  }

  private async checkHealth(row: HostnameRow) {
    const [report, remote] = await Promise.all([
      diagnose(this.resolver, row.hostname, this.config(row)),
      row.providerId ? this.provider().get(row.providerId) : null
    ]);
    const now = this.store.get(row.hostname);
    if (!now || now.version !== row.version || !isServing(now.status)) return;
    this.store.patch(row.hostname, { report });
    // Our resolver being unreachable says nothing about the customer's DNS.
    const inconclusive = report.findings.some((f) => f.code === "lookup_failed");
    const healthy = remote?.status === "active" && remote.sslStatus === "active" && report.verdict !== "blocked";
    if (!inconclusive && healthy && now.status === "drifted")
      this.store.apply(row.hostname, "recover", crypto.randomUUID(), { patch: { error: null } });
    if (!inconclusive && !healthy && now.status === "active") {
      const why = report.findings.find((f) => f.severity === "blocker")?.title;
      this.store.apply(row.hostname, "drift", crypto.randomUUID(), { detail: why });
    }
    this.sync();
  }
}
