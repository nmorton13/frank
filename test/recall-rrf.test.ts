import { describe, expect, it } from "vitest";
import {
  CLEF_MAX,
  MIN_NON_JUDGED_TAG_IDF,
  scoreFusionHit,
  selectJudgedShortlist,
  tagIdfWeight,
} from "../src/helpers";
import { createVault, vectorNear } from "./support/vault-harness";

describe("pure 4-arm scoring and RRF shortlist invariants", () => {
  const now = Date.parse("2026-10-15T12:00:00.000Z");

  it("enforces [0, 1] score bounds and preserves full harmful penalty without top-clamping", () => {
    const clean = scoreFusionHit({
      activeArms: { semantic: true, keyword: true, temporal: true, tag: true },
      semantic: { similarity: 1.0, rank: 1 },
      keyword: { strength: 1.0, rank: 1 },
      temporal: { strength: 1.0, rank: 1 },
      tag: { idfScore: 5.0, rank: 1 },
      status: "active",
      updatedAtMs: now,
      inArea: true,
      seenCount: 100,
    }, now);
    expect(clean.score).toBeLessThanOrEqual(1);
    expect(clean.score).toBeGreaterThan(0.9);

    const harmed = scoreFusionHit({
      activeArms: { semantic: true, keyword: true, temporal: true, tag: true },
      semantic: { similarity: 1.0, rank: 1 },
      keyword: { strength: 1.0, rank: 1 },
      temporal: { strength: 1.0, rank: 1 },
      tag: { idfScore: 5.0, rank: 1 },
      status: "active",
      updatedAtMs: now,
      inArea: true,
      seenCount: 100,
      harmfulCount: 1,
    }, now);
    // Full 0.20 penalty applies cleanly (clean score never saturated past 1.0)
    expect(clean.score - harmed.score).toBeCloseTo(0.20, 4);
    expect(harmed.score).toBeGreaterThanOrEqual(0);
  });

  it("keeps fixed convex arm weights stable when peripheral arms become active", () => {
    const baseInput = {
      semantic: { similarity: 0.82, rank: 2 },
      keyword: { strength: 0.7, rank: 3 },
      status: "active",
      updatedAtMs: now,
      inArea: false,
    };
    const twoArms = scoreFusionHit({
      ...baseInput,
      activeArms: { semantic: true, keyword: true, temporal: false, tag: false },
    }, now);
    const fourArms = scoreFusionHit({
      ...baseInput,
      activeArms: { semantic: true, keyword: true, temporal: true, tag: true },
    }, now);
    expect(fourArms.score).toBeCloseTo(twoArms.score, 8);
  });

  it("2026-10-13 live regression: strong semantic match outranks weak semantic+keyword across ranks & corroboration", () => {
    for (const kwRank of [2, 7, 10, 11, 20, undefined] as const) {
      for (const seenWeak of [1, 10]) {
        const strongSemantic = scoreFusionHit({
          activeArms: { semantic: true, keyword: true, temporal: false, tag: false },
          semantic: { similarity: 0.88, rank: 1 },
          status: "active",
          updatedAtMs: now,
          seenCount: 1,
        }, now);
        const weakSemanticPlusKw = scoreFusionHit({
          activeArms: { semantic: true, keyword: true, temporal: false, tag: false },
          semantic: { similarity: 0.65, rank: 2 },
          keyword: kwRank ? { strength: 0.85, rank: kwRank } : undefined,
          status: "active",
          updatedAtMs: now,
          seenCount: seenWeak,
        }, now);
        expect(
          strongSemantic.score,
          `kwRank=${kwRank}, seenWeak=${seenWeak}`,
        ).toBeGreaterThan(weakSemanticPlusKw.score);
      }
    }
  });

  it("selectJudgedShortlist preserves semantic reserve, guarantees temporal/tag representation, recycles overlaps, and caps at CLEF_MAX", () => {
    const sem = Array.from({ length: 45 }, (_, i) => `s${i}`);
    const kw = Array.from({ length: 30 }, (_, i) => `k${i}`);
    // First 5 temporal overlap with semantic, next 15 are distinct
    const temp = [...sem.slice(0, 5), ...Array.from({ length: 15 }, (_, i) => `t${i}`)];
    // First 5 tags overlap with keyword, next 15 are distinct
    const tag = [...kw.slice(0, 5), ...Array.from({ length: 15 }, (_, i) => `g${i}`)];

    const out = selectJudgedShortlist({ semanticIds: sem, keywordIds: kw, temporalIds: temp, tagIds: tag });
    expect(out.ids.length).toBe(CLEF_MAX);
    expect(new Set(out.ids).size).toBe(CLEF_MAX);
    // Top 30 semantic preserved
    for (let i = 0; i < 30; i++) expect(out.ids).toContain(`s${i}`);
    // Top 10 temporal represented (s0..s4 + t0..t4)
    for (let i = 0; i < 5; i++) expect(out.ids).toContain(`t${i}`);
    // Top 10 tags represented (k0..k4 + g0..g4)
    for (let i = 0; i < 5; i++) expect(out.ids).toContain(`g${i}`);
    // Multi-arm overlap (s0 is in semantic + temporal) has higher RRF than single-arm s1
    expect(out.rrfScores.get("s0")!).toBeGreaterThan(out.rrfScores.get("s1")!);

    // Deduplication within an arm does not double-count RRF
    const deduped = selectJudgedShortlist({ semanticIds: ["a", "a", "b"], keywordIds: [], temporalIds: [], tagIds: [] });
    expect(deduped.ids).toEqual(["a", "b"]);
    expect(deduped.rrfScores.get("a")).toBeCloseTo(1.3 / 31, 8);
  });

  it("computes tagIdfWeight cleanly at boundary conditions", () => {
    expect(tagIdfWeight(0, 100)).toBe(0);
    expect(tagIdfWeight(5, 0)).toBe(0);
    expect(tagIdfWeight(100, 100)).toBe(0);
    expect(tagIdfWeight(1, 100)).toBeGreaterThan(MIN_NON_JUDGED_TAG_IDF);
    expect(tagIdfWeight(60, 100)).toBeLessThan(MIN_NON_JUDGED_TAG_IDF);
  });
});

