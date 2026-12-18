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

test("Layer 1 inspects commands passed through t3-plan's own sandbox launcher", () => {
  const opts = { cwd: "/tmp/repo", allowedWriteDir: "/tmp/plans" };
  const blocked = [
    "node /x/scripts/plan-sandbox-exec.mjs --plan-dir /x -c 'git push'",
    "'/usr/bin/node' '/x/scripts/plan-sandbox-exec.mjs' --plan-dir '/p' --shell '/bin/bash' -c 'npm install'",
    "/x/plan-sandbox-exec.mjs --plan-dir -c --shell /bin/sh -c 'rm -rf a'",
    "node --no-warnings /x/plan-sandbox-exec.mjs --opencode-shim -- +o nomatch -c 'gh pr create'",
    "plan-sandbox-exec -c 'echo x > /tmp/repo/file'",
  ];
  for (const command of blocked) {
    assert.equal(evaluateShellCommand(command, opts).blocked, true, `expected blocked: ${command}`);
  }
  assert.equal(
    evaluateShellCommand("'/usr/bin/node' '/x/plan-sandbox-exec.mjs' --plan-dir '/p' --shell '/bin/bash' -c 'git status'", opts).blocked,
    false,
  );
  assert.equal(evaluateShellCommand("node app.js -c 'rm -rf x'", opts).blocked, false, "unrelated node scripts are not misread");
});

test("isAutoApprovableReadOnly: conservative read-only subset confined to the workspace", async () => {
  const { isAutoApprovableReadOnly } = await import("../shared/shell-guard.mjs");
  const opts = { cwd: "/home/u/repo", readDirs: ["/home/u/.claude/plans"] };
  const yes = [
    "ls", "ls -la src", "git status", "git log --oneline -5", "git diff HEAD~1 -- src/a.ts",
    'rg -n "foo bar" src', "cat README.md | head -20", 'find . -name "*.ts" -type f', "wc -l src/*.ts 2>/dev/null",
    "git --no-pager log | head", "grep -rn TODO . && echo done", "pwd; ls", "jq .name package.json",
    "sort data.txt | uniq -c", "cat /home/u/repo/a.txt", "cat /home/u/.claude/plans/p.md", "git log -p --stat",
  ];
  const no = [
    "ls /etc", "cat ~/.ssh/id_rsa", "cat ../secret", "./build.sh", "make", "git push", "git -c core.pager=sh log",
    "git -C /tmp status", "git diff --output=x", "git grep -O foo", "git grep -iO foo", "git branch -D x", "git help log",
    "find . -exec rm {} ;", "find . -delete", "find . -fprint out", "sort -o out.txt in", "sort -uo out in", "uniq a b",
    "tree -o out", "tree -ao out", "rg --pre ./x foo", "date -s now", "file -C x", "echo $HOME", "cat $(ls)", "ls > out.txt",
    "ls &", "FOO=1 ls", "awk 1 a", "node -e 1", "npm test", "bash -c ls", "ls\nrm x", "cat <a", "curl x",
    "ls (x)", "echo \\x", "", "   ", "ls --color=/etc/x",
  ];
  for (const c of yes) assert.equal(isAutoApprovableReadOnly(c, opts), true, `expected auto-approvable: ${c}`);
  for (const c of no) assert.equal(isAutoApprovableReadOnly(c, opts), false, `expected NOT auto-approvable: ${JSON.stringify(c)}`);

  // sed only in its pure line-range print form.
  for (const c of ["sed -n 10,50p src/a.ts", "sed -n '10,50p' a b", "sed -n 1p"]) assert.equal(isAutoApprovableReadOnly(c, opts), true, c);
  for (const c of ["sed -n 1w out a", "sed 1p a", "sed -n -e 1p a", "sed -i 1d a", "sed -n 1e a", "sed -n '1,$p' a"]) {
    assert.equal(isAutoApprovableReadOnly(c, opts), false, c);
  }

  // restrictPaths:false — paths no longer matter, write/exec capability still does.
  const anyPath = { cwd: "/home/u/repo", restrictPaths: false };
  for (const c of ["ls /etc", "cat ~/.bashrc", "cat ../x", "git log -- /other"]) assert.equal(isAutoApprovableReadOnly(c, anyPath), true, c);
  for (const c of ["sort -o out in", "git -C /tmp status", "./x.sh", "ls > out"]) assert.equal(isAutoApprovableReadOnly(c, anyPath), false, c);
});

