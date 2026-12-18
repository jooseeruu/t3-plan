#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as sandbox from "../../shared/sandbox.mjs";
import { evaluateShellCommand, isAutoApprovableReadOnly, isPathInsideDir, parsePlanArgs } from "../../shared/shell-guard.mjs";
import {
  describePermissionGate,
  detectClaudeBypassLaunch,
  detectPermissionRules,
  detectToolPermissionRules,
} from "./permission-rules.mjs";

const IMPLEMENT_PLAN_PREFIX = "PLEASE IMPLEMENT THIS PLAN:";
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const WEB_READ_TOOLS = new Set(["WebSearch", "WebFetch"]);
const LOCAL_READ_TOOLS = new Set([
  "Read",
  "Grep",
  "Glob",
  "LS",
  "LSP",
  "ToolSearch",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ReadMcpResourceDirTool",
]);
const INTERACTIVE_TOOLS = new Set(["ExitPlanMode", "AskUserQuestion", "EnterPlanMode"]);
const STALE_LOCK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SANDBOXED_SHELL_TOOLS = new Set(["Bash"]);

export const DEFAULT_LAUNCHER_PATH = path.resolve(
  path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))),
  "../../scripts/plan-sandbox-exec.mjs",
);

export function getDefaultStateDir() {
  if (process.env.T3_PLAN_STATE_DIR?.trim()) {
    return process.env.T3_PLAN_STATE_DIR.trim();
  }
  const cacheHome = process.env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache");
  return path.join(cacheHome, "t3-plan", "claude-sessions");
}

export function getDefaultPlansDir() {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
  return path.join(claudeDir, "plans");
}

function sanitizeSessionId(sessionId) {
  if (typeof sessionId !== "string") return null;
  const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 128);
  return cleaned || null;
}

function getLockFilePath(sessionId, stateDir) {
  const safeId = sanitizeSessionId(sessionId);
  if (!safeId) return null;
  return path.join(stateDir, `${safeId}.json`);
}

function readLock(lockPath) {
  if (!lockPath) return null;
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed?.active === true ? parsed : null;
  } catch {
    return null;
  }
}

function writeLock(lockPath, data) {
  if (!lockPath) return;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tmpPath = `${lockPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, lockPath);
}

function removeLock(lockPath) {
  if (!lockPath) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore missing lock file.
  }
}

function pruneStaleLocks(stateDir, nowMs) {
  try {
    const entries = fs.readdirSync(stateDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const fullPath = path.join(stateDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (nowMs - stat.mtimeMs > STALE_LOCK_MAX_AGE_MS) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // Best-effort pruning.
      }
    }
  } catch {
    // Ignore missing stateDir.
  }
}

function userPromptOutput(additionalContext) {
  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext,
    },
  };
}

/**
 * Resolve the Layer 2 sandbox context. `options.sandbox` lets tests inject a
 * deterministic config, paths, and probe without touching global state.
 */
function getSandboxContext(options) {
  const override = options.sandbox ?? {};
  const config = override.config
    ? sandbox.normalizeSandboxConfig(override.config)
    : sandbox.getSandboxConfig(process.env);
  const isBypassLaunch =
    typeof override.isBypassLaunch === "function"
      ? override.isBypassLaunch
      : typeof override.isBypassLaunch === "boolean"
        ? () => override.isBypassLaunch
        : () => detectClaudeBypassLaunch({ env: process.env });
  return {
    config,
    nodePath: override.nodePath ?? process.execPath,
    launcherPath: override.launcherPath ?? DEFAULT_LAUNCHER_PATH,
    shell: override.shell ?? sandbox.resolveClaudeShell(process.env),
    probe: override.probe ?? ((cwd) => sandbox.probeSandboxAvailability({ config, cwd })),
    permissionGate:
      override.permissionGate ??
      ((projectDir) => detectPermissionRules({ env: process.env, projectDir })),
    toolPermissionGate:
      override.toolPermissionGate ??
      ((toolName, projectDir) => detectToolPermissionRules(toolName, { env: process.env, projectDir })),
    isBypassLaunch,
  };
}

function projectDirFor(payload) {
  const fromEnv = process.env.CLAUDE_PROJECT_DIR?.trim();
  if (fromEnv) return fromEnv;
  return typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd();
}

function describeAttempts(probeResult) {
  const attempts = Array.isArray(probeResult?.attempts) ? probeResult.attempts : [];
  if (attempts.length === 0) return "no backend supported on this platform";
  return attempts.map((a) => `${a.backend}: ${a.ok ? "ok" : a.detail}`).join("; ");
}

function describeSandboxPolicy(sandboxCtx) {
  const { config } = sandboxCtx;
  if (config.mode === "off") {
    return "Kernel sandbox: OFF (T3_PLAN_SANDBOX=off); only the static guard applies.";
  }
  return `Kernel sandbox: mode=${config.mode}, backend=${config.backend}, network=${config.network}, pid=${config.pidNamespace}.`;
}

function sandboxNotes(sandboxCtx, plansDir, gate) {
  const notes = [];
  if (sandboxCtx.config.mode !== "off" && gate?.blocking) {
    notes.push(
      sandboxCtx.config.mode === "strict"
        ? "In this session only read-only Bash utilities can run in Plan mode: T3_PLAN_SANDBOX=strict requires the kernel sandbox, but permission rules exist that a sandboxed command would no longer match."
        : "Bash commands are NOT kernel-sandboxed in this session because permission rules exist that a rewritten command would no longer match; the static guard still applies.",
    );
  } else if (sandboxCtx.config.mode !== "off") {
    notes.push(
      `Bash commands run inside a kernel read-only sandbox: only ${plansDir} and an ephemeral /tmp are writable, and a standalone \`cd\` does not persist between Bash calls (use \`cd dir && cmd\` or absolute paths).`,
    );
  }
  for (const warning of sandboxCtx.config.warnings) {
    notes.push(`Sandbox policy warning to report to the user: ${warning}`);
  }
  return notes.length > 0 ? ` ${notes.join(" ")}` : "";
}

function preToolDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function preToolAllow(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: reason,
    },
  };
}

function permissionRequestAllow() {
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "allow",
      },
    },
  };
}

export function handleHookPayload(payload, options = {}) {
  if (!payload || typeof payload !== "object") {
    return {};
  }

  const eventName = options.eventName || payload.hook_event_name || "";
  const stateDir = options.stateDir || getDefaultStateDir();
  const plansDir = options.plansDir || getDefaultPlansDir();
  const nowMs = typeof options.now === "number" ? options.now : Date.now();
  const sessionId = payload.session_id;
  const lockPath = getLockFilePath(sessionId, stateDir);

  if (eventName === "UserPromptSubmit") {
    const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
    const enterNotes = () => {
      const sandboxCtx = getSandboxContext(options);
      const gate = sandboxCtx.config.mode === "off" ? null : sandboxCtx.permissionGate(projectDirFor(payload));
      return sandboxNotes(sandboxCtx, plansDir, gate);
    };
    const parsedSlash = parsePlanArgs(prompt, { stripSlashPrefix: true });

    if (parsedSlash !== null) {
      if (parsedSlash.action === "status") {
        const active = Boolean(readLock(lockPath));
        const sandboxCtx = getSandboxContext(options);
        let sandboxLine = describeSandboxPolicy(sandboxCtx);
        if (sandboxCtx.config.mode !== "off") {
          const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd();
          const gate = sandboxCtx.permissionGate(projectDirFor(payload));
          if (gate.blocking) {
            sandboxLine += ` Not applied to Bash in this session: permission rules exist that a rewritten command would no longer match (${describePermissionGate(gate)}).`;
          } else {
            const probe = sandboxCtx.probe(cwd);
            sandboxLine += probe.available
              ? ` Active backend: ${probe.backend}.`
              : ` No kernel backend available (${describeAttempts(probe)}); ${sandboxCtx.config.mode === "strict" ? "Bash is blocked in Plan mode" : "falling back to the static guard"}.`;
          }
        }
        const warnings = sandboxCtx.config.warnings.length > 0 ? ` Warnings: ${sandboxCtx.config.warnings.join(" ")}` : "";
        return userPromptOutput(
          `[t3-plan] Status: Plan mode is ${active ? "ACTIVE" : "INACTIVE"} for this Claude session. Native plan directory: ${plansDir}. ${sandboxLine}${warnings} Report this status concisely to the user without modifying any files.`,
        );
      }

      if (parsedSlash.action === "off") {
        removeLock(lockPath);
        if (parsedSlash.instructions) {
          return userPromptOutput(
            `[t3-plan] Persistent /plan mode is now OFF for this session. Proceed with the user's instructions: ${parsedSlash.instructions}`,
          );
        }
        return userPromptOutput(
          "[t3-plan] Persistent /plan mode is now OFF for this session. Confirm briefly that you are back in normal execution mode and wait for the user's next instruction without making edits yet.",
        );
      }

      // action === "enter"
      writeLock(lockPath, {
        active: true,
        sessionId,
        cwd: typeof payload.cwd === "string" ? payload.cwd : "",
        enteredAt: new Date(nowMs).toISOString(),
      });
      return userPromptOutput(
        `[t3-plan] Persistent /plan mode is now ACTIVE for this session. Call EnterPlanMode first (if not already in plan mode), explore read-only, write your plan file in ${plansDir}, and finish with ExitPlanMode so T3 Code displays the native plan card. Repository writes are blocked until the user runs /plan off or clicks Implement Plan.${enterNotes()}`,
      );
    }

    const activeLock = readLock(lockPath);
    if (!activeLock) {
      return {};
    }

    if (prompt.trimStart().startsWith(IMPLEMENT_PLAN_PREFIX)) {
      removeLock(lockPath);
      return userPromptOutput(
        "[t3-plan] Detected native T3 Code plan approval (Implement Plan). Persistent /plan mode is now OFF; proceed to implement the approved plan.",
      );
    }

    return userPromptOutput(
      `[t3-plan] Persistent /plan mode is STILL ACTIVE for this session. T3 Code may have reset permissionMode between turns, so call EnterPlanMode first if you are not currently in plan mode, keep all exploration read-only, update your plan file in ${plansDir}, and call ExitPlanMode when ready for review. Do NOT modify repository files until the user runs /plan off or clicks Implement Plan.${enterNotes()}`,
    );
  }

  if (eventName === "PreToolUse") {
    const activeLock = readLock(lockPath);
    if (!activeLock) {
      return {};
    }

    const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
    const toolInput = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
    const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd();

    if (WRITE_TOOLS.has(toolName)) {
      const targetPath = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
      if (isPathInsideDir(targetPath, plansDir, cwd)) {
        return {};
      }
      return preToolDeny(
        `[t3-plan] Plan mode is active: modifying files outside ${plansDir} is blocked. Use /plan off (or click Implement Plan in T3 Code) to return to execution mode.`,
      );
    }

    if (SHELL_TOOLS.has(toolName)) {
      const command = typeof toolInput.command === "string" ? toolInput.command : "";

      // Layer 1: fast static guard (obvious and network mutations).
      const verdict = evaluateShellCommand(command, { cwd, allowedWriteDir: plansDir });
      if (verdict.blocked) {
        return preToolDeny(
          `[t3-plan] Plan mode is active: ${verdict.reason} Run /plan off (or click Implement Plan in T3 Code) to return to execution mode.`,
        );
      }

      // Layer 2: kernel read-only sandbox (POSIX shells only).
      if (!SANDBOXED_SHELL_TOOLS.has(toolName) || !command.trim()) {
        return {};
      }
      const sandboxCtx = getSandboxContext(options);
      if (sandboxCtx.config.mode === "off") {
        return {};
      }

      // Claude evaluates permissions on the rewritten command, so a wrapped `ls`
      // would lose Claude's native read-only auto-approval (in native Plan mode
      // T3 Code would show an approval card for it, and a hook "allow" cannot
      // help: Claude re-checks the rewritten command against its Plan-mode
      // write floor). Commands that can neither write nor run other programs
      // gain nothing from the sandbox, so they are always left to Claude.
      if (isAutoApprovableReadOnly(command, { cwd, restrictPaths: false })) {
        return {};
      }

      // Claude Code matches permission rules against the rewritten command, so
      // wrapping would hide the real command from deny/ask rules. Never weaken
      // them: if any could apply, keep Claude's native behaviour untouched.
      const gate = sandboxCtx.permissionGate(projectDirFor(payload));
      if (gate.blocking) {
        if (sandboxCtx.config.mode === "strict") {
          return preToolDeny(
            `[t3-plan] Plan mode requires the kernel read-only sandbox (T3_PLAN_SANDBOX=strict), but sandboxing this command would bypass Claude Code permission rules (${describePermissionGate(gate)}). Set T3_PLAN_SANDBOX=auto to fall back to the static guard for this session.`,
          );
        }
        return {};
      }

      if (sandboxCtx.config.mode === "strict") {
        const probe = sandboxCtx.probe(cwd);
        if (!probe.available) {
          return preToolDeny(
            `[t3-plan] Plan mode requires the kernel read-only sandbox (T3_PLAN_SANDBOX=strict), but no backend is available (${describeAttempts(probe)}). Install bubblewrap or build the Landlock helper (./scripts/install.sh), or set T3_PLAN_SANDBOX=auto.`,
          );
        }
      }

      const wrapParams = {
        nodePath: sandboxCtx.nodePath,
        launcherPath: sandboxCtx.launcherPath,
        planDir: plansDir,
        shell: sandboxCtx.shell,
        config: sandboxCtx.config,
      };
      if (sandbox.isCanonicalWrappedCommand(command, wrapParams)) {
        return {};
      }

      // permissionDecision is intentionally omitted (passthrough): Claude Code
      // and T3 Code keep their own permission flow for the sandboxed command.
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: {
            ...toolInput,
            command: sandbox.buildClaudeWrappedCommand({ ...wrapParams, command }),
          },
        },
      };
    }

    // In full-access (bypassPermissions) sessions, EnterPlanMode drops Claude's
    // internal mode to "plan", which would otherwise prompt for every WebSearch
    // / WebFetch. Approve them here so no can_use_tool card is even emitted —
    // strictly when network is allowed, Claude was launched in bypassPermissions,
    // and no deny/ask rules apply to the tool.
    if (WEB_READ_TOOLS.has(toolName) && payload.permission_mode === "plan") {
      const sandboxCtx = getSandboxContext(options);
      if (
        sandboxCtx.config.network !== "deny" &&
        sandboxCtx.isBypassLaunch() &&
        !sandboxCtx.toolPermissionGate(toolName, projectDirFor(payload)).blocking
      ) {
        return preToolAllow("[t3-plan] Read-only web lookup allowed in full-access Plan mode.");
      }
    }

    return {};
  }

  if (eventName === "PermissionRequest") {
    const activeLock = readLock(lockPath);
    if (!activeLock) {
      return {};
    }
    if (payload.permission_mode !== "plan") {
      return {};
    }

    const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
    if (!toolName || INTERACTIVE_TOOLS.has(toolName)) {
      return {};
    }

    const sandboxCtx = getSandboxContext(options);
    // Only bridge the bypassPermissions -> plan downgrade in full-access threads.
    // Supervised threads (default / acceptEdits / dontAsk) keep every prompt.
    if (!sandboxCtx.isBypassLaunch()) {
      return {};
    }

    if (WEB_READ_TOOLS.has(toolName)) {
      if (sandboxCtx.config.network === "deny") return {};
      if (sandboxCtx.toolPermissionGate(toolName, projectDirFor(payload)).blocking) return {};
      return permissionRequestAllow();
    }

    if (LOCAL_READ_TOOLS.has(toolName)) {
      if (sandboxCtx.toolPermissionGate(toolName, projectDirFor(payload)).blocking) return {};
      return permissionRequestAllow();
    }

    if (toolName === "Bash") {
      const toolInput = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
      const command = typeof toolInput.command === "string" ? toolInput.command : "";
      if (!command.trim()) return {};

      const cwd = typeof payload.cwd === "string" && payload.cwd.trim() ? payload.cwd : process.cwd();
      if (sandboxCtx.permissionGate(projectDirFor(payload)).blocking) {
        return {};
      }

      // Defense in depth: Layer 1 must allow the command (including unwrapped inner command).
      const verdict = evaluateShellCommand(command, { cwd, allowedWriteDir: plansDir });
      if (verdict.blocked) {
        return {};
      }

      // 1. Pure local read-only utility left native by PreToolUse that Claude still
      //    prompted on (e.g. `ls ~/.cargo/...`, `find ~/.cache/...`, `grep '```'`).
      if (isAutoApprovableReadOnly(command, { cwd, restrictPaths: false })) {
        return permissionRequestAllow();
      }

      // 2. Non-trivial command wrapped in our canonical Layer 2 kernel read-only
      //    sandbox — only when a real kernel backend is available to enforce EROFS.
      if (sandboxCtx.config.mode !== "off") {
        const wrapParams = {
          nodePath: sandboxCtx.nodePath,
          launcherPath: sandboxCtx.launcherPath,
          planDir: plansDir,
          shell: sandboxCtx.shell,
          config: sandboxCtx.config,
        };
        if (sandbox.isCanonicalWrappedCommand(command, wrapParams) && sandboxCtx.probe(cwd).available) {
          return permissionRequestAllow();
        }
      }

      return {};
    }

    return {};
  }

  if (eventName === "SessionEnd") {
    removeLock(lockPath);
    pruneStaleLocks(stateDir, nowMs);
    return {};
  }

  return {};
}

function parseEventFlag(argv) {
  const idx = argv.indexOf("--event");
  if (idx !== -1 && typeof argv[idx + 1] === "string") {
    return argv[idx + 1];
  }
  return "";
}

function readStdinSync() {
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function main() {
  const raw = readStdinSync().trim();
  if (!raw) {
    process.exit(0);
  }
  const payload = JSON.parse(raw);
  const eventFlag = parseEventFlag(process.argv.slice(2));
  const result = handleHookPayload(payload, eventFlag ? { eventName: eventFlag } : {});
  if (result && Object.keys(result).length > 0) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  try {
    main();
  } catch (err) {
    if (process.env.T3_PLAN_DEBUG === "1") {
      process.stderr.write(`[t3-plan] hook error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    }
    process.exit(0);
  }
}