describe("Must-Not-Skip #3: saturated >60 pool -> judge failure -> 2026-10-13 live regression", () => {
  it("caps judged inputs at 60, preserves paraphrase + temporal + tag arms, and falls back without loose-seed contamination", async () => {
    const h = createVault({ approvalMode: "auto" });
    const q = "what router upgrade happened in October 2026?";
    const qVec = h.embeddingOf(q);

    // 1. Paraphrase hit: high semantic similarity (0.89), zero shared keywords, undated
    const paraphraseContent = "The basement gateway hardware moved to a fanless Protectli appliance.";
    h.embedAs(paraphraseContent, vectorNear(qVec, 0.89, "para_strong"));
    const para = await h.vault.remember({ content: paraphraseContent, type: "fact", actor: "ui" });

    // 2. Weak semantic (0.65) + keyword ("router upgrade") distractor (2026-10-13 regression pair)
    const weakKwContent = "Considered a router upgrade last year before pausing the idea.";
    h.embedAs(weakKwContent, vectorNear(qVec, 0.65, "weak_kw"));
    const weakKw = await h.vault.remember({ content: weakKwContent, type: "fact", actor: "ui" });

    // 3. Loose semantic seed BELOW MIN_SEMANTIC_SIM (0.48): allowed in Clef pool, MUST NOT leak into non-judged fallback
    const looseContent = "Bought extra cat6 patch cables for the office closet.";
    h.embedAs(looseContent, vectorNear(qVec, 0.48, "loose_seed"));
    const loose = await h.vault.remember({ content: looseContent, type: "fact", actor: "ui" });

    // 4. 32 more semantic candidates (0.62..0.78) to saturate semantic arm
    for (let i = 0; i < 32; i++) {
      const text = `Network topology benchmark note number ${i} about switch throughput.`;
      h.embedAs(text, vectorNear(qVec, 0.62 + (i % 15) * 0.01, `sem_${i}`));
      await h.vault.remember({ content: text, type: "fact", actor: "ui" });
    }

    // 5. 15 keyword-only matches
    for (let i = 0; i < 15; i++) {
      await h.vault.remember({ content: `Old router upgrade checklist item ${i} from archive.`, type: "note", actor: "ui" });
    }

    // 6. 15 temporal-arm matches in October 2026 (no shared keywords, orthogonal vectors)
    const tempIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const r = await h.vault.remember({
        content: `October household log entry ${i} with invoice.`,
        type: "fact",
        source_date: `2026-10-${String((i % 25) + 1).padStart(2, "0")}`,
        actor: "ui",
      });
      tempIds.push(r.id!);
    }

    // 7. 12 rare-tag matches matching query term "router"
    const tagIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const r = await h.vault.remember({ content: `Hardware serial archive entry ${i}.`, type: "fact", actor: "ui" });
      tagIds.push(r.id!);
      h.db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, 'router')`).run(r.id);
    }

    // Variant 1: Judged recall
    let judgedCount = 0;
    let judgedTexts: string[] = [];
    h.state.clef = (state) => {
      const mems = state.memories as Record<string, string>;
      judgedTexts = Object.values(mems);
      judgedCount = judgedTexts.length;
      return Object.fromEntries(
        Object.entries(mems).map(([k, txt]) => [k, txt.includes("Protectli") ? 0.94 : txt.includes("October household log entry 0") ? 0.85 : 0.04]),
      );
    };

    const judgedRes = (await h.vault.recall({ query: q, complete: true, explain: true })) as any;
    expect(judgedRes.judged).toBe(true);
    expect(judgedRes.results[0].why?.scoring_strategy).toBe("judged");
    expect(judgedCount).toBeLessThanOrEqual(CLEF_MAX);
    expect(judgedCount).toBe(CLEF_MAX);
    // Paraphrase, temporal, and tag arms all represented in Clef input
    expect(judgedTexts).toContain(paraphraseContent);
    expect(judgedTexts.some((t) => t.includes("October household log entry"))).toBe(true);
    expect(judgedTexts.some((t) => t.includes("Hardware serial archive entry"))).toBe(true);
    expect(judgedRes.results[0].id).toBe(para.id);
    expect(judgedRes.results[0].why?.rrf).toBeGreaterThan(0);

    // Variant 2: Judge fails / unavailable -> fallback fusion
    h.state.clef = null;
    const fallbackRes = (await h.vault.recall({ query: q, limit: 30, explain: true })) as any;
    expect(fallbackRes.judged).toBeUndefined();
    expect(fallbackRes.results[0].why?.scoring_strategy).toBe("fusion");
    // Loose 0.48 semantic seed must NOT contaminate fallback results
    expect(fallbackRes.results.some((m: any) => m.id === loose.id)).toBe(false);
    // 2026-10-13 live regression: strong semantic paraphrase (0.89) outranks weak semantic (0.65) + keyword
    const paraIdx = fallbackRes.results.findIndex((m: any) => m.id === para.id);
    const weakIdx = fallbackRes.results.findIndex((m: any) => m.id === weakKw.id);
    expect(paraIdx).toBeGreaterThanOrEqual(0);
    if (weakIdx >= 0) expect(paraIdx).toBeLessThan(weakIdx);
  });
});

describe("4-arm vault retrieval: temporal intent, rare tags, hard filters, dominantArea, and explain=1", () => {
  it("boosts natural-language temporal matches without hiding undated hits, and abstains on topical date queries", async () => {
    const h = createVault({ approvalMode: "auto" });
    const oct = await h.vault.remember({
      content: "Switched internet provider to fiber on 2026-10-12.",
      type: "decision",
      actor: "ui",
    });
    const undated = await h.vault.remember({
      content: "Fiber internet gateway uses static DHCP leases.",
      type: "fact",
      actor: "ui",
    });

    // Date-only browsing ("what happened in October 2026?") returns the October event
    const browse = (await h.vault.recall({ query: "what happened in October 2026?", explain: true })) as any;
    expect(browse.temporal_window).toEqual({ start: "2026-10-01", end: "2026-10-31", mode: "query" });
    const octBrowse = browse.results.find((m: any) => m.id === oct.id);
    expect(octBrowse).toBeDefined();
    expect(octBrowse.matched).toContain("temporal");

    // Topical query mentioning October 2026 still keeps undated semantic/keyword match
    const qFiber = "fiber internet changes in October 2026";
    h.embedAs(undated.id ? "Fiber internet gateway uses static DHCP leases." : "", vectorNear(h.embeddingOf(qFiber), 0.85, "undated_fiber"));
    const topical = await h.vault.recall({ query: qFiber });
    expect(topical.results.some((m) => m.id === oct.id)).toBe(true);
    expect(topical.results.some((m) => m.id === undated.id)).toBe(true);

    // Topical date-qualified unanswerable MUST abstain instead of dumping unrelated October memories
    const unanswerable = await h.vault.recall({ query: "what did I decide about buying a sailboat in October 2026?" });
    expect(unanswerable.results).toEqual([]);
  });

  it("discovers rare tags outside the top-200 most frequent tags via direct lookup", async () => {
    const h = createVault({ approvalMode: "auto" });
    // Seed 205 common tags with df >= 2 each
    const baseMem1 = await h.vault.remember({ content: "Common tag anchor memory one.", type: "fact", actor: "ui" });
    const baseMem2 = await h.vault.remember({ content: "Common tag anchor memory two.", type: "fact", actor: "ui" });
    for (let i = 0; i < 205; i++) {
      h.db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, ?)`).run(baseMem1.id, `common-tag-${i}`);
      h.db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, ?)`).run(baseMem2.id, `common-tag-${i}`);
    }
    // Seed 10 filler memories so liveCount >= 10 (testing IDF gate too)
    for (let i = 0; i < 10; i++) {
      await h.vault.remember({ content: `Filler context item ${i} about unrelated errands.`, type: "fact", actor: "ui" });
    }
    // Target memory has NO shared keywords with query ("apollo") and orthogonal embedding, linked ONLY by rare tag "apollo-13" (df=1)
    const rare = await h.vault.remember({ content: "Backup battery enclosure sits on top shelf.", type: "fact", actor: "ui" });
    h.db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, 'apollo-13')`).run(rare.id);

    const res = (await h.vault.recall({ query: "where is apollo 13 stored?", explain: true })) as any;
    const hit = res.results.find((m: any) => m.id === rare.id);
    expect(hit).toBeDefined();
    expect(hit.matched).toContain("tag");
  });

  it("uses direct SQLite embeddings for hard after/before filters even when >100 out-of-window vectors dominate Vectorize", async () => {
    const h = createVault({ approvalMode: "auto" });
    const q = "deployment rollback policy";
    const qVec = h.embeddingOf(q);

    // 105 out-of-window (2025) memories with cosine 0.99 — completely fills Vectorize topK=100!
    for (let i = 0; i < 105; i++) {
      const content = `2025 archive note ${i} about deployment rollback policy.`;
      h.embedAs(content, vectorNear(qVec, 0.99, `old_vec_${i}`));
      await h.vault.remember({ content, type: "fact", source_date: "2025-03-15", actor: "ui" });
    }
    // 1 in-window (2026-10) paraphrase with cosine 0.85 and zero keyword overlap
    const targetContent = "Emergency revert procedure uses Wrangler version rollback command.";
    h.embedAs(targetContent, vectorNear(qVec, 0.85, "target_in_win"));
    const target = await h.vault.remember({ content: targetContent, type: "decision", source_date: "2026-10-10", actor: "ui" });

    // Confirm Vectorize topK=100 alone would miss target, yet hard-filtered recall finds it!
    const filtered = (await h.vault.recall({ query: q, after: "2026-10-01", before: "2026-10-31", explain: true })) as any;
    expect(filtered.temporal_window).toEqual({ start: "2026-10-01", end: "2026-10-31", mode: "filter" });
    expect(filtered.results.map((m: any) => m.id)).toEqual([target.id]);
    expect(filtered.results[0].matched).toContain("semantic");
  });

  it("prevents temporal-only hits from hijacking dominantArea, respects inclusive boundaries, and lets explicit filters override disjoint NL dates", async () => {
    const h = createVault({ approvalMode: "auto" });
    await h.vault.createArea({ name: "office-ops", private: false }, "ui");
    await h.vault.createArea({ name: "house-repairs", private: false }, "ui");

    // 5 temporal-only memories in "office-ops" in Oct 2026
    for (let i = 0; i < 5; i++) {
      await h.vault.remember({
        content: `Quarterly sprint retro number ${i}.`,
        type: "fact",
        area: "office-ops",
        source_date: `2026-10-0${i + 1}`,
        actor: "ui",
      });
    }
    // 3 strong topical matches in "house-repairs" (dominantArea requires >= 3 of top 5)
    const homeHit = await h.vault.remember({
      content: "Replaced the garage opener belt in October 2026.",
      type: "fact",
      area: "house-repairs",
      source_date: "2026-10-15",
      actor: "ui",
    });
    await h.vault.remember({
      content: "Garage opener belt tension spec is 12mm deflection.",
      type: "fact",
      area: "house-repairs",
      actor: "ui",
    });
    await h.vault.remember({
      content: "Spare garage opener belt is stored in the shed.",
      type: "fact",
      area: "house-repairs",
      actor: "ui",
    });

    const r = await h.vault.recall({ query: "garage opener belt in October 2026" });
    expect(r.area).toBe("house-repairs");
    expect(r.results[0].id).toBe(homeHit.id);

    // Inclusive boundary check: exact single-day range 2026-10-15..2026-10-15 matches homeHit
    const exact = await h.vault.recall({ query: "garage opener", after: "2026-10-15", before: "2026-10-15" });
    expect(exact.results.map((m) => m.id)).toEqual([homeHit.id]);

    // Disjoint NL date ("January 2025") is overridden by explicit after/before ("2026-10-01".."2026-10-31")
    const override = (await h.vault.recall({
      query: "garage opener in January 2025",
      after: "2026-10-01",
      before: "2026-10-31",
      explain: true,
    })) as any;
    expect(override.temporal_window).toEqual({ start: "2026-10-01", end: "2026-10-31", mode: "filter" });
    expect(override.results.map((m: any) => m.id)).toEqual([homeHit.id]);

    // Corroboration boost surfaces in explain=1
    await h.vault.remember({ content: "Replaced the garage opener belt in October 2026.", type: "fact", area: "house-repairs", actor: "mcp:app1", sourceIdentity: "oauth:app1" });
    const explained = (await h.vault.recall({ query: "garage opener", after: "2026-10-15", before: "2026-10-15", explain: true })) as any;
    expect(explained.results[0].why?.corroboration_boost).toBeGreaterThan(0);
  });

  it("Codex P2/P3 #15/#16/#22: orders temporal SQL by span width before LIMIT, blocks generic-verb topical leaks, and exposes loose semantic arm + ranks in explain", async () => {
    const h = createVault({ approvalMode: "auto" });

    // #15: 65 broad multi-year spans starting later + 1 exact single-day January 2026 event
    const janExact = await h.vault.remember({
      content: "Signed house solar installation contract on 2026-01-05.",
      type: "fact",
      source_date: "2026-01-05",
      actor: "ui",
    });
    for (let i = 0; i < 65; i++) {
      const r = await h.vault.remember({ content: `Multi-year recurring budget plan ${i}.`, type: "fact", actor: "ui" });
      h.db.prepare(`UPDATE memories SET event_start = '2026-06-01', event_end = '2028-12-31' WHERE id = ?`).run(r.id);
    }
    const yearBrowse = await h.vault.recall({ query: "what happened in 2026?" });
    expect(yearBrowse.results.some((m) => m.id === janExact.id)).toBe(true);

    // #16: Generic verb "decide" must NOT match unrelated "We decided to use SQLite" on sailboat query
    await h.vault.remember({ content: "We decided to use SQLite for local caching.", type: "decision", source_date: "2026-10-10", actor: "ui" });
    const sailboat = await h.vault.recall({ query: "what did I decide about buying a sailboat in October 2026?" });
    expect(sailboat.results).toEqual([]);

    // #22: Loose semantic candidate (< MIN_SEMANTIC_SIM) admitted to judge reports "semantic" in matched + why.ranks.semantic
    const qLoose = "completely paraphrased solar question";
    const looseText = "Rooftop photovoltaic inverter warranty lasts twenty-five years.";
    h.embedAs(looseText, vectorNear(h.embeddingOf(qLoose), 0.52, "loose_explain"));
    const looseMem = await h.vault.remember({ content: looseText, type: "fact", actor: "ui" });
    h.state.clef = (state) => Object.fromEntries(
      Object.entries(state.memories as Record<string, string>).map(([k, txt]) => [k, txt.includes("photovoltaic") ? 0.91 : 0.02]),
    );
    const exp = (await h.vault.recall({ query: qLoose, complete: true, explain: true })) as any;
    const hit = exp.results.find((m: any) => m.id === looseMem.id);
    expect(hit).toBeDefined();
    expect(hit.matched).toContain("semantic");
    expect(hit.why?.ranks?.semantic).toBeGreaterThanOrEqual(1);
    expect(hit.why?.contributions?.semantic).toBeGreaterThan(0);

    // #8 (R2): Judge fallback preserves semantic-only tag seeds after rows rehydration
    const hTag = createVault({ approvalMode: "auto" });
    const qSemTag = "how is the rooftop observatory powered?";
    const seedText = "Dome actuator draws power from a 24V LiFePO4 battery bank.";
    hTag.embedAs(seedText, vectorNear(hTag.embeddingOf(qSemTag), 0.88, "sem_seed_tag"));
    const seedMem = await hTag.vault.remember({ content: seedText, type: "fact", actor: "ui" });
    const neighborMem = await hTag.vault.remember({ content: "Backup inverter sits beside the workshop breaker box.", type: "fact", actor: "ui" });
    await hTag.vault.remember({ content: "Unrelated kitchen grocery list note.", type: "fact", actor: "ui" });
    hTag.db.prepare(`UPDATE memories SET tags = '["zephyr-9"]' WHERE id IN (?, ?)`).run(seedMem.id, neighborMem.id);
    hTag.db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, 'zephyr-9')`).run(seedMem.id);
    hTag.db.prepare(`INSERT OR IGNORE INTO memory_tags(memory_id, tag) VALUES (?, 'zephyr-9')`).run(neighborMem.id);
    hTag.state.clef = null; // trigger judge -> fusion fallback
    const fb = (await hTag.vault.recall({ query: qSemTag, complete: true, explain: true })) as any;
    const tagNeighbor = fb.results.find((m: any) => m.id === neighborMem.id);
    expect(tagNeighbor).toBeDefined();
    expect(tagNeighbor.matched).toContain("tag");
    expect(tagNeighbor.why?.contributions?.tag).toBeGreaterThan(0);

    // #9 (R2): Explicit hard date filter preserves ordinary lexical terms like "decisions" when AI/judge are off
    const hDec = createVault({ approvalMode: "auto" });
    hDec.state.aiDown = true;
    const decMem = await hDec.vault.remember({
      content: "Architecture decisions for October sprint were finalized.",
      type: "decision",
      source_date: "2026-10-12",
      actor: "ui",
    });
    const decRes = await hDec.vault.recall({ query: "decisions", after: "2026-10-01" });
    expect(decRes.results.map((m) => m.id)).toEqual([decMem.id]);

    // Real-world reranker findings: (a) date-only browse routes directly to temporal matches without undated noise,
    // and (b) topical temporal queries surface [event_start] to the judge when date came from source_date.
    const hLive = createVault({ approvalMode: "auto" });
    const m2023 = await hLive.vault.remember({
      content: "Prefers localStorage over accounts for simple tools.",
      type: "preference",
      source_date: "2023-04-28",
      actor: "ui",
    });
    const undatedNoise = await hLive.vault.remember({
      content: "General companion roadmap note.",
      type: "fact",
      actor: "ui",
    });
    hLive.embedAs("General companion roadmap note.", vectorNear(hLive.embeddingOf("what happened in 2023?"), 0.85, "noise_2023"));
    let clefCalls = 0;
    const seenByJudge: string[] = [];
    hLive.state.clef = (state) => {
      clefCalls++;
      const mems = state.memories as Record<string, string>;
      seenByJudge.push(...Object.values(mems));
      return Object.fromEntries(Object.entries(mems).map(([k, txt]) => [k, txt.includes("2023-04-28") ? 0.91 : 0.02]));
    };

    // Pure date-browse skips cross-encoder judge and returns pure 2023 matches without undated noise
    const browse2023 = await hLive.vault.recall({ query: "what happened in 2023?", complete: true });
    expect(clefCalls).toBe(0);
    expect(browse2023.results.filter((m) => "score" in m).map((m) => m.id)).toEqual([m2023.id]);
    expect(browse2023.results.filter((m) => "score" in m).some((m) => m.id === undatedNoise.id)).toBe(false);

    // Topical temporal query DOES invoke judge and prefixes [2023-04-28] so judge sees source_date
    const topical2023 = await hLive.vault.recall({ query: "localStorage accounts in 2023", complete: true });
    expect(clefCalls).toBe(1);
    expect(seenByJudge.some((t) => t.startsWith("[2023-04-28] "))).toBe(true);
    expect(topical2023.results[0]?.id).toBe(m2023.id);

    // Explicit after/before with a meaningful generic word like "decisions" stays judged (not treated as date-only browse)
    const explicitDecisions = await hLive.vault.recall({ query: "decisions", after: "2023-01-01", before: "2023-12-31", complete: true });
    expect(clefCalls).toBe(2);
    expect(explicitDecisions.results[0]?.id).toBe(m2023.id);
  });
});
