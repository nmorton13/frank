// 4-arm retrieval (semantic, BM25 keyword, IDF-weighted tags, bi-temporal dates),
// judged RRF shortlist selection, globally normalized strength-modulated fallback fusion,
// hard after/before date filtering, MMR diversity, and area/general budget loading.
import type { Env } from "../env";
import {
  ActiveArms, applyMmr, AREA_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, areasNamedIn,
  CLEF_MAX, CLEF_MIN_RELEVANCE, CLEF_SEMANTIC_CANDIDATES, corroborationBoost, cosine,
  dominantArea, eventSpanDays, GENERAL_ALL_BUDGET_TOKENS, GENERAL_PREFS_BUDGET_TOKENS, GENERAL_PREFS_MAX_MEMORIES,
  keywordStrengths, MIN_NON_JUDGED_TAG_IDF, normalizeArea, outcomePenalty, parseQueryTemporalWindow,
  parseStoredTags, PROJECT_STALE_DAYS, repoFromSource, resolveArea, RRF_K, sanitizeFtsQuery, scoreFusionHit,
  selectJudgedShortlist, slimMemory, tagIdfWeight, temporalSpanStrength, TYPE_ORDER, validateDateFilter,
  VECTORIZE_TIMEOUT_MS, withTimeout,
} from "../helpers";
import { minSemanticSim, runJudgeConflicts, runJudgeRelevance, useSqliteVectors } from "./ai";
import { areaDefs } from "./areas";
import { embedTexts } from "./index-sync";
import { findMatchingTags } from "./tagging";
import {
  areaExclusionSql, COLS, FRESH_WINDOW_MS, getMemory, hydrateMemory, Memory, RecallHit, RecallMatchArm,
  RecallWhy, scrubHiddenLinks, TAG_EXPANSION_MAX,
} from "./types";

export interface RecallDeps {
  sql: SqlStorage;
  env: Env;
  staleDays?: () => number;
  timezone?: () => string | null;
  nowMs?: () => number;
  /** Re-resolve live excluded areas for an OAuth grant across async boundaries (returns null if revoked). */
  resolveExcluded?: (grantId: string) => string[] | null;
}

export interface TemporalWindowMeta {
  start?: string;
  end?: string;
  mode: "query" | "filter";
  padded?: boolean;
}

const estTokens = (m: Memory | RecallHit, staleDays: number) => Math.ceil(JSON.stringify(slimMemory(m, { staleDays })).length / 4);

/** Load cached embeddings in <=80-ID chunks to stay well under DO SQLite's 100-bind-parameter limit. */
function loadEmbeddings(sql: SqlStorage, ids: string[]): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  if (!ids.length) return out;
  for (let i = 0; i < ids.length; i += 80) {
    const batch = ids.slice(i, i + 80);
    const placeholders = batch.map(() => "?").join(",");
    for (const r of sql.exec(
      `SELECT id, embedding FROM memories WHERE id IN (${placeholders}) AND embedding IS NOT NULL AND embedded_hash = content_hash`,
      ...batch,
    )) {
      out.set(r.id as string, new Float32Array(r.embedding as ArrayBuffer));
    }
  }
  return out;
}

function isAreaExcluded(area: string | null, excluded: Set<string>): boolean {
  if (!excluded.size) return false;
  return area === null ? excluded.has("general") : excluded.has(area);
}

/** SQL overlap predicate for explicit hard date bounds [after, before]. */
function dateFilterSql(after?: string, before?: string, prefix = ""): { clause: string; args: unknown[] } {
  if (!after && !before) return { clause: "", args: [] };
  const s = `${prefix}event_start`;
  const e = `COALESCE(${prefix}event_end, ${prefix}event_start)`;
  if (after && before) return { clause: `${s} IS NOT NULL AND ${s} <= ? AND ${e} >= ?`, args: [before, after] };
  if (after) return { clause: `${s} IS NOT NULL AND ${e} >= ?`, args: [after] };
  return { clause: `${s} IS NOT NULL AND ${s} <= ?`, args: [before!] };
}

/** JS mirror of dateFilterSql for verifying hydrated rows against explicit hard date bounds. */
function matchesDateBounds(m: { event_start?: string | null; event_end?: string | null }, after?: string, before?: string): boolean {
  if (!after && !before) return true;
  if (!m.event_start) return false;
  const end = m.event_end || m.event_start;
  if (after && end < after) return false;
  if (before && m.event_start > before) return false;
  return true;
}

