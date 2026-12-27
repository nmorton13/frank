# Frank (File Repository for Archival Network Knowledge)

**Shared memory and skills for all your AI agents.**

Connect any AI agent over MCP so they all share the same memories, context, and reusable skills.

Run it **in your own Cloudflare account** (fits in the free tier) or **100% locally** on your machine with Ollama, LM Studio, or `llama-server`.

[Quick Start](#quick-start) · [How It Works](#how-it-works) · [Privacy & Permissions](#privacy--permissions) · [Skills](#skills) · [Architecture](ARCHITECTURE.md)

---

![Frank dashboard — Inbox showing pending memory and skill approvals](assets/dashboard-inbox.png)

<details>
<summary>More screenshots: Memories &amp; Skills tabs</summary>

![Frank dashboard — Memories tab with hybrid search, areas, and tags](assets/dashboard-memories.png)

![Frank dashboard — Skills tab with reusable SKILL.md playbooks](assets/dashboard-skills.png)

</details>

---

## Why Frank?

Every AI app keeps its own siloed memory. Your coding agent knows your repos, your chat app knows your writing style, and your local agent knows your daily workflows—none of them share notes.

Frank sits in the middle as a single MCP server you own:

- **Shared memory across every agent:** Recall and save durable facts, preferences, decisions, and project state from any MCP-compatible client.
- **One home for your skills:** Curate `SKILL.md` playbooks once and share them across every agent via **Skills over MCP** (`skill://`), MCP Prompts, and `get_skill`.
- **Private areas & per-app permissions:** Mark sensitive areas (like `health`) as **Private** so they stay invisible to cloud apps and only open up to the specific agents you choose.
- **Automatic organization:** 4-arm retrieval (semantic + keyword + bi-temporal event dates + IDF-weighted entity tags) with relevance judging, optional `after`/`before` date filters, corroboration tracking across agents/sessions/imports, automatic area grouping, living area summaries, and safe repeat merging.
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
             │  • Per-App Permissions    │
             │  • Web Dashboard          │
             └─────────────┬─────────────┘
                           │
        ┌──────────────────┴──────────────────┐
        ▼                                     ▼
  Cloudflare Mode                        Local Mode
  Workers + Durable Object               SQLite vectors + Ollama /
  Vectorize + Workers AI                 LM Studio / llama-server
```

- **Cloudflare mode** is best if you use web or mobile AI apps alongside local tools. Personal use fits within Cloudflare's free tiers (Workers, Durable Objects, Vectorize, Workers AI, KV, and Access).
- **100% local mode** needs no Cloudflare account. It runs offline on your machine (or privately across your devices over Tailscale Serve) using any OpenAI-compatible local model server.

---

## Privacy & Permissions

Frank is built around **your vault, your rules**:

- **Zero shared passwords:** The dashboard sits behind Cloudflare Access (or `DEV_OWNER_EMAIL` on localhost). Each connected agent gets its own OAuth 2.1 + PKCE grant that you can rename or revoke in one click.
- **Private areas (default-deny):** Mark any area (such as `health`) as **Private** in the **Areas** tab. Private areas are hidden from *all* connected apps by default—including new apps you connect later—and never receive background auto-labeled memories. Enable a private area only for the specific app(s) you trust under **Settings → Connected apps → Permissions**.
- **Per-app access levels:** Set each app on approval (or anytime later) to:
  - **Default** — follows your vault's `review` or `auto` approval mode.
  - **Propose only** — every `remember` call lands in your **Inbox** for review (even in `auto` mode), and direct-mutation tools (`forget`, `bulk_remember`, area edits) are disabled.
  - **Read only** — can recall memories and load skills, cannot write or propose anything.
- **Write guardrails:** Secret-looking content is rejected automatically, a write-time quality check turns away disposable work logs, and every change is logged in the Activity tab.

---

## Skills

Manage reusable `SKILL.md` playbooks in the **Skills** tab—paste markdown directly, import and one-click re-fetch from GitHub/HTTPS URLs, or review skills proposed by agents in your Inbox (skills never auto-activate).

Frank exposes enabled skills through three layers simultaneously so every client can find them:

1. **Skills over MCP (SEP-2640):** Advertises `io.modelcontextprotocol/skills` with `skill://<slug>/SKILL.md` resources, SHA-256 digests, `skills/list`, and `skills/get` for native auto-discovery.
2. **MCP Prompts:** Registers each enabled skill as a slash-command prompt for clients with prompt pickers.
3. **Operating Guide & `get_skill`:** Lists enabled skills at the top of `get_operating_guide` and loads full instructions on demand via `get_skill(slug)`.

You can also hide specific skills per connected app under **Settings → Connected apps → Permissions**.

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
| **Account needed** | Free Cloudflare account + domain on Cloudflare | None |
| **Models & vectors** | Workers AI + Vectorize | Ollama / LM Studio / `llama-server` + SQLite |
| **Auth** | Cloudflare Access + OAuth 2.1 | Local OAuth 2.1 (or `LOCAL_MCP_NO_AUTH=1` on localhost) |

---

### Option A: Cloudflare (recommended for cloud + local agents)

**Prerequisites:** Node.js, a Cloudflare account, and a domain on Cloudflare.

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
```

<details>
<summary>All Worker secrets reference</summary>

| Secret | Required | Description |
|---|---|---|
| `PUBLIC_URL` | Recommended | Canonical origin, e.g. `https://memory.example.com`. OAuth issuer, MCP resource ID, and the only host `/mcp` accepts. |
| `ACCESS_TEAM_DOMAIN` | Required | Your Cloudflare Access team domain, e.g. `https://<team>.cloudflareaccess.com`. |
| `ACCESS_AUD` | Required | Application Audience (AUD) tag from your first Access application. |
| `ACCESS_ALLOWED_EMAILS` | Required | Email address (or comma-separated list) allowed to open the dashboard and approve apps. |
| `OWNER_NAME` | Optional | Your name shown to agents and on the approval page (defaults to `"the vault owner"`). |
| `ACCESS_SERVICE_TOKENS` | Optional | Comma-separated Access service token Client IDs allowed on `/api/*` for scripts (`backup.sh`, `fm.mjs`, `doctor.sh`). Cannot approve apps or open the dashboard. |
| `MCP_ALLOWED_HOSTNAMES` | Optional | Extra hostnames for `/mcp` (comma-separated). |

</details>

#### 4. Verify your deployment

```bash
FM_URL=https://memory.example.com scripts/doctor.sh
```

`wrangler.jsonc` disables `workers.dev` and preview URLs by default so all traffic goes through your Access-protected custom domain.

---

### Option B: 100% Local Mode (no Cloudflare account)

**Prerequisites:** Node.js and any OpenAI-compatible local model server (Ollama, LM Studio, `llama-server`, vLLM).

```bash
git clone https://github.com/nmorton13/frank.git
cd frank
npm install
cp .dev.vars.example .dev.vars

# Example with Ollama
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
# Optional: bypass OAuth for localhost MCP clients (omit to use local OAuth 2.1, recommended)
# ALLOW_DEV_AUTH=1
# LOCAL_MCP_NO_AUTH=1
```

Start Frank on `http://localhost:8787`:

```bash
npm run dev:local

# Recommended for daily use: store SQLite/KV state outside the repo
FRANK_STATE_DIR="$HOME/.frank/state" npm run dev:local
```

<details>
<summary>Advanced local options (per-role endpoints, fast local reranker, Tailscale Serve)</summary>

- **Mix & match servers:** Override `EMBED_BASE_URL`, `CHAT_BASE_URL`, `QUALITY_BASE_URL`, `MERGE_BASE_URL`, or `JUDGE_BASE_URL` (and matching `*_MODEL` vars) independently. See [.dev.vars.example](.dev.vars.example).
- **Fast local reranker (~500 ms recall):** Run `bge-reranker-v2-m3` with `llama-server --reranking` and set `JUDGE_BACKEND=reranker`, `JUDGE_BASE_URL=http://127.0.0.1:8081/v1`, `JUDGE_MODEL=bge-reranker-v2-m3`. (Or use `JUDGE_BACKEND=llm`, or `off` for pure hybrid cosine + BM25.)
- **Private Tailscale access (`tailscale serve`):** To reach local Frank over HTTPS from your phone or other Tailscale devices (with full local OAuth 2.1), set `ALLOW_DEV_AUTH=1`, `DEV_ALLOWED_HOSTS`, `MCP_ALLOWED_HOSTNAMES`, and `PUBLIC_URL` in `.dev.vars` to your `.ts.net` hostname and run `tailscale serve --bg http://127.0.0.1:8787`.
- **Standard Wrangler dev (against Cloudflare config):** Run `npm run dev` with `DEV_OWNER_EMAIL` in `.dev.vars`. Dev auth is disabled whenever Cloudflare Access is configured, `DEV_ALLOWED_HOSTS` and `LOCAL_MCP_NO_AUTH` additionally require `ALLOW_DEV_AUTH=1`, and all dev auth is ignored when `PUBLIC_URL` names a public domain.

</details>

---

## Connecting Your Agents

Hand any agent your `/connect` URL (`https://memory.example.com/connect`) and tell it to follow the instructions there. It's a public markdown setup guide covering MCP installation, standing instructions, and importing that app's saved memories—with no vault content exposed.

- **MCP endpoint:** `https://memory.example.com/mcp` (Streamable HTTP; for stdio-only clients, use `npx mcp-remote https://memory.example.com/mcp`)
- **Auth:** OAuth 2.1 + PKCE (auto-discovered via `/.well-known/oauth-protected-resource/mcp`; leave client ID/secret blank).

<details>
<summary>Seeding your vault (via agent, dashboard paste, or CLI script)</summary>

The easiest way to seed Frank is to ask a connected agent to import its saved memories with `bulk_remember` (with your OK first), or paste markdown/plain text into the dashboard's **Import & Backup** tab.

You can also import a local file with an Access service token (requires `python3`):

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

Accepts markdown/plain text in `text` (split on `---`, blank lines, or bullets) or `items` (`{content, type?, source?, source_date?}`).

</details>

---

## Backups & Scripts

- **One-click backup & restore:** Download a complete JSON backup (`GET /api/backup`, or `?embeddings=0` for a smaller file) from the **Import & Backup** tab. Restoring (`POST /api/restore?replace=1`) works across Cloudflare and local mode and automatically re-embeds if your embedding model changed.
- **Automated off-Cloudflare backups:** Pair `scripts/backup.sh` (using an Access service token) with `scripts/prune-backups.sh ~/backups 30` in `cron` or `launchd`.

<details>
<summary>All npm scripts &amp; helper scripts</summary>

Shell scripts (`backup.sh`, `prune-backups.sh`, `claude-session-hook.sh`) also use `python3` (and `curl` for `backup.sh`/`doctor.sh`).

- `npm run dev` / `npm run dev:local` / `npm run deploy` / `npm run deploy:dry` — Wrangler dev, 100% local mode (`wrangler.local-only.jsonc`), and Cloudflare Workers deploy
- `npm run typecheck` / `npm test` / `npm run test:stress` / `npm run doctor` — typecheck, unit/integration suite, ~840-memory stress test, and local/live doctor checks
- `scripts/fm.mjs` — zero-dep `--json` CLI for `recall`, `remember`, `session -`, and `doctor` (uses `FM_URL` + Access service token)
- `scripts/claude-session-hook.sh` — optional async, fail-open Claude Code `SessionEnd` hook piping stripped transcripts to `fm session -`
- `scripts/backup.sh` — download and validate a full backup (`FM_INCLUDE_EMBEDDINGS=0` omits embeddings)
- `scripts/prune-backups.sh` — delete `frank-memory-backup-*.json{,.gz,.enc}` files past a retention window (default 30 days, minimum 1)
- `scripts/doctor.sh` — run local config/typecheck checks and, when `FM_URL` is set, live deployment diagnostics

</details>

---

## Architecture & Credits

For deep internals—models, recall scoring, Clef judging, local backends, areas, thresholds, background jobs, and the full HTTP API—see [ARCHITECTURE.md](ARCHITECTURE.md).

Originally inspired by [Notion's agent memory setup](https://developers.notion.com/prompts/setup). Licensed under [MIT](LICENSE).
