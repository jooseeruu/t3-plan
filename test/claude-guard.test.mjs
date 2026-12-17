import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { handleHookPayload } from "../claude/hooks/plan-guard.mjs";

test("Claude hook lifecycle: no-op outside /plan, multi-turn lock, card unlock, /plan off, SessionEnd", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-claude-test-"));
  const stateDir = path.join(tmpRoot, "state");
  const plansDir = path.join(tmpRoot, "plans");
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(plansDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const opts = { stateDir, plansDir, now: 1_700_000_000_000 };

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

    // 6. Bash read-only allowed, mutating denied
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
