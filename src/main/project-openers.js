"use strict";

const path = require("path");
const { spawn } = require("child_process");

const WINDOWS_NATIVE_EXTENSIONS = new Set([".exe", ".com"]);
const WINDOWS_SCRIPT_EXTENSIONS = new Set([".cmd", ".bat"]);
const OPENER_BIN_ENV = "PI_DESKTOP_PROJECT_OPENER_BIN";
const OPENER_TARGET_ENV = "PI_DESKTOP_PROJECT_OPENER_TARGET";
const OPENER_ARG_ENV_PREFIX = "PI_DESKTOP_PROJECT_OPENER_ARG_";

function windowsCommandRank(command) {
  const ext = path.extname(String(command)).toLowerCase();
  if (WINDOWS_NATIVE_EXTENSIONS.has(ext)) return 0;
  if (WINDOWS_SCRIPT_EXTENSIONS.has(ext)) return 1;
  return Number.POSITIVE_INFINITY;
}

/** Pick a command that Node can launch on the current platform. */
function selectProjectOpenerCommand(commands, platform = process.platform) {
  const unique = [...new Set((commands || []).map((item) => String(item || "").trim()).filter(Boolean))];
  if (platform !== "win32") return unique[0] || null;

  let selected = null;
  let selectedRank = Number.POSITIVE_INFINITY;
  for (const command of unique) {
    const rank = windowsCommandRank(command);
    if (rank < selectedRank) {
      selected = command;
      selectedRank = rank;
    }
  }
  return selected;
}

function createProjectOpenerSpawnSpec(command, target, options = {}) {
  const platform = options.platform || process.platform;
  const isArgList = Array.isArray(target);
  const argList = isArgList ? target.map((item) => String(item)) : [String(target)];
  const baseOptions = {
    detached: true,
    stdio: "ignore",
    windowsHide: platform === "win32",
  };

  if (platform === "darwin" && command.endsWith(".app")) {
    const args = isArgList && argList.length > 1
      ? ["-a", command, "--args", ...argList]
      : ["-a", command, ...argList];
    return { command: "/usr/bin/open", args, options: baseOptions };
  }

  if (platform === "win32" && WINDOWS_SCRIPT_EXTENSIONS.has(path.extname(command).toLowerCase())) {
    const baseEnv = options.env || process.env;
    const comspec = baseEnv.ComSpec || baseEnv.COMSPEC || "cmd.exe";
    if (!isArgList) {
      const env = {
        ...baseEnv,
        [OPENER_BIN_ENV]: command,
        [OPENER_TARGET_ENV]: argList[0],
      };
      return {
        command: comspec,
        args: ["/d", "/s", "/c", `""%${OPENER_BIN_ENV}%" "%${OPENER_TARGET_ENV}%""`],
        options: {
          ...baseOptions,
          env,
          // cmd.exe parses the text after /c itself. Passing it verbatim preserves
          // the nested quotes around paths containing spaces or shell metacharacters.
          windowsVerbatimArguments: true,
        },
      };
    }
    const env = { ...baseEnv, [OPENER_BIN_ENV]: command };
    const argTokens = argList.map((value, index) => {
      const key = `${OPENER_ARG_ENV_PREFIX}${index}`;
      env[key] = value;
      return `"%${key}%"`;
    });
    const cmdLine = [`"%${OPENER_BIN_ENV}%"`, ...argTokens].join(" ");
    return {
      command: comspec,
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      options: {
        ...baseOptions,
        env,
        windowsVerbatimArguments: true,
      },
    };
  }

  return { command, args: argList, options: baseOptions };
}

/** Launch an IDE and report both synchronous spawn failures and async ENOENT errors. */
function launchProjectOpener(command, target, options = {}) {
  const spawnImpl = options.spawnImpl || spawn;
  const spec = createProjectOpenerSpawnSpec(command, target, options);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(spec.command, spec.args, spec.options);
    } catch (err) {
      reject(err);
      return;
    }
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

module.exports = {
  createProjectOpenerSpawnSpec,
  launchProjectOpener,
  selectProjectOpenerCommand,
};
