import { describe, expect, it } from "vitest";
import { createWorker } from "./support/worker-harness";

const listedGrants = async (w: ReturnType<typeof createWorker>) => ((await (await w.api("/oauth/grants")).json()) as { grant_id: string }[]).map((g) => g.grant_id);
const revoke = (w: ReturnType<typeof createWorker>, grantId: string) => w.api(`/oauth/grants/${grantId}`, "DELETE");

describe("OAuth through the real Worker", () => {
  it("connects an app and serves MCP; there is no static-token fallback", async () => {
    const w = createWorker();
    const app = await w.connect("Test App");
    expect(await w.mcp(app.access)).toBe(200);
    expect(await w.mcp("some-static-token")).toBe(401);
  });
});

describe("revoking an app (review #1)", () => {
  it("cuts off the app at once, even while KV still holds its grant and tokens", async () => {
    const w = createWorker();
    const app = await w.connect("Test App");
    const snapshot = new Map(w.kv.data);
    expect((await revoke(w, app.grantId)).status).toBe(200);
    // Simulate KV propagation lag: another location still serves the old grant and tokens.
    for (const [k, v] of snapshot) if (k.startsWith("grant:") || k.startsWith("token:")) w.kv.data.set(k, v);

    expect(await w.mcp(app.access)).toBe(401);
    const r = await w.refresh(app);
    expect(r).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await listedGrants(w)).toEqual([]);
  });

  it("a refresh that read the grant before the revoke can't bring the app back", async () => {
    const w = createWorker();
    const app = await w.connect("Test App");
    const paused = w.kv.pauseNext("get", "grant:");
    const refreshing = w.refresh(app);
    await paused.reached;
    await revoke(w, app.grantId);
    paused.release();
    expect(await refreshing).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect(await listedGrants(w)).toEqual([]);
  });

  it("a refresh that writes its new token after the revoke gets a token that /mcp refuses (the reviewed race)", async () => {
    const w = createWorker();
    const app = await w.connect("Test App");
    const paused = w.kv.pauseNext("put", "token:");
    const refreshing = w.refresh(app);
    await paused.reached; // the refresh is past its checks and about to store the new tokens
    await revoke(w, app.grantId);
    paused.release();

    const r = await refreshing;
    expect(r.status).toBe(200); // the library still hands out a token...
    expect(await w.mcp(r.body.access_token)).toBe(401); // ...but it can't be used
    expect(await listedGrants(w)).toEqual([]); // and the resurrected grant is hidden and revoked again
    expect([...w.kv.data.keys()].some((k) => k.startsWith(`grant:`) && k.includes(app.grantId))).toBe(false);
  });

  it("deleting a client revokes every grant it holds", async () => {
    const w = createWorker();
    const app = await w.connect("Test App");
    const other = await w.connect("Other App");
    expect((await w.api(`/oauth/clients/${encodeURIComponent(app.client_id)}`, "DELETE")).status).toBe(200);
    expect(await w.mcp(app.access)).toBe(401);
    expect(await w.mcp(other.access)).toBe(200);
  });
});

