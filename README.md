# t3-plan

Permanent, update-proof, provider-native `/plan` mode for **Claude Code** and **OpenCode** inside **T3 Code** (and compatible clients).

## Why `t3-plan`?

In T3 Code, Claude Code's built-in `/plan` command is hidden (`requires: { ink: true }`), and OpenCode only exposes `/plan` if a command or plugin registers it. `t3-plan` restores `/plan` cleanly using only native user-level configuration (symlinks + idempotent Claude hooks) so updates to **T3 Code**, **Claude Code**, or **OpenCode** never overwrite your setup.

Crucially, `t3-plan` preserves **each provider's own native planning workflow** instead of forcing one onto the other:

| Aspect | Claude Code (`claude/`) | OpenCode (`opencode/`) |
| :--- | :--- | :--- |
| Entry mechanism | `~/.claude/commands/plan.md` + `plan-guard.mjs` hook | OpenCode V2 server plugin (`~/.config/opencode/plugins/t3-plan.js`) |
| Native planning workflow | `EnterPlanMode` → read-only exploration → `~/.claude/plans/<slug>.md` → `ExitPlanMode` | Switches natively to built-in `plan` agent (`switchAgent`) → chat-first planning |
| Plan file behavior | Always writes `~/.claude/plans/*.md` and renders T3 Code's proposed-plan card | Discusses in chat by default; writes `~/.opencode/plan/*` only if explicitly asked |
| Multi-turn read-only guard | `PreToolUse` + `UserPromptSubmit` hooks active **only** in `/plan` sessions | `permission.hook("evaluate")` + `tool.hook("execute.before")` on `plan` sessions & child subagents |
| Exiting Plan mode | `/plan off [instructions]`, `/plan exit [instructions]`, or T3 Code's **Implement Plan** button | `/plan off [instructions]` or `/plan exit [instructions]` (restores previous agent, e.g. `build`) |

## Commands

- `/plan` — Enter Plan mode using the current conversation context.
- `/plan <task>` — Enter Plan mode for `<task>` using the provider's native planning workflow.
- `/plan status` — Report whether Plan mode is active for the current session and show the native plan directory.
- `/plan off` (or `/plan exit`) — Leave Plan mode and wait for instructions.
- `/plan off <instructions>` (or `/plan exit <instructions>`) — Leave Plan mode and immediately run `<instructions>`.

On Claude Code inside T3 Code, clicking the **Implement Plan** button on the native proposed-plan card (`PLEASE IMPLEMENT THIS PLAN:`) also exits Plan mode automatically.

## Installation

Requirements: Node.js >= 20, plus `claude` and/or `opencode`.

```bash
git clone git@github.com:jooseeruu/t3-plan.git ~/Proyectos/t3-plan
cd ~/Proyectos/t3-plan
./scripts/install.sh --all
```

Provider-specific installation and dry-run options:

```bash
./scripts/install.sh --claude     # Install only Claude Code command + hooks
./scripts/install.sh --opencode   # Install only OpenCode V2 server plugin
./scripts/install.sh --all --dry-run
```

Verify installation:

```bash
./scripts/doctor.sh
```

Uninstall cleanly:

```bash
./scripts/uninstall.sh --all            # Or --claude / --opencode
./scripts/uninstall.sh --all --purge-cache
```

## Safety & Non-Interference Guarantees

- **Zero binary patches**: Never modifies T3 Code, Claude Code, or OpenCode binaries, nor `opencode.jsonc` / `cli.json`.
- **Safe `~/.claude/settings.json` merge**: `scripts/claude-settings.mjs` creates a one-time `settings.json.t3-plan.bak` backup, writes atomically, preserves all existing keys (`env`, `permissions`, `language`, `remoteControlAtStartup`, `SessionStart`, etc.), and cleanly removes only its own entries on uninstall.
- **Zero interference outside `/plan`**: Sessions that never invoke `/plan` receive an immediate no-op (`{}` in Claude hooks; early return in OpenCode hooks), leaving regular CLI sessions, Remote Control, and normal T3 threads unaffected.
- **Read-only enforcement in `/plan`**: Blocks file edits outside `~/.claude/plans` (Claude) or `~/.opencode/plan` (OpenCode) and blocks obvious mutating shell commands (including output redirections, `rm`/`mv`/`cp`, `sed -i`, mutating `git`/`npm`/`pip`/`gh` subcommands, and inline file writes) while allowing read-only inspection (`ls`, `rg`, `git status`, `git diff`, `git log`, etc.).

## Testing

```bash
npm test
```

## License

MIT
