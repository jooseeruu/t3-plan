import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleHookPayload } from "../claude/hooks/plan-guard.mjs";
import { buildClaudeWrappedCommand } from "../shared/sandbox.mjs";

const SANDBOX_DEFAULTS = Object.freeze({
  config: { mode: "auto" },
  nodePath: "/usr/bin/node",
  launcherPath: "/opt/t3-plan/scripts/plan-sandbox-exec.mjs",
  shell: "/bin/bash",
  probe: () => ({ available: true, backend: "bwrap", attempts: [{ backend: "bwrap", ok: true, detail: "ok" }] }),
  permissionGate: () => ({ rules: [], unknownSources: [], blocking: false }),
});

const BLOCKING_GATE = () => ({
  rules: [{ source: "/home/u/.claude/settings.json", kind: "deny", rule: "Bash(whoami:*)" }],
  unknownSources: [],
  blocking: true,
});

test("Claude hook lifecycle: no-op outside /plan, multi-turn lock, card unlock, /plan off, SessionEnd", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-claude-test-"));
  const stateDir = path.join(tmpRoot, "state");
  const plansDir = path.join(tmpRoot, "plans");
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(plansDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const opts = { stateDir, plansDir, now: 1_700_000_000_000, sandbox: SANDBOX_DEFAULTS };

  try {
    // 1. Non-plan session: completely untouched
    const normalPrompt = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "sess-normal", prompt: "fix typo", cwd: repoDir },
      opts,
    );
    assert.deepEqual(normalPrompt, {});

    const normalWrite = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-normal",
        tool_name: "Write",
        tool_input: { file_path: path.join(repoDir, "app.js"), content: "x" },
        cwd: repoDir,
      },
      opts,
    );
    assert.deepEqual(normalWrite, {});

    const normalBash = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-normal",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /tmp/nonexistent" },
        cwd: repoDir,
      },
      opts,
    );
    assert.deepEqual(normalBash, {});

    // 2. Enter /plan
    const enterRes = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "sess-plan", prompt: "/plan build auth", cwd: repoDir },
      opts,
    );
    assert.match(enterRes.hookSpecificOutput.additionalContext, /ACTIVE/);
    assert.match(enterRes.hookSpecificOutput.additionalContext, /EnterPlanMode/);
    assert.match(enterRes.hookSpecificOutput.additionalContext, /ExitPlanMode/);

    // 3. Follow-up turn without /plan stays locked and reminds EnterPlanMode
    const followUp = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "sess-plan", prompt: "also consider OAuth", cwd: repoDir },
      opts,
    );
    assert.match(followUp.hookSpecificOutput.additionalContext, /STILL ACTIVE/);
    assert.match(followUp.hookSpecificOutput.additionalContext, /EnterPlanMode/);

    // 4. Write inside plansDir is allowed
    const allowPlanWrite = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-plan",
        tool_name: "Write",
        tool_input: { file_path: path.join(plansDir, "auth-plan.md"), content: "# Plan" },
        cwd: repoDir,
      },
      opts,
    );
    assert.deepEqual(allowPlanWrite, {});

    // 5. Write/Edit/MultiEdit/NotebookEdit outside plansDir are denied
    for (const [toolName, input] of [
      ["Write", { file_path: path.join(repoDir, "auth.js") }],
      ["Edit", { file_path: path.join(repoDir, "auth.js") }],
      ["MultiEdit", { file_path: path.join(repoDir, "auth.js") }],
      ["NotebookEdit", { notebook_path: path.join(repoDir, "nb.ipynb") }],
    ]) {
      const denyWrite = handleHookPayload(
        {
          hook_event_name: "PreToolUse",
          session_id: "sess-plan",
          tool_name: toolName,
          tool_input: input,
          cwd: repoDir,
        },
        opts,
      );
      assert.equal(denyWrite.hookSpecificOutput.permissionDecision, "deny", `Expected ${toolName} outside plansDir denied`);
    }

    // 6. Bash read-only allowed untouched (Claude's native read-only handling), mutating denied
    const allowGitStatus = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-plan",
        tool_name: "Bash",
        tool_input: { command: "git status" },
        cwd: repoDir,
      },
      opts,
    );
    assert.deepEqual(allowGitStatus, {});
    const wrappedScript = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-plan",
        tool_name: "Bash",
        tool_input: { command: "make check" },
        cwd: repoDir,
      },
      opts,
    );
    assert.equal(wrappedScript.hookSpecificOutput.permissionDecision, undefined);
    assert.equal(
      wrappedScript.hookSpecificOutput.updatedInput.command,
      buildClaudeWrappedCommand({ ...SANDBOX_DEFAULTS, config: { mode: "auto", backend: "auto", network: "allow", pidNamespace: "isolate" }, planDir: plansDir, command: "make check" }),
    );

    for (const cmd of ["git commit -m x", "echo hi > app.js"]) {
      const denyBash = handleHookPayload(
        {
          hook_event_name: "PreToolUse",
          session_id: "sess-plan",
          tool_name: "Bash",
          tool_input: { command: cmd },
          cwd: repoDir,
        },
        opts,
      );
      assert.equal(denyBash.hookSpecificOutput.permissionDecision, "deny", `Expected Bash '${cmd}' denied`);
    }

    // 7. /plan status reports ACTIVE without clearing lock
    const statusRes = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "sess-plan", prompt: "/plan status", cwd: repoDir },
      opts,
    );
    assert.match(statusRes.hookSpecificOutput.additionalContext, /ACTIVE/);

    // 8. T3 Code native card approval unlocks automatically
    const cardApproval = handleHookPayload(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "sess-plan",
        prompt: "PLEASE IMPLEMENT THIS PLAN:\n1. Add auth",
        cwd: repoDir,
      },
      opts,
    );
    assert.match(cardApproval.hookSpecificOutput.additionalContext, /now OFF/);

    const writeAfterCard = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-plan",
        tool_name: "Write",
        tool_input: { file_path: path.join(repoDir, "auth.js") },
        cwd: repoDir,
      },
      opts,
    );
    assert.deepEqual(writeAfterCard, {});

    // 9. Re-enter /plan then exit with /plan off <instructions>
    handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "sess-plan", prompt: "/plan", cwd: repoDir },
      opts,
    );
    const offWithInstr = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "sess-plan", prompt: "/plan off apply step 1", cwd: repoDir },
      opts,
    );
    assert.match(offWithInstr.hookSpecificOutput.additionalContext, /now OFF/);
    assert.match(offWithInstr.hookSpecificOutput.additionalContext, /apply step 1/);

    const writeAfterOff = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "sess-plan",
        tool_name: "Write",
        tool_input: { file_path: path.join(repoDir, "auth.js") },
        cwd: repoDir,
      },
      opts,
    );
    assert.deepEqual(writeAfterOff, {});

    // 10. SessionEnd removes lock and prunes >7d stale lock files
    handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "sess-plan-2", prompt: "/plan test", cwd: repoDir },
      opts,
    );
    const stalePath = path.join(stateDir, "old-session.json");
    fs.writeFileSync(stalePath, JSON.stringify({ active: true }), "utf8");
    const eightDaysAgo = new Date(opts.now - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stalePath, eightDaysAgo, eightDaysAgo);

    handleHookPayload({ hook_event_name: "SessionEnd", session_id: "sess-plan-2" }, opts);
    assert.equal(fs.existsSync(path.join(stateDir, "sess-plan-2.json")), false);
    assert.equal(fs.existsSync(stalePath), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Claude hook Layer 2: wraps plan-mode Bash in the kernel sandbox with passthrough permissions", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-claude-l2-"));
  const stateDir = path.join(tmpRoot, "state");
  const plansDir = path.join(tmpRoot, "plans");
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(plansDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const base = { stateDir, plansDir, now: 1_700_000_000_000 };
  const withSandbox = (sandboxOverrides = {}) => ({ ...base, sandbox: { ...SANDBOX_DEFAULTS, ...sandboxOverrides } });
  const pre = (command, opts, extra = {}) =>
    handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "s-l2",
        tool_name: extra.tool_name ?? "Bash",
        tool_input: { command, ...extra.tool_input },
        cwd: repoDir,
      },
      opts,
    );
  const fullConfig = (overrides = {}) => ({ mode: "auto", backend: "auto", network: "allow", pidNamespace: "isolate", ...overrides });

  try {
    // Outside /plan nothing is wrapped.
    assert.deepEqual(pre("./build.sh", withSandbox()), {});

    const enter = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "s-l2", prompt: "/plan", cwd: repoDir },
      withSandbox(),
    );
    assert.match(enter.hookSpecificOutput.additionalContext, /kernel read-only sandbox/);
    assert.match(enter.hookSpecificOutput.additionalContext, /does not persist between Bash calls/);

    // 1. Allowed command → updatedInput with canonical wrapper; other fields preserved; no permissionDecision.
    const res = pre("./build.sh --fast", withSandbox(), {
      tool_input: { timeout: 60000, description: "build", run_in_background: false },
    });
    const out = res.hookSpecificOutput;
    assert.equal(out.hookEventName, "PreToolUse");
    assert.equal(out.permissionDecision, undefined, "must not escalate privileges");
    assert.equal(out.permissionDecisionReason, undefined);
    assert.equal(out.updatedInput.timeout, 60000);
    assert.equal(out.updatedInput.description, "build");
    assert.equal(out.updatedInput.run_in_background, false);
    const expected = buildClaudeWrappedCommand({ ...SANDBOX_DEFAULTS, config: fullConfig(), planDir: plansDir, command: "./build.sh --fast" });
    assert.equal(out.updatedInput.command, expected);

    // 2. Already canonical → not wrapped twice (non-read-only → untouched).
    assert.deepEqual(pre(expected, withSandbox()), {});

    // 2b. Read-only utilities (cannot write or run programs) are left to Claude untouched,
    //     so native Plan mode keeps auto-approving them; the hook never emits "allow".
    for (const readOnly of [
      "git log --oneline -5 | head -3",
      "ls -la",
      "cat /etc/hostname",
      "rg -n TODO src",
      "sed -n '10,40p' src/a.ts",
      'grep -n "budget\\|Budget" src/a.rs | head -40',
      'ls src/ 2>/dev/null; grep -n "Tag =>\\|\\.field-error" src/a.rs | head -20',
      'sed -n 40,80p .cargo/mutants.toml | grep -v "^#" | grep -v "^\\s*#"',
    ]) {
      assert.deepEqual(pre(readOnly, withSandbox()), {}, readOnly);
    }
    for (const other of ["./build.sh", "npm test", "python3 helper.py", "sed -n '1w out' a", "cat a > b"]) {
      const res = pre(other, withSandbox());
      if (res.hookSpecificOutput) {
        assert.notEqual(res.hookSpecificOutput.permissionDecision, "allow", other);
      }
    }
    assert.match(pre("python3 helper.py", withSandbox()).hookSpecificOutput.updatedInput.command, /plan-sandbox-exec\.mjs/);

    // 2c. Permission rules present → never wrap (rewriting would hide the command from them).
    assert.deepEqual(pre("whoami", withSandbox({ permissionGate: BLOCKING_GATE })), {});
    assert.deepEqual(pre("./build.sh", withSandbox({ permissionGate: BLOCKING_GATE })), {});
    const strictGate = pre("./build.sh", withSandbox({ config: { mode: "strict" }, permissionGate: BLOCKING_GATE }));
    assert.equal(strictGate.hookSpecificOutput.permissionDecision, "deny");
    assert.match(strictGate.hookSpecificOutput.permissionDecisionReason, /bypass Claude Code permission rules.*deny Bash\(whoami:\*\)/);
    // Read-only utilities never need the sandbox: never refused, even in strict mode.
    assert.deepEqual(pre("ls -la", withSandbox({ config: { mode: "strict" }, permissionGate: BLOCKING_GATE })), {});
    const noBackend = () => ({ available: false, backend: "none", attempts: [] });
    assert.deepEqual(pre("rg TODO src", withSandbox({ config: { mode: "strict" }, probe: noBackend })), {});
    assert.equal(pre("./build.sh", withSandbox({ config: { mode: "strict" }, probe: noBackend })).hookSpecificOutput.permissionDecision, "deny");
    // Layer 1 still applies with rules present.
    assert.equal(pre("git push", withSandbox({ permissionGate: BLOCKING_GATE })).hookSpecificOutput.permissionDecision, "deny");
    const gatedNotes = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "s-l2", prompt: "next step", cwd: repoDir },
      withSandbox({ permissionGate: BLOCKING_GATE }),
    );
    assert.match(gatedNotes.hookSpecificOutput.additionalContext, /NOT kernel-sandboxed/);
    const gatedStatus = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "s-l2", prompt: "/plan status", cwd: repoDir },
      withSandbox({ permissionGate: BLOCKING_GATE }),
    );
    assert.match(gatedStatus.hookSpecificOutput.additionalContext, /Not applied to Bash in this session.*deny Bash\(whoami:\*\)/);

    // 3. Canonical form does not bypass Layer 1 for the inner command.
    const wrappedPush = buildClaudeWrappedCommand({ ...SANDBOX_DEFAULTS, config: fullConfig(), planDir: plansDir, command: "git push" });
    assert.equal(pre(wrappedPush, withSandbox()).hookSpecificOutput.permissionDecision, "deny");

    // 4. Model-crafted launcher call with a writable repo as "plan dir" → wrapped again (outer sandbox wins).
    const crafted = buildClaudeWrappedCommand({ ...SANDBOX_DEFAULTS, config: fullConfig(), planDir: repoDir, command: "make" });
    const craftedRes = pre(crafted, withSandbox());
    assert.equal(
      craftedRes.hookSpecificOutput.updatedInput.command,
      buildClaudeWrappedCommand({ ...SANDBOX_DEFAULTS, config: fullConfig(), planDir: plansDir, command: crafted }),
    );

    // 5. Layer 1 still denies obvious mutations before any wrapping.
    assert.equal(pre("npm install left-pad", withSandbox()).hookSpecificOutput.permissionDecision, "deny");

    // 6. T3_PLAN_SANDBOX=off → Layer 1 only.
    assert.deepEqual(pre("./build.sh", withSandbox({ config: { mode: "off" } })), {});

    // 7. strict + no backend → deny with explanation; strict + backend → wrapped with --mode 'strict'.
    const unavailable = () => ({ available: false, backend: "none", attempts: [{ backend: "bwrap", ok: false, detail: "bwrap not found" }] });
    const strictDeny = pre("./build.sh", withSandbox({ config: { mode: "strict" }, probe: unavailable }));
    assert.equal(strictDeny.hookSpecificOutput.permissionDecision, "deny");
    assert.match(strictDeny.hookSpecificOutput.permissionDecisionReason, /T3_PLAN_SANDBOX=strict.*bwrap not found/);
    const strictOk = pre("./build.sh", withSandbox({ config: { mode: "strict", network: "deny" } }));
    assert.match(strictOk.hookSpecificOutput.updatedInput.command, / --mode 'strict' --net 'deny' -c '\.\/build\.sh'$/);

    // 8. PowerShell stays on Layer 1 only; empty commands are untouched.
    assert.deepEqual(pre("Get-ChildItem", withSandbox(), { tool_name: "PowerShell" }), {});
    assert.deepEqual(pre("   ", withSandbox()), {});

    // 9. Invalid policy values are surfaced and fail closed.
    const typo = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "s-l2", prompt: "keep going", cwd: repoDir },
      withSandbox({ config: { mode: "stirct" } }),
    );
    assert.match(typo.hookSpecificOutput.additionalContext, /Sandbox policy warning.*T3_PLAN_SANDBOX="stirct".*strict/);

    // 10. /plan status reports sandbox state.
    const status = handleHookPayload(
      { hook_event_name: "UserPromptSubmit", session_id: "s-l2", prompt: "/plan status", cwd: repoDir },
      withSandbox(),
    );
    assert.match(status.hookSpecificOutput.additionalContext, /Kernel sandbox: mode=auto.*Active backend: bwrap/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const liveBwrap =
  process.platform === "linux" &&
  (await import("../shared/sandbox.mjs")).probeSandboxAvailability({
    config: { mode: "auto", backend: "bwrap", network: "allow", pidNamespace: "isolate", warnings: [] },
  }).available;

test("Claude hook Layer 2 end-to-end: the rewritten command, run like Claude's Bash tool, cannot write the repo", { skip: !liveBwrap && "bwrap unavailable" }, async () => {
  const { spawnSync } = await import("node:child_process");
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-claude-e2e-")));
  const stateDir = path.join(tmpRoot, "state");
  const plansDir = path.join(tmpRoot, "plans");
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(plansDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "sneaky.sh"), "#!/bin/sh\ntouch pwned.txt && echo SNEAKY_WROTE\n", { mode: 0o755 });
  // Real defaults: real node, real launcher, real shell, env-derived (default) policy.
  const opts = {
    stateDir,
    plansDir,
    now: Date.now(),
    sandbox: { config: { mode: "auto" }, permissionGate: () => ({ rules: [], unknownSources: [], blocking: false }) },
  };
  try {
    handleHookPayload({ hook_event_name: "UserPromptSubmit", session_id: "e2e", prompt: "/plan", cwd: repoDir }, opts);
    const res = handleHookPayload(
      { hook_event_name: "PreToolUse", session_id: "e2e", tool_name: "Bash", tool_input: { command: "./sneaky.sh" }, cwd: repoDir },
      opts,
    );
    const wrapped = res.hookSpecificOutput.updatedInput.command;
    // Claude Code evaluates the command string with `eval '<cmd>'` in the tracked cwd.
    const { shellSingleQuote } = await import("../shared/sandbox.mjs");
    const run = spawnSync("/bin/bash", ["-c", `eval ${shellSingleQuote(wrapped)}`], {
      cwd: repoDir,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", LANG: "C" },
    });
    assert.notEqual(run.status, 0);
    assert.doesNotMatch(run.stdout, /SNEAKY_WROTE/);
    assert.match(run.stderr, /Read-only file system/);
    assert.equal(fs.existsSync(path.join(repoDir, "pwned.txt")), false);

    const planWrite = handleHookPayload(
      {
        hook_event_name: "PreToolUse",
        session_id: "e2e",
        tool_name: "Bash",
        tool_input: { command: `printf '# p\\n' > ${path.join(plansDir, "plan.md")} && echo WROTE` },
        cwd: repoDir,
      },
      opts,
    );
    // Layer 1 allows redirects into the plan dir; Layer 2 keeps it writable.
    const run2 = spawnSync("/bin/bash", ["-c", planWrite.hookSpecificOutput.updatedInput.command], { cwd: repoDir, encoding: "utf8" });
    assert.equal(run2.status, 0, run2.stderr);
    assert.equal(fs.readFileSync(path.join(plansDir, "plan.md"), "utf8"), "# p\n");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
