import { createRemoteJWKSet, jwtVerify } from "jose";

const LIVE_KEYS = ["CF_ZONE_ID", "CF_API_TOKEN", "CF_ZONE_NAME", "CF_SAAS_TARGET", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"] as const;

/** Live mode can change a real zone, so it requires Access to be configured too. */
export function isLive(env: Env): boolean {
  return LIVE_KEYS.every((k) => Boolean(env[k]));
}

let jwks: { domain: string; keys: ReturnType<typeof createRemoteJWKSet> } | null = null;

export async function verifyAccess(request: Request, env: Env): Promise<boolean> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  const domain = env.ACCESS_TEAM_DOMAIN!.replace(/\/$/, "");
  if (jwks?.domain !== domain) jwks = { domain, keys: createRemoteJWKSet(new URL(`${domain}/cdn-cgi/access/certs`)) };
  try {
    await jwtVerify(token, jwks.keys, { issuer: domain, audience: env.ACCESS_AUD });
    return true;
  } catch {
    return false;
  }
}
