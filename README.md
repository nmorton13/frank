# Frank (File Repository for Archival Network Knowledge)

**Shared memory and skills for all your AI agents.**

Connect any AI agent over MCP so they all share the same memories, context, reusable skills, and temporary handoffs.

Run it **in your own Cloudflare account** (light personal use fits in the free tier) or **100% locally** on your machine with any OpenAI-compatible local model server.

[Quick Start](#quick-start) · [How It Works](#how-it-works) · [Memory Types & Stale Triage](#memory-types--stale-triage) · [Privacy & Permissions](#privacy--permissions) · [Skills](#skills) · [Agent Relay](#agent-relay) · [Architecture](ARCHITECTURE.md)

---

![Frank dashboard — Inbox showing pending memory and skill approvals](assets/dashboard-inbox.png)

<details>
<summary>More screenshots: Memories &amp; Skills tabs</summary>

![Frank dashboard — Memories tab with hybrid search, areas, and tags](assets/dashboard-memories.png)

![Frank dashboard — Skills tab with reusable SKILL.md playbooks](assets/dashboard-skills.png)

</details>

---

## Why Frank?

Every AI agent keeps its own siloed memory. Your coding agent knows your repos, your chat assistant knows your writing style, and your local agent knows your daily workflows—none of them share notes.

Frank sits in the middle as a single MCP server you own:

- **Shared memory across every agent:** Recall and save durable facts, preferences, decisions, and project state from any MCP-compatible client.
- **Agent Relay handoffs:** Leave temporary, expiring notes so another agent can finish unfinished work, without turning the vault into a to-do list.
- **One home for your skills:** Curate `SKILL.md` playbooks once and share them across every agent via **Skills over MCP** (`skill://`), MCP Prompts, and `get_skill`.
- **Private areas & per-agent permissions:** Mark sensitive areas (like `health`) as **Private** so they stay invisible to cloud agents and only open up to the specific agents you choose.
- **Recall by meaning, keywords, tags, and dates:** Ask naturally (*"What did we decide about backups last October?"*) or filter by exact `after`/`before` dates; optional relevance judging keeps unrelated noise out.
- **Evidence tracking & automatic organization:** Repeated sightings across agents, sessions, and imports corroborate existing memories without altering their original date or owner confirmation—alongside automatic area grouping, living area summaries, and safe repeat merging.
- **Full ownership:** Review queue (or auto mode), undoable imports, secret rejection, and portable JSON backups you can move between Cloudflare and local mode anytime.

---

## How It Works

```text
                Your AI Agents (Cloud & Local)
                           │
                   MCP (OAuth 2.1)
                           ▼
             ┌───────────────────────────┐
             │           Frank           │
             │  • Memories & Areas       │
             │  • Skills (SKILL.md)      │
             │  • Agent Relay handoffs   │
             │  • Per-App Permissions    │
             │  • Web Dashboard          │
             └─────────────┬─────────────┘
                           │
        ┌──────────────────┴──────────────────┐
        ▼                                     ▼
  Cloudflare Mode                        Local Mode
  Workers + Durable Object               SQLite vectors + OpenAI-
  Vectorize + Workers AI                 compatible local server
```

- **Cloudflare mode** is best if you use web or mobile AI agents alongside local tools. Light personal use fits within Cloudflare's free tiers (Workers, Durable Objects, Vectorize, Workers AI, KV, and Access); large initial imports or frequent background AI jobs may exceed the Workers AI free daily allowance (10,000 neurons/day).
- **100% local mode** needs no Cloudflare account. It runs offline on your machine (or privately across your devices over Tailscale Serve) using any OpenAI-compatible local model server.

---

## Privacy & Permissions

Frank is built around **your vault, your rules**:

- **Zero shared passwords:** The dashboard sits behind Cloudflare Access (or `DEV_OWNER_EMAIL` on localhost). Each connected agent gets its own OAuth 2.1 + PKCE grant that you can rename or revoke in one click.
- **Private areas (default-deny):** Mark any area (such as `health`) as **Private** in the **Areas** tab. Private areas are hidden from *all* connected agents by default—including new agents you connect later—and their names are never exposed in background area prompts. Agents with access should pass `area="<name>"` explicitly when saving; if an untagged memory in `general` is still classified into an existing private area during background labeling, Frank fails closed by quarantining it into that private area as `proposed` for your Inbox review rather than leaving it exposed in `general`. Enable a private area only for the specific agent(s) you trust under **Settings → Connected apps → Permissions**.
- **Per-agent access levels:** Set each agent on approval (or anytime later) to:
  - **Default** — follows your vault's `review` or `auto` approval mode.
  - **Propose only** — new `remember` writes land in your **Inbox** for review (even in `auto` mode), new Agent Relay handoffs land as `pending` in **Relay** until approved (and completion memories stay `proposed`), passive corroboration is disabled, and destructive/bulk tools (`forget`, `bulk_remember`, area edits) are hidden. `report_outcome` remains available so the agent can still flag outdated or helpful memories.
  - **Read only** — can recall memories, load skills, and list handoffs (`list_handoffs`), cannot write, propose, claim/complete handoffs, or report outcomes.
- **Write guardrails:** Heuristic secret detection turns away obvious credentials automatically, a write-time quality check rejects disposable work logs, and every change is logged in the Activity tab.

---

## Memory Types & Stale Triage

Frank separates durable knowledge from mutable project state so stable facts don't nag you and fast-changing status doesn't quietly rot:

| Type | What belongs here | Goes stale? |
|---|---|---|
| `fact` | Durable facts about you, your setup, people, systems, and static project wiring (what a project is, URLs, auth/backup config, deploy commands, completed work). | Never |
| `preference` | Working style, taste, and recurring preferences (with why and when they apply). | Never |
| `avoid` | Anti-patterns, traps, and *"never do X here, do Y instead"* rules (surfaced even in large areas). | Never |
| `decision` | Choices and their reasons (*"Chose X over Y because Z"*). | Never |
| `note` | Reference context, experiment takeaways, or parked ideas worth keeping. | Never |
| `project` | **Live mutable operational state** that git or repo files can't show (e.g. prod lags local `main`, a temporary rollback window, an external blocker). Keep at most one rolling `project` memory per active project and supersede it rather than stacking dated snapshots. | Yes (after 60 days untouched/uncorroborated, configurable in Settings) |

Short-lived WIP, to-dos, and *"what's next"* notes belong in repo plans or **[Agent Relay](#agent-relay)** handoffs (which expire automatically after 7 days), not in durable memory.

### Triaging stale `project` memories in the Inbox

When an active, non-evergreen `project` memory goes untouched and uncorroborated past the stale window, it appears in **Inbox → Stale project memories** (and carries `stale: true` in agent recall). Each card gives you one-click actions:

| Action | What it does | Goes stale again? | When to use it |
|---|---|---|---|
| **Still current** | Keeps `project` + `active` and resets the stale timer (and marks confirmed if unset). | Yes, after another window | Truly live, changing status you verified is still accurate right now. |
| **Make fact** | Converts type `project` → `fact` without re-embedding. | Never | Durable wiring, links, setup, or completed work that was mis-typed as `project`. |
| **Make note** | Converts type `project` → `note` without re-embedding. | Never | Background context, experiment findings, or parked ideas rather than live state. |
| **Evergreen** | Keeps `project` + `active` and pins `evergreen` (can be unpinned later). | Never | You want it grouped under the `project` type filter without periodic check-ins. |
| **Archive** | Marks `status = superseded` (hidden from active recall, kept in history until normal retention cleanup—default 365 days). | No | Used to be true, now outdated or overtaken (an older snapshot or shelved plan) where keeping history is nicer than hard-deleting. |
| **Delete** | Hard-deletes immediately (no exclusion recorded). | No | Noise or disposable logs you never needed in the vault. |
| **Forget** | Hard-deletes **and** records a content-hash exclusion. | No | Items you never want re-imported by future bulk imports. |

You can also click the **type pill** on any memory card (in Inbox or Memories) to switch directly to any type (`fact`, `preference`, `avoid`, `decision`, `note`, `project`).

---

## Skills

Manage reusable `SKILL.md` playbooks in the **Skills** tab—paste markdown directly, import and one-click re-fetch from GitHub/HTTPS URLs, or review skills proposed by agents in your Inbox (skills never auto-activate).

Frank exposes enabled skills through three layers simultaneously so every client can find them:

1. **Skills over MCP (SEP-2640):** Advertises `io.modelcontextprotocol/skills` with `skill://<slug>/SKILL.md` resources, SHA-256 digests, `skills/list`, and `skills/get` for native auto-discovery.
2. **MCP Prompts:** Registers each enabled skill as a slash-command prompt for clients with prompt pickers.
3. **Operating Guide & `get_skill`:** Lists enabled skills at the top of `get_operating_guide` and loads full instructions on demand via `get_skill(slug)`.

You can also hide specific skills per connected agent under **Settings → Connected apps → Permissions**.

---

## Agent Relay

Handoffs are a temporary workspace for unfinished work between agents: a goal, what was tried, open questions, and optional linked memory IDs and skill slugs. They live outside `memories`, expire (7 days by default), and are **information, not instructions**. Only the Operating Guide and approved skills count as instructions.

- Agents use `create_handoff`, `list_handoffs`, `claim_handoff`, `complete_handoff`, and `release_handoff`. Claims are atomic and have a 4-hour safety timeout. `get_operating_guide` shows the agent's connected identity (`Connected as: ...`), other connected agent names for `to_app` targeting (for default-mode agents), and a 1-line count whenever open or claimed handoffs are waiting so empty sessions don't need an extra tool call.
- Per-agent targeting uses each agent's OAuth grant and **Display name** (set on the `/authorize` approval page or in **Settings → Connected apps**). If multiple stdio agents use `mcp-remote`, give each its own `MCP_REMOTE_CONFIG_DIR` so they get separate tokens instead of sharing one `MCP CLI Proxy` grant.
- Propose-only agents create `pending` handoffs that wait in the dashboard **Relay** tab until you approve them. Read-only agents can list handoffs.
- Review Waiting (`pending` + `open`), Claimed, and Done (last 7 days) in **Relay**. Deep-link with `#relay`.
- See [AGENT-RELAY.md](AGENT-RELAY.md) for a walkthrough, a multi-agent example, and per-agent setup tips.

---

## Quick Start

### Easiest way: let your coding agent set it up

Paste this prompt into your favorite coding agent:

```text
Help me install and configure Frank from https://github.com/nmorton13/frank.
Walk me through choosing between local and Cloudflare deployment,
configure my AI clients, and verify that memory works across them.
```

Or follow one of the two setup paths below.

| | Cloudflare Mode | 100% Local Mode |
|---|---|---|
| **Best for** | Cloud + local agents (web/mobile apps + coding tools) | Offline / local-only (or private Tailscale devices) |
| **Account needed** | Cloudflare account (free tier for light use) + a domain you own on Cloudflare | None |
| **Models & vectors** | Workers AI + Vectorize | OpenAI-compatible local server + SQLite |
| **Auth** | Cloudflare Access + OAuth 2.1 | Local OAuth 2.1 (or optional `LOCAL_MCP_NO_AUTH=1` for local dev) |

---

### Option A: Cloudflare (recommended for cloud + local agents)

**Prerequisites:** Node.js 24+ (for tests/scripts; 20+ for deploy), Git, npm, `bash`/`curl` (for `doctor.sh`), a Cloudflare account, and a domain you own on Cloudflare.

#### 1. Clone, create resources, and deploy

```bash
git clone https://github.com/nmorton13/frank.git
cd frank
npm install
npx wrangler login

# Create the Vectorize index (matches index_name in wrangler.jsonc)
npx wrangler vectorize create frank-memory-index --dimensions=768 --metric=cosine

# Create the OAuth KV namespace and paste its printed id into wrangler.jsonc
npx wrangler kv namespace create OAUTH_KV

# Deploy to your custom domain (or attach one later under Worker → Settings → Domains & Routes)
npx wrangler deploy --domain memory.example.com
```

#### 2. Set up sign-in (Cloudflare Access)

The dashboard (`/`), JSON API (`/api/*`), and OAuth approval page sit behind Cloudflare Access. The Worker verifies the Access JWT itself and refuses unauthenticated requests.

1. In Cloudflare Zero Trust → **Access → Applications → Add → Self-hosted**, name it `frank-memory`, set your custom domain with no path, and add an **Allow** policy for your email.
2. Add a second self-hosted application with a **Bypass → Everyone** policy for the agent/public paths (add one public hostname per path on the same app): `mcp`, `token`, `register`, `.well-known`, `health`, and `connect`. (`/mcp` stays protected by OAuth in the Worker; the others hold no vault content.)
3. Copy the first app's **Application Audience (AUD) tag** and your team domain (`https://<team>.cloudflareaccess.com`).
4. *(Optional, for scripts)* Under **Access → Service credentials**, create a service token, add a **Service Auth** policy on the first app, and save its Client ID for `ACCESS_SERVICE_TOKENS`.

#### 3. Set Worker secrets

```bash
npx wrangler secret put PUBLIC_URL
npx wrangler secret put ACCESS_TEAM_DOMAIN
npx wrangler secret put ACCESS_AUD
npx wrangler secret put ACCESS_ALLOWED_EMAILS
# Optional:
npx wrangler secret put OWNER_NAME
npx wrangler secret put ACCESS_SERVICE_TOKENS
npx wrangler secret put SKILL_URL_ALLOWED_HOSTS
```

<details>
<summary>All Worker secrets reference</summary>

| Secret | Required | Description |
|---|---|---|
| `PUBLIC_URL` | Recommended | Canonical origin, e.g. `https://memory.example.com`. OAuth issuer, MCP resource ID, and the only host `/mcp` accepts. |
| `ACCESS_TEAM_DOMAIN` | Required | Your Cloudflare Access team domain, e.g. `https://<team>.cloudflareaccess.com`. |
| `ACCESS_AUD` | Required | Application Audience (AUD) tag from your first Access application. |
| `ACCESS_ALLOWED_EMAILS` | Required | Email address (or comma-separated list) allowed to open the dashboard and approve agents. |
| `OWNER_NAME` | Optional | Name shown to agents, on the approval page, and on the **public** `/connect` and OAuth resource metadata endpoints (defaults to `"the vault owner"`). Use a first name, nickname, or leave unset if you don't want your full name publicly discoverable. |
| `ACCESS_SERVICE_TOKENS` | Optional | Comma-separated Access service token Client IDs allowed on `/api/*` for scripts (`backup.sh`, `fm.mjs`, `doctor.sh`). Cannot approve agents or open the dashboard. |
| `SKILL_URL_ALLOWED_HOSTS` | Optional | Comma-separated HTTPS hostnames allowed for dashboard skill URL imports and redirect hops (e.g. `github.com,raw.githubusercontent.com`). |
| `MCP_ALLOWED_HOSTNAMES` | Optional | Extra hostnames for `/mcp` (comma-separated). |

</details>

#### 4. Verify your deployment

```bash
FM_URL=https://memory.example.com scripts/doctor.sh

# If you created an optional Access service token, pass it to also verify /api/health:
FM_URL=https://memory.example.com \
  CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... \
  scripts/doctor.sh
```

`wrangler.jsonc` disables `workers.dev` and preview URLs by default so all traffic goes through your Access-protected custom domain.

---

### Option B: 100% Local Mode (no Cloudflare account)

**Prerequisites:** Node.js 24+, Git, npm, and a running OpenAI-compatible local model server (e.g. Ollama, LM Studio, `llama-server`, or vLLM).

```bash
git clone https://github.com/nmorton13/frank.git
cd frank
npm install
cp .dev.vars.example .dev.vars

# Example with Ollama (make sure Ollama is running first)
ollama pull qwen3-embedding:0.6b
ollama pull qwen3:8b
```

Edit `.dev.vars` to point at your local server:

```env
DEV_OWNER_EMAIL=you@example.com
VECTOR_BACKEND=sqlite
AI_BASE_URL=http://127.0.0.1:11434/v1
EMBED_MODEL=qwen3-embedding:0.6b
CHAT_MODEL=qwen3:8b
# Optional: disable thinking tokens on reasoning models for short classification calls
AI_REASONING_EFFORT=none
# Optional: skip OAuth on localhost/DEV_ALLOWED_HOSTS (omit to use local OAuth 2.1, recommended)
# ALLOW_DEV_AUTH=1
# LOCAL_MCP_NO_AUTH=1
```

Start Frank on `http://localhost:8787` (choose one state location—switching later starts an empty vault):

```bash
# Recommended for daily use: store SQLite/KV state outside the repo
FRANK_STATE_DIR="$HOME/.frank/state" npm run dev:local
```

Or run with ephemeral repo-local state (`.wrangler/state-local`) for a quick test:

```bash
npm run dev:local
```

<details>
<summary>Advanced local options (per-role endpoints, fast local reranker, Tailscale Serve)</summary>

- **Mix & match servers & tuning:** Override `EMBED_BASE_URL`, `CHAT_BASE_URL`, `QUALITY_BASE_URL`, `MERGE_BASE_URL`, or `JUDGE_BASE_URL` (and matching `*_MODEL` vars) independently, or set `AI_API_KEY`, `AI_TIMEOUT_MS`, `AI_REASONING_EFFORT`, and `MIN_SEMANTIC_SIM`. See [.dev.vars.example](.dev.vars.example).
- **Fast local reranker:** Run `bge-reranker-v2-m3` with `llama-server --reranking` (~500 ms recall on Apple Silicon for small/medium vaults; varies with hardware and vault size) and set `JUDGE_BACKEND=reranker`, `JUDGE_BASE_URL=http://127.0.0.1:8081/v1`, `JUDGE_MODEL=bge-reranker-v2-m3`. (Or use `JUDGE_BACKEND=llm`, or `off` for non-judged 4-arm weighted fusion across semantic, BM25, bi-temporal dates, and entity tags.)
- **Private Tailscale access (`tailscale serve`):** To reach local Frank over HTTPS from your phone or other Tailscale devices with local OAuth 2.1, set `ALLOW_DEV_AUTH=1`, `DEV_ALLOWED_HOSTS`, `MCP_ALLOWED_HOSTNAMES`, and `PUBLIC_URL` in `.dev.vars` to your `.ts.net` hostname and run `tailscale serve --bg http://127.0.0.1:8787`.
  - **Security warning:** `DEV_OWNER_EMAIL` grants full owner dashboard/API access without a separate login on loopback **and** on every host in `DEV_ALLOWED_HOSTS`, and `LOCAL_MCP_NO_AUTH=1` disables OAuth on **all** allowed dev hosts—not just localhost. Keep `LOCAL_MCP_NO_AUTH` unset when using Tailscale Serve, and never put a publicly reachable hostname in `DEV_ALLOWED_HOSTS`.
- **Standard Wrangler dev (against Cloudflare config):** Run `npm run dev` with `DEV_OWNER_EMAIL` in `.dev.vars`. Dev auth is disabled unconditionally whenever Cloudflare Access is configured, `DEV_ALLOWED_HOSTS` and `LOCAL_MCP_NO_AUTH` require `ALLOW_DEV_AUTH=1`, and dev auth is also ignored whenever `PUBLIC_URL` names a hostname outside loopback and `DEV_ALLOWED_HOSTS`.

</details>

---

## Connecting Your Agents

Hand any agent your `/connect` URL and tell it to follow the instructions there. It's a public markdown setup guide covering MCP installation, standing instructions, and importing that agent's saved memories—with no vault content exposed.

| Surface | Cloudflare Mode | 100% Local Mode |
|---|---|---|
| **Dashboard** | `https://memory.example.com/` | `http://localhost:8787/` |
| **Agent setup guide** | `https://memory.example.com/connect` | `http://localhost:8787/connect` |
| **MCP endpoint** | `https://memory.example.com/mcp` | `http://localhost:8787/mcp` |

- **Transport & auth:** Streamable HTTP with OAuth 2.1 + PKCE (auto-discovered via `/.well-known/oauth-protected-resource/mcp`; leave client ID/secret blank). For stdio-only clients, use `npx mcp-remote <your-mcp-url>` (set a distinct `MCP_REMOTE_CONFIG_DIR` per client and a Display name on approval so multiple stdio agents don't share one `MCP CLI Proxy` grant).
- **Local mode note:** Cloud web/mobile agents cannot reach `localhost`—use Cloudflare mode or Tailscale Serve if you need cloud clients. `/connect` also describes the default OAuth flow even if you opt into `LOCAL_MCP_NO_AUTH=1`.
- **Timezone for relative dates:** Set your IANA timezone (e.g. `America/Chicago`) under **Settings & Guide** so natural-language queries like *"yesterday"* or *"last month"* anchor to your local calendar.

**Example — date-aware recall:** Ask any connected agent *"What did we decide about database backups last October?"*, or query with explicit `YYYY-MM-DD` date bounds from the CLI:

```bash
FM_URL=https://memory.example.com \
  node scripts/fm.mjs recall "database backups" \
  --after 2026-10-01 \
  --before 2026-10-31 \
  --json
```

<details>
<summary>Seeding your vault (via agent, dashboard paste, or CLI script)</summary>

The easiest way to seed Frank is to ask a connected agent to import its saved memories with `bulk_remember` (with your OK first), or paste markdown/plain text into the dashboard's **Import & Backup** tab (this works in both Cloudflare and local mode).

With Cloudflare mode and an optional Access service token from Option A (requires `python3`), you can also import a local file:

```bash
PAYLOAD=$(python3 -c '
import json, sys
print(json.dumps({"text": open(sys.argv[1]).read(), "source": "chatgpt-export"}))
' memories.md)

printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' \
  "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" |
  curl -X POST "https://memory.example.com/api/bulk" \
    -H @- -H 'content-type: application/json' --data "$PAYLOAD"
```

Accepts markdown/plain text in `text` (split on `---`, blank lines, or bullets) or `items` (`{content, type?, source?, source_date?}`). Duplicates never create extra memories; in `auto` mode, eligible exact/near-duplicates corroborate existing active memories (reversible on batch undo).

</details>

---

## Backups & Scripts

- **One-click backup & restore:** Download a complete JSON backup (`GET /api/backup`, or `?embeddings=0` for a smaller file) from the **Import & Backup** tab. Modern backups include memories, history, event dates, corroboration evidence, areas, skills, retained session dumps, and settings (treat backup files as sensitive; OAuth grants, per-instance grant policies, and temporary Agent Relay handoffs are not exported, and existing handoffs are cleared on restore). Restoring (`POST /api/restore`) refuses to overwrite a non-empty vault unless you pass `?replace=1`—always download a backup of an occupied vault first. Cross-mode restores between Cloudflare and local mode automatically re-embed if your embedding model changed.
- **Automated off-Cloudflare backups:** Pair `scripts/backup.sh` (using an Access service token) with `scripts/prune-backups.sh ~/backups 30` in `cron` or `launchd`.

<details>
<summary>All npm scripts &amp; helper scripts</summary>

Shell scripts (`backup.sh`, `prune-backups.sh`, `claude-session-hook.sh`) also use `python3` (and `curl` for `backup.sh`/`doctor.sh`).

- `npm run dev` / `npm run dev:local` / `npm run deploy` / `npm run deploy:dry` — Wrangler dev, 100% local mode (`wrangler.local-only.jsonc`), and Cloudflare Workers deploy
- `npm run typecheck` / `npm test` / `npm run test:stress` / `npm run doctor` — typecheck, unit/integration suite, ~840-memory stress test, and local/live doctor checks
- `scripts/fm.mjs` — zero-dep `--json` CLI for `recall <query> [--type] [--area] [--limit] [--after YYYY-MM-DD] [--before YYYY-MM-DD]`, `remember <content> [--type] [--source] [--source-date]`, `session -`, and `doctor` (uses `FM_URL` + Cloudflare Access service token; in local mode without a service token, `GET` commands work while `POST` writes are rejected by same-origin CSRF checks)
- `scripts/claude-session-hook.sh` — optional async, fail-open Claude Code `SessionEnd` hook that sends stripped recent user/assistant turns to `fm session -` for background digestion (raw session dumps expire after 60 days by default rather than being saved as memories)
- `scripts/backup.sh` — download and validate a full backup (`FM_INCLUDE_EMBEDDINGS=0` omits embeddings)
- `scripts/prune-backups.sh` — delete `frank-memory-backup-*.json{,.gz,.enc}` files past a retention window (default 30 days, minimum 1)
- `scripts/doctor.sh` — run local config/typecheck checks and, when `FM_URL` is set, live deployment diagnostics

</details>

---

## Architecture & Credits

For deep internals—models, 4-arm recall scoring, relevance judging, corroboration ledger, local backends, areas, thresholds, background jobs, and the full HTTP API—see [ARCHITECTURE.md](ARCHITECTURE.md).

Originally inspired by [Notion's agent memory setup](https://developers.notion.com/prompts/setup). Licensed under [MIT](LICENSE).
