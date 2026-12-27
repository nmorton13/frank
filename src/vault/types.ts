import { parseStoredTags, type MemoryStatus, type MemoryType } from "../helpers";

export const EMBED_MODEL = "@cf/baai/bge-base-en-v1.5";
export const EMBED_DIMS = 768;
/** Settings that describe this instance's schedule/migrations rather than the vault, so backups leave them out. */
export const LOCAL_SETTINGS = ["next_cleanup_at", "migration_v22_corroborations", "migration_v23_event_dates"];

export interface Memory {
  id: string; content: string; type: MemoryType; status: MemoryStatus;
  supersedes: string | null; source: string | null; content_hash: string;
  batch_id: string | null; source_date: string | null; confirmed_at: string | null;
  created_at: string; updated_at: string;
  /** Set by bulk import when this item closely resembles an existing memory; the pair is reviewed together. */
  similar_to: string | null; similar_content: string | null; similar_status: string | null;
  /** The project or area the memory belongs to (null = general); see pickArea. */
  area: string | null; area_source: string | null; area_hint: string | null;
  /** Outcome feedback counters (harmful weighs 4x heavier than helpful) and evergreen flag. */
  helpful_count: number; harmful_count: number; flagged_reason: string | null; evergreen: number;
  /** Lightweight cross-area entity/topic tags (normalized kebab-case). */
  tags?: string[];
  /** Epistemic provenance (session-digest or unambiguous direct write). */
  provenance?: string | null;
  /** Distinct corroborated sightings (cached aggregate of memory_corroborations). */
  seen_count?: number | null;
  /** Most recent corroboration timestamp when seen_count >= 2 (never mutates updated_at). */
  last_seen_at?: string | null;
  /** Bi-temporal event date interval (YYYY-MM-DD, derived from source_date, content dates, or non-imported decision/project created_at). */
  event_start?: string | null;
  event_end?: string | null;
}
export type RecallMatchArm = "semantic" | "keyword" | "tag" | "temporal";
export interface RecallWhy {
  bucket: "search" | "area" | "area_prefs" | "general" | "general_prefs";
  matched?: RecallMatchArm[];
  scoring_strategy?: "judged" | "fusion";
  ranks?: { semantic?: number; keyword?: number; temporal?: number; tag?: number };
  contributions?: { semantic?: number; keyword?: number; temporal?: number; tag?: number };
  similarity?: number;
  keyword?: number;
  relevance?: number;
  rrf?: number;
  harmful_penalty?: number;
  corroboration_boost?: number;
  mmr?: boolean;
  est_tokens: number;
}
export interface RecallHit extends Memory {
  score: number; matched: RecallMatchArm[]; similarity?: number; keyword?: number; relevance?: number;
  rrf?: number; ranks?: { semantic?: number; keyword?: number; temporal?: number; tag?: number };
  contributions?: { semantic?: number; keyword?: number; temporal?: number; tag?: number };
  harmful_penalty?: number; corroboration_boost?: number; why?: RecallWhy;
}
export interface ListFilters { type?: string; status?: string; batch_id?: string; q?: string; area?: string; tag?: string; conflicts?: boolean; stale?: boolean; flagged?: boolean; excludeAreas?: string[] }

export const COLS = "id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to, area, area_source, area_hint, helpful_count, harmful_count, flagged_reason, evergreen, tags, provenance, seen_count, last_seen_at, event_start, event_end, " +
  "(SELECT s.content FROM memories s WHERE s.id = memories.similar_to) AS similar_content, " +
  "(SELECT s.status FROM memories s WHERE s.id = memories.similar_to) AS similar_status";

/** Vectorize ingestion is async (can take minutes); rows written within this window are also scored locally. */
export const FRESH_WINDOW_MS = 30 * 60_000;
/** Most memories one forget-by-phrase call deletes. */
export const FORGET_PAGE = 50;
/** Case-insensitive substring match. Not LIKE: Durable Object SQLite caps LIKE patterns at 50 bytes. */
export const PHRASE_MATCH = "instr(lower(content), lower(?)) > 0";
export const CLEANUP_EVERY_MS = 24 * 60 * 60_000;
/** Most queued index jobs one sync pass handles; the alarm picks up the rest. */
export const INDEX_BATCH = 100;
/** Retry backoff for failed index jobs: 1, 2, 4 … minutes, capped at an hour. */
export const indexRetryMs = (attempts: number) => Math.min(60_000 * 2 ** Math.max(attempts - 1, 0), 60 * 60_000);
/** Background area-labeling jobs per alarm, and attempts before one is given up (the memory stays general). */
export const AREA_JOB_BATCH = 10, AREA_JOB_MAX_ATTEMPTS = 5;
/** Background entity-tagging jobs per alarm, attempts before giving up, and max 1-hop tag candidates for recall. */
export const TAG_JOB_BATCH = 10, TAG_JOB_MAX_ATTEMPTS = 5, TAG_EXPANSION_MAX = 10;
/** Background merge checks per alarm, and attempts before one is given up (both memories stay). */
export const MERGE_JOB_BATCH = 5, MERGE_JOB_MAX_ATTEMPTS = 5, MERGE_MAX_WAIT_MS = 24 * 60 * 60_000;
/** Session digest jobs per alarm, and attempts before giving up on a raw session dump. */
export const SESSION_DIGEST_BATCH = 3, SESSION_DIGEST_MAX_ATTEMPTS = 5;
/** Memories the owner confirmed, edited or placed in an area are never merged automatically. */
export const UNTOUCHED = `confirmed_at IS NULL AND coalesce(area_source, '') != 'owner'
  AND NOT EXISTS (SELECT 1 FROM audit u WHERE u.memory_id = memories.id AND u.action = 'update' AND u.actor = 'ui')`;

