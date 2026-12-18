import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  describePermissionGate,
  detectClaudeBypassLaunch,
  detectPermissionRules,
  detectToolPermissionRules,
  findClaudeProcess,
  getSettingsCandidates,
  hasBypassPermissionsFlag,
  isRelevantRule,
  rulesFromCliArgs,
  rulesFromSettingsObject,
} from "../claude/hooks/permission-rules.mjs";

const NO_CLAUDE = { argv: null, cwd: null, unknown: false };

test("isRelevantRule: Bash and file tools matter, unrelated tools do not", () => {
  for (const rule of ["Bash", "Bash(git push:*)", "bash(rm *)", "Read(./.env)", "Edit", "Write(/etc/**)", "Grep", "Glob", "NotebookEdit", "*", "", "Ba*"]) {
    assert.equal(isRelevantRule(rule), true, rule);
  }
  for (const rule of ["WebFetch", "WebFetch(domain:x.com)", "mcp__github__create_issue", "Task", "WebSearch"]) {
    assert.equal(isRelevantRule(rule), false, rule);
  }
  assert.equal(isRelevantRule(42), true, "unknown shapes are conservative");
});

test("rulesFromSettingsObject: only deny/ask, malformed lists are conservative", () => {
  assert.deepEqual(rulesFromSettingsObject({ permissions: { allow: ["Bash(ls:*)"], defaultMode: "dontAsk" } }, "s"), []);
  assert.deepEqual(rulesFromSettingsObject({ permissions: { deny: ["WebFetch", "Bash(curl:*)"], ask: ["Read(./secrets/**)"] } }, "s"), [
    { source: "s", kind: "deny", rule: "Bash(curl:*)" },
    { source: "s", kind: "ask", rule: "Read(./secrets/**)" },
  ]);
  assert.equal(rulesFromSettingsObject({ permissions: { deny: "Bash" } }, "s").length, 1);
  assert.deepEqual(rulesFromSettingsObject(null, "s"), []);
});

test("getSettingsCandidates walks up from the project and honours CLAUDE_CONFIG_DIR", () => {
  const files = getSettingsCandidates({ env: { CLAUDE_CONFIG_DIR: "/cfg" }, projectDir: "/a/b", platform: "freebsd", homeDir: "/home/u" });
  assert.deepEqual(files, [
    "/cfg/settings.json",
    "/cfg/settings.local.json",
    "/a/b/.claude/settings.json",
    "/a/b/.claude/settings.local.json",
    "/a/.claude/settings.json",
    "/a/.claude/settings.local.json",
    "/.claude/settings.json",
    "/.claude/settings.local.json",
  ]);
  assert.ok(getSettingsCandidates({ env: {}, projectDir: "/x", platform: "linux", homeDir: "/h" }).includes("/etc/claude-code/managed-settings.json"));
});

