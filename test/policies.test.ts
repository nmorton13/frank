import { describe, expect, it } from "vitest";
import { listKnownTags } from "../src/vault/tagging";
import { createVault } from "./support/vault-harness";
import { createWorker } from "./support/worker-harness";

async function mcpRpc(w: ReturnType<typeof createWorker>, token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await w.call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : text);
}

async function callTool(w: ReturnType<typeof createWorker>, token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await mcpRpc(w, token, "tools/call", { name, arguments: args });
  if (r.error) return { rpcError: r.error };
  const text = r.result?.content?.[0]?.text ?? "";
  try { return JSON.parse(text); } catch { return { text }; }
}

describe("private areas and per-app OAuth grant policies", () => {
  it("keeps private areas (e.g. health) completely hidden from ungranted apps across all MCP surfaces", async () => {
    const w = createWorker();
    await w.h.vault.setApprovalMode("auto", "ui");

    // Create a private "health" area and a shared "frank-memory" area via the dashboard API
    const createPriv = await w.api("/areas", "POST", { name: "health", description: "Personal medical records", private: true });
    expect(createPriv.status).toBe(200);
    expect(await createPriv.json()).toMatchObject({ ok: true, name: "health", private: true });

    // Owner can edit an area's description directly via PATCH /api/areas/:name
    const patchDesc = await w.api("/areas/health", "PATCH", { description: "Personal medical history, medications, and labs" });
    expect(patchDesc.status).toBe(200);
    expect(await patchDesc.json()).toMatchObject({ ok: true, name: "health", description: "Personal medical history, medications, and labs" });

    const createShared = await w.api("/areas", "POST", { name: "frank-memory", description: "Frank project", private: false });
    expect(createShared.status).toBe(200);

    // Store sensitive health memories and a shared frank-memory memory
    const h1 = await w.h.vault.remember({ content: "Sam takes 50mg atenolol daily for blood pressure", type: "fact", area: "health", status: "active", actor: "ui" });
    expect(h1.ok).toBe(true);
    const h2 = await w.h.vault.remember({ content: "Sam switched from atenolol to lisinopril in 2026-12", type: "fact", area: "health", supersedes: h1.id, status: "active", actor: "ui" });
    expect(h2.ok).toBe(true);
    const w1 = await w.h.vault.remember({ content: "Sam uses Cloudflare Workers for Frank", type: "fact", area: "frank-memory", status: "active", actor: "ui" });
    expect(w1.ok).toBe(true);

    // Add a living summary to health and a shared entity tag between health and work to test 1-hop tag expansion
    w.h.db.prepare(`UPDATE areas SET summary = 'Private blood pressure summary' WHERE name = 'health'`).run();
    w.h.db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, 'shared-tag'), (?, 'shared-tag')`).run(h2.id, w1.id);
    w.h.db.prepare(`UPDATE memories SET tags = '["shared-tag"]' WHERE id IN (?, ?)`).run(h2.id, w1.id);

    // Connect two apps: a cloud app (no private areas allowed) and a local agent (health allowed)
    const cloudApp = await w.connect("Cloud ChatGPT");
    const localApp = await w.connect("Local Hermes");

    const grantLocal = await w.api(`/oauth/grants/${encodeURIComponent(localApp.grantId)}/policy`, "PUT", {
      display_name: "Hermes Mac",
      allowed_private_areas: ["health"],
    });
    expect(grantLocal.status).toBe(200);

    // --- Cloud app: zero leakage across every surface ---
    // 1. get_operating_guide & memory://guide omit health
    const cloudGuide = await callTool(w, cloudApp.access, "get_operating_guide");
    expect(cloudGuide.text).toContain("- frank-memory:");
    expect(cloudGuide.text).not.toContain("health");
    expect(cloudGuide.text).not.toContain("medical");

    // 2. memory://areas omits health and its summary
    const cloudAreasRes = await mcpRpc(w, cloudApp.access, "resources/read", { uri: "memory://areas" });
    const cloudAreas = JSON.parse(cloudAreasRes.result.contents[0].text) as { name: string }[];
    expect(cloudAreas.map((a) => a.name)).toEqual(["frank-memory"]);

    // 3. recall by keyword, explicit area, and shared tag returns zero health memories
    const rKw = await callTool(w, cloudApp.access, "recall", { query: "lisinopril blood pressure" });
    expect(rKw.results.some((m: any) => m.area === "health" || m.content.includes("lisinopril"))).toBe(false);
    expect(rKw.area_summary).toBeUndefined();

    const rArea = await callTool(w, cloudApp.access, "recall", { query: "medication", area: "health" });
    expect(rArea.results.some((m: any) => m.area === "health")).toBe(false);
    expect(rArea.area).not.toBe("health");

    const rTag = await callTool(w, cloudApp.access, "recall", { query: "Cloudflare Workers shared-tag" });
    expect(rTag.results.some((m: any) => m.area === "health")).toBe(false);
    expect(rTag.results.some((m: any) => m.id === w1.id)).toBe(true);

    // 4. list_memories (unfiltered and filtered by area: "health") hides health
    const listedAll = await callTool(w, cloudApp.access, "list_memories", {});
    expect(listedAll.memories.some((m: any) => m.area === "health")).toBe(false);
    const listedHealth = await callTool(w, cloudApp.access, "list_memories", { area: "health" });
    expect(listedHealth.total).toBe(0);
    expect(listedHealth.memories).toEqual([]);

    // 5. get_history by exact private memory ID returns not found
    const hist = await callTool(w, cloudApp.access, "get_history", { id: h2.id });
    expect(hist).toMatchObject({ ok: false, error: "not found" });

    // 6. remember cannot target private area or supersede private memory
    const writeArea = await callTool(w, cloudApp.access, "remember", { content: "Sam had a checkup on 2026-12-18", area: "health", owner_requested: true });
    expect(writeArea.ok).toBe(false);
    const writeSup = await callTool(w, cloudApp.access, "remember", { content: "Sam stopped blood pressure meds on 2026-12-18", supersedes: h2.id, owner_requested: true });
    expect(writeSup.ok).toBe(false);

    // 7. report_outcome, set_memory_area, refresh_area_summary, forget cannot inspect or mutate health
    expect(await callTool(w, cloudApp.access, "report_outcome", { id: h2.id, signal: "harmful" })).toMatchObject({ ok: false, error: "not found" });
    expect(await callTool(w, cloudApp.access, "set_memory_area", { id: h2.id, area: "frank-memory" })).toMatchObject({ ok: false, error: "not found" });
    expect(await callTool(w, cloudApp.access, "set_memory_area", { id: w1.id, area: "health" })).toMatchObject({ ok: false });
    expect(await callTool(w, cloudApp.access, "refresh_area_summary", { area: "health" })).toMatchObject({ ok: false });

    const forgetDry = await callTool(w, cloudApp.access, "forget", { query: "lisinopril", dry_run: true });
    expect(forgetDry.total_matches).toBe(0);
    expect(forgetDry.would_forget).toEqual([]);
    const forgetId = await callTool(w, cloudApp.access, "forget", { id: h2.id });
    expect(forgetId.forgotten).toBe(0);
    expect(await w.h.vault.getMemory(h2.id!)).not.toBeNull();

    // --- Local app (allowed_private_areas: ["health"]): full access + custom display name ---
    const localGuide = await callTool(w, localApp.access, "get_operating_guide");
    expect(localGuide.text).toContain('- health (private — always pass area="health" when saving):');

    const localRecall = await callTool(w, localApp.access, "recall", { query: "lisinopril", area: "health" });
    expect(localRecall.results.some((m: any) => m.id === h2.id)).toBe(true);

    const localWrite = await callTool(w, localApp.access, "remember", {
      content: "Sam's blood pressure was 118/76 on 2026-12-18",
      type: "fact",
      area: "health",
      source: "hermes",
      owner_requested: true,
    });
    expect(localWrite.ok).toBe(true);
    const saved = await w.h.vault.getMemory(localWrite.id);
    expect(saved?.area).toBe("health");
    expect(saved?.source).toBe("hermes (via Hermes Mac)");
  });

  it("enforces read_only and strict propose_only write modes and per-app denied_skills", async () => {
    const w = createWorker();
    await w.h.vault.setApprovalMode("auto", "ui");
    await w.h.vault.createSkill({ slug: "public-skill", name: "Public", description: "Visible everywhere", content: "Public body" }, "ui");
    await w.h.vault.createSkill({ slug: "local-only-skill", name: "Local Only", description: "Hidden from cloud", content: "Local body" }, "ui");

    const roApp = await w.connect("Read Only Client");
    await w.api(`/oauth/grants/${encodeURIComponent(roApp.grantId)}/policy`, "PUT", {
      write_mode: "read_only",
      denied_skills: ["local-only-skill"],
    });

    const roTools = (await mcpRpc(w, roApp.access, "tools/list", {})).result.tools.map((t: any) => t.name);
    expect(roTools).toEqual(expect.arrayContaining(["get_operating_guide", "recall", "list_memories", "get_history", "get_skill"]));
    expect(roTools).not.toContain("remember");
    expect(roTools).not.toContain("propose_memory");
    expect(roTools).not.toContain("forget");
    expect(roTools).not.toContain("propose_skill");

    // Denied skill is hidden across get_skill, skills/list, skills/get, and prompts/list
    const skillList = await callTool(w, roApp.access, "get_skill");
    expect(skillList.skills.map((s: any) => s.slug)).toEqual(["public-skill"]);
    expect((await callTool(w, roApp.access, "get_skill", { slug: "local-only-skill" })).ok).toBe(false);
    const specSkills = await mcpRpc(w, roApp.access, "skills/list", {});
    expect(specSkills.result.skills.map((s: any) => s.uri)).toEqual(["skill://public-skill/SKILL.md"]);
    const specGet = await mcpRpc(w, roApp.access, "skills/get", { uri: "skill://local-only-skill/SKILL.md" });
    expect(specGet.error).toBeDefined();
    const prompts = await mcpRpc(w, roApp.access, "prompts/list", {});
    expect(prompts.result.prompts.map((p: any) => p.name)).toEqual(["public-skill"]);

    // Strict propose_only: remember forces proposed even in auto mode, and direct-mutation tools are absent
    const propApp = await w.connect("Propose Only Client");
    await w.api(`/oauth/grants/${encodeURIComponent(propApp.grantId)}/policy`, "PUT", { write_mode: "propose_only" });

    const propTools = (await mcpRpc(w, propApp.access, "tools/list", {})).result.tools.map((t: any) => t.name);
    expect(propTools).toContain("remember");
    expect(propTools).toContain("propose_memory");
    expect(propTools).toContain("propose_skill");
    expect(propTools).not.toContain("forget");
    expect(propTools).not.toContain("bulk_remember");
    expect(propTools).not.toContain("set_memory_area");
    expect(propTools).not.toContain("refresh_area_summary");

    const saved = await callTool(w, propApp.access, "remember", {
      content: "Sam prefers pour-over coffee on weekends",
      type: "preference",
      owner_requested: true,
    });
    expect(saved.ok).toBe(true);
    expect(saved.status).toBe("proposed");
  });

  it("refuses merging a private area into a shared area and preserves areas.private across backup/restore", async () => {
    const w = createWorker();
    await w.h.vault.createArea({ name: "health", private: true }, "ui");
    await w.h.vault.createArea({ name: "career", private: false }, "ui");

    const badMerge = await w.h.vault.mergeArea("health", "career", "ui");
    expect(badMerge.ok).toBe(false);
    expect(badMerge.error).toContain("cannot merge private area");

    // Rename private area preserves privacy
    const renamed = await w.h.vault.mergeArea("health", "medical", "ui");
    expect(renamed.ok).toBe(true);
    const areasAfter = await w.h.vault.listAreas();
    expect(areasAfter.find((a) => a.name === "medical")?.private).toBe(true);

    // Backup and restore preserves private flag
    const backup = await w.h.vault.backup({ embeddings: false });
    expect(backup.areas?.find((a) => a.name === "medical")?.private).toBe(true);
    const restored = await w.h.vault.restore(backup, { replace: true }, "ui");
    expect(restored.ok).toBe(true);
    const areasRestored = await w.h.vault.listAreas();
    expect(areasRestored.find((a) => a.name === "medical")?.private).toBe(true);
  });

  it("applies initial display_name and write_mode chosen on the /authorize consent screen", async () => {
    const w = createWorker();
    await w.h.vault.setApprovalMode("auto", "ui");
    const reg = await w.register("Generic Proxy");
    const auth = await w.authQuery(reg.client_id);
    const consent = await w.openConsent(auth.q);

    // Submit consent with custom display_name and propose_only write_mode
    const post = await w.call(`/authorize?${auth.q}`, {
      method: "POST",
      headers: {
        "cf-access-authenticated-user-email": "sam@example.com",
        cookie: consent.cookie,
        "content-type": "application/x-www-form-urlencoded",
        origin: "http://localhost:8787",
      },
      body: new URLSearchParams({
        handle: consent.handle,
        decision: "approve",
        display_name: "Phone ChatGPT",
        write_mode: "propose_only",
      }).toString(),
    });
    expect(post.status).toBe(302);
    const code = new URL(post.headers.get("location")!).searchParams.get("code")!;
    const tok = await w.token({
      grant_type: "authorization_code",
      code,
      client_id: reg.client_id,
      redirect_uri: "http://localhost:9999/callback",
      code_verifier: auth.verifier,
      resource: "http://localhost:8787/mcp",
    });
    expect(tok.status).toBe(200);

    // Connected apps API reflects the initial display_name and write_mode
    const grants = (await (await w.api("/oauth/grants")).json()) as any[];
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ display_name: "Phone ChatGPT", write_mode: "propose_only" });

    // Enforcement is active immediately on the first MCP call
    const res = await callTool(w, tok.body.access_token, "remember", {
      content: "Sam likes morning walks",
      type: "preference",
      source: "chatgpt",
      owner_requested: true,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("proposed");
    expect((await w.h.vault.getMemory(res.id))?.source).toBe("chatgpt (via Phone ChatGPT)");
  });

  it("never leaks private-area tags into listKnownTags or background tagging prompts", async () => {
    const h = createVault({ approvalMode: "auto" });
    expect((await h.vault.createArea({ name: "health", private: true }, "ui")).ok).toBe(true);
    expect((await h.vault.createArea({ name: "frank-memory", private: false }, "ui")).ok).toBe(true);

    const prompts: string[] = [];
    h.state.tag = (p) => {
      prompts.push(p);
      if (p.includes("lisinopril")) return '["lisinopril", "dr-chen"]';
      if (p.includes("Cloudflare")) return '["cloudflare"]';
      return "[]";
    };

    // Save a private memory first, then a shared memory — both queued in the same tag batch
    const priv = await h.vault.remember({ content: "Sam takes lisinopril prescribed by Dr Chen", area: "health", actor: "ui" });
    const shared = await h.vault.remember({ content: "Sam deploys Workers on Cloudflare", area: "frank-memory", actor: "ui" });
    expect(priv.ok && shared.ok).toBe(true);

    h.makeTagJobsDue();
    await h.vault.alarm();
    expect(h.tagJobs()).toEqual([]);

    // Neither tagging prompt should contain private-area tags in its known-tags list
    expect(prompts.length).toBe(2);
    const sharedPrompt = prompts.find((p) => p.includes("Cloudflare"))!;
    expect(sharedPrompt).toBeDefined();
    expect(sharedPrompt).not.toContain("lisinopril");
    expect(sharedPrompt).not.toContain("dr-chen");

    // A subsequent tagging run must also omit existing private-only tags from the prompt
    prompts.length = 0;
    const shared2 = await h.vault.remember({ content: "Sam uses TypeScript on Workers", area: "frank-memory", actor: "ui" });
    expect(shared2.ok).toBe(true);
    h.makeTagJobsDue();
    await h.vault.alarm();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("cloudflare");
    expect(prompts[0]).not.toContain("lisinopril");
    expect(prompts[0]).not.toContain("dr-chen");

    // listKnownTags honors excludePrivate and excludeAreas
    const sql = (h.vault as any).sql;
    expect(listKnownTags(sql, 50)).toEqual(expect.arrayContaining(["cloudflare", "lisinopril", "dr-chen"]));
    expect(listKnownTags(sql, 50, { excludePrivate: true })).toEqual(["cloudflare"]);
    expect(listKnownTags(sql, 50, { excludeAreas: ["health"] })).toEqual(["cloudflare"]);
    expect(listKnownTags(sql, 50, { excludeAreas: ["frank-memory"] })).toEqual(["dr-chen", "lisinopril"]);
  });
});
