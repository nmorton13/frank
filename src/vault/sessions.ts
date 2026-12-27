// Session capture, background digest, surprisal fast-track, staging with evidence trails, and promotion.
import type { Env } from "../env";
import {
  AI_TIMEOUT_MS, bestMatch, CLEF_MIN_CONFLICT, contentHash, cosine, isSessionProvenance,
  looksLikeSecret, MAX_CONTENT_LEN, MAX_SESSION_LEN, metadataProblem,
  parseDigestCandidates, SESSION_CONFLICT_SIM, SESSION_DROP_SIM, SESSION_STAGE_SIM,
  sessionDigestPrompt, strongerProvenance, unitVector,
} from "../helpers";
import { runChat } from "./ai";
import { recordCorroboration, sessionSourceKey } from "./corroboration";
import { embedTexts } from "./index-sync";
import { deleteJob, dueJobs, enqueueHashJob, failJob } from "./jobs";
import { privateAreaNames } from "./policies";
import { judgeConflicts } from "./recall";
import { audit, findByHash, isExcluded, newId, now, SESSION_DIGEST_BATCH, SESSION_DIGEST_MAX_ATTEMPTS } from "./types";

export interface StagedEvidenceEntry {
  session_id: string;
  snippet: string;
  at: string;
}

const MAX_STAGED_EVIDENCE = 5;

const PROV_ORDER: Record<string, number> = {
  explicit_user: 4,
  observed_pattern: 3,
  tool_result: 2,
  inferred: 1,
};

