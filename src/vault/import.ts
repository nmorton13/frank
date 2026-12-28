// Bulk import, batch listing, corroboration recording, and undoable batch removal.
import type { Env } from "../env";
import {
  bestMatch, classifySimilarity, CLEF_MIN_CONFLICT, coerceItems, contentHash, deriveEventBounds, ImportItem, looksLikeSecret,
  MAX_CONTENT_LEN, MAX_IMPORT_ITEMS, MAX_IMPORT_TEXT, MemoryStatus, metadataProblem, pickArea, splitImportText,
  strongerProvenance, unionEventBounds, unitVector,
} from "../helpers";
import { areaDefs, labelArea, markAreaSummaryDirty, promoteAreas } from "./areas";
import { batchSourceKey, BumpedEvidence, recordCorroboration, reverseMergeEvidence, reverseSourceKey, seedInitialEvidence } from "./corroboration";
import { embedTexts } from "./index-sync";
import { queueMerge } from "./merge";
import { judgeConflicts } from "./recall";
import { clearMemoryTags, queueTag } from "./tagging";
import { recordMemoryChange } from "./relay";
import { areaExclusionSql, audit, findByHash, getMemory, isExcluded, newId, now } from "./types";

export interface AutomaticMergeRecord {
  auditId: number;
  into: string;
  from: string[];
  kept: boolean;
  postContentHash?: string;
  postSourceDate?: string | null;
  postType?: string;
  keptPrev?: {
    prev_provenance?: string | null;
    prev_supersedes?: string | null;
    prev_event_start?: string | null;
    prev_event_end?: string | null;
    post_content_hash?: string;
    post_source_date?: string | null;
    post_type?: string;
    bumped_evidence?: BumpedEvidence[];
  };
}

export interface ImportDeps {
  sql: SqlStorage;
  env: Env;
  approvalMode: () => "review" | "auto";
  automaticMerges: () => AutomaticMergeRecord[];
  indexNow: (ids: string[]) => Promise<{ indexed: number } | { index_pending: number; warning: string }>;
  scheduleAlarm: () => Promise<void>;
  /** Re-resolve live policy for an OAuth grant across async boundaries (returns null if revoked or no longer allowed bulk). */
  resolveWritePolicy?: (grantId: string) => { excludedAreas: string[]; writeMode: string } | null;
}

/**
 * Import many items under one undoable batch. Exact duplicates (normalized hash), excluded and secret-like
 * items are skipped; exact/near-duplicates matching existing visible active memories corroborate them under
 * `batch:<batchId>` (reversible on undoBatch). When embeddings are available, each item is also compared with
 * existing visible memories (active, proposed, superseded) and with earlier items in the same batch:
 *  - near-identical wording with the same numbers/negations -> skipped as a near-duplicate (and corroborates active matches);
 *  - similar (possibly an update or a contradiction) -> stored with similar_to: 'proposed' for review in review mode,
 *    'active' and flagged as a possible conflict in auto mode;
 *  - otherwise -> stored 'active'.
 */
