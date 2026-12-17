import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateShellCommand, isPathInsideDir, parsePlanArgs } from "../shared/shell-guard.mjs";

test("parsePlanArgs handles empty, tasks, status, and off/exit cleanly", () => {
  assert.deepEqual(parsePlanArgs(""), { action: "enter", task: "" });
  assert.deepEqual(parsePlanArgs("   "), { action: "enter", task: "" });
  assert.deepEqual(parsePlanArgs("design auth flow"), { action: "enter", task: "design auth flow" });
  assert.deepEqual(parsePlanArgs("turn off dark mode"), { action: "enter", task: "turn off dark mode" });
  assert.deepEqual(parsePlanArgs("status"), { action: "status" });
  assert.deepEqual(parsePlanArgs("  STATUS  "), { action: "status" });
  assert.deepEqual(parsePlanArgs("status check please"), { action: "enter", task: "status check please" });
  assert.deepEqual(parsePlanArgs("off"), { action: "off", instructions: "" });
  assert.deepEqual(parsePlanArgs("OFF   implement step 1"), { action: "off", instructions: "implement step 1" });
  assert.deepEqual(parsePlanArgs("exit now"), { action: "off", instructions: "now" });

  assert.deepEqual(parsePlanArgs("/plan", { stripSlashPrefix: true }), { action: "enter", task: "" });
  assert.deepEqual(parsePlanArgs("/plan   off apply it", { stripSlashPrefix: true }), {
    action: "off",
    instructions: "apply it",
  });
  assert.equal(parsePlanArgs("hello world", { stripSlashPrefix: true }), null);
});

test("isPathInsideDir blocks traversal, sibling prefixes, and symlink escapes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-path-test-"));
  try {
    const allowed = path.join(tmpRoot, "plans");
    const sibling = path.join(tmpRoot, "plans-evil");
    const outside = path.join(tmpRoot, "outside");
    fs.mkdirSync(allowed, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const escapeLink = path.join(allowed, "escape-link");
    fs.symlinkSync(outside, escapeLink);

    assert.equal(isPathInsideDir(path.join(allowed, "my-plan.md"), allowed, tmpRoot), true);
    assert.equal(isPathInsideDir(path.join(allowed, "nested", "new.md"), allowed, tmpRoot), true);
    assert.equal(isPathInsideDir(allowed, allowed, tmpRoot), false);
    assert.equal(isPathInsideDir(path.join(allowed, "..", "outside", "a.md"), allowed, tmpRoot), false);
    assert.equal(isPathInsideDir(path.join(sibling, "a.md"), allowed, tmpRoot), false);
    assert.equal(isPathInsideDir(path.join(escapeLink, "pwn.md"), allowed, tmpRoot), false);
    assert.equal(isPathInsideDir("", allowed, tmpRoot), false);
    assert.equal(isPathInsideDir("plans/relative.md", allowed, tmpRoot), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("isPathInsideDir expands tilde paths", () => {
  const plansDir = path.join(os.homedir(), ".claude", "plans");
  assert.equal(isPathInsideDir("~/.claude/plans/demo.md", plansDir), true);
  assert.equal(isPathInsideDir("~/.claude/settings.json", plansDir), false);
});

test("evaluateShellCommand allows read-only inspection and plan-dir writes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-shell-ok-"));
  const plansDir = path.join(tmpRoot, "plans");
  fs.mkdirSync(plansDir, { recursive: true });

  try {
    const allowedCommands = [
      "ls -la",
      'rg "rm -rf" src/',
      'grep ">" README.md',
      "git status",
      "git -C /tmp/repo diff HEAD",
      "git log -n 5",
      "git branch",
      "git branch --show-current",
      "git stash list",
      'find src -name "*.ts"',
      "cat file.txt | head -n 20",
      "echo ok > /dev/null",
      "ls -la 2>&1",
      `cat > ${path.join(plansDir, "my-plan.md")}`,
      `echo "# Plan" | tee ${path.join(plansDir, "my-plan.md")}`,
      `cat << 'EOF' > ${path.join(plansDir, "heredoc.md")}\n# Plan\nNever run rm -rf /\nEOF`,
      "gh pr list",
      'node -e "console.log(1 + 1)"',
      'python3 -c "import json; print(json.dumps({\'ok\': True}))"',
      "command -v git",
    ];

    for (const cmd of allowedCommands) {
      const res = evaluateShellCommand(cmd, { cwd: tmpRoot, allowedWriteDir: plansDir });
      assert.equal(res.blocked, false, `Expected allowed command to pass: ${cmd} -> ${res.reason}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("evaluateShellCommand blocks mutating commands and out-of-plan writes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-shell-deny-"));
  const plansDir = path.join(tmpRoot, "plans");
  fs.mkdirSync(plansDir, { recursive: true });

  try {
    const blockedCommands = [
      "rm -f foo",
      "mv a b",
      "cp a b",
      "touch x",
      "mkdir foo",
      "sed -i 's/a/b/' file",
      "echo hi > out.txt",
      "echo hi >> out.txt",
      "cat a | tee out.txt",
      "git add .",
      "git commit -m x",
      "git push",
      "git checkout -b x",
      "git reset --hard",
      "git branch -D foo",
      "npm install lodash",
      "pip install requests",
      "sudo ls",
      'bash -c "rm foo"',
      "find . -delete",
      "find . -exec rm {} +",
      "printf 'a\n' | xargs rm",
      `python3 -c "open('a.txt','w').write('x')"`,
      `node -e "require('fs').writeFileSync('a.txt', 'hi')"`,
      "gh pr create --title x",
      "gh api repos/o/r/issues -X POST -f title=hi",
    ];

    for (const cmd of blockedCommands) {
      const res = evaluateShellCommand(cmd, { cwd: tmpRoot, allowedWriteDir: plansDir });
      assert.equal(res.blocked, true, `Expected mutating command to be blocked: ${cmd}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
