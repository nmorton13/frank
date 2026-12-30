#!/usr/bin/env bash
# Session-start hook: print open/claimed Agent Relay handoffs for the next agent.
#
# Claude Code SessionStart expects JSON on stdout:
#   { "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": "..." } }
# Codex and Cursor consume plain stdout. This script detects Claude Code from the
# SessionStart JSON on stdin and otherwise prints plain text.
#
# Fail-open: missing FM_URL, missing CLI, unreachable vault, or empty handoff
# list → exit 0 with no output so session start is never blocked.
#
# Install (Claude Code settings.json hooks.SessionStart):
#   { "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "/path/to/frank/scripts/session-start-hook.sh" }] }] } }
#
# Requires: FM_URL, and for Cloudflare mode CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET.
# `fm` uses the owner Access service token, so hook output includes private-area
# handoffs on the owner's machine.
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FM="${ROOT}/scripts/fm.mjs"
AGENT="${FM_AGENT:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --agent)
      AGENT="${2:-}"
      shift 2 || exit 0
      ;;
    *)
      shift
      ;;
  esac
done

# Fail-open: missing env or tools → exit 0 quietly.
if [[ -z "${FM_URL:-}" ]]; then
  exit 0
fi
if [[ ! -f "$FM" ]]; then
  exit 0
fi
if ! command -v node >/dev/null 2>&1; then
  exit 0
fi

PAYLOAD=""
if [[ ! -t 0 ]]; then
  PAYLOAD=$(cat || true)
fi
CLAUDE=0
if [[ -n "$PAYLOAD" ]]; then
  CLAUDE=$(PAYLOAD="$PAYLOAD" python3 - <<'PY' 2>/dev/null || echo 0
import json, os
try:
    d = json.loads(os.environ.get("PAYLOAD") or "")
except Exception:
    d = None
print(1 if isinstance(d, dict) and d.get("hook_event_name") == "SessionStart" else 0)
PY
)
fi

HOOK_ARGS=(handoffs --hook)
if [[ -n "$AGENT" ]]; then
  HOOK_ARGS+=(--agent "$AGENT")
fi

TEXT=$(node "$FM" "${HOOK_ARGS[@]}" 2>/dev/null || true)
if [[ -z "${TEXT}" ]]; then
  exit 0
fi

if [[ "$CLAUDE" == "1" ]]; then
  TEXT="$TEXT" python3 - <<'PY' 2>/dev/null || exit 0
import json, os
text = os.environ.get("TEXT") or ""
print(json.dumps({
    "hookSpecificOutput": {
        "hookEventName": "SessionStart",
        "additionalContext": text,
    }
}))
PY
  exit 0
fi

printf '%s\n' "$TEXT"
exit 0
