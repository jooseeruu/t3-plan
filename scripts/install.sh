#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

INSTALL_CLAUDE=false
INSTALL_OPENCODE=false
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: install.sh [OPTIONS]

Install t3-plan symlinks and hooks without modifying T3 Code, Claude, or OpenCode binaries.
Also prepares the kernel read-only sandbox used in Plan mode (bubblewrap, plus an
optional Landlock helper compiled into ~/.cache/t3-plan/bin when a C compiler exists).

Options:
  --claude      Install only the Claude Code command and hook
  --opencode    Install only the OpenCode V2 server plugin
  --all         Install both providers (default)
  --dry-run     Print planned actions without making changes
  -h, --help    Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --claude)
      INSTALL_CLAUDE=true
      shift
      ;;
    --opencode)
      INSTALL_OPENCODE=true
      shift
      ;;
    --all)
      INSTALL_CLAUDE=true
      INSTALL_OPENCODE=true
      shift
      ;;
    --dry-run)
      DRY_RUN=true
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

if ! $INSTALL_CLAUDE && ! $INSTALL_OPENCODE; then
  INSTALL_CLAUDE=true
  INSTALL_OPENCODE=true
fi

require_node() {
  if ! command -v node >/dev/null 2>&1; then
    echo "[error] Node.js >= 20 is required but was not found on PATH." >&2
    exit 1
  fi
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  if [[ "$major" -lt 20 ]]; then
    echo "[error] Node.js >= 20 is required (found v$(node -p 'process.versions.node'))." >&2
    exit 1
  fi
}

link_file() {
  local src="$1"
  local dest="$2"
  local dest_dir
  dest_dir="$(dirname "$dest")"

  if [[ -L "$dest" ]]; then
    local current_resolved expected_resolved
    current_resolved="$(readlink -f "$dest" || true)"
    expected_resolved="$(readlink -f "$src")"
    if [[ "$current_resolved" == "$expected_resolved" ]]; then
      echo "[ok] Symlink already up to date: $dest -> $src"
      return 0
    fi
    echo "[error] Refusing to overwrite existing symlink pointing elsewhere: $dest -> $(readlink "$dest")" >&2
    exit 1
  elif [[ -e "$dest" ]]; then
    echo "[error] Refusing to overwrite existing non-symlink file: $dest" >&2
    exit 1
  fi

  if $DRY_RUN; then
    echo "[dry-run] Would ensure directory $dest_dir"
    echo "[dry-run] Would symlink $dest -> $src"
    return 0
  fi

  mkdir -p "$dest_dir"
  ln -s "$src" "$dest"
  echo "[ok] Symlinked $dest -> $src"
}

LAUNCHER="$REPO_DIR/scripts/plan-sandbox-exec.mjs"
LANDLOCK_SRC="$REPO_DIR/sandbox/linux/t3-plan-landlock.c"
LANDLOCK_BIN="${T3_PLAN_LANDLOCK_BIN:-${XDG_CACHE_HOME:-$HOME/.cache}/t3-plan/bin/t3-plan-landlock}"

setup_sandbox() {
  require_node

  if $DRY_RUN; then
    echo "[dry-run] Would mark $LAUNCHER executable"
  else
    chmod +x "$LAUNCHER"
    echo "[ok] Sandbox launcher ready: $LAUNCHER"
  fi

  case "$(uname -s)" in
    Linux)
      if command -v bwrap >/dev/null 2>&1; then
        echo "[ok] bubblewrap found: $(command -v bwrap) ($(bwrap --version 2>/dev/null | head -n 1))"
      else
        echo "[warn] bubblewrap (bwrap) not found: install it for the primary kernel sandbox backend"
        echo "       (Fedora: sudo dnf install bubblewrap, Debian/Ubuntu: sudo apt install bubblewrap, Arch: sudo pacman -S bubblewrap)"
      fi

      local cc_bin=""
      if command -v cc >/dev/null 2>&1; then
        cc_bin="cc"
      elif command -v gcc >/dev/null 2>&1; then
        cc_bin="gcc"
      fi
      if [[ -z "$cc_bin" ]]; then
        echo "[warn] No C compiler found: skipping the optional Landlock fallback helper (bubblewrap needs no compilation)"
        return 0
      fi
      if $DRY_RUN; then
        echo "[dry-run] Would compile $LANDLOCK_SRC -> $LANDLOCK_BIN with $cc_bin"
        return 0
      fi

      local bin_dir tmp_bin
      bin_dir="$(dirname "$LANDLOCK_BIN")"
      mkdir -p "$bin_dir"
      tmp_bin="$(mktemp "$bin_dir/.t3-plan-landlock.XXXXXX")"
      if "$cc_bin" -std=c11 -O2 -Wall -Wextra -Werror -Wpedantic -o "$tmp_bin" "$LANDLOCK_SRC"; then
        chmod 755 "$tmp_bin"
        mv -f "$tmp_bin" "$LANDLOCK_BIN"
        local abi
        if abi="$("$LANDLOCK_BIN" --probe 2>/dev/null)"; then
          echo "[ok] Landlock helper built: $LANDLOCK_BIN (kernel Landlock ABI $abi)"
        else
          echo "[warn] Landlock helper built at $LANDLOCK_BIN, but this kernel does not support Landlock"
        fi
      else
        rm -f "$tmp_bin"
        echo "[warn] Failed to compile the Landlock helper; bubblewrap remains the primary backend"
      fi
      ;;
    Darwin)
      if [[ -x /usr/bin/sandbox-exec ]]; then
        echo "[ok] macOS sandbox-exec found (experimental Seatbelt backend)"
      else
        echo "[warn] /usr/bin/sandbox-exec not found; Plan mode will use the static guard only"
      fi
      ;;
    *)
      echo "[warn] No kernel sandbox backend for $(uname -s); Plan mode will use the static guard only"
      ;;
  esac
}

setup_sandbox

if $INSTALL_CLAUDE; then
  require_node
  CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  HOOK_SCRIPT="$REPO_DIR/claude/hooks/plan-guard.mjs"
  CMD_SRC="$REPO_DIR/claude/commands/plan.md"
  CMD_DEST="$CLAUDE_DIR/commands/plan.md"
  SETTINGS_FILE="$CLAUDE_DIR/settings.json"

  if $DRY_RUN; then
    echo "[dry-run] Would mark $HOOK_SCRIPT executable"
  else
    chmod +x "$HOOK_SCRIPT"
  fi

  link_file "$CMD_SRC" "$CMD_DEST"

  if $DRY_RUN; then
    node "$REPO_DIR/scripts/claude-settings.mjs" install \
      --settings "$SETTINGS_FILE" \
      --hook "$HOOK_SCRIPT" \
      --dry-run
  else
    node "$REPO_DIR/scripts/claude-settings.mjs" install \
      --settings "$SETTINGS_FILE" \
      --hook "$HOOK_SCRIPT"
  fi
fi

if $INSTALL_OPENCODE; then
  OPENCODE_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
  PLUGIN_SRC="$REPO_DIR/opencode/plugins/t3-plan.js"
  PLUGIN_DEST="$OPENCODE_DIR/plugins/t3-plan.js"

  link_file "$PLUGIN_SRC" "$PLUGIN_DEST"

  if ! $DRY_RUN && command -v opencode >/dev/null 2>&1; then
    if opencode reload >/dev/null 2>&1; then
      echo "[ok] Reloaded OpenCode configuration"
    else
      echo "[warn] Could not reload running OpenCode service (it will load on next start)"
    fi
  elif $DRY_RUN; then
    echo "[dry-run] Would reload OpenCode configuration if opencode is installed"
  fi
fi
