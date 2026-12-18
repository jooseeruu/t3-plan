import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Permission-rule gate for t3-plan's Claude Code sandbox (Layer 2).
 *
 * Claude Code evaluates permission rules against the command *after* a
 * PreToolUse hook rewrites it. Wrapping `whoami` into the sandbox launcher
 * therefore stops `deny: ["Bash(whoami:*)"]` from matching (verified against
 * Claude Code 2.1.332). To never weaken a user's rules, the hook only wraps
 * when no deny/ask rule that could apply to a Bash command exists in any rule
 * source Claude reads. Unreadable sources count as "rules may exist".
 */

// Tools whose deny/ask rules Claude applies to Bash commands, directly or via
// the file-path checks it runs on read/write commands.
const RELEVANT_TOOLS = new Set(["bash", "read", "edit", "write", "multiedit", "notebookedit", "glob", "grep", "ls"]);

export function isRelevantRule(rule, toolSet = RELEVANT_TOOLS) {
  if (typeof rule !== "string") return true;
  const tool = rule.split("(")[0].trim().toLowerCase();
  if (!tool || tool.includes("*")) return true;
  return toolSet.has(tool);
}

export function rulesFromSettingsObject(obj, source, toolSet = RELEVANT_TOOLS) {
  const found = [];
  const perms = obj && typeof obj === "object" ? obj.permissions : undefined;
  if (!perms || typeof perms !== "object") return found;
  for (const kind of ["deny", "ask"]) {
    const list = perms[kind];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) {
      found.push({ source, kind, rule: String(list) });
      continue;
    }
    for (const rule of list) {
      if (isRelevantRule(rule, toolSet)) found.push({ source, kind, rule: String(rule) });
    }
  }
  return found;
}

function managedSettingsPaths(platform) {
  if (platform === "linux") return ["/etc/claude-code/managed-settings.json", "/etc/claude-code/managed-settings.d"];
  if (platform === "darwin") {
    return [
      "/Library/Application Support/ClaudeCode/managed-settings.json",
      "/Library/Application Support/ClaudeCode/managed-settings.d",
    ];
  }
  if (platform === "win32") return ["C:\\ProgramData\\ClaudeCode\\managed-settings.json", "C:\\ProgramData\\ClaudeCode\\managed-settings.d"];
  return [];
}

/** Every settings file Claude Code may read for this project (over-inclusive on purpose). */
export function getSettingsCandidates({ env = process.env, projectDir, platform = process.platform, homeDir = os.homedir() } = {}) {
  const candidates = [];
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, ".claude");
  candidates.push(path.join(configDir, "settings.json"), path.join(configDir, "settings.local.json"));

  if (typeof projectDir === "string" && projectDir.trim()) {
    let dir = path.resolve(projectDir);
    for (let depth = 0; depth < 64; depth += 1) {
      candidates.push(path.join(dir, ".claude", "settings.json"), path.join(dir, ".claude", "settings.local.json"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  for (const managed of managedSettingsPaths(platform)) {
    if (managed.endsWith(".d")) {
      try {
        for (const entry of fs.readdirSync(managed).sort()) {
          if (entry.endsWith(".json")) candidates.push(path.join(managed, entry));
        }
      } catch {
        // Directory absent.
      }
    } else {
      candidates.push(managed);
    }
  }
  return [...new Set(candidates)];
}

function readJsonFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return { exists: false };
    return { exists: true, error: err instanceof Error ? err.message : String(err) };
  }
  if (!raw.trim()) return { exists: true, value: {} };
  try {
    return { exists: true, value: JSON.parse(raw) };
  } catch (err) {
    return { exists: true, error: `invalid JSON (${err instanceof Error ? err.message : String(err)})` };
  }
}

function readLinuxProcess(pid) {
  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter((a, i, all) => a !== "" || i < all.length - 1);
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm may contain spaces/parentheses: ppid is the 2nd field after the last ')'.
    const ppid = Number.parseInt(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1], 10);
    let cwd = null;
    try {
      cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      // Not ours to read.
    }
    return { argv, ppid: Number.isFinite(ppid) ? ppid : 0, cwd };
  } catch {
    return null;
  }
}

function looksLikeClaude(argv) {
  if (!argv || argv.length === 0) return false;
  const base = path.basename(argv[0]);
  if (base === "claude") return true;
  // `node /path/to/@anthropic-ai/claude-code/cli.js ...`
  return /^(node|bun)(\.exe)?$/.test(base) && typeof argv[1] === "string" && /claude-code[\\/]|[\\/]claude(\.js|\.mjs)?$/.test(argv[1]);
}

/**
 * Locate the Claude Code process that launched this hook and return its argv.
 * `{ argv: null }` when the hook is not running under Claude (tests, doctor).
 * `{ unknown: true }` when the ancestry cannot be inspected on this platform.
 */
export function findClaudeProcess({ startPid = process.ppid, platform = process.platform, readProcess = readLinuxProcess } = {}) {
  if (platform !== "linux") {
    // Ancestry/argv cannot be read reliably here: assume flags may carry rules.
    return { argv: null, cwd: null, unknown: true };
  }
  let pid = startPid;
  for (let depth = 0; depth < 12 && pid > 1; depth += 1) {
    const info = readProcess(pid);
    if (!info) break;
    if (looksLikeClaude(info.argv)) return { argv: info.argv, cwd: info.cwd, unknown: false };
    pid = info.ppid;
  }
  return { argv: null, cwd: null, unknown: false };
}

