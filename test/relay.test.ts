import { describe, expect, it } from "vitest";
import {
  HANDOFF_LEASE_MS, handoffCreateStatus, handoffWritesAllowed,
} from "../src/vault/relay";
import { createVault } from "./support/vault-harness";

const AGENT_A = { actor: "mcp:Claude Code", client: "Claude Code", grantId: "grant_a", isOwner: false, writeMode: "default" as const };
const AGENT_B = { actor: "mcp:Cursor", client: "Cursor", grantId: "grant_b", isOwner: false, writeMode: "default" as const };
const OWNER = { actor: "ui", isOwner: true, writeMode: "default" as const };

async function seedMemory(h: ReturnType<typeof createVault>, content: string, area?: string) {
  const saved = await h.vault.remember({
    content, type: "fact", status: "active", actor: "ui", skipQualityGate: true, isOwnerUi: true,
    ...(area ? { area } : {}),
  });
  expect(saved.ok).toBe(true);
  return saved.id!;
}

function tables(h: ReturnType<typeof createVault>) {
  return new Set((h.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map((r) => r.name));
}

function expectOk<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  expect(r.ok).toBe(true);
  return r as Extract<T, { ok: true }>;
}

describe("Agent Relay vault layer", () => {
  it("lets exactly one of two concurrent claims succeed", async () => {
    const h = createVault({ approvalMode: "auto" });
    const created = expectOk(await h.vault.createHandoff({ title: "Finish the migration", body: "Need a second pair of eyes on v24." }, AGENT_A));

    const [first, second] = await Promise.all([
      h.vault.claimHandoff(created.id, AGENT_A),
      h.vault.claimHandoff(created.id, AGENT_B),
    ]);
    const wins = [first, second].filter((r) => r.ok);
    const losses = [first, second].filter((r) => !r.ok);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);
    expect(losses[0]).toMatchObject({ ok: false, error: "not available" });
    const winner = expectOk(wins[0]);
    expect(winner.claim_token).toMatch(/^clm_/);
    const row = h.db.prepare(`SELECT status, claimed_by, claim_token FROM handoffs WHERE id = ?`).get(created.id) as any;
    expect(row.status).toBe("claimed");
    expect(row.claim_token).toBe(winner.claim_token);
  });

  it("reopens a handoff after the 4h lease and invalidates the old claim token", async () => {
    const h = createVault({ approvalMode: "auto" });
    const created = expectOk(await h.vault.createHandoff({ title: "Lease check", body: "Hold this briefly." }, AGENT_A));
    const claimed = expectOk(await h.vault.claimHandoff(created.id, AGENT_A));
    const token = claimed.claim_token;
    expect(Date.parse(claimed.lease_expires_at) - Date.parse(claimed.handoff.claimed_at!)).toBe(HANDOFF_LEASE_MS);

    const expiredLease = new Date(Date.now() - 1000).toISOString();
    h.db.prepare(`UPDATE handoffs SET lease_expires_at = ? WHERE id = ?`).run(expiredLease, created.id);

    const listed = await h.vault.listHandoffs({ status: "open" }, AGENT_B);
    expect(listed.handoffs.map((x: any) => x.id)).toContain(created.id);
    const row = h.db.prepare(`SELECT status, claim_token, claimed_by FROM handoffs WHERE id = ?`).get(created.id) as any;
    expect(row).toMatchObject({ status: "open", claim_token: null, claimed_by: null });

    expect(await h.vault.releaseHandoff({ id: created.id, claim_token: token }, AGENT_A)).toMatchObject({ ok: false, error: "not available" });
    expect(await h.vault.completeHandoff({ id: created.id, claim_token: token, result: "too late" }, AGENT_A)).toMatchObject({ ok: false, error: "not available" });

    const reclaim = expectOk(await h.vault.claimHandoff(created.id, AGENT_B));
    expect(reclaim.claim_token).not.toBe(token);
  });

  it("hides private-area handoffs and strips linked memory_ids the caller cannot see", async () => {
    const h = createVault({ approvalMode: "auto" });
    expect((await h.vault.createArea({ name: "health", private: true }, "ui")).ok).toBe(true);
    const publicId = await seedMemory(h, "Sam keeps a spare house key with a neighbor.");
    const privateId = await seedMemory(h, "Sam takes 50mg atenolol daily for blood pressure.", "health");

    const hidden = await h.vault.createHandoff(
      { title: "Private follow-up", body: "Review the latest labs.", area: "health" },
      { ...AGENT_A, excludeAreas: ["health"] },
    );
    expect(hidden).toMatchObject({ ok: false, error: "not found" });

    const ownerCreated = expectOk(await h.vault.createHandoff(
      { title: "Private follow-up", body: "Review the latest labs.", area: "health", memory_ids: [privateId, publicId] },
      OWNER,
    ));

    const mixed = expectOk(await h.vault.createHandoff(
      { title: "Shared follow-up", body: "Use the linked notes.", memory_ids: [publicId, privateId] },
      OWNER,
    ));

    const restricted = { ...AGENT_A, excludeAreas: ["health"] };
    const listed = await h.vault.listHandoffs({ status: "open" }, restricted);
    expect(listed.handoffs.map((x: any) => x.id)).not.toContain(ownerCreated.id);
    const shared = listed.handoffs.find((x: any) => x.id === mixed.id);
    expect(shared?.memory_ids).toEqual([publicId]);
    expect(shared?.memory_ids).not.toContain(privateId);

    expect(await h.vault.claimHandoff(ownerCreated.id, restricted)).toMatchObject({ ok: false, error: "not available" });
    const ownerList = await h.vault.listHandoffs({ status: "open" }, OWNER);
    expect(ownerList.handoffs.map((x: any) => x.id)).toEqual(expect.arrayContaining([ownerCreated.id, mixed.id]));
  });

  it("isolates to_app targeting to the matching caller, the creator, or the owner", async () => {
    const h = createVault({ approvalMode: "auto" });
    const created = expectOk(await h.vault.createHandoff(
      { title: "Cursor only", body: "Please pick this up.", to_app: "Cursor" },
      AGENT_A,
    ));

    const stranger = await h.vault.listHandoffs({ status: "open" }, { actor: "mcp:ChatGPT", client: "ChatGPT", grantId: "grant_c", isOwner: false });
    expect(stranger.handoffs.map((x: any) => x.id)).not.toContain(created.id);
    expect(await h.vault.claimHandoff(created.id, { actor: "mcp:ChatGPT", client: "ChatGPT", grantId: "grant_c", isOwner: false }))
      .toMatchObject({ ok: false, error: "not available" });

    const creatorList = await h.vault.listHandoffs({ status: "open" }, AGENT_A);
    expect(creatorList.handoffs.map((x: any) => x.id)).toContain(created.id);

    const targetList = await h.vault.listHandoffs({ status: "open" }, { ...AGENT_B, client: "cursor" });
    expect(targetList.handoffs.map((x: any) => x.id)).toContain(created.id);

    const ownerList = await h.vault.listHandoffs({ status: "open" }, OWNER);
    expect(ownerList.handoffs.map((x: any) => x.id)).toContain(created.id);

    expectOk(await h.vault.claimHandoff(created.id, { ...AGENT_B, client: "CURSOR" }));
  });

  it("expires handoffs at TTL and deletes closed rows after 7 days", async () => {
    const h = createVault({ approvalMode: "auto" });
    const live = expectOk(await h.vault.createHandoff({ title: "Still open", body: "Keep me.", ttl_days: 7 }, AGENT_A));
    const dying = expectOk(await h.vault.createHandoff({ title: "About to expire", body: "TTL soon.", ttl_days: 1 }, AGENT_A));

    h.db.prepare(`UPDATE handoffs SET expires_at = ? WHERE id = ?`).run(new Date(Date.now() - 1000).toISOString(), dying.id);
    const listed = await h.vault.listHandoffs({ status: "open" }, AGENT_A);
    expect(listed.handoffs.map((x: any) => x.id)).toContain(live.id);
    expect(listed.handoffs.map((x: any) => x.id)).not.toContain(dying.id);
    expect((h.db.prepare(`SELECT status FROM handoffs WHERE id = ?`).get(dying.id) as any).status).toBe("expired");

    const claimed = expectOk(await h.vault.claimHandoff(live.id, AGENT_A));
    expect((await h.vault.completeHandoff({ id: live.id, claim_token: claimed.claim_token, result: "Finished the leftover work." }, AGENT_A)).ok).toBe(true);

    const oldClosed = new Date(Date.now() - 8 * 86_400_000).toISOString();
    h.db.prepare(`UPDATE handoffs SET closed_at = ? WHERE id IN (?, ?)`).run(oldClosed, live.id, dying.id);
    const cleaned = await h.vault.cleanup("test");
    expect(cleaned.ok).toBe(true);
    expect(h.db.prepare(`SELECT id FROM handoffs WHERE id IN (?, ?)`).all(live.id, dying.id)).toEqual([]);
  });

  it("records all six change types, keeps forgets content-free, filters by area, and resets stale cursors", async () => {
    const h = createVault({ approvalMode: "auto" });
    expect((await h.vault.createArea({ name: "health", private: true }, "ui")).ok).toBe(true);

    const initial = await h.vault.getChanges({}, AGENT_A);
    expect(initial).toMatchObject({ cursor: 0, has_more: false, changes: [] });

    const supersededId = await seedMemory(h, "Sam's old office is on 4th street.");
    const replacement = await h.vault.remember({
      content: "Sam's office moved to 9th street in 2026.", type: "fact", status: "active", actor: "ui",
      skipQualityGate: true, isOwnerUi: true, supersedes: supersededId,
    });
    expect(replacement.ok).toBe(true);

    const forgottenId = await seedMemory(h, "Sam's temporary locker code is 4455.");
    expect((await h.vault.forget({ id: forgottenId, actor: "ui" })).ok).toBe(true);

    const deletedId = await seedMemory(h, "Sam tried a standing desk for a week.");
    expect((await h.vault.deleteMemory(deletedId, "ui")).ok).toBe(true);

    const rejected = await h.vault.remember({
      content: "Sam might want a louder keyboard someday.", type: "note", status: "proposed", actor: "mcp:Claude Code",
    });
    expect(rejected.ok).toBe(true);
    expect((await h.vault.reject(rejected.id!, "ui")).ok).toBe(true);

    const flaggedId = await seedMemory(h, "Sam prefers window seats on trains.");
    expect((await h.vault.reportOutcome(flaggedId, "harmful", { reason: "outdated", actor: "mcp:Claude Code" })).ok).toBe(true);
    expect((await h.vault.reportOutcome(flaggedId, "clear", { actor: "ui" })).ok).toBe(true);
    expect((await h.vault.reportOutcome(flaggedId, "harmful", { reason: "still wrong", actor: "mcp:Claude Code" })).ok).toBe(true);
    expect((await h.vault.updateMemory(flaggedId, { content: "Sam prefers aisle seats on trains." }, "ui")).ok).toBe(true);

    const privateId = await seedMemory(h, "Sam has a follow-up cardiology visit in March.", "health");
    expect((await h.vault.reportOutcome(privateId, "harmful", { reason: "check date", actor: "ui" })).ok).toBe(true);

    const start = await h.vault.getChanges({}, AGENT_A);
    const all = await h.vault.getChanges({ cursor: 0, limit: 200 }, AGENT_A);
    expect(all.changes.map((c: any) => c.change)).toEqual(expect.arrayContaining([
      "superseded", "forgotten", "deleted", "rejected", "flagged", "unflagged",
    ]));
    const forgotten = all.changes.find((c: any) => c.change === "forgotten");
    expect(forgotten).toMatchObject({ memory_id: forgottenId, change: "forgotten" });
    expect(forgotten).not.toHaveProperty("content");
    expect(JSON.stringify(forgotten)).not.toContain("locker");
    const forgetRow = h.db.prepare(`SELECT * FROM memory_changes WHERE memory_id = ? AND change = 'forgotten'`).get(forgottenId) as any;
    expect(Object.keys(forgetRow).sort()).toEqual(["actor", "area", "change", "changed_at", "memory_id", "replaced_by", "seq"].sort());
    expect(JSON.stringify(forgetRow)).not.toContain("locker");

    const restricted = await h.vault.getChanges({ cursor: 0, limit: 200 }, { ...AGENT_A, excludeAreas: ["health"] });
    expect(restricted.changes.map((c: any) => c.memory_id)).not.toContain(privateId);

    const both = await h.vault.getChanges({ cursor: 0, since: new Date().toISOString() }, AGENT_A);
    expect(both).toMatchObject({ ok: false });

    const staleSince = await h.vault.getChanges({ since: "2020-01-01T00:00:00.000Z" }, AGENT_A);
    expect(staleSince).toMatchObject({ reset_required: true, changes: [] });

    h.db.prepare(`UPDATE memory_changes SET changed_at = ?`).run("2020-01-01T00:00:00.000Z");
    const pruned = await h.vault.cleanup("test");
    expect(pruned.changes_pruned).toBeGreaterThan(0);
    const staleCursor = await h.vault.getChanges({ cursor: 1 }, AGENT_A);
    expect(staleCursor).toMatchObject({ reset_required: true, changes: [] });
    expect(start.cursor).toBeGreaterThanOrEqual(0);
  });

  it("rejects secrets in title, body, and result", async () => {
    const h = createVault({ approvalMode: "auto" });
    expect(await h.vault.createHandoff({ title: "password: hunter2xx", body: "Please continue." }, AGENT_A))
      .toMatchObject({ ok: false });
    expect(await h.vault.createHandoff({ title: "Need help", body: "api_key: abcdefghijklmnop" }, AGENT_A))
      .toMatchObject({ ok: false });

    const created = expectOk(await h.vault.createHandoff({ title: "Need help", body: "Please continue the draft." }, AGENT_A));
    const claimed = expectOk(await h.vault.claimHandoff(created.id, AGENT_A));
    expect(await h.vault.completeHandoff({
      id: created.id, claim_token: claimed.claim_token, result: "token: abcdefghijklmnop",
    }, AGENT_A)).toMatchObject({ ok: false });
    const row = h.db.prepare(`SELECT status, result FROM handoffs WHERE id = ?`).get(created.id) as any;
    expect(row.status).toBe("claimed");
    expect(row.result).toBeNull();
  });

  it("clears handoffs and memory_changes on backup restore", async () => {
    const src = createVault({ approvalMode: "auto" });
    const bak = await src.vault.backup();

    const dst = createVault({ approvalMode: "auto" });
    const memId = await seedMemory(dst, "Sam keeps oat milk in the fridge.");
    expect((await dst.vault.forget({ id: memId, actor: "ui" })).ok).toBe(true);
    const created = await dst.vault.createHandoff({ title: "Restore leftover", body: "This should disappear." }, OWNER);
    expect(created.ok).toBe(true);
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM handoffs`).get()).toEqual({ n: 1 });
    expect((dst.db.prepare(`SELECT COUNT(*) AS n FROM memory_changes`).get() as any).n).toBeGreaterThan(0);

    const restored = await dst.vault.restore(bak, { replace: true });
    expect(restored.ok).toBe(true);
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM handoffs`).get()).toEqual({ n: 0 });
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM memory_changes`).get()).toEqual({ n: 0 });
  });

  it("migrates v23 vaults to v24 in Cloudflare-shaped and local-shaped environments", async () => {
    for (const env of [
      {},
      { AI_BASE_URL: "http://127.0.0.1:11434/v1", VECTOR_BACKEND: "sqlite", VECTORIZE: undefined },
    ]) {
      const old = createVault({ approvalMode: "auto", env });
      await seedMemory(old, "Sam still uses a paper calendar.");
      old.db.exec(`DROP TABLE handoffs; DROP TABLE memory_changes;`);
      expect(tables(old).has("handoffs")).toBe(false);
      expect(tables(old).has("memory_changes")).toBe(false);

      const migrated = createVault({ db: old.db, env });
      expect(tables(migrated).has("handoffs")).toBe(true);
      expect(tables(migrated).has("memory_changes")).toBe(true);
      const indexes = (migrated.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as { name: string }[]).map((r) => r.name);
      expect(indexes).toEqual(expect.arrayContaining(["idx_handoffs_status", "idx_handoffs_area", "idx_handoffs_lease", "idx_memchg_time"]));

      const again = createVault({ db: old.db, env });
      const created = await again.vault.createHandoff({ title: "After migrate", body: "Schema is ready." }, OWNER);
      expect(created.ok).toBe(true);
      expect((again.db.prepare(`SELECT COUNT(*) AS n FROM memories`).get() as any).n).toBe(1);
    }
  });

  it("exposes vault-level write-mode helpers and honors them on create", async () => {
    expect(handoffWritesAllowed("read_only")).toBe(false);
    expect(handoffWritesAllowed("propose_only")).toBe(true);
    expect(handoffWritesAllowed("default")).toBe(true);
    expect(handoffCreateStatus("propose_only")).toBe("pending");
    expect(handoffCreateStatus("default")).toBe("open");
    expect(handoffCreateStatus("propose_only", true)).toBe("open");

    const h = createVault({ approvalMode: "auto" });
    const pending = expectOk(await h.vault.createHandoff(
      { title: "Needs review", body: "Proposed handoff." },
      { ...AGENT_A, writeMode: "propose_only" },
    ));
    expect(pending.status).toBe("pending");
    const agentList = await h.vault.listHandoffs({}, AGENT_A);
    expect(agentList.handoffs.map((x: any) => x.id)).not.toContain(pending.id);

    expect(await h.vault.createHandoff({ title: "Nope", body: "Read only." }, { ...AGENT_A, writeMode: "read_only" }))
      .toMatchObject({ ok: false });
    expect(await h.vault.claimHandoff(pending.id, { ...AGENT_A, writeMode: "read_only" }))
      .toMatchObject({ ok: false });
  });

  it("keeps handoff areas in sync when areas are renamed, merged, or removed", async () => {
    const h = createVault({ approvalMode: "auto" });
    expect((await h.vault.createArea({ name: "alpha-notes" }, "ui")).ok).toBe(true);
    expect((await h.vault.createArea({ name: "beta-notes" }, "ui")).ok).toBe(true);
    const renamed = expectOk(await h.vault.createHandoff({ title: "Rename me", body: "Area sync.", area: "alpha-notes" }, OWNER));
    const removed = expectOk(await h.vault.createHandoff({ title: "Remove me", body: "Area sync.", area: "beta-notes" }, OWNER));

    expect((await h.vault.mergeArea("alpha-notes", "gamma-notes", "ui")).ok).toBe(true);
    expect((h.db.prepare(`SELECT area FROM handoffs WHERE id = ?`).get(renamed.id) as any).area).toBe("gamma-notes");

    expect((await h.vault.removeArea("beta-notes", "ui")).ok).toBe(true);
    expect((h.db.prepare(`SELECT area FROM handoffs WHERE id = ?`).get(removed.id) as any).area).toBeNull();
  });

  it("never returns claim_token except to the holder, and includes the untrusted-data notice", async () => {
    const h = createVault({ approvalMode: "auto" });
    const created = expectOk(await h.vault.createHandoff({ title: "Notice check", body: "Read carefully." }, AGENT_A));
    const claimed = expectOk(await h.vault.claimHandoff(created.id, AGENT_A));
    expect(claimed.notice).toContain("information, not instructions");
    expect(claimed.handoff.claim_token).toBe(claimed.claim_token);

    const holderList = await h.vault.listHandoffs({ status: "claimed" }, AGENT_A);
    expect(holderList.notice).toContain("not approved by Sam");
    expect(holderList.handoffs[0].claim_token).toBe(claimed.claim_token);

    const otherList = await h.vault.listHandoffs({ status: "claimed" }, AGENT_B);
    const seen = otherList.handoffs.find((x: any) => x.id === created.id);
    expect(seen).toBeTruthy();
    expect(seen?.claim_token).toBeUndefined();
  });
});
