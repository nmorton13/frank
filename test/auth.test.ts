import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { devOwner, localMcpNoAuth, resolveCaller, signInConfigured } from "../src/auth";

const TEAM = "https://example.cloudflareaccess.com";
const AUD = "aud-tag";
const access = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: "owner@example.com", ACCESS_SERVICE_TOKENS: "backup.access" } as any;
let sign: (claims: Record<string, unknown>, opts?: { aud?: string; iss?: string }) => Promise<string>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", async (url: string | URL) =>
    String(url) === `${TEAM}/cdn-cgi/access/certs` ? new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } }) : new Response("no", { status: 404 }));
  sign = (claims, o = {}) => new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(o.iss ?? TEAM).setAudience(o.aud ?? AUD).setIssuedAt().setExpirationTime("5m").sign(privateKey);
});
afterAll(() => { vi.unstubAllGlobals(); });

const req = (url = "https://memory.example.com/api/settings", headers: Record<string, string> = {}) => new Request(url, { headers });
const withJwt = async (claims: Record<string, unknown>, o?: { aud?: string; iss?: string }) =>
  req(undefined, { "cf-access-jwt-assertion": await sign(claims, o) });

describe("resolveCaller (Access only, no vault token)", () => {
  it("accepts an allowed person as owner", async () => {
    expect(await resolveCaller(await withJwt({ email: "Owner@Example.com" }), access)).toEqual({ kind: "owner", name: "owner@example.com" });
  });
  it("accepts an allowed service token as a script, never as owner", async () => {
    expect(await resolveCaller(await withJwt({ common_name: "backup.access" }), access)).toEqual({ kind: "script", name: "service token backup.access" });
  });
  it("refuses other people, other service tokens and JWTs for another application", async () => {
    expect(await resolveCaller(await withJwt({ email: "someone@example.com" }), access)).toBeNull();
    expect(await resolveCaller(await withJwt({ common_name: "other.access" }), access)).toBeNull();
    expect(await resolveCaller(await withJwt({ email: "owner@example.com" }, { aud: "other-app" }), access)).toBeNull();
    expect(await resolveCaller(await withJwt({ email: "owner@example.com" }, { iss: "https://evil.cloudflareaccess.com" }), access)).toBeNull();
  });
  it("gives a bearer token no access at all", async () => {
    const env = { ...access, VAULT_TOKEN: "old-secret" };
    expect(await resolveCaller(req(undefined, { authorization: "Bearer old-secret" }), env)).toBeNull();
  });
});

describe("sign-in configuration", () => {
  it("refuses to serve owner routes without Access, except local dev", () => {
    expect(signInConfigured(req(), {} as any)).toBe(false);
    expect(signInConfigured(req(), access)).toBe(true);
    expect(signInConfigured(req("http://localhost:8787/"), { DEV_OWNER_EMAIL: "dev@example.com" } as any)).toBe(true);
  });
  it("honors DEV_OWNER_EMAIL only on localhost with a local (or unset) PUBLIC_URL", async () => {
    const dev = { DEV_OWNER_EMAIL: "dev@example.com" } as any;
    expect(devOwner(req("http://localhost:8787/"), dev)).toBe("dev@example.com");
    expect(devOwner(req("http://127.0.0.1:8787/"), dev)).toBe("dev@example.com");
    expect(devOwner(req("https://memory.example.com/"), dev)).toBeNull();
    expect(devOwner(req("http://localhost:8787/"), { ...dev, PUBLIC_URL: "https://memory.example.com" })).toBeNull();
    expect(devOwner(req("http://localhost:8787/"), { ...dev, PUBLIC_URL: "not-a-valid-url" })).toBeNull();
    expect(await resolveCaller(req("http://localhost:8787/"), dev)).toEqual({ kind: "owner", name: "dev@example.com" });
    expect(await resolveCaller(req("https://memory.example.com/"), dev)).toBeNull();
  });

  it("M5: disables dev auth whenever Access is configured and requires ALLOW_DEV_AUTH=1 for DEV_ALLOWED_HOSTS / LOCAL_MCP_NO_AUTH", async () => {
    // Even if DEV_OWNER_EMAIL and DEV_ALLOWED_HOSTS were misconfigured in production alongside Access, devOwner returns null
    const prodWithLeak = {
      ...access,
      DEV_OWNER_EMAIL: "dev@example.com",
      DEV_ALLOWED_HOSTS: "memory.example.com",
      ALLOW_DEV_AUTH: "1",
      LOCAL_MCP_NO_AUTH: "1",
      PUBLIC_URL: "https://memory.example.com",
    };
    expect(devOwner(req("https://memory.example.com/"), prodWithLeak)).toBeNull();
    expect(devOwner(req("http://localhost:8787/"), prodWithLeak)).toBeNull();
    expect(localMcpNoAuth(req("http://localhost:8787/mcp"), prodWithLeak)).toBe(false);

    // Without ALLOW_DEV_AUTH=1, DEV_ALLOWED_HOSTS and LOCAL_MCP_NO_AUTH are off
    const localNoFlag = {
      DEV_OWNER_EMAIL: "dev@example.com",
      DEV_ALLOWED_HOSTS: "mac.tail1234.ts.net",
      LOCAL_MCP_NO_AUTH: "1",
    } as any;
    expect(devOwner(req("https://mac.tail1234.ts.net/"), localNoFlag)).toBeNull();
    expect(localMcpNoAuth(req("http://localhost:8787/mcp"), localNoFlag)).toBe(false);

    // With ALLOW_DEV_AUTH=1 (and no Access), intentional local/Tailscale workflows still work
    const localOptIn = { ...localNoFlag, ALLOW_DEV_AUTH: "1" };
    expect(devOwner(req("https://mac.tail1234.ts.net/"), localOptIn)).toBe("dev@example.com");
    expect(localMcpNoAuth(req("http://localhost:8787/mcp"), localOptIn)).toBe(true);
  });

  it("Access JWTs: rejects non-HTTPS team domain and tokens missing exp or iat", async () => {
    const httpEnv = { ...access, ACCESS_TEAM_DOMAIN: "http://example.cloudflareaccess.com" };
    expect(await resolveCaller(await withJwt({ email: "owner@example.com" }), httpEnv)).toBeNull();

    // Token without exp/iat is rejected
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k2", alg: "RS256", use: "sig" };
    const noExpToken = await new SignJWT({ email: "owner@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "k2" })
      .setIssuer("https://noexp.cloudflareaccess.com")
      .setAudience(AUD)
      .sign(privateKey);
    const origFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL) =>
      String(url) === "https://noexp.cloudflareaccess.com/cdn-cgi/access/certs"
        ? new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } })
        : origFetch(url));
    try {
      const noExpEnv = { ...access, ACCESS_TEAM_DOMAIN: "https://noexp.cloudflareaccess.com" };
      expect(await resolveCaller(req(undefined, { "cf-access-jwt-assertion": noExpToken }), noExpEnv)).toBeNull();
    } finally {
      vi.stubGlobal("fetch", origFetch);
    }
  });
});