/**
 * True when Claude Code was explicitly launched in full-access / bypassPermissions mode
 * (`--permission-mode=bypassPermissions`, `--permission-mode bypassPermissions`, or
 * `--dangerously-skip-permissions`). `--allow-dangerously-skip-permissions` alone does
 * NOT enable bypass mode and returns false.
 */
export function hasBypassPermissionsFlag(argv) {
  if (!Array.isArray(argv)) return false;
  let mode = null;
  let dangerouslySkip = false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dangerously-skip-permissions") {
      dangerouslySkip = true;
      continue;
    }
    if (arg === "--permission-mode" && typeof argv[i + 1] === "string") {
      mode = argv[i + 1].trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--permission-mode=")) {
      mode = arg.slice("--permission-mode=".length).trim();
    }
  }
  if (mode !== null) return mode === "bypassPermissions";
  return dangerouslySkip;
}

export function detectClaudeBypassLaunch({ env = process.env, platform = process.platform, claudeProcess } = {}) {
  const raw = env.T3_PLAN_CLAUDE_AUTO_APPROVE;
  if (typeof raw === "string" && raw.trim() !== "") {
    const val = raw.trim().toLowerCase();
    if (val === "off" || val === "false" || val === "0" || val === "no") return false;
    if (val !== "auto") return false; // unknown values fail closed (do not auto-approve)
  }
  const proc = claudeProcess ?? findClaudeProcess({ platform });
  if (proc.unknown || !proc.argv) return false;
  return hasBypassPermissionsFlag(proc.argv);
}

/** Extract deny/ask rules carried by Claude's own command line. */
export function rulesFromCliArgs(argv, { cwd = null, toolSet = RELEVANT_TOOLS } = {}) {
  const rules = [];
  const unknown = [];
  if (!Array.isArray(argv)) return { rules, unknown };

  const valueOf = (i, flag) => {
    const arg = argv[i];
    if (arg.startsWith(`${flag}=`)) return { value: arg.slice(flag.length + 1), next: i };
    return { value: argv[i + 1], next: i + 1 };
  };

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--settings" || arg.startsWith("--settings=")) {
      const { value, next } = valueOf(i, "--settings");
      i = next;
      if (typeof value !== "string" || !value.trim()) continue;
      if (value.trim().startsWith("{")) {
        try {
          rules.push(...rulesFromSettingsObject(JSON.parse(value), "--settings (inline)", toolSet));
        } catch {
          unknown.push("--settings (inline JSON could not be parsed)");
        }
      } else {
        const file = path.isAbsolute(value) ? value : cwd ? path.resolve(cwd, value) : null;
        if (!file) {
          unknown.push(`--settings ${value} (relative path, unknown base)`);
          continue;
        }
        const res = readJsonFile(file);
        if (res.error || !res.exists) unknown.push(`--settings ${file} (${res.error ?? "unreadable"})`);
        else rules.push(...rulesFromSettingsObject(res.value, `--settings ${file}`, toolSet));
      }
      continue;
    }
    for (const flag of ["--disallowedTools", "--disallowed-tools"]) {
      if (arg === flag || arg.startsWith(`${flag}=`)) {
        const values = [];
        if (arg.startsWith(`${flag}=`)) {
          values.push(arg.slice(flag.length + 1));
        } else {
          while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
            values.push(argv[i + 1]);
            i += 1;
          }
        }
        for (const value of values) {
          for (const rule of value.split(/,(?![^()]*\))/).map((r) => r.trim()).filter(Boolean)) {
            if (isRelevantRule(rule, toolSet)) rules.push({ source: flag, kind: "deny", rule });
          }
        }
      }
    }
  }
  return { rules, unknown };
}

/**
 * Collect every deny/ask rule that could apply to a Bash command (or a specific
 * tool set). Wrapping / auto-approval is safe only when both `rules` and
 * `unknownSources` are empty.
 */
export function detectPermissionRules({ env = process.env, projectDir, platform = process.platform, homeDir, claudeProcess, toolSet = RELEVANT_TOOLS } = {}) {
  const rules = [];
  const unknownSources = [];

  for (const file of getSettingsCandidates({ env, projectDir, platform, homeDir })) {
    const res = readJsonFile(file);
    if (!res.exists) continue;
    if (res.error) {
      unknownSources.push(`${file} (${res.error})`);
      continue;
    }
    rules.push(...rulesFromSettingsObject(res.value, file, toolSet));
  }

  const proc = claudeProcess ?? findClaudeProcess({ platform });
  if (proc.unknown) {
    unknownSources.push("Claude Code command-line flags (cannot be inspected on this platform)");
  } else if (proc.argv) {
    const cli = rulesFromCliArgs(proc.argv, { cwd: proc.cwd, toolSet });
    rules.push(...cli.rules);
    unknownSources.push(...cli.unknown);
  }

  return { rules, unknownSources, blocking: rules.length > 0 || unknownSources.length > 0 };
}

export function detectToolPermissionRules(toolName, options = {}) {
  const normalized = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
  const toolSet = !normalized || normalized === "bash" ? RELEVANT_TOOLS : new Set([normalized]);
  return detectPermissionRules({ ...options, toolSet });
}

export function describePermissionGate(gate, limit = 3) {
  const items = [
    ...gate.rules.map((r) => `${r.kind} ${r.rule} (${r.source})`),
    ...gate.unknownSources.map((u) => `unreadable: ${u}`),
  ];
  const shown = items.slice(0, limit).join("; ");
  return items.length > limit ? `${shown}; +${items.length - limit} more` : shown;
}
