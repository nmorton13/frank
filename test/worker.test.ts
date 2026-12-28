import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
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
    expect(body).toContain('data-tab="relay"');
    expect(body).toContain('id="tab-relay"');
    expect(body).toContain('id="b_relay"');
    expect(body).toContain("handoff-approve");
    expect(body).toContain("handoff-cancel");
    expect(body).toContain("handoff-release");
    expect(body).toContain("handoff-delete");
    expect(body).toContain('"relay"');
    expect(body.match(/<script/g)?.length).toBe(1);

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

describe("Slice B HTTP/MCP contracts: after/before validation, atomic settings, owner vs service-token provenance, and CLI", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const mcpCall = async (w: ReturnType<typeof createWorker>, access: string, name: string, args: Record<string, unknown>) => {
    const r = await w.call("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const text = await r.text();
    const jsonLine = text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? text;
    return { status: r.status, body: JSON.parse(jsonLine) };
  };

  it("validates after/before strictly on HTTP GET /api/recall and MCP recall tool", async () => {
    const w = createWorker();
    const app = await w.connect("Date App");
    const m = await (await w.api("/memories", "POST", {
      content: "Launched beta on 2026-10-15.",
      type: "fact",
      source_date: "2026-10-15",
    })).json() as { id: string };

    // Valid HTTP range succeeds
    const okHttp = await w.api("/recall?q=beta&after=2026-10-01&before=2026-10-31");
    expect(okHttp.status).toBe(200);
    expect(((await okHttp.json()) as { results: { id: string }[] }).results.map((r) => r.id)).toContain(m.id);

    // Table-driven invalid HTTP queries return 400
    for (const qs of [
      "q=beta&after=2026-10",
      "q=beta&after=2026-02-29",
      "q=beta&before=not-a-date",
      "q=beta&after=",
      "q=beta&after=2026-10-20&before=2026-10-10",
    ]) {
      const bad = await w.api(`/recall?${qs}`);
      expect(bad.status, qs).toBe(400);
    }

    // Valid MCP recall succeeds and returns slimMemory fields (provenance, seen >= 2, last_seen)
    await mcpCall(w, app.access, "remember", { content: "Launched beta on 2026-10-15.", type: "fact" });
    const okMcp = await mcpCall(w, app.access, "recall", { query: "beta", after: "2026-10-01", before: "2026-10-31" });
    const parsedOk = JSON.parse(okMcp.body.result.content[0].text);
    expect(parsedOk.results[0]).toMatchObject({ id: m.id, provenance: "explicit_user", seen: 2 });
    expect(parsedOk.results[0].last_seen).toBeTruthy();

    // Invalid MCP date filters are rejected (isError or ok: false)
    for (const badArgs of [
      { query: "beta", after: "2026-10" },
      { query: "beta", after: "2026-02-29" },
      { query: "beta", after: "2026-10-20", before: "2026-10-10" },
    ]) {
      const badMcp = await mcpCall(w, app.access, "recall", badArgs);
      const isErr = badMcp.body.result?.isError === true || Boolean(badMcp.body.error) ||
        JSON.parse(badMcp.body.result?.content?.[0]?.text || "{}").ok === false;
      expect(isErr, JSON.stringify(badArgs)).toBe(true);
    }
  });

  it("validates PUT /api/settings atomically so an invalid timezone does not partially apply other settings", async () => {
    const w = createWorker();
    const before = (await (await w.api("/settings")).json()) as any;
    expect(before.timezone).toBeNull();

    // Mixed invalid timezone + valid project_stale_days must fail 400 and leave BOTH unchanged
    const bad = await w.api("/settings", "PUT", { project_stale_days: 90, timezone: "Mars/Olympus" });
    expect(bad.status).toBe(400);
    const afterBad = (await (await w.api("/settings")).json()) as any;
    expect(afterBad.project_stale_days).toBe(before.project_stale_days);
    expect(afterBad.timezone).toBeNull();

    // Valid IANA timezone persists and can be cleared with empty string
    const ok = await w.api("/settings", "PUT", { project_stale_days: 60, timezone: "America/Chicago" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ project_stale_days: 60, timezone: "America/Chicago" });

    const cleared = await w.api("/settings", "PUT", { timezone: "" });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ timezone: null });
  });

  it("distinguishes owner UI vs service-token provenance and ignores spoofed identity fields in request bodies", async () => {
    const w = createWorker();
    // Owner UI write: explicit_user even if body attempts to spoof actor/isOwnerUi/sourceIdentity
    const ownerRes = await w.api("/memories", "POST", {
      content: "Sam tracks workouts in Strava.",
      type: "fact",
      actor: "spoofed_actor",
      isOwnerUi: false,
      sourceIdentity: "spoofed:id",
    });
    expect(ownerRes.status).toBe(200);
    const ownerMem = (await ownerRes.json()) as { id: string };
    expect((await w.h.vault.getMemory(ownerMem.id))?.provenance).toBe("explicit_user");
    expect(w.h.evidenceOf(ownerMem.id).keys.some((k) => k.includes("spoofed"))).toBe(false);

    // Service token ("script") calling /api/memories through Cloudflare Access keeps /api/* access
    // without falsely marking provenance as explicit_user
    const TEAM = "https://example.cloudflareaccess.com";
    const AUD = "aud-script-test";
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "ks1", alg: "RS256", use: "sig" };
    vi.stubGlobal("fetch", async (url: string | URL) =>
      String(url) === `${TEAM}/cdn-cgi/access/certs`
        ? new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } })
        : new Response("no", { status: 404 }));
    const jwt = await new SignJWT({ common_name: "cli.access" })
      .setProtectedHeader({ alg: "RS256", kid: "ks1" })
      .setIssuer(TEAM)
      .setAudience(AUD)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const scriptEnv = {
      ...w.env,
      DEV_OWNER_EMAIL: undefined,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ACCESS_ALLOWED_EMAILS: "owner@example.com",
      ACCESS_SERVICE_TOKENS: "cli.access",
    };
    const req = new Request("https://memory.example.com/api/memories", {
      method: "POST",
      headers: {
        "cf-access-jwt-assertion": jwt,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        content: "Automated script note from CI runner.",
        type: "note",
        isOwnerUi: true,
        sourceIdentity: "spoofed:script",
      }),
    });
    const scriptRes = await worker.fetch(req, scriptEnv, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(scriptRes.status).toBe(200);
    const scriptMem = (await scriptRes.json()) as { id: string };
    const saved = await w.h.vault.getMemory(scriptMem.id);
    // Without owner_requested, service token stays ambiguous (null) instead of falsely claiming explicit_user
    expect(saved?.provenance).toBeNull();
    expect(w.h.evidenceOf(scriptMem.id).keys.some((k) => k.includes("spoofed"))).toBe(false);

    // Prefix "Inferred:" (with or without space) records inferred provenance; string "false" for owner_requested is ignored
    const req2 = new Request("https://memory.example.com/api/memories", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" },
      body: JSON.stringify({ content: "Inferred:Automated script prefers dark logs.", type: "note" }),
    });
    const scriptRes2 = await worker.fetch(req2, scriptEnv, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(scriptRes2.status).toBe(200);
    const scriptMem2 = (await scriptRes2.json()) as { id: string };
    expect((await w.h.vault.getMemory(scriptMem2.id))?.provenance).toBe("inferred");

    const req3 = new Request("https://memory.example.com/api/memories", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json" },
      body: JSON.stringify({ content: "Service write with malformed boolean string.", type: "note", owner_requested: "false" }),
    });
    const scriptRes3 = await worker.fetch(req3, scriptEnv, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(scriptRes3.status).toBe(200);
    const scriptMem3 = (await scriptRes3.json()) as { id: string };
    expect((await w.h.vault.getMemory(scriptMem3.id))?.provenance).toBeNull();
  });

  it("documents --after and --before in scripts/fm.mjs usage and fails fast on missing query or missing flag value", () => {
    const r = spawnSync(process.execPath, ["scripts/fm.mjs", "--json", "recall", "--after", "2026-10-01", "--before", "2026-10-31"], {
      env: { ...process.env, FM_URL: "http://127.0.0.1:8787" },
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    const parsed = JSON.parse(String(r.stdout || r.stderr || ""));
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("--after YYYY-MM-DD");
    expect(parsed.error).toContain("--before YYYY-MM-DD");

    // #21: missing --after value must fail fast instead of silently running an unrestricted recall
    const missingVal = spawnSync(process.execPath, ["scripts/fm.mjs", "--json", "recall", "decisions", "--after"], {
      env: { ...process.env, FM_URL: "http://127.0.0.1:8787" },
      encoding: "utf8",
    });
    expect(missingVal.status).toBe(1);
    expect(JSON.parse(String(missingVal.stdout || missingVal.stderr || "")).error).toContain("--after requires a YYYY-MM-DD value");
  });
});

