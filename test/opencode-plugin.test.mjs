import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as sandboxModule from "../shared/sandbox.mjs";
import * as guard from "../shared/shell-guard.mjs";
import { setupWithGuard } from "../opencode/plugins/t3-plan.js";

const LAUNCHER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/plan-sandbox-exec.mjs");

function createMockCtx({ repoDir, initialSessions = {}, withShellHook = false }) {
  const commands = new Map();
  const storage = new Map();
  const sessions = new Map(Object.entries(initialSessions));
  const permissionHooks = [];
  const toolHooks = [];
  const shellHooks = [];
  const calls = { switchAgent: [], prompt: [] };

  const ctx = {
    location: { directory: repoDir },
    command: {
      async transform(fn) {
        fn({
          add(cmd) {
            commands.set(cmd.name, cmd);
          },
        });
      },
    },
    storage: {
      async get(key) {
        return storage.get(key);
      },
      async set(key, value) {
        storage.set(key, value);
      },
      async remove(key) {
        storage.delete(key);
      },
    },
    session: {
      async get({ sessionID }) {
        return sessions.get(sessionID);
      },
      async switchAgent({ sessionID, agent }) {
        calls.switchAgent.push({ sessionID, agent });
        const s = sessions.get(sessionID);
        if (s) s.agent = agent;
      },
      async prompt(payload) {
        calls.prompt.push(payload);
      },
    },
    permission: {
      async hook(name, fn) {
        if (name === "evaluate") permissionHooks.push(fn);
      },
    },
    tool: {
      async hook(name, fn) {
        if (name === "execute.before") toolHooks.push(fn);
      },
    },
    ...(withShellHook
      ? {
          shell: {
            async hook(name, fn) {
              if (name === "create.before") shellHooks.push(fn);
            },
          },
        }
      : {}),
  };

  return {
    ctx,
    commands,
    storage,
    sessions,
    calls,
    async evalPermission(event) {
      for (const hook of permissionHooks) {
        await hook(event);
      }
      return event;
    },
    async evalToolBefore(event) {
      for (const hook of toolHooks) {
        await hook(event);
      }
    },
    async evalShellCreate(event) {
      for (const hook of shellHooks) {
        await hook(event);
      }
      return event;
    },
    shellHookCount: () => shellHooks.length,
  };
}

