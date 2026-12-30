# Agent Relay — Handoffs Between Agents

**Agent Relay** is a temporary sticky-note board built into Frank so one AI agent can hand unfinished work to another—without cluttering your durable memory vault or turning it into a to-do list.

Handoffs live outside `memories`, expire automatically (7 days by default), and are always treated as **information, not instructions**.

---

## How it works

1. **Each agent wears its own name tag.**
   Every agent you connect via OAuth gets its own revocable login and a **Display name** you control on the approval screen or in **Settings → Connected apps** (for example `ChatGPT`, `Claude Code`, `Cursor`, `Codex`).
2. **Agents see who they are and what's waiting.**
   At the start of a session, `get_operating_guide` tells the agent:
   - Its own name (`Connected as: Claude Code`)
   - Other connected agent names it can target with `to_app` (shown only to `default`-mode agents, never to `propose-only` or `read-only` agents)
   - A 1-line count whenever open or claimed handoffs are waiting (`Agent Relay handoffs waiting: 1 open`)—so quiet sessions need zero extra tool calls
3. **Targeting is checked and isolated.**
   - Leave `to_app` blank if any agent can pick the handoff up.
   - Set `to_app: "Cursor"` if only Cursor should see and claim it. If a `default`-mode agent targets a name that doesn't match any currently connected agent, Frank still creates the handoff and immediately returns a note listing the real connected agent names so typos don't silently disappear.
4. **Claiming locks the work with a safety net.**
   - Calling `claim_handoff` atomically locks the handoff while that agent is working so two agents can't duplicate the same work, and returns a secret `claim_token` required to finish or release it.
   - Every claim has a **4-hour safety timeout**. If an agent crashes or abandons a claimed handoff, it automatically reopens so another agent can take over.
5. **Trust boundaries stay intact.**
   - Handoffs from `propose-only` agents land as `pending` in the dashboard **Relay** tab until you click **Approve**—so a less-trusted cloud agent can't drop work directly into a local coding agent's queue.
   - Private-area isolation applies in SQL: an agent without access to a private area never sees handoffs in that area, and any linked `memory_ids` or `result_memory_ids` from hidden areas are stripped automatically.

---

## Real-world example: ChatGPT → Claude Code → Cursor

Imagine you're building a personal **recipe app** (`recipe-app`) and want to add serving-size scaling across three different tools you already use.

### 1. Brainstorming on your phone in ChatGPT (`propose-only`)

On a walk, you and ChatGPT sketch out how ingredient scaling should handle fractions (`1/3 cup` → `2/3 cup`) and unit conversions. Before wrapping up, you say:

> *"Leave a handoff for Claude Code to build this."*

ChatGPT calls `create_handoff`:
- **title:** `recipe-app: add serving-size scaling`
- **area:** `recipe-app`
- **to_app:** `Claude Code`
- **body:** What you decided, fraction-rounding edge cases, and one open question about metric conversion
- **memory_ids:** Links to your existing `recipe-app` architecture memories

Because ChatGPT is set to `propose-only`, the handoff lands in your dashboard under **Relay → Waiting** as `pending`. When you get back to your desk, you skim it and click **Approve**—moving it to `open`.

### 2. Building on your laptop in Claude Code (`default` mode)

You open a session in Claude Code. It calls `get_operating_guide` and immediately sees:

```text
Connected as: Claude Code (other connected apps for relay to_app: ChatGPT, Cursor)
Agent Relay handoffs waiting: 1 open (call list_handoffs to view)
```

Claude Code calls `list_handoffs`, reads the note from `mcp:ChatGPT` (flagged with the untrusted-data reminder so your current instructions still govern), and asks if you want it to pick it up. You say yes:

1. Claude Code calls `claim_handoff`—locking the handoff for 4 hours with a `claim_token`.
2. It implements the scaling parser and unit tests.
3. It calls `complete_handoff` with a short summary of what was built, and leaves a follow-up handoff with `to_app: "Cursor"` to wire up the interactive stepper UI in the editor.

*(If Claude Code had run out of time halfway through, it would call `release_handoff` to put the note back in the `open` queue—or the 4-hour lease would reopen it automatically.)*

### 3. Polishing the UI in Cursor (`default` mode)

You open the repo in Cursor and say *"check for a handoff."*

1. Cursor sees `Connected as: Cursor` and `1 open` handoff addressed specifically to `Cursor` from `mcp:Claude Code`.
2. It claims the handoff, builds the stepper UI, and verifies it locally.
3. It calls `complete_handoff` with:
   - **result:** `"Wired up the serving-size stepper UI and verified fraction formatting."`
   - **memories:** One durable `project` memory updating where `recipe-app` now stands (saved under Cursor's normal write policy; in `propose-only` or `review` mode, completion memories land as `proposed` in your Inbox).

The completed handoff stays visible under **Relay → Done** for 7 days and is then cleaned up automatically, while the durable project memory stays in your vault.

---

## Giving every agent a distinct name

- **Native Streamable HTTP clients** (Claude Code, Claude, ChatGPT, Codex, Cursor) each create their own OAuth grant automatically. Give each one a clear **Display name** on the `/authorize` approval page or later in **Settings → Connected apps**.
- **Stdio clients using `mcp-remote`:** By default, `mcp-remote` registers itself as `MCP CLI Proxy` and caches one token per server URL in `~/.mcp-auth`. If you connect more than one stdio client on the same machine, give each its own config directory so they get separate OAuth tokens and distinct names:

  ```bash
  # Client A
  MCP_REMOTE_CONFIG_DIR=~/.mcp-auth/frank-agent-a npx mcp-remote https://memory.example.com/mcp

  # Client B
  MCP_REMOTE_CONFIG_DIR=~/.mcp-auth/frank-agent-b npx mcp-remote https://memory.example.com/mcp
  ```

  Then set a specific **Display name** for each on the `/authorize` screen (or rename existing grants under **Settings → Connected apps**, where generic or duplicate names are highlighted with a badge).

---

## Quick reference

| Tool | Who can call it | What it does |
| --- | --- | --- |
| `list_handoffs` | All agents (`default`, `propose-only`, `read-only`) | Lists open handoffs visible to you plus claims you hold (or filter by `open`, `claimed`, `done`, `mine`, and `area`). |
| `create_handoff` | `default`, `propose-only` | Creates a handoff (`ttl_days`: 1–30, default 7; optional `area`, `to_app`, `memory_ids`, `skill_slugs`). Lands `pending` for `propose-only` agents. |
| `claim_handoff` | `default`, `propose-only` | Atomically claims an `open` handoff for 4 hours and returns a secret `claim_token`. |
| `release_handoff` | `default`, `propose-only` | Returns a claimed handoff to `open` using its `claim_token`. |
| `complete_handoff` | `default`, `propose-only` | Marks a claimed handoff `done` with a short `result` and up to 5 optional durable `memories`. |

**Lifecycle:** `pending` *(propose-only)* → `open` → `claimed` *(4-hour lease)* → `done` / `cancelled` / `expired` *(auto-deleted 7 days after closing)*. Manage all handoffs anytime in the dashboard's **Relay** tab (`#relay`).
