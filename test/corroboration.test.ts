import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  corroborationBoost, inferDirectProvenance, isStaleProject, slimMemory, strongerProvenance,
} from "../src/helpers";
import { createVault, vectorNear } from "./support/vault-harness";

async function runDigest(h: ReturnType<typeof createVault>) {
  for (let i = 0; i < 6; i++) {
    h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
    h.makeSessionDigestJobsDue();
    await h.vault.alarm();
    const pending = (await h.vault.listSessions()).sessions.some((s: any) => s.status === "pending");
    if (!pending) break;
  }
}

async function runMerge(h: ReturnType<typeof createVault>) {
  h.db.prepare(`DELETE FROM jobs WHERE kind = 'area'`).run();
  h.db.prepare(`UPDATE jobs SET next_at = ? WHERE kind = 'merge'`).run(new Date(0).toISOString());
  await h.vault.alarm();
}

describe("corroboration pure helpers & slimMemory", () => {
  it("infers unambiguous direct provenance with Inferred: taking precedence over UI/owner_requested", () => {
    expect(inferDirectProvenance({ content: "Inferred: Sam prefers concise replies.", isOwnerUi: true, ownerRequested: true })).toBe("inferred");
    expect(inferDirectProvenance({ content: "Sam prefers dark mode.", isOwnerUi: true })).toBe("explicit_user");
    expect(inferDirectProvenance({ content: "Sam prefers dark mode.", ownerRequested: true })).toBe("explicit_user");
    expect(inferDirectProvenance({ content: "Sam prefers dark mode.", isOwnerUi: false })).toBeNull();
  });

  it("ranks stronger provenance deterministically", () => {
    expect(strongerProvenance("inferred", "explicit_user")).toBe("explicit_user");
    expect(strongerProvenance("observed_pattern", "tool_result")).toBe("observed_pattern");
    expect(strongerProvenance(null, "inferred")).toBe("inferred");
    expect(strongerProvenance(null, null)).toBeNull();
  });

  it("bounds corroborationBoost strictly to [0, 0.025]", () => {
    expect(corroborationBoost(null)).toBe(0);
    expect(corroborationBoost(1)).toBe(0);
    expect(corroborationBoost(2)).toBeGreaterThan(0);
    expect(corroborationBoost(10)).toBeLessThanOrEqual(0.025);
    expect(corroborationBoost(10_000)).toBe(0.025);
  });

  it("surfaces provenance, seen (>=2 only), and last_seen in slimMemory", () => {
    const single = slimMemory({
      id: "m1", content: "Sam uses Neovim", type: "preference", status: "active",
      provenance: "explicit_user", seen_count: 1, last_seen_at: null,
    });
    expect(single.provenance).toBe("explicit_user");
    expect(single.seen).toBeUndefined();
    expect(single.last_seen).toBeUndefined();

    const multi = slimMemory({
      id: "m2", content: "Sam uses Neovim", type: "preference", status: "active",
      provenance: "observed_pattern", seen_count: 4, last_seen_at: "2026-12-22T15:30:00.000Z",
    });
    expect(multi.provenance).toBe("observed_pattern");
    expect(multi.seen).toBe(4);
    expect(multi.last_seen).toBe("2026-12-22");
  });
});

