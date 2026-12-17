import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLAN_AGENT = "plan";
const DEFAULT_BUILD_AGENT = "build";
const STORAGE_PREFIX = "t3-plan:session:";
const MAX_ANCESTOR_DEPTH = 5;

export function getDefaultOpenCodePlanDir() {
  return path.join(os.homedir(), ".opencode", "plan");
}

async function loadSharedGuard() {
  const realFile = fs.realpathSync(fileURLToPath(import.meta.url));
  const guardPath = path.resolve(path.dirname(realFile), "../../shared/shell-guard.mjs");
  return import(pathToFileURL(guardPath).href);
}

async function getSession(ctx, sessionID) {
  if (!sessionID || typeof ctx.session?.get !== "function") {
    return null;
  }
  try {
    const res = await ctx.session.get({ sessionID });
    return res?.data ?? res ?? null;
  } catch {
    return null;
  }
}

async function resolvePlanSession(ctx, sessionID, directAgent) {
  let cwd = ctx.location?.directory || process.cwd();
  if (!sessionID) {
    return { inPlan: directAgent === PLAN_AGENT, cwd };
  }

  const visited = new Set();
  let currentId = sessionID;
  let inPlan = directAgent === PLAN_AGENT;
  let foundCwd = false;

  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && currentId && !visited.has(currentId); depth += 1) {
    visited.add(currentId);
    const session = await getSession(ctx, currentId);
    if (!session) break;

    if (!foundCwd && typeof session.location?.directory === "string" && session.location.directory.trim()) {
      cwd = session.location.directory;
      foundCwd = true;
    }

    if (session.agent === PLAN_AGENT) {
      inPlan = true;
    }

    if (inPlan && foundCwd) {
      break;
    }

    currentId = session.parentID;
  }

  return { inPlan, cwd };
}

function collectShellCommands(event) {
  const commands = [];
  if (Array.isArray(event.resources)) {
    for (const resource of event.resources) {
      if (typeof resource === "string" && resource.trim()) {
        commands.push(resource);
      }
    }
  }
  if (typeof event.metadata?.command === "string" && event.metadata.command.trim()) {
    commands.push(event.metadata.command);
  }
  return commands;
}

export async function setupWithGuard(ctx, guard, options = {}) {
  const { parsePlanArgs, isPathInsideDir, evaluateShellCommand } = guard;
  const planDir = options.planDir || getDefaultOpenCodePlanDir();

  await ctx.command.transform((commands) => {
    commands.add({
      name: "plan",
      description: "Switch to OpenCode's native Plan agent ([task] | off [instructions] | status)",
      async execute(invocation) {
        const sessionID = invocation?.sessionID;
        const prompt = invocation?.prompt ?? {};
        const delivery = invocation?.delivery;
        const parsed = parsePlanArgs(prompt.text ?? "");
        const storageKey = `${STORAGE_PREFIX}${sessionID}`;

        if (parsed.action === "status") {
          const session = await getSession(ctx, sessionID);
          const saved = await ctx.storage.get(storageKey);
          const active = session?.agent === PLAN_AGENT;
          const activeAgent = session?.agent ?? "unknown";
          const returnAgent = saved?.previousAgent ?? DEFAULT_BUILD_AGENT;
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: `[t3-plan] Status check — Plan mode is currently ${active ? "ACTIVE" : "INACTIVE"} (active agent: '${activeAgent}', saved return agent: '${returnAgent}', native plan directory: ${planDir}). Report this status concisely to the user in one or two lines without modifying any files or changing modes.`,
            delivery,
          });
          return;
        }

        if (parsed.action === "off") {
          const [saved, session] = await Promise.all([
            ctx.storage.get(storageKey),
            getSession(ctx, sessionID),
          ]);
          const targetAgent =
            saved?.previousAgent && saved.previousAgent !== PLAN_AGENT
              ? saved.previousAgent
              : DEFAULT_BUILD_AGENT;

          if (session?.agent !== targetAgent) {
            await ctx.session.switchAgent({ sessionID, agent: targetAgent });
          }
          await ctx.storage.remove(storageKey);

          const text = parsed.instructions
            ? parsed.instructions
            : `[t3-plan] Plan mode is now OFF (switched back to native agent '${targetAgent}'). Briefly confirm that you are back in execution mode and wait for my next instruction without making any edits yet.`;

          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text,
            delivery,
          });
          return;
        }

        // parsed.action === "enter"
        const session = await getSession(ctx, sessionID);
        if (session?.agent && session.agent !== PLAN_AGENT) {
          await ctx.storage.set(storageKey, {
            previousAgent: session.agent,
            enteredAt: Date.now(),
          });
        }
        if (session?.agent !== PLAN_AGENT) {
          await ctx.session.switchAgent({ sessionID, agent: PLAN_AGENT });
        }

        const text =
          parsed.task ||
          "Plan mode is now active. Review the current conversation context and either begin planning or ask what I want to plan.";

        await ctx.session.prompt({
          ...prompt,
          sessionID,
          text,
          delivery,
        });
      },
    });
  });

  await ctx.permission.hook("evaluate", async (event) => {
    if (!event || event.effect === "deny") {
      return;
    }

    const { inPlan, cwd } = await resolvePlanSession(ctx, event.sessionID, event.agent);
    if (!inPlan) {
      return;
    }

    if (event.action === "edit") {
      const resources = Array.isArray(event.resources) ? event.resources : [];
      const allInsidePlanDir =
        resources.length > 0 && resources.every((resource) => isPathInsideDir(resource, planDir, cwd));
      if (!allInsidePlanDir) {
        event.effect = "deny";
        event.message = `[t3-plan] Plan mode is active: modifying files outside ${planDir} is blocked. Run /plan off to return to execution mode.`;
      }
      return;
    }

    if (event.action === "shell") {
      const candidates = collectShellCommands(event);
      for (const cmd of candidates) {
        const verdict = evaluateShellCommand(cmd, { cwd, allowedWriteDir: planDir });
        if (verdict.blocked) {
          event.effect = "deny";
          event.message = `[t3-plan] Plan mode is active: ${verdict.reason} Run /plan off to return to execution mode.`;
          return;
        }
      }
    }
  });

  await ctx.tool.hook("execute.before", async (event) => {
    if (!event || event.tool !== "shell" || typeof event.input?.command !== "string") {
      return;
    }

    const { inPlan, cwd } = await resolvePlanSession(ctx, event.sessionID, event.agent);
    if (!inPlan) {
      return;
    }

    const verdict = evaluateShellCommand(event.input.command, { cwd, allowedWriteDir: planDir });
    if (verdict.blocked) {
      throw new Error(
        `[t3-plan] Plan mode is active: ${verdict.reason} Run /plan off to return to execution mode.`,
      );
    }
  });
}

export default {
  id: "t3-plan",
  async setup(ctx) {
    const guard = await loadSharedGuard();
    await setupWithGuard(ctx, guard);
  },
};
