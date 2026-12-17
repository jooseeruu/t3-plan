#!/usr/bin/env node
/**
 * plan-sandbox-exec — t3-plan Layer 2 launcher.
 *
 * Runs one shell command inside a kernel-enforced read-only filesystem sandbox
 * (bubblewrap → Landlock → Seatbelt), keeping only the provider's plan
 * directory and an ephemeral /tmp writable. Used by both providers:
 *
 *   Claude Code (PreToolUse updatedInput):
 *     node plan-sandbox-exec.mjs --plan-dir DIR --shell SHELL [policy flags] -c COMMAND
 *
 *   OpenCode (generated shell shim, policy passed via T3_PLAN_INTERNAL_* env):
 *     node plan-sandbox-exec.mjs --opencode-shim -- <native shell arguments>
 *
 *   Diagnostics:
 *     node plan-sandbox-exec.mjs --probe [--json]
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const realSelf = fs.realpathSync(fileURLToPath(import.meta.url));
const sandbox = await import(pathToFileURL(path.resolve(path.dirname(realSelf), "../shared/sandbox.mjs")).href);

const EXIT_USAGE = 2;
const EXIT_SANDBOX = 126;
const EXIT_NOT_FOUND = 127;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

const USAGE = `Usage:
  plan-sandbox-exec.mjs --plan-dir DIR --shell SHELL [--mode auto|strict|off] [--backend auto|bwrap|landlock|seatbelt]
                        [--net allow|deny] [--pid isolate|host] [--cwd DIR] -c COMMAND
  plan-sandbox-exec.mjs --opencode-shim -- SHELL_ARGS...
  plan-sandbox-exec.mjs --probe [--json]`;

const debugEnabled = process.env.T3_PLAN_DEBUG === "1";

function debug(message) {
  if (debugEnabled) process.stderr.write(`[t3-plan] ${message}\n`);
}

function fail(code, message) {
  process.stderr.write(`[t3-plan] ${message}\n`);
  process.exit(code);
}

const CLI_VALUE_FLAGS = new Map([
  ["--plan-dir", "planDir"],
  ["--shell", "shell"],
  ["--mode", "mode"],
  ["--backend", "backend"],
  ["--net", "network"],
  ["--pid", "pidNamespace"],
  ["--cwd", "cwd"],
]);

export function parseCliArgs(argv) {
  if (argv.length === 0) return { kind: "usage", error: "missing arguments" };
  if (argv[0] === "-h" || argv[0] === "--help") return { kind: "help" };
  if (argv[0] === "--probe") {
    const rest = argv.slice(1);
    if (rest.some((a) => a !== "--json")) return { kind: "usage", error: `unexpected argument ${rest.find((a) => a !== "--json")}` };
    return { kind: "probe", json: rest.includes("--json") };
  }
  if (argv[0] === "--opencode-shim") {
    if (argv[1] !== "--") return { kind: "usage", error: "--opencode-shim must be followed by --" };
    return { kind: "opencode-shim", shellArgs: argv.slice(2) };
  }

  const values = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-c") {
      if (i + 2 !== argv.length) return { kind: "usage", error: "-c must be followed by exactly one COMMAND argument" };
      return { kind: "cli", values, command: argv[i + 1] };
    }
    const key = CLI_VALUE_FLAGS.get(arg);
    if (!key) return { kind: "usage", error: `unknown argument ${arg}` };
    if (i + 1 >= argv.length) return { kind: "usage", error: `missing value for ${arg}` };
    if (Object.hasOwn(values, key)) return { kind: "usage", error: `duplicate ${arg}` };
    values[key] = argv[i + 1];
    i += 1;
  }
  return { kind: "usage", error: "missing -c COMMAND" };
}

function spawnAndExit(file, args, { cwd, env, cleanup }) {
  let cleaned = false;
  const runCleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      cleanup?.();
    } catch {
      // Best effort.
    }
  };

  let child;
  try {
    child = spawn(file, args, { cwd, env, stdio: "inherit" });
  } catch (err) {
    runCleanup();
    fail(EXIT_SANDBOX, `failed to start ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const handlers = new Map();
  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => {
      try {
        child.kill(signal);
      } catch {
        // Child already gone.
      }
    };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  child.on("error", (err) => {
    runCleanup();
    fail(err.code === "ENOENT" ? EXIT_NOT_FOUND : EXIT_SANDBOX, `failed to run ${file}: ${err.message}`);
  });

  child.on("exit", (code, signal) => {
    runCleanup();
    for (const [sig, handler] of handlers) process.removeListener(sig, handler);
    if (signal) {
      // Re-raise so the parent observes the same signal death.
      process.kill(process.pid, signal);
      setTimeout(() => process.exit(128 + (os.constants.signals[signal] ?? 1)), 200);
      return;
    }
    process.exit(code ?? 1);
  });
}

function resolveShell(shell) {
  if (!shell) return null;
  if (path.isAbsolute(shell)) return shell;
  return sandbox.findExecutable(shell, { pathFirst: true });
}

function runSandboxed({ config, planDirRaw, shellArgv, cwdRaw, env }) {
  for (const warning of config.warnings ?? []) {
    process.stderr.write(`[t3-plan] ${warning}\n`);
  }

  let cwd;
  try {
    cwd = fs.realpathSync(cwdRaw ? path.resolve(cwdRaw) : process.cwd());
  } catch (err) {
    fail(EXIT_SANDBOX, `cannot resolve working directory: ${err instanceof Error ? err.message : String(err)}`);
  }

  let planDir;
  try {
    planDir = sandbox.resolvePlanDir(planDirRaw);
  } catch (err) {
    fail(EXIT_SANDBOX, err instanceof Error ? err.message : String(err));
  }

  const childEnv = sandbox.stripInternalEnv(env);

  if (config.mode === "off") {
    debug("sandbox mode off; running unsandboxed");
    spawnAndExit(shellArgv[0], shellArgv.slice(1), { cwd, env: childEnv });
    return;
  }

  const maskPaths = sandbox.resolveExistingSockets(sandbox.getContainerSocketCandidates(env));
  const attempts = [];

  for (const backend of sandbox.getBackendCandidates(config)) {
    let tmpDir = null;
    const removeTmp = () => {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    };
    try {
      if (sandbox.backendNeedsTmpDir(backend)) {
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-")));
      }
      const prefix = sandbox.buildBackendPrefix(backend, { config, cwd, planDir, tmpDir, env, maskPaths });
      if (!prefix.ok) {
        attempts.push(`${backend}: ${prefix.detail}`);
        removeTmp();
        continue;
      }
      const probe = sandbox.probeBackendPrefix(prefix, { cwd, env: childEnv });
      if (!probe.ok) {
        attempts.push(`${backend}: ${probe.detail}`);
        removeTmp();
        continue;
      }
      debug(`backend=${backend} planDir=${planDir ?? "(none)"} cwd=${cwd} masked=${maskPaths.join(",") || "(none)"}`);
      spawnAndExit(prefix.file, [...prefix.args, "--", ...shellArgv], {
        cwd,
        env: { ...childEnv, ...prefix.env },
        cleanup: removeTmp,
      });
      return;
    } catch (err) {
      removeTmp();
      attempts.push(`${backend}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const summary = attempts.length > 0 ? attempts.join("; ") : `no kernel sandbox backend for ${process.platform}`;
  if (config.mode === "strict") {
    fail(EXIT_SANDBOX, `Kernel sandbox required (T3_PLAN_SANDBOX=strict) but unavailable: ${summary}`);
  }
  process.stderr.write(`[t3-plan] Kernel sandbox unavailable (${summary}); running with the static guard only.\n`);
  spawnAndExit(shellArgv[0], shellArgv.slice(1), { cwd, env: childEnv });
}

function runProbe({ json }) {
  const config = sandbox.getSandboxConfig(process.env);
  const availability = sandbox.probeSandboxAvailability({ config });
  const helper = sandbox.getDefaultLandlockBinPath(process.env);
  let landlockAbi = null;
  if (process.platform === "linux") {
    const res = spawnSync(helper, ["--probe"], { encoding: "utf8", timeout: 5000 });
    if (res.status === 0) landlockAbi = Number.parseInt(String(res.stdout).trim(), 10) || null;
  }
  const report = {
    platform: process.platform,
    config: {
      mode: config.mode,
      backend: config.backend,
      network: config.network,
      pidNamespace: config.pidNamespace,
    },
    warnings: config.warnings,
    available: availability.available,
    backend: availability.backend,
    attempts: availability.attempts,
    landlock: { helper, abi: landlockAbi },
    maskedSockets: sandbox.resolveExistingSockets(sandbox.getContainerSocketCandidates(process.env)),
  };
  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(
      [
        `platform: ${report.platform}`,
        `policy: mode=${config.mode} backend=${config.backend} net=${config.network} pid=${config.pidNamespace}`,
        `selected backend: ${report.backend}`,
        ...report.attempts.map((a) => `  ${a.backend}: ${a.ok ? "ok" : `unavailable (${a.detail})`}`),
        `landlock helper: ${landlockAbi ? `ABI ${landlockAbi}` : "not available"} (${helper})`,
        `masked daemon sockets: ${report.maskedSockets.length > 0 ? report.maskedSockets.join(", ") : "(none present)"}`,
        ...config.warnings.map((w) => `warning: ${w}`),
        "",
      ].join("\n"),
    );
  }
  process.exit(report.available ? 0 : 1);
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));

  if (parsed.kind === "help") {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (parsed.kind === "usage") {
    process.stderr.write(`[t3-plan] ${parsed.error}\n${USAGE}\n`);
    process.exit(EXIT_USAGE);
  }
  if (parsed.kind === "probe") {
    runProbe(parsed);
    return;
  }

  if (parsed.kind === "opencode-shim") {
    const env = process.env;
    const realShell = resolveShell(env[sandbox.INTERNAL_ENV.REAL_SHELL]);
    if (!realShell) {
      fail(EXIT_SANDBOX, `OpenCode shim invoked without a resolvable ${sandbox.INTERNAL_ENV.REAL_SHELL}.`);
    }
    const realShellResolved = sandbox.realpathOrNull(realShell) ?? realShell;
    const shimDir = sandbox.realpathOrNull(sandbox.getOpenCodeShimDir(env)) ?? sandbox.getOpenCodeShimDir(env);
    if (sandbox.isWithin(realShellResolved, shimDir) || path.basename(realShellResolved) === sandbox.LAUNCHER_BASENAME) {
      fail(EXIT_SANDBOX, `Refusing recursive shell ${realShell}.`);
    }
    const config = sandbox.normalizeSandboxConfig({
      mode: env[sandbox.INTERNAL_ENV.MODE],
      backend: env[sandbox.INTERNAL_ENV.BACKEND],
      network: env[sandbox.INTERNAL_ENV.NET],
      pidNamespace: env[sandbox.INTERNAL_ENV.PID],
    });
    runSandboxed({
      config,
      planDirRaw: env[sandbox.INTERNAL_ENV.PLAN_DIR],
      shellArgv: [realShell, ...parsed.shellArgs],
      cwdRaw: null,
      env,
    });
    return;
  }

  // CLI mode (Claude Code). Policy comes only from explicit flags so a
  // command's own environment can never change it.
  const values = parsed.values;
  const config = sandbox.normalizeSandboxConfig({
    mode: values.mode,
    backend: values.backend,
    network: values.network,
    pidNamespace: values.pidNamespace,
  });
  const shell = resolveShell(values.shell ?? "/bin/bash") ?? "/bin/sh";
  runSandboxed({
    config,
    planDirRaw: values.planDir,
    shellArgv: [shell, "-c", parsed.command],
    cwdRaw: values.cwd ?? null,
    env: process.env,
  });
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === realSelf;
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main();
}
