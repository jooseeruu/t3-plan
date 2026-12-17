import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Shared kernel sandbox engine for t3-plan (Layer 2).
 *
 * Layer 1 (shell-guard.mjs) rejects obvious mutations statically. Layer 2 wraps
 * every shell command that passed Layer 1 in a kernel-enforced read-only
 * filesystem sandbox, so indirect writes (scripts, Makefiles, test runners,
 * binaries) fail with EROFS/EACCES instead of touching the host.
 *
 * Backends: bubblewrap (Linux, primary), Landlock helper (Linux without user
 * namespaces), sandbox-exec/Seatbelt (macOS, experimental).
 */

export const LAUNCHER_BASENAME = "plan-sandbox-exec.mjs";
export const INTERNAL_ENV_PREFIX = "T3_PLAN_INTERNAL_";
export const INTERNAL_ENV = Object.freeze({
  SESSIONS: "T3_PLAN_INTERNAL_SESSIONS",
  REAL_SHELL: "T3_PLAN_INTERNAL_REAL_SHELL",
  PLAN_DIR: "T3_PLAN_INTERNAL_PLAN_DIR",
  MODE: "T3_PLAN_INTERNAL_MODE",
  BACKEND: "T3_PLAN_INTERNAL_BACKEND",
  NET: "T3_PLAN_INTERNAL_NET",
  PID: "T3_PLAN_INTERNAL_PID",
});

/**
 * `invalid` is the value used when the user sets an unrecognised value: it is
 * always the most restrictive choice, so a typo can never weaken the sandbox.
 */
const CONFIG_SPECS = Object.freeze({
  mode: { env: "T3_PLAN_SANDBOX", values: ["auto", "strict", "off"], fallback: "auto", invalid: "strict" },
  backend: {
    env: "T3_PLAN_SANDBOX_BACKEND",
    values: ["auto", "bwrap", "landlock", "seatbelt"],
    fallback: "auto",
    invalid: "auto",
  },
  network: { env: "T3_PLAN_SANDBOX_NET", values: ["allow", "deny"], fallback: "allow", invalid: "deny" },
  pidNamespace: { env: "T3_PLAN_SANDBOX_PID", values: ["isolate", "host"], fallback: "isolate", invalid: "isolate" },
});

export const DEFAULT_SANDBOX_CONFIG = Object.freeze({
  mode: CONFIG_SPECS.mode.fallback,
  backend: CONFIG_SPECS.backend.fallback,
  network: CONFIG_SPECS.network.fallback,
  pidNamespace: CONFIG_SPECS.pidNamespace.fallback,
});

const WRITABLE_DEVICE_FILES = ["/dev/null", "/dev/zero", "/dev/full", "/dev/tty"];

function normalizeValue(key, raw, warnings) {
  const spec = CONFIG_SPECS[key];
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return spec.fallback;
  }
  const value = String(raw).trim().toLowerCase();
  if (spec.values.includes(value)) {
    return value;
  }
  warnings.push(`Invalid ${spec.env}=${JSON.stringify(String(raw))}; using "${spec.invalid}".`);
  return spec.invalid;
}

/**
 * Normalise a partial config object (values may come from CLI flags or internal
 * env vars). Unknown values degrade to the most restrictive option.
 */
export function normalizeSandboxConfig(partial = {}) {
  const warnings = [];
  const config = {
    mode: normalizeValue("mode", partial.mode, warnings),
    backend: normalizeValue("backend", partial.backend, warnings),
    network: normalizeValue("network", partial.network, warnings),
    pidNamespace: normalizeValue("pidNamespace", partial.pidNamespace, warnings),
  };
  return { ...config, warnings };
}

/** Read the user-facing sandbox policy from environment variables. */
export function getSandboxConfig(env = process.env) {
  return normalizeSandboxConfig({
    mode: env[CONFIG_SPECS.mode.env],
    backend: env[CONFIG_SPECS.backend.env],
    network: env[CONFIG_SPECS.network.env],
    pidNamespace: env[CONFIG_SPECS.pidNamespace.env],
  });
}

