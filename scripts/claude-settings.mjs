#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MANAGED_EVENTS = ["UserPromptSubmit", "PreToolUse", "PermissionRequest", "SessionEnd"];
const PRE_TOOL_USE_MATCHER = "Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell|WebSearch|WebFetch";
const PERMISSION_REQUEST_MATCHER =
  "Bash|WebSearch|WebFetch|Read|Grep|Glob|LS|LSP|ToolSearch|ListMcpResourcesTool|ReadMcpResourceTool|ReadMcpResourceDirTool";
const HOOK_MARKER = "claude/hooks/plan-guard.mjs";

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value ?? {}));
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function buildHookCommand(hookScriptPath) {
  return `node "${hookScriptPath}"`;
}

function isManagedHookEntry(entry, hookScriptPath) {
  if (!isPlainObject(entry)) return false;
  if (entry.type !== "command" || typeof entry.command !== "string") return false;
  if (entry.command.includes(HOOK_MARKER)) return true;
  if (hookScriptPath && entry.command.includes(hookScriptPath)) return true;
  return false;
}

function stripManagedFromEventList(list, hookScriptPath) {
  if (!Array.isArray(list)) {
    return { nextList: [], removedAny: false };
  }
  let removedAny = false;
  const nextList = [];

  for (const group of list) {
    if (!isPlainObject(group) || !Array.isArray(group.hooks)) {
      nextList.push(group);
      continue;
    }
    const remainingHooks = group.hooks.filter((entry) => {
      if (isManagedHookEntry(entry, hookScriptPath)) {
        removedAny = true;
        return false;
      }
      return true;
    });
    if (remainingHooks.length > 0) {
      nextList.push({ ...group, hooks: remainingHooks });
    } else if (group.hooks.length === 0) {
      nextList.push(group);
    }
  }

  return { nextList, removedAny };
}

export function installClaudeHooks(settingsObj, hookScriptPath) {
  if (!hookScriptPath || typeof hookScriptPath !== "string") {
    throw new Error("hookScriptPath is required.");
  }

  const next = isPlainObject(settingsObj) ? cloneJson(settingsObj) : {};
  const hadHooks = isPlainObject(next.hooks);
  const hooks = hadHooks ? { ...next.hooks } : {};
  const command = buildHookCommand(hookScriptPath);

  const specs = {
    UserPromptSubmit: {
      hooks: [{ type: "command", command }],
    },
    PreToolUse: {
      matcher: PRE_TOOL_USE_MATCHER,
      hooks: [{ type: "command", command }],
    },
    PermissionRequest: {
      matcher: PERMISSION_REQUEST_MATCHER,
      hooks: [{ type: "command", command }],
    },
    SessionEnd: {
      hooks: [{ type: "command", command }],
    },
  };

  for (const eventName of MANAGED_EVENTS) {
    const { nextList } = stripManagedFromEventList(hooks[eventName], hookScriptPath);
    nextList.push(specs[eventName]);
    hooks[eventName] = nextList;
  }

  next.hooks = hooks;
  return next;
}

export function uninstallClaudeHooks(settingsObj, hookScriptPath = "") {
  const next = isPlainObject(settingsObj) ? cloneJson(settingsObj) : {};
  if (!isPlainObject(next.hooks)) {
    return next;
  }

  let removedAny = false;
  const hooks = { ...next.hooks };

  for (const eventName of Object.keys(hooks)) {
    const original = hooks[eventName];
    const { nextList, removedAny: eventRemoved } = stripManagedFromEventList(original, hookScriptPath);
    if (eventRemoved) {
      removedAny = true;
      if (nextList.length === 0) {
        delete hooks[eventName];
      } else {
        hooks[eventName] = nextList;
      }
    }
  }

  if (removedAny && Object.keys(hooks).length === 0) {
    delete next.hooks;
  } else {
    next.hooks = hooks;
  }

  return next;
}

export function hasClaudeHooks(settingsObj, hookScriptPath = "") {
  if (!isPlainObject(settingsObj) || !isPlainObject(settingsObj.hooks)) {
    return false;
  }

  return MANAGED_EVENTS.every((eventName) => {
    const groups = settingsObj.hooks[eventName];
    if (!Array.isArray(groups)) return false;
    return groups.some((group) => {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) return false;
      if (eventName === "PreToolUse" && group.matcher !== PRE_TOOL_USE_MATCHER) {
        return false;
      }
      if (eventName === "PermissionRequest" && group.matcher !== PERMISSION_REQUEST_MATCHER) {
        return false;
      }
      return group.hooks.some((entry) => isManagedHookEntry(entry, hookScriptPath));
    });
  });
}

