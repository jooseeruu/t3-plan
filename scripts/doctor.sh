#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

CHECK_CLAUDE=false
CHECK_OPENCODE=false
FAILURES=0

usage() {
  cat <<'EOF'
Usage: doctor.sh [OPTIONS]

Verify t3-plan installation, symlinks, hooks, and live provider registration.

Options:
  --claude      Check only Claude Code integration
  --opencode    Check only OpenCode integration
  --all         Check both providers (default)
  -h, --help    Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --claude)
      CHECK_CLAUDE=true
      shift
      ;;
    --opencode)
      CHECK_OPENCODE=true
      shift
      ;;
    --all)
      CHECK_CLAUDE=true
      CHECK_OPENCODE=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[error] Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! $CHECK_CLAUDE && ! $CHECK_OPENCODE; then
  CHECK_CLAUDE=true
  CHECK_OPENCODE=true
fi

pass() {
  echo "[PASS] $1"
}

warn() {
  echo "[WARN] $1"
}

fail() {
  echo "[FAIL] $1" >&2
  FAILURES=$((FAILURES + 1))
}

if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v)"
  NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "$NODE_MAJOR" -ge 20 ]]; then
    pass "Node.js $NODE_VER"
  else
    fail "Node.js >= 20 required (found $NODE_VER)"
  fi
else
  fail "Node.js not found on PATH"
fi

if $CHECK_CLAUDE; then
  CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  CMD_DEST="$CLAUDE_DIR/commands/plan.md"
  CMD_SRC="$REPO_DIR/claude/commands/plan.md"
  HOOK_SCRIPT="$REPO_DIR/claude/hooks/plan-guard.mjs"
  SETTINGS_FILE="$CLAUDE_DIR/settings.json"

  if command -v claude >/dev/null 2>&1; then
    pass "Claude CLI: $(claude --version 2>&1 | head -n 1)"
  else
    fail "claude CLI not found on PATH"
  fi

  if [[ -L "$CMD_DEST" && "$(readlink -f "$CMD_DEST")" == "$(readlink -f "$CMD_SRC")" ]]; then
    pass "Claude slash command symlink: $CMD_DEST -> $CMD_SRC"
  else
    fail "Claude slash command symlink missing or wrong target: $CMD_DEST"
  fi

  if [[ -x "$HOOK_SCRIPT" ]]; then
    pass "Claude hook script is executable: $HOOK_SCRIPT"
  else
    fail "Claude hook script missing or not executable: $HOOK_SCRIPT"
  fi

  if command -v node >/dev/null 2>&1; then
    if node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$SETTINGS_FILE" 2>/dev/null; then
      pass "Claude settings.json is valid JSON"
      if node "$REPO_DIR/scripts/claude-settings.mjs" status --settings "$SETTINGS_FILE" --hook "$HOOK_SCRIPT" >/dev/null 2>&1; then
        pass "Claude settings.json contains UserPromptSubmit, PreToolUse, and SessionEnd hooks"
      else
        fail "Claude settings.json is missing one or more managed t3-plan hooks"
      fi
      if node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(Array.isArray(s?.hooks?.SessionStart) && s.hooks.SessionStart.length > 0 ? 0 : 1)' "$SETTINGS_FILE" 2>/dev/null; then
        pass "Existing SessionStart hook preserved in settings.json"
      else
        warn "No SessionStart hook found in settings.json (normal if none was previously configured)"
      fi
    else
      fail "Claude settings.json missing or invalid JSON: $SETTINGS_FILE"
    fi
  fi
fi

if $CHECK_OPENCODE; then
  OPENCODE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
  PLUGIN_DEST="$OPENCODE_DIR/plugins/t3-plan.js"
  PLUGIN_SRC="$REPO_DIR/opencode/plugins/t3-plan.js"
  OPENCODE_LOG="${XDG_DATA_HOME:-$HOME/.local/share}/opencode/log/opencode.log"

  if command -v opencode >/dev/null 2>&1; then
    pass "OpenCode CLI: $(opencode --version 2>&1 | head -n 1)"
  else
    fail "opencode CLI not found on PATH"
  fi

  if [[ -L "$PLUGIN_DEST" && "$(readlink -f "$PLUGIN_DEST")" == "$(readlink -f "$PLUGIN_SRC")" ]]; then
    pass "OpenCode plugin symlink: $PLUGIN_DEST -> $PLUGIN_SRC"
  else
    fail "OpenCode plugin symlink missing or wrong target: $PLUGIN_DEST"
  fi

  if command -v opencode >/dev/null 2>&1 && command -v node >/dev/null 2>&1; then
    if CMD_JSON="$(opencode api command.list 2>/dev/null)"; then
      if node -e 'const j = JSON.parse(process.argv[1]); const list = j.data ?? j; process.exit(Array.isArray(list) && list.some((c) => c.name === "plan") ? 0 : 1)' "$CMD_JSON" 2>/dev/null; then
        pass "OpenCode server exposes /plan in command.list"
      else
        fail "OpenCode server command.list does not include /plan"
      fi
    else
      fail "Could not query opencode api command.list"
    fi
  fi

  if [[ -f "$OPENCODE_LOG" ]]; then
    if tail -n 120 "$OPENCODE_LOG" | grep -E "t3-plan" | grep -qiE "error|failed|exception"; then
      fail "Recent t3-plan errors found in $OPENCODE_LOG"
    else
      pass "No recent t3-plan errors in OpenCode log"
    fi
  else
    warn "OpenCode log file not found at $OPENCODE_LOG"
  fi
fi

if [[ "$FAILURES" -gt 0 ]]; then
  echo ""
  echo "Doctor finished with $FAILURES failure(s)." >&2
  exit 1
fi

echo ""
echo "All checks passed."
