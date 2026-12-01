import { routeAgentRequest } from "agents";
import { isLive, verifyAccess } from "./access";

export { HostnameAgent } from "./agent/agent";
export { OnboardingWorkflow, RemovalWorkflow } from "./workflows";

// In sandbox mode the workspace id is the only credential, so it must be unguessable.
const WORKSPACE = /^\/agents\/hostname-agent\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\/get-messages)?$/;

async function guard(request: Request, env: Env): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!WORKSPACE.test(url.pathname)) return new Response("Unknown workspace", { status: 404 });
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) return new Response("Cross-origin requests are not allowed", { status: 403 });
  if (isLive(env) && !(await verifyAccess(request, env))) return new Response("Sign in through Cloudflare Access", { status: 401 });
  const key = request.headers.get("cf-connecting-ip") ?? "local";
  const { success } = await env.CONNECT_LIMIT.limit({ key });
  if (!success) return new Response("Too many connections", { status: 429 });
  return undefined;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, mode: isLive(env) ? "live" : "sandbox", model: env.MODEL });
    }
    const routed = await routeAgentRequest(request, env, {
      onBeforeConnect: (req) => guard(req, env),
      onBeforeRequest: (req) => guard(req, env)
    });
    return routed ?? new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
