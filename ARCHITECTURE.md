# Frank — Architecture & Internals

This document covers how **Frank** (*File Repository for Archival Network Knowledge*) works under the hood — models, 4-arm recall scoring, corroboration, areas, deduplication, background jobs, retention, engineering invariants, and the HTTP API. For setup and connecting MCP clients, see [README.md](README.md).

## Stack & models

Frank runs in two modes from the same codebase — **Cloudflare** (default, via `wrangler.jsonc`) or **100% local** (via `wrangler.local-only.jsonc` + `.dev.vars`):

### Cloudflare mode (default)
- **OAuth 2.1** (`@cloudflare/workers-oauth-provider`, state in KV `OAUTH_KV`) protects `/mcp`: every connected agent gets its own revocable tokens.
- **Cloudflare Access** is the only way into the UI at `/`, JSON at `/api/*`, and the agent-approval page in Cloudflare mode. There is no shared vault password or static token.
- **Worker** (TypeScript) handles routing: the UI at `/`, JSON at `/api/*`, and MCP at `/mcp`.
- **Durable Object** `MemoryVault` (SQLite backend) is one vault (`getByName("personal")`). It holds `memories` (with embeddings and bi-temporal event bounds), an FTS5 index, `areas`, `memory_tags`, `memory_corroborations`, `sessions`, `staged_candidates`, `skills`, `handoffs`, `grant_policies` (plus revocation/consent tables), the Operating Guide and its history, settings, exclusions, import batches, `jobs`, and an audit log.
- **Vectorize** `frank-memory-index` (768 dims, cosine) plus **Workers AI** `@cf/baai/bge-base-en-v1.5` provide embeddings.
- **Workers AI** `@cf/mistralai/mistral-small-3.1-24b-instruct` sorts memories into areas, writes living area summaries, digests raw sessions, and extracts 0–4 concrete cross-area entity tags (tools, devices, services, people, projects) in the background.
- **Workers AI** `@cf/cloudflare/clef`, a decision model that returns probabilities instead of text, judges which memories answer an agent's recall and whether similar memories contradict each other.
- **Workers AI** `@cf/meta/llama-3.3-70b-instruct-fp8-fast` runs the write-time quality gate and merges memories that repeat the same fact in the background.
- **MCP**: a stateless Streamable HTTP server via the Agents SDK `createMcpHandler` (`agents/mcp/server`, MCP SDK v2 `@modelcontextprotocol/server`).

### Local mode (`npm run dev:local`)
All AI and vector calls go through [src/vault/ai.ts](src/vault/ai.ts), switching cleanly by environment variables (no Cloudflare account required):
- **Vector search (`VECTOR_BACKEND=sqlite`, auto-enabled when `VECTORIZE` is omitted):** Embeddings are stored in SQLite (any dimension works) and scored directly via in-memory `cosine()` during recall, skipping Vectorize sync.
- **Embeddings & chat (`AI_BASE_URL` + optional per-role `EMBED_BASE_URL`, `CHAT_BASE_URL`, `QUALITY_BASE_URL`, `MERGE_BASE_URL`, `JUDGE_BASE_URL` and `*_MODEL` overrides):** Calls any OpenAI-compatible `/v1/embeddings` and `/v1/chat/completions` server (e.g. Ollama, LM Studio, `llama-server`, vLLM). Strips `<think>...</think>` blocks from reasoning models and forwards optional `AI_REASONING_EFFORT` (e.g. `none`) and `AI_TIMEOUT_MS`.
- **Judge (`JUDGE_BACKEND=clef | llm | reranker | off`):**
  - `reranker` calls `${JUDGE_BASE_URL}/rerank` (e.g. `llama-server --reranking` with `bge-reranker-v2-m3`, applying batch sigmoid normalization when logits fall outside `[0, 1]`) for fast recall relevance, and falls back to `CHAT_MODEL` for contradiction checks.
  - `llm` sends batched JSON probability prompts to `JUDGE_MODEL` (60 candidates/batch) for both relevance and contradictions.
  - `off` skips judging and relies on non-judged 4-arm weighted fusion (semantic + FTS5 BM25 + bi-temporal event dates + IDF-weighted entity tags).
