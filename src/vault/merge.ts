// Background repeat-merging: find near-repeat pairs, verify with MERGE_MODEL + Clef contradiction lock, merge & undo.
import type { Env } from "../env";
import {
  AI_TIMEOUT_MS, cleanMerged, CLEF_MIN_CONFLICT, contentHash, cosine, isNothingMissing, isYes,
  looksLikeSecret, lostDetails, MAX_CONTENT_LEN, MERGE_MIN_SIM, mergeCheckPrompt, mergePrompt,
  sameFactPrompt, strongerProvenance, unionEventBounds,
} from "../helpers";
import { runChat } from "./ai";
import { labelArea, markAreaSummaryDirty } from "./areas";
import { BumpedEvidence, reverseMergeEvidence, unionEvidence } from "./corroboration";
import { deferJob, deleteJob, dueJobs, enqueueHashJob, enqueueIndexJobs, failJob, hasJob } from "./jobs";
import { judgeConflicts } from "./recall";
import { recordMemoryChange } from "./relay";
import { clearMemoryTags, queueTag } from "./tagging";
import {
  audit, findByHash, getMemory, isExcluded, MERGE_JOB_BATCH, MERGE_JOB_MAX_ATTEMPTS,
  MERGE_MAX_WAIT_MS, MergeRow, newId, now, UNTOUCHED,
} from "./types";

export interface MergeDeps {
  sql: SqlStorage;
  env: Env;
  markSuperseded: (oldId: string, byId: string, actor: string) => void;
  syncIndex: (ids?: string[]) => Promise<{ indexed: number; pending: number; error?: string }>;
  indexNow: (ids: string[]) => Promise<{ indexed?: number; index_pending?: number; warning?: string }>;
}

const MERGE_COLS = `id, content, type, area, source_date, created_at, updated_at, supersedes, content_hash, embedded_hash, embedding, provenance, seen_count, last_seen_at, event_start, event_end`;

export function queueMerge(sql: SqlStorage, id: string) {
  const row = sql.exec(`SELECT content_hash FROM memories WHERE id = ? AND status = 'active'`, id).toArray()[0];
  if (row) enqueueHashJob(sql, "merge", id, row.content_hash as string, false);
}

function mergeRow(sql: SqlStorage, id: string): MergeRow | null {
  return (sql.exec(`SELECT ${MERGE_COLS}
    FROM memories WHERE id = ? AND status = 'active' AND ${UNTOUCHED}`, id).toArray()[0] as unknown as MergeRow) ?? null;
}

function closestRepeat(sql: SqlStorage, m: MergeRow): MergeRow | null {
  const vec = new Float32Array(m.embedding!);
  let best: { row: MergeRow; sim: number } | null = null;
  for (const r of sql.exec(`SELECT ${MERGE_COLS}
      FROM memories WHERE status = 'active' AND type = ? AND area IS ? AND id != ? AND embedding IS NOT NULL AND embedded_hash = content_hash
      AND ${UNTOUCHED} AND id NOT IN (SELECT target_id FROM jobs WHERE kind = 'area')`, m.type, m.area, m.id)) {
    const sim = cosine(vec, new Float32Array(r.embedding as ArrayBuffer));
    if (sim >= MERGE_MIN_SIM && (!best || sim > best.sim)) best = { row: r as unknown as MergeRow, sim };
  }
  return best?.row ?? null;
}

async function askMerge(deps: MergeDeps, a: MergeRow, b: MergeRow): Promise<string | null> {
  const ask = async (content: string, max: number) =>
    runChat(deps.env, "merge", { prompt: content, maxTokens: max, timeoutMs: AI_TIMEOUT_MS, label: "merge model" });
  const same = await ask(sameFactPrompt(a.type, a.content, b.content), 5);
  if (!same) throw new Error("merge model gave no answer");
  if (!isYes(same)) return null;
  const conflict = await judgeConflicts(deps.env, [{ a: a.content, b: b.content }]);
  if (conflict && conflict[0] >= CLEF_MIN_CONFLICT) {
    audit(deps.sql, "merge_refused", b.id, "system", { with: a.id, reason: "contradiction", conflict: Number(conflict[0].toFixed(4)) });
    return null;
  }
  const [short, long] = a.content.length <= b.content.length ? [a, b] : [b, a];
  if (!lostDetails(short.content, long.content).length && isNothingMissing(await ask(mergeCheckPrompt(a.content, b.content, long.content), 600)))
    return long.content;
  const merged = cleanMerged(await ask(mergePrompt(a.content, b.content), 600));
  if (!merged || merged.length > MAX_CONTENT_LEN || looksLikeSecret(merged)) return null;
  if (lostDetails(a.content, merged).length || lostDetails(b.content, merged).length) return null;
  return isNothingMissing(await ask(mergeCheckPrompt(a.content, b.content, merged), 600)) ? merged : null;
}

