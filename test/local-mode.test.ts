import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localMcpNoAuth } from "../src/auth";
import type { Env } from "../src/env";
import { MemoryVault } from "../src/vault";
import {
  backendSummary,
  parseScoreMap,
  resolveAiTarget,
  resolveJudgeBackend,
  runChat,
  runEmbed,
  runJudgeConflicts,
  runJudgeRelevance,
  stripThinking,
  useSqliteVectors,
} from "../src/vault/ai";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("local AI adapter helpers", () => {
  it("strips <think>...</think> blocks and truncated thinking tags", () => {
    expect(stripThinking("<think>reasoning here\nline 2</think>\n\nYes")).toBe("Yes");
    expect(stripThinking('<think>hmm</think>{"m0": 0.9}')).toBe('{"m0": 0.9}');
    expect(stripThinking("keep<think>cut off")).toBe("keep");
  });

  it("parses JSON object, fenced JSON, and JSON array score maps with [0,1] clamping", () => {
    expect(parseScoreMap('```json\n{"m0": 0.92, "m1": -0.2, "m2": 1.4}\n```', ["m0", "m1", "m2"])).toEqual([0.92, 0, 1]);
    expect(parseScoreMap("<think>checking</think>[0.1, 0.85]", ["m0", "m1"])).toEqual([0.1, 0.85]);
    expect(parseScoreMap("not json", ["m0"])).toBeNull();
  });

  it("resolves single-server and per-role local endpoints independently", () => {
    const single = {
      AI_BASE_URL: "http://127.0.0.1:11434/v1/",
      EMBED_MODEL: "nomic-embed-text",
      CHAT_MODEL: "qwen3:8b",
    } as Env;
    expect(resolveAiTarget(single, "embed")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "nomic-embed-text" });
    expect(resolveAiTarget(single, "chat")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" });
    expect(resolveAiTarget(single, "quality")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" });
    expect(resolveAiTarget(single, "merge")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" });
    expect(resolveAiTarget(single, "judge")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b" });

    // Multi-server mix: Ollama embeddings + RapidMLX 4B chat/judge + Splash 35B quality/merge
    const mixed = {
      EMBED_BASE_URL: "http://127.0.0.1:11434/v1",
      EMBED_MODEL: "bge-base-en-v1.5",
      CHAT_BASE_URL: "http://127.0.0.1:8080/v1",
      CHAT_MODEL: "qwen3-4b",
      QUALITY_BASE_URL: "http://127.0.0.1:8082/v1",
      QUALITY_MODEL: "qwen4-35b",
      MERGE_BASE_URL: "http://127.0.0.1:8082/v1",
      MERGE_MODEL: "qwen4-35b",
    } as Env;
    expect(resolveAiTarget(mixed, "embed")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "bge-base-en-v1.5" });
    expect(resolveAiTarget(mixed, "chat")).toEqual({ baseUrl: "http://127.0.0.1:8080/v1", model: "qwen3-4b" });
    expect(resolveAiTarget(mixed, "judge")).toEqual({ baseUrl: "http://127.0.0.1:8080/v1", model: "qwen3-4b" });
    expect(resolveAiTarget(mixed, "quality")).toEqual({ baseUrl: "http://127.0.0.1:8082/v1", model: "qwen4-35b" });
    expect(resolveAiTarget(mixed, "merge")).toEqual({ baseUrl: "http://127.0.0.1:8082/v1", model: "qwen4-35b" });
  });

  it("defaults cleanly to Cloudflare when local vars are unset, and to SQLite + LLM locally", () => {
    const cloud = { AI: {} as any, VECTORIZE: {} as any } as Env;
    expect(useSqliteVectors(cloud)).toBe(false);
    expect(resolveJudgeBackend(cloud)).toBe("clef");
    expect(backendSummary(cloud)).toEqual({ vector: "vectorize", ai: "cloudflare", judge: "clef" });

    const local = { AI_BASE_URL: "http://127.0.0.1:11434/v1" } as Env;
    expect(useSqliteVectors(local)).toBe(true);
    expect(resolveJudgeBackend(local)).toBe("llm");
    expect(backendSummary(local)).toEqual({ vector: "sqlite", ai: "local", judge: "llm" });
  });
});

describe("OpenAI-compatible embed, chat, llm judge, and reranker calls", () => {
  it("calls /embeddings and /chat/completions and strips thinking tags", async () => {
    const calls: { url: string; body: any; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const headers = new Headers(init?.headers);
      calls.push({ url: u, body: JSON.parse(String(init?.body ?? "{}")), auth: headers.get("authorization") });
      if (u.endsWith("/embeddings")) {
        return new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }));
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "<think>ok</think>Yes" } }] }));
    });

    const env = { AI_BASE_URL: "http://127.0.0.1:11434/v1", AI_API_KEY: "local-key", CHAT_MODEL: "qwen3:4b", AI_REASONING_EFFORT: "none" } as Env;
    const vecs = await runEmbed(env, ["first", "second"]);
    expect(vecs).toEqual([[1, 0], [0, 1]]);

    const reply = await runChat(env, "chat", { prompt: "Say yes", maxTokens: 10 });
    expect(reply).toBe("Yes");
    expect(calls[0].auth).toBe("Bearer local-key");
    expect(calls[1].body.model).toBe("qwen3:4b");
    expect(calls[1].body.reasoning_effort).toBe("none");
  });

  it("supports reranker (/rerank) for relevance and falls back to chat LLM for conflicts", async () => {
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/rerank")) {
        // Raw cross-encoder logits (like llama-server bge-reranker-v2-m3): -6.0 -> ~0.002, +4.0 -> ~0.982
        return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: -6.0 }, { index: 1, relevance_score: 4.0 }] }));
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"p0": 0.91}' } }] }));
    });

    const env = {
      AI_BASE_URL: "http://127.0.0.1:11434/v1",
      JUDGE_BACKEND: "reranker",
      JUDGE_BASE_URL: "http://127.0.0.1:8081/v1",
      JUDGE_MODEL: "bge-reranker-v2-m3",
    } as Env;

    const rel = await runJudgeRelevance(env, "what laptop?", [
      { id: "m_a", content: "Likes coffee" },
      { id: "m_b", content: "Uses a MacBook Pro" },
    ]);
    expect(rel?.get("m_a")).toBeLessThan(0.01);
    expect(rel?.get("m_b")).toBeGreaterThan(0.95);

    const conf = await runJudgeConflicts(env, [{ a: "Internet is 1 Gbps", b: "Internet is 2 Gbps" }]);
    expect(conf).toEqual([0.91]);
  });

  it("returns null when JUDGE_BACKEND=off", async () => {
    const env = { AI_BASE_URL: "http://127.0.0.1:11434/v1", JUDGE_BACKEND: "off" } as Env;
    expect(await runJudgeRelevance(env, "q", [{ id: "1", content: "x" }])).toBeNull();
    expect(await runJudgeConflicts(env, [{ a: "a", b: "b" }])).toBeNull();
  });
});