export async function recallMemories(
  deps: RecallDeps,
  input: {
    query: string; limit?: number; type?: string; status?: string; area?: string;
    after?: string; before?: string; complete?: boolean; explain?: boolean; excludeAreas?: string[];
    grantId?: string;
  },
) {
  const dateCheck = validateDateFilter(input.after, input.before);
  if (!dateCheck.ok) {
    return { ok: false, error: dateCheck.error, mode: "none", area: undefined as string | undefined, results: [] as RecallHit[] };
  }
  const resolveLiveExcluded = (): Set<string> | null => {
    if (input.grantId && deps.resolveExcluded) {
      const live = deps.resolveExcluded(input.grantId);
      return live === null ? null : new Set(live);
    }
    return new Set(input.excludeAreas ?? []);
  };
  const initExcluded = resolveLiveExcluded();
  if (initExcluded === null) {
    return { mode: "none", area: undefined as string | undefined, complete: input.complete ? [] as string[] : undefined, results: [] as RecallHit[] };
  }
  const hasHardDateFilter = !!(dateCheck.after || dateCheck.before);
  const staleDays = deps.staleDays ? deps.staleDays() : PROJECT_STALE_DAYS;
  const areas = areaDefs(deps.sql).filter((a) => !initExcluded.has(a.name));
  const asked = normalizeArea(input.area);
  const named = areasNamedIn(input.query ?? "", areas);
  const rawExplicit = asked ? resolveArea(asked, areas) : named.length === 1 ? named[0] : null;
  const explicitArea = rawExplicit && !initExcluded.has(rawExplicit) ? rawExplicit : null;
  // Separate judging from context appending: explicit after/before keeps judging ON while suppressing context dumps.
  const found = await searchMemories(deps, {
    ...input,
    after: dateCheck.after,
    before: dateCheck.before,
    area: explicitArea,
    judge: !!input.complete,
    excludeAreas: [...initExcluded],
  });
  // Re-resolve live exclusions after all async calls (embed/judge) before context appending or returning.
  const excluded = resolveLiveExcluded();
  if (excluded === null) {
    return { mode: "none", area: undefined as string | undefined, complete: input.complete ? [] as string[] : undefined, results: [] as RecallHit[] };
  }
  const excludedList = [...excluded];
  const area = found.area && !excluded.has(found.area) ? found.area : null;
  const attachWhy = (m: Memory | RecallHit, bucket: RecallWhy["bucket"]): Memory | RecallHit => {
    if (!input.explain) return m;
    const h = m as RecallHit;
    const why: RecallWhy = {
      bucket,
      ...(bucket === "search" && h.matched ? { matched: h.matched } : {}),
      ...(bucket === "search" ? { scoring_strategy: found.judged ? "judged" : "fusion" } : {}),
      ...(bucket === "search" && h.ranks ? { ranks: h.ranks } : {}),
      ...(bucket === "search" && h.contributions ? { contributions: h.contributions } : {}),
      ...(bucket === "search" && h.similarity !== undefined ? { similarity: h.similarity } : {}),
      ...(bucket === "search" && h.keyword !== undefined ? { keyword: h.keyword } : {}),
      ...(bucket === "search" && h.relevance !== undefined ? { relevance: h.relevance } : {}),
      ...(bucket === "search" && h.rrf !== undefined ? { rrf: h.rrf } : {}),
      ...(bucket === "search" && h.harmful_penalty ? { harmful_penalty: h.harmful_penalty } : {}),
      ...(bucket === "search" && h.corroboration_boost ? { corroboration_boost: h.corroboration_boost } : {}),
      ...(bucket === "search" && found.mmr ? { mmr: true } : {}),
      est_tokens: estTokens(m, staleDays),
    };
    return { ...m, why } as RecallHit;
  };
  if (!input.complete) {
    const rawResults = found.results.map((h) => attachWhy(h, "search")) as RecallHit[];
    const results = scrubHiddenLinks(deps.sql, rawResults, excludedList);
    return {
      mode: found.mode,
      ...(area ? { area } : {}),
      ...(found.temporal_window ? { temporal_window: found.temporal_window } : {}),
      ...(input.explain ? { total_est_tokens: results.reduce((n, r) => n + (r.why?.est_tokens ?? 0), 0) } : {}),
      results,
    };
  }
  const results: (Memory | RecallHit)[] = found.results.map((h) => attachWhy(h, "search"));
  if (hasHardDateFilter) {
    // Explicit after/before hard filter suppresses whole-area, area_summary, general, and partial dumps (R4).
    const scrubbed = scrubHiddenLinks(deps.sql, results, excludedList);
    return {
      mode: found.mode,
      ...(found.judged ? { judged: true } : {}),
      ...(area ? { area } : {}),
      ...(found.temporal_window ? { temporal_window: found.temporal_window } : {}),
      complete: [] as string[],
      ...(input.explain ? { total_est_tokens: scrubbed.reduce((n, r) => n + ((r as RecallHit).why?.est_tokens ?? 0), 0) } : {}),
      results: scrubbed,
    };
  }
  const seen = new Set(results.map((h) => h.id));
  const complete: string[] = [];
  const add = (label: string, bucket: RecallWhy["bucket"], rows: Memory[] | null) => {
    if (!rows) return;
    complete.push(label);
    for (const m of rows) if (!seen.has(m.id)) { seen.add(m.id); results.push(attachWhy(m, bucket)); }
  };
  let area_summary: { area: string; summary: string; updated_at: string | null } | undefined;
  if (area) {
    const whole = wholeArea(deps.sql, input, area, AREA_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, staleDays);
    if (whole || input.type) add(area, "area", whole);
    else {
      // Include both preferences and 'avoid' anti-patterns when an area overflows its full budget.
      const prefs = wholeArea(deps.sql, { ...input, types: ["preference", "avoid"] }, area, AREA_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, staleDays);
      if (prefs?.length) add(`${area} preferences`, "area_prefs", prefs);
      const srow = deps.sql.exec(`SELECT summary, summary_updated_at FROM areas WHERE name = ? AND summary IS NOT NULL AND summary_dirty = 0`, area).toArray()[0];
      if (srow?.summary) area_summary = { area, summary: srow.summary as string, updated_at: (srow.summary_updated_at as string | null) ?? null };
    }
  }
  const partial: string[] = [];
  if (!excluded.has("general")) {
    const general = wholeArea(deps.sql, input, null, GENERAL_ALL_BUDGET_TOKENS, AREA_ALL_MAX_MEMORIES, staleDays);
    if (general || input.type) add("general", "general", general);
    else {
      const prefs = wholeArea(deps.sql, { ...input, types: ["preference", "avoid"] }, null, GENERAL_PREFS_BUDGET_TOKENS, GENERAL_PREFS_MAX_MEMORIES, staleDays, area);
      if (prefs) add("general preferences", "general_prefs", prefs);
      else {
        const some = preferencesThatFit(deps.sql, input, GENERAL_PREFS_BUDGET_TOKENS, GENERAL_PREFS_MAX_MEMORIES, staleDays, area);
        for (const m of some.rows) if (!seen.has(m.id)) { seen.add(m.id); results.push(attachWhy(m, "general_prefs")); }
        partial.push(`general preferences: ${some.rows.length} of ${some.total} (confirmed first, then newest)`);
      }
    }
  }
  const scrubbed = scrubHiddenLinks(deps.sql, results, excludedList);
  return {
    mode: found.mode,
    ...(found.judged ? { judged: true } : {}),
    ...(area ? { area } : {}),
    ...(area_summary ? { area_summary } : {}),
    ...(found.temporal_window ? { temporal_window: found.temporal_window } : {}),
    complete,
    ...(partial.length ? { partial } : {}),
    ...(input.explain ? { total_est_tokens: scrubbed.reduce((n, r) => n + ((r as RecallHit).why?.est_tokens ?? 0), 0) } : {}),
    results: scrubbed,
  };
}

/** True when a general preference's source explicitly names a different repo than the recall's target area. */
function isOtherRepoPref(m: Memory, targetArea?: string | null): boolean {
  if (!targetArea) return false;
  const repo = repoFromSource(m.source);
  return !!repo && repo !== targetArea;
}

