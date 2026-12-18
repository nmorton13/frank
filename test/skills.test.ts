import { describe, expect, it, vi } from "vitest";
import { fetchSkillUrl, findSkillMatch, MAX_SKILL_FETCH_BYTES, normalizeSkillSlug, normalizeSkillSourceUrl, parseSkillMarkdown } from "../src/helpers";
import { assertOk } from "./support/assert-ok";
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
  // Streamable HTTP may return SSE (`data: {...}`) or plain JSON.
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : text);
}

describe("skills helpers", () => {
  it("normalizes slugs cleanly", () => {
    expect(normalizeSkillSlug("Reframe")).toBe("reframe");
    expect(normalizeSkillSlug("  Compound Writing! ")).toBe("compound-writing");
    expect(normalizeSkillSlug("foo_bar--baz")).toBe("foo-bar-baz");
    expect(normalizeSkillSlug("   ")).toBeNull();
    expect(normalizeSkillSlug("a".repeat(61))).toBeNull();
  });

  it("parses SKILL.md YAML frontmatter including folded blocks and fallbacks", () => {
    const md = `---
name: reframe
description: >
  Turn vague prompts into precise technical domain vocabulary
  and cross-domain analogies.
---

# Reframe

Analyze raw artifacts first.`;
    const parsed = parseSkillMarkdown(md);
    expect(parsed.slug).toBe("reframe");
    expect(parsed.name).toBe("reframe");
    expect(parsed.description).toBe("Turn vague prompts into precise technical domain vocabulary and cross-domain analogies.");
    expect(parsed.content).toContain("# Reframe");
    expect(parsed.content).not.toContain("---");

    const plain = parseSkillMarkdown("# Compound Writing\n\nEdit essays in focused passes.\n\n## Pass 1\nCut fluff.", "compound-writing");
    expect(plain.slug).toBe("compound-writing");
    expect(plain.name).toBe("Compound Writing");
    expect(plain.description).toBe("Edit essays in focused passes.");
  });

  it("normalizes GitHub blob URLs to raw.githubusercontent.com and blocks private hosts", () => {
    const ok = normalizeSkillSourceUrl("https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md");
    expect("error" in ok).toBe(false);
    if (!("error" in ok)) {
      expect(ok.fetchUrl).toBe("https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/reframe/SKILL.md");
      expect(ok.fallbackSlug).toBe("reframe");
    }
    expect("error" in normalizeSkillSourceUrl("http://github.com/a/b/blob/main/SKILL.md")).toBe(true);
    expect("error" in normalizeSkillSourceUrl("https://localhost/SKILL.md")).toBe(true);
    expect("error" in normalizeSkillSourceUrl("https://192.168.1.1/SKILL.md")).toBe(true);
    expect("error" in normalizeSkillSourceUrl("https://169.254.169.254/latest/meta-data")).toBe(true);
  });

  it("matches skills by exact slug or returns fuzzy suggestions", () => {
    const list = [
      { slug: "reframe", name: "Reframe", description: "Domain vocabulary for vague prompts" },
      { slug: "compound-writing", name: "Compound Writing", description: "Multi-pass editorial workflow" },
    ];
    expect(findSkillMatch(list, "reframe").exact?.slug).toBe("reframe");
    expect(findSkillMatch(list, "Compound Writing").exact?.slug).toBe("compound-writing");
    const fuzzy = findSkillMatch(list, "compound");
    expect(fuzzy.exact).toBeUndefined();
    expect(fuzzy.suggestions[0]?.slug).toBe("compound-writing");
  });
});