describe("localMcpNoAuth guard", () => {
  it("only enables no-auth /mcp on localhost with ALLOW_DEV_AUTH + DEV_OWNER_EMAIL and no non-local PUBLIC_URL", () => {
    const localReq = new Request("http://localhost:8787/mcp");
    const remoteReq = new Request("https://memory.example.com/mcp");
    expect(localMcpNoAuth(localReq, { ALLOW_DEV_AUTH: "1", DEV_OWNER_EMAIL: "me@example.com", LOCAL_MCP_NO_AUTH: "1" } as Env)).toBe(true);
    expect(localMcpNoAuth(localReq, { ALLOW_DEV_AUTH: "true", DEV_OWNER_EMAIL: "me@example.com", LOCAL_MCP_NO_AUTH: "true" } as Env)).toBe(true);
    expect(localMcpNoAuth(localReq, { DEV_OWNER_EMAIL: "me@example.com", LOCAL_MCP_NO_AUTH: "1" } as Env)).toBe(false);
    expect(localMcpNoAuth(localReq, { ALLOW_DEV_AUTH: "1", DEV_OWNER_EMAIL: "me@example.com" } as Env)).toBe(false);
    expect(localMcpNoAuth(localReq, { ALLOW_DEV_AUTH: "1", LOCAL_MCP_NO_AUTH: "1" } as Env)).toBe(false);
    expect(localMcpNoAuth(remoteReq, { ALLOW_DEV_AUTH: "1", DEV_OWNER_EMAIL: "me@example.com", LOCAL_MCP_NO_AUTH: "1" } as Env)).toBe(false);
    expect(
      localMcpNoAuth(localReq, {
        ALLOW_DEV_AUTH: "1",
        DEV_OWNER_EMAIL: "me@example.com",
        LOCAL_MCP_NO_AUTH: "1",
        PUBLIC_URL: "https://memory.example.com",
      } as Env),
    ).toBe(false);

    // Private Tailscale Serve hostname explicitly opted in via ALLOW_DEV_AUTH + DEV_ALLOWED_HOSTS
    const tsReq = new Request("https://my-mac.tail1234.ts.net/mcp");
    const tsEnv = {
      ALLOW_DEV_AUTH: "1",
      DEV_OWNER_EMAIL: "me@example.com",
      DEV_ALLOWED_HOSTS: "my-mac.tail1234.ts.net",
      PUBLIC_URL: "https://my-mac.tail1234.ts.net",
      LOCAL_MCP_NO_AUTH: "1",
    } as Env;
    expect(localMcpNoAuth(tsReq, tsEnv)).toBe(true);
    expect(localMcpNoAuth(remoteReq, tsEnv)).toBe(false);
  });
});

