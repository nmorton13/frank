// Who is calling the owner routes (UI, /api/*, /authorize). Cloudflare Access is the only way in:
//  - a person Access signed in with an allowed email -> owner
//  - a script presenting an allowed Access service token -> script (can call /api/*, can't approve apps)
//  - local development only: DEV_OWNER_EMAIL on a localhost request -> owner (Access can't front localhost)
// /mcp is separate: the OAuth provider authenticates it with per-app tokens.
import { accessConfigured, accessIdentity } from "./access";
import type { Env } from "./env";

export type Caller = { kind: "owner" | "script"; name: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const isTruthy = (v?: string) => {
  const s = v?.trim().toLowerCase();
  return s === "1" || s === "true";
};
function isLoopback(url: string): boolean {
  try {
    return LOCAL_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch { return false; }
}
function isAllowedDevHost(url: string, env?: Env): boolean {
  if (isLoopback(url)) return true;
  if (!isTruthy(env?.ALLOW_DEV_AUTH)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    const extra = env?.DEV_ALLOWED_HOSTS?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) ?? [];
    return extra.includes(host);
  } catch { return false; }
}

/**
 * DEV_OWNER_EMAIL, only when Cloudflare Access is NOT configured (so production always fails closed)
 * and the request is on loopback (or an explicitly opted-in ALLOW_DEV_AUTH=1 + DEV_ALLOWED_HOSTS host).
 */
export function devOwner(req: Request, env: Env): string | null {
  if (accessConfigured(env)) return null;
  const email = env.DEV_OWNER_EMAIL?.trim();
  if (!email || !isAllowedDevHost(req.url, env)) return null;
  if (env.PUBLIC_URL?.trim() && !isAllowedDevHost(env.PUBLIC_URL.trim(), env)) return null;
  return email;
}

/**
 * Local development only: allow local /mcp calls without OAuth only when BOTH ALLOW_DEV_AUTH=1 and
 * LOCAL_MCP_NO_AUTH=1 are explicitly set (and Access is not configured). Local agents use OAuth by default.
 */
export function localMcpNoAuth(req: Request, env: Env): boolean {
  return isTruthy(env.ALLOW_DEV_AUTH) && isTruthy(env.LOCAL_MCP_NO_AUTH) && !!devOwner(req, env);
}

/** True when some sign-in method is available for this request (otherwise the owner routes refuse to serve). */
export function signInConfigured(req: Request, env: Env): boolean {
  return accessConfigured(env) || !!devOwner(req, env);
}

export async function resolveCaller(req: Request, env: Env): Promise<Caller | null> {
  const id = await accessIdentity(req, env);
  if (id) return "email" in id ? { kind: "owner", name: id.email } : { kind: "script", name: `service token ${id.serviceToken}` };
  const dev = devOwner(req, env);
  return dev ? { kind: "owner", name: dev } : null;
}
