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

Verify t3-plan installation, symlinks, hooks, live provider registration, and the
kernel read-only sandbox (Layer 2) with a live end-to-end probe.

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

LAUNCHER="$REPO_DIR/scripts/plan-sandbox-exec.mjs"
SANDBOX_AVAILABLE=false

check_sandbox() {
  echo ""
  echo "== Kernel read-only sandbox (Layer 2) =="
  if ! command -v node >/dev/null 2>&1; then
    fail "Node.js is required for the sandbox launcher"
    return 0
  fi
  if [[ -f "$LAUNCHER" ]]; then
    pass "Sandbox launcher present: $LAUNCHER"
  else
    fail "Sandbox launcher missing: $LAUNCHER"
    return 0
  fi

  local probe_json
  probe_json="$(node "$LAUNCHER" --probe --json 2>/dev/null || true)"
  if [[ -z "$probe_json" ]]; then
    fail "Sandbox launcher --probe produced no output"
    return 0
  fi

  local summary
  summary="$(node -e '
    const r = JSON.parse(process.argv[1]);
    const lines = [];
    lines.push(`policy\tmode=${r.config.mode} backend=${r.config.backend} net=${r.config.network} pid=${r.config.pidNamespace}`);
    lines.push(`available\t${r.available}\t${r.backend}\t${r.config.mode}`);
    for (const a of r.attempts) lines.push(`attempt\t${a.backend}\t${a.ok ? "ok" : a.detail}`);
    lines.push(`landlock\t${r.platform}\t${r.landlock.abi ?? ""}\t${r.landlock.helper}`);
    lines.push(`sockets\t${r.maskedSockets.join(", ")}`);
    for (const w of r.warnings) lines.push(`warning\t${w}`);
    process.stdout.write(lines.join("\n"));
  ' "$probe_json")"

  local kind a b c d
  while IFS=$'\t' read -r kind a b c d; do
    case "$kind" in
      policy) pass "Sandbox policy: $a" ;;
      available)
        if [[ "$a" == "true" ]]; then
          SANDBOX_AVAILABLE=true
          pass "Kernel sandbox backend available: $b"
        elif [[ "$c" == "strict" ]]; then
          fail "No kernel sandbox backend available and T3_PLAN_SANDBOX=strict (Plan-mode shell commands will be refused)"
        elif [[ "$c" == "off" ]]; then
          warn "Kernel sandbox disabled (T3_PLAN_SANDBOX=off): only the static guard applies"
        else
          warn "No kernel sandbox backend available: Plan mode falls back to the static guard only"
        fi
        ;;
      attempt) echo "       - $a: $b" ;;
      landlock)
        if [[ "$a" == "linux" ]]; then
          if [[ -n "$b" ]]; then
            pass "Landlock fallback helper ready (kernel ABI $b): $c"
          else
            warn "Landlock fallback helper not built or unsupported (optional): $c"
          fi
        fi
        ;;
      sockets)
        if [[ -n "$a" ]]; then
          pass "Container daemon sockets masked inside the sandbox: $a"
        fi
        ;;
      warning) warn "Sandbox policy: $a" ;;
    esac
  done <<< "$summary"

  if ! $SANDBOX_AVAILABLE; then
    return 0
  fi

  # Live end-to-end probe. --mode strict guarantees a sandbox failure cannot
  # silently fall back to an unsandboxed run and pass.
  local tmp
  tmp="$(mktemp -d)"
  mkdir -p "$tmp/repo" "$tmp/plans"
  printf '#!/bin/sh\ntouch "$1"\n' > "$tmp/repo/write.sh"
  chmod +x "$tmp/repo/write.sh"
  local marker="t3-plan-doctor-$$"

  if (cd "$tmp/repo" && node "$LAUNCHER" --plan-dir "$tmp/plans" --shell /bin/sh --mode strict -c "./write.sh '$tmp/repo/escaped'") >/dev/null 2>&1; then
    fail "Live probe: an indirect write through a script was NOT blocked"
  elif [[ -e "$tmp/repo/escaped" ]]; then
    fail "Live probe: an indirect write reached the host filesystem"
  else
    pass "Live probe: indirect write through a script blocked by the kernel"
  fi

  if (cd "$tmp/repo" && node "$LAUNCHER" --plan-dir "$tmp/plans" --shell /bin/sh --mode strict -c "echo ok > '$tmp/plans/plan.md'") >/dev/null 2>&1 \
    && [[ "$(cat "$tmp/plans/plan.md" 2>/dev/null)" == "ok" ]]; then
    pass "Live probe: plan directory stays writable"
  else
    fail "Live probe: could not write inside the plan directory"
  fi

  if (cd "$tmp/repo" && node "$LAUNCHER" --plan-dir "$tmp/plans" --shell /bin/sh --mode strict -c "echo x > /tmp/$marker && test -f /tmp/$marker") >/dev/null 2>&1 \
    && [[ ! -e "/tmp/$marker" ]]; then
    pass "Live probe: sandbox /tmp is writable and ephemeral"
  else
    warn "Live probe: sandbox /tmp scratch space did not behave as ephemeral (Landlock/Seatbelt use a private TMPDIR instead)"
  fi

  rm -rf "$tmp"
}

