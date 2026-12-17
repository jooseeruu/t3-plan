#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_REAL="$(readlink -f "$REPO_DIR")"

UNINSTALL_CLAUDE=false
UNINSTALL_OPENCODE=false
DRY_RUN=false
PURGE_CACHE=false

usage() {
  cat <<'EOF'
Usage: uninstall.sh [OPTIONS]

Remove t3-plan symlinks and managed Claude hooks cleanly.

Options:
  --claude        Uninstall only Claude Code integration
  --opencode      Uninstall only OpenCode integration
  --all           Uninstall both providers (default)
  --dry-run       Print planned actions without making changes
  --purge-cache   Also remove the t3-plan cache (Claude session state, compiled
                  Landlock helper, OpenCode shell shims)
  -h, --help      Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --claude)
      UNINSTALL_CLAUDE=true
      shift
      ;;
    --opencode)
      UNINSTALL_OPENCODE=true
      shift
      ;;
    --all)
      UNINSTALL_CLAUDE=true
      UNINSTALL_OPENCODE=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --purge-cache)
      PURGE_CACHE=true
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

if ! $UNINSTALL_CLAUDE && ! $UNINSTALL_OPENCODE; then
  UNINSTALL_CLAUDE=true
  UNINSTALL_OPENCODE=true
fi

unlink_repo_symlink() {
  local dest="$1"
  if [[ ! -L "$dest" ]]; then
    if [[ -e "$dest" ]]; then
      echo "[warn] Leaving non-symlink file untouched: $dest"
    else
      echo "[ok] Already absent: $dest"
    fi
    return 0
  fi

  local target_raw target_real
  target_raw="$(readlink "$dest")"
  target_real="$(readlink -f "$dest" || true)"

  if [[ "$target_real" == "$REPO_REAL/"* || "$target_raw" == "$REPO_DIR/"* ]]; then
    if $DRY_RUN; then
      echo "[dry-run] Would remove symlink $dest"
    else
      rm "$dest"
      echo "[ok] Removed symlink $dest"
    fi
  else
    echo "[warn] Leaving symlink pointing outside t3-plan untouched: $dest -> $target_raw"
  fi
}

if $UNINSTALL_CLAUDE; then
  CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  HOOK_SCRIPT="$REPO_DIR/claude/hooks/plan-guard.mjs"
  CMD_DEST="$CLAUDE_DIR/commands/plan.md"
  SETTINGS_FILE="$CLAUDE_DIR/settings.json"

  unlink_repo_symlink "$CMD_DEST"

  if command -v node >/dev/null 2>&1; then
    if $DRY_RUN; then
      node "$REPO_DIR/scripts/claude-settings.mjs" uninstall \
        --settings "$SETTINGS_FILE" \
        --hook "$HOOK_SCRIPT" \
        --dry-run
    else
      node "$REPO_DIR/scripts/claude-settings.mjs" uninstall \
        --settings "$SETTINGS_FILE" \
        --hook "$HOOK_SCRIPT"
    fi
  else
    echo "[warn] Node.js not found; cannot clean hooks in $SETTINGS_FILE automatically" >&2
  fi
fi

if $UNINSTALL_OPENCODE; then
  OPENCODE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
  PLUGIN_DEST="$OPENCODE_DIR/plugins/t3-plan.js"

  unlink_repo_symlink "$PLUGIN_DEST"

  if ! $DRY_RUN && command -v opencode >/dev/null 2>&1; then
    if opencode reload >/dev/null 2>&1; then
      echo "[ok] Reloaded OpenCode configuration"
    else
      echo "[warn] Could not reload running OpenCode service"
    fi
  elif $DRY_RUN; then
    echo "[dry-run] Would reload OpenCode configuration if opencode is installed"
  fi
fi

purge_dir() {
  local dir="$1"
  local real home_real
  real="$(readlink -f "$dir" 2>/dev/null || printf '%s' "$dir")"
  home_real="$(readlink -f "$HOME" 2>/dev/null || printf '%s' "$HOME")"
  case "$real" in
    ""|/|/home|/root|/tmp|/usr|/etc|/var|/opt|"$HOME"|"$home_real"|"$HOME/.cache"|"$home_real/.cache")
      echo "[warn] Refusing to purge unsafe path: $dir" >&2
      return 0
      ;;
  esac
  if [[ -d "$dir" ]]; then
    if $DRY_RUN; then
      echo "[dry-run] Would remove directory $dir"
    else
      rm -rf "$dir"
      echo "[ok] Removed directory $dir"
    fi
  else
    echo "[ok] Already absent: $dir"
  fi
}

if $PURGE_CACHE; then
  # Claude session locks, compiled Landlock helper (bin/), OpenCode shims (opencode-shells/).
  purge_dir "${XDG_CACHE_HOME:-$HOME/.cache}/t3-plan"
  if [[ -n "${T3_PLAN_STATE_DIR:-}" ]]; then
    purge_dir "$T3_PLAN_STATE_DIR"
  fi
  if [[ -n "${T3_PLAN_LANDLOCK_BIN:-}" && -f "$T3_PLAN_LANDLOCK_BIN" && "$(basename "$T3_PLAN_LANDLOCK_BIN")" == "t3-plan-landlock" ]]; then
    if $DRY_RUN; then
      echo "[dry-run] Would remove Landlock helper $T3_PLAN_LANDLOCK_BIN"
    else
      rm -f "$T3_PLAN_LANDLOCK_BIN"
      echo "[ok] Removed Landlock helper $T3_PLAN_LANDLOCK_BIN"
    fi
  fi
fi