- **Local auth & Tailscale Serve:** `DEV_OWNER_EMAIL` signs in `localhost`/`127.0.0.1` when Cloudflare Access is not configured (disabled unconditionally whenever Access is configured, and ignored whenever `PUBLIC_URL` names a host outside loopback/`DEV_ALLOWED_HOSTS`). Non-loopback `DEV_ALLOWED_HOSTS` (e.g. a private `tailscale serve` `.ts.net` hostname) and optional `LOCAL_MCP_NO_AUTH=1` require explicit `ALLOW_DEV_AUTH=1`. Because `LOCAL_MCP_NO_AUTH=1` disables OAuth on **every** allowed dev host (not just localhost), keep it unset when using Tailscale Serve and never list a publicly reachable hostname in `DEV_ALLOWED_HOSTS`.
- **Portable backups:** `backupVault` stamps the active `embed_model` and includes `memories` (with `event_start`/`event_end`), `memory_corroborations`, `areas`, `skills`, `sessions`, `staged_candidates`, `exclusions`, `batches`, `guide`, `settings` (including `timezone`), and `audit`. OAuth grants and per-instance `grant_policies` stay outside the backup. `restoreVault` refuses to overwrite a non-empty vault unless `replace=1`, preserves vectors when models match (enforcing 768 dims only on Vectorize) or queues background re-embedding on model changes, and upgrades pre-v22/v23 legacy backups cleanly without fabricating `last_seen_at`.

## 4-Arm Hybrid Recall, Bi-Temporal Dates & Corroboration

Recall combines four deterministic/vector retrieval arms with zero extra LLM calls:

- **Arm 1 — Semantic:** Vectorize (`topK: 100` + fresh/pending SQLite + area pass) or SQLite local vectors. When explicit `after`/`before` hard filters are set **or** any areas are excluded (`excluded.size > 0`), Cloudflare mode scores eligible SQL-filtered SQLite embeddings directly (reusing the single query embedding) so out-of-window or hidden private Vectorize neighbors cannot crowd out visible matches.
- **Arm 2 — Keyword (FTS5 BM25):** Porter-stemmed FTS5 over `content` and `area_terms`. Recognized natural-language date phrases are stripped from the lexical query so ISO dates don't match unrelated numbers; non-judged fallback uses strict non-stopword filtering. When areas are excluded (`excluded.size > 0`), BM25 TF/IDF is computed strictly over visible rows so hidden private documents never influence public keyword ranking.
- **Arm 3 — Bi-Temporal Event Dates (`event_start` / `event_end`):** Auto-derived with zero LLM calls in priority order: `source_date` → explicit calendar dates in `content` → `created_at` UTC date fallback *only* for undated non-imported `decision`/`project` memories.
  - **Topical queries with natural-language dates** (e.g. *"backups last October"*, anchored in optional `settings.timezone` under **Settings & Guide**, with a ±1-day UTC cushion for single-day relative phrases when unset) run as an additive arm without hiding undated facts.
  - **Pure date-browse queries** (e.g. *"what happened last month?"* with no topical terms remaining) bypass judging (`isDateOnlyBrowse`) and return matching in-window temporal records directly when in-window hits exist.
  - **Explicit `after`/`before` (`YYYY-MM-DD`)** act as an inclusive event-range overlap hard filter (`event_end >= after` and `event_start <= before`, excluding undated memories) across all arms before `LIMIT`, keep judging active on topical MCP recall, and suppress all appended context dumps (`complete: []`, no `area_summary`).
