#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateShellCommand, isPathInsideDir, parsePlanArgs } from "../../shared/shell-guard.mjs";

const IMPLEMENT_PLAN_PREFIX = "PLEASE IMPLEMENT THIS PLAN:";
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const STALE_LOCK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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

function preToolDeny(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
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
    const parsedSlash = parsePlanArgs(prompt, { stripSlashPrefix: true });

    if (parsedSlash !== null) {
      if (parsedSlash.action === "status") {
        const active = Boolean(readLock(lockPath));
        return userPromptOutput(
          `[t3-plan] Status: Plan mode is ${active ? "ACTIVE" : "INACTIVE"} for this Claude session. Native plan directory: ${plansDir}. Report this status concisely to the user without modifying any files.`,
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
        `[t3-plan] Persistent /plan mode is now ACTIVE for this session. Call EnterPlanMode first (if not already in plan mode), explore read-only, write your plan file in ${plansDir}, and finish with ExitPlanMode so T3 Code displays the native plan card. Repository writes are blocked until the user runs /plan off or clicks Implement Plan.`,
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
      `[t3-plan] Persistent /plan mode is STILL ACTIVE for this session. T3 Code may have reset permissionMode between turns, so call EnterPlanMode first if you are not currently in plan mode, keep all exploration read-only, update your plan file in ${plansDir}, and call ExitPlanMode when ready for review. Do NOT modify repository files until the user runs /plan off or clicks Implement Plan.`,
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
      const verdict = evaluateShellCommand(command, { cwd, allowedWriteDir: plansDir });
      if (verdict.blocked) {
        return preToolDeny(
          `[t3-plan] Plan mode is active: ${verdict.reason} Run /plan off (or click Implement Plan in T3 Code) to return to execution mode.`,
        );
      }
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