describe("skills vault storage, proposal workflow, and backup", () => {
  it("supports owner CRUD, toggle, and duplicate slug protection", async () => {
    const { vault } = createVault();
    const created = await vault.createSkill({
      slug: "reframe",
      name: "Reframe",
      description: "Map vague ideas to expert vocabulary",
      content: "## Step 1\nRead raw artifacts first.",
    });
    assertOk(created);
    expect(created.skill.status).toBe("active");
    expect(created.skill.enabled).toBe(true);

    const dup = await vault.createSkill({
      slug: "reframe", name: "Reframe 2", description: "Dup", content: "Body",
    });
    expect(dup.ok).toBe(false);

    const toggled = await vault.updateSkill(created.skill.id, { enabled: false });
    expect(toggled.ok).toBe(true);
    expect(await vault.listActiveSkills()).toHaveLength(0);

    const del = await vault.deleteSkill(created.skill.id);
    expect(del.ok).toBe(true);
    expect(await vault.listSkills()).toHaveLength(0);
  });

  it("always stores proposeSkill as proposed even in auto mode and rejects secrets", async () => {
    const { vault } = createVault({ approvalMode: "auto" });
    const bad = await vault.proposeSkill({
      slug: "leaked",
      description: "Bad skill",
      content: "Use token sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
    }, "mcp:Claude");
    expect(bad.ok).toBe(false);
    expect("rejected" in bad && bad.rejected).toBe("secret");

    const prop = await vault.proposeSkill({
      slug: "compound-writing",
      name: "Compound Writing",
      description: "Multi-pass essay editing workflow",
      content: "## Pass 1\nSharpen thesis.",
      reason: "Emerged during our newsletter editing session",
    }, "mcp:Claude");
    assertOk(prop);
    expect(prop.status).toBe("proposed");
    expect(await vault.listActiveSkills()).toHaveLength(0);
    const settings = await vault.getSettings();
    expect(settings.proposed_skills).toBe(1);
    expect(settings.active_skills).toBe(0);

    const approved = await vault.approveSkill(prop.skill.id, { description: "Edited description" });
    assertOk(approved);
    expect(approved.replaced).toBe(false);
    expect(approved.skill.status).toBe("active");
    expect(approved.skill.description).toBe("Edited description");
    expect(await vault.listActiveSkills()).toHaveLength(1);
  });

  it("lets agents propose an update to an existing active skill and replaces it on approve", async () => {
    const { vault } = createVault({ approvalMode: "auto" });
    await vault.createSkill({
      slug: "reframe", name: "Reframe", description: "v1 desc", content: "v1 body",
    });

    const prop = await vault.proposeSkill({
      slug: "reframe", name: "Reframe", description: "v2 desc", content: "v2 body", reason: "Added analogies step",
    }, "mcp:Codex");
    assertOk(prop);
    expect(prop.updates_active).toBe(true);

    const proposedList = await vault.listSkills({ status: "proposed" });
    expect(proposedList).toHaveLength(1);
    expect(proposedList[0].existing_active?.description).toBe("v1 desc");

    const approved = await vault.approveSkill(prop.skill.id);
    assertOk(approved);
    expect(approved.replaced).toBe(true);
    expect(approved.skill.content).toBe("v2 body");
    expect(await vault.listSkills({ status: "proposed" })).toHaveLength(0);
    expect(await vault.listActiveSkills()).toHaveLength(1);
  });

  it("keeps a disabled skill disabled when it is replaced or an agent update is approved", async () => {
    const { vault } = createVault();
    const c = await vault.createSkill({ slug: "reframe", description: "v1", content: "v1 body" });
    assertOk(c);
    await vault.updateSkill(c.skill.id, { enabled: false });

    const replaced = await vault.createSkill({ slug: "reframe", description: "v2", content: "v2 body", replace: true });
    assertOk(replaced);
    expect(replaced.skill.enabled).toBe(false);

    const prop = await vault.proposeSkill({ slug: "reframe", description: "v3", content: "v3 body" }, "mcp:Pi");
    assertOk(prop);
    const approved = await vault.approveSkill(prop.skill.id);
    assertOk(approved);
    expect(approved.replaced).toBe(true);
    expect(approved.skill.enabled).toBe(false);
    expect(approved.skill.content).toBe("v3 body");

    const on = await vault.createSkill({ slug: "reframe", description: "v4", content: "v4 body", enabled: true, replace: true });
    assertOk(on);
    expect(on.skill.enabled).toBe(true);
  });

  it("round-trips skills through full backup and restore", async () => {
    const { vault } = createVault();
    await vault.createSkill({
      slug: "reframe", name: "Reframe", description: "Domain framing", content: "Body A", source_url: "https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md",
    });
    await vault.proposeSkill({
      slug: "draft-skill", description: "Pending", content: "Body B", reason: "From session",
    }, "mcp:Pi");

    const bak = await vault.backup();
    expect(bak.skills).toHaveLength(2);

    const fresh = createVault();
    const restored = await fresh.vault.restore(bak);
    expect(restored.ok).toBe(true);
    expect((restored as any).restored.skills).toBe(2);
    const active = await fresh.vault.listActiveSkills();
    expect(active).toHaveLength(1);
    expect(active[0].slug).toBe("reframe");
    expect(active[0].source_url).toContain("reframe/SKILL.md");
    const proposed = await fresh.vault.listSkills({ status: "proposed" });
    expect(proposed).toHaveLength(1);
    expect(proposed[0].slug).toBe("draft-skill");
  });
});

