import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLAN_AGENT = "plan";
const DEFAULT_BUILD_AGENT = "build";
const STORAGE_PREFIX = "t3-plan:session:";
const MAX_ANCESTOR_DEPTH = 5;
// A plan session stays "routable" for this long after its last tool call.
// Safe to expire: every shell spawn of a session is preceded by an
// execute.before of that same session, which refreshes the entry.
const PLAN_SESSION_TTL_MS = 15 * 60 * 1000;
const STRICT_PROBE_TTL_MS = 60 * 1000;

export function getDefaultOpenCodePlanDir() {
  return path.join(os.homedir(), ".opencode", "plan");
}

function getRealPluginDir() {
  return path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
}

async function loadSharedModules() {
  const dir = getRealPluginDir();
  const [guard, sandbox] = await Promise.all([
    import(pathToFileURL(path.resolve(dir, "../../shared/shell-guard.mjs")).href),
    import(pathToFileURL(path.resolve(dir, "../../shared/sandbox.mjs")).href),
  ]);
  return { guard, sandbox, launcherPath: path.resolve(dir, "../../scripts/plan-sandbox-exec.mjs") };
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

function describeAttempts(result) {
  const attempts = Array.isArray(result?.attempts) ? result.attempts : [];
  if (attempts.length === 0) return "no backend supported on this platform";
  return attempts.map((a) => `${a.backend}: ${a.ok ? "ok" : a.detail}`).join("; ");
}

/**
 * Layer 2 router for OpenCode.
 *
 * OpenCode's `shell.hook("create.before")` event carries no session ID, and it
 * runs before the shell tool injects OPENCODE_SESSION_ID into the environment.
 * So while any session is in Plan mode, shell spawns are routed through a shim
 * that has the same basename as the real shell (keeping OpenCode's argument
 * construction and permission grammar identical). At runtime the shim compares
 * OPENCODE_SESSION_ID with the list of Plan sessions: Plan sessions are
 * sandboxed, everything else execs the real shell untouched.
 */
export function createSandboxRouter({
  sandbox,
  launcherPath,
  planDir,
  env = process.env,
  config,
  nodePath,
  shimDir,
  probe,
  now = () => Date.now(),
  hasShellHook = true,
  logger = (message) => process.stderr.write(`${message}\n`),
}) {
  const cfg = config ? sandbox.normalizeSandboxConfig(config) : sandbox.getSandboxConfig(env);
  const node = nodePath === undefined ? sandbox.findNodeBinary(env) : nodePath;
  const shims = shimDir ?? sandbox.getOpenCodeShimDir(env);
  const planSessions = new Map();
  const warned = new Set();
  let probeCache = null;

  const warnOnce = (key, message) => {
    if (warned.has(key)) return;
    warned.add(key);
    try {
      logger(`[t3-plan] ${message}`);
    } catch {
      // Logging must never break tool execution.
    }
  };

  for (const warning of cfg.warnings) {
    warnOnce(`config:${warning}`, warning);
  }

  const prune = () => {
    const t = now();
    for (const [id, lastSeen] of planSessions) {
      if (t - lastSeen > PLAN_SESSION_TTL_MS) planSessions.delete(id);
    }
  };

  const runProbe = (cwd) => {
    const t = now();
    if (!probeCache || t - probeCache.at > STRICT_PROBE_TTL_MS) {
      const result = probe ? probe(cwd) : sandbox.probeSandboxAvailability({ config: cfg, cwd, env });
      probeCache = { at: t, result };
    }
    return probeCache.result;
  };

  const activeSessions = () => {
    prune();
    return [...planSessions.keys()];
  };

  const isShim = (shellPath) => {
    const resolvedShims = sandbox.realpathOrNull(shims) ?? shims;
    const resolvedShell = sandbox.realpathOrNull(shellPath) ?? shellPath;
    return sandbox.isWithin(resolvedShell, resolvedShims) || sandbox.isWithin(shellPath, shims);
  };

  return {
    config: cfg,

    track(sessionID, inPlan) {
      if (!sessionID) return;
      if (inPlan) {
        planSessions.set(sessionID, now());
      } else {
        planSessions.delete(sessionID);
      }
    },

    forget(sessionID) {
      if (sessionID) planSessions.delete(sessionID);
    },

    activeSessions,

    /** Human-readable policy line for /plan status. */
    describe(cwd) {
      if (cfg.mode === "off") return "Kernel sandbox: OFF (T3_PLAN_SANDBOX=off); only the static guard applies.";
      const result = runProbe(cwd);
      const policy = `mode=${cfg.mode}, backend=${cfg.backend}, network=${cfg.network}, pid=${cfg.pidNamespace}`;
      if (!hasShellHook) return `Kernel sandbox: ${policy}; this OpenCode version does not expose shell.hook, so only the static guard applies.`;
      if (!node) return `Kernel sandbox: ${policy}; Node.js was not found for the launcher, so only the static guard applies.`;
      return result.available
        ? `Kernel sandbox: ${policy}; active backend: ${result.backend}.`
        : `Kernel sandbox: ${policy}; no backend available (${describeAttempts(result)}).`;
    },

    /**
     * Returns a reason string when strict mode cannot be honoured, else null.
     * Runs in execute.before (which knows the session), so every way the later
     * create.before routing could fail is checked here, before anything spawns.
     */
    strictProblem(cwd) {
      if (cfg.mode !== "strict") return null;
      if (!hasShellHook) return "this OpenCode version does not expose shell.hook";
      if (!node) return "Node.js was not found for the sandbox launcher";
      // OpenCode resolves the shell from its config or $SHELL; the shim must be creatable for it.
      const predictedShell = env.SHELL?.trim() || "/bin/sh";
      try {
        if (!sandbox.ensureOpenCodeShim({ realShell: predictedShell, shimDir: shims, nodePath: node, launcherPath })) {
          return `the shell name ${JSON.stringify(path.basename(predictedShell))} cannot be shimmed`;
        }
      } catch (err) {
        return `the shell shim directory ${shims} is not writable (${err instanceof Error ? err.message : String(err)})`;
      }
      const result = runProbe(cwd);
      return result.available ? null : `no kernel sandbox backend is available (${describeAttempts(result)})`;
    },

    /** Mutates a shell `create.before` event in place. Returns true if routed. */
    route(event) {
      if (cfg.mode === "off" || !event || typeof event !== "object") return false;
      const sessions = activeSessions();
      if (sessions.length === 0) return false;
      if (!node) {
        warnOnce("node", "Node.js not found; Plan-mode shell commands use the static guard only.");
        return false;
      }
      const shellEnv = event.env;
      if (!shellEnv || typeof shellEnv !== "object") return false;
      // Remote environments receive no local PATH/HOME: leave them untouched.
      if (typeof shellEnv.PATH !== "string" && typeof shellEnv.HOME !== "string") return false;
      const realShell = event.shell;
      if (typeof realShell !== "string" || !realShell.trim() || isShim(realShell)) return false;

      let shimPath = null;
      try {
        shimPath = sandbox.ensureOpenCodeShim({ realShell, shimDir: shims, nodePath: node, launcherPath });
      } catch (err) {
        warnOnce(`shim:${err instanceof Error ? err.message : String(err)}`, `Could not create the shell shim: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
      if (!shimPath) {
        warnOnce(`shim-name:${realShell}`, `Shell ${realShell} has an unsupported name; Plan-mode commands use the static guard only.`);
        return false;
      }

      const internal = sandbox.INTERNAL_ENV;
      shellEnv[internal.SESSIONS] = sessions.join(",");
      shellEnv[internal.REAL_SHELL] = realShell;
      shellEnv[internal.PLAN_DIR] = planDir;
      shellEnv[internal.MODE] = cfg.mode;
      shellEnv[internal.BACKEND] = cfg.backend;
      shellEnv[internal.NET] = cfg.network;
      shellEnv[internal.PID] = cfg.pidNamespace;
      event.shell = shimPath;
      return true;
    },
  };
}

export async function setupWithGuard(ctx, guard, options = {}) {
  const { parsePlanArgs, isPathInsideDir, evaluateShellCommand } = guard;
  const planDir = options.planDir || getDefaultOpenCodePlanDir();
  const hasShellHook = typeof ctx.shell?.hook === "function";
  const router =
    options.router ??
    (options.sandbox
      ? createSandboxRouter({ ...options.sandbox, planDir, hasShellHook })
      : null);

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
          const cwd = session?.location?.directory || ctx.location?.directory || process.cwd();
          const sandboxLine = router ? ` ${router.describe(cwd)}` : "";
          await ctx.session.prompt({
            ...prompt,
            sessionID,
            text: `[t3-plan] Status check — Plan mode is currently ${active ? "ACTIVE" : "INACTIVE"} (active agent: '${activeAgent}', saved return agent: '${returnAgent}', native plan directory: ${planDir}).${sandboxLine} Report this status concisely to the user in one or two lines without modifying any files or changing modes.`,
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
          router?.forget(sessionID);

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
        router?.track(sessionID, true);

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
    if (!event) {
      return;
    }

    const { inPlan, cwd } = await resolvePlanSession(ctx, event.sessionID, event.agent);
    // Refresh Plan-session tracking on every tool call (shell, code mode, ...).
    router?.track(event.sessionID, inPlan);
    if (!inPlan) {
      return;
    }

    if (event.tool !== "shell" || typeof event.input?.command !== "string") {
      return;
    }

    // Layer 1: fast static guard.
    const verdict = evaluateShellCommand(event.input.command, { cwd, allowedWriteDir: planDir });
    if (verdict.blocked) {
      throw new Error(
        `[t3-plan] Plan mode is active: ${verdict.reason} Run /plan off to return to execution mode.`,
      );
    }

    // Layer 2 pre-check: in strict mode, refuse before anything is spawned.
    const problem = router?.strictProblem(cwd);
    if (problem) {
      throw new Error(
        `[t3-plan] Plan mode requires the kernel read-only sandbox (T3_PLAN_SANDBOX=strict), but ${problem}. Install bubblewrap or build the Landlock helper (./scripts/install.sh), or set T3_PLAN_SANDBOX=auto.`,
      );
    }
  });

  // Layer 2: route shell spawns through the sandbox shim while Plan sessions exist.
  if (router && hasShellHook) {
    await ctx.shell.hook("create.before", async (event) => {
      router.route(event);
    });
  }

  return { router };
}

export default {
  id: "t3-plan",
  async setup(ctx) {
    const { guard, sandbox, launcherPath } = await loadSharedModules();
    await setupWithGuard(ctx, guard, { sandbox: { sandbox, launcherPath } });
  },
};
