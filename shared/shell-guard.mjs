import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_SCAN_DEPTH = 8;

const DIRECT_MUTATING_COMMANDS = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "install",
  "mkdir",
  "mktemp",
  "touch",
  "ln",
  "chmod",
  "chown",
  "chgrp",
  "dd",
  "truncate",
  "shred",
  "patch",
  "applypatch",
  "kill",
  "pkill",
  "killall",
  "unlink",
  "mkfifo",
  "mknod",
]);

const PRIVILEGE_COMMANDS = new Set(["sudo", "su", "doas"]);

const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

// t3-plan's own sandbox launcher: inspect the command(s) it would run.
const SANDBOX_LAUNCHER_NAMES = new Set(["plan-sandbox-exec", "plan-sandbox-exec.mjs"]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "grep",
  "blame",
  "shortlog",
  "describe",
  "name-rev",
  "merge-base",
  "for-each-ref",
  "show-ref",
  "rev-list",
  "count-objects",
  "fsck",
  "verify-commit",
  "verify-tag",
  "whatchanged",
  "annotate",
  "check-ignore",
  "check-attr",
  "version",
  "help",
  "var",
]);

const GIT_VALUE_GLOBAL_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--super-prefix",
  "--list-cmds",
  "--config-env",
]);

const JS_PKG_MUTATING_SUBCOMMANDS = new Set([
  "install",
  "i",
  "ci",
  "add",
  "remove",
  "rm",
  "uninstall",
  "un",
  "update",
  "up",
  "upgrade",
  "publish",
  "unpublish",
  "link",
  "unlink",
  "init",
  "create",
  "patch",
  "dedupe",
  "prune",
  "set",
]);

const PYTHON_PKG_MUTATING_SUBCOMMANDS = new Set([
  "install",
  "uninstall",
  "add",
  "remove",
  "sync",
  "init",
  "publish",
  "lock",
]);

const CARGO_MUTATING_SUBCOMMANDS = new Set([
  "install",
  "uninstall",
  "add",
  "remove",
  "publish",
  "new",
  "init",
  "fix",
]);

const SYSTEM_PKG_MANAGERS = new Set([
  "apt",
  "apt-get",
  "dnf",
  "yum",
  "pacman",
  "brew",
  "apk",
  "zypper",
]);

const SYSTEM_PKG_MUTATING_SUBCOMMANDS = new Set([
  "install",
  "remove",
  "purge",
  "erase",
  "upgrade",
  "dist-upgrade",
  "autoremove",
  "reinstall",
  "uninstall",
  "add",
  "del",
]);

const SYSTEMCTL_MUTATING_SUBCOMMANDS = new Set([
  "start",
  "stop",
  "restart",
  "reload",
  "enable",
  "disable",
  "mask",
  "unmask",
]);

const GH_MUTATING_ACTIONS = {
  pr: new Set(["create", "merge", "close", "reopen", "edit", "comment", "review", "ready", "lock", "unlock"]),
  issue: new Set(["create", "close", "reopen", "edit", "comment", "delete", "transfer", "lock", "unlock", "pin", "unpin"]),
  repo: new Set(["create", "delete", "edit", "rename", "archive", "unarchive", "fork", "sync", "deploy-key"]),
  release: new Set(["create", "delete", "edit", "upload", "delete-asset"]),
  gist: new Set(["create", "delete", "edit", "rename"]),
};