function applyMerge(deps: MergeDeps, a: MergeRow, b: MergeRow, content: string, hash: string, run: string): string[] {
  const { sql } = deps;
  const winProv = strongerProvenance(a.provenance, b.provenance);
  const bounds = unionEventBounds(a, b);
  const kept = content === a.content ? a : content === b.content ? b : null;
  if (kept) {
    const other = kept === a ? b : a;
    const keptPrev: {
      prev_provenance: string | null; prev_supersedes: string | null;
      prev_event_start: string | null; prev_event_end: string | null;
      post_content_hash: string; post_source_date: string | null; post_type: string;
      bumped_evidence?: BumpedEvidence[];
    } = {
      prev_provenance: kept.provenance ?? null,
      prev_supersedes: kept.supersedes ?? null,
      prev_event_start: kept.event_start ?? null,
      prev_event_end: kept.event_end ?? null,
      post_content_hash: kept.content_hash,
      post_source_date: kept.source_date ?? null,
      post_type: kept.type,
    };
    sql.exec(
      `UPDATE memories SET supersedes = COALESCE(supersedes, ?), provenance = ?, event_start = ?, event_end = ? WHERE id = ?`,
      other.id, winProv, bounds.event_start, bounds.event_end, kept.id,
    );
    deps.markSuperseded(other.id, kept.id, "system");
    // Record audit row first so newly added corroboration rows carry origin_merge_id = mergeAuditId.
    audit(sql, "merge", kept.id, "system", { run, into: kept.id, from: [other.id], kept: true, kept_prev: keptPrev });
    const mergeAuditId = Number(sql.exec(`SELECT last_insert_rowid() AS id`).one().id);
    const mergedEv = unionEvidence(sql, kept.id, [other.id], { originMergeId: mergeAuditId });
    if (mergedEv.bumped.length) {
      sql.exec(
        `UPDATE audit SET details = json_set(details, '$.kept_prev.bumped_evidence', json(?)) WHERE id = ?`,
        JSON.stringify(mergedEv.bumped), mergeAuditId,
      );
    }
    markAreaSummaryDirty(sql, kept.area);
    return [other.id];
  }
  if (findByHash(sql, hash) || isExcluded(sql, hash)) return [];
  const [older, newer] = a.created_at <= b.created_at ? [a, b] : [b, a];
  const id = newId(); const t = now();
  const sourceDate = [a.source_date, b.source_date].filter(Boolean).sort().pop() ?? null;
  sql.exec(
    `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, provenance, seen_count, last_seen_at, event_start, event_end)
     VALUES (?, ?, ?, 'active', ?, ?, ?, NULL, ?, NULL, ?, ?, ?, 1, NULL, ?, ?)`,
    id, content, a.type, older.id, `merged from ${older.id} and ${newer.id}`, hash, sourceDate, t, t, winProv, bounds.event_start, bounds.event_end,
  );
  // Union distinct corroboration rows from both originals without inventing a synthetic extra count.
  unionEvidence(sql, id, [older.id, newer.id]);
  deps.markSuperseded(older.id, id, "system");
  deps.markSuperseded(newer.id, id, "system");
  labelArea(sql, id, { run });
  queueTag(sql, id, hash);
  audit(sql, "merge", id, "system", {
    run, into: id, from: [older.id, newer.id],
    post_content_hash: hash, post_source_date: sourceDate, post_type: a.type,
  });
  markAreaSummaryDirty(sql, a.area);
  enqueueIndexJobs(sql, [id]);
  queueMerge(sql, id);
  return [id, older.id, newer.id];
}