test("detectPermissionRules: user/project/local sources, invalid JSON is conservative", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-rules-")));
  try {
    const cfg = path.join(root, "cfg");
    const project = path.join(root, "work", "repo");
    fs.mkdirSync(cfg, { recursive: true });
    fs.mkdirSync(path.join(project, ".claude"), { recursive: true });
    const env = { CLAUDE_CONFIG_DIR: cfg };
    const detect = () => detectPermissionRules({ env, projectDir: project, platform: "freebsd", homeDir: root, claudeProcess: NO_CLAUDE });

    assert.equal(detect().blocking, false, "no settings at all");

    fs.writeFileSync(path.join(cfg, "settings.json"), JSON.stringify({ permissions: { defaultMode: "dontAsk", deny: ["WebFetch"] } }));
    assert.equal(detect().blocking, false, "irrelevant rules only");

    fs.writeFileSync(path.join(project, ".claude", "settings.local.json"), JSON.stringify({ permissions: { ask: ["Read(./.env)"] } }));
    const withLocal = detect();
    assert.equal(withLocal.blocking, true);
    assert.equal(withLocal.rules[0].kind, "ask");
    assert.match(describePermissionGate(withLocal), /ask Read\(\.\/\.env\)/);
    fs.rmSync(path.join(project, ".claude", "settings.local.json"));

    // A rule in a parent directory's .claude is also considered (over-inclusive on purpose).
    fs.mkdirSync(path.join(root, "work", ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root, "work", ".claude", "settings.json"), JSON.stringify({ permissions: { deny: ["Bash(rm:*)"] } }));
    assert.equal(detect().blocking, true);
    fs.rmSync(path.join(root, "work", ".claude"), { recursive: true });

    fs.writeFileSync(path.join(project, ".claude", "settings.json"), "{ not json");
    const invalid = detect();
    assert.equal(invalid.blocking, true);
    assert.equal(invalid.rules.length, 0);
    assert.match(invalid.unknownSources[0], /invalid JSON/);
    fs.writeFileSync(path.join(project, ".claude", "settings.json"), "");
    assert.equal(detect().blocking, false, "empty file is an empty object");

    // CLI rules of the parent Claude process.
    const cli = detectPermissionRules({
      env,
      projectDir: project,
      platform: "freebsd",
      homeDir: root,
      claudeProcess: { argv: ["claude", "--settings", '{"permissions":{"deny":["Bash(whoami:*)"]}}'], cwd: root, unknown: false },
    });
    assert.equal(cli.blocking, true);
    assert.equal(cli.rules[0].source, "--settings (inline)");

    // Unknown platform ancestry is conservative.
    assert.equal(
      detectPermissionRules({ env, projectDir: project, platform: "freebsd", homeDir: root, claudeProcess: { argv: null, cwd: null, unknown: true } }).blocking,
      true,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rulesFromCliArgs: inline JSON, files, variadic and = forms", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-cli-")));
  try {
    fs.writeFileSync(path.join(root, "s.json"), JSON.stringify({ permissions: { ask: ["Bash"] } }));
    assert.deepEqual(rulesFromCliArgs(["claude", "--settings", "s.json"], { cwd: root }).rules, [
      { source: `--settings ${path.join(root, "s.json")}`, kind: "ask", rule: "Bash" },
    ]);
    assert.deepEqual(rulesFromCliArgs(["claude", `--settings=${path.join(root, "s.json")}`]).rules.length, 1);
    assert.match(rulesFromCliArgs(["claude", "--settings", "missing.json"], { cwd: root }).unknown[0], /missing\.json/);
    assert.match(rulesFromCliArgs(["claude", "--settings", "rel.json"]).unknown[0], /relative path/);
    assert.match(rulesFromCliArgs(["claude", "--settings", "{bad"]).unknown[0], /could not be parsed/);
    assert.deepEqual(rulesFromCliArgs(["claude", "--settings", '{"fastMode":false}']), { rules: [], unknown: [] });

    const variadic = rulesFromCliArgs(["claude", "--disallowedTools", "Bash(git commit:*),Edit", "WebFetch", "--model", "x"]).rules;
    assert.deepEqual(variadic.map((r) => r.rule), ["Bash(git commit:*)", "Edit"]);
    assert.deepEqual(rulesFromCliArgs(["claude", "--disallowed-tools=Read"]).rules.map((r) => r.rule), ["Read"]);
    assert.deepEqual(rulesFromCliArgs(["claude", "--allowedTools=mcp__t3-code__*", "--permission-mode=bypassPermissions"]), { rules: [], unknown: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("findClaudeProcess walks the process ancestry", () => {
  const table = {
    100: { argv: ["/bin/sh", "-c", "node hook.mjs"], ppid: 90, cwd: "/" },
    90: { argv: ["/usr/bin/claude", "--settings", "{}"], ppid: 1, cwd: "/work" },
    80: { argv: ["node", "/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"], ppid: 1, cwd: "/w" },
    70: { argv: ["bash"], ppid: 1, cwd: "/" },
  };
  const readProcess = (pid) => table[pid] ?? null;
  assert.deepEqual(findClaudeProcess({ startPid: 100, platform: "linux", readProcess }), { argv: ["/usr/bin/claude", "--settings", "{}"], cwd: "/work", unknown: false });
  assert.equal(findClaudeProcess({ startPid: 80, platform: "linux", readProcess }).argv[0], "node");
  assert.deepEqual(findClaudeProcess({ startPid: 70, platform: "linux", readProcess }), { argv: null, cwd: null, unknown: false });
  assert.equal(findClaudeProcess({ platform: "darwin" }).unknown, true);
});

test("hasBypassPermissionsFlag and detectClaudeBypassLaunch: strict detection and opt-out", () => {
  assert.equal(hasBypassPermissionsFlag(["claude", "--permission-mode=bypassPermissions"]), true);
  assert.equal(hasBypassPermissionsFlag(["claude", "--permission-mode", "bypassPermissions"]), true);
  assert.equal(hasBypassPermissionsFlag(["claude", "--dangerously-skip-permissions"]), true);
  assert.equal(
    hasBypassPermissionsFlag(["claude", "--permission-mode=bypassPermissions", "--allow-dangerously-skip-permissions"]),
    true,
  );
  // --allow-dangerously-skip-permissions alone does NOT activate bypass mode.
  assert.equal(hasBypassPermissionsFlag(["claude", "--allow-dangerously-skip-permissions"]), false);
  assert.equal(hasBypassPermissionsFlag(["claude", "--permission-mode=default", "--allow-dangerously-skip-permissions"]), false);
  assert.equal(hasBypassPermissionsFlag(["claude", "--dangerously-skip-permissions", "--permission-mode=default"]), false);
  assert.equal(hasBypassPermissionsFlag(["claude", "--permission-mode=acceptEdits"]), false);
  assert.equal(hasBypassPermissionsFlag(null), false);

  const bypassProc = { argv: ["/usr/bin/claude", "--permission-mode=bypassPermissions"], cwd: "/w", unknown: false };
  const defaultProc = { argv: ["/usr/bin/claude", "--permission-mode=default"], cwd: "/w", unknown: false };
  const unknownProc = { argv: null, cwd: null, unknown: true };

  assert.equal(detectClaudeBypassLaunch({ env: {}, claudeProcess: bypassProc }), true);
  assert.equal(detectClaudeBypassLaunch({ env: { T3_PLAN_CLAUDE_AUTO_APPROVE: "auto" }, claudeProcess: bypassProc }), true);
  assert.equal(detectClaudeBypassLaunch({ env: { T3_PLAN_CLAUDE_AUTO_APPROVE: "off" }, claudeProcess: bypassProc }), false);
  assert.equal(detectClaudeBypassLaunch({ env: { T3_PLAN_CLAUDE_AUTO_APPROVE: "typo" }, claudeProcess: bypassProc }), false);
  assert.equal(detectClaudeBypassLaunch({ env: {}, claudeProcess: defaultProc }), false);
  assert.equal(detectClaudeBypassLaunch({ env: {}, claudeProcess: unknownProc }), false);
  assert.equal(detectClaudeBypassLaunch({ env: {}, claudeProcess: NO_CLAUDE }), false);
});

test("detectToolPermissionRules scopes deny/ask checks per tool without weakening Bash", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-toolrules-")));
  try {
    const cfg = path.join(root, "cfg");
    fs.mkdirSync(cfg, { recursive: true });
    fs.writeFileSync(path.join(cfg, "settings.json"), JSON.stringify({ permissions: { ask: ["WebFetch(domain:example.com)"] } }));
    const common = { env: { CLAUDE_CONFIG_DIR: cfg }, projectDir: root, platform: "freebsd", homeDir: root, claudeProcess: NO_CLAUDE };

    assert.equal(detectToolPermissionRules("WebFetch", common).blocking, true);
    assert.equal(detectToolPermissionRules("WebSearch", common).blocking, false);
    assert.equal(detectToolPermissionRules("Bash", common).blocking, false);

    // Wildcard rules block every tool.
    fs.writeFileSync(path.join(cfg, "settings.json"), JSON.stringify({ permissions: { deny: ["Web*"] } }));
    assert.equal(detectToolPermissionRules("WebSearch", common).blocking, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
