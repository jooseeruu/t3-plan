# t3-plan

Permanent, update-proof, provider-native `/plan` mode for **Claude Code** and **OpenCode** inside **T3 Code** (and compatible clients), with a **kernel-enforced read-only sandbox** for shell commands while planning.

## Why `t3-plan`?

In T3 Code, Claude Code's built-in `/plan` command is hidden (`requires: { ink: true }`), and OpenCode only exposes `/plan` if a command or plugin registers it. `t3-plan` restores `/plan` cleanly using only native user-level configuration (symlinks + idempotent Claude hooks) so updates to **T3 Code**, **Claude Code**, or **OpenCode** never overwrite your setup.

Crucially, `t3-plan` preserves **each provider's own native planning workflow** instead of forcing one onto the other:

| Aspect | Claude Code (`claude/`) | OpenCode (`opencode/`) |
| :--- | :--- | :--- |
| Entry mechanism | `~/.claude/commands/plan.md` + `plan-guard.mjs` hook | OpenCode V2 server plugin (`~/.config/opencode/plugins/t3-plan.js`) |
| Native planning workflow | `EnterPlanMode` → read-only exploration → `~/.claude/plans/<slug>.md` → `ExitPlanMode` | Switches natively to built-in `plan` agent (`switchAgent`) → chat-first planning |
| Plan file behavior | Always writes `~/.claude/plans/*.md` and renders T3 Code's proposed-plan card | Discusses in chat by default; writes `~/.opencode/plan/*` only if explicitly asked |
| Multi-turn read-only guard | `PreToolUse` + `UserPromptSubmit` hooks active **only** in `/plan` sessions | `permission.hook("evaluate")` + `tool.hook("execute.before")` on `plan` sessions & child subagents |
| Kernel sandbox integration | `PreToolUse` rewrites the Bash command into the sandbox launcher (passthrough permissions) | `shell.hook("create.before")` swaps the shell for a same-name shim; the command text is never touched |
| Exiting Plan mode | `/plan off [instructions]`, `/plan exit [instructions]`, or T3 Code's **Implement Plan** button | `/plan off [instructions]` or `/plan exit [instructions]` (restores previous agent, e.g. `build`) |

## Commands

- `/plan` — Enter Plan mode using the current conversation context.
- `/plan <task>` — Enter Plan mode for `<task>` using the provider's native planning workflow.
- `/plan status` — Report whether Plan mode is active, the native plan directory, and the kernel sandbox state.
- `/plan off` (or `/plan exit`) — Leave Plan mode and wait for instructions.
- `/plan off <instructions>` (or `/plan exit <instructions>`) — Leave Plan mode and immediately run `<instructions>`.

On Claude Code inside T3 Code, clicking the **Implement Plan** button on the native proposed-plan card (`PLEASE IMPLEMENT THIS PLAN:`) also exits Plan mode automatically.

## Two-layer read-only enforcement

While `/plan` is active, every shell command passes two independent layers:

1. **Layer 1 — static guard** ([`shared/shell-guard.mjs`](shared/shell-guard.mjs)). Instantly rejects obvious mutations with a readable reason: `rm`/`mv`/`cp`, `sed -i`, output redirections outside the plan directory, mutating `git`/`npm`/`pip`/`cargo`/`gh` subcommands, inline `python -c`/`node -e` writes, and network mutations such as `git push` or `gh pr create` that a filesystem sandbox alone cannot stop.
2. **Layer 2 — kernel read-only sandbox** ([`shared/sandbox.mjs`](shared/sandbox.mjs), [`scripts/plan-sandbox-exec.mjs`](scripts/plan-sandbox-exec.mjs)). Commands that pass Layer 1 run inside a sandbox enforced by the kernel, so **indirect** writes — scripts, Makefiles, test runners, compiled binaries, obfuscated one-liners — fail with `EROFS`/`EACCES` instead of touching your files.

Inside the sandbox:

