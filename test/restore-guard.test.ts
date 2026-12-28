import { describe, expect, it } from "vitest";
import {
  RESTORE_CLEARED_ONLY_TABLES, RESTORE_CLEARED_TABLES, RESTORE_GUARDED_TABLES, RESTORE_KEPT_TABLES,
} from "../src/vault/backup";
import { createVault } from "./support/vault-harness";

describe("restore non-empty guard covers every owner table it deletes", () => {
  async function emptyBackup() {
    const src = createVault();
    return src.vault.backup();
  }

  it("refuses to replace a vault that has only a session", async () => {
    const bak = await emptyBackup();
    const dst = createVault();
    const logged = await dst.vault.logSession({ content: "Decided to keep the old router.", actor: "ui" });
    expect(logged.ok).toBe(true);

    const res = await dst.vault.restore(bak);
    expect(res).toMatchObject({ ok: false, not_empty: true });
    expect(dst.db.prepare(`SELECT content FROM sessions`).all()).toEqual([
      { content: "Decided to keep the old router." },
    ]);
  });

  it("refuses to replace a vault that has only a staged candidate", async () => {
    const bak = await emptyBackup();
    const dst = createVault();
    dst.db.prepare(
      `INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, created_at, updated_at)
       VALUES ('stg_keep', 'Sam prefers dark mode', 'preference', 'observed_pattern', 6, 2, NULL, 'hash_keep', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();

    const res = await dst.vault.restore(bak);
    expect(res).toMatchObject({ ok: false, not_empty: true });
    expect(dst.db.prepare(`SELECT id FROM staged_candidates`).all()).toEqual([{ id: "stg_keep" }]);
  });

  it("refuses to replace a vault whose only remaining owner data is an area", async () => {
    const bak = await emptyBackup();
    const dst = createVault();
    const mem = await dst.vault.remember({ content: "The home router is in the closet.", actor: "ui", status: "active" });
    expect(mem.ok).toBe(true);
    expect((await dst.vault.setMemoryArea(mem.id!, "home-network", "ui")).ok).toBe(true);
    expect((await dst.vault.deleteMemory(mem.id!)).ok).toBe(true);
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM memories`).get()).toEqual({ n: 0 });

    const res = await dst.vault.restore(bak);
    expect(res).toMatchObject({ ok: false, not_empty: true });
    expect(dst.db.prepare(`SELECT name FROM areas`).all()).toEqual([{ name: "home-network" }]);
  });

  it("still replaces those tables when replace=1", async () => {
    const bak = await emptyBackup();
    const dst = createVault();
    expect((await dst.vault.logSession({ content: "temporary session", actor: "ui" })).ok).toBe(true);
    const res = await dst.vault.restore(bak, { replace: true });
    expect(res.ok).toBe(true);
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get()).toEqual({ n: 0 });
  });

  it("names every application table in exactly one restore class", () => {
    const fresh = createVault();
    const names = (fresh.db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%fts%'`,
    ).all() as { name: string }[]).map((r) => r.name).sort();
    const classes = [...RESTORE_GUARDED_TABLES, ...RESTORE_CLEARED_ONLY_TABLES, ...RESTORE_KEPT_TABLES];
    const dup = classes.filter((t, i) => classes.indexOf(t) !== i);
    expect(dup, "A table is in more than one restore class.").toEqual([]);
    const unknown = names.filter((n) => !(classes as readonly string[]).includes(n));
    expect(unknown, [
      "New table is not classified.",
      "If a backup restores its rows and a non-empty table must block restore, add it to RESTORE_GUARDED_TABLES.",
      "If restore wipes it but it must not block an empty vault (a derived queue or a log), add it to RESTORE_CLEARED_ONLY_TABLES.",
      "If restore leaves it in place, add it to RESTORE_KEPT_TABLES.",
    ].join(" ")).toEqual([]);
    expect([...classes].sort()).toEqual(names);
    for (const table of RESTORE_GUARDED_TABLES)
      expect(RESTORE_CLEARED_TABLES, `${table} is guarded but restore does not delete it`).toContain(table);
  });

  it("keeps content tables out of the cleared-only exception list", () => {
    expect([...RESTORE_CLEARED_ONLY_TABLES], [
      "RESTORE_CLEARED_ONLY_TABLES changed.",
      "Content tables belong in RESTORE_GUARDED_TABLES so a non-empty one blocks restore.",
      "Only derived queues (memory_tags, jobs, merge_checked), logs that a new vault already has or that must not block restore (guide_history, audit), and relay tables that backups do not restore (handoffs, memory_changes) belong here.",
    ].join(" ")).toEqual(["memory_tags", "guide_history", "audit", "jobs", "merge_checked", "handoffs", "memory_changes"]);
  });

  it("clears memory_corroborations on replace=1 and rolls back cleanly on a failing restore", async () => {
    const bak = await emptyBackup();
    const dst = createVault({ approvalMode: "auto" });
    const m = await dst.vault.remember({ content: "Sam prefers dark roast coffee.", type: "preference", actor: "ui" });
    await dst.vault.remember({ content: "Sam prefers dark roast coffee.", type: "preference", actor: "mcp:a", sourceIdentity: "oauth:a" });
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM memory_corroborations`).get()).toEqual({ n: 2 });

    // Failing restore (corrupt backup) rolls back and leaves prior ledger intact
    const badBak = { ...bak, memories: [{ id: "mem_bad", content: "x", status: "bogus_status" }] };
    const failed = await dst.vault.restore(badBak, { replace: true });
    expect(failed.ok).toBe(false);
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM memory_corroborations WHERE memory_id = ?`).get(m.id)).toEqual({ n: 2 });

    // Valid replace=1 clears prior memory_corroborations completely
    const ok = await dst.vault.restore(bak, { replace: true });
    expect(ok.ok).toBe(true);
    expect(dst.db.prepare(`SELECT COUNT(*) AS n FROM memory_corroborations`).get()).toEqual({ n: 0 });
  });
});