export async function bulkRememberVault(
  deps: ImportDeps,
  input: { items?: unknown[]; text?: string; source?: string; actor?: string; excludeAreas?: string[]; canCorroborate?: boolean; grantId?: string },
) {
  const resolveExcl = (): { excludedAreas: Set<string>; excludedList: string[] } | null => {
    if (input.grantId && deps.resolveWritePolicy) {
      const live = deps.resolveWritePolicy(input.grantId);
      if (!live || live.writeMode !== "default") return null;
      return { excludedAreas: new Set(live.excludedAreas), excludedList: live.excludedAreas };
    }
    const list = input.excludeAreas ?? [];
    return { excludedAreas: new Set(list), excludedList: list };
  };
  let liveVis = resolveExcl();
  if (!liveVis) return { ok: false, error: "unauthorized" };
  let { excludedAreas, excludedList } = liveVis;
  const isHidden = (area: string | null) => excludedAreas.size > 0 && (area === null ? excludedAreas.has("general") : excludedAreas.has(area));
  const actor = input.actor ?? "import";
  const batchMeta = metadataProblem({ source: input.source });
  if (batchMeta) return { ok: false, error: batchMeta.error };
  if ((input.items?.length ?? 0) > MAX_IMPORT_ITEMS) return { ok: false, error: `too many items: at most ${MAX_IMPORT_ITEMS} per import; split it into batches` };
  if (typeof input.text === "string" && input.text.length > MAX_IMPORT_TEXT) return { ok: false, error: `text too long: at most ${MAX_IMPORT_TEXT} characters per import; split it into batches` };
  const items: ImportItem[] = input.items ? coerceItems(input.items) : splitImportText(typeof input.text === "string" ? input.text : "");
  if (items.length > MAX_IMPORT_ITEMS) return { ok: false, error: `too many items: the text splits into ${items.length}, at most ${MAX_IMPORT_ITEMS} per import; split it into batches` };
  const batchId = newId("batch"); const t = now();
  const batchKey = batchSourceKey(batchId);
  const auto = deps.approvalMode() === "auto";
  // Passive bulk corroboration requires auto mode AND an eligible caller (never in review mode or propose_only).
  const canCorroborate = auto && (input.canCorroborate ?? true);
  // notStored: forget-record matches for restricted apps, reported without naming the forget record (accepted risk L1).
  let duplicates = 0, excluded = 0, notStored = 0, secrets = 0, invalid = 0;
  const seen = new Set<string>();
  // Defer corroboration writes (storing expected content_hash!) until synchronous batch commit.
  const pendingCorroborate = new Map<string, string>();
  const queueCorroborate = (match: { id: string; status: string; batch_id: string | null; content_hash: string }) => {
    if (!canCorroborate || match.status !== "active" || match.batch_id === batchId) return;
    pendingCorroborate.set(match.id, match.content_hash);
  };

  const candidates: (ImportItem & { content: string; hash: string })[] = [];
  for (const it of items) {
    const content = it.content.trim();
    if (!content || content.length > MAX_CONTENT_LEN) { invalid++; continue; }
    if (looksLikeSecret(content)) { secrets++; continue; }
    const meta = metadataProblem(it);
    if (meta) { if (meta.kind === "secret") secrets++; else invalid++; continue; }
    const hash = await contentHash(content);
    if (seen.has(hash)) { duplicates++; continue; }
    const existing = findByHash(deps.sql, hash, excludedList);
    if (existing) {
      seen.add(hash);
      duplicates++;
      queueCorroborate(existing);
      continue;
    }
    if (isExcluded(deps.sql, hash)) {
      if (excludedAreas.size > 0) { seen.add(hash); notStored++; }
      else excluded++;
      continue;
    }
    seen.add(hash);
    candidates.push({ ...it, content, hash });
  }

  const vecs = candidates.length ? await embedTexts(deps.env, candidates.map((c) => c.content)) : null;
  // Re-resolve live grant authorization after async embedTexts() so newly private areas never leak in near_duplicate_items!
  liveVis = resolveExcl();
  if (!liveVis) return { ok: false, error: "unauthorized" };
  excludedAreas = liveVis.excludedAreas;
  excludedList = liveVis.excludedList;

  type PoolItem = { id: string; content: string; status: string; batch_id: string | null; content_hash: string; vec: Float32Array };
  const pool: PoolItem[] = [];
  if (vecs) {
    const excl = areaExclusionSql(excludedAreas);
    const extra = excl.clause ? ` AND ${excl.clause}` : "";
    for (const r of deps.sql.exec(
      `SELECT id, content, status, batch_id, content_hash, embedding FROM memories
       WHERE status IN ('active','proposed','superseded') AND embedding IS NOT NULL AND embedded_hash = content_hash${extra}`,
      ...excl.args,
    )) {
      pool.push({
        id: r.id as string, content: r.content as string, status: r.status as string,
        batch_id: (r.batch_id as string | null) ?? null,
        content_hash: r.content_hash as string,
        vec: unitVector(new Float32Array(r.embedding as ArrayBuffer)),
      });
    }
  }

  const nearDuplicates: { content: string; matches_id: string; matches: string; similarity: number }[] = [];
  const areas = areaDefs(deps.sql).filter((a) => !excludedAreas.has(a.name));
  const inserted: { id: string; type: string; status: string; content: string }[] = [];
  const review: { id: string; similar_to: string; similarity: number }[] = [];
  candidates.forEach((c, i) => {
    // Check again: a forget or an identical save may have landed while we waited for embeddings.
    // From here through batch creation nothing awaits, so no other request can interleave.
    if (isExcluded(deps.sql, c.hash)) {
      if (excludedAreas.size > 0) notStored++;
      else excluded++;
      return;
    }
    const existingPost = findByHash(deps.sql, c.hash, excludedList);
    if (existingPost) {
      duplicates++;
      queueCorroborate(existingPost);
      return;
    }
    const type = c.type ?? "note";
    const src = c.source ?? input.source ?? null;
    const picked = pickArea({ content: c.content, type, source: src }, {}, areas);
    if (isHidden(picked.area)) { invalid++; return; }
    let status: MemoryStatus = "active";
    let similarTo: string | null = null, similarity = 0;
    let unit: Float32Array | null = null;
    if (vecs) {
      unit = unitVector(vecs[i]);
      const best = bestMatch(unit, pool);
      const verdict = best ? classifySimilarity(best.sim, c.content, best.item.content) : "new";
      if (best && verdict === "near_duplicate") {
        nearDuplicates.push({ content: c.content, matches_id: best.item.id, matches: best.item.content, similarity: Number(best.sim.toFixed(4)) });
        queueCorroborate(best.item);
        return;
      }
      if (best && verdict === "similar") {
        if (!auto) status = "proposed";
        similarTo = best.item.id;
        similarity = Number(best.sim.toFixed(4));
      }
    }
    const id = newId();
    const bounds = deriveEventBounds({ source_date: c.source_date ?? null, content: c.content, type, batch_id: batchId, created_at: t });
    deps.sql.exec(
      `INSERT INTO memories(id, content, type, status, supersedes, source, content_hash, batch_id, source_date, confirmed_at, created_at, updated_at, similar_to, embedding, embedded_hash, seen_count, last_seen_at, event_start, event_end)
       VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
      id, c.content, type, status, src, c.hash, batchId, c.source_date ?? null, t, t, similarTo,
      vecs ? new Float32Array(vecs[i]).buffer : null, vecs ? c.hash : null, bounds.event_start, bounds.event_end);
    seedInitialEvidence(deps.sql, id, batchKey, "batch", t);
    if (similarTo) review.push({ id, similar_to: similarTo, similarity });
    labelArea(deps.sql, id, { areas, run: batchId, excludeAreas: excludedList });
    queueTag(deps.sql, id, c.hash);
    queueMerge(deps.sql, id);
    inserted.push({ id, type, status, content: c.content });
    // Later items in the same batch are compared against this one too.
    if (unit) pool.push({ id, content: c.content, status, batch_id: batchId, content_hash: c.hash, vec: unit });
  });

  // Commit deferred corroborations (verifying exact content_hash!) AND the batch record synchronously
  // BEFORE any async conflict judgment, so imported rows & corroborations can NEVER exist without their batch.
  const corroboratedIds = new Set<string>();
  for (const [targetId, expectedHash] of pendingCorroborate) {
    const cur = getMemory(deps.sql, targetId);
    if (!cur || cur.status !== "active" || cur.batch_id === batchId || cur.content_hash !== expectedHash || isHidden(cur.area)) continue;
    const r = recordCorroboration(deps.sql, targetId, batchKey, "batch", t);
    if (r.corroborated) corroboratedIds.add(targetId);
  }
  const hasBatch = inserted.length > 0 || corroboratedIds.size > 0;
  if (hasBatch) {
    deps.sql.exec(`INSERT INTO batches(id, source, added, created_at) VALUES (?, ?, ?, ?)`, batchId, input.source ?? null, inserted.length, t);
    if (inserted.length) promoteAreas(deps.sql, batchId);
  }

  // In auto mode a similar item is flagged as a possible conflict only if Clef finds a contradiction (without Clef, all stay flagged).
  if (auto && review.length) {
    const text = (id: string) => (deps.sql.exec(`SELECT content FROM memories WHERE id = ?`, id).toArray()[0]?.content as string) ?? "";
    const conflict = await judgeConflicts(deps.env, review.map((r) => ({ a: text(r.similar_to), b: text(r.id) })));
    if (conflict) for (let i = review.length - 1; i >= 0; i--) {
      if (conflict[i] >= CLEF_MIN_CONFLICT) continue;
      deps.sql.exec(`UPDATE memories SET similar_to = NULL WHERE id = ?`, review[i].id);
      review.splice(i, 1);
    }
  }
  audit(deps.sql, "bulk_remember", null, actor, {
    batch_id: hasBatch ? batchId : null, added: inserted.length, corroborated: corroboratedIds.size,
    needs_review: auto ? 0 : review.length, possible_conflicts: auto ? review.length : 0, near_duplicates: nearDuplicates.length,
    duplicates, excluded, not_stored: notStored, secrets, invalid,
  });
  const idx = await deps.indexNow(inserted.map((m) => m.id));
  await deps.scheduleAlarm();
  return {
    ok: true, batch_id: hasBatch ? batchId : null, total: items.length,
    added: inserted.length, active: auto ? inserted.length : inserted.length - review.length,
    corroborated: corroboratedIds.size,
    needs_review: auto ? 0 : review.length, possible_conflicts: auto ? review.length : 0, duplicates, near_duplicates: nearDuplicates.length, excluded,
    ...(notStored ? { not_stored: notStored } : {}), secrets_skipped: secrets, invalid,
    ...(vecs ? {} : { dedupe_warning: "embeddings unavailable; only exact duplicates were detected" }),
    [auto ? "conflicts" : "review"]: review.slice(0, 100), near_duplicate_items: nearDuplicates.slice(0, 100),
    ...idx,
  };
}

/**
 * Remove a batch's memories, reverse its corroborations on surviving memories, and undo what automatic merging
 * wrote from them. Memories that an approved item from the batch replaced, or that were merged with one, become
 * active again unless something else has replaced them since.
 */
export async function undoBatchVault(deps: ImportDeps, batchId: string, actor = "ui") {
  const rows = deps.sql.exec(`SELECT id, status, supersedes, area FROM memories WHERE batch_id = ?`, batchId).toArray();
  const removed = new Set(rows.map((r) => r.id as string));
  const replaced = new Set(rows.filter((r) => r.status === "active" && r.supersedes).map((r) => r.supersedes as string));
  const dirtyAreas = new Set<string>();
  for (const r of rows) if (r.area) dirtyAreas.add(r.area as string);

  // Follow non-kept automatic merges that consumed any batch memory.
  const merges = deps.automaticMerges();
  const syntheticDescendants: AutomaticMergeRecord[] = [];
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of merges) {
      if (!m.kept && !removed.has(m.into) && m.from.some((f) => removed.has(f))) {
        removed.add(m.into);
        syntheticDescendants.push(m);
        grew = true;
      }
    }
  }
  // Atomically validate all synthetic descendants BEFORE mutating any row: refuse if any was edited or replaced.
  for (const sm of syntheticDescendants) {
    const desc = getMemory(deps.sql, sm.into);
    if (!desc) continue;
    if (sm.postContentHash && desc.content_hash !== sm.postContentHash) {
      return { ok: false, error: `cannot undo batch: merged memory ${sm.into} was edited after merging` };
    }
    if (sm.postSourceDate !== undefined && (desc.source_date ?? null) !== (sm.postSourceDate ?? null)) {
      return { ok: false, error: `cannot undo batch: merged memory ${sm.into}'s date was edited after merging` };
    }
    if (sm.postType && desc.type !== sm.postType) {
      return { ok: false, error: `cannot undo batch: merged memory ${sm.into}'s type was edited after merging` };
    }
    const replacedByOutside = deps.sql.exec(
      `SELECT id FROM memories WHERE supersedes = ? AND status IN ('active', 'proposed') LIMIT 1`,
      sm.into,
    ).toArray().some((r) => !removed.has(r.id as string));
    if (replacedByOutside) {
      return { ok: false, error: `cannot undo batch: merged memory ${sm.into} has a subsequent replacement` };
    }
  }
  for (const m of merges) if (removed.has(m.into)) m.from.forEach((f) => replaced.add(f));

  // Reverse attributable kept-merge contributions where a batch memory was merged into a surviving non-batch row.
  const t = now();
  const reversedMerges: number[] = [];
  const reversedMergeSet = new Set<number>();
  const touchedSurvivors = new Set<string>();
  for (const m of merges) {
    if (!m.kept || removed.has(m.into) || !m.from.some((f) => removed.has(f))) continue;
    const survivor = getMemory(deps.sql, m.into);
    if (!survivor) continue;
    reverseMergeEvidence(deps.sql, survivor.id, m.auditId, m.keptPrev?.bumped_evidence);
    deps.sql.exec(`UPDATE audit SET details = json_set(details, '$.undone', ?) WHERE id = ?`, t, m.auditId);
    reversedMerges.push(m.auditId);
    reversedMergeSet.add(m.auditId);
    touchedSurvivors.add(survivor.id);
    if (survivor.area) dirtyAreas.add(survivor.area);
  }
  // Mark removed synthetic merges undone in audit too.
  for (const sm of syntheticDescendants) {
    deps.sql.exec(`UPDATE audit SET details = json_set(details, '$.undone', ?) WHERE id = ?`, t, sm.auditId);
    reversedMerges.push(sm.auditId);
    reversedMergeSet.add(sm.auditId);
  }
  // Reconcile metadata AND rebase every surviving kept merge's `kept_prev` snapshot on each touched survivor,
  // so subsequent sequential undoMerge calls never resurrect deleted batch metadata or dangling supersedes IDs.
  for (const survivorId of touchedSurvivors) {
    const survivor = getMemory(deps.sql, survivorId);
    if (!survivor) continue;
    const allForSurvivor = merges
      .filter((m) => m.kept && m.into === survivorId)
      .sort((a, b) => a.auditId - b.auditId);
    const earliest = allForSurvivor[0];
    const kp = earliest?.keptPrev;
    const surviving = allForSurvivor.filter((m) => !reversedMergeSet.has(m.auditId));
    // Always repair dangling `supersedes` pointing to a removed batch memory even if temporal metadata was edited!
    const cleanSup = (s: string | null) => (s && removed.has(s) ? null : s);
    let curSup = cleanSup(kp?.prev_supersedes ?? survivor.supersedes);
    const unchanged = !!kp &&
      (!kp.post_content_hash || survivor.content_hash === kp.post_content_hash) &&
      (kp.post_source_date === undefined || (survivor.source_date ?? null) === (kp.post_source_date ?? null)) &&
      (!kp.post_type || survivor.type === kp.post_type);
    if (!unchanged) {
      if (survivor.supersedes && removed.has(survivor.supersedes)) {
        const nextSup = surviving[0]?.from.find((fid) => !removed.has(fid)) ?? cleanSup(kp?.prev_supersedes ?? null);
        deps.sql.exec(`UPDATE memories SET supersedes = ? WHERE id = ?`, nextSup, survivorId);
      }
      continue;
    }
    let prov: string | null = kp.prev_provenance ?? null;
    let bounds: { event_start: string | null; event_end: string | null } = {
      event_start: kp.prev_event_start !== undefined ? kp.prev_event_start : (survivor.event_start ?? null),
      event_end: kp.prev_event_end !== undefined ? kp.prev_event_end : (survivor.event_end ?? null),
    };
    for (const sm of surviving) {
      // Rebase this surviving merge's `kept_prev` snapshot to reflect the reconciled pre-sm state (without deleted batch)!
      const rebasedPrev = {
        ...(sm.keptPrev ?? {}),
        prev_provenance: prov,
        prev_supersedes: curSup,
        prev_event_start: bounds.event_start,
        prev_event_end: bounds.event_end,
      };
      deps.sql.exec(
        `UPDATE audit SET details = json_set(details, '$.kept_prev', json(?)) WHERE id = ?`,
        JSON.stringify(rebasedPrev), sm.auditId,
      );
      for (const fid of sm.from) {
        const fm = getMemory(deps.sql, fid);
        if (!fm) continue;
        prov = strongerProvenance(prov, fm.provenance);
        bounds = unionEventBounds(bounds, fm);
        if (!curSup) curSup = fid;
      }
    }
    deps.sql.exec(
      `UPDATE memories SET provenance = ?, supersedes = ?, event_start = ?, event_end = ? WHERE id = ?`,
      prov, curSup, bounds.event_start, bounds.event_end, survivorId,
    );
  }

  // Delete batch & non-kept merged descendants (DB trigger cleans their memory_corroborations).
  const ids = [...removed];
  for (const id of ids) {
    const cur = getMemory(deps.sql, id);
    if (cur?.area) dirtyAreas.add(cur.area);
    deps.sql.exec(`DELETE FROM memories WHERE id = ?`, id);
    if (cur) recordMemoryChange(deps.sql, id, "deleted", cur.area, { actor });
    clearMemoryTags(deps.sql, id);
  }

  // Reverse direct batch corroborations on all surviving memories (preserves later independent evidence).
  const rev = reverseSourceKey(deps.sql, batchSourceKey(batchId));

  const restored: string[] = [];
  for (const id of replaced) {
    if (removed.has(id)) continue;
    const stillReplaced = deps.sql.exec(`SELECT 1 FROM memories WHERE supersedes = ? AND status IN ('active','superseded') LIMIT 1`, id).toArray().length > 0 ||
      merges.some((m) => !reversedMergeSet.has(m.auditId) && !removed.has(m.into) && m.from.includes(id) && getMemory(deps.sql, m.into));
    if (stillReplaced || getMemory(deps.sql, id)?.status !== "superseded") continue;
    deps.sql.exec(`UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?`, t, id);
    const rmem = getMemory(deps.sql, id);
    if (rmem?.area) dirtyAreas.add(rmem.area);
    restored.push(id);
  }
  for (const a of dirtyAreas) markAreaSummaryDirty(deps.sql, a);
  deps.sql.exec(`UPDATE batches SET undone_at = ? WHERE id = ?`, t, batchId);
  audit(deps.sql, "undo_batch", null, actor, {
    batch_id: batchId, removed: ids.length, restored, corroborations_reversed: rev.affected.length, reversed_merges: reversedMerges,
  });
  await deps.indexNow([...ids, ...restored]);
  return { ok: true, removed: ids.length, restored: restored.length, corroborations_reversed: rev.affected.length };
}

export function listBatchesVault(sql: SqlStorage) {
  return sql.exec(
    `SELECT b.*,
       (SELECT COUNT(*) FROM memories m WHERE m.batch_id = b.id) AS remaining,
       (SELECT COUNT(*) FROM memory_corroborations mc
        WHERE mc.source_key = 'batch:' || b.id
          AND mc.memory_id NOT IN (SELECT id FROM memories m2 WHERE m2.batch_id = b.id)) AS corroborated
     FROM batches b ORDER BY created_at DESC LIMIT 100`,
  ).toArray();
}