describe("OAuth attribution (review #16)", () => {
  it("takes the app's identity from the approved consent, not from the POST's query", async () => {
    const w = createWorker();
    const a = await w.register("App A");
    const b = await w.register("App B");
    const qa = await w.authQuery(a.client_id);
    const qb = await w.authQuery(b.client_id);
    // You approve App A's consent page, but the form is posted with App B's query string.
    const code = await w.approve(await w.openConsent(qa.q), qb.q);
    const t = await w.token({ grant_type: "authorization_code", code, client_id: a.client_id, redirect_uri: "http://localhost:9999/callback", code_verifier: qa.verifier, resource: "http://localhost:8787/mcp" });
    expect(t.status).toBe(200);

    const audit = w.h.db.prepare(`SELECT actor, details FROM audit WHERE action = 'oauth_grant'`).get() as any;
    expect(audit.actor).toBe("oauth:App A");
    expect(JSON.parse(audit.details).client_id).toBe(a.client_id);

    // Writes over this token are attributed to App A.
    const r = await w.call("/mcp", { method: "POST", headers: { authorization: `Bearer ${t.body.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "remember", arguments: { content: "Sam likes figs", source: "test" } } }) });
    expect(r.status).toBe(200);
    await r.text();
    expect(w.h.db.prepare(`SELECT source FROM memories`).get()).toEqual({ source: "test (via App A)" });
  });
});

describe("newer default guide notice", () => {
  const guideText = async (w: ReturnType<typeof createWorker>, access: string) => {
    const r = await w.call("/mcp", { method: "POST", headers: { authorization: `Bearer ${access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_operating_guide", arguments: {} } }) });
    return r.text();
  };

  it("get_operating_guide and the dashboard mention a newer default until the owner saves", async () => {
    const w = createWorker();
    const app = await w.connect("Test App");
    expect(await guideText(w, app.access)).not.toContain("Newer default guide available");
    expect(await (await w.api("/guide")).json()).toMatchObject({ newer_default: false });

    w.h.db.prepare(`UPDATE operating_guide SET content = ?`).run("# Older default guide");
    expect(await guideText(w, app.access)).toContain("Newer default guide available: mention it to Sam once this session");
    expect(await (await w.api("/guide")).json()).toMatchObject({ newer_default: true });

    expect((await w.api("/guide", "PUT", { content: "# Sam's guide" })).status).toBe(200);
    expect(await guideText(w, app.access)).not.toContain("Newer default guide available");
  });
});

describe("MCP resources, get_history tool, and new dashboard APIs", () => {
  const mcpRpc = async (w: ReturnType<typeof createWorker>, access: string, method: string, params: Record<string, unknown> = {}) => {
    const r = await w.call("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await r.text();
    const jsonLine = text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? text;
    return { status: r.status, body: JSON.parse(jsonLine) };
  };

  it("exposes memory://guide and memory://areas resources and get_history tool", async () => {
    const w = createWorker();
    const app = await w.connect("Test App");

    const listed = await mcpRpc(w, app.access, "resources/list");
    expect(listed.status).toBe(200);
    expect(listed.body.result.resources.map((r: { uri: string }) => r.uri)).toEqual(expect.arrayContaining(["memory://guide", "memory://areas"]));

    const guideRes = await mcpRpc(w, app.access, "resources/read", { uri: "memory://guide" });
    expect(guideRes.body.result.contents[0].text).toContain("Operating Guide v1");

    const areasRes = await mcpRpc(w, app.access, "resources/read", { uri: "memory://areas" });
    expect(JSON.parse(areasRes.body.result.contents[0].text)).toEqual([]);

    // Create a replacement chain and inspect via get_history tool + /api/memories/:id/history.
    await w.api("/settings", "PUT", { approval_mode: "auto" });
    const a = await (await w.api("/memories", "POST", { content: "Sam uses Node 20.", type: "fact" })).json() as { id: string };
    const b = await (await w.api("/memories", "POST", { content: "Sam uses Node 22.", type: "fact", supersedes: a.id })).json() as { id: string };

    const histTool = await mcpRpc(w, app.access, "tools/call", { name: "get_history", arguments: { id: b.id } });
    const parsed = JSON.parse(histTool.body.result.content[0].text) as { ok: boolean; chain: { id: string }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.chain.map((m) => m.id)).toEqual([a.id, b.id]);

    const histApi = await (await w.api(`/memories/${b.id}/history`)).json() as { chain: { id: string }[] };
    expect(histApi.chain.map((m) => m.id)).toEqual([a.id, b.id]);

    // Guide version endpoint works.
    const gv = await (await w.api("/guide/versions/1")).json();
    expect(gv).toMatchObject({ ok: true, version: 1 });

    // Authenticated /api/health reports counts, queues, and strict=1 status.
    const h1 = await w.api("/health");
    expect(h1.status).toBe(200);
    expect(h1.headers.get("cache-control")).toBe("no-store");
    expect(await h1.json()).toMatchObject({ ok: true, conflicts: 0, stale_projects: 0, index: { failing: 0 } });
    expect((await w.api("/backup")).headers.get("cache-control")).toBe("no-store");
    expect((await w.api("/export?format=md")).headers.get("cache-control")).toBe("no-store");

    // Simulate a failing index job: /api/health?strict=1 returns 503.
    w.h.db.prepare(`INSERT INTO jobs(kind, target_id, seq, reembed, attempts, next_at, last_error) VALUES ('index', 'mem_bad', 1, 0, 2, ?, 'boom')`).run(new Date().toISOString());
    const h2 = await w.api("/health?strict=1");
    expect(h2.status).toBe(503);
    expect(await h2.json()).toMatchObject({ ok: false, index: { failing: 1, last_error: "boom" } });
  });

  it("M6 & OAuth hardening: rejects missing Origin, bad PKCE challenge, concurrent consent reuse, and deleted client tombstones", async () => {
    const w = createWorker();
    const reg = await w.register("Hardened Client");

    // 1. Malformed PKCE code_challenge (too short) is rejected
    const badPkce = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: "http://localhost:9999/callback",
      code_challenge: "too-short",
      code_challenge_method: "S256",
    }).toString();
    const badPkceRes = await w.call(`/authorize?${badPkce}`);
    expect(badPkceRes.status).toBe(400);

    // 2. Missing Origin on /authorize POST is rejected (403)
    const auth = await w.authQuery(reg.client_id);
    const consent = await w.openConsent(auth.q);
    const noOrigin = await w.call(`/authorize?${auth.q}`, {
      method: "POST",
      headers: { cookie: consent.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: consent.handle, decision: "approve" }).toString(),
    });
    expect(noOrigin.status).toBe(403);

    // 3. Concurrent POSTs with the same consent handle: only ONE succeeds (atomic DO consumption)
    const postInit: RequestInit = {
      method: "POST",
      headers: { origin: "http://localhost:8787", cookie: consent.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle: consent.handle, decision: "approve" }).toString(),
    };
    const [p1, p2] = await Promise.all([w.call(`/authorize?${auth.q}`, postInit), w.call(`/authorize?${auth.q}`, postInit)]);
    const statuses = [p1.status, p2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([302, 400]);

    // 4. Client deletion tombstone blocks /mcp even if grant wasn't individually listed in revoked_grants
    const app = await w.connect("Deleted Client");
    await w.h.vault.recordRevokedClient(app.client_id);
    const blocked = await w.call("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${app.access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(blocked.status).toBe(401);
  });

  it("Dashboard XSS & CSP hardening: validates backup source_url schemes, strips inline handlers, and enforces nonce CSP", async () => {
    const w = createWorker();
    const uiRes = await w.call("/");
    expect(uiRes.status).toBe(200);
    const csp = uiRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'nonce-[0-9a-f]+'/);
    expect(csp).not.toContain("script-src 'unsafe-inline'");

    const body = await uiRes.text();
    const nonce = csp.match(/script-src 'nonce-([0-9a-f]+)'/)![1];
    expect(body).toContain(`<script nonce="${nonce}">`);
    expect(body).not.toMatch(/\son(click|change|submit|input|keydown|keyup)=/i);
    expect(body).toContain("safeHttpUrl");

    // Backup restore rejects javascript: source_url on skills
    const backup = await w.h.vault.backup();
    const badBackup = {
      ...backup,
      skills: [
        {
          id: "skl_xss1",
          slug: "xss-skill",
          name: "XSS Skill",
          description: "Bad URL test",
          content: "Body",
          status: "active",
          enabled: 1,
          source_url: "javascript:alert(1)",
          source: "ui",
          reason: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    };
    const restoreRes = await w.h.vault.restore(badBackup, { replace: true }, "ui");
    expect(restoreRes.ok).toBe(false);
  });
});