- The whole host filesystem is **read-only**, including separate mounts (`/home`, `/mnt/*`, `/run/user/$UID`, …).
- Only the provider's plan directory (`~/.claude/plans` or `~/.opencode/plan`, when it exists) and an **ephemeral** `/tmp` are writable. `TMPDIR=/tmp`. Nothing written to that `/tmp` survives the command.
- Host `/tmp` content is hidden, except the working directory (re-exposed read-only when it lives under `/tmp`) and the plan directory.
- Unix sockets of container engines (Docker, Podman, containerd, BuildKit, CRI-O, and any `DOCKER_HOST`/`CONTAINER_HOST` unix socket) are masked: a read-only mount does not stop `connect()`, and those daemons could write anywhere on your behalf.
- By default the command gets its own PID and IPC namespaces (it cannot see or signal host processes) and runs in a new session (no terminal injection). `--die-with-parent` guarantees nothing outlives the command.

### Backends

| Backend | Platform | Notes |
| :--- | :--- | :--- |
| **bubblewrap** (`bwrap`) | Linux, primary | Needs unprivileged user namespaces. Install: `dnf install bubblewrap` / `apt install bubblewrap` / `pacman -S bubblewrap`. |
| **Landlock** helper | Linux fallback | [`sandbox/linux/t3-plan-landlock.c`](sandbox/linux/t3-plan-landlock.c), compiled by `install.sh` into `~/.cache/t3-plan/bin/` when a C compiler exists. Works without user namespaces (e.g. containers). Uses a private temporary `TMPDIR` that is deleted afterwards and scopes signals to the sandbox (ABI ≥ 6). Limitations: cannot block metadata changes (`chmod`, `utime`) and cannot mask daemon sockets. |
| **Seatbelt** (`sandbox-exec`) | macOS | **Experimental — not yet validated on real macOS hardware.** Denies `file-write*` except the plan directory and a private `TMPDIR`. |

Each backend is probed with the exact arguments of the real command before it runs, so a backend that cannot start falls through to the next one rather than failing mid-command. Measured overhead on the development machine: about 45–50 ms per sandboxed command (Node.js launcher start-up plus the probe), negligible next to model latency.

### Policy (environment variables)

| Variable | Values (default first) | Meaning |
| :--- | :--- | :--- |
| `T3_PLAN_SANDBOX` | `auto` \| `strict` \| `off` | `auto`: best available backend, falling back to Layer 1 only (with a visible notice) when none works. `strict`: fail closed — Plan-mode shell commands that need the sandbox are refused if it cannot be applied (read-only utilities never need it). `off`: Layer 1 only. |
| `T3_PLAN_SANDBOX_BACKEND` | `auto` \| `bwrap` \| `landlock` \| `seatbelt` | Force one backend. |
| `T3_PLAN_SANDBOX_NET` | `allow` \| `deny` | `deny` isolates the network (`bwrap --unshare-net`; Landlock blocks TCP only). With `allow`, read-only network tools (`gh pr view`, `git ls-remote`) keep working while Layer 1 blocks the obvious network mutations. |
| `T3_PLAN_SANDBOX_PID` | `isolate` \| `host` | `host` keeps host processes visible (e.g. to inspect a dev server with `ps`). |

Unrecognised values never weaken the sandbox: they fall back to the most restrictive option (`strict`, `deny`, `isolate`) and are reported by `/plan status` and `doctor.sh`.

Set them where each provider reads its environment: for Claude Code, the `env` block of `~/.claude/settings.json` (or your shell); for OpenCode, the environment of the OpenCode server/service (restart the service to apply a change, since the plugin reads the policy when it loads).

### How each provider is integrated

**OpenCode.** OpenCode's `shell.hook("create.before")` event carries no session ID, so while any session is in Plan mode the plugin swaps the shell for a generated shim in `~/.cache/t3-plan/opencode-shells/` that has **the same basename as your real shell** (`bash`, `zsh`, …). OpenCode therefore builds identical arguments and parses the command for its permission rules with the identical grammar, and the command text shown in T3 Code is untouched. At runtime the shim compares `OPENCODE_SESSION_ID` with the Plan sessions: Plan sessions (and child subagents) go through the sandbox, every other session execs the real shell directly. Remote environments are left untouched.

**Claude Code.** The `PreToolUse` hook rewrites the Bash command into the launcher via `updatedInput`, without a `permissionDecision`, so Claude's and T3 Code's permission flow still applies. Claude Code evaluates permissions against the **rewritten** command, which has three consequences that `t3-plan` handles explicitly:

