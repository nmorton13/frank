import { corroborationBoost } from "./core";

/** Words too common to carry meaning in a keyword search ("what URL is it served at"). */
const STOPWORDS = new Set((
  "a an and any are as at be been but by can could did do does for from had has have how i if in into is it its " +
  "me my of on or our should so than that the their them then there these they this those to was we were what " +
  "when where which who whom why will with would you your about tell know"
).split(" "));

/** Generic temporal-browsing verbs/nouns that carry no topical subject on their own in dated queries. */
const TEMPORAL_GENERIC_WORDS = new Set((
  "happen happened happening happens decide decided deciding decision decisions change changed changes " +
  "event events thing things stuff anything everything update updates updated discuss discussed mention mentioned " +
  "note noted notes log logged remember remembered"
).split(" "));

/**
 * Turn arbitrary user text into a safe FTS5 MATCH expression: quoted terms joined with OR,
 * stopwords dropped (unless nothing else is left and `strict` is false). Returns null when nothing is searchable.
 */
export function sanitizeFtsQuery(
  q: string,
  maxTerms = 16,
  opts: { strict?: boolean; dropTemporalGeneric?: boolean } = {},
): string | null {
  const terms = (q.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(
    (t) => t.length >= 2 || /\p{N}/u.test(t),
  );
  const content = terms.filter((t) => !STOPWORDS.has(t) && (!opts.dropTemporalGeneric || !TEMPORAL_GENERIC_WORDS.has(t)));
  if (opts.strict && !content.length) return null;
  const uniq = [...new Set(content.length ? content : terms)].slice(0, maxTerms);
  if (!uniq.length) return null;
  return uniq.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/** Semantic hits below this cosine are dropped (bge-base-en-v1.5: unrelated short memories score 0.42-0.64). */
export const MIN_SEMANTIC_SIM = 0.6;
/** Similarity at which the semantic part of the score saturates. */
const FULL_SEMANTIC_SIM = 1.0;
export const SEMANTIC_WEIGHT = 0.75;
export const KEYWORD_WEIGHT = 0.25;
/** Tie-breakers only: much smaller than the gap between a strong and a weak match. */
const ACTIVE_BONUS = 0.02, RECENCY_BONUS = 0.01, OTHER_STATUS_PENALTY = 0.05;

/** Score bonus for a hit in the question's area: reorders close matches, can't lift a weak match over a strong one. */
export const AREA_BONUS = 0.1;

export interface RecallSignals {
  /** Cosine similarity, when the memory was a semantic hit (>= MIN_SEMANTIC_SIM). */
  similarity?: number;
  /** Keyword strength in (0, 1]: this hit's bm25 relative to the best keyword hit; undefined if no keyword match. */
  keyword?: number;
  status: string;
  updatedAtMs: number;
  /** The memory is in the area the question is about. */
  inArea?: boolean;
  /** Outcome feedback counts (asymmetric 4:1 penalty when harmful > helpful/4). */
  helpfulCount?: number;
  harmfulCount?: number;
  /** Distinct corroborated sightings (tiny bounded log tie-breaker). */
  seenCount?: number | null;
}

/**
 * Asymmetric "trauma" penalty: harmful feedback weighs 4x heavier than helpful feedback.
 * Returns a score penalty in [0, 0.35] when harmful*4 > helpful; 0 otherwise. No time-based decay.
 */
export function outcomePenalty(helpfulCount?: number | null, harmfulCount?: number | null): number {
  const harmful = Math.max(0, Number(harmfulCount ?? 0));
  const helpful = Math.max(0, Number(helpfulCount ?? 0));
  const net = harmful * 4 - helpful;
  if (net <= 0) return 0;
  return Number(Math.min(0.35, 0.15 + 0.05 * Math.min(net / 4, 4)).toFixed(4));
}

/**
 * Relevance score for a recall hit. Driven by how similar the memory actually is (not its rank),
 * plus keyword strength; status and recency only break near-ties, so a strongly matching
 * proposed memory outranks a weakly matching active one.
 */
export function scoreRecallHit(h: RecallSignals, nowMs = Date.now()): number {
  const sem = h.similarity === undefined ? 0
    : Math.min(Math.max((h.similarity - MIN_SEMANTIC_SIM) / (FULL_SEMANTIC_SIM - MIN_SEMANTIC_SIM), 0), 1);
  const kw = Math.min(Math.max(h.keyword ?? 0, 0), 1);
  const ageDays = Math.max(0, (nowMs - h.updatedAtMs) / 86_400_000);
  const status = h.status === "active" ? ACTIVE_BONUS : h.status === "proposed" ? 0 : -OTHER_STATUS_PENALTY;
  const penalty = outcomePenalty(h.helpfulCount, h.harmfulCount);
  const boost = corroborationBoost(h.seenCount);
  const positive = Math.min(1, SEMANTIC_WEIGHT * sem + KEYWORD_WEIGHT * kw + status + RECENCY_BONUS * Math.exp(-ageDays / 180) + (h.inArea ? AREA_BONUS : 0) + boost);
  return Math.max(0, positive - penalty);
}

/** bm25 values (lower = better, typically negative) -> strength in (0, 1] relative to the best one. */
export function keywordStrengths(rows: { id: string; bm25: number }[]): Map<string, number> {
  const out = new Map<string, number>();
  if (!rows.length) return out;
  const best = Math.min(...rows.map((r) => r.bm25));
  for (const r of rows) out.set(r.id, best < 0 && r.bm25 < 0 ? r.bm25 / best : 1 / (1 + rows.indexOf(r)));
  return out;
}

/** Inverse document frequency weight for an entity tag: log((N + 1) / (df + 1)). */
export function tagIdfWeight(df: number, totalLive: number): number {
  if (df <= 0 || totalLive <= 0) return 0;
  return Math.log((totalLive + 1) / (df + 1));
}

/** Minimum IDF weight required for tag-expanded candidates in non-judged fallback mode (when liveCount >= 10). */
export const MIN_NON_JUDGED_TAG_IDF = 0.9;
export const RRF_K = 30;

export interface ShortlistInput {
  semanticIds: string[];
  keywordIds: string[];
  temporalIds: string[];
  tagIds: string[];
  maxTotal?: number;
  maxSemanticReserve?: number;
  maxTemporalReserve?: number;
  maxTagReserve?: number;
  rrfK?: number;
}

/**
 * Deterministic RRF shortlist selection for judged recall (R6):
 * 1. Computes RRF across all four arms (deduplicating per arm).
 * 2. Preserves top `maxSemanticReserve` (30) loose semantic candidates (paraphrase recovery).
 * 3. Guarantees representation of top `maxTemporalReserve` (10) temporal & `maxTagReserve` (10) tag hits
 *    (already-included overlapping candidates satisfy the guarantee, recycling unused slots).
 * 4. Fills remaining slots up to `maxTotal` (60) in global RRF order with deterministic tie-breaking.
 */
export function selectJudgedShortlist(input: ShortlistInput): { ids: string[]; rrfScores: Map<string, number> } {
  const maxTotal = input.maxTotal ?? CLEF_MAX;
  const maxSem = input.maxSemanticReserve ?? CLEF_SEMANTIC_CANDIDATES;
  const maxTemp = input.maxTemporalReserve ?? 10;
  const maxTag = input.maxTagReserve ?? 10;
  const k = input.rrfK ?? RRF_K;

  const dedupe = (arr: string[]) => [...new Set(arr)];
  const sem = dedupe(input.semanticIds);
  const kw = dedupe(input.keywordIds);
  const temp = dedupe(input.temporalIds);
  const tag = dedupe(input.tagIds);

  const rrfScores = new Map<string, number>();
  const bestRank = new Map<string, number>();
  const addArm = (list: string[], weight = 1) => {
    list.forEach((id, idx) => {
      const rank = idx + 1;
      rrfScores.set(id, (rrfScores.get(id) ?? 0) + weight / (k + rank));
      const prev = bestRank.get(id);
      if (prev === undefined || rank < prev) bestRank.set(id, rank);
    });
  };
  addArm(sem, 1.3);
  addArm(kw, 1.0);
  addArm(temp, 1.0);
  addArm(tag, 0.9);

  const chosen: string[] = [];
  const chosenSet = new Set<string>();
  const push = (id: string) => {
    if (chosen.length >= maxTotal || chosenSet.has(id)) return;
    chosenSet.add(id);
    chosen.push(id);
  };

  // 1. Preserve top loose semantic candidates
  for (const id of sem.slice(0, maxSem)) push(id);
  // 2. Representation guarantee for top temporal candidates (existing overlap counts toward top 10)
  for (const id of temp.slice(0, maxTemp)) push(id);
  // 3. Representation guarantee for top IDF-tag candidates
  for (const id of tag.slice(0, maxTag)) push(id);
  // 4. Fill any remaining capacity up to maxTotal in descending RRF order
  const remaining = [...rrfScores.keys()].filter((id) => !chosenSet.has(id)).sort((a, b) => {
    const diff = (rrfScores.get(b) ?? 0) - (rrfScores.get(a) ?? 0);
    if (Math.abs(diff) > 1e-12) return diff;
    const rDiff = (bestRank.get(a) ?? 9999) - (bestRank.get(b) ?? 9999);
    return rDiff !== 0 ? rDiff : a.localeCompare(b);
  });
  for (const id of remaining) {
    if (chosen.length >= maxTotal) break;
    push(id);
  }
  return { ids: chosen, rrfScores };
}

export const FUSION_WEIGHTS = {
  semantic: 0.60,
  keyword: 0.20,
  temporal: 0.12,
  tag: 0.08,
} as const;

export interface ActiveArms {
  semantic: boolean;
  keyword: boolean;
  temporal: boolean;
  tag: boolean;
}

export interface FusionSignals {
  /** Shared across EVERY candidate in the query so normalization denominator is global. */
  activeArms: ActiveArms;
  minSim?: number;
  semantic?: { similarity: number; rank: number };
  keyword?: { strength: number; rank: number };
  temporal?: { strength: number; rank: number };
  tag?: { idfScore: number; rank: number };
  status: string;
  updatedAtMs: number;
  inArea?: boolean;
  helpfulCount?: number;
  harmfulCount?: number;
  seenCount?: number | null;
}

/**
 * Fixed-weight strength-modulated 4-arm fusion for non-judged recall (R6):
 * - Fixed convex arm weights (sum = 1.0, scaled into [0, 0.84]) so adding a peripheral arm elsewhere in
 *   a query never alters the denominator or reorders existing matches, and keyword-only matches never
 *   amplify BM25 noise past AREA_BONUS (0.10) or RECENCY_BONUS (0.01).
 * - Semantic blends cosine magnitude with rank so strong cosine hits outrank weak rank-adjacent hits.
 * - Keyword uses relative BM25 magnitude directly so tied BM25 hits fall through cleanly to recency/area.
 * - Max base (0.84) + max positive modifiers (0.155) = 0.995 <= 1.0, preserving full harmful penalties without clamping.
 */
export function scoreFusionHit(h: FusionSignals, nowMs = Date.now()): {
  score: number; base: number; boost: number; penalty: number;
  contributions: { semantic?: number; keyword?: number; temporal?: number; tag?: number };
} {
  const k = RRF_K;
  const minSim = h.minSim ?? MIN_SEMANTIC_SIM;
  const denom = Math.max(0.05, 1 - minSim);
  const BASE_SCALE = 0.84;

  let weighted = 0;
  const contributions: { semantic?: number; keyword?: number; temporal?: number; tag?: number } = {};
  if (h.activeArms.semantic && h.semantic) {
    const semNorm = Math.min(Math.max((h.semantic.similarity - minSim) / denom, 0), 1);
    const rankFactor = k / (k + Math.max(1, h.semantic.rank) - 1);
    const w = FUSION_WEIGHTS.semantic * semNorm * (0.65 + 0.35 * rankFactor);
    weighted += w;
    contributions.semantic = Number((w * BASE_SCALE).toFixed(4));
  }
  if (h.activeArms.keyword && h.keyword) {
    const kwNorm = Math.min(Math.max(h.keyword.strength, 0), 1);
    const w = FUSION_WEIGHTS.keyword * kwNorm;
    weighted += w;
    contributions.keyword = Number((w * BASE_SCALE).toFixed(4));
  }
  if (h.activeArms.temporal && h.temporal) {
    const tNorm = Math.min(Math.max(h.temporal.strength, 0.25), 1);
    const rankFactor = k / (k + Math.max(1, h.temporal.rank) - 1);
    const w = FUSION_WEIGHTS.temporal * tNorm * rankFactor;
    weighted += w;
    contributions.temporal = Number((w * BASE_SCALE).toFixed(4));
  }
  if (h.activeArms.tag && h.tag) {
    const tagNorm = Math.min(Math.max(h.tag.idfScore / 3.0, 0), 1);
    const rankFactor = k / (k + Math.max(1, h.tag.rank) - 1);
    const w = FUSION_WEIGHTS.tag * tagNorm * rankFactor;
    weighted += w;
    contributions.tag = Number((w * BASE_SCALE).toFixed(4));
  }

  const base = Math.min(1, weighted) * BASE_SCALE;
  const ageDays = Math.max(0, (nowMs - h.updatedAtMs) / 86_400_000);
  const statusMod = h.status === "active" ? ACTIVE_BONUS : h.status === "proposed" ? 0 : -OTHER_STATUS_PENALTY;
  const recency = RECENCY_BONUS * Math.exp(-ageDays / 180);
  const areaMod = h.inArea ? AREA_BONUS : 0;
  const boost = corroborationBoost(h.seenCount);
  const penalty = outcomePenalty(h.helpfulCount, h.harmfulCount);

  const positive = Math.max(0, base + statusMod + recency + areaMod + boost);
  const score = Math.max(0, positive - penalty);
  return { score, base, boost, penalty, contributions };
}

/** Cosine similarity of two equal-length vectors (0 when either is zero/mismatched). */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Unit-normalize a vector (returns a new Float32Array; zero vectors stay zero). */
export function unitVector(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v as ArrayLike<number>);
  let n = 0;
  for (let i = 0; i < out.length; i++) n += out[i] * out[i];
  n = Math.sqrt(n);
  if (n) for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

/** Best match of a unit vector among unit vectors (dot product = cosine). */
export function bestMatch<T extends { vec: Float32Array }>(q: Float32Array, pool: T[]): { item: T; sim: number } | null {
  let best: T | null = null, bestSim = -Infinity;
  for (const p of pool) {
    if (p.vec.length !== q.length) continue;
    let d = 0;
    for (let i = 0; i < q.length; i++) d += q[i] * p.vec[i];
    if (d > bestSim) { bestSim = d; best = p; }
  }
  return best ? { item: best, sim: bestSim } : null;
}

/** Default MMR trade-off: 0.75 favors relevance while still demoting near-redundant paraphrases. */
export const MMR_LAMBDA = 0.75;

/**
 * Maximal Marginal Relevance selection over score-sorted candidates using cached embeddings.
 * Keeps top relevance first while penalizing candidates that are very similar to already-selected items.
 * Candidates without embeddings keep their relevance score without a diversity penalty.
 */
export function applyMmr<T extends { id: string; score: number }>(
  items: T[],
  embeddings: Map<string, Float32Array>,
  opts: { lambda?: number; limit: number },
): { selected: T[]; reordered: boolean } {
  const { limit } = opts;
  const lambda = opts.lambda ?? MMR_LAMBDA;
  if (items.length <= 1 || limit <= 1 || !embeddings.size) return { selected: items.slice(0, limit), reordered: false };
  const pool = [...items];
  const selected: T[] = [];
  const selectedVecs: Float32Array[] = [];
  let reordered = false;
  const maxScore = Math.max(1, ...pool.map((x) => x.score));
  const norm = (s: number) => Math.max(0, s) / maxScore;

  while (selected.length < limit && pool.length) {
    let bestIdx = 0;
    if (selectedVecs.length > 0) {
      let bestVal = -Infinity;
      for (let i = 0; i < pool.length; i++) {
        const rel = norm(pool[i].score);
        const vec = embeddings.get(pool[i].id);
        let maxSim = 0;
        if (vec) {
          for (const sv of selectedVecs) {
            const sim = cosine(vec, sv);
            if (sim > maxSim) maxSim = sim;
          }
        }
        const val = lambda * rel - (1 - lambda) * Math.max(0, maxSim);
        if (val > bestVal) { bestVal = val; bestIdx = i; }
      }
      if (bestIdx !== 0) reordered = true;
    }
    const [picked] = pool.splice(bestIdx, 1);
    selected.push(picked);
    const pv = embeddings.get(picked.id);
    if (pv) selectedVecs.push(pv);
  }
  return { selected, reordered };
}

// ---------- near-duplicate detection (bulk import) ----------

/**
 * Cosine thresholds for memory-vs-memory similarity with bge-base-en-v1.5, calibrated 2026-10-13 against the
 * live vault: rewordings scored 0.904-0.946, contradictions/updates ("1 Gbps" vs "2 Gbps", wired vs wireless)
 * 0.848-0.886, related-but-different facts 0.808-0.840, unrelated 0.61.
 * Skipping a real update is worse than reviewing a duplicate, so the skip bar sits above every contradiction seen.
 */
export const NEAR_DUP_SIM = 0.93;
export const SIMILAR_SIM = 0.8;
/** Session digest vs active memories: drop expected repeats (no Clef conflict) at/above this cosine. */
export const SESSION_DROP_SIM = 0.90;
/** Session digest vs active: Clef contradiction at/above this cosine fast-tracks as proposed + similar_to. */
export const SESSION_CONFLICT_SIM = 0.80;
/** Staged-candidate near-dup: same content_hash OR cosine ≥ this vs a stored staged embedding bumps seen_count. */
export const SESSION_STAGE_SIM = 0.85;

const NEGATION_RE = /\b(?:not|no|never|none|nor|without|isn't|aren't|wasn't|weren't|doesn't|don't|didn't|won't|can't|cannot|no longer|stopped|disabled|removed|declined)\b/gi;

/** Tokens that change meaning without moving the embedding much: numbers, versions, IPs, dates, negations. */
export function meaningTokens(s: string): string {
  const t = s.normalize("NFKC").toLowerCase();
  const nums = t.match(/[\p{L}\p{N}._:/-]*\p{N}[\p{L}\p{N}._:/-]*/gu) ?? [];
  const negs = t.match(NEGATION_RE) ?? [];
  return [...new Set([...nums.map((n) => n.replace(/[.:/-]+$/, "")), ...negs])].sort().join("|");
}

export type DupVerdict = "near_duplicate" | "similar" | "new";

/** near_duplicate only when the vectors are nearly identical AND no number/version/date/negation differs. */
export function classifySimilarity(sim: number, candidate: string, existing: string): DupVerdict {
  if (sim >= NEAR_DUP_SIM && meaningTokens(candidate) === meaningTokens(existing)) return "near_duplicate";
  return sim >= SIMILAR_SIM ? "similar" : "new";
}

// ---------- Clef: relevance and conflict judgments ----------
export const CLEF_MODEL = "@cf/cloudflare/clef";
/** Recall candidates Clef judges: the closest memories by meaning (no cutoff) plus keyword hits, at most CLEF_MAX. */
export const CLEF_SEMANTIC_CANDIDATES = 30;
/** Clef takes at most 64 questions per request. */
export const CLEF_MAX = 60;
/** A memory is returned when Clef gives it at least this probability of helping; on the live vault no unrelated memory scored above 0.18. */
export const CLEF_MIN_RELEVANCE = 0.3;
/** Similar import items are flagged as possible conflicts when Clef gives a contradiction at least this probability (contradictions scored 0.97-0.98, others at most 0.03). */
export const CLEF_MIN_CONFLICT = 0.5;
/** Recall waits this long for Clef, then falls back to embedding-and-keyword scoring. */
export const CLEF_TIMEOUT_MS = 8_000;

export function relevanceQuestion(key: string): string {
  return `Does memory ${key} help answer the question?`;
}

export function conflictQuestion(key: string): string {
  return `Do memory_a and memory_b in pair ${key} contradict each other about any date, number, name, amount or choice?`;
}
