import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as guard from "../shared/shell-guard.mjs";
import { setupWithGuard } from "../opencode/plugins/t3-plan.js";

function createMockCtx({ repoDir, initialSessions = {} }) {
  const commands = new Map();
  const storage = new Map();
  const sessions = new Map(Object.entries(initialSessions));
  const permissionHooks = [];
  const toolHooks = [];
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