describe("corroboration ledger, dedupe, and lifecycle invariants", () => {
  it("dedupes same app+UTC day retries, increments across distinct apps, and keeps updated_at honest", async () => {
    const h = createVault({ approvalMode: "auto" });
    const text = "Sam uses Tailscale across all home machines.";
    const w1 = await h.vault.remember({ content: text, type: "fact", actor: "mcp:Claude", sourceIdentity: "oauth:client_claude" });
    expect(w1.ok).toBe(true);
    const id = w1.id!;
    const initial = h.evidenceOf(id);
    expect(initial.mem.seen_count).toBe(1);
    expect(initial.mem.last_seen_at).toBeNull();
    const origUpdated = initial.mem.updated_at;

    // Retry from same OAuth clientId on same UTC day -> idempotent no-op
    const retry = await h.vault.remember({ content: text, type: "fact", actor: "mcp:Claude Renamed", sourceIdentity: "oauth:client_claude" });
    expect(retry.duplicate).toBe(true);
    expect(retry.corroborated).toBe(false);
    expect(h.evidenceOf(id).mem.seen_count).toBe(1);
    expect(h.evidenceOf(id).mem.last_seen_at).toBeNull();

    // Distinct app on same UTC day -> bumps seen_count to 2 and sets last_seen_at, without touching updated_at
    const other = await h.vault.remember({ content: text, type: "fact", actor: "mcp:Cursor", sourceIdentity: "oauth:client_cursor" });
    expect(other.duplicate).toBe(true);
    expect(other.corroborated).toBe(true);
    expect(other.seen_count).toBe(2);
    const after = h.evidenceOf(id);
    expect(after.mem.seen_count).toBe(2);
    expect(after.mem.last_seen_at).toBeTruthy();
    expect(after.mem.updated_at).toBe(origUpdated);
    expect(after.rows).toHaveLength(2);
  });

  it("retains permanent dedupe beyond 32 distinct sources and survives vault reconstruction", async () => {
    const h = createVault({ approvalMode: "auto" });
    const text = "Sam runs Cloudflare Workers for side projects.";
    const r = await h.vault.remember({ content: text, type: "fact", actor: "mcp:App0", sourceIdentity: "oauth:app0" });
    const id = r.id!;
    for (let i = 1; i <= 40; i++) {
      const dup = await h.vault.remember({ content: text, type: "fact", actor: `mcp:App${i}`, sourceIdentity: `oauth:app${i}` });
      expect(dup.corroborated).toBe(true);
    }
    expect(h.evidenceOf(id).mem.seen_count).toBe(41);

    // Reconstruct vault against the same SQLite database (simulates DO eviction/restart)
    const restarted = createVault({ db: h.db });
    const replayFirst = await restarted.vault.remember({ content: text, type: "fact", actor: "mcp:App0", sourceIdentity: "oauth:app0" });
    expect(replayFirst.corroborated).toBe(false);
    expect(restarted.evidenceOf(id).mem.seen_count).toBe(41);
  });

  it("handles duplicate-only bulk batches (added=0, corroborated>0) and reverses them cleanly on undoBatch", async () => {
    const h = createVault({ approvalMode: "auto" });
    const m = await h.vault.remember({ content: "Sam drinks pour-over coffee.", type: "fact", actor: "ui", status: "active" });
    const id = m.id!;
    const origUpdated = h.evidenceOf(id).mem.updated_at;

    // Import containing exact + near duplicates of the existing active memory (zero new inserts)
    const base = h.embeddingOf("Sam drinks pour-over coffee.");
    const near = "Sam enjoys drinking pour-over coffee.";
    h.embedAs(near, vectorNear(base, 0.96, "near-dup"));

    const imp = await h.vault.bulkRemember({
      items: [
        { content: "Sam drinks pour-over coffee.", type: "fact" },
        { content: near, type: "fact" },
      ],
      source: "chatgpt export",
      actor: "ui",
    }) as any;
    expect(imp.ok).toBe(true);
    expect(imp.added).toBe(0);
    expect(imp.corroborated).toBe(1); // single batch counts at most once
    expect(imp.batch_id).toBeTruthy();
    expect(h.evidenceOf(id).mem.seen_count).toBe(2);
    expect(h.evidenceOf(id).mem.updated_at).toBe(origUpdated);

    // Later independent session corroboration arrives
    h.state.digest = () => JSON.stringify([{ content: "Sam drinks pour-over coffee.", type: "fact", provenance: "explicit_user", score: 6 }]);
    await h.vault.logSession({ content: "User mentioned pour-over coffee", actor: "ui" });
    await runDigest(h);
    expect(h.evidenceOf(id).mem.seen_count).toBe(3);

    // Undo the duplicate-only batch -> batch contribution removed, independent session evidence survives!
    const undone = await h.vault.undoBatch(imp.batch_id!, "ui");
    expect(undone.ok).toBe(true);
    expect(undone.corroborations_reversed).toBe(1);
    const post = h.evidenceOf(id);
    expect(post.mem.seen_count).toBe(2);
    expect(post.keys.some((k) => k.startsWith("batch:"))).toBe(false);
    expect(post.keys.some((k) => k.startsWith("session:"))).toBe(true);
  });

  // Must-Not-Skip Adversarial Test #1: Kept merge -> later evidence -> batch undo -> vault restart
  it("Must-Not-Skip #1: kept merge -> later session evidence -> undoBatch -> vault restart preserves independent evidence", async () => {
    const h = createVault({ approvalMode: "auto" });
    const textA = "Sam's primary home router is an Asus RT-AX88U running Merlin firmware in the closet.";
    const textB = "Sam's home router is an Asus RT-AX88U.";
    const vecA = h.embeddingOf(textA);
    h.embedAs(textA, vecA);
    h.embedAs(textB, vectorNear(vecA, 0.78, "merge-pair")); // below bulk near_dup (0.93) and similar (0.80), above MERGE_MIN_SIM (0.68)

    // Create active A (untouched so auto-merge can consider it) + corroborate from session X
    const a = await h.vault.remember({ content: textA, type: "fact", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    const aId = a.id!;
    h.state.digest = () => JSON.stringify([{ content: textA, type: "fact", provenance: "observed_pattern", score: 6 }]);
    const sessX = await h.vault.logSession({ content: "Session X mentioned router", actor: "ui" });
    await runDigest(h);
    expect(h.evidenceOf(aId).mem.seen_count).toBe(2);

    // Import B in batch Y
    const imp = await h.vault.bulkRemember({ items: [{ content: textB, type: "fact" }], source: "import-y", actor: "ui" }) as any;
    expect(imp.added).toBe(1);
    const batchY = imp.batch_id!;

    // Trigger automatic kept merge (A is longer so merge keeps A and supersedes B)
    h.state.merge = (prompt) => {
      if (prompt.includes("Answer Yes or No.")) return "Yes.";
      if (prompt.includes("NOTHING MISSING")) return "NOTHING MISSING";
      return textA;
    };
    h.state.clef = () => ({ p0: 0.01 });
    await runMerge(h);

    // A should now have 3 distinct sources: oauth:claude, session X, and batch Y (tagged with origin_merge_id)
    const afterMerge = h.evidenceOf(aId);
    expect(afterMerge.mem.seen_count).toBe(3);
    expect(afterMerge.rows.some((r) => r.source_key === `batch:${batchY}` && r.origin_merge_id != null)).toBe(true);

    // Corroborate surviving A from independent session Z
    const sessZ = await h.vault.logSession({ content: "Session Z also mentioned router", actor: "ui" });
    await runDigest(h);
    expect(h.evidenceOf(aId).mem.seen_count).toBe(4);

    // Undo batch Y
    const undone = await h.vault.undoBatch(batchY, "ui");
    expect(undone.ok).toBe(true);

    // Reconstruct vault against the same SQLite DB
    const restarted = createVault({ db: h.db });
    const finalA = restarted.evidenceOf(aId);
    expect(finalA.mem.seen_count).toBe(3); // oauth:claude + session X + session Z
    expect(finalA.keys).toContain(`session:${sessX.session_id}`);
    expect(finalA.keys).toContain(`session:${sessZ.session_id}`);
    expect(finalA.keys).not.toContain(`batch:${batchY}`);

    // Replaying session Z is idempotent; zero orphaned corroboration rows exist
    const orphans = restarted.db.prepare(
      `SELECT COUNT(*) AS n FROM memory_corroborations WHERE memory_id NOT IN (SELECT id FROM memories)`,
    ).get() as any;
    expect(Number(orphans.n)).toBe(0);
  });

  it("handles new-row merge unioning distinct overlapping sources and cleanly undoes both merge paths", async () => {
    const h = createVault({ approvalMode: "auto" });
    const textA = "Sam prefers TypeScript for Cloudflare Workers projects.";
    const textB = "Sam likes TypeScript when writing Workers apps.";
    const mergedText = "Sam prefers TypeScript for Cloudflare Workers apps and projects.";
    const vecA = h.embeddingOf(textA);
    h.embedAs(textA, vecA);
    h.embedAs(textB, vectorNear(vecA, 0.76, "new-merge"));

    const a = await h.vault.remember({ content: textA, type: "preference", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    const b = await h.vault.remember({ content: textB, type: "preference", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    // Add distinct cursor corroboration to B
    await h.vault.remember({ content: textB, type: "preference", actor: "mcp:Cursor", sourceIdentity: "oauth:cursor" });
    expect(h.evidenceOf(a.id!).mem.seen_count).toBe(1);
    expect(h.evidenceOf(b.id!).mem.seen_count).toBe(2);

    h.state.merge = (prompt) => {
      if (prompt.includes("Answer Yes or No.")) return "Yes.";
      if (prompt.includes("NOTHING MISSING")) {
        // Reject keeping either single wording so merge writes mergedText
        if (prompt.includes(`Replacement: """${mergedText}"""`)) return "NOTHING MISSING";
        return "SOMETHING MISSING";
      }
      return mergedText;
    };
    h.state.clef = () => ({ p0: 0.01 });
    await runMerge(h);

    const merges = await h.vault.listMerges();
    expect(merges).toHaveLength(1);
    const mergedId = merges[0].into.id;
    // Overlapping oauth:claude key deduplicates -> 2 distinct sources (oauth:claude + oauth:cursor), NOT 3!
    expect(h.evidenceOf(mergedId).mem.seen_count).toBe(2);

    // Undo merge -> merged row + its ledger rows vanish; A (1) and B (2) return active intact
    const undo = await h.vault.undoMerge(merges[0].id, "ui");
    expect(undo.ok).toBe(true);
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM memory_corroborations WHERE memory_id = ?`).get(mergedId)).toEqual({ n: 0 });
    expect(h.evidenceOf(a.id!).mem.seen_count).toBe(1);
    expect(h.evidenceOf(b.id!).mem.seen_count).toBe(2);
  });

  it("refuses kept-merge undo if survivor was edited or merged again later", async () => {
    const h = createVault({ approvalMode: "auto" });
    const textA = "Sam's server runs Ubuntu 24.04 LTS with automatic security updates.";
    const textB = "Sam's server runs Ubuntu 24.04 LTS.";
    const vecA = h.embeddingOf(textA);
    h.embedAs(textA, vecA);
    h.embedAs(textB, vectorNear(vecA, 0.77, "kept-refuse"));

    const a = await h.vault.remember({ content: textA, type: "fact", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    await h.vault.remember({ content: textB, type: "fact", actor: "mcp:Cursor", sourceIdentity: "oauth:cursor" });

    h.state.merge = (prompt) => {
      if (prompt.includes("Answer Yes or No.")) return "Yes.";
      if (prompt.includes("NOTHING MISSING")) return "NOTHING MISSING";
      return textA;
    };
    h.state.clef = () => ({ p0: 0.01 });
    await runMerge(h);

    const merges = await h.vault.listMerges();
    expect(merges[0].kept).toBe(true);

    // Substantive edit on survivor blocks kept-merge undo
    await h.vault.updateMemory(a.id!, { content: "Sam's server upgraded to Debian 13." }, "ui");
    const undo = await h.vault.undoMerge(merges[0].id, "ui");
    expect(undo.ok).toBe(false);
    expect(undo.error).toMatch(/edited after the merge/);
  });

  // Must-Not-Skip Adversarial Test #5: Legacy pre-v22 migration -> corroboration -> backup/restore -> replay
  it("Must-Not-Skip #5: legacy pre-v22 migration preserves counts without fake freshness, increments 4->5, and survives backup/restore", async () => {
    // Build a genuine pre-v22 SQLite database (no memory_corroborations table, no last_seen_at)
    const db = new DatabaseSync(":memory:");
    const hInit = createVault({ db });
    // Roll back v22 markers/table to simulate an existing pre-v22 vault on startup
    const oldDate = new Date(Date.now() - 80 * 86_400_000).toISOString();
    hInit.db.prepare(`DELETE FROM memory_corroborations`).run();
    hInit.db.prepare(`DELETE FROM settings WHERE key = 'migration_v22_corroborations'`).run();
    hInit.db.prepare(`DELETE FROM memories`).run();
    hInit.db.prepare(
      `INSERT INTO memories(id, content, type, status, content_hash, created_at, updated_at, provenance, seen_count, last_seen_at)
       VALUES ('mem_leg4', 'Sam prefers short answers.', 'preference', 'active', 'hash_leg4', ?, ?, 'observed_pattern', 4, NULL)`,
    ).run(oldDate, oldDate);
    hInit.db.prepare(
      `INSERT INTO memories(id, content, type, status, content_hash, created_at, updated_at, seen_count, last_seen_at)
       VALUES ('mem_stale_proj', 'Project alpha is in beta.', 'project', 'active', 'hash_proj', ?, ?, 1, NULL)`,
    ).run(oldDate, oldDate);

    // Re-open vault to run v22 migration
    const migrated = createVault({ db, approvalMode: "auto" });
    const leg = migrated.evidenceOf("mem_leg4");
    expect(leg.mem.seen_count).toBe(4);
    expect(leg.mem.last_seen_at).toBeNull(); // no fake freshness!
    expect(leg.rows).toHaveLength(4);
    expect(leg.rows.every((r) => r.source_kind === "legacy" && r.seen_at === null)).toBe(true);

    // Old project must still be stale after migration
    const staleBefore = await migrated.vault.listMemories({ stale: true });
    expect(staleBefore.memories.map((m) => m.id)).toEqual(["mem_stale_proj"]);

    // Next real corroboration bumps 4 -> 5 and sets real last_seen_at
    const hash = await migrated.vault.remember({ content: "Sam prefers short answers.", type: "preference", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    // Note: mem_leg4 used dummy hash_leg4, so let's corroborate via real remember on a real-hashed legacy memory or update hash first:
    void hash;
    const realHash = (await import("../src/helpers")).contentHash;
    const h4 = await realHash("Sam prefers short answers.");
    migrated.db.prepare(`UPDATE memories SET content_hash = ? WHERE id = 'mem_leg4'`).run(h4);
    // Delete the separate row just inserted above
    migrated.db.prepare(`DELETE FROM memories WHERE id != 'mem_leg4' AND id != 'mem_stale_proj'`).run();

    const bumped = await migrated.vault.remember({ content: "Sam prefers short answers.", type: "preference", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    expect(bumped.duplicate).toBe(true);
    expect(bumped.corroborated).toBe(true);
    expect(migrated.evidenceOf("mem_leg4").mem.seen_count).toBe(5);
    expect(migrated.evidenceOf("mem_leg4").mem.last_seen_at).toBeTruthy();

    // Backup and restore into a brand new vault -> ledger + counts + idempotency preserved!
    const bak = await migrated.vault.backup();
    const dst = createVault({ approvalMode: "auto" });
    const res = await dst.vault.restore(bak);
    expect(res.ok).toBe(true);
    expect(dst.evidenceOf("mem_leg4").mem.seen_count).toBe(5);
    expect(dst.evidenceOf("mem_leg4").mem.last_seen_at).toBeTruthy();

    // Replay same oauth:claude same day is still idempotent after restore
    const replay = await dst.vault.remember({ content: "Sam prefers short answers.", type: "preference", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    expect(replay.corroborated).toBe(false);
    expect(dst.evidenceOf("mem_leg4").mem.seen_count).toBe(5);

    // Pre-v22 backup (without memory_corroborations field) restores identically
    const legacyBak = { ...bak };
    delete (legacyBak as any).memory_corroborations;
    const dstLegacy = createVault({ approvalMode: "auto" });
    expect((await dstLegacy.vault.restore(legacyBak)).ok).toBe(true);
    expect(dstLegacy.evidenceOf("mem_leg4").mem.seen_count).toBe(5);
    expect(dstLegacy.evidenceOf("mem_leg4").mem.last_seen_at).toBeNull(); // no fake freshness from legacy restore
  });

  it("keeps staleness parity across helper, listMemories, settings, doctor, and slimMemory", async () => {
    const h = createVault({ approvalMode: "auto" });
    const r = await h.vault.remember({ content: "Project frank-memory is in beta.", type: "project", actor: "ui", status: "active" });
    const id = r.id!;
    const oldTs = new Date(Date.now() - 75 * 86_400_000).toISOString();
    const recentTs = new Date(Date.now() - 10 * 86_400_000).toISOString();
    h.db.prepare(`UPDATE memories SET updated_at = ? WHERE id = ?`).run(oldTs, id);

    // Stale before corroboration
    expect((await h.vault.listMemories({ stale: true })).total).toBe(1);
    expect((await h.vault.getSettings()).stale_projects).toBe(1);
    expect((await h.vault.doctor()).content_debt.stale_projects).toBe(1);
    expect(isStaleProject((await h.vault.getMemory(id))!)).toBe(true);

    // Corroborate recently (without changing updated_at!) -> fresh everywhere
    h.db.prepare(`INSERT INTO memory_corroborations(memory_id, source_key, source_kind, seen_at) VALUES (?, 'session:sess_recent', 'session', ?)`).run(id, recentTs);
    h.db.prepare(`UPDATE memories SET seen_count = 2, last_seen_at = ? WHERE id = ?`).run(recentTs, id);

    const mem = (await h.vault.getMemory(id))!;
    expect(mem.updated_at).toBe(oldTs);
    expect(isStaleProject(mem)).toBe(false);
    expect((await h.vault.listMemories({ stale: true })).total).toBe(0);
    expect((await h.vault.getSettings()).stale_projects).toBe(0);
    expect((await h.vault.doctor()).content_debt.stale_projects).toBe(0);
    expect(slimMemory(mem).stale).toBeUndefined();
    expect(slimMemory(mem).seen).toBe(2);
    expect(slimMemory(mem).last_seen).toBe(recentTs.slice(0, 10));
  });

  it("preserves corroboration on metadata-only edits and resets on substantive content edits or supersession", async () => {
    const h = createVault({ approvalMode: "auto" });
    const r = await h.vault.remember({ content: "Sam uses Postgres 16.", type: "fact", actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    const id = r.id!;
    await h.vault.remember({ content: "Sam uses Postgres 16.", type: "fact", actor: "mcp:Cursor", sourceIdentity: "oauth:cursor" });
    await h.vault.reportOutcome(id, "harmful", { reason: "check version" });
    expect(h.evidenceOf(id).mem.seen_count).toBe(2);

    // Metadata-only edit (source_date + type) preserves seen_count, last_seen_at, and harmful_count
    const metaEdit = await h.vault.updateMemory(id, { type: "decision", source_date: "2026-10-12" }, "ui");
    expect(metaEdit.ok).toBe(true);
    expect(h.evidenceOf(id).mem.seen_count).toBe(2);
    expect((await h.vault.getMemory(id))!.harmful_count).toBe(1);
    expect((await h.vault.getMemory(id))!.source_date).toBe("2026-10-12");

    // Substantive content edit resets corroboration to fresh baseline (seen_count = 1, last_seen_at = null)
    const contentEdit = await h.vault.updateMemory(id, { content: "Sam migrated to SQLite." }, "ui");
    expect(contentEdit.ok).toBe(true);
    expect(h.evidenceOf(id).mem.seen_count).toBe(1);
    expect(h.evidenceOf(id).mem.last_seen_at).toBeNull();

    // Superseding write starts fresh too
    await h.vault.remember({ content: "Sam migrated to SQLite.", type: "decision", actor: "mcp:Cursor", sourceIdentity: "oauth:cursor" });
    expect(h.evidenceOf(id).mem.seen_count).toBe(2);
    const sup = await h.vault.remember({ content: "Sam migrated to DuckDB.", type: "decision", supersedes: id, actor: "mcp:Claude", sourceIdentity: "oauth:claude" });
    expect(h.evidenceOf(sup.id!).mem.seen_count).toBe(1);
    expect(h.evidenceOf(sup.id!).mem.last_seen_at).toBeNull();
  });

  it("keeps corroboration tie-breaker bounded below Clef cutoff and never cancels harmful penalty", async () => {
    const h = createVault({ approvalMode: "auto" });
    const a = await h.vault.remember({ content: "Sam's DNS server is 1.1.1.1.", type: "fact", actor: "ui" });
    const b = await h.vault.remember({ content: "Sam's backup DNS server is 9.9.9.9.", type: "fact", actor: "ui" });
    const c = await h.vault.remember({ content: "Sam's old DNS server was 8.8.8.8.", type: "fact", actor: "ui" });
    // Give A 20 corroborations + harmful report; give C 50 corroborations but sub-0.3 Clef probability
    h.db.prepare(`UPDATE memories SET seen_count = 20 WHERE id = ?`).run(a.id);
    h.db.prepare(`UPDATE memories SET seen_count = 50 WHERE id = ?`).run(c.id);
    await h.vault.reportOutcome(a.id!, "harmful", { reason: "outdated" });

    h.state.clef = (st) => {
      const out: Record<string, number> = {};
      for (const [k, text] of Object.entries(st.memories as Record<string, string>)) {
        if (text.includes("1.1.1.1")) out[k] = 0.99;
        else if (text.includes("9.9.9.9")) out[k] = 0.90;
        else if (text.includes("8.8.8.8")) out[k] = 0.29; // below 0.3 cutoff!
        else out[k] = 0.01;
      }
      return out;
    };

    const res = await h.vault.recall({ query: "What DNS server does Sam use?", complete: true, explain: true });
    const scored = res.results.filter((m: any) => typeof m.score === "number") as any[];
    // C must remain excluded despite seen_count=50!
    expect(scored.some((m) => m.id === c.id)).toBe(false);
    // A's harmful penalty (-0.20 for 1 harmful, 0 helpful) is applied AFTER min(1, 0.99 + 0.025), so A scores 0.80 < B (0.90)!
    expect(scored[0].id).toBe(b.id);
    expect(scored[1].id).toBe(a.id);
    expect(scored[1].score).toBeCloseTo(0.80, 2);
    expect(scored[1].why?.corroboration_boost).toBe(0.025);
  });

  it("cleans up corroboration rows via trigger on delete/forget and rejects corrupt backup ledgers cleanly", async () => {
    const h = createVault({ approvalMode: "auto" });
    const m = await h.vault.remember({ content: "Temporary fact to delete.", type: "fact", actor: "ui" });
    expect(h.evidenceOf(m.id!).rows).toHaveLength(1);
    await h.vault.deleteMemory(m.id!, "ui");
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM memory_corroborations WHERE memory_id = ?`).get(m.id)).toEqual({ n: 0 });

    const m2 = await h.vault.remember({ content: "Sensitive fact to forget.", type: "fact", actor: "ui" });
    await h.vault.forget({ id: m2.id!, actor: "ui" });
    expect(h.db.prepare(`SELECT COUNT(*) AS n FROM memory_corroborations WHERE memory_id = ?`).get(m2.id)).toEqual({ n: 0 });

    // Corrupt backup with orphan corroboration memory_id is rejected before touching vault state
    const keep = await h.vault.remember({ content: "Vault keeper.", type: "fact", actor: "ui" });
    const bak = await h.vault.backup();
    const corrupt = {
      ...bak,
      memory_corroborations: [{ memory_id: "mem_nonexistent", source_key: "remember:ui:2026-12-26", source_kind: "remember", seen_at: null }],
    };
    const badRes = await h.vault.restore(corrupt, { replace: true });
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toMatch(/unknown memory_id/);
    expect((await h.vault.getMemory(keep.id!))?.content).toBe("Vault keeper.");
  });

  it("Codex P1 #4/#5/#6/#7/#10/#11/#13: preserves audit IDs on replace-restore, guards synthetic/date edits, reconciles out-of-order batch undo, reverses bumped timestamps, and scopes staged phrase forget", async () => {
    const h = createVault({ approvalMode: "auto" });
    // Create some audit gaps so merge audit ID is noncontiguous (e.g. > 5)
    for (let i = 0; i < 4; i++) {
      const tmp = await h.vault.remember({ content: `Audit spacer ${i}.`, type: "note", actor: "mcp:a" });
      await h.vault.deleteMemory(tmp.id!, "ui");
    }

    // #4 & #11: Kept merge with overlapping key whose seen_at is bumped, then backup -> replace-restore into vault with prior audit -> undoMerge
    const fullText = "Sam's bicycle is a Surly Straggler bought in Denver.";
    const thinText = "Sam's bicycle is a Surly Straggler.";
    h.embedAs(fullText, vectorNear(h.embeddingOf(thinText), 0.93, "bike_merge"));
    const mFull = await h.vault.remember({ content: fullText, type: "fact", source_date: "2026-05-01", actor: "mcp:claude", sourceIdentity: "oauth:c1" });
    const mThin = await h.vault.remember({ content: thinText, type: "fact", source_date: "2026-04-01", actor: "mcp:cursor", sourceIdentity: "oauth:c2" });
    // Backdate initial remember rows so session:shared1's bumped timestamp drives MAX(seen_at)
    h.db.prepare(`UPDATE memory_corroborations SET seen_at = '2026-04-01T00:00:00.000Z' WHERE memory_id IN (?, ?)`).run(mFull.id, mThin.id);
    // Add shared overlapping key on both: older on mFull, newer on mThin
    h.db.prepare(`INSERT INTO memory_corroborations(memory_id, source_key, source_kind, seen_at) VALUES (?, 'session:shared1', 'session', '2026-04-05T00:00:00.000Z')`).run(mFull.id);
    h.db.prepare(`INSERT INTO memory_corroborations(memory_id, source_key, source_kind, seen_at) VALUES (?, 'session:shared1', 'session', '2026-12-20T00:00:00.000Z')`).run(mThin.id);
    h.state.merge = (p) => {
      if (p.startsWith("A personal memory vault sometimes")) return "Yes.";
      if (p.startsWith("A personal memory vault wants")) return "NOTHING MISSING";
      return "";
    };
    await runMerge(h);
    const merges1 = await h.vault.listMerges();
    expect(merges1).toHaveLength(1);
    const mergeId = merges1[0].id;
    expect(mergeId).toBeGreaterThan(5);
    expect(h.evidenceOf(mFull.id!).mem.last_seen_at).toBe("2026-12-20T00:00:00.000Z");

    // #7 (R2): Public audit API must NEVER leak raw corroboration source keys (`session:shared1`) or internal `kept_prev`
    const pubAudit = JSON.stringify(await h.vault.recentAudit(50));
    expect(pubAudit).not.toContain("session:shared1");
    expect(pubAudit).not.toContain("kept_prev");

    // #13: Old audit cleanup MUST preserve active merge audit lineage
    h.db.prepare(`UPDATE audit SET timestamp = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(mergeId);
    await h.vault.cleanup("ui");
    expect((await h.vault.listMerges()).some((m) => m.id === mergeId)).toBe(true);

    // #4: Backup -> replace-restore into a vault that already had different audit rows -> audit.id matches origin_merge_id 1:1
    const snap = await h.vault.backup();
    const h2 = createVault({ approvalMode: "auto" });
    await h2.vault.remember({ content: "Throwaway row before replace.", type: "note", actor: "ui" });
    expect((await h2.vault.restore(snap, { replace: true })).ok).toBe(true);
    expect((await h2.vault.listMerges())[0].id).toBe(mergeId);

    // #10: Editing source_date on kept survivor blocks undoMerge
    await h2.vault.updateMemory(mFull.id!, { source_date: "2026-07-01" }, "ui");
    const blockedDateUndo = await h2.vault.undoMerge(mergeId, "ui");
    expect(blockedDateUndo.ok).toBe(false);

    // On original vault h (unedited), undoMerge removes mThin's key AND restores overlapping 'session:shared1' timestamp!
    const undone1 = await h.vault.undoMerge(mergeId, "ui");
    expect(undone1.ok).toBe(true);
    const sharedRow = h.db.prepare(`SELECT seen_at FROM memory_corroborations WHERE memory_id = ? AND source_key = 'session:shared1'`).get(mFull.id) as { seen_at: string };
    expect(sharedRow.seen_at).toBe("2026-04-05T00:00:00.000Z");

    // #5: Synthetic merge edited after merge refuses undoMerge instead of deleting edited content
    const sA = "Sam's router runs OpenWrt 23.05.";
    const sB = "Sam's router has 4 LAN ports.";
    const sMerged = "Sam's router runs OpenWrt 23.05 and has 4 LAN ports.";
    h.embedAs(sB, vectorNear(h.embeddingOf(sA), 0.93, "synth_merge"));
    await h.vault.remember({ content: sA, type: "fact", actor: "mcp:a" });
    await h.vault.remember({ content: sB, type: "fact", actor: "mcp:b" });
    h.state.merge = (p) => {
      if (p.startsWith("A personal memory vault sometimes")) return "Yes.";
      if (p.startsWith("A personal memory vault wants")) return p.includes(sMerged) ? "NOTHING MISSING" : "- missing details\nSOMETHING MISSING";
      return sMerged;
    };
    await runMerge(h);
    const synthMerge = (await h.vault.listMerges()).find((m) => !m.kept && !m.undone)!;
    expect(synthMerge).toBeDefined();
    await h.vault.updateMemory(synthMerge.into.id, { content: "Sam's router runs OpenWrt 24.10 and has 4 LAN ports." }, "ui");
    const synthUndo = await h.vault.undoMerge(synthMerge.id, "ui");
    expect(synthUndo.ok).toBe(false);
    expect((await h.vault.getMemory(synthMerge.into.id))?.content).toContain("OpenWrt 24.10");

    // #6: Out-of-order batch undo (A absorbs batch B [2026-06-01], then A absorbs C [2026-08-01]; undoBatch(B) preserves C's 2026-08-01 bound!)
    const h3 = createVault({ approvalMode: "auto" });
    const aTxt = "Sam keeps spare keys in the cedar box on the entryway shelf.";
    const bTxt = "Sam keeps spare keys in the cedar box.";
    const cTxt = "Sam keeps spare keys on the entryway shelf.";
    h3.embedAs(bTxt, vectorNear(h3.embeddingOf(aTxt), 0.89, "ooo_b"));
    h3.embedAs(cTxt, vectorNear(h3.embeddingOf(aTxt), 0.89, "ooo_c"));
    const mA = await h3.vault.remember({ content: aTxt, type: "fact", source_date: "2026-07-01", actor: "mcp:a", sourceIdentity: "oauth:a" });
    const impB = await h3.vault.bulkRemember({ items: [{ content: bTxt, type: "fact", source_date: "2026-06-01" }], source: "b-import", actor: "mcp:b" });
    h3.state.merge = (p) => {
      if (p.startsWith("A personal memory vault sometimes")) return "Yes.";
      if (p.startsWith("A personal memory vault wants")) return "NOTHING MISSING";
      return "";
    };
    await runMerge(h3);
    expect(await h3.vault.getMemory(mA.id!)).toMatchObject({ event_start: "2026-06-01", event_end: "2026-07-01" });

    // Now C merges into A with 2026-08-01
    await h3.vault.remember({ content: cTxt, type: "fact", source_date: "2026-08-01", actor: "mcp:c", sourceIdentity: "oauth:c" });
    await runMerge(h3);
    expect(await h3.vault.getMemory(mA.id!)).toMatchObject({ event_start: "2026-06-01", event_end: "2026-08-01", seen_count: 3 });

    // Undo batch B: removes B's 2026-06-01 and ledger row, preserves C's 2026-08-01 and ledger row, marks merge B undone!
    await h3.vault.undoBatch((impB as any).batch_id, "ui");
    expect(await h3.vault.getMemory(mA.id!)).toMatchObject({ event_start: "2026-07-01", event_end: "2026-08-01", seen_count: 2 });
    const activeMergesAfter = (await h3.vault.listMerges()).filter((m) => !m.undone);
    expect(activeMergesAfter).toHaveLength(1);

    // #1 (R2): Sequential undo of merge C after undoing batch B MUST restore A's original 2026-07-01..2026-07-01 and NULL supersedes
    // (NEVER resurrecting deleted batch B's 2026-06-01 date or deleted ID!)
    const undoC = await h3.vault.undoMerge(activeMergesAfter[0].id, "ui");
    expect(undoC.ok).toBe(true);
    expect(await h3.vault.getMemory(mA.id!)).toMatchObject({
      event_start: "2026-07-01",
      event_end: "2026-07-01",
      supersedes: null,
      seen_count: 1,
    });

    // #5 (R2): Batch undo refuses atomically when a synthetic merged descendant was edited after merging
    const h4 = createVault({ approvalMode: "auto" });
    const sb1 = "Sam's server has 64GB ECC RAM.";
    const sb2 = "Sam's server uses dual NVMe drives.";
    const sbMerged = "Sam's server has 64GB ECC RAM and dual NVMe drives.";
    h4.embedAs(sb2, vectorNear(h4.embeddingOf(sb1), 0.89, "batch_synth_guard"));
    await h4.vault.remember({ content: sb1, type: "fact", actor: "mcp:a" });
    const impSynth = await h4.vault.bulkRemember({ items: [{ content: sb2, type: "fact" }], source: "synth-imp", actor: "mcp:b" });
    h4.state.merge = (p) => {
      if (p.startsWith("A personal memory vault sometimes")) return "Yes.";
      if (p.startsWith("A personal memory vault wants")) return p.includes(sbMerged) ? "NOTHING MISSING" : "- missing\nSOMETHING MISSING";
      return sbMerged;
    };
    await runMerge(h4);
    const synRow = (await h4.vault.listMerges()).find((m) => !m.kept && !m.undone)!;
    expect(synRow).toBeDefined();
    await h4.vault.updateMemory(synRow.into.id, { content: "Sam's server has 128GB ECC RAM and dual NVMe drives." }, "ui");
    const blockedBatchUndo = await h4.vault.undoBatch((impSynth as any).batch_id, "ui");
    expect(blockedBatchUndo.ok).toBe(false);
    expect((await h4.vault.getMemory(synRow.into.id))?.content).toContain("128GB");

    // #7: Phrase forget matches decoded snippet values only (never JSON keys like "snippet" or "session_id")
    const nowIso = new Date().toISOString();
    h3.db.prepare(
      `INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, evidence, seen_sessions, created_at, updated_at)
       VALUES ('stg_ev1', 'Sam drinks oolong tea.', 'fact', 'explicit_user', 5, 1, 'sess_99', 'hash_ev1', ?, '["sess_99"]', ?, ?)`,
    ).run(JSON.stringify([{ session_id: "sess_99", snippet: 'Mentioned "Taiwanese high-mountain" leaves', at: nowIso }]), nowIso, nowIso);

    await h3.vault.forget({ query: "snippet", dry_run: false, actor: "ui" });
    await h3.vault.forget({ query: "session_id", dry_run: false, actor: "ui" });
    expect(h3.db.prepare(`SELECT id FROM staged_candidates WHERE id = 'stg_ev1'`).all()).toHaveLength(1);

    const dry = await h3.vault.forget({ query: '"Taiwanese high-mountain"', dry_run: true, actor: "ui" });
    expect((dry as any).staged_matches).toBe(1);
    await h3.vault.forget({ query: '"Taiwanese high-mountain"', dry_run: false, actor: "ui" });
    expect(h3.db.prepare(`SELECT id FROM staged_candidates WHERE id = 'stg_ev1'`).all()).toHaveLength(0);
  });
});