describe("MemoryVault end-to-end in 100% local mode (SQLite vectors + local OpenAI-compatible server)", () => {
  function makeLocalVault(envOverrides: Partial<Env> = {}) {
    const db = new DatabaseSync(":memory:");
    const sql = {
      exec(query: string, ...bindings: unknown[]) {
        const toNode = (v: unknown) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v);
        const fromNode = (row: Record<string, unknown>) => {
          for (const k of Object.keys(row)) {
            const v = row[k];
            if (v instanceof Uint8Array) row[k] = v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
          }
          return row;
        };
        let rows: Record<string, unknown>[] = [];
        if (!bindings.length && /;\s*\S/.test(query)) db.exec(query);
        else rows = (db.prepare(query).all(...(bindings.map(toNode) as any[])) as Record<string, unknown>[]).map(fromNode);
        return {
          toArray: () => rows,
          one: () => {
            if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
            return rows[0];
          },
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    };
    const state = {
      storage: {
        sql,
        getAlarm: async () => null,
        setAlarm: async () => {},
        deleteAlarm: async () => {},
        transactionSync: <T>(fn: () => T) => fn(),
      },
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
    };
    const env = {
      AI_BASE_URL: "http://127.0.0.1:11434/v1",
      CHAT_MODEL: "qwen3:4b",
      EMBED_MODEL: "bge-base-en-v1.5",
      ...envOverrides,
    } as Env;
    return new MemoryVault(state as any, env);
  }

  it("embeds into SQLite, recalls semantically without Vectorize, judges with local LLM, and reports healthy", async () => {
    const vecFor = (text: string): number[] => {
      const t = text.toLowerCase();
      if (t.includes("macbook") || t.includes("laptop")) return [1, 0, 0, 0];
      if (t.includes("coffee") || t.includes("espresso")) return [0, 1, 0, 0];
      return [0, 0, 1, 0];
    };

    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (u.endsWith("/embeddings")) {
        const inputs: string[] = body.input;
        return new Response(JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: vecFor(t) })) }));
      }
      // Chat / LLM judge
      const prompt: string = body.messages?.[0]?.content ?? "";
      if (prompt.includes("Rate how much each memory helps answer the question")) {
        // Assign high score to the MacBook memory, 0.0 to any other candidate
        const scores: Record<string, number> = {};
        for (const line of prompt.split("\n")) {
          const m = line.match(/^(m\d+):\s*(.+)$/);
          if (m) scores[m[1]] = m[2].toLowerCase().includes("macbook") ? 0.95 : 0.05;
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(scores) } }] }));
      }
      // Quality gate: keep
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"verdict":"keep"}' } }] }));
    });

    const vault = makeLocalVault();
    await vault.setApprovalMode("auto", "ui");
    const m1 = await vault.remember({ content: "Nathan uses a MacBook Pro M4 Max.", type: "fact", actor: "ui" });
    const m2 = await vault.remember({ content: "Nathan drinks cortados in the morning.", type: "fact", actor: "ui" });
    expect("id" in m1 && "id" in m2).toBe(true);

    // Semantic query ("what laptop does Nathan use?") shares no keywords with "MacBook Pro M4 Max",
    // proving SQLite cosine vector search + local LLM judge work end-to-end without Vectorize or Workers AI.
    const res = (await vault.recall({ query: "what laptop does Nathan use?", complete: true, explain: true })) as any;
    expect(res.mode).toBe("hybrid");
    expect(res.judged).toBe(true);
    const searchHits = res.results.filter((r: any) => r.why?.bucket === "search");
    expect(searchHits.map((r: any) => r.content)).toEqual(["Nathan uses a MacBook Pro M4 Max."]);
    expect(searchHits[0].relevance).toBeCloseTo(0.95, 2);

    const health = await vault.healthStatus();
    expect(health.ok).toBe(true);
    expect(health.backend).toEqual({ vector: "sqlite", ai: "local", judge: "llm" });

    const doc = await vault.doctor();
    expect(doc.ok).toBe(true);
    expect(doc.embedding_drift).toBe(0);
    expect(doc.backend).toEqual({ vector: "sqlite", ai: "local", judge: "llm" });
  });

  it("stamps active local embed_model in backups and re-embeds on cross-model restore", async () => {
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (u.endsWith("/embeddings")) {
        return new Response(JSON.stringify({ data: (body.input as string[]).map((_, index) => ({ index, embedding: [1, 0, 0, 0] })) }));
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"verdict":"keep"}' } }] }));
    });

    const localA = makeLocalVault({ EMBED_MODEL: "qwen3-embedding:0.6b" });
    await localA.setApprovalMode("auto", "ui");
    await localA.remember({ content: "Nathan runs qwen3-embedding locally.", type: "fact", actor: "ui" });

    const snap = await localA.backup();
    expect(snap.embed_model).toBe("qwen3-embedding:0.6b");

    // Local -> same local model preserves non-768 vectors with zero re-embed
    const localSame = makeLocalVault({ EMBED_MODEL: "qwen3-embedding:0.6b" });
    const rSame = await localSame.restore(snap, { replace: true });
    expect(rSame).toMatchObject({ ok: true, reembed: 0 });

    // Cloudflare backup (@cf/baai/bge-base-en-v1.5) -> local qwen3-embedding triggers re-embed instead of dimension mismatch
    const cloudSnap = { ...snap, embed_model: "@cf/baai/bge-base-en-v1.5" };
    const localDiff = makeLocalVault({ EMBED_MODEL: "qwen3-embedding:0.6b" });
    const rDiff = await localDiff.restore(cloudSnap, { replace: true });
    expect(rDiff).toMatchObject({ ok: true, reembed: 1 });
  });

  it("maintains retrieval parity across llm, reranker, off, and timeout fallback with <=1 query embedding, and preserves dates + ledger on cross-model restore", async () => {
    const vecFor = (text: string): number[] => {
      const t = text.toLowerCase();
      if (t.includes("macbook") || t.includes("laptop")) return [1, 0, 0, 0];
      if (t.includes("october") || t.includes("monitor")) return [0, 1, 0, 0];
      return [0, 0, 1, 0];
    };

    const runBackend = async (mode: "llm" | "reranker" | "off" | "timeout") => {
      let embedCalls = 0;
      let judgeCalls = 0;
      vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (u.endsWith("/embeddings")) {
          embedCalls++;
          const inputs: string[] = body.input;
          return new Response(JSON.stringify({ data: inputs.map((t, index) => ({ index, embedding: vecFor(t) })) }));
        }
        if (u.endsWith("/rerank")) {
          judgeCalls++;
          if (mode === "timeout") throw new Error("reranker timed out");
          const docs: string[] = body.documents;
          // Partial results (omit unrelated indices) with raw logits to verify sigmoid + partial mapping
          const results = docs
            .map((d, index) => ({ index, relevance_score: d.toLowerCase().includes("macbook") ? 4.2 : -5.0 }))
            .filter((r) => r.relevance_score > 0);
          return new Response(JSON.stringify({ results }));
        }
        const prompt: string = body.messages?.[0]?.content ?? "";
        if (prompt.includes("Rate how much each memory helps answer the question")) {
          judgeCalls++;
          if (mode === "timeout") throw new Error("llm judge timed out");
          const scores: Record<string, number> = {};
          for (const line of prompt.split("\n")) {
            const m = line.match(/^(m\d+):\s*(.+)$/);
            if (m) scores[m[1]] = m[2].toLowerCase().includes("macbook") ? 0.94 : 0.04;
          }
          return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(scores) } }] }));
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"verdict":"keep"}' } }] }));
      });

      const envOverrides: Partial<Env> =
        mode === "reranker" || mode === "timeout"
          ? { JUDGE_BACKEND: "reranker", JUDGE_BASE_URL: "http://127.0.0.1:8081/v1", JUDGE_MODEL: "bge-reranker-v2-m3" }
          : { JUDGE_BACKEND: mode };
      const vault = makeLocalVault(envOverrides);
      await vault.setApprovalMode("auto", "ui");
      const m1 = await vault.remember({
        content: "Nathan bought a MacBook Pro M4 Max on 2026-10-10.",
        type: "fact",
        actor: "ui",
      });
      await vault.remember({
        content: "Nathan bought a MacBook Pro M4 Max on 2026-10-10.",
        type: "fact",
        actor: "mcp:app1",
        sourceIdentity: "oauth:app1",
      });
      await vault.remember({
        content: "Nathan drinks cortados in the morning.",
        type: "fact",
        actor: "ui",
      });

      embedCalls = 0;
      judgeCalls = 0;
      const res = (await vault.recall({
        query: "what laptop did Nathan buy in October 2026?",
        after: "2026-10-01",
        before: "2026-10-31",
        complete: true,
        explain: true,
      })) as any;
      return { vault, m1Id: m1.id!, res, embedCalls, judgeCalls };
    };

    const rLlm = await runBackend("llm");
    const rRerank = await runBackend("reranker");
    const rOff = await runBackend("off");
    const rTimeout = await runBackend("timeout");

    // All four modes return the MacBook memory #1 with <= 1 query embedding call
    for (const [label, run] of [["llm", rLlm], ["reranker", rRerank], ["off", rOff], ["timeout", rTimeout]] as const) {
      expect(run.res.results[0]?.id, label).toBe(run.m1Id);
      expect(run.embedCalls, `${label} embedCalls`).toBeLessThanOrEqual(1);
    }
    expect(rLlm.res.judged).toBe(true);
    expect(rRerank.res.judged).toBe(true);
    expect(rOff.res.judged).toBeUndefined();
    expect(rOff.judgeCalls).toBe(0);
    expect(rTimeout.res.judged).toBeUndefined();
    expect(rTimeout.res.results[0]?.why?.scoring_strategy).toBe("fusion");

    // Cross-model restore preserves event_start/event_end and corroboration ledger while queuing re-embed
    const snap = await rLlm.vault.backup();
    const restoredVault = makeLocalVault({ EMBED_MODEL: "other-embed-model" });
    const restored = await restoredVault.restore(snap, { replace: true });
    expect(restored).toMatchObject({ ok: true, reembed: 2 });
    const mem = await restoredVault.getMemory(rLlm.m1Id);
    expect(mem).toMatchObject({ event_start: "2026-10-10", event_end: "2026-10-10", seen_count: 2 });
    expect(mem?.last_seen_at).toBeTruthy();
  });
});