test("OpenCode plugin registers /plan, uses native plan agent, enforces read-only including full-access and subagents, and restores previous agent", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-opencode-test-"));
  const repoDir = path.join(tmpRoot, "repo");
  const planDir = path.join(tmpRoot, "opencode-plan");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(planDir, { recursive: true });

  try {
    const mock = createMockCtx({
      repoDir,
      initialSessions: {
        s1: { id: "s1", agent: "build", location: { directory: repoDir } },
        "s1-child": { id: "s1-child", agent: "general", parentID: "s1", location: { directory: repoDir } },
        s2: { id: "s2", agent: "delegado", location: { directory: repoDir } },
      },
    });

    await setupWithGuard(mock.ctx, guard, { planDir });
    const planCmd = mock.commands.get("plan");
    assert.ok(planCmd, "Expected /plan command to be registered");

    // 1. /plan design caching saves previousAgent ("build"), switches to "plan", passes task cleanly
    await planCmd.execute({
      sessionID: "s1",
      prompt: { text: "design caching" },
      delivery: "steer",
    });
    assert.equal(mock.sessions.get("s1").agent, "plan");
    assert.deepEqual(mock.calls.switchAgent.at(-1), { sessionID: "s1", agent: "plan" });
    assert.equal(mock.calls.prompt.at(-1).text, "design caching");

    // 2. /plan with empty text when starting from custom agent ("delegado")
    await planCmd.execute({ sessionID: "s2", prompt: { text: "" } });
    assert.equal(mock.sessions.get("s2").agent, "plan");
    assert.match(mock.calls.prompt.at(-1).text, /Plan mode is now active/);

    // 3. /plan status reports ACTIVE without switching agent
    const switchCountBeforeStatus = mock.calls.switchAgent.length;
    await planCmd.execute({ sessionID: "s1", prompt: { text: "status" } });
    assert.equal(mock.calls.switchAgent.length, switchCountBeforeStatus);
    assert.match(mock.calls.prompt.at(-1).text, /ACTIVE/);

    // 4. permission.hook("evaluate") enforces read-only even if effect starts as "allow" (T3 full-access)
    const denyRepoEdit = await mock.evalPermission({
      sessionID: "s1",
      agent: "plan",
      action: "edit",
      resources: ["src/cache.ts"],
      effect: "allow",
    });
    assert.equal(denyRepoEdit.effect, "deny");

    const allowPlanEdit = await mock.evalPermission({
      sessionID: "s1",
      agent: "plan",
      action: "edit",
      resources: [path.join(planDir, "caching.md")],
      effect: "allow",
    });
    assert.equal(allowPlanEdit.effect, "allow");

    const denyMutatingShell = await mock.evalPermission({
      sessionID: "s1",
      agent: "plan",
      action: "shell",
      resources: ["rm -rf dist"],
      effect: "allow",
    });
    assert.equal(denyMutatingShell.effect, "deny");

    const allowReadOnlyShell = await mock.evalPermission({
      sessionID: "s1",
      agent: "plan",
      action: "shell",
      resources: ["git status"],
      effect: "allow",
    });
    assert.equal(allowReadOnlyShell.effect, "allow");

    // 5. Child subagent spawned under a plan session is ALSO blocked from editing or mutating shell
    const denyChildEdit = await mock.evalPermission({
      sessionID: "s1-child",
      agent: "general",
      action: "edit",
      resources: ["src/cache.ts"],
      effect: "allow",
    });
    assert.equal(denyChildEdit.effect, "deny");

    // 6. tool.hook("execute.before") blocks raw mutating shell, allows read-only & plan-dir redirects
    await assert.rejects(
      () =>
        mock.evalToolBefore({
          tool: "shell",
          sessionID: "s1",
          agent: "plan",
          input: { command: "echo x > repo.txt" },
        }),
      /Plan mode is active/,
    );

    await mock.evalToolBefore({
      tool: "shell",
      sessionID: "s1",
      agent: "plan",
      input: { command: "git status" },
    });

    await mock.evalToolBefore({
      tool: "shell",
      sessionID: "s1",
      agent: "plan",
      input: { command: `echo "# Draft" > ${path.join(planDir, "draft.md")}` },
    });

    // 7. /plan off restores custom previous agent ("delegado") on s2
    await planCmd.execute({ sessionID: "s2", prompt: { text: "off" } });
    assert.equal(mock.sessions.get("s2").agent, "delegado");
    assert.match(mock.calls.prompt.at(-1).text, /Plan mode is now OFF/);

    // 8. /plan off <instructions> switches back to "build" on s1 and sends instructions directly
    await planCmd.execute({ sessionID: "s1", prompt: { text: "off implement step 1" } });
    assert.equal(mock.sessions.get("s1").agent, "build");
    assert.equal(mock.calls.prompt.at(-1).text, "implement step 1");

    // 9. Normal build session is untouched by permission.hook("evaluate")
    const normalEdit = await mock.evalPermission({
      sessionID: "s1",
      agent: "build",
      action: "edit",
      resources: ["src/cache.ts"],
      effect: "allow",
    });
    assert.equal(normalEdit.effect, "allow");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function shellEvent(command, overrides = {}) {
  return {
    command,
    cwd: "/repo",
    timeout: 0,
    shell: "/bin/bash",
    env: { PATH: "/usr/bin:/bin", HOME: "/home/u", TERM: "xterm-256color" },
    ...overrides,
  };
}

test("OpenCode Layer 2 router: routes only while Plan sessions exist, keeps command untouched, tracks sessions exactly", async () => {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-oc-l2-")));
  const repoDir = path.join(tmpRoot, "repo");
  const planDir = path.join(tmpRoot, "plan");
  const shimDir = path.join(tmpRoot, "shims");
  fs.mkdirSync(repoDir, { recursive: true });
  let clock = 1_000_000;
  const logs = [];

  try {
    const mock = createMockCtx({
      repoDir,
      withShellHook: true,
      initialSessions: {
        p1: { id: "p1", agent: "build", location: { directory: repoDir } },
        "p1-child": { id: "p1-child", agent: "general", parentID: "p1", location: { directory: repoDir } },
        b1: { id: "b1", agent: "build", location: { directory: repoDir } },
      },
    });
    const { router } = await setupWithGuard(mock.ctx, guard, {
      planDir,
      sandbox: {
        sandbox: sandboxModule,
        launcherPath: "/opt/t3-plan/scripts/plan-sandbox-exec.mjs",
        nodePath: "/usr/bin/node",
        shimDir,
        config: { mode: "auto" },
        probe: () => ({ available: true, backend: "bwrap", attempts: [] }),
        now: () => clock,
        logger: (m) => logs.push(m),
      },
    });
    assert.equal(mock.shellHookCount(), 1);
    const planCmd = mock.commands.get("plan");

    // 1. No plan sessions → spawns untouched (zero overhead for normal use).
    await mock.evalToolBefore({ tool: "shell", sessionID: "b1", agent: "build", input: { command: "make" } });
    const untouched = await mock.evalShellCreate(shellEvent("make"));
    assert.equal(untouched.shell, "/bin/bash");
    assert.equal(untouched.env.T3_PLAN_INTERNAL_SESSIONS, undefined);

    // 2. Enter /plan on p1 → its shell spawns are routed through the same-basename shim.
    await planCmd.execute({ sessionID: "p1", prompt: { text: "design" } });
    await mock.evalToolBefore({ tool: "shell", sessionID: "p1", agent: "plan", input: { command: "./sneaky.sh" } });
    const routed = await mock.evalShellCreate(shellEvent("./sneaky.sh"));
    assert.equal(routed.command, "./sneaky.sh", "command shown in T3 Code and logs stays untouched");
    assert.equal(routed.shell, path.join(shimDir, "bash"), "shim keeps the real shell basename");
    assert.equal(routed.env.T3_PLAN_INTERNAL_SESSIONS, "p1");
    assert.equal(routed.env.T3_PLAN_INTERNAL_REAL_SHELL, "/bin/bash");
    assert.equal(routed.env.T3_PLAN_INTERNAL_PLAN_DIR, planDir);
    assert.equal(routed.env.T3_PLAN_INTERNAL_MODE, "auto");
    assert.equal(routed.env.T3_PLAN_INTERNAL_NET, "allow");
    assert.equal(routed.env.T3_PLAN_INTERNAL_PID, "isolate");
    assert.match(fs.readFileSync(routed.shell, "utf8"), /--opencode-shim/);

    // 3. A child subagent of the plan session is tracked too.
    await mock.evalToolBefore({ tool: "read", sessionID: "p1-child", agent: "general", input: {} });
    assert.deepEqual(router.activeSessions().sort(), ["p1", "p1-child"]);

    // 4. Concurrent build session spawns are routed but carry the plan-only list
    //    (the shim execs the real shell for them at runtime).
    const concurrent = await mock.evalShellCreate(shellEvent("make", { shell: "/usr/bin/zsh" }));
    assert.equal(concurrent.shell, path.join(shimDir, "zsh"));
    assert.ok(!concurrent.env.T3_PLAN_INTERNAL_SESSIONS.split(",").includes("b1"));

    // 5. Idempotent: an event already pointing at a shim is not re-routed.
    const again = await mock.evalShellCreate(shellEvent("ls", { shell: path.join(shimDir, "bash") }));
    assert.equal(again.env.T3_PLAN_INTERNAL_REAL_SHELL, undefined);

    // 6. Remote environment (no local PATH/HOME) or missing env → untouched.
    const remote = await mock.evalShellCreate(shellEvent("ls", { env: { TERM: "xterm-256color", OPENCODE_TERMINAL: "1" } }));
    assert.equal(remote.shell, "/bin/bash");
    const noEnv = await mock.evalShellCreate(shellEvent("ls", { env: undefined }));
    assert.equal(noEnv.shell, "/bin/bash");

    // 7. Agent switched away from plan via the UI (no /plan off): the next tool
    //    call of that session untracks it before its own spawn.
    mock.sessions.get("p1").agent = "build";
    await mock.evalToolBefore({ tool: "shell", sessionID: "p1", agent: "build", input: { command: "make" } });
    assert.deepEqual(router.activeSessions(), ["p1-child"]);

    // 8. TTL: stale plan sessions stop routing; any new tool call re-registers them.
    clock += 16 * 60 * 1000;
    const expired = await mock.evalShellCreate(shellEvent("ls"));
    assert.equal(expired.shell, "/bin/bash");
    mock.sessions.get("p1").agent = "plan";
    await mock.evalToolBefore({ tool: "shell", sessionID: "p1", agent: "plan", input: { command: "ls" } });
    assert.equal((await mock.evalShellCreate(shellEvent("ls"))).env.T3_PLAN_INTERNAL_SESSIONS, "p1");

    // 9. /plan off forgets the session immediately.
    await planCmd.execute({ sessionID: "p1", prompt: { text: "off" } });
    assert.deepEqual(router.activeSessions(), []);
    assert.equal((await mock.evalShellCreate(shellEvent("ls"))).shell, "/bin/bash");

    // 10. Status reports the sandbox policy.
    await planCmd.execute({ sessionID: "b1", prompt: { text: "status" } });
    assert.match(mock.calls.prompt.at(-1).text, /Kernel sandbox: mode=auto.*active backend: bwrap/);
    assert.deepEqual(logs, []);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("OpenCode Layer 2 router: off mode, strict pre-check, and missing shell.hook", async () => {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-oc-strict-")));
  const repoDir = path.join(tmpRoot, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const sessions = { p: { id: "p", agent: "plan", location: { directory: repoDir } } };
  const common = { sandbox: sandboxModule, launcherPath: "/x.mjs", nodePath: "/usr/bin/node", shimDir: path.join(tmpRoot, "s") };
  const unavailable = () => ({ available: false, backend: "none", attempts: [{ backend: "bwrap", ok: false, detail: "bwrap not found" }] });

  try {
    // off: nothing routed, nothing thrown.
    const off = createMockCtx({ repoDir, withShellHook: true, initialSessions: structuredClone(sessions) });
    await setupWithGuard(off.ctx, guard, { planDir: tmpRoot, sandbox: { ...common, config: { mode: "off" } } });
    await off.evalToolBefore({ tool: "shell", sessionID: "p", agent: "plan", input: { command: "ls" } });
    assert.equal((await off.evalShellCreate(shellEvent("ls"))).shell, "/bin/bash");

    // strict + unavailable backend: refuse before anything is spawned (Layer 1 still first).
    const strict = createMockCtx({ repoDir, withShellHook: true, initialSessions: structuredClone(sessions) });
    await setupWithGuard(strict.ctx, guard, { planDir: tmpRoot, sandbox: { ...common, config: { mode: "strict" }, probe: unavailable } });
    await assert.rejects(
      () => strict.evalToolBefore({ tool: "shell", sessionID: "p", agent: "plan", input: { command: "ls" } }),
      /T3_PLAN_SANDBOX=strict.*bwrap not found/,
    );
    await assert.rejects(
      () => strict.evalToolBefore({ tool: "shell", sessionID: "p", agent: "plan", input: { command: "rm -rf x" } }),
      /Command `rm` is blocked/,
    );

    // strict + OpenCode without shell.hook: cannot sandbox → refuse.
    const legacy = createMockCtx({ repoDir, withShellHook: false, initialSessions: structuredClone(sessions) });
    await setupWithGuard(legacy.ctx, guard, { planDir: tmpRoot, sandbox: { ...common, config: { mode: "strict" }, probe: () => ({ available: true, backend: "bwrap", attempts: [] }) } });
    await assert.rejects(
      () => legacy.evalToolBefore({ tool: "shell", sessionID: "p", agent: "plan", input: { command: "ls" } }),
      /does not expose shell\.hook/,
    );

    // strict + shim directory not writable (a file blocks it) → refuse before spawning.
    const blocked = path.join(tmpRoot, "blocked-shims");
    fs.writeFileSync(blocked, "not a directory");
    const unwritable = createMockCtx({ repoDir, withShellHook: true, initialSessions: structuredClone(sessions) });
    await setupWithGuard(unwritable.ctx, guard, {
      planDir: tmpRoot,
      sandbox: { ...common, shimDir: path.join(blocked, "s"), env: { SHELL: "/bin/bash" }, config: { mode: "strict" }, probe: () => ({ available: true, backend: "bwrap", attempts: [] }) },
    });
    await assert.rejects(
      () => unwritable.evalToolBefore({ tool: "shell", sessionID: "p", agent: "plan", input: { command: "ls" } }),
      /shim directory .* is not writable/,
    );

    // strict + unshimmable shell name → refuse.
    const oddShell = createMockCtx({ repoDir, withShellHook: true, initialSessions: structuredClone(sessions) });
    await setupWithGuard(oddShell.ctx, guard, {
      planDir: tmpRoot,
      sandbox: { ...common, env: { SHELL: "/opt/my shell" }, config: { mode: "strict" }, probe: () => ({ available: true, backend: "bwrap", attempts: [] }) },
    });
    await assert.rejects(
      () => oddShell.evalToolBefore({ tool: "shell", sessionID: "p", agent: "plan", input: { command: "ls" } }),
      /cannot be shimmed/,
    );

    // auto + node missing: route() declines (static guard only) and warns once.
    const logs = [];
    const noNode = createMockCtx({ repoDir, withShellHook: true, initialSessions: structuredClone(sessions) });
    await setupWithGuard(noNode.ctx, guard, { planDir: tmpRoot, sandbox: { ...common, nodePath: null, config: { mode: "auto" }, logger: (m) => logs.push(m) } });
    await noNode.evalToolBefore({ tool: "shell", sessionID: "p", agent: "plan", input: { command: "ls" } });
    assert.equal((await noNode.evalShellCreate(shellEvent("ls"))).shell, "/bin/bash");
    await noNode.evalShellCreate(shellEvent("ls"));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /Node\.js not found/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const liveBwrap =
  process.platform === "linux" &&
  sandboxModule.probeSandboxAvailability({ config: sandboxModule.normalizeSandboxConfig({ backend: "bwrap" }) }).available;

test("OpenCode Layer 2 end-to-end: generated shim + real launcher sandbox plan sessions only", { skip: !liveBwrap && "bwrap unavailable" }, async () => {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-oc-e2e-")));
  const repoDir = path.join(tmpRoot, "repo");
  const planDir = path.join(tmpRoot, "plan");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, "sneaky.sh"), "#!/bin/sh\ntouch pwned.txt && echo WROTE\n", { mode: 0o755 });

  try {
    const mock = createMockCtx({
      repoDir,
      withShellHook: true,
      initialSessions: {
        ses_plan: { id: "ses_plan", agent: "plan", location: { directory: repoDir } },
        ses_build: { id: "ses_build", agent: "build", location: { directory: repoDir } },
      },
    });
    await setupWithGuard(mock.ctx, guard, {
      planDir,
      sandbox: { sandbox: sandboxModule, launcherPath: LAUNCHER, nodePath: process.execPath, shimDir: path.join(tmpRoot, "shims"), config: { mode: "auto" } },
    });
    await mock.evalToolBefore({ tool: "shell", sessionID: "ses_plan", agent: "plan", input: { command: "./sneaky.sh" } });
    const event = await mock.evalShellCreate(shellEvent("./sneaky.sh", { cwd: repoDir, env: { ...process.env, LC_ALL: "C", LANG: "C" } }));

    // Emulate OpenCode: the shell tool's mutator adds OPENCODE_SESSION_ID after
    // create.before, then the process is spawned as [shell, "-c", command].
    const spawnAs = (sessionID) =>
      spawnSync(event.shell, ["-c", event.command], {
        cwd: repoDir,
        env: { ...event.env, OPENCODE_SESSION_ID: sessionID },
        encoding: "utf8",
      });

    const planRun = spawnAs("ses_plan");
    assert.notEqual(planRun.status, 0);
    assert.match(planRun.stderr, /Read-only file system/);
    assert.equal(fs.existsSync(path.join(repoDir, "pwned.txt")), false);

    const buildRun = spawnAs("ses_build");
    assert.equal(buildRun.status, 0, buildRun.stderr);
    assert.equal(buildRun.stdout, "WROTE\n");
    assert.equal(fs.existsSync(path.join(repoDir, "pwned.txt")), true, "non-plan sessions run natively");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