- **Arm 4 — Universal IDF-Weighted Entity Tags:** Runs across all recall modes (judged, fallback, and dashboard). Discovers query-named tags via bounded 1..3-gram direct lookup against `memory_tags` (no top-200 rare-tag blind spot) plus 1-hop expansion from top hits, filters overly broad tags (`> 25%` of live memories when `>= 20`), and weights tags by `log((N + 1) / (df + 1))`.
- **Judged mode (topical MCP recall / `complete=1`):** Deterministic RRF (`k = 30`, weights `1.3 / 1.0 / 1.0 / 0.9`) shortlist selection preserves top 30 loose semantic candidates + guaranteed representation for up to 10 temporal and 10 tag hits (recycling overlap up to `CLEF_MAX = 60`), then scores with `@cf/cloudflare/clef` (or local `reranker`/`llm`). Raw probabilities `< 0.3` are dropped before adding a bounded corroboration tie-breaker (`<= 0.025`), followed by asymmetric harmful penalty (`max(0, min(1, p + boost) - penalty)`) and MMR diversification.
- **Non-judged fallback (dashboard search / `JUDGE_BACKEND=off` / judge timeout / pure date browse):** Strictly gated arms (semantic cutoff, strict FTS, IDF tag floor, topical abstention for dated queries) are combined via **fixed convex arm weights** (`semantic: 0.60`, `keyword: 0.20`, `temporal: 0.12`, `tag: 0.08`, scaled into `base ∈ [0, 0.84]` so adding a peripheral arm never rescales existing matches), plus status/recency/area/corroboration modifiers (max positive `0.84 + 0.155 = 0.995 <= 1.0`), minus asymmetric harmful penalties, then MMR.