export type MergeRow = {
  id: string; content: string; type: string; area: string | null; source_date: string | null; created_at: string; updated_at: string;
  supersedes: string | null; content_hash: string; embedded_hash: string | null; embedding: ArrayBuffer | null;
  provenance: string | null; seen_count: number | null; last_seen_at: string | null;
  event_start: string | null; event_end: string | null;
};

export const now = () => new Date().toISOString();
export const newId = (p = "mem") => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

export function hydrateMemory(r: Record<string, unknown> | undefined): Memory | null {
  if (!r) return null;
  return { ...(r as unknown as Memory), tags: parseStoredTags(r.tags) };
}

export function getSetting(sql: SqlStorage, key: string): string | null {
  const r = sql.exec(`SELECT value FROM settings WHERE key = ?`, key).toArray()[0];
  return r ? (r.value as string) : null;
}

export function setSetting(sql: SqlStorage, key: string, value: string) {
  sql.exec(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value);
}

export function audit(sql: SqlStorage, action: string, memoryId: string | null, actor = "system", details?: unknown) {
  sql.exec(
    `INSERT INTO audit(action, memory_id, actor, details, timestamp) VALUES (?, ?, ?, ?, ?)`,
    action, memoryId, actor, details === undefined ? null : JSON.stringify(details), now(),
  );
}

export function getMemory(sql: SqlStorage, id: string): Memory | null {
  return hydrateMemory(sql.exec(`SELECT ${COLS} FROM memories WHERE id = ?`, id).toArray()[0]);
}

export function isExcluded(sql: SqlStorage, hash: string): boolean {
  return sql.exec(`SELECT 1 FROM exclusions WHERE pattern_hash = ? LIMIT 1`, hash).toArray().length > 0;
}

export function areaExclusionSql(excludeAreas: string[] | Set<string> | undefined, col = "area"): { clause: string; args: unknown[] } {
  const excluded = excludeAreas instanceof Set ? excludeAreas : new Set(excludeAreas ?? []);
  if (!excluded.size) return { clause: "", args: [] };
  const parts: string[] = [];
  const args: unknown[] = [];
  if (excluded.has("general")) parts.push(`${col} IS NOT NULL`);
  const named = [...excluded].filter((a) => a !== "general");
  if (named.length > 8) {
    // Use json_each(?) for large exclusion lists so bind parameter count stays O(1) under DO SQLite's 100-param cap.
    parts.push(`(${col} IS NULL OR ${col} NOT IN (SELECT value FROM json_each(?)))`);
    args.push(JSON.stringify(named));
  } else if (named.length) {
    parts.push(`(${col} IS NULL OR ${col} NOT IN (${named.map(() => "?").join(",")}))`);
    args.push(...named);
  }
  return { clause: parts.join(" AND "), args };
}

export function findByHash(sql: SqlStorage, hash: string, excludeAreas?: string[]): Memory | null {
  // Copies can exist (a restated fact next to its superseded original), so prefer the current one.
  const excl = areaExclusionSql(excludeAreas);
  const extra = excl.clause ? ` AND ${excl.clause}` : "";
  return hydrateMemory(sql.exec(`SELECT ${COLS} FROM memories WHERE content_hash = ? AND status != 'rejected'${extra}
    ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'proposed' THEN 1 ELSE 2 END LIMIT 1`, hash, ...excl.args).toArray()[0]);
}

/** Strip supersedes / similar_to links (and companion similar_content/similar_status) pointing to memories in excluded areas. */
export function scrubHiddenLinks<T extends { supersedes?: string | null; similar_to?: string | null; similar_content?: string | null; similar_status?: string | null }>(
  sql: SqlStorage,
  rows: T[],
  excludeAreas?: string[],
): T[] {
  if (!excludeAreas?.length || !rows.length) return rows;
  const excluded = new Set(excludeAreas);
  const refIds = new Set<string>();
  for (const r of rows) {
    if (r.supersedes) refIds.add(r.supersedes);
    if (r.similar_to) refIds.add(r.similar_to);
  }
  if (!refIds.size) return rows;
  const ids = [...refIds];
  const hiddenIds = new Set<string>();
  // Chunk IN (...) lookups to stay well under Durable Object SQLite's 100-bind-parameter limit.
  for (let i = 0; i < ids.length; i += 80) {
    const batch = ids.slice(i, i + 80);
    const ph = batch.map(() => "?").join(",");
    for (const row of sql.exec(`SELECT id, area FROM memories WHERE id IN (${ph})`, ...batch)) {
      const a = (row.area as string | null) ?? null;
      if (a === null ? excluded.has("general") : excluded.has(a)) hiddenIds.add(row.id as string);
    }
  }
  if (!hiddenIds.size) return rows;
  return rows.map((r) => {
    const hideSup = !!r.supersedes && hiddenIds.has(r.supersedes);
    const hideSim = !!r.similar_to && hiddenIds.has(r.similar_to);
    if (!hideSup && !hideSim) return r;
    return {
      ...r,
      ...(hideSup ? { supersedes: null } : {}),
      ...(hideSim ? { similar_to: null, similar_content: null, similar_status: null } : {}),
    };
  });
}