function preferencesThatFit(sql: SqlStorage, input: { status?: string }, budgetTokens: number, maxRows: number, staleDays: number, targetArea?: string | null): { rows: Memory[]; total: number } {
  const w = `${input.status ? "status = ?" : "status IN ('active','proposed')"} AND area IS NULL AND type IN ('preference','avoid')`;
  const args: unknown[] = input.status ? [input.status] : [];
  const all = sql.exec(`SELECT ${COLS} FROM memories WHERE ${w} ORDER BY (confirmed_at IS NULL), updated_at DESC`, ...args).toArray()
    .map((r) => hydrateMemory(r)!)
    .filter((m) => !isOtherRepoPref(m, targetArea));
  const total = all.length;
  const rows: Memory[] = [];
  let used = 0;
  for (const m of all.slice(0, maxRows)) {
    used += JSON.stringify(slimMemory(m, { staleDays })).length;
    if (used > budgetTokens * 4) break;
    rows.push(m);
  }
  return { rows, total };
}

function wholeArea(
  sql: SqlStorage,
  input: { type?: string; types?: string[]; status?: string },
  area: string | null,
  budgetTokens: number,
  maxRows = AREA_ALL_MAX_MEMORIES,
  staleDays = PROJECT_STALE_DAYS,
  targetArea?: string | null,
): Memory[] | null {
  const where = [input.status ? "status = ?" : "status IN ('active','proposed')", area ? "area = ?" : "area IS NULL"];
  const args: unknown[] = input.status ? [input.status] : [];
  if (area) args.push(area);
  if (input.types?.length) {
    where.push(`type IN (${input.types.map(() => "?").join(",")})`);
    args.push(...input.types);
  } else if (input.type) {
    where.push("type = ?");
    args.push(input.type);
  }
  const w = where.join(" AND ");
  const budget = budgetTokens * 4;
  if (!targetArea) {
    const stat = sql.exec(`SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(content)), 0) AS n FROM memories WHERE ${w}`, ...args).one();
    if (Number(stat.c) > maxRows || Number(stat.n) > budget) return null;
  }
  const raw = sql.exec(`SELECT ${COLS} FROM memories WHERE ${w} ORDER BY updated_at DESC`, ...args).toArray().map((r) => hydrateMemory(r)!);
  const rows = area === null && targetArea ? raw.filter((m) => !isOtherRepoPref(m, targetArea)) : raw;
  if (rows.length > maxRows) return null;
  if (rows.reduce((n, m) => n + JSON.stringify(slimMemory(m, { staleDays })).length, 0) > budget) return null;
  const rank = (t: string) => (TYPE_ORDER.includes(t) ? TYPE_ORDER.indexOf(t) : TYPE_ORDER.length);
  return rows.sort((a, b) => rank(a.type) - rank(b.type));
}