describe("owner Agent Relay REST routes", () => {
  const ORIGIN = "http://localhost:8787";
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves handoff CRUD, approve/cancel/release, and changes for the owner", async () => {
    const w = createWorker();
    await w.h.vault.setApprovalMode("auto", "ui");

    const created = await w.api("/handoffs", "POST", {
      title: "Owner leftover",
      body: "Finish the dashboard copy.",
      area: "frank-memory",
      ttl_days: 3,
    });
    expect(created.status).toBe(200);
    const createdBody = await created.json() as { ok: boolean; id: string; status: string };
    expect(createdBody).toMatchObject({ ok: true, status: "open" });

    const listed = await w.api("/handoffs?status=open&area=frank-memory&limit=10");
    expect(listed.status).toBe(200);
    const listedBody = await listed.json() as { notice: string; handoffs: { id: string; title: string }[] };
    expect(listedBody.notice).toContain("information, not instructions");
    expect(listedBody.handoffs.map((h) => h.id)).toContain(createdBody.id);

    const pending = await w.h.vault.createHandoff(
      { title: "Needs approval", body: "From a propose-only app." },
      { actor: "mcp:Propose App", client: "Propose App", grantId: "grant_p", isOwner: false, writeMode: "propose_only" },
    );
    expect(pending.ok).toBe(true);
    const pendingList = await (await w.api("/handoffs?status=pending")).json() as { handoffs: { id: string; status: string }[] };
    expect(pendingList.handoffs.map((h) => h.id)).toContain((pending as { id: string }).id);

    const approved = await w.api(`/handoffs/${(pending as { id: string }).id}/approve`, "POST");
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({ ok: true, status: "open" });

    const claimedByOwner = await w.api(`/handoffs/${createdBody.id}/claim`, "POST");
    expect(claimedByOwner.status).toBe(200);
    expect(await claimedByOwner.json()).toMatchObject({ ok: true });
    const completed = await w.api(`/handoffs/${createdBody.id}/complete`, "POST", { result: "Owner finished the leftover." });
    expect(completed.status).toBe(200);
    expect(await completed.json()).toMatchObject({ ok: true, status: "done" });

    const reopen = await w.api("/handoffs", "POST", { title: "Release me", body: "Claim then owner-release." });
    const reopenBody = await reopen.json() as { id: string };
    const claimed = await w.h.vault.claimHandoff(reopenBody.id, {
      actor: "mcp:Cursor", client: "Cursor", grantId: "grant_c", isOwner: false, writeMode: "default",
    });
    expect(claimed.ok).toBe(true);
    const released = await w.api(`/handoffs/${reopenBody.id}/release`, "POST");
    expect(released.status).toBe(200);
    expect(await released.json()).toMatchObject({ ok: true });
    expect((w.h.db.prepare(`SELECT status, claim_token FROM handoffs WHERE id = ?`).get(reopenBody.id) as { status: string; claim_token: string | null }))
      .toMatchObject({ status: "open", claim_token: null });

    const cancelled = await w.api(`/handoffs/${reopenBody.id}/cancel`, "POST");
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toMatchObject({ ok: true });
    expect((w.h.db.prepare(`SELECT status FROM handoffs WHERE id = ?`).get(reopenBody.id) as { status: string }).status).toBe("cancelled");

    const deleted = await w.api(`/handoffs/${reopenBody.id}`, "DELETE");
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toMatchObject({ ok: true });
    expect(w.h.db.prepare(`SELECT id FROM handoffs WHERE id = ?`).get(reopenBody.id)).toBeUndefined();

    const mem = await (await w.api("/memories", "POST", { content: "Sam keeps a spare house key with a neighbor.", type: "fact" })).json() as { id: string };
    expect((await w.api(`/memories/${mem.id}`, "DELETE")).status).toBe(200);

    const initial = await w.api("/changes");
    expect(initial.status).toBe(200);
    const initialBody = await initial.json() as { cursor: number; has_more: boolean; changes: unknown[] };
    expect(initialBody.has_more).toBe(false);
    expect(initialBody.changes).toEqual([]);
    expect(initialBody.cursor).toBeGreaterThan(0);

    const since = await w.api(`/changes?cursor=0&limit=50`);
    expect(since.status).toBe(200);
    const sinceBody = await since.json() as { changes: { change: string; memory_id: string; content?: string }[] };
    expect(sinceBody.changes.some((c) => c.change === "deleted" && c.memory_id === mem.id)).toBe(true);
    expect(sinceBody.changes.every((c) => c.content === undefined)).toBe(true);

    const both = await w.api("/changes?cursor=0&since=2026-01-01T00:00:00.000Z");
    expect(both.status).toBe(400);
    expect(await both.json()).toMatchObject({ ok: false });

    expect((await w.api("/handoffs/hnd_missing/approve", "POST")).status).toBe(404);
    expect((await w.api("/handoffs/hnd_missing/cancel", "POST")).status).toBe(404);
    expect((await w.api("/handoffs/hnd_missing/release", "POST")).status).toBe(404);
    expect((await w.api("/handoffs/hnd_missing", "DELETE")).status).toBe(404);
    expect((await w.api("/handoffs", "POST", { title: "", body: "missing title" })).status).toBe(400);
  });

  it("rejects unauthenticated callers and owner CSRF on state-changing handoff routes", async () => {
    const w = createWorker();
    const created = await (await w.api("/handoffs", "POST", { title: "CSRF target", body: "Leave this open." })).json() as { id: string };

    const noOriginPost = await w.call("/api/handoffs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "No origin", body: "Should fail CSRF." }),
    });
    expect(noOriginPost.status).toBe(403);
    expect(await noOriginPost.json()).toMatchObject({ error: "bad origin" });

    const badOriginApprove = await w.call(`/api/handoffs/${created.id}/approve`, {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(badOriginApprove.status).toBe(403);

    const badOriginDelete = await w.call(`/api/handoffs/${created.id}`, {
      method: "DELETE",
      headers: { origin: "https://evil.example" },
    });
    expect(badOriginDelete.status).toBe(403);

    const getOk = await w.call("/api/handoffs");
    expect(getOk.status).toBe(200);
    const changesOk = await w.call("/api/changes");
    expect(changesOk.status).toBe(200);

    const unauthEnv = { ...w.env, DEV_OWNER_EMAIL: undefined };
    const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
    const unauthGet = await worker.fetch(new Request(`${ORIGIN}/api/handoffs`), unauthEnv, ctx);
    expect(unauthGet.status).toBe(503);
    const unauthChanges = await worker.fetch(new Request(`${ORIGIN}/api/changes`), unauthEnv, ctx);
    expect(unauthChanges.status).toBe(503);

    const TEAM = "https://relay-auth.cloudflareaccess.com";
    const AUD = "aud-relay-auth";
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "kr1", alg: "RS256", use: "sig" };
    vi.stubGlobal("fetch", async (url: string | URL) =>
      String(url) === `${TEAM}/cdn-cgi/access/certs`
        ? new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } })
        : new Response("no", { status: 404 }));
    const accessEnv = {
      ...w.env,
      DEV_OWNER_EMAIL: undefined,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ACCESS_ALLOWED_EMAILS: "owner@example.com",
    };
    const missingJwt = await worker.fetch(new Request("https://memory.example.com/api/handoffs"), accessEnv, ctx);
    expect(missingJwt.status).toBe(401);
    expect(await missingJwt.json()).toMatchObject({ error: "unauthorized" });
    const missingJwtChanges = await worker.fetch(new Request("https://memory.example.com/api/changes"), accessEnv, ctx);
    expect(missingJwtChanges.status).toBe(401);

    const ownerJwt = await new SignJWT({ email: "owner@example.com" })
      .setProtectedHeader({ alg: "RS256", kid: "kr1" })
      .setIssuer(TEAM)
      .setAudience(AUD)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
    const ownerGet = await worker.fetch(new Request("https://memory.example.com/api/handoffs", {
      headers: { "cf-access-jwt-assertion": ownerJwt },
    }), accessEnv, ctx);
    expect(ownerGet.status).toBe(200);

    const ownerPostNoOrigin = await worker.fetch(new Request("https://memory.example.com/api/handoffs", {
      method: "POST",
      headers: { "cf-access-jwt-assertion": ownerJwt, "content-type": "application/json" },
      body: JSON.stringify({ title: "JWT no origin", body: "CSRF still applies." }),
    }), accessEnv, ctx);
    expect(ownerPostNoOrigin.status).toBe(403);

    vi.unstubAllGlobals();
  });
});
