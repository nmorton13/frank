// Authoritative corroboration ledger (`memory_corroborations`) and atomic aggregate recomputation.
import { now } from "./types";

export const CORROBORATION_KINDS = ["remember", "session", "batch", "legacy"] as const;
export type CorroborationKind = (typeof CORROBORATION_KINDS)[number];

export const isCorroborationKind = (v: unknown): v is CorroborationKind =>
  typeof v === "string" && (CORROBORATION_KINDS as readonly string[]).includes(v);

/** Canonical source-key builders (always UTC calendar day for remember). */
export function rememberSourceKey(identity: string, isoTs: string): string {
  const norm = identity.trim().toLowerCase().replace(/\s+/g, " ") || "unknown";
  const day = isoTs.slice(0, 10);
  return `remember:${norm}:${day}`;
}

export function sessionSourceKey(sessionId: string): string {
  return `session:${sessionId.trim()}`;
}

export function batchSourceKey(batchId: string): string {
  return `batch:${batchId.trim()}`;
}

export function legacySourceKey(memoryId: string, ordinal: number): string {
  return `legacy:${memoryId}:${ordinal}`;
}

/**
 * Recompute cached `seen_count` and `last_seen_at` on `memories` from the authoritative
 * `memory_corroborations` ledger. Never touches `updated_at` or `confirmed_at`.
 */
export function recomputeMemoryEvidence(sql: SqlStorage, memoryId: string): { seen_count: number; last_seen_at: string | null } {
  const row = sql.exec(
    `SELECT COUNT(*) AS n, MAX(seen_at) AS max_seen FROM memory_corroborations WHERE memory_id = ?`,
    memoryId,
  ).one();
  const seen_count = Math.max(1, Number(row.n ?? 0));
  const last_seen_at = seen_count >= 2 && typeof row.max_seen === "string" && row.max_seen ? row.max_seen : null;
  sql.exec(`UPDATE memories SET seen_count = ?, last_seen_at = ? WHERE id = ?`, seen_count, last_seen_at, memoryId);
  return { seen_count, last_seen_at };
}

/** Seed a newly created memory's initial source row in the ledger and sync cached aggregates. */
export function seedInitialEvidence(
  sql: SqlStorage,
  memoryId: string,
  sourceKey: string,
  sourceKind: CorroborationKind,
  seenAt: string | null,
): { seen_count: number; last_seen_at: string | null } {
  sql.exec(
    `INSERT OR IGNORE INTO memory_corroborations(memory_id, source_key, source_kind, seen_at, origin_merge_id)
     VALUES (?, ?, ?, ?, NULL)`,
    memoryId, sourceKey, sourceKind, seenAt,
  );
  return recomputeMemoryEvidence(sql, memoryId);
}

/**
 * Record an independent corroboration on an existing memory.
 * Retry-idempotent: if `(memory_id, source_key)` already exists, leaves `seen_at` and aggregates untouched.
 * Never mutates `updated_at` or `confirmed_at`.
 */
export function recordCorroboration(
  sql: SqlStorage,
  memoryId: string,
  sourceKey: string,
  sourceKind: CorroborationKind,
  seenAt = now(),
): { corroborated: boolean; seen_count: number; last_seen_at: string | null } {
  const exists = sql.exec(
    `SELECT 1 FROM memory_corroborations WHERE memory_id = ? AND source_key = ? LIMIT 1`,
    memoryId, sourceKey,
  ).toArray().length > 0;
  if (exists) {
    const cur = sql.exec(`SELECT seen_count, last_seen_at FROM memories WHERE id = ?`, memoryId).toArray()[0];
    return {
      corroborated: false,
      seen_count: Math.max(1, Number(cur?.seen_count ?? 1)),
      last_seen_at: (cur?.last_seen_at as string | null) ?? null,
    };
  }
  sql.exec(
    `INSERT INTO memory_corroborations(memory_id, source_key, source_kind, seen_at, origin_merge_id)
     VALUES (?, ?, ?, ?, NULL)`,
    memoryId, sourceKey, sourceKind, seenAt,
  );
  const agg = recomputeMemoryEvidence(sql, memoryId);
  return { corroborated: true, ...agg };
}

export interface BumpedEvidence {
  source_key: string;
  prev_seen_at: string | null;
}

/**
 * Union distinct corroboration rows from one or more source memories onto `targetId`.
 * - New keys are inserted with `origin_merge_id = opts.originMergeId ?? null`.
 * - Colliding keys keep their existing `origin_merge_id` and deterministically take `MAX(seen_at)`,
 *   returning `bumped` previous timestamps so `reverseMergeEvidence` can restore them on undo.
 */