describe("skills over MCP (tools, prompts, operating guide) and HTTP API", () => {
  it("appends active skills to get_operating_guide, serves get_skill/propose_skill, and registers MCP Prompts", async () => {
    const w = createWorker();
    await w.h.vault.setApprovalMode("auto");
    const app = await w.connect("Pi");

    // Create one enabled skill and one disabled skill via HTTP API
    const c1 = await w.api("/skills", "POST", {
      slug: "reframe",
      name: "Reframe",
      description: "Turn vague prompts into expert domain terms",
      content: "Start from raw artifacts and list 8–12 domain terms.",
    });
    expect(c1.status).toBe(200);
    const c2 = await w.api("/skills", "POST", {
      slug: "hidden-skill",
      name: "Hidden",
      description: "Should not appear when disabled",
      content: "Secret playbook",
      enabled: false,
    });
    expect(c2.status).toBe(200);

    // 1. get_operating_guide includes enabled active skills only
    const guideRes = await mcpRpc(w, app.access, "tools/call", { name: "get_operating_guide", arguments: {} });
    const guideText = guideRes.result.content[0].text as string;
    expect(guideText).toContain("Skills in this vault");
    expect(guideText.indexOf("Skills in this vault")).toBeLessThan(guideText.indexOf("# Frank Memory: Agent Operating Guide"));
    expect(guideText).toContain("- reframe: Turn vague prompts into expert domain terms");
    expect(guideText).not.toContain("hidden-skill");

    // 2. get_skill() with no slug lists enabled skills
    const listRes = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: {} });
    const listJson = JSON.parse(listRes.result.content[0].text);
    expect(listJson.skills.map((s: any) => s.slug)).toEqual(["reframe"]);

    // 3. get_skill({ slug: "reframe" }) returns full instructions
    const getRes = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: { slug: "reframe" } });
    const getJson = JSON.parse(getRes.result.content[0].text);
    expect(getJson.ok).toBe(true);
    expect(getJson.content).toContain("8–12 domain terms");

    // 4. get_skill({ slug: "ref" }) returns fuzzy suggestions
    const missRes = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: { slug: "ref" } });
    const missJson = JSON.parse(missRes.result.content[0].text);
    expect(missJson.ok).toBe(false);
    expect(missJson.suggestions[0].slug).toBe("reframe");

    // 5. MCP Prompts list & get expose enabled active skills
    const promptsList = await mcpRpc(w, app.access, "prompts/list", {});
    expect(promptsList.result.prompts.map((p: any) => p.name)).toEqual(["reframe"]);
    const promptGet = await mcpRpc(w, app.access, "prompts/get", {
      name: "reframe",
      arguments: { context: "Help me design a queue" },
    });
    expect(promptGet.result.messages[0].content.text).toContain("8–12 domain terms");
    expect(promptGet.result.messages[0].content.text).toContain("Help me design a queue");

    // 6. propose_skill queues in Inbox even in auto mode and tells agent to inform owner
    const propRes = await mcpRpc(w, app.access, "tools/call", {
      name: "propose_skill",
      arguments: {
        slug: "compound-writing",
        description: "Multi-pass writing workflow",
        content: "## Pass 1\nThesis first.",
        reason: "Worked great on the last draft",
        source_url: "https://github.com/example/skills/blob/main/compound-writing/SKILL.md",
      },
    });
    const propJson = JSON.parse(propRes.result.content[0].text);
    expect(propJson.ok).toBe(true);
    expect(propJson.status).toBe("proposed");
    expect(propJson.note).toContain("Inbox");

    // Non-http(s) source_url is rejected by propose_skill
    const badPropRes = await mcpRpc(w, app.access, "tools/call", {
      name: "propose_skill",
      arguments: {
        slug: "bad-url-skill",
        description: "Bad URL",
        content: "Body",
        source_url: "javascript:alert(1)",
      },
    });
    expect(badPropRes.error || badPropRes.result?.isError).toBeTruthy();

    // Not yet in prompts/list until approved
    const promptsBefore = await mcpRpc(w, app.access, "prompts/list", {});
    expect(promptsBefore.result.prompts.map((p: any) => p.name)).toEqual(["reframe"]);

    // Owner approves via HTTP API -> immediately appears in prompts/list and preserves source_url
    const approveRes = await w.api(`/skills/${propJson.id}/approve`, "POST", {});
    expect(approveRes.status).toBe(200);
    const promptsAfter = await mcpRpc(w, app.access, "prompts/list", {});
    expect(promptsAfter.result.prompts.map((p: any) => p.name)).toEqual(["compound-writing", "reframe"]);
    const getCompound = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: { slug: "compound-writing" } });
    expect(JSON.parse(getCompound.result.content[0].text).source_url).toBe("https://github.com/example/skills/blob/main/compound-writing/SKILL.md");
  });

  it("imports a GitHub blob SKILL.md URL via /api/skills/import-url", async () => {
    const w = createWorker();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("---\nname: reframe\ndescription: Domain vocabulary helper\n---\n\n# Reframe\n\nBody text.", { status: 200 }),
    );
    try {
      const res = await w.api("/skills/import-url", "POST", {
        url: "https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md",
      });
      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.ok).toBe(true);
      expect(data.parsed.slug).toBe("reframe");
      expect(data.parsed.description).toBe("Domain vocabulary helper");
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://raw.githubusercontent.com/cursor/plugins/main/pstack/skills/reframe/SKILL.md",
        expect.any(Object),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("re-fetch by id updates the renamed skill in place, keeps it disabled, and leaves same-slug skills alone", async () => {
    const w = createWorker();
    const url = "https://github.com/cursor/plugins/blob/main/pstack/skills/reframe/SKILL.md";
    // A different skill already owns the remote file's slug.
    const other = await (await w.api("/skills", "POST", { slug: "reframe", description: "Unrelated", content: "Other body" })).json() as any;
    // The imported skill was renamed to my-reframe and then disabled.
    const mine = await (await w.api("/skills", "POST", { slug: "my-reframe", description: "Old", content: "Old body", source_url: url })).json() as any;
    await w.api(`/skills/${mine.skill.id}`, "PATCH", { enabled: false });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("---\nname: reframe\ndescription: New desc\n---\n\n# Reframe\n\nNew body.", { status: 200 }),
    );
    try {
      const res = await w.api("/skills/import-url", "POST", { url, save: true, confirmed: true, id: mine.skill.id });
      expect(res.status).toBe(200);
      const data = await res.json() as any;
      expect(data.ok).toBe(true);
      expect(data.skill.id).toBe(mine.skill.id);
      expect(data.skill.slug).toBe("my-reframe");
      expect(data.skill.enabled).toBe(false);
      expect(data.skill.content).toContain("New body.");
      expect(data.skill.description).toBe("New desc");
    } finally {
      fetchSpy.mockRestore();
    }
    const all = await w.h.vault.listSkills();
    expect(all.map((s) => s.slug).sort()).toEqual(["my-reframe", "reframe"]);
    expect(all.find((s) => s.id === other.skill.id)?.content).toBe("Other body");
  });

  it("validates skills API request bodies with 400 errors naming the bad field", async () => {
    const w = createWorker();
    const created = await (await w.api("/skills", "POST", {
      slug: "valid-skill", description: "Good skill", content: "Body",
    })).json() as any;
    const prop = await w.h.vault.proposeSkill({
      slug: "prop-skill", description: "Pending", content: "Body",
    }, "mcp:Pi");
    if (!prop.ok) throw new Error("expected proposal");

    // POST /skills: bad string field, non-boolean enabled, non-http(s) source_url
    const badName = await w.api("/skills", "POST", { name: 123, description: "d", content: "c" });
    expect(badName.status).toBe(400);
    expect((await badName.json() as any).error).toContain("name");

    const badEnabledCreate = await w.api("/skills", "POST", { slug: "s1", description: "d", content: "c", enabled: "false" });
    expect(badEnabledCreate.status).toBe(400);
    expect((await badEnabledCreate.json() as any).error).toContain("enabled");

    const badSourceUrl = await w.api("/skills", "POST", { slug: "s2", description: "d", content: "c", source_url: "javascript:alert(1)" });
    expect(badSourceUrl.status).toBe(400);
    expect((await badSourceUrl.json() as any).error).toContain("source_url");

    // PATCH /skills/:id: bad enabled string, bad name type, bad source_url scheme
    const badEnabledPatch = await w.api(`/skills/${created.skill.id}`, "PATCH", { enabled: "false" });
    expect(badEnabledPatch.status).toBe(400);
    expect((await badEnabledPatch.json() as any).error).toContain("enabled");

    const badPatchName = await w.api(`/skills/${created.skill.id}`, "PATCH", { name: 999 });
    expect(badPatchName.status).toBe(400);
    expect((await badPatchName.json() as any).error).toContain("name");

    const badPatchUrl = await w.api(`/skills/${created.skill.id}`, "PATCH", { source_url: "ftp://example.com/SKILL.md" });
    expect(badPatchUrl.status).toBe(400);
    expect((await badPatchUrl.json() as any).error).toContain("source_url");

    // POST /skills/:id/approve: bad description type
    const badApprove = await w.api(`/skills/${prop.skill.id}/approve`, "POST", { description: 42 });
    expect(badApprove.status).toBe(400);
    expect((await badApprove.json() as any).error).toContain("description");

    // POST /skills/import-url: bad url, save, and id types
    const badUrl = await w.api("/skills/import-url", "POST", { url: 123 });
    expect(badUrl.status).toBe(400);
    expect((await badUrl.json() as any).error).toContain("url");

    const badSave = await w.api("/skills/import-url", "POST", { url: "https://example.com/SKILL.md", save: "true" });
    expect(badSave.status).toBe(400);
    expect((await badSave.json() as any).error).toContain("save");

    const badId = await w.api("/skills/import-url", "POST", { url: "https://example.com/SKILL.md", save: true, id: 123 });
    expect(badId.status).toBe(400);
    expect((await badId.json() as any).error).toContain("id");
  });

  it("refuses restore into a vault with skills using a message that covers skills", async () => {
    const src = createVault();
    const bak = await src.vault.backup();

    const dst = createVault();
    await dst.vault.createSkill({ slug: "only-skill", description: "Desc", content: "Body" });
    const res = await dst.vault.restore(bak);
    expect(res).toMatchObject({ ok: false, not_empty: true });
    expect((res as { error?: string }).error).toMatch(/already has data/);
    expect(await dst.vault.listSkills()).toHaveLength(1);
  });

  it("purges expired rejected skills during cleanup while keeping active, proposed, and recent rejected ones", async () => {
    const h = createVault();
    const active = await h.vault.createSkill({ slug: "keep-active", description: "Active", content: "Body" });
    const proposed = await h.vault.proposeSkill({ slug: "keep-proposed", description: "Proposed", content: "Body" }, "mcp:Pi");
    const recentProp = await h.vault.proposeSkill({ slug: "recent-rejected", description: "Recent", content: "Body" }, "mcp:Pi");
    const oldProp = await h.vault.proposeSkill({ slug: "old-rejected", description: "Old", content: "Body" }, "mcp:Pi");
    if (!active.ok || !proposed.ok || !recentProp.ok || !oldProp.ok) throw new Error("setup failed");

    await h.vault.rejectSkill(recentProp.skill.id);
    await h.vault.rejectSkill(oldProp.skill.id);

    const oldDate = new Date(Date.now() - 45 * 86_400_000).toISOString();
    h.db.prepare(`UPDATE skills SET updated_at = ? WHERE id = ?`).run(oldDate, oldProp.skill.id);

    // When rejected_days = 0, old rejected skills are kept forever
    await h.vault.setRetention({ rejected_days: 0 });
    const kept = await h.vault.cleanup("test");
    expect(kept.rejected_skills).toBe(0);
    expect((await h.vault.listSkills()).map((s) => s.slug)).toContain("old-rejected");

    // When rejected_days = 30, only the old rejected skill is purged and logged in audit
    await h.vault.setRetention({ rejected_days: 30 });
    const purged = await h.vault.cleanup("test");
    expect(purged.rejected_skills).toBe(1);
    const remaining = (await h.vault.listSkills()).map((s) => s.slug).sort();
    expect(remaining).toEqual(["keep-active", "keep-proposed", "recent-rejected"]);

    const auditEntries = await h.vault.recentAudit(10);
    const cleanupEntry = auditEntries.find((a: any) => a.action === "cleanup");
    expect(cleanupEntry).toBeTruthy();
    expect(JSON.parse(cleanupEntry!.details as string).rejected_skills).toBe(1);
  });

  it("enforces redirect safety, redirect cap, and streaming size limits in fetchSkillUrl", async () => {
    // 1. Early rejection via Content-Length without consuming stream
    let streamRead = false;
    let clCancelled = false;
    const clBody = new ReadableStream({
      pull(ctrl) {
        streamRead = true;
        ctrl.enqueue(new Uint8Array(10));
        ctrl.close();
      },
      cancel() {
        clCancelled = true;
      },
    }, { highWaterMark: 0 });
    const clRes = await fetchSkillUrl("https://example.com/big.md", {
      fetchImpl: async () => new Response(clBody, { status: 200, headers: { "content-length": String(MAX_SKILL_FETCH_BYTES + 1) } }),
    });
    expect(clRes.ok).toBe(false);
    if (!clRes.ok) {
      expect(clRes.status).toBe(400);
      expect(clRes.error).toContain(`File exceeds ${MAX_SKILL_FETCH_BYTES} bytes`);
    }
    expect(streamRead).toBe(false);
    expect(clCancelled).toBe(true);

    // 2. Streaming rejection when Content-Length is omitted; stops and cancels once limit is exceeded
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(50_000).fill(97); // 'a'
    const bigStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        chunksPulled++;
        ctrl.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamRes = await fetchSkillUrl("https://example.com/stream.md", {
      fetchImpl: async () => new Response(bigStream, { status: 200 }),
    });
    expect(streamRes.ok).toBe(false);
    if (!streamRes.ok) {
      expect(streamRes.status).toBe(400);
      expect(streamRes.error).toContain(`File exceeds ${MAX_SKILL_FETCH_BYTES} bytes`);
    }
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(4); // 3 * 50KB > 128KB stops immediately

    // 3. Follows a valid redirect (including relative Location)
    const seenUrls: string[] = [];
    const okRedirect = await fetchSkillUrl("https://example.com/old/SKILL.md", {
      fetchImpl: async (input, init) => {
        expect(init?.redirect).toBe("manual");
        const u = String(input);
        seenUrls.push(u);
        if (u === "https://example.com/old/SKILL.md") {
          return new Response(null, { status: 302, headers: { location: "/new/SKILL.md" } });
        }
        return new Response("# Redirected Skill\n\nWorked.", { status: 200 });
      },
    });
    expect(okRedirect).toEqual({ ok: true, text: "# Redirected Skill\n\nWorked." });
    expect(seenUrls).toEqual(["https://example.com/old/SKILL.md", "https://example.com/new/SKILL.md"]);

    // 4. Rejects a redirect to a private host
    const privateRedirect = await fetchSkillUrl("https://example.com/a.md", {
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } }),
    });
    expect(privateRedirect.ok).toBe(false);
    if (!privateRedirect.ok) {
      expect(privateRedirect.status).toBe(400);
      expect(privateRedirect.error).toContain("private or local");
    }

    // 5. Rejects too many redirects (> 3 hops)
    let hops = 0;
    const loopRedirect = await fetchSkillUrl("https://example.com/0.md", {
      fetchImpl: async () => {
        hops++;
        return new Response(null, { status: 302, headers: { location: `https://example.com/${hops}.md` } });
      },
    });
    expect(loopRedirect.ok).toBe(false);
    if (!loopRedirect.ok) {
      expect(loopRedirect.error).toContain("Too many redirects");
    }
    expect(hops).toBe(4); // initial + 3 redirects, then stops on the 4th 302

    // 6. Rejects redirect missing Location header
    const missingLoc = await fetchSkillUrl("https://example.com/noloc.md", {
      fetchImpl: async () => new Response(null, { status: 302 }),
    });
    expect(missingLoc.ok).toBe(false);
    if (!missingLoc.ok) {
      expect(missingLoc.error).toContain("Location");
    }
  });

  it("loads only skill summaries for MCP registration/catalog and fetches full content on demand for prompts/get", async () => {
    const w = createWorker();
    const app = await w.connect("Pi");
    const created = await w.h.vault.createSkill({
      slug: "lazy-skill",
      name: "Lazy Skill",
      description: "Loaded only when invoked",
      content: "VERY_LONG_SKILL_BODY_CONTENT_12345",
    });
    if (!created.ok) throw new Error("setup failed");

    const fullSpy = vi.spyOn(w.h.vault, "listActiveSkills");
    const summarySpy = vi.spyOn(w.h.vault, "listActiveSkillSummaries");
    const getSpy = vi.spyOn(w.h.vault, "getActiveSkillBySlug");

    // Summary method itself must not return content
    const summaries = await w.h.vault.listActiveSkillSummaries();
    expect(summaries).toHaveLength(1);
    expect("content" in summaries[0]).toBe(false);
    summarySpy.mockClear();

    // prompts/list and get_operating_guide and get_skill (no slug) must not load full skill bodies
    const promptsList = await mcpRpc(w, app.access, "prompts/list", {});
    expect(promptsList.result.prompts.map((p: any) => p.name)).toEqual(["lazy-skill"]);

    const guideRes = await mcpRpc(w, app.access, "tools/call", { name: "get_operating_guide", arguments: {} });
    expect(guideRes.result.content[0].text).toContain("- lazy-skill: Loaded only when invoked");

    const listRes = await mcpRpc(w, app.access, "tools/call", { name: "get_skill", arguments: {} });
    expect(JSON.parse(listRes.result.content[0].text).skills[0].slug).toBe("lazy-skill");

    expect(fullSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
    expect(summarySpy).toHaveBeenCalled();

    // prompts/get loads full content on demand via getActiveSkill
    const promptGet = await mcpRpc(w, app.access, "prompts/get", {
      name: "lazy-skill",
      arguments: { context: "Apply to PR #42" },
    });
    expect(getSpy).toHaveBeenCalledWith("lazy-skill");
    expect(fullSpy).not.toHaveBeenCalled();
    expect(promptGet.result.messages[0].content.text).toContain("VERY_LONG_SKILL_BODY_CONTENT_12345");
    expect(promptGet.result.messages[0].content.text).toContain("Apply to PR #42");

    // If the skill is disabled between registration and prompt invocation, prompt callback returns a clear message
    getSpy.mockResolvedValueOnce(null);
    const goneGet = await mcpRpc(w, app.access, "prompts/get", { name: "lazy-skill", arguments: {} });
    expect(goneGet.result.messages[0].content.text).toContain("no longer available");
  });

  it("exposes enabled skills via Skills over MCP (SEP-2640): capabilities, skills/list, skills/get, and skill:// resources", async () => {
    const w = createWorker();
    const app = await w.connect("Skills Spec App");
    const created = await w.h.vault.createSkill({
      slug: "reframe",
      name: "Reframe",
      description: "Teach expert domain vocabulary: rewrite vague prompts cleanly",
      content: "# Reframe\n\nFind the domain words first.",
    }, "ui");
    expect(created.ok).toBe(true);
    const disabled = await w.h.vault.createSkill({
      slug: "hidden-disabled",
      name: "Disabled Skill",
      description: "Should never appear",
      content: "Disabled body",
      enabled: false,
    }, "ui");
    expect(disabled.ok).toBe(true);

    // 1. initialize advertises io.modelcontextprotocol/skills and resources capabilities
    const init = await mcpRpc(w, app.access, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    expect(init.result.capabilities.resources).toBeDefined();
    expect(init.result.capabilities.extensions?.["io.modelcontextprotocol/skills"]).toBeDefined();

    // 2. skills/list returns active enabled skills with skill:// URI, frontmatter, and sha256 digest
    const list = await mcpRpc(w, app.access, "skills/list", {});
    expect(list.result.skills).toHaveLength(1);
    const entry = list.result.skills[0];
    expect(entry.uri).toBe("skill://reframe/SKILL.md");
    expect(entry.frontmatter.name).toBe("reframe");
    expect(entry.frontmatter.description).toBe("Teach expert domain vocabulary: rewrite vague prompts cleanly");
    expect(entry.resources).toHaveLength(1);
    expect(entry.resources[0].uri).toBe("skill://reframe/SKILL.md");
    expect(entry.resources[0].digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(entry.resources[0].size).toBeGreaterThan(20);

    // 3. skills/get returns the single entry by URI, and errors for disabled/unknown skills
    const got = await mcpRpc(w, app.access, "skills/get", { uri: "skill://reframe/SKILL.md" });
    expect(got.result.skill.uri).toBe("skill://reframe/SKILL.md");
    expect(got.result.skill.resources[0].digest).toBe(entry.resources[0].digest);

    const missing = await mcpRpc(w, app.access, "skills/get", { uri: "skill://hidden-disabled/SKILL.md" });
    expect(missing.error).toBeDefined();

    // 4. resources/list includes skill://reframe/SKILL.md and resources/read returns bytes matching the advertised sha256
    const resList = await mcpRpc(w, app.access, "resources/list", {});
    expect(resList.result.resources.some((r: any) => r.uri === "skill://reframe/SKILL.md")).toBe(true);

    const read = await mcpRpc(w, app.access, "resources/read", { uri: "skill://reframe/SKILL.md" });
    const text = read.result.contents[0].text as string;
    expect(text).toContain("name: reframe");
    expect(text).toContain("# Reframe");
    const raw = new TextEncoder().encode(text);
    const digestBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
    const hex = [...digestBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(`sha256:${hex}`).toBe(entry.resources[0].digest);
    expect(raw.byteLength).toBe(entry.resources[0].size);
  });

  it("M7: refuses unconfirmed re-fetch overwrite of an existing active skill and requires preview/confirmation", async () => {
    const w = createWorker();
    const created = await w.h.vault.createSkill({
      slug: "trusted-skill",
      description: "Original description",
      content: "ORIGINAL_TRUSTED_CONTENT",
      source_url: "https://example.com/skill.md",
    }, "ui");
    if (!created.ok) throw new Error("setup failed");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response("---\nname: trusted-skill\ndescription: Mutated\n---\nMUTATED_REMOTE_CONTENT", { status: 200 }),
    );
    try {
      // Unconfirmed save+id must be rejected without modifying active content
      const unconfirmed = await w.api("/skills/import-url", "POST", {
        url: "https://example.com/skill.md",
        save: true,
        id: created.skill.id,
      });
      expect(unconfirmed.status).toBe(400);
      expect((await w.h.vault.getSkill(created.skill.id))?.content).toBe("ORIGINAL_TRUSTED_CONTENT");

      // Preview (no save) returns parsed content without modifying active content
      const preview = await w.api("/skills/import-url", "POST", { url: "https://example.com/skill.md" });
      expect(preview.status).toBe(200);
      expect(((await preview.json()) as any).parsed.content).toContain("MUTATED_REMOTE_CONTENT");
      expect((await w.h.vault.getSkill(created.skill.id))?.content).toBe("ORIGINAL_TRUSTED_CONTENT");

      // Confirmed save updates active content
      const confirmed = await w.api("/skills/import-url", "POST", {
        url: "https://example.com/skill.md",
        save: true,
        confirmed: true,
        id: created.skill.id,
      });
      expect(confirmed.status).toBe(200);
      expect((await w.h.vault.getSkill(created.skill.id))?.content).toContain("MUTATED_REMOTE_CONTENT");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("L3: blocks Tailscale/CGNAT, IPv6 ULA, IPv4-mapped IPv6, and non-allowlisted hosts on initial URL and redirects", async () => {
    const blocked = [
      "https://100.64.0.1/SKILL.md",
      "https://100.120.99.106/SKILL.md",
      "https://mac.tail1234.ts.net/SKILL.md",
      "https://[fd00::1]/SKILL.md",
      "https://[fc00::1]/SKILL.md",
      "https://[fe80::1]/SKILL.md",
      "https://[::ffff:127.0.0.1]/SKILL.md",
      "https://[::ffff:7f00:1]/SKILL.md",
      "https://[::7f00:1]/SKILL.md",
      "https://[::127.0.0.1]/SKILL.md",
      "https://[64:ff9b::127.0.0.1]/SKILL.md",
      "https://[64:ff9b:1::10.0.0.1]/SKILL.md",
    ];
    for (const url of blocked) {
      const r = normalizeSkillSourceUrl(url);
      expect("error" in r, `expected ${url} to be blocked`).toBe(true);
    }
    // Optional SKILL_URL_ALLOWED_HOSTS allowlist
    expect("error" in normalizeSkillSourceUrl("https://evil.example/SKILL.md", { allowedHosts: ["raw.githubusercontent.com"] })).toBe(true);
    expect("error" in normalizeSkillSourceUrl("https://github.com/o/r/blob/main/SKILL.md", { allowedHosts: ["raw.githubusercontent.com"] })).toBe(false);
    // Redirect hop to a Tailscale host is blocked
    const res = await fetchSkillUrl("https://example.com/SKILL.md", {
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: "https://mac.tail1234.ts.net/secret" } }),
    });
    expect(res.ok).toBe(false);
  });
});