check_sandbox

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
        pass "Claude settings.json contains UserPromptSubmit, PreToolUse, PermissionRequest, and SessionEnd hooks"
      else
        fail "Claude settings.json is missing one or more managed t3-plan hooks"
      fi
      if node -e 'const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(Array.isArray(s?.hooks?.SessionStart) && s.hooks.SessionStart.length > 0 ? 0 : 1)' "$SETTINGS_FILE" 2>/dev/null; then
        pass "Existing SessionStart hook preserved in settings.json"
      else
        warn "No SessionStart hook found in settings.json (normal if none was previously configured)"
      fi

      # Live hook check: an isolated session state proves the installed hook
      # wraps Plan-mode Bash commands in the sandbox launcher.
      DOCTOR_STATE="$(mktemp -d)"
      ENTER_JSON="$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"UserPromptSubmit",session_id:"t3-plan-doctor",prompt:"/plan",cwd:process.argv[1]}))' "$REPO_DIR")"
      PRE_JSON="$(node -e 'process.stdout.write(JSON.stringify({hook_event_name:"PreToolUse",session_id:"t3-plan-doctor",tool_name:"Bash",tool_input:{command:"make check"},cwd:process.argv[1]}))' "$REPO_DIR")"
      printf '%s' "$ENTER_JSON" | T3_PLAN_STATE_DIR="$DOCTOR_STATE" node "$HOOK_SCRIPT" >/dev/null 2>&1 || true
      PRE_OUT="$(printf '%s' "$PRE_JSON" | T3_PLAN_STATE_DIR="$DOCTOR_STATE" node "$HOOK_SCRIPT" 2>/dev/null || true)"
      rm -rf "$DOCTOR_STATE"
      if node -e '
        const out = JSON.parse(process.argv[1] || "{}");
        const h = out.hookSpecificOutput || {};
        const ok = h.permissionDecision === undefined && typeof h.updatedInput?.command === "string" && h.updatedInput.command.includes("plan-sandbox-exec.mjs");
        process.exit(ok ? 0 : 1);
      ' "$PRE_OUT" 2>/dev/null; then
        pass "Claude hook wraps Plan-mode Bash in the sandbox launcher (passthrough permissions)"
      elif [[ "$(printf '%s' "${T3_PLAN_SANDBOX:-auto}" | tr '[:upper:]' '[:lower:]')" == "off" ]]; then
        warn "Claude hook does not wrap Bash because T3_PLAN_SANDBOX=off"
      elif GATE_MSG="$(node --input-type=module -e '
          const { detectPermissionRules, describePermissionGate } = await import(process.argv[1]);
          const gate = detectPermissionRules({ projectDir: process.argv[2] });
          if (!gate.blocking) process.exit(1);
          process.stdout.write(describePermissionGate(gate));
        ' "$REPO_DIR/claude/hooks/permission-rules.mjs" "$REPO_DIR" 2>/dev/null)"; then
        warn "Claude hook leaves Bash unwrapped (static guard only) because permission rules exist that a rewritten command would no longer match: $GATE_MSG"
      else
        fail "Claude hook did not wrap a Plan-mode Bash command (output: ${PRE_OUT:-<empty>})"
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
    # The server may still be reloading right after install.sh: retry briefly.
    PLAN_LISTED=false
    QUERY_OK=false
    for attempt in 1 2 3 4 5; do
      if CMD_JSON="$(opencode api command.list 2>/dev/null)"; then
        QUERY_OK=true
        if node -e 'const j = JSON.parse(process.argv[1]); const list = j.data ?? j; process.exit(Array.isArray(list) && list.some((c) => c.name === "plan") ? 0 : 1)' "$CMD_JSON" 2>/dev/null; then
          PLAN_LISTED=true
          break
        fi
      fi
      [[ "$attempt" -lt 5 ]] && sleep 1
    done
    if $PLAN_LISTED; then
      pass "OpenCode server exposes /plan in command.list"
    elif $QUERY_OK; then
      fail "OpenCode server command.list does not include /plan"
    else
      fail "Could not query opencode api command.list"
    fi
  fi

  SHIM_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/t3-plan/opencode-shells"
  if mkdir -p "$SHIM_DIR" 2>/dev/null && [[ -w "$SHIM_DIR" ]]; then
    pass "OpenCode shell shim directory writable: $SHIM_DIR"
  else
    fail "OpenCode shell shim directory not writable: $SHIM_DIR"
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