export function getCacheRoot(env = process.env) {
  const cacheHome = env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), ".cache");
  return path.join(cacheHome, "t3-plan");
}

export function getDefaultLandlockBinPath(env = process.env) {
  if (env.T3_PLAN_LANDLOCK_BIN?.trim()) {
    return env.T3_PLAN_LANDLOCK_BIN.trim();
  }
  return path.join(getCacheRoot(env), "bin", "t3-plan-landlock");
}

export function getOpenCodeShimDir(env = process.env) {
  return path.join(getCacheRoot(env), "opencode-shells");
}

/** Lossless POSIX single-quoting. */
export function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/** True when `child` equals `parent` or lives below it (lexical check on absolute paths). */
export function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function realpathOrNull(p) {
  if (typeof p !== "string" || !p.trim()) return null;
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(p) {
  try {
    const stat = fs.statSync(p);
    if (!stat.isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the writable plan directory. Returns its realpath when it exists and
 * is a directory, `null` when it does not exist yet (nothing is created), and
 * throws when the path is dangerous (`/` or an ancestor of $HOME).
 */
export function resolvePlanDir(planDir, { homeDir = os.homedir() } = {}) {
  if (typeof planDir !== "string" || !planDir.trim()) return null;
  const real = realpathOrNull(path.resolve(planDir.trim()));
  if (!real) return null;
  if (!isDirectory(real)) {
    throw new Error(`Plan directory is not a directory: ${real}`);
  }
  const realHome = realpathOrNull(homeDir) ?? homeDir;
  if (real === path.parse(real).root || isWithin(realHome, real)) {
    throw new Error(`Refusing to make ${real} writable: it is the filesystem root or contains your home directory.`);
  }
  return real;
}

/**
 * Locate an executable. Well-known system directories are searched before PATH
 * so a binary planted earlier in PATH cannot impersonate the sandbox tool.
 */
export function findExecutable(
  name,
  { env = process.env, systemDirs = ["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin"], pathFirst = false } = {},
) {
  if (name.includes("/")) {
    return isExecutableFile(name) ? name : null;
  }
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter((d) => d && path.isAbsolute(d));
  const seen = new Set();
  const ordered = pathFirst ? [...pathDirs, ...systemDirs] : [...systemDirs, ...pathDirs];
  for (const dir of ordered) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/**
 * Unix sockets of container engines. A read-only mount does not prevent
 * connect() on a socket, and these daemons can write anywhere on the host on
 * the caller's behalf, so they are masked inside the sandbox.
 */
export function getContainerSocketCandidates(env = process.env, uid = typeof process.getuid === "function" ? process.getuid() : null) {
  const candidates = [
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/run/podman/podman.sock",
    "/run/containerd/containerd.sock",
    "/run/buildkit/buildkitd.sock",
    "/run/crio/crio.sock",
  ];
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim() || (uid !== null && uid !== undefined ? `/run/user/${uid}` : "");
  if (runtimeDir) {
    candidates.push(
      path.join(runtimeDir, "docker.sock"),
      path.join(runtimeDir, "podman", "podman.sock"),
      path.join(runtimeDir, "buildkit", "buildkitd.sock"),
    );
  }
  for (const key of ["DOCKER_HOST", "CONTAINER_HOST"]) {
    const value = env[key]?.trim();
    if (value?.startsWith("unix://")) {
      candidates.push(value.slice("unix://".length));
    }
  }
  return candidates;
}

/** Return the unique realpaths of candidates that currently exist as sockets. */
export function resolveExistingSockets(candidates) {
  const found = new Set();
  for (const candidate of candidates) {
    const real = realpathOrNull(candidate);
    if (!real) continue;
    try {
      if (fs.statSync(real).isSocket()) found.add(real);
    } catch {
      // Vanished between realpath and stat.
    }
  }
  return [...found];
}

/**
 * Build bubblewrap arguments (everything before `--`).
 * All paths must already be absolute realpaths.
 */
export function buildBwrapArgs({ cwd, planDir = null, network = "allow", pidNamespace = "isolate", maskPaths = [] }) {
  if (!cwd || !path.isAbsolute(cwd)) {
    throw new Error("buildBwrapArgs requires an absolute cwd.");
  }
  const args = ["--die-with-parent", "--new-session"];
  if (pidNamespace === "isolate") {
    args.push("--unshare-pid", "--unshare-ipc");
  }
  if (network === "deny") {
    args.push("--unshare-net");
  }
  args.push("--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");

  const exposed = [];
  // A cwd inside /tmp would be hidden by the fresh tmpfs: re-expose it read-only.
  if (cwd !== "/tmp" && isWithin(cwd, "/tmp")) {
    args.push("--ro-bind", cwd, cwd);
    exposed.push(cwd);
  }
  // The plan directory is bound last among mounts so it is always read-write.
  if (planDir) {
    args.push("--bind", planDir, planDir);
    exposed.push(planDir);
  }
  for (const socketPath of maskPaths) {
    const hiddenByTmpfs = isWithin(socketPath, "/tmp") && !exposed.some((dir) => isWithin(socketPath, dir));
    if (!hiddenByTmpfs) {
      args.push("--ro-bind", "/dev/null", socketPath);
    }
  }
  args.push("--setenv", "TMPDIR", "/tmp", "--chdir", cwd);
  return args;
}

/** Landlock helper arguments (everything before `--`). */
export function buildLandlockArgs({ planDir = null, tmpDir, network = "allow", pidNamespace = "isolate" }) {
  if (!tmpDir) {
    throw new Error("buildLandlockArgs requires a private tmpDir.");
  }
  const args = [];
  if (planDir) args.push("--rw", planDir);
  args.push("--rw", tmpDir);
  for (const device of WRITABLE_DEVICE_FILES) {
    args.push("--rw-file", device);
  }
  if (pidNamespace === "isolate") args.push("--scope-signals");
  if (network === "deny") args.push("--deny-tcp");
  return args;
}

/**
 * Seatbelt (macOS sandbox-exec) profile. Paths are passed as `-D` parameters,
 * never interpolated, so no SBPL escaping is required. Last matching rule wins.
 */
export function buildSeatbeltProfile({ hasPlanDir = false, network = "allow" } = {}) {
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (subpath (param "T3_PLAN_TMP_DIR")) (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))',
  ];
  if (hasPlanDir) {
    lines.push('(allow file-write* (subpath (param "T3_PLAN_PLAN_DIR")))');
  }
  if (network === "deny") {
    lines.push("(deny network*)");
  }
  return lines.join("\n");
}

export function buildSeatbeltArgs({ planDir = null, tmpDir, network = "allow" }) {
  if (!tmpDir) {
    throw new Error("buildSeatbeltArgs requires a private tmpDir.");
  }
  const args = ["-p", buildSeatbeltProfile({ hasPlanDir: Boolean(planDir), network }), "-D", `T3_PLAN_TMP_DIR=${tmpDir}`];
  if (planDir) args.push("-D", `T3_PLAN_PLAN_DIR=${planDir}`);
  return args;
}

/** Ordered backend candidates for a platform and config. */
export function getBackendCandidates(config, platform = process.platform) {
  if (config.backend !== "auto") return [config.backend];
  if (platform === "linux") return ["bwrap", "landlock"];
  if (platform === "darwin") return ["seatbelt"];
  return [];
}

/**
 * Build the concrete invocation prefix for one backend (argv before `--`).
 * Returns `{ ok: false, detail }` when the backend's binary is missing.
 * `tmpDir` is required for landlock/seatbelt (they cannot create a private tmpfs).
 */
export function buildBackendPrefix(backend, { config, cwd, planDir, tmpDir, env = process.env, platform = process.platform, maskPaths = [] }) {
  if (backend === "bwrap") {
    if (platform !== "linux") return { ok: false, detail: "bwrap requires Linux" };
    const bwrap = findExecutable("bwrap", { env });
    if (!bwrap) return { ok: false, detail: "bwrap not found" };
    return {
      ok: true,
      file: bwrap,
      args: buildBwrapArgs({ cwd, planDir, network: config.network, pidNamespace: config.pidNamespace, maskPaths }),
      env: {},
    };
  }
  if (backend === "landlock") {
    if (platform !== "linux") return { ok: false, detail: "Landlock requires Linux" };
    const helper = getDefaultLandlockBinPath(env);
    if (!isExecutableFile(helper)) return { ok: false, detail: `Landlock helper not built (${helper})` };
    return {
      ok: true,
      file: helper,
      args: buildLandlockArgs({ planDir, tmpDir, network: config.network, pidNamespace: config.pidNamespace }),
      env: { TMPDIR: tmpDir },
    };
  }
  if (backend === "seatbelt") {
    if (platform !== "darwin") return { ok: false, detail: "sandbox-exec requires macOS" };
    const sandboxExec = "/usr/bin/sandbox-exec";
    if (!isExecutableFile(sandboxExec)) return { ok: false, detail: "sandbox-exec not found" };
    return {
      ok: true,
      file: sandboxExec,
      args: buildSeatbeltArgs({ planDir, tmpDir, network: config.network }),
      env: { TMPDIR: tmpDir },
    };
  }
  return { ok: false, detail: `Unknown backend ${backend}` };
}

/** Whether a backend needs a private host temp directory created by the caller. */
export function backendNeedsTmpDir(backend) {
  return backend === "landlock" || backend === "seatbelt";
}

/**
 * Probe a prepared backend prefix by running a trivial command through the
 * exact same sandbox arguments. Proves the sandbox can be set up here and now.
 */
export function probeBackendPrefix(prefix, { cwd, env = process.env, spawnSyncImpl = spawnSync, timeoutMs = 10_000 } = {}) {
  const probeShell = fs.existsSync("/bin/sh") ? "/bin/sh" : "sh";
  const result = spawnSyncImpl(prefix.file, [...prefix.args, "--", probeShell, "-c", "exit 0"], {
    cwd,
    env: { ...env, ...prefix.env },
    stdio: ["ignore", "ignore", "pipe"],
    timeout: timeoutMs,
    encoding: "utf8",
  });
  if (result.error) {
    return { ok: false, detail: result.error.message };
  }
  if (result.status === 0) {
    return { ok: true, detail: "ok" };
  }
  const stderr = typeof result.stderr === "string" ? result.stderr.trim().split("\n").slice(-1)[0] : "";
  return { ok: false, detail: stderr || `probe exited with status ${result.status ?? result.signal}` };
}

/**
 * Capability probe (no plan dir, current cwd). Used by doctor and by strict
 * mode pre-checks in hooks. Never creates persistent files.
 */
export function probeSandboxAvailability({
  config = getSandboxConfig(),
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  spawnSyncImpl = spawnSync,
} = {}) {
  const attempts = [];
  let realCwd = realpathOrNull(cwd) ?? os.homedir();
  for (const backend of getBackendCandidates(config, platform)) {
    let tmpDir = null;
    try {
      if (backendNeedsTmpDir(backend)) {
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-plan-probe-")));
      }
      const prefix = buildBackendPrefix(backend, { config, cwd: realCwd, planDir: null, tmpDir, env, platform });
      if (!prefix.ok) {
        attempts.push({ backend, ok: false, detail: prefix.detail });
        continue;
      }
      const probe = probeBackendPrefix(prefix, { cwd: realCwd, env, spawnSyncImpl });
      attempts.push({ backend, ok: probe.ok, detail: probe.detail, file: prefix.file });
      if (probe.ok) {
        return { available: true, backend, attempts };
      }
    } finally {
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return { available: false, backend: "none", attempts };
}

/** Choose the shell Claude Code's Bash tool would use (bash/zsh semantics). */
export function resolveClaudeShell(env = process.env) {
  const candidates = [];
  if (env.CLAUDE_CODE_SHELL?.trim()) candidates.push(env.CLAUDE_CODE_SHELL.trim());
  const userShell = env.SHELL?.trim();
  if (userShell && ["bash", "zsh"].includes(path.basename(userShell))) candidates.push(userShell);
  candidates.push("/bin/bash", "/usr/bin/bash", "/bin/zsh", "/usr/bin/zsh", "/bin/sh");
  for (const candidate of candidates) {
    if (path.isAbsolute(candidate) && isExecutableFile(candidate)) return candidate;
  }
  return "/bin/sh";
}

/**
 * Deterministic wrapper used by the Claude Code PreToolUse hook.
 * Only non-default policy values are emitted to keep the command readable.
 */
export function buildClaudeWrappedCommand({ nodePath, launcherPath, planDir, shell, config = DEFAULT_SANDBOX_CONFIG, command }) {
  const q = shellSingleQuote;
  const parts = [q(nodePath), q(launcherPath), "--plan-dir", q(planDir), "--shell", q(shell)];
  if (config.mode !== DEFAULT_SANDBOX_CONFIG.mode) parts.push("--mode", q(config.mode));
  if (config.backend !== DEFAULT_SANDBOX_CONFIG.backend) parts.push("--backend", q(config.backend));
  if (config.network !== DEFAULT_SANDBOX_CONFIG.network) parts.push("--net", q(config.network));
  if (config.pidNamespace !== DEFAULT_SANDBOX_CONFIG.pidNamespace) parts.push("--pid", q(config.pidNamespace));
  parts.push("-c", q(command));
  return parts.join(" ");
}

function tokenizeCanonical(str) {
  const tokens = [];
  let i = 0;
  while (i < str.length) {
    if (tokens.length > 0) {
      if (str[i] !== " ") return null;
      i += 1;
    }
    if (str[i] === "'") {
      let value = "";
      for (;;) {
        if (str[i] !== "'") return null;
        const end = str.indexOf("'", i + 1);
        if (end === -1) return null;
        value += str.slice(i + 1, end);
        i = end + 1;
        if (str.startsWith("\\''", i)) {
          value += "'";
          i += 2;
          continue;
        }
        break;
      }
      tokens.push({ quoted: true, value });
    } else {
      const match = /^-[A-Za-z-]+/.exec(str.slice(i));
      if (!match) return null;
      tokens.push({ quoted: false, value: match[0] });
      i += match[0].length;
    }
  }
  return tokens;
}

/**
 * Parse a command previously produced by buildClaudeWrappedCommand. Returns
 * null for anything that is not byte-for-byte in canonical form.
 */
export function parseClaudeWrappedCommand(command) {
  if (typeof command !== "string") return null;
  const tokens = tokenizeCanonical(command);
  if (!tokens || tokens.length < 7) return null;
  if (!tokens[0].quoted || !tokens[1].quoted) return null;
  if (path.basename(tokens[1].value) !== LAUNCHER_BASENAME) return null;

  const flags = {};
  let i = 2;
  let inner = null;
  while (i < tokens.length) {
    const flag = tokens[i];
    const value = tokens[i + 1];
    if (flag.quoted || !value || !value.quoted) return null;
    if (flag.value === "-c") {
      if (i + 2 !== tokens.length) return null;
      inner = value.value;
      break;
    }
    if (!["--plan-dir", "--shell", "--mode", "--backend", "--net", "--pid"].includes(flag.value)) return null;
    if (Object.hasOwn(flags, flag.value)) return null;
    flags[flag.value] = value.value;
    i += 2;
  }
  if (inner === null || !flags["--plan-dir"] || !flags["--shell"]) return null;

  const parsed = {
    nodePath: tokens[0].value,
    launcherPath: tokens[1].value,
    planDir: flags["--plan-dir"],
    shell: flags["--shell"],
    config: {
      mode: flags["--mode"] ?? DEFAULT_SANDBOX_CONFIG.mode,
      backend: flags["--backend"] ?? DEFAULT_SANDBOX_CONFIG.backend,
      network: flags["--net"] ?? DEFAULT_SANDBOX_CONFIG.network,
      pidNamespace: flags["--pid"] ?? DEFAULT_SANDBOX_CONFIG.pidNamespace,
    },
    command: inner,
  };
  return buildClaudeWrappedCommand(parsed) === command ? parsed : null;
}

/**
 * True only when `command` is exactly what buildClaudeWrappedCommand would
 * produce for these parameters, so it is safe to skip re-wrapping.
 */
export function isCanonicalWrappedCommand(command, { nodePath, launcherPath, planDir, shell, config }) {
  const parsed = parseClaudeWrappedCommand(command);
  if (!parsed) return false;
  return buildClaudeWrappedCommand({ nodePath, launcherPath, planDir, shell, config, command: parsed.command }) === command;
}

/**
 * OpenCode shell shim. It is installed under the *same basename* as the real
 * shell so OpenCode builds identical arguments (jMH) and parses the command
 * with the identical permission grammar (tC). Commands from sessions that are
 * not in Plan mode exec the real shell directly; Plan sessions (and any call
 * without OPENCODE_SESSION_ID, fail-safe) go through the sandbox launcher.
 */
export function renderOpenCodeShim({ nodePath, launcherPath }) {
  const internalVars = Object.values(INTERNAL_ENV).join(" ");
  return [
    "#!/bin/sh",
    "# Generated by t3-plan (OpenCode Plan-mode shell shim). Regenerated automatically; do not edit.",
    `if [ -n "\${OPENCODE_SESSION_ID:-}" ] && [ -n "\${${INTERNAL_ENV.REAL_SHELL}:-}" ]; then`,
    `  case ",\${${INTERNAL_ENV.SESSIONS}:-}," in`,
    '    *",${OPENCODE_SESSION_ID},"*) ;;',
    "    *)",
    `      t3_plan_real_shell=\${${INTERNAL_ENV.REAL_SHELL}}`,
    `      unset ${internalVars}`,
    '      exec "$t3_plan_real_shell" "$@"',
    "      ;;",
    "  esac",
    "fi",
    `exec ${shellSingleQuote(nodePath)} ${shellSingleQuote(launcherPath)} --opencode-shim -- "$@"`,
    "",
  ].join("\n");
}

const SAFE_SHIM_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/**
 * Create or refresh the OpenCode shim for `realShell` atomically.
 * Returns the shim path, or null when the shell name is not a safe filename.
 */
export function ensureOpenCodeShim({ realShell, shimDir, nodePath, launcherPath }) {
  const basename = path.basename(realShell ?? "");
  if (!SAFE_SHIM_BASENAME.test(basename)) return null;
  const shimPath = path.join(shimDir, basename);
  const content = renderOpenCodeShim({ nodePath, launcherPath });
  try {
    if (fs.readFileSync(shimPath, "utf8") === content && isExecutableFile(shimPath)) {
      return shimPath;
    }
  } catch {
    // Missing: create below.
  }
  fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${shimPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { mode: 0o755 });
  fs.chmodSync(tmpPath, 0o755);
  fs.renameSync(tmpPath, shimPath);
  return shimPath;
}

/** Remove internal t3-plan variables from an environment object (copy). */
export function stripInternalEnv(env) {
  const clean = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(INTERNAL_ENV_PREFIX)) clean[key] = value;
  }
  return clean;
}

/** Locate a Node.js binary for the OpenCode shim (plugins run inside Bun). */
export function findNodeBinary(env = process.env) {
  if (env.T3_PLAN_NODE?.trim() && isExecutableFile(env.T3_PLAN_NODE.trim())) {
    return env.T3_PLAN_NODE.trim();
  }
  if (process.release?.name === "node" && !process.versions?.bun && isExecutableFile(process.execPath)) {
    return process.execPath;
  }
  return findExecutable("node", { env, systemDirs: ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/bin"], pathFirst: true });
}
