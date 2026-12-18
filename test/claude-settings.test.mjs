import assert from "node:assert/strict";
import test from "node:test";
import { hasClaudeHooks, installClaudeHooks, uninstallClaudeHooks } from "../scripts/claude-settings.mjs";

const HOOK_PATH = "/home/user/Proyectos/t3-plan/claude/hooks/plan-guard.mjs";

test("installClaudeHooks preserves existing settings & SessionStart, is idempotent, and uninstalls cleanly", () => {
  const original = {
    env: { MCP_TOOL_TIMEOUT: "960000" },
    permissions: { defaultMode: "dontAsk" },
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: "[ -z \"$CLAUDE_ENV_FILE\" ] || echo 'export DISABLE_TELEMETRY=1' >> \"$CLAUDE_ENV_FILE\"",
            },
          ],
        },
      ],
    },
    language: "Español",
    remoteControlAtStartup: true,
  };

  assert.equal(hasClaudeHooks(original, HOOK_PATH), false);

  const installedOnce = installClaudeHooks(original, HOOK_PATH);
  assert.equal(hasClaudeHooks(installedOnce, HOOK_PATH), true);
  assert.deepEqual(installedOnce.env, original.env);
  assert.deepEqual(installedOnce.permissions, original.permissions);
  assert.equal(installedOnce.language, "Español");
  assert.equal(installedOnce.remoteControlAtStartup, true);
  assert.deepEqual(installedOnce.hooks.SessionStart, original.hooks.SessionStart);

  // Idempotent on second run
  const installedTwice = installClaudeHooks(installedOnce, HOOK_PATH);
  assert.deepEqual(installedTwice, installedOnce);
  assert.equal(installedTwice.hooks.UserPromptSubmit.length, 1);
  assert.equal(installedTwice.hooks.PreToolUse.length, 1);
  assert.equal(installedTwice.hooks.PermissionRequest.length, 1);
  assert.equal(installedTwice.hooks.SessionEnd.length, 1);

  // Clean uninstall restores original structure
  const uninstalled = uninstallClaudeHooks(installedTwice, HOOK_PATH);
  assert.equal(hasClaudeHooks(uninstalled, HOOK_PATH), false);
  assert.deepEqual(uninstalled, original);
});

test("installClaudeHooks and uninstallClaudeHooks handle empty settings object", () => {
  const installed = installClaudeHooks({}, HOOK_PATH);
  assert.equal(hasClaudeHooks(installed, HOOK_PATH), true);

  const uninstalled = uninstallClaudeHooks(installed, HOOK_PATH);
  assert.deepEqual(uninstalled, {});
});
