import { AgentWorkflow, type AgentWorkflowEvent, type AgentWorkflowStep, WorkflowRejectedError } from "agents/workflows";
import type { CheckResult, HostnameAgent } from "./agent/agent";
import { MAX_ATTEMPTS } from "./core/backoff";

interface Params {
  hostname: string;
}

const RETRY = { retries: { limit: 5, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" } as const;
const DECISION_WINDOW = "7 days";

/**
 * preflight -> human approval -> create at provider -> poll until valid.
 * The workflow owns timing and retries; the agent owns the data and decides
 * whether each step is still allowed to happen.
 */
export class OnboardingWorkflow extends AgentWorkflow<HostnameAgent, Params, object, Env> {
  async run(event: AgentWorkflowEvent<Params>, step: AgentWorkflowStep) {
    const { hostname } = event.payload;
    const id = event.instanceId;

    const verdict = await step.do("preflight", RETRY, async () => this.agent.preflight(hostname, id));
    if (verdict === "stale") return { outcome: "superseded" };

    try {
      await this.waitForApproval(step, { timeout: DECISION_WINDOW });
    } catch (e) {
      const reason = e instanceof WorkflowRejectedError ? (e.reason ?? "Rejected") : "No decision in time";
      await step.do("record rejection", RETRY, async () => this.agent.finishWithoutApproval(hostname, id, reason));
      return { outcome: "rejected" };
    }

    const go = await step.do("record approval", RETRY, async () => this.agent.beginProvisioning(hostname, id));
    if (!go) return { outcome: "cancelled" };

    try {
      await step.do("provision", RETRY, async () => this.agent.provision(hostname, id));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await step.do("record failure", RETRY, async () => this.agent.provisionFailed(hostname, id, message));
      return { outcome: "failed" };
    }

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let wait = 300;
      try {
        const result = await step.do(`check ${attempt}`, RETRY, async () => {
          // Copied because RPC results carry a disposer, which cannot be persisted.
          return { ...(await this.agent.checkValidation(hostname, id, attempt)) } as CheckResult;
        });
        if (result.state !== "wait") return { outcome: result.state };
        wait = result.seconds;
      } catch {
        // An outage at the provider should cost one attempt, not the onboarding.
      }
      await step.sleep(`backoff ${attempt}`, wait * 1000);
    }
    await step.do("final check", RETRY, async () => {
      await this.agent.checkValidation(hostname, id, MAX_ATTEMPTS);
    });
    return { outcome: "exhausted" };
  }
}

export class RemovalWorkflow extends AgentWorkflow<HostnameAgent, Params, object, Env> {
  async run(event: AgentWorkflowEvent<Params>, step: AgentWorkflowStep) {
    const { hostname } = event.payload;
    const id = event.instanceId;

    let force = false;
    try {
      const approval = await this.waitForApproval<{ force?: boolean }>(step, { timeout: DECISION_WINDOW });
      force = approval?.force === true;
    } catch {
      await step.do("record rejection", RETRY, async () => this.agent.finishRemovalRejected(hostname, id));
      return { outcome: "kept" };
    }

    const drain = await step.do("begin draining", RETRY, async () => {
      const { ok, graceSeconds } = await this.agent.beginDraining(hostname, id, force);
      return { ok, graceSeconds };
    });
    if (!drain.ok) return { outcome: "kept" };
    await step.sleep("grace period", drain.graceSeconds * 1000);
    await step.do("remove", RETRY, async () => this.agent.finishRemoval(hostname, id, force));
    return { outcome: "finished" };
  }
}