export async function searchMemories(
  deps: RecallDeps,
  input: {
    query: string; limit?: number; type?: string; status?: string; area?: string | null;
    after?: string; before?: string; judge?: boolean; excludeAreas?: string[]; grantId?: string;
  },
) {
  const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
  const query = (input.query ?? "").trim();
  if (!query) return { mode: "none", judged: false, mmr: false, area: null as string | null, temporal_window: undefined as TemporalWindowMeta | undefined, results: [] as RecallHit[] };
  const resolveLiveExcluded = (): Set<string> | null => {
    if (input.grantId && deps.resolveExcluded) {
      const live = deps.resolveExcluded(input.grantId);
      return live === null ? null : new Set(live);
    }
    return new Set(input.excludeAreas ?? []);
  };
  let excluded = resolveLiveExcluded();
  if (excluded === null) return { mode: "none", judged: false, mmr: false, area: null as string | null, temporal_window: undefined as TemporalWindowMeta | undefined, results: [] as RecallHit[] };
  const after = input.after;
  const before = input.before;
  const hasHardDateFilter = !!(after || before);
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const timezone = deps.timezone ? deps.timezone() : null;

  const nlWindow = parseQueryTemporalWindow(query, { nowMs, timezone });
  const temporal_window: TemporalWindowMeta | undefined = hasHardDateFilter
    ? { ...(after ? { start: after } : {}), ...(before ? { end: before } : {}), mode: "filter" }
    : nlWindow
      ? { start: nlWindow.start, end: nlWindow.end, mode: "query", ...(nlWindow.padded ? { padded: true } : {}) }
      : undefined;

  const allowed = (m: Memory, excl: Set<string> = excluded!) =>
    !isAreaExcluded(m.area, excl) &&
    matchesDateBounds(m, after, before) &&
    (input.type ? m.type === input.type : true) &&
    (input.status ? m.status === input.status : m.status === "active" || m.status === "proposed");

  const rows = new Map<string, Memory>();
  const eligible = (id: string) => {
    const m = rows.get(id) ?? getMemory(deps.sql, id);
    if (m) rows.set(id, m);
    return !!m && allowed(m);
  };

  // ---------- Arm 1: Semantic ----------
  const minSim = minSemanticSim(deps.env);
  let semantic: string[] = [];
  let semanticOk = false;
  const sims = new Map<string, number>();
  const qv = await embedTexts(deps.env, [query]);
  // Re-resolve live visibility after async embedding (guards against concurrent area renames/policy updates).
  excluded = resolveLiveExcluded();
  if (excluded === null) return { mode: "none", judged: false, mmr: false, area: null as string | null, temporal_window, results: [] as RecallHit[] };
  // Helper for SQL-filtered SQLite vector scoring (local mode, hard date filters, or excluded areas).
  const runSqliteVectorScan = (vec: number[], excl: Set<string>) => {
    sims.clear();
    const vecWhere = ["embedding IS NOT NULL", "embedded_hash = content_hash"];
    const vecArgs: unknown[] = [];
    if (input.type) { vecWhere.push("type = ?"); vecArgs.push(input.type); }
    if (input.status) { vecWhere.push("status = ?"); vecArgs.push(input.status); }
    else vecWhere.push("status IN ('active','proposed')");
    const vecExcl = areaExclusionSql(excl);
    if (vecExcl.clause) { vecWhere.push(vecExcl.clause); vecArgs.push(...vecExcl.args); }
    const vecDate = dateFilterSql(after, before);
    if (vecDate.clause) { vecWhere.push(vecDate.clause); vecArgs.push(...vecDate.args); }
    for (const r of deps.sql.exec(`SELECT id, embedding FROM memories WHERE ${vecWhere.join(" AND ")}`, ...vecArgs)) {
      sims.set(r.id as string, cosine(vec, new Float32Array(r.embedding as ArrayBuffer)));
    }
    semanticOk = true;
  };
  let effectiveArea = input.area && !excluded.has(input.area) ? input.area : null;
  if (qv) {
    // Use direct SQLite vector scoring in local mode, when explicit hard date filters are active,
    // OR when areas are excluded (prevents private records from crowding out public matches in Vectorize topK:100).
    if (useSqliteVectors(deps.env) || hasHardDateFilter || excluded.size > 0) {
      runSqliteVectorScan(qv[0], excluded);
    } else if (deps.env.VECTORIZE) {
      try {
        const res = await withTimeout(deps.env.VECTORIZE.query(qv[0], { topK: 100, returnMetadata: "none" }), VECTORIZE_TIMEOUT_MS, "vectorize query");
        for (const m of res.matches) sims.set(m.id, m.score);
        semanticOk = true;
      } catch (e) { console.warn("vectorize query failed:", (e as Error).message); }
      // Re-resolve live authorization immediately after async Vectorize await!
      excluded = resolveLiveExcluded();
      if (excluded === null) return { mode: "none", judged: false, mmr: false, area: null as string | null, temporal_window, results: [] as RecallHit[] };
      effectiveArea = input.area && !excluded.has(input.area) ? input.area : null;
      if (excluded.size > 0) {
        // Visibility became restricted mid-Vectorize: discard unrestricted results and rescan SQL-filtered SQLite.
        runSqliteVectorScan(qv[0], excluded);
      } else {
        const since = new Date(nowMs - FRESH_WINDOW_MS).toISOString();
        for (const r of deps.sql.exec(`SELECT id, embedding, content_hash, embedded_hash FROM memories
            WHERE updated_at >= ? OR id IN (SELECT target_id FROM jobs WHERE kind = 'index') LIMIT 2000`, since)) {
          const id = r.id as string;
          if (r.embedding && r.embedded_hash === r.content_hash) sims.set(id, cosine(qv[0], new Float32Array(r.embedding as ArrayBuffer)));
          else sims.delete(id);
        }
        if (effectiveArea) {
          const areaWhere = ["area = ?", "embedding IS NOT NULL", "embedded_hash = content_hash"];
          const areaArgs: unknown[] = [effectiveArea];
          if (input.type) { areaWhere.push("type = ?"); areaArgs.push(input.type); }
          if (input.status) { areaWhere.push("status = ?"); areaArgs.push(input.status); }
          else areaWhere.push("status IN ('active','proposed')");
          for (const r of deps.sql.exec(`SELECT id, embedding FROM memories WHERE ${areaWhere.join(" AND ")} ORDER BY updated_at DESC LIMIT 500`, ...areaArgs)) {
            const id = r.id as string;
            if (!sims.has(id)) sims.set(id, cosine(qv[0], new Float32Array(r.embedding as ArrayBuffer)));
          }
        }
      }
    }
    semantic = [...sims.entries()].filter(([id, v]) => v >= minSim && eligible(id))
      .sort((a, b) => b[1] - a[1]).slice(0, 20).map(([id]) => id);
  }

  // ---------- Arm 2: Keyword (FTS5 BM25; visibility-scoped IDF when areas are excluded) ----------
  const scoreVisibleBm25 = (
    matchedRows: { id: string; content: string; area_terms: string | null; updated_at: string }[],
    ftsMatch: string,
    visibleN: number,
  ): { id: string; bm25: number }[] => {
    if (!matchedRows.length) return [];
    const qTerms = ftsMatch
      .split(/\s+OR\s+/)
      .map((s) => s.replace(/^"+|"+$/g, "").replace(/""/g, '"').toLowerCase())
      .filter(Boolean);
    const tokenize = (s: string) => s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    const docs = matchedRows.map((r) => {
      const cToks = tokenize(r.content);
      const aToks = tokenize(r.area_terms ?? "");
      return { id: r.id, updated_at: r.updated_at, cToks, aToks, dl: cToks.length + 0.3 * aToks.length };
    });
    const avgdl = Math.max(1, docs.reduce((acc, d) => acc + d.dl, 0) / docs.length);
    const termMatches = (tok: string, qt: string) => {
      if (tok === qt) return true;
      const stemLen = Math.min(tok.length, qt.length);
      return stemLen >= 4 && tok.slice(0, stemLen - 1) === qt.slice(0, stemLen - 1);
    };
    const dfs = new Map<string, number>();
    for (const qt of qTerms) {
      let df = 0;
      for (const d of docs) {
        if (d.cToks.some((t) => termMatches(t, qt)) || d.aToks.some((t) => termMatches(t, qt))) df++;
      }
      dfs.set(qt, df);
    }
    const N = Math.max(visibleN, docs.length, 1);
    const k1 = 1.2, b = 0.75;
    const scored = docs.map((d) => {
      let score = 0;
      for (const qt of qTerms) {
        const tf = d.cToks.filter((t) => termMatches(t, qt)).length + 0.3 * d.aToks.filter((t) => termMatches(t, qt)).length;
        if (tf <= 0) continue;
        const df = dfs.get(qt) ?? 1;
        const idf = Math.log((N - df + 0.5) / (df + 0.5) + 1);
        score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (d.dl / avgdl))));
      }
      // Return negative score to match FTS5 bm25() polarity (more negative = stronger).
      return { id: d.id, updated_at: d.updated_at, bm25: -(score > 0 ? score : 0.001) };
    });
    scored.sort((a, b) => a.bm25 - b.bm25 || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
    return scored.map(({ id, bm25 }) => ({ id, bm25 }));
  };

  const runFts = (ftsMatch: string | null) => {
    if (!ftsMatch) return [] as { id: string; bm25: number }[];
    const where = ["memories_fts MATCH ?"];
    const args: unknown[] = [ftsMatch];
    if (input.type) { where.push("m.type = ?"); args.push(input.type); }
    if (input.status) { where.push("m.status = ?"); args.push(input.status); }
    else where.push("m.status IN ('active','proposed')");
    const kwExcl = areaExclusionSql(excluded!, "m.area");
    if (kwExcl.clause) { where.push(kwExcl.clause); args.push(...kwExcl.args); }
    const kwDate = dateFilterSql(after, before, "m.");
    if (kwDate.clause) { where.push(kwDate.clause); args.push(...kwDate.args); }
    if (excluded!.size > 0) {
      // Visibility-scoped BM25: FTS5 MATCH filters eligible visible rows, then IDF/TF are computed strictly over
      // visible rows using the exact same indexed fields (`content`, `area_terms`) so hidden private documents
      // never influence public keyword ranking.
      const cntWhere: string[] = [];
      const cntArgs: unknown[] = [];
      if (input.type) { cntWhere.push("type = ?"); cntArgs.push(input.type); }
      if (input.status) { cntWhere.push("status = ?"); cntArgs.push(input.status); }
      else cntWhere.push("status IN ('active','proposed')");
      const cntExcl = areaExclusionSql(excluded!);
      if (cntExcl.clause) { cntWhere.push(cntExcl.clause); cntArgs.push(...cntExcl.args); }
      const cntDate = dateFilterSql(after, before);
      if (cntDate.clause) { cntWhere.push(cntDate.clause); cntArgs.push(...cntDate.args); }
      const visibleN = Number(deps.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE ${cntWhere.join(" AND ")}`, ...cntArgs).one().n);
      const allMatched = deps.sql.exec(
        `SELECT m.id AS id, m.content AS content, memories_fts.area_terms AS area_terms, m.updated_at AS updated_at, m.area AS area
         FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid WHERE ${where.join(" AND ")}`,
        ...args,
      ).toArray() as { id: string; content: string; area_terms: string | null; updated_at: string; area: string | null }[];
      const rankedAll = scoreVisibleBm25(allMatched, ftsMatch, visibleN);
      const out = rankedAll.slice(0, 20);
      if (effectiveArea) {
        const seenKw = new Set(out.map((r) => r.id));
        const inArea = allMatched.filter((r) => r.area === effectiveArea);
        for (const r of scoreVisibleBm25(inArea, ftsMatch, visibleN).slice(0, 10)) {
          if (!seenKw.has(r.id)) out.push(r);
        }
      }
      return out;
    }
    const out = deps.sql.exec(
      `SELECT m.id AS id, bm25(memories_fts, 1.0, 0.3) AS bm25 FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
       WHERE ${where.join(" AND ")} ORDER BY bm25(memories_fts, 1.0, 0.3), m.updated_at DESC LIMIT 20`, ...args).toArray()
      .map((r) => ({ id: r.id as string, bm25: Number(r.bm25) }));
    if (effectiveArea) {
      const seenKw = new Set(out.map((r) => r.id));
      const areaKw = deps.sql.exec(
        `SELECT m.id AS id, bm25(memories_fts, 1.0, 0.3) AS bm25 FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE ${where.join(" AND ")} AND m.area = ? ORDER BY bm25(memories_fts, 1.0, 0.3), m.updated_at DESC LIMIT 10`, ...args, effectiveArea).toArray()
        .map((r) => ({ id: r.id as string, bm25: Number(r.bm25) }));
      for (const r of areaKw) if (!seenKw.has(r.id)) out.push(r);
    }
    return out;
  };
  // Strip recognized NL date phrases from lexical FTS query so "2026-10-12" does not match "12 workers".
  // Apply temporal-browsing generic verb stripping ONLY for natural-language temporal queries (not plain
  // explicit hard filters like recall("decisions", after: "2026-10-01")).
  const ftsInput = nlWindow ? nlWindow.strippedQuery : query;
  const looseFtsMatch = ftsInput ? sanitizeFtsQuery(ftsInput) : null;
  const strictFtsMatch = ftsInput ? sanitizeFtsQuery(ftsInput, 16, { strict: true, dropTemporalGeneric: !!nlWindow }) : null;
  const keywordRows = runFts(looseFtsMatch);
  const keyword = keywordStrengths(keywordRows);
  const strictKeywordRows = strictFtsMatch === looseFtsMatch ? keywordRows : runFts(strictFtsMatch);
  const strictKeyword = keywordStrengths(strictKeywordRows);

  // ---------- Arm 3: Natural-language temporal overlap ----------
  const temporalIds: string[] = [];
  const temporalStrength = new Map<string, number>();
  if (nlWindow) {
    // Intersect NL window with explicit hard bounds (disjoint -> empty).
    const tStart = after && after > nlWindow.start ? after : nlWindow.start;
    const tEnd = before && before < nlWindow.end ? before : nlWindow.end;
    if (tStart <= tEnd) {
      const tWhere = ["event_start IS NOT NULL", "event_start <= ?", "COALESCE(event_end, event_start) >= ?"];
      const tArgs: unknown[] = [tEnd, tStart];
      if (input.type) { tWhere.push("type = ?"); tArgs.push(input.type); }
      if (input.status) { tWhere.push("status = ?"); tArgs.push(input.status); }
      else tWhere.push("status IN ('active','proposed')");
      const tExcl = areaExclusionSql(excluded);
      if (tExcl.clause) { tWhere.push(tExcl.clause); tArgs.push(...tExcl.args); }
      const tHard = dateFilterSql(after, before);
      if (tHard.clause) { tWhere.push(tHard.clause); tArgs.push(...tHard.args); }
      // Order by narrowest event interval first IN SQL before LIMIT so exact events are never crowded out by broad spans.
      const tRows = deps.sql.exec(
        `SELECT id, event_start, event_end, updated_at FROM memories WHERE ${tWhere.join(" AND ")}
         ORDER BY (julianday(COALESCE(event_end, event_start)) - julianday(event_start)) ASC, event_start DESC, updated_at DESC, id ASC LIMIT 60`,
        ...tArgs,
      ).toArray() as { id: string; event_start: string; event_end: string | null; updated_at: string }[];
      for (const r of tRows.slice(0, 25)) {
        if (!eligible(r.id)) continue;
        temporalIds.push(r.id);
        temporalStrength.set(r.id, temporalSpanStrength(r.event_start, r.event_end));
      }
    }
  }
  const temporalSet = new Set(temporalIds);

  // ---------- Arm 4: Universal IDF-weighted tag expansion ----------
  const expandTags = (seedIds: string[], opts: { judged: boolean }): {
    ids: string[]; scores: Map<string, number>; matchedAll: Set<string>; queryTagIds: Set<string>;
  } => {
    const liveExcl = areaExclusionSql(excluded!);
    const liveExtra = liveExcl.clause ? ` AND ${liveExcl.clause}` : "";
    const liveCount = Number(deps.sql.exec(`SELECT COUNT(*) AS n FROM memories WHERE status IN ('active','proposed')${liveExtra}`, ...liveExcl.args).one().n);
    const maxTagFreq = liveCount >= 20 ? Math.max(5, Math.floor(liveCount * 0.25)) : Number.MAX_SAFE_INTEGER;
    const queryNamedTags = findMatchingTags(deps.sql, query, { excludeAreas: [...excluded!] });
    const queryTagSet = new Set<string>(queryNamedTags);
    const rawSeedTags = new Set<string>(queryNamedTags);
    for (const id of seedIds.slice(0, 5)) {
      const m = rows.get(id) ?? getMemory(deps.sql, id);
      if (m && allowed(m)) {
        rows.set(id, m);
        for (const t of parseStoredTags(m.tags)) rawSeedTags.add(t);
      }
    }
    const seedWeights = new Map<string, number>();
    if (rawSeedTags.size) {
      const rawList = [...rawSeedTags].slice(0, 20);
      const ph = rawList.map(() => "?").join(",");
      const tagExcl = areaExclusionSql(excluded!, "m.area");
      const tagExtra = tagExcl.clause ? ` AND ${tagExcl.clause}` : "";
      for (const r of deps.sql.exec(
        `SELECT mt.tag, COUNT(*) AS n FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
         WHERE mt.tag IN (${ph}) AND m.status IN ('active','proposed')${tagExtra} GROUP BY mt.tag`,
        ...rawList, ...tagExcl.args,
      )) {
        const df = Number(r.n);
        if (df <= 0 || df > maxTagFreq) continue;
        const idf = tagIdfWeight(df, liveCount);
        if (!opts.judged) {
          // Non-judged mode: enforce IDF floor on vaults >= 10, allow rare shared tags (df <= 2) in tiny vaults.
          const ok = liveCount < 10 ? (liveCount >= 3 && df <= 2) : idf >= MIN_NON_JUDGED_TAG_IDF;
          if (!ok) continue;
        }
        seedWeights.set(r.tag as string, Math.max(idf, 0.25));
      }
    }
    const scores = new Map<string, number>();
    const matchedAll = new Set<string>();
    const queryTagIds = new Set<string>();
    if (!seedWeights.size) return { ids: [], scores, matchedAll, queryTagIds };
    const tagList = [...seedWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t]) => t);
    const placeholders = tagList.map(() => "?").join(",");
    const where = [`mt.tag IN (${placeholders})`];
    const args: unknown[] = [...tagList];
    if (input.type) { where.push("m.type = ?"); args.push(input.type); }
    if (input.status) { where.push("m.status = ?"); args.push(input.status); }
    else where.push("m.status IN ('active','proposed')");
    const tExcl = areaExclusionSql(excluded!, "m.area");
    if (tExcl.clause) { where.push(tExcl.clause); args.push(...tExcl.args); }
    const tDate = dateFilterSql(after, before, "m.");
    if (tDate.clause) { where.push(tDate.clause); args.push(...tDate.args); }

    const byId = new Map<string, { score: number; crossArea: boolean; updated: string }>();
    for (const r of deps.sql.exec(
      `SELECT mt.memory_id AS id, mt.tag AS tag, m.area AS area, m.updated_at AS updated_at
       FROM memory_tags mt JOIN memories m ON m.id = mt.memory_id
       WHERE ${where.join(" AND ")}`,
      ...args,
    )) {
      const id = r.id as string;
      if (!eligible(id)) continue;
      matchedAll.add(id);
      if (queryTagSet.has(r.tag as string)) queryTagIds.add(id);
      const w = seedWeights.get(r.tag as string) ?? 0;
      const cur = byId.get(id);
      const crossArea = r.area !== null && r.area !== (effectiveArea ?? null);
      if (cur) cur.score += w;
      else byId.set(id, { score: w, crossArea, updated: r.updated_at as string });
    }
    const ranked = [...byId.entries()].sort((a, b) => {
      if (Math.abs(b[1].score - a[1].score) > 1e-9) return b[1].score - a[1].score;
      if (a[1].crossArea !== b[1].crossArea) return a[1].crossArea ? -1 : 1;
      const uDiff = b[1].updated.localeCompare(a[1].updated);
      return uDiff !== 0 ? uDiff : a[0].localeCompare(b[0]);
    });
    const maxTags = opts.judged ? TAG_EXPANSION_MAX + seedIds.length : TAG_EXPANSION_MAX * 2;
    const ids: string[] = [];
    for (const [id, info] of ranked.slice(0, maxTags)) {
      ids.push(id);
      scores.set(id, info.score);
    }
    return { ids, scores, matchedAll, queryTagIds };
  };

  // Pure date-browse queries (e.g. "what happened in 2023?", "what happened last month?") have no topical terms
  // for a semantic cross-encoder/judge to score; route them directly to deterministic temporal+recency fusion.
  // Keep explicit after/before queries with generic words like "decisions" judged so the judge filters by topic.
  const isDateOnlyBrowse =
    (!!nlWindow && !nlWindow.hasTopicalTerms) ||
    (hasHardDateFilter && !sanitizeFtsQuery(query, 16, { strict: true, dropTemporalGeneric: false }));

  // ---------- Judged Mode (Clef / reranker / LLM) with RRF shortlist ----------
  if (input.judge && !isDateOnlyBrowse) {
    const looseSemantic = [...sims.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).filter(eligible).slice(0, CLEF_SEMANTIC_CANDIDATES);
    const looseSemRank = new Map<string, number>(looseSemantic.map((id, idx) => [id, idx + 1]));
    const kwIds = [...keyword.keys()].filter(eligible);
    const kwRank = new Map<string, number>(kwIds.map((id, idx) => [id, idx + 1]));
    const tempRank = new Map<string, number>(temporalIds.map((id, idx) => [id, idx + 1]));
    const judgeTag = expandTags([...looseSemantic, ...kwIds], { judged: true });
    const jTagRank = new Map<string, number>(judgeTag.ids.map((id, idx) => [id, idx + 1]));
    const { ids, rrfScores } = selectJudgedShortlist({
      semanticIds: looseSemantic,
      keywordIds: kwIds,
      temporalIds,
      tagIds: judgeTag.ids,
      maxTotal: CLEF_MAX,
      maxSemanticReserve: CLEF_SEMANTIC_CANDIDATES,
      maxTemporalReserve: 10,
      maxTagReserve: TAG_EXPANSION_MAX,
    });
    // Snapshot pre-judge hashes across all arms (semantic, strictKeyword, temporal, judged) so both judged
    // and judge-fallback paths drop any row whose content changed during the async judge call.
    const preJudgeHashes = new Map<string, string>();
    for (const id of [...ids, ...semantic, ...strictKeyword.keys(), ...temporalIds]) {
      const m = rows.get(id) ?? getMemory(deps.sql, id);
      if (m) { rows.set(id, m); preJudgeHashes.set(id, m.content_hash); }
    }
    // For temporal queries, surface structured event dates to the judge when not already written in content
    // so memories dated via source_date or decision/project created_at are judgeable on date queries.
    const judgedCandidates = ids.map((id) => {
      const m = rows.get(id)!;
      if ((nlWindow || hasHardDateFilter) && m.event_start && !m.content.includes(m.event_start)) {
        const span = m.event_end && m.event_end !== m.event_start ? `${m.event_start}..${m.event_end}` : m.event_start;
        return { ...m, content: `[${span}] ${m.content}` };
      }
      return m;
    });
    const relevance = ids.length ? await judgeRelevance(deps.env, query, judgedCandidates) : new Map<string, number>();
    // Re-resolve live exclusions after async judge call so concurrent privacy/policy/edit changes cannot leak.
    const postExcluded = resolveLiveExcluded();
    if (postExcluded === null) {
      return { mode: semanticOk ? "hybrid" : "keyword-only", judged: true, mmr: false, area: null as string | null, ...(temporal_window ? { temporal_window } : {}), results: [] as RecallHit[] };
    }
    excluded = postExcluded;
    effectiveArea = input.area && !postExcluded.has(input.area) ? input.area : null;
    if (relevance) {
      const scoredHits: RecallHit[] = [];
      for (const id of ids) {
        const p = relevance.get(id) ?? 0;
        if (p < CLEF_MIN_RELEVANCE) continue;
        // Re-fetch fresh from SQLite and revalidate identity, content hash, status, area, and hard date bounds.
        const fresh = getMemory(deps.sql, id);
        if (!fresh || fresh.content_hash !== preJudgeHashes.get(id) || !allowed(fresh, postExcluded)) continue;
        const penalty = outcomePenalty(fresh.helpful_count, fresh.harmful_count);
        const boost = corroborationBoost(fresh.seen_count);
        const adjusted = Math.max(0, Math.min(1, p + boost) - penalty);
        const matched: RecallMatchArm[] = [];
        // Derive arm membership strictly from the ranked shortlist arms so `matched`, `ranks`, and `contributions` align 1:1.
        if (looseSemRank.has(id)) matched.push("semantic");
        if (kwRank.has(id)) matched.push("keyword");
        if (tempRank.has(id)) matched.push("temporal");
        if (jTagRank.has(id)) matched.push("tag");
        const ranks: { semantic?: number; keyword?: number; temporal?: number; tag?: number } = {
          ...(looseSemRank.has(id) ? { semantic: looseSemRank.get(id) } : {}),
          ...(kwRank.has(id) ? { keyword: kwRank.get(id) } : {}),
          ...(tempRank.has(id) ? { temporal: tempRank.get(id) } : {}),
          ...(jTagRank.has(id) ? { tag: jTagRank.get(id) } : {}),
        };
        const contributions: { semantic?: number; keyword?: number; temporal?: number; tag?: number } = {
          ...(looseSemRank.has(id) ? { semantic: Number((1.3 / (RRF_K + looseSemRank.get(id)!)).toFixed(4)) } : {}),
          ...(kwRank.has(id) ? { keyword: Number((1.0 / (RRF_K + kwRank.get(id)!)).toFixed(4)) } : {}),
          ...(tempRank.has(id) ? { temporal: Number((1.0 / (RRF_K + tempRank.get(id)!)).toFixed(4)) } : {}),
          ...(jTagRank.has(id) ? { tag: Number((0.9 / (RRF_K + jTagRank.get(id)!)).toFixed(4)) } : {}),
        };
        const similarity = sims.has(id) ? Number(sims.get(id)!.toFixed(4)) : undefined;
        const kw = keyword.has(id) ? Number(keyword.get(id)!.toFixed(4)) : undefined;
        const rrf = rrfScores.has(id) ? Number(rrfScores.get(id)!.toFixed(4)) : undefined;
        scoredHits.push({
          ...fresh, matched, similarity, keyword: kw, relevance: Number(p.toFixed(4)), rrf, ranks, contributions,
          ...(penalty ? { harmful_penalty: penalty } : {}),
          ...(boost ? { corroboration_boost: boost } : {}),
          score: Number(adjusted.toFixed(4)),
        });
      }
      scoredHits.sort((a, b) => b.score - a.score);
      const { selected: hits, reordered } = scoredHits.length > 1
        ? applyMmr(scoredHits, loadEmbeddings(deps.sql, scoredHits.map((h) => h.id)), { limit })
        : { selected: scoredHits.slice(0, limit), reordered: false };
      const postArea = effectiveArea && !postExcluded.has(effectiveArea) ? effectiveArea : dominantArea(hits);
      return {
        mode: semanticOk ? "hybrid" : "keyword-only",
        judged: true,
        mmr: reordered,
        area: postArea,
        ...(temporal_window ? { temporal_window } : {}),
        results: hits,
      };
    }
    // Judge returned null (off/timeout/failure) -> fall through to strictly gated non-judged fusion!
    // Re-fetch & hash-validate all gated candidates under current exclusions so neither stale content nor
    // missing semantic tag seeds contaminate fallback.
    rows.clear();
    const stillValid = (id: string) => {
      const fresh = getMemory(deps.sql, id);
      if (!fresh || !allowed(fresh, postExcluded)) return false;
      const prevHash = preJudgeHashes.get(id);
      if (prevHash && fresh.content_hash !== prevHash) return false;
      rows.set(id, fresh);
      return true;
    };
    semantic = semantic.filter(stillValid);
    for (const id of [...strictKeyword.keys()]) {
      if (!stillValid(id)) strictKeyword.delete(id);
    }
    for (let i = temporalIds.length - 1; i >= 0; i--) {
      if (!stillValid(temporalIds[i])) temporalIds.splice(i, 1);
    }
  }

  // ---------- Non-Judged Fallback: Globally Normalized Strength-Modulated 4-Arm Fusion ----------
  const semanticSet = new Set(semantic);
  const semanticRank = new Map<string, number>(semantic.map((id, idx) => [id, idx + 1]));
  const strictKwIds = [...strictKeyword.keys()].filter(eligible);
  const keywordRank = new Map<string, number>(strictKwIds.map((id, idx) => [id, idx + 1]));
  // Rebuild tag seeds strictly from gated semantic + strict keyword (never reusing loose judged seeds!).
  const fallbackTag = expandTags([...semantic, ...strictKwIds], { judged: false });
  const tagRank = new Map<string, number>(fallbackTag.ids.map((id, idx) => [id, idx + 1]));

  // Topical date-query abstention: when topical terms exist, temporal-only hits require direct topical support
  // (semantic, strict keyword, or a query-named entity tag — never 1-hop bystander tags from a weak seed).
  const allowTemporalOnly = !!nlWindow && !nlWindow.hasTopicalTerms;
  const topicalSet = new Set<string>([...semantic, ...strictKwIds, ...fallbackTag.queryTagIds]);
  const effectiveTemporalIds = allowTemporalOnly
    ? temporalIds
    : temporalIds.filter((id) => topicalSet.has(id));
  const temporalRank = new Map<string, number>(effectiveTemporalIds.map((id, idx) => [id, idx + 1]));

  const activeArms: ActiveArms = {
    semantic: semantic.length > 0,
    keyword: strictKwIds.length > 0,
    temporal: effectiveTemporalIds.length > 0,
    tag: fallbackTag.ids.length > 0,
  };

  // On pure date-browse queries ("what happened in 2023?", "what happened last month?") with in-window matches,
  // return the temporal matches directly without letting weak undated semantic noise crowd out actual events.
  const allIds = isDateOnlyBrowse && effectiveTemporalIds.length > 0
    ? [...effectiveTemporalIds]
    : [...new Set([...semantic, ...strictKwIds, ...effectiveTemporalIds, ...fallbackTag.ids])];
  const candidates: {
    m: Memory; matched: RecallMatchArm[]; similarity?: number; keyword?: number;
    penalty: number; boost: number; baseScore: number; topical: boolean;
  }[] = [];

  for (const id of allIds) {
    if (!eligible(id)) continue;
    const m = rows.get(id)!;
    const matched: RecallMatchArm[] = [];
    if (semanticSet.has(id)) matched.push("semantic");
    if (strictKeyword.has(id)) matched.push("keyword");
    if (temporalRank.has(id)) matched.push("temporal");
    if (tagRank.has(id)) matched.push("tag");
    const similarity = semanticSet.has(id) ? Number(sims.get(id)!.toFixed(4)) : undefined;
    const kw = strictKeyword.has(id) ? Number(strictKeyword.get(id)!.toFixed(4)) : undefined;
    const res = scoreFusionHit({
      activeArms,
      minSim,
      semantic: semanticRank.has(id) ? { similarity: sims.get(id)!, rank: semanticRank.get(id)! } : undefined,
      keyword: keywordRank.has(id) ? { strength: strictKeyword.get(id)!, rank: keywordRank.get(id)! } : undefined,
      temporal: temporalRank.has(id) ? { strength: temporalStrength.get(id) ?? 0.75, rank: temporalRank.get(id)! } : undefined,
      tag: tagRank.has(id) ? { idfScore: fallbackTag.scores.get(id) ?? 1, rank: tagRank.get(id)! } : undefined,
      status: m.status,
      updatedAtMs: Date.parse(m.updated_at),
      inArea: false,
      helpfulCount: m.helpful_count,
      harmfulCount: m.harmful_count,
      seenCount: m.seen_count,
    }, nowMs);
    candidates.push({
      m, matched, similarity, keyword: kw,
      penalty: res.penalty, boost: res.boost, baseScore: res.score,
      topical: semanticSet.has(id) || strictKeyword.has(id),
    });
  }

  candidates.sort((a, b) => b.baseScore - a.baseScore || a.m.id.localeCompare(b.m.id));
  // Only candidates with semantic or keyword support vote in dominantArea (prevents temporal/weak-tag hijacking).
  const area = input.area ?? dominantArea(candidates.filter((c) => c.topical).slice(0, limit).map((c) => c.m));

  const ranked: RecallHit[] = candidates.map(({ m, matched, similarity, keyword: kw }) => {
    const res = scoreFusionHit({
      activeArms,
      minSim,
      semantic: semanticRank.has(m.id) ? { similarity: sims.get(m.id)!, rank: semanticRank.get(m.id)! } : undefined,
      keyword: keywordRank.has(m.id) ? { strength: strictKeyword.get(m.id)!, rank: keywordRank.get(m.id)! } : undefined,
      temporal: temporalRank.has(m.id) ? { strength: temporalStrength.get(m.id) ?? 0.75, rank: temporalRank.get(m.id)! } : undefined,
      tag: tagRank.has(m.id) ? { idfScore: fallbackTag.scores.get(m.id) ?? 1, rank: tagRank.get(m.id)! } : undefined,
      status: m.status,
      updatedAtMs: Date.parse(m.updated_at),
      inArea: !!(area && m.area === area),
      helpfulCount: m.helpful_count,
      harmfulCount: m.harmful_count,
      seenCount: m.seen_count,
    }, nowMs);
    const ranks: { semantic?: number; keyword?: number; temporal?: number; tag?: number } = {
      ...(semanticRank.has(m.id) ? { semantic: semanticRank.get(m.id) } : {}),
      ...(keywordRank.has(m.id) ? { keyword: keywordRank.get(m.id) } : {}),
      ...(temporalRank.has(m.id) ? { temporal: temporalRank.get(m.id) } : {}),
      ...(tagRank.has(m.id) ? { tag: tagRank.get(m.id) } : {}),
    };
    return {
      ...m, matched, similarity, keyword: kw, ranks, contributions: res.contributions,
      ...(res.penalty ? { harmful_penalty: res.penalty } : {}),
      ...(res.boost ? { corroboration_boost: res.boost } : {}),
      score: Number(res.score.toFixed(6)),
    };
  });
  ranked.sort((a, b) => b.score - a.score || b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
  // Cap pre-MMR pool at 100 candidates so embedding hydration and MMR stay fast even on huge date/tag bursts.
  const preMmr = ranked.slice(0, 100);
  const { selected: hits, reordered } = preMmr.length > 1
    ? applyMmr(preMmr, loadEmbeddings(deps.sql, preMmr.map((h) => h.id)), { limit })
    : { selected: preMmr.slice(0, limit), reordered: false };
  return {
    mode: semanticOk ? "hybrid" : "keyword-only",
    judged: false,
    mmr: reordered,
    area,
    ...(temporal_window ? { temporal_window } : {}),
    results: hits,
  };
}

export async function judgeRelevance(env: Env, query: string, ms: Memory[]): Promise<Map<string, number> | null> {
  return runJudgeRelevance(env, query, ms);
}

export async function judgeConflicts(env: Env, pairs: { a: string; b: string }[]): Promise<number[] | null> {
  return runJudgeConflicts(env, pairs);
}