export async function mergeInBackground(deps: MergeDeps) {
  const { sql } = deps;
  const jobs = dueJobs(sql, "merge", MERGE_JOB_BATCH);
  if (!jobs.length) return;
  const run = `merge-${now()}`;
  const changed: string[] = [];
  for (const j of jobs) {
    const id = j.target_id, hash = j.content_hash ?? "";
    const done = () => deleteJob(sql, "merge", id, { contentHash: hash });
    const m = mergeRow(sql, id);
    if (!m || m.content_hash !== hash) { done(); continue; }
    if (m.embedded_hash !== m.content_hash || hasJob(sql, "area", id)) {
      if (Date.now() - Date.parse(m.created_at) > MERGE_MAX_WAIT_MS) done();
      else deferJob(sql, "merge", id, 60_000, "waiting for its embedding or area");
      continue;
    }
    const other = closestRepeat(sql, m);
    const pair = other && [m.content_hash, other.content_hash].sort().join(":");
    if (!other || sql.exec(`SELECT 1 FROM merge_checked WHERE pair = ?`, pair).toArray().length) { done(); continue; }
    try {
      const content = await askMerge(deps, m, other);
      const mergedHash = content === null ? null : await contentHash(content);
      // Re-read and revalidate both rows (hash, area, type, untouched) after async model call.
      const a = mergeRow(sql, m.id), b = mergeRow(sql, other.id);
      if (
        content !== null &&
        a?.content_hash === m.content_hash && b?.content_hash === other.content_hash &&
        a.area === m.area && b.area === other.area &&
        a.type === m.type && b.type === other.type
      ) {
        changed.push(...applyMerge(deps, a, b, content, mergedHash!, run));
      }
      sql.exec(`INSERT OR IGNORE INTO merge_checked(pair, checked_at) VALUES (?, ?)`, pair, now());
      done();
    } catch (e) {
      const { gaveUp } = failJob(sql, "merge", id, j.attempts + 1, (e as Error).message, { maxAttempts: MERGE_JOB_MAX_ATTEMPTS });
      if (gaveUp) audit(sql, "merge_gave_up", id, "system", { error: (e as Error).message });
    }
  }
  if (changed.length) await deps.syncIndex(changed);
}

export function listMerges(sql: SqlStorage, limit = 20) {
  const text = (id: string) => (sql.exec(`SELECT content FROM memories WHERE id = ?`, id).toArray()[0]?.content as string | undefined) ?? null;
  return sql.exec(`SELECT id, details, timestamp FROM audit WHERE action = 'merge' ORDER BY id DESC LIMIT ?`, limit).toArray().map((r) => {
    const d = JSON.parse(r.details as string) as { into: string; from: string[]; kept?: boolean; undone?: string };
    return {
      id: r.id as number, at: r.timestamp as string, kept: !!d.kept, undone: d.undone ?? null,
      into: { id: d.into, content: text(d.into) }, from: d.from.map((id) => ({ id, content: text(id) })),
    };
  });
}