test("isAutoApprovableReadOnly: allows quoted regexes, benign redirections before operators, and blocks quoted expansions", async () => {
  const { isAutoApprovableReadOnly } = await import("../shared/shell-guard.mjs");
  const opts = { cwd: "/home/u/repo", restrictPaths: false };

  const yes = [
    // Quoted BRE/ERE regex metacharacters (`\|`, `\.`, `\b`, `\s`, `\"`, `(`, `)`, `{`, `}`, `=>`, literal `$`)
    'grep -n "budget\\|Budget" src/screens/this_month.rs | head -40',
    'grep -n "\\.field-error" -A12 styles/components/controls.css | head -40',
    'grep -n "^test(\\|^test\\.describe\\|^  test(" e2e/tests/02.mjs | head -30',
    'grep -n "ChevronRight\\|Tag =>\\|Tag," src/ui/icon.rs | head -20',
    'grep -rn "suggest-row\\|class=\\"suggest\\|\\"suggest" src --include=*.rs | head',
    'sed -n 40,80p .cargo/mutants.toml | grep -v "^#" | grep -v "^\\s*#"',
    'grep -n "foo$" src/a.rs',
    'grep -n "^a$\\|^b$" src/a.rs',
    'grep -n "foo{1,3}" src/a.rs',
    'grep -n "!important" styles/a.css',
    "grep -n '$(foo)' src/a.ts",
    "echo 'literal `backticks` and $HOME'",
    'echo "escaped \\$HOME and \\`backticks\\`"',
    // Benign redirections followed by `;`, `|`, `&&`, `||`, or whitespace
    'ls src/screens/ && ls src/screens/settings* 2>/dev/null; grep -rln "a\\|b" src | head; ls .plans/*/ 2>/dev/null | head -50',
    'ls styles* 2> /dev/null | head -20',
    'ls src/ 2>&1; echo ok',
    'ls src/ &>/dev/null && echo ok',
    // Multi-line pure read-only commands
    'ls src/\ngrep -n "foo\\|bar" src/a.rs',
    // Safe read-only git subcommands and modern utilities
    "git branch",
    "git branch --show-current",
    "git branch -a",
    "git stash list",
    "git remote -v",
    "git tag -l",
    "git worktree list",
    'fd "\\.rs$" src',
    "printenv PATH",
    "[ -f README.md ] && cat README.md",
  ];

  const no = [
    // Expansions & substitutions inside double quotes must STILL be rejected
    'echo "$(rm -rf /)"',
    'echo "`rm -rf /`"',
    'echo "foo\\\\$(rm -rf /)"',
    'echo "$\\\n(rm -rf /)"',
    'echo "$HOME"',
    'echo "${PATH}"',
    'echo "$1"',
    'grep "$PAT" src/a.rs',
    // Unclosed quotes / trailing escape
    'grep "foo src/a.rs',
    "grep 'foo src/a.rs",
    'echo "foo\\',
    // Non-/dev/null redirections (including attached to tokens, chained, or arbitrary fds)
    "ls src/ 2>/dev/null2",
    "ls src/ >/tmp/out",
    "ls src/ 2>err.txt",
    "ls src/ >&err.txt",
    "ls src/ 2>; echo hi",
    "echo foo>bar",
    "echo foo&>bar",
    "echo foo&>>/tmp/out",
    'echo "2">out',
    "ls src/ 2>/dev/null>out",
    "ls src/ >2>/dev/null",
    "echo hi >&3",
    "echo hi 1>&9",
    // Unquoted dangerous tokens
    "cat <(ls)",
    "cat <<EOF\nhi\nEOF",
    "ls {a,b}",
    "! grep -q foo bar",
    // Mutating flags (including attached short-option values)
    "sort -o/tmp/out README.md",
    "fd -x rm {} src",
    "fd -x/bin/sh src",
    "fd --exec-batch rm src",
    "printf -v OUT hello",
    "printf -vOUT hello",
    "git diff --ext-diff",
    "git branch new-branch",
    "git stash pop",
    "git tag v1.0.0",
    "git remote add origin x",
    "git worktree add ../wt",
  ];

  for (const c of yes) assert.equal(isAutoApprovableReadOnly(c, opts), true, `expected auto-approvable: ${c}`);
  for (const c of no) assert.equal(isAutoApprovableReadOnly(c, opts), false, `expected NOT auto-approvable: ${JSON.stringify(c)}`);
});