export function unionEvidence(
  sql: SqlStorage,
  targetId: string,
  sourceMemoryIds: string[],
  opts: { originMergeId?: number | null } = {},
): { added: number; bumped: BumpedEvidence[]; seen_count: number; last_seen_at: string | null } {
  const originMergeId = opts.originMergeId ?? null;
  let added = 0;
  const bumpedMap = new Map<string, string | null>();
  for (const srcId of sourceMemoryIds) {
    if (srcId === targetId) continue;
    const rows = sql.exec(
      `SELECT source_key, source_kind, seen_at FROM memory_corroborations WHERE memory_id = ?`,
      srcId,
    ).toArray() as { source_key: string; source_kind: string; seen_at: string | null }[];
    for (const r of rows) {
      const existing = sql.exec(
        `SELECT seen_at FROM memory_corroborations WHERE memory_id = ? AND source_key = ? LIMIT 1`,
        targetId, r.source_key,
      ).toArray()[0];
      if (!existing) {
        sql.exec(
          `INSERT INTO memory_corroborations(memory_id, source_key, source_kind, seen_at, origin_merge_id)
           VALUES (?, ?, ?, ?, ?)`,
          targetId, r.source_key, r.source_kind, r.seen_at, originMergeId,
        );
        added++;
      } else if (r.seen_at && (!existing.seen_at || r.seen_at > (existing.seen_at as string))) {
        if (!bumpedMap.has(r.source_key)) {
          bumpedMap.set(r.source_key, (existing.seen_at as string | null) ?? null);
        }
        sql.exec(
          `UPDATE memory_corroborations SET seen_at = ? WHERE memory_id = ? AND source_key = ?`,
          r.seen_at, targetId, r.source_key,
        );
      }
    }
  }
  const bumped: BumpedEvidence[] = [...bumpedMap.entries()].map(([source_key, prev_seen_at]) => ({ source_key, prev_seen_at }));
  const agg = recomputeMemoryEvidence(sql, targetId);
  return { added, bumped, ...agg };
}

/** Remove only the corroboration rows introduced by a specific kept merge, restoring bumped overlapping timestamps. */
export function reverseMergeEvidence(
  sql: SqlStorage,
  survivorId: string,
  mergeAuditId: number,
  bumped?: BumpedEvidence[],
): { removed: number; seen_count: number; last_seen_at: string | null } {
  const before = Number(sql.exec(
    `SELECT COUNT(*) AS n FROM memory_corroborations WHERE memory_id = ? AND origin_merge_id = ?`,
    survivorId, mergeAuditId,
  ).one().n);
  if (before > 0) {
    sql.exec(
      `DELETE FROM memory_corroborations WHERE memory_id = ? AND origin_merge_id = ?`,
      survivorId, mergeAuditId,
    );
  }
  if (bumped?.length) {
    for (const b of bumped) {
      sql.exec(
        `UPDATE memory_corroborations SET seen_at = ? WHERE memory_id = ? AND source_key = ?`,
        b.prev_seen_at ?? null, survivorId, b.source_key,
      );
    }
  }
  const agg = recomputeMemoryEvidence(sql, survivorId);
  return { removed: before, ...agg };
}

/**
 * Reverse all corroboration rows matching `sourceKey` (e.g., `batch:<id>` during undoBatch),
 * recomputing aggregates on every affected surviving memory while preserving all other evidence.
 */
export function reverseSourceKey(sql: SqlStorage, sourceKey: string): { affected: string[] } {
  const affected = sql.exec(
    `SELECT DISTINCT memory_id FROM memory_corroborations WHERE source_key = ?`,
    sourceKey,
  ).toArray().map((r) => r.memory_id as string);
  if (!affected.length) return { affected: [] };
  sql.exec(`DELETE FROM memory_corroborations WHERE source_key = ?`, sourceKey);
  const surviving: string[] = [];
  for (const id of affected) {
    if (sql.exec(`SELECT 1 FROM memories WHERE id = ? LIMIT 1`, id).toArray().length > 0) {
      recomputeMemoryEvidence(sql, id);
      surviving.push(id);
    }
  }
  return { affected: surviving };
}

/** Reset a memory's corroboration ledger to a fresh single-source baseline (e.g., substantive in-place content edit). */
export function resetMemoryEvidence(
  sql: SqlStorage,
  memoryId: string,
  sourceKey: string,
  sourceKind: CorroborationKind,
  seenAt: string | null,
): { seen_count: number; last_seen_at: string | null } {
  sql.exec(`DELETE FROM memory_corroborations WHERE memory_id = ?`, memoryId);
  return seedInitialEvidence(sql, memoryId, sourceKey, sourceKind, seenAt);
}