const PYTHON_MUTATION_PATTERN =
  /(?:open\s*\([^)]*,\s*['"][^'"]*[wax+]|write_text\s*\(|write_bytes\s*\(|\.unlink\s*\(|\.rmdir\s*\(|\.mkdir\s*\(|\.rename\s*\(|\.replace\s*\(|shutil\.(?:rmtree|move|copy|copy2|copytree)\b|os\.(?:remove|unlink|rmdir|mkdir|makedirs|rename|replace|chmod|chown|symlink|link|truncate)\b)/;

const NODE_MUTATION_PATTERN =
  /(?:writeFile(?:Sync)?\b|appendFile(?:Sync)?\b|rm(?:Sync)?\s*\(|unlink(?:Sync)?\s*\(|rmdir(?:Sync)?\s*\(|mkdir(?:Sync)?\s*\(|rename(?:Sync)?\s*\(|copyFile(?:Sync)?\s*\(|cp(?:Sync)?\s*\(|chmod(?:Sync)?\s*\(|chown(?:Sync)?\s*\(|symlink(?:Sync)?\s*\(|truncate(?:Sync)?\s*\(|createWriteStream\s*\()/;

/**
 * Parse `/plan` command arguments cleanly without confusing task text containing "off" or "status".
 */
export function parsePlanArgs(rawText, { stripSlashPrefix = false } = {}) {
  const input = typeof rawText === "string" ? rawText : "";
  let body = input.trim();

  if (stripSlashPrefix) {
    const slashMatch = /^\/plan(?:\s+([\s\S]*))?$/i.exec(body);
    if (!slashMatch) {
      return null;
    }
    body = (slashMatch[1] ?? "").trim();
  }

  if (body.length === 0) {
    return { action: "enter", task: "" };
  }

  if (/^status$/i.test(body)) {
    return { action: "status" };
  }

  const offMatch = /^(?:off|exit)(?:\s+([\s\S]*))?$/i.exec(body);
  if (offMatch) {
    return {
      action: "off",
      instructions: (offMatch[1] ?? "").trim(),
    };
  }

  return { action: "enter", task: body };
}

function expandHome(inputPath) {
  const home = os.homedir();
  if (inputPath === "~") return home;
  if (inputPath.startsWith("~/")) return path.join(home, inputPath.slice(2));
  return inputPath;
}

/**
 * Resolve symlinks safely even when leaf directories/files do not exist yet,
 * including dangling symlinks.
 */
function realpathSafe(absPath) {
  let current = absPath;
  const trailing = [];

  for (let steps = 0; steps < 64; steps += 1) {
    try {
      const resolved = fs.realpathSync(current);
      return trailing.length === 0 ? resolved : path.join(resolved, ...trailing);
    } catch {
      try {
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(current);
          const nextPath = path.resolve(path.dirname(current), linkTarget);
          current = trailing.length === 0 ? nextPath : path.join(nextPath, ...trailing);
          trailing.length = 0;
          continue;
        }
      } catch {
        // Path segment does not exist yet; walk up to parent.
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return absPath;
      }
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }

  return absPath;
}

/**
 * Return true only if `targetPath` resolves strictly inside `allowedDir`.
 */
export function isPathInsideDir(targetPath, allowedDir, cwd = process.cwd()) {
  if (typeof targetPath !== "string" || typeof allowedDir !== "string") {
    return false;
  }
  const trimmedTarget = targetPath.trim();
  const trimmedAllowed = allowedDir.trim();
  if (!trimmedTarget || !trimmedAllowed) {
    return false;
  }

  const baseCwd = typeof cwd === "string" && cwd.trim() ? expandHome(cwd.trim()) : process.cwd();
  const resolvedAllowed = realpathSafe(path.resolve(baseCwd, expandHome(trimmedAllowed)));
  const resolvedTarget = realpathSafe(path.resolve(baseCwd, expandHome(trimmedTarget)));

  const prefix = resolvedAllowed.endsWith(path.sep) ? resolvedAllowed : resolvedAllowed + path.sep;
  return resolvedTarget.startsWith(prefix);
}

function skipBalancedParens(str, startIdx) {
  let depth = 1;
  let i = startIdx;
  let quote = null;
  while (i < str.length && depth > 0) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "$" && str[i + 1] === "(") {
        const inner = skipBalancedParens(str, i + 2);
        i = inner;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    i += 1;
  }
  return i;
}

function extractDoubleQuotedSubstitutions(content) {
  const subs = [];
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "$" && content[i + 1] === "(" && content[i + 2] !== "(") {
      const end = skipBalancedParens(content, i + 2);
      if (end > i + 2) {
        subs.push(content.slice(i + 2, end - 1));
        i = end - 1;
      }
    } else if (ch === "`") {
      let j = i + 1;
      while (j < content.length && content[j] !== "`") {
        if (content[j] === "\\") j += 2;
        else j += 1;
      }
      subs.push(content.slice(i + 1, j));
      i = j;
    }
  }
  return subs;
}

/**
 * Tokenize shell command into segments (split on &&, ||, ;, |, |&, &, newlines, parens),
 * capturing unquoted redirections and command substitutions while skipping heredoc bodies.
 */
function scanShell(command) {
  const segments = [];
  const substitutions = [];
  let current = { tokens: [], redirections: [] };

  let buf = "";
  let hasToken = false;
  let pendingRedir = null;
  let pendingHeredocDelim = null;
  let quote = null;

  const flushToken = () => {
    if (!hasToken) return;
    if (pendingRedir !== null) {
      current.redirections.push({ ...pendingRedir, target: buf });
      pendingRedir = null;
    } else {
      current.tokens.push(buf);
    }
    buf = "";
    hasToken = false;
  };

  const flushSegment = () => {
    flushToken();
    if (pendingRedir !== null) {
      current.redirections.push({ ...pendingRedir, target: "" });
      pendingRedir = null;
    }
    if (current.tokens.length > 0 || current.redirections.length > 0) {
      segments.push(current);
      current = { tokens: [], redirections: [] };
    }
  };

  let i = 0;
  while (i < command.length) {
    const ch = command[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        buf += ch;
      }
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        const next = command[i + 1];
        if (next === "\n") {
          i += 2;
          continue;
        }
        if (next !== undefined && ['$', '`', '"', '\\'].includes(next)) {
          buf += next;
          i += 2;
          continue;
        }
        buf += ch;
      } else {
        if (ch === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
          const end = skipBalancedParens(command, i + 2);
          substitutions.push(command.slice(i + 2, end - 1));
          buf += command.slice(i, end);
          i = end;
          continue;
        }
        if (ch === "`") {
          let j = i + 1;
          while (j < command.length && command[j] !== "`") {
            if (command[j] === "\\") j += 2;
            else j += 1;
          }
          substitutions.push(command.slice(i + 1, j));
          buf += command.slice(i, j + 1);
          i = j + 1;
          continue;
        }
        buf += ch;
      }
      i += 1;
      continue;
    }

    // Unquoted mode
    if (ch === "\n") {
      flushSegment();
      i += 1;
      if (pendingHeredocDelim !== null) {
        const delim = pendingHeredocDelim;
        pendingHeredocDelim = null;
        while (i < command.length) {
          const lineEnd = command.indexOf("\n", i);
          const line = lineEnd === -1 ? command.slice(i) : command.slice(i, lineEnd);
          i = lineEnd === -1 ? command.length : lineEnd + 1;
          if (line.trim() === delim) {
            break;
          }
        }
      }
      continue;
    }

    if (ch === "#" && !hasToken) {
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? command.length : nl;
      continue;
    }

    if (ch === "\\") {
      const next = command[i + 1];
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next !== undefined) {
        hasToken = true;
        buf += next;
        i += 2;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      hasToken = true;
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
      const end = skipBalancedParens(command, i + 2);
      substitutions.push(command.slice(i + 2, end - 1));
      hasToken = true;
      buf += command.slice(i, end);
      i = end;
      continue;
    }

    if (ch === "`") {
      let j = i + 1;
      while (j < command.length && command[j] !== "`") {
        if (command[j] === "\\") j += 2;
        else j += 1;
      }
      substitutions.push(command.slice(i + 1, j));
      hasToken = true;
      buf += command.slice(i, j + 1);
      i = j + 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flushToken();
      i += 1;
      continue;
    }

    // Check command separators: &&, ||, ;, |&, |, &, (, )
    if (ch === ";" || ch === "(" || ch === ")") {
      flushSegment();
      i += 1;
      continue;
    }

    if (ch === "|") {
      flushSegment();
      i += command[i + 1] === "|" || command[i + 1] === "&" ? 2 : 1;
      continue;
    }

    if (ch === "&" && command[i + 1] !== ">") {
      flushSegment();
      i += command[i + 1] === "&" ? 2 : 1;
      continue;
    }

    // Heredoc: << or <<-
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      flushToken();
      i += command[i + 2] === "-" ? 3 : 2;
      while (i < command.length && /[ \t]/.test(command[i])) i += 1;
      let delim = "";
      let dQuote = null;
      while (i < command.length) {
        const dc = command[i];
        if (dQuote) {
          if (dc === dQuote) dQuote = null;
          else delim += dc;
          i += 1;
        } else if (dc === "'" || dc === '"') {
          dQuote = dc;
          i += 1;
        } else if (/[\s;|&><]/.test(dc)) {
          break;
        } else {
          delim += dc;
          i += 1;
        }
      }
      if (delim) pendingHeredocDelim = delim;
      continue;
    }

    // Output redirection detection (only when not mid-token unless token is just fd digits or &)
    const rest = command.slice(i);
    const redirMatch = !hasToken
      ? /^(?:(\d+)|(&))?(>>|>\||>&|>)/.exec(rest)
      : /^(\d+)$/.test(buf)
        ? /^(>>|>\||>&|>)/.exec(rest)
        : null;

    if (redirMatch) {
      if (hasToken) {
        // buf is an fd number like "2" right before ">"
        const op = redirMatch[1];
        const fdPrefix = buf;
        buf = "";
        hasToken = false;
        if (op === ">&") {
          // e.g. 2>&1 or 2>&-
          i += op.length;
          const dupMatch = /^(\d+|-)(?=[\s;|&<>]|$)/.exec(command.slice(i));
          if (dupMatch) {
            i += dupMatch[1].length;
            continue;
          }
          pendingRedir = { op: `${fdPrefix}${op}` };
          continue;
        }
        i += op.length;
        if (command[i] === "&") {
          const dupMatch = /^&(\d+|-)(?=[\s;|&<>]|$)/.exec(command.slice(i));
          if (dupMatch) {
            i += dupMatch[0].length;
            continue;
          }
        }
        pendingRedir = { op: `${fdPrefix}${op}` };
        continue;
      }

      const fullMatch = redirMatch[0];
      const op = redirMatch[3];
      i += fullMatch.length;
      if (op === ">&" || command[i] === "&") {
        const dupRegex = op === ">&" ? /^(\d+|-)(?=[\s;|&<>]|$)/ : /^&(\d+|-)(?=[\s;|&<>]|$)/;
        const dupMatch = dupRegex.exec(command.slice(i));
        if (dupMatch) {
          i += dupMatch[0].length;
          continue;
        }
      }
      pendingRedir = { op: fullMatch };
      continue;
    }

    hasToken = true;
    buf += ch;
    i += 1;
  }

  flushSegment();
  return { segments, substitutions };
}

function isAllowedRedirectTarget(target, cwd, allowedWriteDir) {
  const cleaned = target.trim();
  if (!cleaned) return false;
  if (cleaned === "/dev/null") return true;
  if (/^&\d+$/.test(cleaned) || cleaned === "&-") return true;
  if (allowedWriteDir && isPathInsideDir(cleaned, allowedWriteDir, cwd)) return true;
  return false;
}

function stripWrappers(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "{" || tok === "}") {
      idx += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    const base = path.basename(tok);
    if (base === "command") {
      idx += 1;
      let queryOnly = false;
      while (idx < tokens.length && tokens[idx].startsWith("-") && tokens[idx] !== "--") {
        if (tokens[idx].includes("v") || tokens[idx].includes("V")) queryOnly = true;
        idx += 1;
      }
      if (tokens[idx] === "--") idx += 1;
      if (queryOnly) return [];
      continue;
    }
    if (base === "builtin" || base === "nohup" || base === "time") {
      idx += 1;
      continue;
    }
    if (base === "nice") {
      idx += 1;
      if (tokens[idx] === "-n" && idx + 1 < tokens.length) {
        idx += 2;
      } else if (/^-(?:\d+|n\d+|--adjustment=)/.test(tokens[idx] ?? "")) {
        idx += 1;
      }
      continue;
    }
    if (base === "timeout") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const flag = tokens[idx];
        idx += 1;
        if ((flag === "-s" || flag === "-k" || flag === "--signal" || flag === "--kill-after") && idx < tokens.length) {
          idx += 1;
        }
      }
      if (idx < tokens.length) idx += 1; // duration
      continue;
    }
    if (base === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const arg = tokens[idx];
        if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
          idx += 2;
        } else if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          idx += 1;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function checkSedInPlace(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "-e" || arg === "-f" || arg === "--expression" || arg === "--file") {
      i += 1;
      continue;
    }
    if (arg === "--in-place" || arg.startsWith("--in-place=")) {
      return true;
    }
    if (/^-[^-]*i/.test(arg)) {
      return true;
    }
  }
  return false;
}

function checkRubyOrPerlInPlace(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "-e" || arg === "-E") {
      i += 1;
      continue;
    }
    if (!arg.startsWith("-")) break;
    if (arg === "--in-place" || arg.startsWith("--in-place=") || /^-[^-]*i/.test(arg)) {
      return true;
    }
  }
  return false;
}

function checkAwkInPlace(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (arg === "-i" && args[i + 1] === "inplace") return true;
    if (arg === "-iinplace") return true;
    if (arg === "--include" && args[i + 1] === "inplace") return true;
  }
  return false;
}

function checkGit(args) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (!arg.startsWith("-")) break;
    if (GIT_VALUE_GLOBAL_FLAGS.has(arg)) {
      i += 2;
      continue;
    }
    i += 1;
  }

  const sub = (args[i] ?? "").toLowerCase();
  if (!sub) return null;
  const subArgs = args.slice(i + 1);

  if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) {
    return null;
  }

  if (sub === "branch") {
    const mutatingFlag = subArgs.some((a) =>
      [
        "-d",
        "-D",
        "-m",
        "-M",
        "-c",
        "-C",
        "--delete",
        "--move",
        "--copy",
        "--edit-description",
        "--set-upstream-to",
        "-u",
        "--unset-upstream",
      ].includes(a) || /^-[a-zA-Z]*[dDmMcC]/.test(a),
    );
    if (mutatingFlag) {
      return "Mutating `git branch` operations are blocked in Plan mode.";
    }
    const readFlag = subArgs.some((a) =>
      ["-l", "--list", "-a", "--all", "-r", "--remotes", "--show-current", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"].includes(a),
    );
    const hasPositional = subArgs.some((a) => !a.startsWith("-"));
    if (!readFlag && hasPositional) {
      return "Creating a git branch is blocked in Plan mode.";
    }
    return null;
  }

  if (sub === "tag") {
    if (subArgs.length === 0) return null;
    const isDeleteOrCreate = subArgs.some((a) =>
      ["-d", "--delete", "-a", "--annotate", "-s", "--sign", "-f", "--force", "-u"].includes(a),
    );
    if (isDeleteOrCreate) {
      return "Mutating `git tag` operations are blocked in Plan mode.";
    }
    const readOnly = subArgs.some((a) => ["-l", "--list", "-v", "--verify"].includes(a) || /^-n\d*$/.test(a));
    if (readOnly) return null;
    return "Creating a git tag is blocked in Plan mode.";
  }

  if (sub === "remote") {
    const first = (subArgs.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    if (!first || first === "show" || first === "get-url") return null;
    return `Mutating \`git remote ${first}\` is blocked in Plan mode.`;
  }

  if (sub === "stash") {
    const first = (subArgs.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    if (first === "list" || first === "show") return null;
    return "Mutating `git stash` operations are blocked in Plan mode.";
  }

  if (sub === "config") {
    const mutating = subArgs.some((a) =>
      ["--unset", "--unset-all", "--add", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit"].includes(a),
    );
    if (mutating) return "Writing `git config` is blocked in Plan mode.";
    const readOnly = subArgs.some((a) =>
      ["-l", "--list", "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--show-origin", "--show-scope"].includes(a),
    );
    if (readOnly) return null;
    const positionals = subArgs.filter((a) => !a.startsWith("-"));
    if (positionals.length <= 1) return null;
    return "Writing `git config` is blocked in Plan mode.";
  }

  if (sub === "worktree") {
    const first = (subArgs.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    if (first === "list") return null;
    return `Mutating \`git worktree ${first || "command"}\` is blocked in Plan mode.`;
  }

  if (sub === "reflog") {
    const first = (subArgs.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    if (!first || first === "show" || first === "exists") return null;
    return `Mutating \`git reflog ${first}\` is blocked in Plan mode.`;
  }

  if (sub === "submodule") {
    const first = (subArgs.find((a) => !a.startsWith("-")) ?? "").toLowerCase();
    if (!first || first === "status" || first === "summary") return null;
    return `Mutating \`git submodule ${first}\` is blocked in Plan mode.`;
  }

  return `Mutating \`git ${sub}\` is blocked in Plan mode.`;
}

function checkGh(args) {
  const positionals = [];
  let method = "";
  let hasWriteField = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-X" || arg === "--method") {
      method = (args[i + 1] ?? "").toUpperCase();
      i += 1;
      continue;
    }
    if (arg.startsWith("--method=")) {
      method = arg.slice("--method=".length).toUpperCase();
      continue;
    }
    if (arg === "-f" || arg === "-F" || arg === "--field" || arg === "--raw-field" || arg === "--input") {
      hasWriteField = true;
      i += 1;
      continue;
    }
    if (!arg.startsWith("-")) {
      positionals.push(arg.toLowerCase());
    }
  }

  const group = positionals[0];
  const action = positionals[1];
  if (group && action && GH_MUTATING_ACTIONS[group]?.has(action)) {
    return `Mutating \`gh ${group} ${action}\` is blocked in Plan mode.`;
  }

  if (group === "api") {
    const effectiveMethod = method || (hasWriteField ? "POST" : "GET");
    if (["POST", "PUT", "PATCH", "DELETE"].includes(effectiveMethod)) {
      return `Mutating \`gh api\` (${effectiveMethod}) is blocked in Plan mode.`;
    }
  }

  return null;
}

function firstNonFlag(args, valueFlags = []) {
  const valueSet = new Set(valueFlags);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (valueSet.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return { token: arg, index: i };
  }
  return null;
}

function evaluateLauncherArgs(args, opts, depth) {
  // Every token following a `-c` is a candidate command (a flag value could
  // itself be "-c"), so evaluate all of them.
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === "-c") {
      const nested = evaluateShellCommandInternal(args[i + 1], opts, depth + 1);
      if (nested.blocked) return nested;
    }
  }
  return { blocked: false };
}

function evaluateSegmentTokens(tokens, opts, depth) {
  const args = stripWrappers(tokens);
  if (args.length === 0) return { blocked: false };

  const cmd = path.basename(args[0]);
  const cmdLower = cmd.toLowerCase();
  const rest = args.slice(1);

  if (SANDBOX_LAUNCHER_NAMES.has(cmdLower)) {
    return evaluateLauncherArgs(rest, opts, depth);
  }
  if ((cmdLower === "node" || cmdLower === "nodejs") && rest.length > 0) {
    const scriptIndex = rest.findIndex((a) => !a.startsWith("-"));
    if (scriptIndex !== -1 && SANDBOX_LAUNCHER_NAMES.has(path.basename(rest[scriptIndex]).toLowerCase())) {
      return evaluateLauncherArgs(rest.slice(scriptIndex + 1), opts, depth);
    }
  }

  if (PRIVILEGE_COMMANDS.has(cmdLower)) {
    return { blocked: true, reason: `Privilege escalation command \`${cmd}\` is blocked in Plan mode.` };
  }

  if (cmdLower === "tee") {
    let afterDoubleDash = false;
    const targets = [];
    for (const arg of rest) {
      if (!afterDoubleDash && arg === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && arg.startsWith("-") && arg !== "-") continue;
      targets.push(arg);
    }
    for (const target of targets) {
      if (target === "-") continue;
      if (!isAllowedRedirectTarget(target, opts.cwd, opts.allowedWriteDir)) {
        return { blocked: true, reason: `\`tee\` writing to \`${target}\` outside the plan directory is blocked in Plan mode.` };
      }
    }
    return { blocked: false };
  }

  if (DIRECT_MUTATING_COMMANDS.has(cmdLower)) {
    return { blocked: true, reason: `Command \`${cmd}\` is blocked in Plan mode.` };
  }

  if (cmdLower === "sed" && checkSedInPlace(rest)) {
    return { blocked: true, reason: "In-place `sed -i` is blocked in Plan mode." };
  }

  if ((cmdLower === "perl" || cmdLower === "ruby") && checkRubyOrPerlInPlace(rest)) {
    return { blocked: true, reason: `In-place \`${cmd} -i\` is blocked in Plan mode.` };
  }

  if ((cmdLower === "awk" || cmdLower === "gawk") && checkAwkInPlace(rest)) {
    return { blocked: true, reason: `In-place \`${cmd} -i inplace\` is blocked in Plan mode.` };
  }

  if (cmdLower === "find") {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "-delete" || arg === "-ok" || arg === "-okdir") {
        return { blocked: true, reason: `\`find ${arg}\` is blocked in Plan mode.` };
      }
      if (arg === "-exec" || arg === "-execdir") {
        const subTokens = [];
        let j = i + 1;
        while (j < rest.length && rest[j] !== ";" && rest[j] !== "+") {
          subTokens.push(rest[j] === "{}" ? "placeholder" : rest[j]);
          j += 1;
        }
        const nested = evaluateSegmentTokens(subTokens, opts, depth + 1);
        if (nested.blocked) return nested;
        i = j;
      }
    }
    return { blocked: false };
  }

  if (cmdLower === "xargs") {
    const xargsValueFlags = new Set(["-n", "-P", "-L", "-I", "-i", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--max-lines", "--replace", "--delimiter", "--eof", "--max-chars", "--arg-file"]);
    let j = 0;
    while (j < rest.length) {
      const arg = rest[j];
      if (arg === "--") {
        j += 1;
        break;
      }
      if (xargsValueFlags.has(arg)) {
        j += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        j += 1;
        continue;
      }
      break;
    }
    if (j < rest.length) {
      return evaluateSegmentTokens(rest.slice(j), opts, depth + 1);
    }
    return { blocked: false };
  }

  if (cmdLower === "git") {
    const reason = checkGit(rest);
    if (reason) return { blocked: true, reason };
    return { blocked: false };
  }

  if (cmdLower === "npm" || cmdLower === "pnpm" || cmdLower === "yarn" || cmdLower === "bun") {
    const found = firstNonFlag(rest, ["-C", "--prefix", "--cwd", "--filter"]);
    const sub = found?.token.toLowerCase();
    if (sub && JS_PKG_MUTATING_SUBCOMMANDS.has(sub)) {
      return { blocked: true, reason: `Package manager command \`${cmd} ${sub}\` is blocked in Plan mode.` };
    }
    return { blocked: false };
  }

  if (cmdLower === "pip" || cmdLower === "pip3" || cmdLower === "uv") {
    const first = firstNonFlag(rest);
    if (first) {
      const sub = first.token.toLowerCase();
      if (cmdLower === "uv" && sub === "pip") {
        const next = firstNonFlag(rest.slice(first.index + 1));
        if (next && PYTHON_PKG_MUTATING_SUBCOMMANDS.has(next.token.toLowerCase())) {
          return { blocked: true, reason: `Package manager command \`uv pip ${next.token}\` is blocked in Plan mode.` };
        }
      } else if (PYTHON_PKG_MUTATING_SUBCOMMANDS.has(sub)) {
        return { blocked: true, reason: `Package manager command \`${cmd} ${sub}\` is blocked in Plan mode.` };
      }
    }
    return { blocked: false };
  }

  if (cmdLower === "cargo") {
    const first = firstNonFlag(rest);
    const sub = first?.token.toLowerCase();
    if (sub && CARGO_MUTATING_SUBCOMMANDS.has(sub)) {
      return { blocked: true, reason: `Cargo command \`cargo ${sub}\` is blocked in Plan mode.` };
    }
    if (sub === "fmt" && !rest.includes("--check")) {
      return { blocked: true, reason: "Modifying files with `cargo fmt` (without `--check`) is blocked in Plan mode." };
    }
    return { blocked: false };
  }

  if (SYSTEM_PKG_MANAGERS.has(cmdLower)) {
    const first = firstNonFlag(rest);
    const sub = first?.token.toLowerCase();
    if (sub && SYSTEM_PKG_MUTATING_SUBCOMMANDS.has(sub)) {
      return { blocked: true, reason: `System package command \`${cmd} ${sub}\` is blocked in Plan mode.` };
    }
    return { blocked: false };
  }

  if (cmdLower === "systemctl") {
    const first = firstNonFlag(rest);
    const sub = first?.token.toLowerCase();
    if (sub && SYSTEMCTL_MUTATING_SUBCOMMANDS.has(sub)) {
      return { blocked: true, reason: `Service control command \`systemctl ${sub}\` is blocked in Plan mode.` };
    }
    return { blocked: false };
  }

  if (cmdLower === "gh") {
    const reason = checkGh(rest);
    if (reason) return { blocked: true, reason };
    return { blocked: false };
  }

  if (SHELL_INTERPRETERS.has(cmdLower)) {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--") break;
      if ((arg === "-c" || /^-[^-]*c$/.test(arg)) && typeof rest[i + 1] === "string") {
        return evaluateShellCommandInternal(rest[i + 1], opts, depth + 1);
      }
    }
    return { blocked: false };
  }

  if (cmdLower === "python" || cmdLower === "python3" || cmdLower === "python2") {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--") break;
      if (arg === "-c" && typeof rest[i + 1] === "string") {
        if (PYTHON_MUTATION_PATTERN.test(rest[i + 1])) {
          return { blocked: true, reason: "Inline Python file mutation is blocked in Plan mode." };
        }
        break;
      }
    }
    return { blocked: false };
  }

  if (cmdLower === "node" || cmdLower === "nodejs") {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === "--") break;
      if ((arg === "-e" || arg === "--eval") && typeof rest[i + 1] === "string") {
        if (NODE_MUTATION_PATTERN.test(rest[i + 1])) {
          return { blocked: true, reason: "Inline Node.js file mutation is blocked in Plan mode." };
        }
        break;
      }
    }
    return { blocked: false };
  }

  return { blocked: false };
}