- **Your permission rules are never weakened.** A rewritten command would no longer match rules such as `deny: ["Bash(curl:*)"]` or `ask: ["Read(./.env)"]`. If any deny/ask rule that can apply to Bash exists — in user, project (including parent directories), local, or managed settings, or in the `--settings`/`--disallowedTools` flags of the running Claude process — the hook does not rewrite and Claude's native behaviour applies (Layer 1 still runs). In `strict` mode the command is refused instead. Settings files that cannot be read count as "rules may exist". `/plan status` explains when this happens.
- **Read-only utilities are left native.** Commands built only from local utilities that cannot write or run other programs (`ls`, `cat`, `rg`, `grep`, `find` without `-exec`/`-delete`, `git status/log/diff/show`, `sed -n 'N,Mp'`, …) are not rewritten, so Claude keeps auto-approving them in native Plan mode instead of T3 Code showing an approval card for each one. The sandbox would add nothing for them. Everything else — scripts, `make`, test runners, interpreters, binaries — is sandboxed; in native Plan mode those already required approval without the sandbox, so the prompting behaviour is unchanged.
- **Approval prompts show the launcher.** When Claude asks for approval, the prompt contains `node …/plan-sandbox-exec.mjs --plan-dir … -c '<your command>'`. Under the auto-mode classifier, Claude may ask the model to re-issue the rewritten call once; the hook recognises its own canonical form and does not wrap it twice.

Because the command runs in a child shell, a standalone `cd dir` in one Bash call does not persist to the next one while `/plan` is active; use `cd dir && cmd` or absolute paths.

### Known limitations

- With `T3_PLAN_SANDBOX_NET=allow` (default), network side effects of indirect commands (for example a script that sends an HTTP `POST`) are not blocked; Layer 1 only catches direct ones. Use `deny` for full isolation.
- The D-Bus session bus stays reachable (tools such as `gh` read credentials from the keyring through it), so a program could still ask a user service to act on its behalf.
- MCP tools and the providers' own file tools are not shell commands; they are governed by Layer 1's edit rules and the providers' permission systems, not by the sandbox.
- On macOS (and other non-Linux systems) the Claude hook cannot inspect Claude's command-line flags for permission rules, so it does not rewrite Bash commands there (Layer 1 still applies). OpenCode uses the experimental Seatbelt backend on macOS.

## Installation

Requirements: Node.js >= 20, plus `claude` and/or `opencode`. For the kernel sandbox on Linux: `bubblewrap` (recommended) and/or a C compiler for the Landlock fallback.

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

Verify installation (includes a live kernel sandbox probe and a live check that the installed Claude hook rewrites Plan-mode commands):

```bash
./scripts/doctor.sh
node scripts/plan-sandbox-exec.mjs --probe   # backend diagnostics only
```

Uninstall cleanly:

```bash
./scripts/uninstall.sh --all                 # Or --claude / --opencode
./scripts/uninstall.sh --all --purge-cache   # Also removes session state, the Landlock helper and the OpenCode shims
```

## Safety & Non-Interference Guarantees

- **Zero binary patches**: Never modifies T3 Code, Claude Code, or OpenCode binaries, nor `opencode.jsonc` / `cli.json`.
- **Safe `~/.claude/settings.json` merge**: `scripts/claude-settings.mjs` creates a one-time `settings.json.t3-plan.bak` backup, writes atomically, preserves all existing keys (`env`, `permissions`, `language`, `remoteControlAtStartup`, `SessionStart`, etc.), and cleanly removes only its own entries on uninstall.
- **Zero interference outside `/plan`**: Sessions that never invoke `/plan` receive an immediate no-op (`{}` in Claude hooks; early return in OpenCode hooks). OpenCode shell spawns are only routed through the shim while a Plan session is active, and the shim execs the real shell directly for every non-Plan session.
- **No privilege escalation**: the hooks never emit an `allow` decision, never weaken user permission rules, and never make a path writable that was not writable before; the launcher refuses a plan directory that is `/` or contains your home directory.
- **Read-only enforcement in `/plan`**: file edits outside the plan directory are blocked, obvious mutating commands are rejected by Layer 1, and everything else runs inside the kernel read-only sandbox.

## Testing

```bash
npm test
```

The suite includes live kernel tests (bubblewrap, and a Landlock helper compiled on the fly when a C compiler is available): indirect writes through scripts, Python, Node.js and `make` are blocked, the plan directory stays writable, `/tmp` is ephemeral, daemon sockets are masked, PID/network isolation holds, `SIGTERM` tears down the whole sandboxed process tree, and `strict` mode fails closed.

## License

MIT