export async function undoMerge(deps: MergeDeps, mergeId: number, actor = "ui") {
  const { sql } = deps;
  const r = sql.exec(`SELECT details FROM audit WHERE id = ? AND action = 'merge'`, mergeId).toArray()[0];
  if (!r) return { ok: false, error: "merge not found" };
  const d = JSON.parse(r.details as string) as {
    into: string; from: string[]; kept?: boolean; undone?: string;
    post_content_hash?: string; post_source_date?: string | null; post_type?: string;
    kept_prev?: {
      prev_provenance?: string | null; prev_supersedes?: string | null;
      prev_event_start?: string | null; prev_event_end?: string | null;
      post_content_hash?: string; post_source_date?: string | null; post_type?: string;
      bumped_evidence?: BumpedEvidence[];
    };
  };
  if (d.undone) return { ok: false, error: "this merge was already undone" };
  const survivor = getMemory(sql, d.into);
  if (survivor?.status !== "active" || d.from.some((id) => getMemory(sql, id)?.status !== "superseded"))
    return { ok: false, error: "these memories changed after the merge, so it can't be undone automatically" };
  // Guard BOTH kept and synthetic merges against subsequent content/source_date/type edits, later merges, or replacements.
  const expectedHash = d.kept ? d.kept_prev?.post_content_hash : d.post_content_hash;
  if (expectedHash && survivor.content_hash !== expectedHash) {
    return { ok: false, error: "this memory was edited after the merge, so it can't be undone automatically" };
  }
  const hasExpectedDate = d.kept
    ? d.kept_prev?.post_source_date !== undefined
    : d.post_source_date !== undefined;
  const expectedDate = d.kept ? d.kept_prev?.post_source_date : d.post_source_date;
  if (hasExpectedDate && (survivor.source_date ?? null) !== (expectedDate ?? null)) {
    return { ok: false, error: "this memory's date was edited after the merge, so it can't be undone automatically" };
  }
  const expectedType = d.kept ? d.kept_prev?.post_type : d.post_type;
  if (expectedType && survivor.type !== expectedType) {
    return { ok: false, error: "this memory's type was edited after the merge, so it can't be undone automatically" };
  }
  const laterMerge = sql.exec(
    `SELECT 1 FROM audit WHERE action = 'merge' AND id > ? AND json_extract(details, '$.undone') IS NULL
     AND (json_extract(details, '$.into') = ? OR EXISTS (SELECT 1 FROM json_each(details, '$.from') WHERE value = ?)) LIMIT 1`,
    mergeId, d.into, d.into,
  ).toArray().length > 0;
  if (laterMerge) {
    return { ok: false, error: "this memory was merged again later; undo the newer merge first" };
  }
  const replacedBy = sql.exec(
    `SELECT 1 FROM memories WHERE supersedes = ? AND status IN ('active', 'proposed') LIMIT 1`,
    d.into,
  ).toArray().length > 0;
  if (replacedBy) {
    return { ok: false, error: "this memory has a pending or active replacement, so the merge can't be undone automatically" };
  }
  const t = now();
  const dirtyAreas = new Set<string>();
  if (survivor.area) dirtyAreas.add(survivor.area);
  for (const id of d.from) {
    const prev = getMemory(sql, id);
    if (prev?.area) dirtyAreas.add(prev.area);
    sql.exec(`UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?`, t, id);
  }
  if (d.kept) {
    // Remove ONLY the corroborations introduced by this merge & restore any bumped overlapping timestamps.
    reverseMergeEvidence(sql, d.into, mergeId, d.kept_prev?.bumped_evidence);
    if (d.kept_prev) {
      const clearSup = survivor.supersedes && d.from.includes(survivor.supersedes);
      sql.exec(
        `UPDATE memories SET provenance = ?, supersedes = ?, event_start = ?, event_end = ? WHERE id = ?`,
        d.kept_prev.prev_provenance ?? null,
        clearSup ? (d.kept_prev.prev_supersedes ?? null) : survivor.supersedes,
        d.kept_prev.prev_event_start !== undefined ? d.kept_prev.prev_event_start : (survivor.event_start ?? null),
        d.kept_prev.prev_event_end !== undefined ? d.kept_prev.prev_event_end : (survivor.event_end ?? null),
        d.into,
      );
    } else {
      sql.exec(`UPDATE memories SET supersedes = NULL WHERE id = ? AND supersedes IN (${d.from.map(() => "?").join(",")})`, d.into, ...d.from);
    }
  } else {
    const gone = getMemory(sql, d.into);
    sql.exec(`DELETE FROM memories WHERE id = ?`, d.into);
    if (gone) recordMemoryChange(sql, d.into, "deleted", gone.area, { actor });
    clearMemoryTags(sql, d.into);
  }
  for (const a of dirtyAreas) markAreaSummaryDirty(sql, a);
  deleteJob(sql, "merge", d.into);
  sql.exec(`UPDATE audit SET details = json_set(details, '$.undone', ?) WHERE id = ?`, t, mergeId);
  audit(sql, "merge_undo", d.into, actor, { merge: mergeId, restored: d.from });
  return { ok: true, restored: d.from.length, ...(await deps.indexNow([d.into, ...d.from])) };
}