function evaluateShellCommandInternal(command, opts, depth) {
  if (typeof command !== "string" || !command.trim()) {
    return { blocked: false };
  }
  if (depth > MAX_SCAN_DEPTH) {
    return { blocked: true, reason: "Nested shell evaluation exceeded maximum depth in Plan mode." };
  }

  const { segments, substitutions } = scanShell(command);

  for (const seg of segments) {
    for (const redir of seg.redirections) {
      if (!isAllowedRedirectTarget(redir.target, opts.cwd, opts.allowedWriteDir)) {
        return {
          blocked: true,
          reason: "Output redirection to a file outside the plan directory is blocked in Plan mode.",
        };
      }
    }
    const result = evaluateSegmentTokens(seg.tokens, opts, depth);
    if (result.blocked) return result;
  }

  for (const sub of substitutions) {
    const result = evaluateShellCommandInternal(sub, opts, depth + 1);
    if (result.blocked) return result;
  }

  // Catch any double-quoted substitutions inside tokens if missed
  for (const seg of segments) {
    for (const tok of seg.tokens) {
      for (const sub of extractDoubleQuotedSubstitutions(tok)) {
        const result = evaluateShellCommandInternal(sub, opts, depth + 1);
        if (result.blocked) return result;
      }
    }
  }

  return { blocked: false };
}

