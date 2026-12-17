import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as sandbox from "../shared/sandbox.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = path.join(repoRoot, "scripts", "plan-sandbox-exec.mjs");
const LANDLOCK_SRC = path.join(repoRoot, "sandbox", "linux", "t3-plan-landlock.c");

const bwrapAvailable =
  process.platform === "linux" &&
  sandbox.probeSandboxAvailability({ config: sandbox.normalizeSandboxConfig({ backend: "bwrap" }) }).available;
const ccPath = process.platform === "linux" ? sandbox.findExecutable("cc") ?? sandbox.findExecutable("gcc") : null;

function makeTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// Force untranslated error messages (EROFS/EACCES text) regardless of the host locale.
const STABLE_LOCALE = { LC_ALL: "C", LANG: "C", LANGUAGE: "" };

function runLauncher(args, { cwd, env = {} } = {}) {
  const res = spawnSync(process.execPath, [LAUNCHER, ...args], {
    cwd,
    env: { ...process.env, ...STABLE_LOCALE, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: res.status, signal: res.signal, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Async variant: keeps this process's event loop free (needed when the test itself hosts a server). */
function runLauncherAsync(args, { cwd, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [LAUNCHER, ...args], {
      cwd,
      env: { ...process.env, ...STABLE_LOCALE, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("shellSingleQuote round-trips arbitrary strings through a real POSIX shell", () => {
  const samples = ["", "plain", "it's", "a'b'c", "'", "''", "$HOME", "`id`", '"x"', "a\nb", "back\\slash", "tab\there", "!event", "ñandú", "*", "--flag", "x'; rm -rf / #"];
  for (const value of samples) {
    const res = spawnSync("/bin/sh", ["-c", `printf '%s' ${sandbox.shellSingleQuote(value)}`], { encoding: "utf8" });
    assert.equal(res.stdout, value, `round-trip failed for ${JSON.stringify(value)}`);
  }
});

test("getSandboxConfig: defaults, case-insensitivity, and restrictive fallback for invalid values", () => {
  const defaults = sandbox.getSandboxConfig({});
  assert.deepEqual(
    { mode: defaults.mode, backend: defaults.backend, network: defaults.network, pidNamespace: defaults.pidNamespace },
    { mode: "auto", backend: "auto", network: "allow", pidNamespace: "isolate" },
  );
  assert.deepEqual(defaults.warnings, []);

  const explicit = sandbox.getSandboxConfig({
    T3_PLAN_SANDBOX: " STRICT ",
    T3_PLAN_SANDBOX_BACKEND: "Landlock",
    T3_PLAN_SANDBOX_NET: "deny",
    T3_PLAN_SANDBOX_PID: "host",
  });
  assert.equal(explicit.mode, "strict");
  assert.equal(explicit.backend, "landlock");
  assert.equal(explicit.network, "deny");
  assert.equal(explicit.pidNamespace, "host");

  const typos = sandbox.getSandboxConfig({
    T3_PLAN_SANDBOX: "of",
    T3_PLAN_SANDBOX_BACKEND: "bwarp",
    T3_PLAN_SANDBOX_NET: "alow",
    T3_PLAN_SANDBOX_PID: "hots",
  });
  assert.equal(typos.mode, "strict", "a typo in the mode must fail closed");
  assert.equal(typos.backend, "auto");
  assert.equal(typos.network, "deny");
  assert.equal(typos.pidNamespace, "isolate");
  assert.equal(typos.warnings.length, 4);
});

test("isWithin handles siblings that merely share a prefix", () => {
  assert.equal(sandbox.isWithin("/tmp", "/tmp"), true);
  assert.equal(sandbox.isWithin("/tmp/a/b", "/tmp"), true);
  assert.equal(sandbox.isWithin("/tmpfoo", "/tmp"), false);
  assert.equal(sandbox.isWithin("/tmp/../etc", "/tmp"), false);
  assert.equal(sandbox.isWithin("/home/u/..cache", "/home/u"), true);
  assert.equal(sandbox.isWithin("/home", "/home/u"), false);
});

test("resolvePlanDir: missing → null, symlink → realpath, dangerous roots rejected", () => {
  const root = makeTmp("t3-plan-plandir-");
  try {
    assert.equal(sandbox.resolvePlanDir(path.join(root, "missing")), null);
    assert.equal(sandbox.resolvePlanDir(""), null);
    const real = path.join(root, "real");
    fs.mkdirSync(real);
    fs.symlinkSync(real, path.join(root, "link"));
    assert.equal(sandbox.resolvePlanDir(path.join(root, "link")), real);
    const file = path.join(root, "file");
    fs.writeFileSync(file, "x");
    assert.throws(() => sandbox.resolvePlanDir(file), /not a directory/);
    assert.throws(() => sandbox.resolvePlanDir("/"), /Refusing/);
    assert.throws(() => sandbox.resolvePlanDir(root, { homeDir: path.join(root, "real") }), /contains your home/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("buildBwrapArgs: isolation flags, /tmp cwd re-exposure, plan dir and socket mask ordering", () => {
  const base = sandbox.buildBwrapArgs({ cwd: "/home/u/repo" });
  assert.deepEqual(base, [
    "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
    "--setenv", "TMPDIR", "/tmp", "--chdir", "/home/u/repo",
  ]);

  const hostPidNoNet = sandbox.buildBwrapArgs({ cwd: "/home/u/repo", pidNamespace: "host", network: "deny" });
  assert.ok(!hostPidNoNet.includes("--unshare-pid"));
  assert.ok(hostPidNoNet.includes("--unshare-net"));

  const full = sandbox.buildBwrapArgs({
    cwd: "/tmp/x/repo",
    planDir: "/tmp/x/plans",
    maskPaths: ["/run/docker.sock", "/tmp/hidden.sock", "/tmp/x/repo/inner.sock"],
  });
  const tail = full.slice(full.indexOf("--tmpfs"));
  assert.deepEqual(tail, [
    "--tmpfs", "/tmp",
    "--ro-bind", "/tmp/x/repo", "/tmp/x/repo",
    "--bind", "/tmp/x/plans", "/tmp/x/plans",
    "--ro-bind", "/dev/null", "/run/docker.sock",
    "--ro-bind", "/dev/null", "/tmp/x/repo/inner.sock",
    "--setenv", "TMPDIR", "/tmp",
    "--chdir", "/tmp/x/repo",
  ]);
  assert.throws(() => sandbox.buildBwrapArgs({ cwd: "relative" }), /absolute cwd/);
});

test("Landlock and Seatbelt argument builders", () => {
  assert.deepEqual(sandbox.buildLandlockArgs({ planDir: "/p", tmpDir: "/t" }), [
    "--rw", "/p", "--rw", "/t",
    "--rw-file", "/dev/null", "--rw-file", "/dev/zero", "--rw-file", "/dev/full", "--rw-file", "/dev/tty",
    "--scope-signals",
  ]);
  const ll = sandbox.buildLandlockArgs({ tmpDir: "/t", network: "deny", pidNamespace: "host" });
  assert.ok(ll.includes("--deny-tcp"));
  assert.ok(!ll.includes("--scope-signals"));
  assert.ok(!ll.includes("/p"));
  assert.throws(() => sandbox.buildLandlockArgs({}), /tmpDir/);

  const profile = sandbox.buildSeatbeltProfile({ hasPlanDir: true });
  assert.match(profile, /^\(version 1\)\n\(allow default\)\n\(deny file-write\*\)/);
  assert.match(profile, /\(param "T3_PLAN_PLAN_DIR"\)/);
  assert.doesNotMatch(sandbox.buildSeatbeltProfile({ hasPlanDir: false }), /T3_PLAN_PLAN_DIR/);
  assert.match(sandbox.buildSeatbeltProfile({ network: "deny" }), /\(deny network\*\)/);
  const sbArgs = sandbox.buildSeatbeltArgs({ planDir: "/p q'", tmpDir: "/t" });
  assert.deepEqual(sbArgs.slice(2), ["-D", "T3_PLAN_TMP_DIR=/t", "-D", "T3_PLAN_PLAN_DIR=/p q'"]);
});

test("backend candidates per platform", () => {
  const auto = sandbox.normalizeSandboxConfig({});
  assert.deepEqual(sandbox.getBackendCandidates(auto, "linux"), ["bwrap", "landlock"]);
  assert.deepEqual(sandbox.getBackendCandidates(auto, "darwin"), ["seatbelt"]);
  assert.deepEqual(sandbox.getBackendCandidates(auto, "win32"), []);
  assert.deepEqual(sandbox.getBackendCandidates(sandbox.normalizeSandboxConfig({ backend: "landlock" }), "linux"), ["landlock"]);
  assert.equal(sandbox.buildBackendPrefix("seatbelt", { config: auto, cwd: "/", tmpDir: "/t", platform: "linux" }).ok, false);
  assert.equal(sandbox.buildBackendPrefix("bwrap", { config: auto, cwd: "/", platform: "darwin" }).ok, false);
});

test("canonical Claude wrapper: deterministic build, strict parse, tamper rejection", () => {
  const params = {
    nodePath: "/usr/bin/node",
    launcherPath: "/home/u/t3-plan/scripts/plan-sandbox-exec.mjs",
    planDir: "/home/u/.claude/plans",
    shell: "/bin/bash",
    config: sandbox.normalizeSandboxConfig({}),
  };
  const tricky = `echo "it's" '$HOME' \`id\` && printf 'a\\nb' | cat <<'EOF'\nx'y\nEOF`;
  const wrapped = sandbox.buildClaudeWrappedCommand({ ...params, command: tricky });
  assert.ok(wrapped.startsWith("'/usr/bin/node' '/home/u/t3-plan/scripts/plan-sandbox-exec.mjs' --plan-dir '/home/u/.claude/plans' --shell '/bin/bash' -c '"));
  const parsed = sandbox.parseClaudeWrappedCommand(wrapped);
  assert.equal(parsed.command, tricky);
  assert.equal(sandbox.isCanonicalWrappedCommand(wrapped, params), true);

  // Non-default policy flags round-trip.
  const strictCfg = sandbox.normalizeSandboxConfig({ mode: "strict", network: "deny", pidNamespace: "host", backend: "landlock" });
  const strictWrapped = sandbox.buildClaudeWrappedCommand({ ...params, config: strictCfg, command: "ls" });
  assert.match(strictWrapped, / --mode 'strict' --backend 'landlock' --net 'deny' --pid 'host' -c 'ls'$/);
  assert.deepEqual(sandbox.parseClaudeWrappedCommand(strictWrapped).config, {
    mode: "strict", backend: "landlock", network: "deny", pidNamespace: "host",
  });
  assert.equal(sandbox.isCanonicalWrappedCommand(strictWrapped, params), false, "policy mismatch is not canonical");

  // Any deviation from the exact canonical bytes is rejected.
  const tampered = [
    `${wrapped} `,
    `${wrapped}; touch x`,
    wrapped.replace("--plan-dir", "--plan-dirx"),
    wrapped.replace("--shell '/bin/bash'", "--shell /bin/bash"),
    wrapped.replace("-c '", "--mode 'auto' -c '"),
    wrapped.replace("plan-sandbox-exec.mjs", "evil.mjs"),
    wrapped.replace(" --plan-dir", "  --plan-dir"),
    `${strictWrapped.replace(" -c 'ls'", " --mode 'strict' -c 'ls'")}`,
  ];
  for (const candidate of tampered) {
    assert.equal(sandbox.parseClaudeWrappedCommand(candidate), null, `should reject: ${candidate}`);
  }
  assert.equal(
    sandbox.isCanonicalWrappedCommand(sandbox.buildClaudeWrappedCommand({ ...params, planDir: "/home/u/repo", command: "ls" }), params),
    false,
    "a different (writable) plan dir must never be trusted",
  );
});

test("container socket candidates and live socket detection", () => {
  const candidates = sandbox.getContainerSocketCandidates(
    { XDG_RUNTIME_DIR: "/run/user/1234", DOCKER_HOST: "unix:///srv/docker.sock", CONTAINER_HOST: "tcp://x:1" },
    1234,
  );
  assert.ok(candidates.includes("/var/run/docker.sock"));
  assert.ok(candidates.includes("/run/user/1234/podman/podman.sock"));
  assert.ok(candidates.includes("/srv/docker.sock"));
  assert.ok(!candidates.some((c) => c.includes("tcp://")));

  const dir = makeTmp("t3s-");
  const sockPath = path.join(dir, "d.sock");
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.listen(sockPath, () => {
      try {
        fs.symlinkSync(sockPath, path.join(dir, "alias.sock"));
        fs.writeFileSync(path.join(dir, "regular"), "");
        const found = sandbox.resolveExistingSockets([path.join(dir, "alias.sock"), sockPath, path.join(dir, "regular"), path.join(dir, "none")]);
        assert.deepEqual(found, [sockPath]);
        server.close(() => {
          fs.rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      } catch (err) {
        server.close();
        reject(err);
      }
    });
  });
});

test("probeBackendPrefix interprets spawn results", () => {
  const prefix = { file: "/x/bwrap", args: ["--a"], env: {} };
  let seen = null;
  const ok = sandbox.probeBackendPrefix(prefix, {
    cwd: "/",
    spawnSyncImpl: (file, args) => {
      seen = [file, ...args];
      return { status: 0, stderr: "" };
    },
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(seen.slice(0, 3), ["/x/bwrap", "--a", "--"]);
  assert.deepEqual(
    sandbox.probeBackendPrefix(prefix, { cwd: "/", spawnSyncImpl: () => ({ status: 1, stderr: "line1\nbwrap: No permissions\n" }) }),
    { ok: false, detail: "bwrap: No permissions" },
  );
  assert.equal(
    sandbox.probeBackendPrefix(prefix, { cwd: "/", spawnSyncImpl: () => ({ error: new Error("ENOENT") }) }).detail,
    "ENOENT",
  );
});

test("stripInternalEnv removes only T3_PLAN_INTERNAL_* variables", () => {
  assert.deepEqual(
    sandbox.stripInternalEnv({ PATH: "/bin", T3_PLAN_INTERNAL_SESSIONS: "s", T3_PLAN_SANDBOX: "strict", T3_PLAN_INTERNAL_REAL_SHELL: "/bin/sh" }),
    { PATH: "/bin", T3_PLAN_SANDBOX: "strict" },
  );
});

test("OpenCode shim: same basename, idempotent, pass-through for non-plan sessions, sandbox for plan sessions", () => {
  const dir = makeTmp("t3-plan-shim-");
  try {
    const fakeNode = path.join(dir, "fake-node");
    fs.writeFileSync(fakeNode, '#!/bin/sh\nprintf "LAUNCHER %s\\n" "$*"\nenv | grep -c "^T3_PLAN_INTERNAL_" || true\n', { mode: 0o755 });
    const fakeShell = path.join(dir, "real", "bash");
    fs.mkdirSync(path.dirname(fakeShell));
    fs.writeFileSync(fakeShell, '#!/bin/sh\nprintf "REAL %s\\n" "$*"\nenv | grep -c "^T3_PLAN_INTERNAL_" || true\n', { mode: 0o755 });
    const shimDir = path.join(dir, "shims");

    const shimPath = sandbox.ensureOpenCodeShim({ realShell: fakeShell, shimDir, nodePath: fakeNode, launcherPath: "/opt/l.mjs" });
    assert.equal(shimPath, path.join(shimDir, "bash"));
    const mtime = fs.statSync(shimPath).mtimeMs;
    assert.equal(sandbox.ensureOpenCodeShim({ realShell: fakeShell, shimDir, nodePath: fakeNode, launcherPath: "/opt/l.mjs" }), shimPath);
    assert.equal(fs.statSync(shimPath).mtimeMs, mtime, "unchanged shim must not be rewritten");
    assert.equal(sandbox.ensureOpenCodeShim({ realShell: "/bin/..", shimDir, nodePath: fakeNode, launcherPath: "/x" }), null);
    assert.equal(sandbox.ensureOpenCodeShim({ realShell: "/bin/-x", shimDir, nodePath: fakeNode, launcherPath: "/x" }), null);

    const baseEnv = {
      PATH: process.env.PATH,
      T3_PLAN_INTERNAL_SESSIONS: "ses_plan,ses_other_plan",
      T3_PLAN_INTERNAL_REAL_SHELL: fakeShell,
      T3_PLAN_INTERNAL_PLAN_DIR: "/p",
    };
    const run = (env) => spawnSync(shimPath, ["+o", "nomatch", "-c", "echo 'hi there'"], { env, encoding: "utf8" }).stdout;

    assert.equal(run({ ...baseEnv, OPENCODE_SESSION_ID: "ses_build" }), "REAL +o nomatch -c echo 'hi there'\n0\n");
    assert.equal(run({ ...baseEnv, OPENCODE_SESSION_ID: "ses_plan" }), "LAUNCHER /opt/l.mjs --opencode-shim -- +o nomatch -c echo 'hi there'\n3\n");
    assert.equal(run({ ...baseEnv, OPENCODE_SESSION_ID: "ses_pla" }), "REAL +o nomatch -c echo 'hi there'\n0\n", "prefix of a plan id must not match");
    assert.equal(run({ ...baseEnv, OPENCODE_SESSION_ID: "*" }), "REAL +o nomatch -c echo 'hi there'\n0\n", "glob characters are literal");
    assert.match(run({ ...baseEnv }), /^LAUNCHER /, "missing session id fails safe into the sandbox");

    // Changed launcher path → shim content refreshed atomically.
    sandbox.ensureOpenCodeShim({ realShell: fakeShell, shimDir, nodePath: fakeNode, launcherPath: "/opt/new.mjs" });
    assert.match(fs.readFileSync(shimPath, "utf8"), /'\/opt\/new\.mjs' --opencode-shim/);
    assert.deepEqual(fs.readdirSync(shimDir), ["bash"], "no temp files left behind");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("launcher CLI rejects malformed arguments", () => {
  for (const args of [[], ["--bogus"], ["--plan-dir"], ["-c"], ["-c", "a", "b"], ["--plan-dir", "a", "--plan-dir", "b", "-c", "x"], ["--opencode-shim", "x"], ["--probe", "--nope"]]) {
    const res = runLauncher(args);
    assert.equal(res.status, 2, `expected usage error for ${JSON.stringify(args)}: ${res.stderr}`);
  }
  assert.equal(runLauncher(["--help"]).status, 0);
});

// ---------------------------------------------------------------------------
// Live kernel integration (bubblewrap)
// ---------------------------------------------------------------------------

test("bwrap: indirect writes are blocked by the kernel, plan dir writable, /tmp ephemeral, exact quoting and exit codes", { skip: !bwrapAvailable && "bwrap unavailable" }, () => {
  const root = makeTmp("t3-plan-live-");
  try {
    const repo = path.join(root, "repo");
    const plans = path.join(root, "plans");
    fs.mkdirSync(repo);
    fs.mkdirSync(plans);
    fs.writeFileSync(path.join(repo, "sneaky.sh"), "#!/bin/sh\ntouch pwned.txt\n", { mode: 0o755 });
    fs.writeFileSync(path.join(repo, "helper.py"), "open('py-pwned.txt', 'w').write('x')\n");
    fs.writeFileSync(path.join(repo, "helper.cjs"), "require('fs').writeFileSync('node-pwned.txt', 'x')\n");
    fs.writeFileSync(path.join(repo, "Makefile"), "all:\n\ttouch make-pwned.txt\n");
    const base = ["--plan-dir", plans, "--shell", "/bin/bash"];

    for (const [cmd, artifact] of [
      ["./sneaky.sh", "pwned.txt"],
      ["python3 helper.py", "py-pwned.txt"],
      [`${JSON.stringify(process.execPath)} helper.cjs`, "node-pwned.txt"],
      ["make", "make-pwned.txt"],
    ]) {
      if (cmd === "make" && !sandbox.findExecutable("make")) continue;
      if (cmd.startsWith("python3") && !sandbox.findExecutable("python3")) continue;
      const res = runLauncher([...base, "-c", cmd], { cwd: repo });
      assert.notEqual(res.status, 0, `${cmd} should fail inside the sandbox`);
      assert.match(res.stderr, /Read-only file system|EROFS|Permission denied/i, `${cmd}: ${res.stderr}`);
      assert.equal(fs.existsSync(path.join(repo, artifact)), false, `${artifact} must not exist on the host`);
    }

    const planWrite = runLauncher([...base, "-c", `echo '# plan' > ${sandbox.shellSingleQuote(path.join(plans, "p.md"))}`], { cwd: repo });
    assert.equal(planWrite.status, 0, planWrite.stderr);
    assert.equal(fs.readFileSync(path.join(plans, "p.md"), "utf8"), "# plan\n");

    const marker = `t3-plan-eph-${process.pid}-${Date.now()}`;
    const tmpRes = runLauncher([...base, "-c", `echo hi > /tmp/${marker} && cat /tmp/${marker} && printf '%s' "$TMPDIR"`], { cwd: repo });
    assert.equal(tmpRes.status, 0, tmpRes.stderr);
    assert.equal(tmpRes.stdout, "hi\n/tmp");
    assert.equal(fs.existsSync(path.join("/tmp", marker)), false, "sandbox /tmp must not persist on the host");

    const quoting = runLauncher([...base, "-c", `X="a b"; printf '%s|%s\\n' "$X" 'it'"'"'s'; cat <<EOF\nheredoc $X\nEOF\nexit 7`], { cwd: repo });
    assert.equal(quoting.status, 7);
    assert.equal(quoting.stdout, "a b|it's\nheredoc a b\n");

    const reads = runLauncher([...base, "-c", "cat sneaky.sh && git --version >/dev/null && echo READ_OK"], { cwd: repo });
    assert.equal(reads.status, 0, reads.stderr);
    assert.match(reads.stdout, /READ_OK/);

    const internalLeak = runLauncher([...base, "-c", "env | grep -c '^T3_PLAN_INTERNAL_' || true"], {
      cwd: repo,
      env: { T3_PLAN_INTERNAL_SESSIONS: "leak" },
    });
    assert.equal(internalLeak.stdout.trim(), "0", "internal variables must not reach the command");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bwrap: container daemon sockets are masked; PID isolation hides host processes", { skip: !bwrapAvailable && "bwrap unavailable" }, async () => {
  const root = makeTmp("t3s-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  // Inside the (read-only re-exposed) working directory, so it is reachable unless masked.
  const sockPath = path.join(repo, "d.sock");
  const server = net.createServer((conn) => conn.end("DAEMON"));
  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const connectScript = `node -e "const s=require('net').connect(process.argv[1]);s.on('data',d=>{console.log('REACHED',String(d));process.exit(0)});s.on('error',e=>{console.log('MASKED',e.code);process.exit(0)})" ${sandbox.shellSingleQuote(sockPath)}`;
    // Control: without masking (socket not declared as a daemon socket) it is reachable through the RO mount.
    const control = await runLauncherAsync(["--shell", "/bin/bash", "-c", connectScript], { cwd: repo, env: { DOCKER_HOST: "" } });
    assert.match(control.stdout, /REACHED DAEMON/, `control must reach the socket: ${control.stdout}${control.stderr}`);
    const res = await runLauncherAsync(["--plan-dir", root, "--shell", "/bin/bash", "-c", connectScript], {
      cwd: repo,
      env: { DOCKER_HOST: `unix://${sockPath}` },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /MASKED/, `daemon socket must be masked, got: ${res.stdout}`);

    const pidRes = runLauncher(["--plan-dir", root, "--shell", "/bin/bash", "-c", `kill -0 ${process.pid} 2>/dev/null && echo VISIBLE || echo HIDDEN`], { cwd: repo });
    assert.equal(pidRes.stdout.trim(), "HIDDEN");
    const hostPid = runLauncher(["--plan-dir", root, "--shell", "/bin/bash", "--pid", "host", "-c", `kill -0 ${process.pid} 2>/dev/null && echo VISIBLE || echo HIDDEN`], { cwd: repo });
    assert.equal(hostPid.stdout.trim(), "VISIBLE");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("bwrap: --net deny isolates TCP, default allows it", { skip: !bwrapAvailable && "bwrap unavailable" }, async () => {
  const server = net.createServer((conn) => conn.end("PONG"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const script = `node -e "const s=require('net').connect(${port},'127.0.0.1');s.on('data',()=>{console.log('NET_OK');process.exit(0)});s.on('error',e=>{console.log('NET_BLOCKED',e.code);process.exit(0)})"`;
    const allowed = await runLauncherAsync(["--shell", "/bin/bash", "-c", script], { cwd: os.homedir() });
    assert.match(allowed.stdout, /NET_OK/, allowed.stderr);
    const denied = await runLauncherAsync(["--shell", "/bin/bash", "--net", "deny", "-c", script], { cwd: os.homedir() });
    assert.match(denied.stdout, /NET_BLOCKED/, denied.stderr);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("bwrap: SIGTERM to the launcher tears down the sandboxed process tree", { skip: !bwrapAvailable && "bwrap unavailable" }, async () => {
  const marker = `${31 + (process.pid % 1000) / 1000}`;
  const child = spawn(process.execPath, [LAUNCHER, "--shell", "/bin/bash", "-c", `sleep ${marker} & sleep ${marker}; wait`], {
    cwd: os.homedir(),
    stdio: "ignore",
  });
  await new Promise((resolve) => setTimeout(resolve, 800));
  const started = Date.now();
  child.kill("SIGTERM");
  const result = await new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  assert.ok(Date.now() - started < 5000, "launcher must exit promptly");
  assert.ok(result.signal === "SIGTERM" || result.code === 143, `unexpected exit ${JSON.stringify(result)}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const leftovers = spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" });
  assert.equal(leftovers.stdout.trim(), "", "no orphaned sandboxed processes");
});

test("strict mode fails closed (exit 126) when the requested backend is unavailable; auto falls back visibly", () => {
  const cwd = os.homedir();
  const strict = runLauncher(["--shell", "/bin/sh", "--mode", "strict", "--backend", "seatbelt", "-c", "echo SHOULD_NOT_RUN"], { cwd });
  if (process.platform !== "darwin") {
    assert.equal(strict.status, 126);
    assert.doesNotMatch(strict.stdout, /SHOULD_NOT_RUN/);
    assert.match(strict.stderr, /Kernel sandbox required/);

    const auto = runLauncher(["--shell", "/bin/sh", "--backend", "seatbelt", "-c", "echo RAN"], { cwd });
    assert.equal(auto.status, 0);
    assert.equal(auto.stdout, "RAN\n");
    assert.match(auto.stderr, /static guard only/);
  }
  const off = runLauncher(["--shell", "/bin/sh", "--mode", "off", "-c", "echo OFF"], { cwd });
  assert.equal(off.stdout, "OFF\n");
});

test("launcher refuses a plan dir that would make $HOME writable", () => {
  const res = runLauncher(["--plan-dir", os.homedir(), "--shell", "/bin/sh", "-c", "echo NO"], { cwd: os.homedir() });
  assert.equal(res.status, 126);
  assert.doesNotMatch(res.stdout, /NO/);
});

// ---------------------------------------------------------------------------
// Live kernel integration (Landlock helper compiled on the fly)
// ---------------------------------------------------------------------------

test("landlock helper: builds warning-free and enforces read-only via the launcher", { skip: !ccPath && "no C compiler" }, () => {
  const root = makeTmp("t3-plan-ll-");
  try {
    const bin = path.join(root, "t3-plan-landlock");
    const build = spawnSync(ccPath, ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-Wpedantic", "-o", bin, LANDLOCK_SRC], { encoding: "utf8" });
    assert.equal(build.status, 0, build.stderr);
    const probe = spawnSync(bin, ["--probe"], { encoding: "utf8" });
    if (probe.status !== 0) {
      // Kernel without Landlock: nothing more to verify here.
      return;
    }
    assert.ok(Number(probe.stdout.trim()) >= 1);

    const repo = path.join(root, "repo");
    const plans = path.join(root, "plans");
    fs.mkdirSync(repo);
    fs.mkdirSync(plans);
    fs.writeFileSync(path.join(repo, "sneaky.sh"), "#!/bin/sh\ntouch pwned.txt\n", { mode: 0o755 });
    const env = { T3_PLAN_LANDLOCK_BIN: bin };
    const base = ["--plan-dir", plans, "--shell", "/bin/bash", "--backend", "landlock", "--mode", "strict"];

    const blocked = runLauncher([...base, "-c", "./sneaky.sh"], { cwd: repo, env });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /Permission denied/);
    assert.equal(fs.existsSync(path.join(repo, "pwned.txt")), false);

    const ok = runLauncher([...base, "-c", `echo plan > ${sandbox.shellSingleQuote(path.join(plans, "ll.md"))} && echo tmp > "$TMPDIR/x" && cat "$TMPDIR/x" && echo "$TMPDIR"`], { cwd: repo, env });
    assert.equal(ok.status, 0, ok.stderr);
    const [, tmpLine] = ok.stdout.trim().split("\n");
    assert.equal(fs.readFileSync(path.join(plans, "ll.md"), "utf8"), "plan\n");
    assert.match(tmpLine, /t3-plan-/);
    assert.equal(fs.existsSync(tmpLine), false, "private TMPDIR is removed after the command");

    const exitCode = runLauncher([...base, "-c", "exit 9"], { cwd: repo, env });
    assert.equal(exitCode.status, 9);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