### Corroboration ledger (`memory_corroborations`)
- **Authoritative sightings:** Tracks distinct recorded sightings per memory across `remember` (keyed by stable OAuth `clientId`/principal + UTC calendar day), `log_session` (exact hash + judged non-conflict near-dups over non-private areas when `approval_mode = auto` and the agent isn't `propose_only`), `bulk_remember` (`batch:<id>`, including duplicate-only batches in `auto` mode), and background merges (`origin_merge_id` plus bumped timestamp tracking for clean selective `undoMerge`/`undoBatch`).
- **Cached aggregates & semantics:** `seen_count` and `last_seen_at` are recomputed from `memory_corroborations` and never mutate `updated_at` or `confirmed_at`. `project` staleness checks `max(updated_at, coalesce(last_seen_at, ''))`. `slimMemory` surfaces `provenance`, `seen` (when `>= 2`), and `last_seen`. Repeated sightings strengthen recall tie-breaking and freshness, but never equal owner confirmation or override conflicts.

## Non-Negotiable Invariants

1. **SQLite is the source of truth:** All eligibility, visibility, event dates, corroboration ledger state (`memory_corroborations`), and embeddings stay authoritative in the Durable Object SQLite database; external indexes (Vectorize) are derived caches.
2. **Data-layer privacy & write boundaries:** Private areas and per-grant OAuth exclusions are enforced in SQL (and visibility-scoped vector/BM25 scoring) before ranking, tagging, or session matching—never only at serialization time. `propose_only` agents and `review`-mode writes never passively corroborate active memories directly or via `log_session`.
3. **Zero extra LLM stages on hot paths:** `recall`, `remember`, and `bulk_remember` use deterministic temporal parsing and ledger queries—no extra LLM calls.
4. **Honest `updated_at`:** Passive corroborations update `seen_count` and `last_seen_at` only, never `updated_at` or `confirmed_at`. Migration and legacy restore never fabricate fresh `last_seen_at` on legacy records.
5. **Hard filter vs. soft boost vs. date browse:** Topical queries with natural-language dates add temporal matches without hiding undated memories; pure date-browse queries bypass judging and return matching dated records directly when present; explicit `after`/`before` strictly filters every arm before `LIMIT`, keeps judging active on topical MCP recall, and suppresses all appended context (`complete: []`, no `area_summary`).
6. **Score & penalty integrity:** Positive scores stay bounded at `<= 1.0` *before* subtracting asymmetric harmful penalties (`min(1, p + boost)` in judged mode; `base <= 0.84` + positive modifiers `<= 0.155` in fixed-weight fusion), and raw judge probabilities `< 0.3` are rejected before adding corroboration tie-breakers.
7. **Reversible lifecycles & DO SQLite limits:** `undoBatch` and `undoMerge` reverse attributable corroborations without clobbering later independent evidence; every SQL query stays under 100 bind parameters (using `json_each(?)` for large exclusion lists and chunked positive `IN` lookups) and avoids `LIKE` on arbitrary user strings.

## MCP tools, resources & write quality check

- **Tools (21):** `get_operating_guide`, `recall`, `remember`, `propose_memory`, `log_session`, `bulk_remember`, `list_memories`, `get_history`, `report_outcome`, `set_memory_area`, `set_memory_type`, `archive_memory`, `refresh_area_summary`, `forget`, `get_skill`, `propose_skill`, `create_handoff`, `list_handoffs`, `claim_handoff`, `release_handoff`, `complete_handoff`. (Per-agent OAuth policies can restrict an agent to `propose_only` — hiding `forget`, `bulk_remember`, `set_memory_area`, `set_memory_type`, `archive_memory`, `refresh_area_summary`, forcing `remember` to `proposed`, landing new handoffs as `pending`, and disabling passive corroboration, while keeping `report_outcome` available — or `read_only`, which hides all write and outcome tools, including handoff create/claim/release/complete, while keeping `list_handoffs`.)
- **Resources & Skills over MCP (SEP-2640):** `memory://guide` (Operating Guide + approval mode + enabled skills catalog at the top + visible areas), `memory://areas` (visible areas with descriptions, living summaries, and counts), plus `io.modelcontextprotocol/skills` (`skill://<slug>/SKILL.md` resources with SHA-256 digests, `skills/list`, and `skills/get`).
- **Prompts:** every active, enabled skill visible to the caller is also registered as an MCP Prompt (with an optional `context` argument) for clients with slash-command prompt pickers.

Notes on specific tools:
- `recall`, `remember`, `propose_memory`, and `list_memories` take an optional `area`, though agents don't need to pass it — the vault labels memories and infers a question's area automatically.
- `set_memory_area`, `set_memory_type`, `archive_memory`, and `refresh_area_summary` let default-mode agents re-file misfiled memories, re-type mis-typed memories in place, archive outdated memories to superseded history, or refresh an area's living summary (and description) on owner request.
- `log_session` accepts rough session recaps or stripped transcripts (up to 16 KB, no write-time quality gate, secrets still rejected) for background digestion across non-private areas (private areas are always excluded). Exact/non-conflict near-duplicates of active non-private memories corroborate them in `auto` mode (unless logged by a `propose_only` agent); novel candidates stage in `staged_candidates` with `evidence` / `seen_sessions` trails and promote to your Inbox (`proposed`) only when `explicit_user` with score ≥ 6, when seen ≥ 2 times across sessions (hash or cosine ≥ 0.85), or when the conflict judge flags a contradiction against an active memory.
- **Skills** are stored separately from memories (never embedded, merged, or auto-activated): manage them in the **Skills** tab (paste `SKILL.md` or import/re-fetch from a GitHub/HTTPS URL). Enabled skills are cataloged at the top of `get_operating_guide` (and `memory://guide`) so agents check them before starting both personal and general tasks, loaded on demand via `get_skill(slug)` (or listed with no slug), published via **Skills over MCP** (SEP-2640: `skill://<slug>/SKILL.md` with SHA-256 digests, `skills/list`, `skills/get`), and registered as MCP Prompts. Agent-proposed skills via `propose_skill` always wait in your **Inbox** for review, even in `auto` mode.
- **Agent Relay** handoffs live in `handoffs`, not `memories`. Default TTL is 7 days; a claim lease is 4 hours. `list_handoffs` and `get_operating_guide`'s waiting-handoff count apply private-area exclusion and `to_app` visibility in SQL; area aliases resolve via `resolveArea` before checking private areas. Linked `memory_ids`, `result_memory_ids` in hidden areas, and denied `skill_slugs` are stripped. `to_app` targeting is case-insensitive and bound to per-agent OAuth grants (`display_name` / `client_name`). `get_operating_guide` reports `Connected as: ...` for every caller, and for `default`-mode agents also lists other connected agent names for `to_app` targeting (and `create_handoff` returns a non-blocking `note` if `to_app` matches no currently connected agent); `propose_only` and `read_only` agents never enumerate other connected agents. Every list/claim response includes a concise untrusted-data notice, and `complete_handoff` includes an explanatory `note` for `proposals` when empty or when memories land as `proposed`. Closed handoffs are deleted after 7 days.

### Write-time quality check
Before `remember` or `propose_memory` stores new wording, Workers AI (`QUALITY_MODEL`, Llama 3.3 70B) checks whether it is worth keeping:
- Work logs (commits, deploys, test counts), temporary progress or to-dos, small talk, or wording a later reader couldn't place (bare pronoun subject, `"yesterday"` instead of a date) come back `not_stored` with the reason so the agent can save the lasting part instead.
- A memory opening with a bare pronoun and naming no one is turned away without calling the model.
- The write-time quality check never rewrites a memory itself (in testing, model rewrites fabricated dates); only background repeat merging later combines unedited, unconfirmed duplicates.
- Dashboard writes, exact duplicates, and writes with `owner_requested: true` skip the check. If the model fails or takes over 8 seconds, the memory is stored as written. Rejections are logged as `quality_reject` without the content.
- Calibration: on a live vault of 158 memories it would have turned away 2 (a commit-and-version changelog and a commit-pinned audit summary), and turned away 9 of 10 typical bad agent writes while keeping all 4 good ones (~1.3 s added per write).

## Areas & living summaries

Each memory can belong to one **area**: a project or product (a repo, app, or website) or a part of your life (`career`, `running`, `home-network`). A memory with no area is **general** (who you are, your tools, how you like to work). Area maintenance runs automatically in the background.

### How a memory gets its area (in order)
1. The agent passed `area` (optional; it sticks).
2. It replaces a memory that had an area (it inherits it).
3. Its `source` names a repo (`cursor: repo my-app`) that is an area.
4. Otherwise a background job asks Workers AI (`AREA_MODEL`, Mistral Small 3.1) which area it belongs to. An answer naming an existing area is verified with a second yes/no check before it is applied. A new name counts toward creating that area.

**New areas** are created once 3 memories point to the same name (a repo name or model suggestion), and the model writes a one-line description. Generic names (`project`, `work`, `personal`) are refused, and suggestions containing an existing area's name (`my-app-blog`) become aliases. **Preferences** only join an existing area after a check that they apply only there, so general preferences never stop loading elsewhere. When unsure, a memory stays general.

### Area-aware recall budgets
A question's area is the area it names, or else the area of most of its top matches (3 of the top 5). When targeting a known area, recall also runs an area-scoped second pass for keyword and semantic candidates so out-of-area memories can't crowd out in-area hits.

Agent recall returns:
1. The search hits (Clef-judged, or hybrid-scored with a small bonus for the question's area).
2. The question's **whole area** while it has ≤ 20 memories and fits 1,500 tokens — otherwise that area's `preference` and `avoid` memories plus its background **living summary** (`area_summary`, generated automatically for areas with 5+ memories).
3. All **general** memories while ≤ 20 and 2,000 tokens — otherwise all general `preference` and `avoid` memories while ≤ 40 and 4,000 tokens (or past that, as many as fit, confirmed ones first and then newest, reported under `partial`).

Non-evergreen active `project` memories untouched and uncorroborated (`max(updated_at, last_seen_at)`) past the configurable stale window (default 60 days, 0 = off; refreshed automatically on corroboration or `helpful` outcome feedback) carry `stale: true`. In the Inbox, stale `project` items can be refreshed (**Still current** via `/touch`, resetting `updated_at` and setting `confirmed_at` if unset), converted in place to durable types (**Make fact** / **Make note** or clicking any card's type pill via `PATCH /api/memories/:id`, syncing Vectorize metadata without re-embedding), pinned (**Evergreen** via `/evergreen`, skipping staleness until unpinned), archived to history (**Archive** via `/archive`, setting `status = 'superseded'` without re-embedding so it leaves active recall and ages out via `superseded_days`), hard-deleted (**Delete**), or excluded (**Forget**). The result's `complete` lists what was included in full. Area names and aliases are also searchable by keyword.

### Dashboard tabs
- **Inbox:** pending memory and skill approvals, active conflicts (*Keep this* / *Keep old* / *Not a conflict*), agent-flagged memories (*Dismiss flag*), and stale `project` memories (*Still current* / *Make fact* / *Make note* / *Archive* / *Evergreen*), with dark mode and keyboard triage (`j`/`k`/`a`/`r`/`e`).
- **Memories:** pagination, inline replacement-chain **History**, clickable type pills and `#tag` chips, area chips (manual choices are never overwritten automatically), `event` / `provenance` / `seen` / `last seen` metadata, and an **Agent view** search toggle (`explain=1`) showing `Relevance judged` / `4-arm fusion` status, inferred area, `temporal_window`, `area_summary`, per-item inclusion reasons (`why`, `rrf`, `seen +…`, token estimates), and total packed tokens.
- **Areas:** create areas (including **Private** default-deny areas that stay hidden from OAuth agents, stay out of background area prompts, and quarantine any untagged `general` memory confirmed to match them into the private area as `proposed` for Inbox review), toggle privacy, view/edit descriptions, aliases, living summaries (with Refresh), memory counts, rename/merge/remove, and Undo for recent labeling runs and merges.
- **Skills:** add, paste `SKILL.md`, import/re-fetch from a GitHub or HTTPS URL, view `skill://<slug>/SKILL.md` URIs, edit, enable/disable, or delete.
- **Relay:** Waiting (`pending` + `open`), Claimed, and Done (last 7 days) handoff columns, a tab badge for `pending + open`, approve/cancel/release/delete actions, and a small New handoff form. Deep-link with `#relay`.
- **Import & Backup:** bulk paste/import, undoable batches (including corroborated counts and duplicate-only batches), download/restore backups, and forget exclusions.
- **Activity:** raw session logs, staged candidates, and a filterable audit log.
- **Settings & Guide:** **Connected apps** with per-grant permissions (custom display names, `default` / `propose_only` / `read_only` access levels, private-area allowlists, hidden shared areas/skills, and instant revoke), **Vault Health (Doctor)** diagnostics with one-click repairs, configurable **Timezone** (IANA timezone for anchoring natural-language dates), project staleness, retention settings, guide version history, and an inline diff against the latest default guide.

**Cost and tuning:** one model call per memory the rules can't place, plus one check when landing in an existing area (a few thousand Workers AI neurons for an initial ~100-memory run, then 1–2 calls per new memory). Model, prompts, and thresholds live in `src/helpers/areas.ts`. A smaller model (`llama-3.1-8b-instruct`) invented generic areas, and embedding similarity to area descriptions misfiled too often.

## Imports, deduplication & automatic merging

Imports (`bulk_remember`, `POST /api/bulk`, UI paste) go in under one undoable `batch_id` (including duplicate-only batches that corroborate existing active memories). Each item is checked in turn:
1. **Exact duplicates** (ignoring case and whitespace), **forgotten** items, and **secret-like** items are skipped from insertion. In `auto` mode, exact duplicates matching an existing visible active memory record a `batch:<id>` corroboration on it (reversible on batch undo).
2. Each remaining item is embedded and compared against existing visible active, proposed, and superseded memories and earlier items in the same import:
   - **Near-duplicate (skipped from insertion):** cosine ≥ 0.93 *and* the same numbers, versions, IPs, dates, and negations. In `auto` mode, near-duplicates matching an existing visible active memory also record a reversible `batch:<id>` corroboration.
   - **Similar (cosine ≥ 0.80):** linked via `similar_to` and stored `proposed` in review mode. In auto mode, stored `active` and — if the conflict judge flags them contradictory — marked (`may_conflict_with`) so agents resolve them via the guide's conflict rules. Without a conflict judge every similar item is flagged; with Clef, a real import dropped from 16 flags to 1.
   - **Everything else:** stored `active`.

Thresholds live in `src/helpers/recall.ts` (calibrated on a live vault: rewordings scored 0.90–0.98; contradictions like `"1 Gbps"` vs `"2 Gbps"` scored 0.85–0.89; a changed date scored 0.99 — which is why number/negation changes are never skipped as near-duplicates; they go to review in `review` mode, or land `active` and conflict-checked in `auto` mode). If embeddings are unavailable, only exact duplicates are caught.

### Automatic merging of repeats
After each active write or import, a background job looks for the most similar other active memory of the same type and area (cosine ≥ 0.68) and asks Workers AI (`MERGE_MODEL`, Llama 3.3 70B) whether they repeat the same fact:
- If they do, it keeps the fuller one when that already covers everything, or writes one merged memory, preserving the stronger `provenance`, unioning `event_start`/`event_end` bounds, and unioning corroboration evidence (`origin_merge_id` plus bumped-timestamp snapshots).
- A merge is refused if it drops a URL, number, name, or scope word (`public`, `only`, `never`, `no`) from either memory, or if a final verification pass finds anything missing or changed.
- As a second lock, any pair the conflict judge marks contradicting (probability ≥ 0.5) is refused (`merge_refused`).
- Both originals stay in history (`superseded`), and **Recent automatic merges** in the dashboard provides an Undo button. `undoMerge` selectively removes only the corroborations added by that merge (restoring bumped timestamps and pre-merge metadata) and refuses if the survivor was edited, merged again later, or replaced. Undoing an import also undoes any merge derived from it.
- Owner-confirmed, edited, or manually area-placed memories are never merged.
- Calibration: on 25 real vault pairs, Llama 3.3 70B merged 6 of 9 true repeats and 0 of 16 look-alikes (the smaller area model glued separate facts together).

## History retention

A daily Durable Object alarm removes history past its configured retention period in the dashboard's **Settings & Guide → History, Staleness & Search Index** section (`0` = keep forever; **Clean up now** runs immediately):
- **Superseded** memories: 365 days after replacement.
- **Rejected** memories and skills: 30 days (for rejected memories, the content hash is kept as an exclusion so the same text isn't re-imported).
- **Audit log** entries: 365 days.
- **Raw session dumps** (`sessions`): 60 days.
- **Staged session candidates** (`staged_candidates`): 21 days (hard-deleted with no exclusion, so recurring topics can re-enter later).
- **Closed handoffs** (`done`, `cancelled`, `expired`): 7 days after `closed_at`. Daily cleanup also releases expired leases and marks TTL-expired handoffs.

Active and proposed memories are never removed.

## Background jobs & durable indexing

- **Unified job queue:** `MemoryVault.alarm()` drains a `jobs` table (`index`, `area`, `merge`, `tag`, `session_digest`) with exponential backoff: queued index retries, background area labeling (10/run, max 5 attempts), repeat merge checks (5/run; waits until embedded and area-labeled, up to a day), cross-area entity tagging (10/run, excluding `OWNER_NAME`, once area labeling settles), session digests (3/run, once area labeling settles), living area summaries, and daily history cleanup.
- **Durable search indexing:** Every memory mutation queues an `index` job in the same SQLite transaction, attempts immediate Vectorize sync, and retries failures via alarm backoff (1 min doubling to 1 h). Embeddings are stored in SQLite with `embedded_hash` so stale or out-of-order embeddings are never used. Status changes reuse the stored embedding. **Rebuild search index** (`POST /api/reindex`, `?reembed=1` to recompute embeddings) re-sends everything from SQLite.
- **Async Vectorize ingestion:** Vectorize ingests asynchronously (observed 1–3+ min). Rows updated in the last 30 minutes or still queued for indexing are scored locally from their stored SQLite embedding instead of Vectorize, so new writes are semantically recallable immediately and stale vectors are ignored. In non-judged 4-arm fusion mode, semantic hits below `MIN_SEMANTIC_SIM` (default `0.6`, configurable via env) are dropped; judged mode has no cosine cutoff.
- **Metadata indexes:** `type`/`status` filtering is done in SQL rather than Vectorize filters. Metadata indexes were created for future use: `npx wrangler vectorize create-metadata-index frank-memory-index --propertyName=type --type=string` (and `status`).
- **Single-vault assumption:** Vectorize uses a single index without namespaces. Multi-vault support would add a Vectorize `namespace` per vault.
- **Secret detection:** Regex-based (`src/helpers/core.ts`) — a safety net, not a guarantee.

## HTTP API reference

In Cloudflare mode, all `/api/*` routes require Cloudflare Access identity (your browser session or an allowed `ACCESS_SERVICE_TOKENS` service token). In local mode (when Access is not configured), owner requests authenticate via `DEV_OWNER_EMAIL` on loopback or `DEV_ALLOWED_HOSTS`. State-changing owner requests enforce same-origin `Origin` CSRF checks (service tokens bypass `Origin` checks). `/health`, `/connect`, and `/.well-known/oauth-protected-resource*` are public.

- **Health & diagnostics:** `GET /health` · `GET /connect` · `GET /api/health` (`?strict=1`, includes active `backend: { vector, ai, judge }`) · `GET /api/doctor` · `POST /api/doctor/repair` · `POST /api/cleanup`
- **Guide & settings:** `GET/PUT /api/guide` · `GET /api/guide/default` · `GET /api/guide/versions/:version` · `GET/PUT /api/settings` (`approval_mode`, `retention`, `project_stale_days`, `timezone`)
- **Memories:** `GET/POST /api/memories` (`?area=`, `general`, `?tag=`, `?conflicts=1`, `?flagged=1`, `?stale=1`) · `PATCH/DELETE /api/memories/:id` (`content`, `type`, `source_date`) · `GET /api/memories/:id/history` · `POST /api/memories/:id/{approve,reject,forget,touch,evergreen,archive,outcome,conflict}` (`approve?supersede_similar=1`) · `POST /api/memories/:id/area` · `GET /api/recall?q=` (`&area=`, `&after=YYYY-MM-DD`, `&before=YYYY-MM-DD`, `&complete=1`, `&explain=1`)
- **Sessions & staging:** `GET/POST /api/sessions` · `GET /api/staged` · `POST /api/staged/:id/promote`
- **Areas & merges:** `GET/POST /api/areas` · `PATCH /api/areas/:name` (`{private, description}`) · `POST /api/areas/:name/{merge,summarize,unblock}` · `DELETE /api/areas/:name` · `POST /api/areas/undo-run` · `GET /api/merges` · `POST /api/merges/undo` (`{id}`)
- **Skills:** `GET/POST /api/skills` (`?status=`, `?enabled=1`) · `POST /api/skills/import-url` · `PATCH/DELETE /api/skills/:id` · `POST /api/skills/:id/{approve,reject}`
- **Agent Relay:** `GET/POST /api/handoffs` (`?status=`, `?area=`, `?limit=`) · `POST /api/handoffs/:id/{approve,cancel,release,claim,complete}` · `DELETE /api/handoffs/:id`. Owner complete may omit `claim_token`.
- **Imports, backups & audit:** `POST /api/bulk` · `GET /api/batches` · `POST /api/batches/:id/undo` · `GET /api/exclusions` · `DELETE /api/exclusions/:id` · `GET /api/audit` · `GET /api/export?format=md|json` · `GET /api/backup` (`?embeddings=0`) · `POST /api/restore` (refuses non-empty vaults unless `?replace=1`) · `POST /api/reindex?reembed=1`
- **OAuth:** `GET /api/oauth/grants` · `PUT /api/oauth/grants/:id/policy` · `DELETE /api/oauth/grants/:id` · `GET /api/oauth/clients` · `DELETE /api/oauth/clients/:id`