/**
 * Evaluate whether a shell command performs obvious mutations that should be
 * blocked while Plan mode is active.
 */
export function evaluateShellCommand(command, { cwd = process.cwd(), allowedWriteDir } = {}) {
  return evaluateShellCommandInternal(command, { cwd, allowedWriteDir }, 0);
}

// ---------------------------------------------------------------------------
// Conservative read-only classifier.
//
// Identifies commands built only from local utilities that cannot write files,
// execute other programs, or reach the network. The Claude Code hook leaves
// these untouched so Claude's native read-only handling (no approval prompts in
// Plan mode) keeps working; the kernel sandbox would add nothing for them.
// With `restrictPaths` (default) every path argument must also stay inside the
// working directory.
// ---------------------------------------------------------------------------

const AUTO_READ_ONLY_COMMANDS = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "true", "false",
  "stat", "file", "du", "df", "tree", "basename", "dirname", "realpath", "readlink",
  "which", "uname", "whoami", "id", "date", "sort", "uniq", "cut", "tr", "nl",
  "diff", "cmp", "comm", "grep", "egrep", "fgrep", "rg", "find", "fd", "fdfind",
  "jq", "git", "sed", "printenv", "test", "[",
]);

const AUTO_READ_ONLY_FORBIDDEN_FLAGS = {
  sort: ["-o", "--output", "--compress-program"],
  tree: ["-o"],
  file: ["-C", "--compile"],
  date: ["-s", "--set"],
  printf: ["-v"],
  rg: ["--pre", "--pre-glob"],
  find: ["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"],
  fd: ["-x", "--exec", "-X", "--exec-batch"],
  fdfind: ["-x", "--exec", "-X", "--exec-batch"],
};