function readSettingsFile(settingsPath, { allowMissing }) {
  if (!fs.existsSync(settingsPath)) {
    if (allowMissing) return { exists: false, data: {} };
    return { exists: false, data: null };
  }
  const raw = fs.readFileSync(settingsPath, "utf8");
  const trimmed = raw.trim();
  if (!trimmed) {
    return { exists: true, data: {} };
  }
  const parsed = JSON.parse(trimmed);
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${settingsPath}`);
  }
  return { exists: true, data: parsed };
}

function writeSettingsAtomically(settingsPath, data, { existed }) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  const backupPath = `${settingsPath}.t3-plan.bak`;
  if (existed && !fs.existsSync(backupPath)) {
    fs.copyFileSync(settingsPath, backupPath);
  }
  const tmpPath = `${settingsPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, settingsPath);
}

function parseCliArgs(argv) {
  const action = argv[0];
  let settingsPath = "";
  let hookPath = "";
  let dryRun = false;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--settings" && argv[i + 1]) {
      settingsPath = argv[i + 1];
      i += 1;
    } else if (arg === "--hook" && argv[i + 1]) {
      hookPath = argv[i + 1];
      i += 1;
    } else if (arg === "--dry-run") {
      dryRun = true;
    }
  }

  return { action, settingsPath, hookPath, dryRun };
}

function runCli() {
  const { action, settingsPath, hookPath, dryRun } = parseCliArgs(process.argv.slice(2));

  if (!action || !settingsPath) {
    process.stderr.write("Usage: claude-settings.mjs <install|uninstall|status> --settings <path> [--hook <path>] [--dry-run]\n");
    process.exit(2);
  }

  if (action === "install") {
    if (!hookPath) {
      process.stderr.write("--hook <path> is required for install\n");
      process.exit(2);
    }
    const { exists, data } = readSettingsFile(settingsPath, { allowMissing: true });
    const next = installClaudeHooks(data, hookPath);
    const beforeStr = JSON.stringify(data, null, 2);
    const afterStr = JSON.stringify(next, null, 2);
    if (beforeStr === afterStr) {
      process.stdout.write(`[ok] Claude hooks already up to date in ${settingsPath}\n`);
      return;
    }
    if (dryRun) {
      process.stdout.write(`[dry-run] Would update Claude hooks in ${settingsPath}\n`);
      return;
    }
    writeSettingsAtomically(settingsPath, next, { existed: exists });
    process.stdout.write(`[ok] Installed Claude hooks in ${settingsPath}\n`);
    return;
  }

  if (action === "uninstall") {
    const { exists, data } = readSettingsFile(settingsPath, { allowMissing: false });
    if (!exists || data === null) {
      process.stdout.write(`[ok] ${settingsPath} does not exist; nothing to remove\n`);
      return;
    }
    const next = uninstallClaudeHooks(data, hookPath);
    if (JSON.stringify(data, null, 2) === JSON.stringify(next, null, 2)) {
      process.stdout.write(`[ok] No t3-plan hooks present in ${settingsPath}\n`);
      return;
    }
    if (dryRun) {
      process.stdout.write(`[dry-run] Would remove t3-plan hooks from ${settingsPath}\n`);
      return;
    }
    writeSettingsAtomically(settingsPath, next, { existed: true });
    process.stdout.write(`[ok] Removed t3-plan hooks from ${settingsPath}\n`);
    return;
  }

  if (action === "status") {
    const { exists, data } = readSettingsFile(settingsPath, { allowMissing: false });
    if (!exists || data === null) {
      process.stderr.write(`[fail] Missing ${settingsPath}\n`);
      process.exit(1);
    }
    const installed = hasClaudeHooks(data, hookPath);
    if (installed) {
      process.stdout.write(`[ok] All ${MANAGED_EVENTS.length} t3-plan hooks registered in ${settingsPath}\n`);
      process.exit(0);
    } else {
      process.stderr.write(`[fail] t3-plan hooks missing or incomplete in ${settingsPath}\n`);
      process.exit(1);
    }
  }

  process.stderr.write(`Unknown action: ${action}\n`);
  process.exit(2);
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
    runCli();
  } catch (err) {
    process.stderr.write(`[error] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