function provRank(p: string | null | undefined): number {
  return p && p in PROV_ORDER ? PROV_ORDER[p] : 0;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

export interface SessionDeps {
  sql: SqlStorage;
  env: Env;
  scheduleAlarm: () => Promise<void>;
  /** Whether a session ingested with no explicit override may passively corroborate active memories. */
  defaultAllowCorroboration?: () => boolean;
  /** Insert a proposed memory from session digest / fast-track (skips quality gate). */
  insertProposed: (input: {
    content: string; type: string; source?: string | null; similar_to?: string | null;
    provenance?: string | null; seen_count?: number | null; source_sessions?: string[]; actor: string;
  }) => Promise<{ ok: boolean; id?: string; error?: string; duplicate?: boolean }>;
}

export function queueSessionDigest(sql: SqlStorage, sessionId: string, contentHash: string) {
  enqueueHashJob(sql, "session_digest", sessionId, contentHash, false);
}

export async function logSession(
  deps: SessionDeps,
  input: { content: string; source?: string; actor?: string; allowCorroboration?: boolean },
): Promise<{ ok: boolean; session_id?: string; error?: string; status?: string }> {
  const actor = input.actor ?? "agent";
  const content = (input.content ?? "").trim();
  if (!content) return { ok: false, error: "content is empty" };
  if (content.length > MAX_SESSION_LEN) {
    return { ok: false, error: `session too long (max ${MAX_SESSION_LEN} chars); trim the dump before logging` };
  }
  if (looksLikeSecret(content)) {
    audit(deps.sql, "reject_secret", null, actor, { reason: "session looks like a secret; not stored" });
    return { ok: false, status: "rejected", error: "Content looks like a secret/credential and was NOT stored." };
  }
  const meta = metadataProblem({ source: input.source });
  if (meta?.kind === "secret") {
    audit(deps.sql, "reject_secret", null, actor, { reason: "session metadata looks like a secret; not stored" });
    return { ok: false, status: "rejected", error: meta.error };
  }
  if (meta) return { ok: false, error: meta.error };

  const allowCorr = input.allowCorroboration !== undefined
    ? (input.allowCorroboration ? 1 : 0)
    : (deps.defaultAllowCorroboration?.() ? 1 : 0);
  const hash = await contentHash(content);
  const id = newId("sess");
  const t = now();
  deps.sql.exec(
    `INSERT INTO sessions(id, content, source, content_hash, status, allow_corroboration, created_at, digested_at)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, NULL)`,
    id, content, input.source ?? null, hash, allowCorr, t,
  );
  queueSessionDigest(deps.sql, id, hash);
  audit(deps.sql, "log_session", null, actor, { session_id: id, chars: content.length, allow_corroboration: Boolean(allowCorr) });
  await deps.scheduleAlarm();
  return { ok: true, session_id: id };
}

export function listSessions(sql: SqlStorage, limit = 50) {
  return sql.exec(
    `SELECT id, source, content_hash, status, allow_corroboration, created_at, digested_at, length(content) AS chars
     FROM sessions ORDER BY created_at DESC LIMIT ?`,
    Math.max(1, Math.min(limit, 200)),
  ).toArray();
}

export interface StagedCandidateRow {
  id: string;
  content: string;
  type: string;
  provenance: string;
  score: number;
  seen_count: number;
  session_id: string | null;
  content_hash: string;
  evidence: StagedEvidenceEntry[];
  seen_sessions: string[];
  created_at: string;
  updated_at: string;
}

export function listStaged(sql: SqlStorage, limit = 50): StagedCandidateRow[] {
  return sql.exec(
    `SELECT id, content, type, provenance, score, seen_count, session_id, content_hash, evidence, seen_sessions, created_at, updated_at
     FROM staged_candidates ORDER BY updated_at DESC LIMIT ?`,
    Math.max(1, Math.min(limit, 200)),
  ).toArray().map((r) => ({
    id: r.id as string,
    content: r.content as string,
    type: r.type as string,
    provenance: r.provenance as string,
    score: Number(r.score),
    seen_count: Number(r.seen_count),
    session_id: (r.session_id as string | null) ?? null,
    content_hash: r.content_hash as string,
    evidence: parseJsonArray<StagedEvidenceEntry>(r.evidence),
    seen_sessions: parseJsonArray<string>(r.seen_sessions),
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
  }));
}

type ActiveHit = { id: string; content: string; content_hash: string; vec: Float32Array };

/** Load embeddings for active NON-PRIVATE memories only so background digestion never couples to private areas. */
function loadActiveEmbeddings(sql: SqlStorage): ActiveHit[] {
  const out: ActiveHit[] = [];
  for (const r of sql.exec(
    `SELECT id, content, content_hash, embedding FROM memories
     WHERE status = 'active' AND embedding IS NOT NULL AND embedded_hash = content_hash
       AND (area IS NULL OR area NOT IN (SELECT name FROM areas WHERE private = 1))`,
  )) {
    out.push({
      id: r.id as string,
      content: r.content as string,
      content_hash: r.content_hash as string,
      vec: unitVector(new Float32Array(r.embedding as ArrayBuffer)),
    });
  }
  return out;
}

interface StagedMatch {
  id: string;
  content: string;
  type: string;
  provenance: string;
  score: number;
  seen_count: number;
  session_id: string | null;
  content_hash: string;
  evidence: StagedEvidenceEntry[];
  seen_sessions: string[];
}

function hydrateStagedMatch(r: Record<string, unknown>): StagedMatch {
  const sid = (r.session_id as string | null) ?? null;
  const sessions = parseJsonArray<string>(r.seen_sessions);
  if (!sessions.length && sid) sessions.push(sid);
  const evidence = parseJsonArray<StagedEvidenceEntry>(r.evidence);
  return {
    id: r.id as string,
    content: r.content as string,
    type: r.type as string,
    provenance: r.provenance as string,
    score: Number(r.score),
    seen_count: Number(r.seen_count),
    session_id: sid,
    content_hash: r.content_hash as string,
    evidence,
    seen_sessions: sessions,
  };
}

/** Match an existing staged row by exact content_hash, else by cosine ≥ SESSION_STAGE_SIM on stored embedding. */
function findStagedMatch(sql: SqlStorage, hash: string, unit: Float32Array | null): StagedMatch | null {
  const byHash = sql.exec(
    `SELECT id, content, type, provenance, score, seen_count, session_id, content_hash, evidence, seen_sessions
     FROM staged_candidates WHERE content_hash = ?`,
    hash,
  ).toArray()[0];
  if (byHash) return hydrateStagedMatch(byHash);
  if (!unit) return null;
  let best: { row: Record<string, unknown>; sim: number } | null = null;
  for (const r of sql.exec(
    `SELECT id, content, type, provenance, score, seen_count, session_id, content_hash, evidence, seen_sessions, embedding
     FROM staged_candidates WHERE embedding IS NOT NULL`,
  )) {
    const vec = unitVector(new Float32Array(r.embedding as ArrayBuffer));
    const sim = cosine(unit, vec);
    if (sim < SESSION_STAGE_SIM) continue;
    if (!best || sim > best.sim) best = { row: r, sim };
  }
  return best ? hydrateStagedMatch(best.row) : null;
}

/** True when `memoryId` is still active, unchanged, and outside private areas (re-checked after async awaits). */
function isStillEligibleNonPrivateActive(sql: SqlStorage, memoryId: string, expectedHash: string): boolean {
  const cur = sql.exec(
    `SELECT status, content_hash, area FROM memories WHERE id = ?`,
    memoryId,
  ).toArray()[0];
  if (!cur || cur.status !== "active" || cur.content_hash !== expectedHash) return false;
  if (cur.area && privateAreaNames(sql).includes(cur.area as string)) return false;
  return true;
}

async function digestOne(deps: SessionDeps, sessionId: string, jobHash: string | null, attempts: number) {
  const row = deps.sql.exec(`SELECT id, content, content_hash, status, allow_corroboration FROM sessions WHERE id = ?`, sessionId).toArray()[0];
  if (!row) {
    deleteJob(deps.sql, "session_digest", sessionId);
    return;
  }
  if (row.status === "digested") {
    deleteJob(deps.sql, "session_digest", sessionId, jobHash ? { contentHash: jobHash } : undefined);
    return;
  }
  const allowCorr = Boolean(row.allow_corroboration);
  const text = row.content as string;
  let raw: string;
  try {
    raw = await runChat(deps.env, "chat", {
      prompt: sessionDigestPrompt(text),
      maxTokens: 1200,
      timeoutMs: AI_TIMEOUT_MS,
      label: "session digest",
    });
  } catch (e) {
    const next = attempts + 1;
    const { gaveUp } = failJob(deps.sql, "session_digest", sessionId, next, (e as Error).message, {
      maxAttempts: SESSION_DIGEST_MAX_ATTEMPTS,
    });
    if (gaveUp) {
      deps.sql.exec(`UPDATE sessions SET status = 'failed' WHERE id = ?`, sessionId);
      audit(deps.sql, "session_digest_failed", null, "system", { session_id: sessionId, error: (e as Error).message });
    }
    return;
  }

  const candidates = parseDigestCandidates(raw);
  const kept: DigestCandidateWork[] = [];
  const privAreas = privateAreaNames(deps.sql);
  let dropped = 0, corroborated = 0, staged = 0, promoted = 0, fastTracked = 0;
  const sessionKey = sessionSourceKey(sessionId);

  for (const c of candidates) {
    if (c.content.length > MAX_CONTENT_LEN) continue;
    if (looksLikeSecret(c.content)) continue;
    const hash = await contentHash(c.content);
    if (isExcluded(deps.sql, hash)) continue;
    // Visibility-aware exact lookup: private memories never suppress or corroborate from background sessions.
    const existing = findByHash(deps.sql, hash, privAreas);
    if (existing) {
      if (existing.status === "active" && allowCorr) {
        const cr = recordCorroboration(deps.sql, existing.id, sessionKey, "session", now());
        if (cr.corroborated) corroborated++;
        else dropped++;
      } else {
        dropped++;
      }
      continue;
    }
    kept.push({ ...c, hash });
  }

  const vecs = kept.length ? await embedTexts(deps.env, kept.map((c) => c.content)) : null;
  let pool = loadActiveEmbeddings(deps.sql);

  for (let i = 0; i < kept.length; i++) {
    const c = kept[i];
    let unit: Float32Array | null = null;
    if (vecs?.[i]) unit = unitVector(vecs[i]);

    let match = unit && pool.length ? bestMatch(unit, pool) : null;
    // Revalidate selected target BEFORE sending its content to the conflict judge: if a concurrent edit
    // or move-to-private happened during an earlier candidate's await, refresh the non-private pool first.
    if (match && match.sim >= SESSION_CONFLICT_SIM && !isStillEligibleNonPrivateActive(deps.sql, match.item.id, match.item.content_hash)) {
      pool = loadActiveEmbeddings(deps.sql);
      match = unit && pool.length ? bestMatch(unit, pool) : null;
    }
    if (match && match.sim >= SESSION_CONFLICT_SIM && isStillEligibleNonPrivateActive(deps.sql, match.item.id, match.item.content_hash)) {
      const conflict = await judgeConflicts(deps.env, [{ a: c.content, b: match.item.content }]);
      // Revalidate after async conflict judge: an intervening edit, delete, or move to private invalidates the match.
      if (isStillEligibleNonPrivateActive(deps.sql, match.item.id, match.item.content_hash)) {
        if (conflict != null && conflict[0] >= CLEF_MIN_CONFLICT) {
          const r = await deps.insertProposed({
            content: c.content, type: c.type, source: `session:${sessionId}`,
            similar_to: match.item.id, provenance: c.provenance, seen_count: 1,
            source_sessions: [sessionId], actor: "system:session_digest",
          });
          if (r.ok && r.id && !r.duplicate) {
            fastTracked++;
            audit(deps.sql, "session_fast_track", r.id, "system", { session_id: sessionId, similar_to: match.item.id, sim: Number(match.sim.toFixed(4)) });
          }
          continue;
        }
        if (match.sim >= SESSION_DROP_SIM) {
          // Corroborate near-dups ONLY on affirmative non-conflict judgment + allowCorroboration;
          // when judge is unavailable (null), preserve safe drop-only behavior without boosting confidence.
          if (allowCorr && conflict != null && conflict[0] < CLEF_MIN_CONFLICT) {
            const cr = recordCorroboration(deps.sql, match.item.id, sessionKey, "session", now());
            if (cr.corroborated) corroborated++;
            else dropped++;
          } else {
            dropped++;
          }
          continue;
        }
      }
    }

    // Novel (or similar without contradiction) → stage / bump seen_count across distinct sessions.
    const emb = vecs?.[i] ? new Float32Array(vecs[i]).buffer : null;
    const existing = findStagedMatch(deps.sql, c.hash, unit);
    const t = now();
    if (existing) {
      const seenSessions = [...existing.seen_sessions];
      const evidence = [...existing.evidence];
      const isNewSession = !seenSessions.includes(sessionId);
      if (isNewSession) {
        seenSessions.push(sessionId);
        evidence.push({ session_id: sessionId, snippet: c.content.slice(0, 240), at: t });
        while (evidence.length > MAX_STAGED_EVIDENCE) evidence.shift();
      }
      const seen = Math.max(existing.seen_count, seenSessions.length);
      // Deterministic wording precedence: stronger provenance -> higher score -> incoming on exact tie.
      // Keep the winning wording's OWN provenance and score together (never combine low-score explicit_user
      // with high-score inferred from a different candidate in the same session!).
      const inProvRank = provRank(c.provenance);
      const curProvRank = provRank(existing.provenance);
      let incomingWins = inProvRank > curProvRank || (inProvRank === curProvRank && c.score >= existing.score);
      // Guard UNIQUE(content_hash) against colliding with a different staged row.
      if (incomingWins && c.hash !== existing.content_hash) {
        const collision = deps.sql.exec(
          `SELECT id FROM staged_candidates WHERE content_hash = ? AND id != ? LIMIT 1`,
          c.hash, existing.id,
        ).toArray().length > 0;
        if (collision) incomingWins = false;
      }
      const winProv = incomingWins ? c.provenance : existing.provenance;
      const winScore = incomingWins ? c.score : existing.score;
      if (incomingWins) {
        // When wording changes, replace embedding directly (never COALESCE an obsolete vector onto new wording).
        deps.sql.exec(
          `UPDATE staged_candidates
           SET seen_count = ?, score = ?, provenance = ?, type = ?, session_id = ?, updated_at = ?,
               content = ?, content_hash = ?, embedding = ?, evidence = ?, seen_sessions = ?
           WHERE id = ?`,
          seen, winScore, winProv, c.type, sessionId, t, c.content, c.hash, emb,
          JSON.stringify(evidence), JSON.stringify(seenSessions), existing.id,
        );
      } else {
        deps.sql.exec(
          `UPDATE staged_candidates
           SET seen_count = ?, score = ?, provenance = ?, updated_at = ?, evidence = ?, seen_sessions = ?
           WHERE id = ?`,
          seen, winScore, winProv, t, JSON.stringify(evidence), JSON.stringify(seenSessions), existing.id,
        );
      }
      staged++;
      const promote = (winProv === "explicit_user" && winScore >= 6) || seen >= 2;
      if (promote) {
        const r = await promoteStaged(deps, existing.id);
        if (r.ok) promoted++;
      }
    } else {
      const id = newId("stg");
      const seenSessions = [sessionId];
      const evidence: StagedEvidenceEntry[] = [{ session_id: sessionId, snippet: c.content.slice(0, 240), at: t }];
      deps.sql.exec(
        `INSERT INTO staged_candidates(id, content, type, provenance, score, seen_count, session_id, content_hash, embedding, evidence, seen_sessions, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        id, c.content, c.type, c.provenance, c.score, sessionId, c.hash, emb,
        JSON.stringify(evidence), JSON.stringify(seenSessions), t, t,
      );
      staged++;
      audit(deps.sql, "session_stage", null, "system", { staged_id: id, session_id: sessionId, provenance: c.provenance, score: c.score });
      if (c.provenance === "explicit_user" && c.score >= 6) {
        const r = await promoteStaged(deps, id);
        if (r.ok) promoted++;
      }
    }
  }

  const t = now();
  deps.sql.exec(`UPDATE sessions SET status = 'digested', digested_at = ? WHERE id = ?`, t, sessionId);
  deleteJob(deps.sql, "session_digest", sessionId, jobHash ? { contentHash: jobHash } : undefined);
  audit(deps.sql, "session_digest", null, "system", {
    session_id: sessionId, candidates: candidates.length, dropped, corroborated, staged, promoted, fast_tracked: fastTracked,
  });
}

interface DigestCandidateWork {
  content: string;
  type: string;
  provenance: string;
  score: number;
  hash: string;
}

export async function promoteStaged(
  deps: SessionDeps,
  stagedId: string,
): Promise<{ ok: boolean; id?: string; error?: string }> {
  const row = deps.sql.exec(
    `SELECT id, content, type, provenance, score, seen_count, session_id, content_hash, seen_sessions FROM staged_candidates WHERE id = ?`,
    stagedId,
  ).toArray()[0];
  if (!row) return { ok: false, error: "not found" };
  if (isExcluded(deps.sql, row.content_hash as string)) {
    deps.sql.exec(`DELETE FROM staged_candidates WHERE id = ?`, stagedId);
    return { ok: false, error: "excluded" };
  }
  const privAreas = privateAreaNames(deps.sql);
  if (findByHash(deps.sql, row.content_hash as string, privAreas)) {
    deps.sql.exec(`DELETE FROM staged_candidates WHERE id = ?`, stagedId);
    return { ok: false, error: "duplicate" };
  }
  const seenSessions = parseJsonArray<string>(row.seen_sessions);
  if (!seenSessions.length && row.session_id) seenSessions.push(row.session_id as string);
  const prov = isSessionProvenance(row.provenance) ? row.provenance : "inferred";
  const r = await deps.insertProposed({
    content: row.content as string,
    type: row.type as string,
    source: "session:staged",
    provenance: prov,
    seen_count: Math.max(Number(row.seen_count), seenSessions.length || 1),
    source_sessions: seenSessions,
    actor: "system:session_promote",
  });
  if (!r.ok || !r.id) return { ok: false, error: r.error ?? "insert failed" };
  if (r.duplicate) {
    deps.sql.exec(`DELETE FROM staged_candidates WHERE id = ?`, stagedId);
    return { ok: false, error: "duplicate" };
  }
  deps.sql.exec(`DELETE FROM staged_candidates WHERE id = ?`, stagedId);
  audit(deps.sql, "session_promote", r.id, "system", {
    staged_id: stagedId, provenance: prov, seen_count: Math.max(Number(row.seen_count), seenSessions.length || 1), score: Number(row.score),
  });
  return { ok: true, id: r.id };
}

/** Process due session_digest jobs. Returns true when any work was attempted (for alarm pacing). */
export async function digestSessionsInBackground(deps: SessionDeps): Promise<boolean> {
  const jobs = dueJobs(deps.sql, "session_digest", SESSION_DIGEST_BATCH);
  if (!jobs.length) return false;
  for (const j of jobs) {
    try {
      await digestOne(deps, j.target_id, j.content_hash, j.attempts);
    } catch (e) {
      failJob(deps.sql, "session_digest", j.target_id, j.attempts + 1, (e as Error).message, {
        maxAttempts: SESSION_DIGEST_MAX_ATTEMPTS,
      });
    }
  }
  return true;
}

/** Hard-delete expired staged candidates (no exclusion). Returns count deleted. */
export function expireStaged(sql: SqlStorage, cutoffIso: string): number {
  const rows = sql.exec(`SELECT id FROM staged_candidates WHERE updated_at < ?`, cutoffIso).toArray();
  if (!rows.length) return 0;
  sql.exec(`DELETE FROM staged_candidates WHERE updated_at < ?`, cutoffIso);
  audit(sql, "session_stage_expire", null, "system", { deleted: rows.length, cutoff: cutoffIso });
  return rows.length;
}

/** Delete raw sessions past retention. */
export function expireSessions(sql: SqlStorage, cutoffIso: string): number {
  const n = Number(sql.exec(`SELECT COUNT(*) AS n FROM sessions WHERE created_at < ?`, cutoffIso).one().n);
  if (!n) return 0;
  // Drop pending digest jobs for expired sessions first.
  sql.exec(
    `DELETE FROM jobs WHERE kind = 'session_digest' AND target_id IN (SELECT id FROM sessions WHERE created_at < ?)`,
    cutoffIso,
  );
  sql.exec(`DELETE FROM sessions WHERE created_at < ?`, cutoffIso);
  audit(sql, "session_expire", null, "system", { deleted: n, cutoff: cutoffIso });
  return n;
}