const GIT_AUTO_READ_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "ls-tree", "cat-file", "blame",
  "shortlog", "describe", "name-rev", "merge-base", "for-each-ref", "show-ref", "rev-list",
  "count-objects", "annotate", "check-ignore", "check-attr", "version", "whatchanged", "grep",
]);
const GIT_AUTO_GLOBAL_FLAGS = new Set(["--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs"]);
const GIT_AUTO_FORBIDDEN_FLAGS = ["--output", "-O", "--open-files-in-pager", "--ext-diff"];

function flagName(token) {
  const eq = token.indexOf("=");
  return eq === -1 ? token : token.slice(0, eq);
}

function isWorkspacePathLike(value, cwd, readDirs) {
  if (readDirs === null) return true; // paths unrestricted
  if (value.startsWith("~")) return false;
  if (value.split("/").includes("..")) return false;
  if (path.isAbsolute(value)) {
    const resolved = path.resolve(value);
    return [cwd, ...readDirs].some((dir) => {
      const rel = path.relative(dir, resolved);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  }
  return true;
}

function isGitAutoReadOnlySubcommand(sub, subArgs) {
  if (GIT_AUTO_READ_SUBCOMMANDS.has(sub)) return true;
  if (sub === "branch" || sub === "tag" || sub === "remote" || sub === "stash" || sub === "worktree") {
    return checkGit([sub, ...subArgs]) === null;
  }
  return false;
}

function segmentIsAutoReadOnly(tokens, cwd, readDirs) {
  if (tokens.length === 0) return false;
  const [cmd, ...args] = tokens;
  if (cmd.includes("/") || cmd.includes("=") || !AUTO_READ_ONLY_COMMANDS.has(cmd)) return false;

  // sed only in its pure "print line range" form: sed -n 'N[,M]p' [file...]
  // (any other script could use the `w`/`e` commands to write or execute).
  if (cmd === "sed") {
    if (args[0] !== "-n" || !/^\d+(,\d+)?p$/.test(args[1] ?? "")) return false;
    return args.slice(2).every((a) => !a.startsWith("-") && isWorkspacePathLike(a, cwd, readDirs));
  }

  let rest = args;
  let forbidden = AUTO_READ_ONLY_FORBIDDEN_FLAGS[cmd] ?? [];
  if (cmd === "git") {
    let i = 0;
    while (i < args.length && args[i].startsWith("-")) {
      if (!GIT_AUTO_GLOBAL_FLAGS.has(args[i])) return false;
      i += 1;
    }
    const sub = args[i] ?? "";
    rest = args.slice(i + 1);
    if (!isGitAutoReadOnlySubcommand(sub, rest)) return false;
    forbidden = GIT_AUTO_FORBIDDEN_FLAGS;
  }

  const isForbidden = (name) =>
    forbidden.some((f) => {
      if (name === f) return true;
      // Combined short options or attached short-option values, e.g. `sort -uo out`, `sort -o/tmp/out`, `fd -x/bin/sh`.
      return /^-[A-Za-z]$/.test(f) && !name.startsWith("--") && name.length > 2 && name.slice(1).includes(f[1]);
    });

  let positionals = 0;
  for (const arg of rest) {
    if (arg.startsWith("-") && arg !== "-") {
      if (isForbidden(flagName(arg))) return false;
      if (arg.includes("=") && !isWorkspacePathLike(arg.slice(arg.indexOf("=") + 1), cwd, readDirs)) return false;
      continue;
    }
    positionals += 1;
    if (!isWorkspacePathLike(arg, cwd, readDirs)) return false;
  }
  // `uniq IN OUT` writes OUT.
  if (cmd === "uniq" && positionals > 1) return false;
  return true;
}

/**
 * Quote-aware scanner for `isAutoApprovableReadOnly`.
 *
 * Returns an array of token lists (one per command segment) when the command
 * contains only safe shell syntax, or `null` if ANY construct could expand,
 * substitute, redirect outside `/dev/null`, group, background, or desync
 * quoting:
 * - Inside `'...'`: all characters are literal.
 * - Inside `"..."`: regex escapes (`\|`, `\.`, `\b`, `\s`, `\"`), parens,
 *   braces, `<`, `>`, and `!` are literal; unescaped backticks and `$`
 *   followed by an expansion trigger (`[A-Za-z0-9_{(*@#?$!-]`) are rejected.
 * - Unquoted: only `;`, `&&`, `||`, `|`, `|&`, `\n`, comments, and benign
 *   redirections (`2>/dev/null`, `1>/dev/null`, `>/dev/null`, `&>/dev/null`,
 *   `2>&1`, `1>&2`, `>&2`, `>&1`, `2>&-`) are accepted.
 */
function scanAutoReadOnly(command) {
  const segments = [];
  let tokens = [];
  let buf = "";
  let hasToken = false;
  let tokenHadQuote = false;
  let pendingDevNull = false;
  let quote = null;

  const flushToken = () => {
    if (!hasToken) return true;
    if (pendingDevNull) {
      if (buf !== "/dev/null") return false;
      pendingDevNull = false;
    } else {
      tokens.push(buf);
    }
    buf = "";
    hasToken = false;
    tokenHadQuote = false;
    return true;
  };

  const flushSegment = () => {
    if (!flushToken()) return false;
    if (pendingDevNull) return false;
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
    return true;
  };

  let i = 0;
  while (i < command.length) {
    const ch = command[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        buf += ch;
      }
      i += 1;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        i += 1;
        continue;
      }
      if (ch === "\\") {
        const next = command[i + 1];
        // Reject trailing backslash or line continuation `\<newline>` (bash removes `\<newline>`
        // before `$` expansion, so `"$\<newline>(cmd)"` executes `cmd`).
        if (next === undefined || next === "\n") return null;
        if (next === "$" || next === "`" || next === '"' || next === "\\") {
          buf += next;
        } else {
          buf += `\\${next}`;
        }
        i += 2;
        continue;
      }
      if (ch === "`") return null;
      if (ch === "$") {
        const next = command[i + 1];
        if (next !== undefined && /[A-Za-z0-9_{(*@#?$!-]/.test(next)) {
          return null;
        }
        buf += "$";
        i += 1;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    // Unquoted mode
    if (ch === "\r" || ch === "\\" || ch === "`" || ch === "$" || ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "<" || ch === "!") {
      return null;
    }

    if (ch === "#" && !hasToken && !pendingDevNull) {
      const nl = command.indexOf("\n", i);
      i = nl === -1 ? command.length : nl;
      continue;
    }

    if (ch === "'" || ch === '"') {
      hasToken = true;
      tokenHadQuote = true;
      quote = ch;
      i += 1;
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (!flushToken()) return null;
      i += 1;
      continue;
    }

    if (ch === "\n" || ch === ";") {
      if (!flushSegment()) return null;
      i += 1;
      continue;
    }

    if (ch === "|") {
      if (!flushSegment()) return null;
      i += command[i + 1] === "|" || command[i + 1] === "&" ? 2 : 1;
      continue;
    }

    if (ch === "&") {
      if (command[i + 1] === "&") {
        if (!flushSegment()) return null;
        i += 2;
        continue;
      }
      if (command[i + 1] === ">") {
        if (!flushToken()) return null;
        if (pendingDevNull) return null;
        i += command[i + 2] === ">" ? 3 : 2;
        pendingDevNull = true;
        continue;
      }
      return null;
    }

    // Unquoted output redirection: allow only standard fd duplications (`2>&1`, `1>&2`, `>&2`, `>&1`, `2>&-`)
    // or redirections whose target is literally `/dev/null`.
    if (ch === ">") {
      if (!pendingDevNull && hasToken && !tokenHadQuote && /^\d+$/.test(buf)) {
        buf = "";
        hasToken = false;
        tokenHadQuote = false;
      } else {
        if (!flushToken()) return null;
      }
      if (pendingDevNull) return null;

      const next = command[i + 1];
      if (next === ">" || next === "|") {
        i += 2;
        pendingDevNull = true;
        continue;
      }
      if (next === "&") {
        i += 2;
        const dupMatch = /^([12]|-)(?=[\s;|&<>\n]|$)/.exec(command.slice(i));
        if (dupMatch) {
          i += dupMatch[1].length;
          continue;
        }
        pendingDevNull = true;
        continue;
      }
      i += 1;
      pendingDevNull = true;
      continue;
    }

    hasToken = true;
    buf += ch;
    i += 1;
  }

  if (quote !== null) return null;
  if (!flushSegment()) return null;
  return segments;
}

/**
 * True only for commands that are clearly read-only, local, and confined to the
 * working directory. Conservative by design: `false` just means "let Claude's
 * normal permission flow decide".
 */
export function isAutoApprovableReadOnly(command, { cwd = process.cwd(), readDirs = [], restrictPaths = true } = {}) {
  if (typeof command !== "string" || !command.trim() || command.length > 4000) return false;

  const segments = scanAutoReadOnly(command);
  if (segments === null || segments.length === 0) return false;

  const base = typeof cwd === "string" && cwd.trim() ? path.resolve(cwd) : process.cwd();
  for (const tokens of segments) {
    if (!segmentIsAutoReadOnly(tokens, base, restrictPaths ? readDirs : null)) return false;
  }
  return true;
}
