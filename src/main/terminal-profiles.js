"use strict";

// 跨平台 Shell Profile 发现模块：为 Warp 风格终端模式列出可用的本地 Shell（PowerShell 7 /
// Windows PowerShell / Git Bash / CMD / WSL / zsh / bash / fish），供新建标签与分屏选择。

const path = require("node:path");
const { integrationKind } = require("./shell-integration");

function findInPath(binaryName, env = process.env, existsSync = () => false, platform = process.platform) {
  const rawPath = env.PATH || env.Path || "";
  if (!rawPath) return "";
  const sep = platform === "win32" ? ";" : ":";
  for (const entry of rawPath.split(sep)) {
    const dir = entry.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const candidate = path.join(dir, binaryName);
    if (existsSync(candidate)) return candidate;
  }
  return "";
}

function normalizePathKey(file, platform) {
  const clean = String(file || "").replace(/\\/g, "/").trim();
  return platform === "win32" ? clean.toLowerCase() : clean;
}

function discoverProfiles({
  platform = process.platform,
  env = process.env,
  existsSync = () => false,
  bundledBashPath = "",
} = {}) {
  const profiles = [];
  const seen = new Set();

  const add = ({ id, label, file, args = [], icon = "shell", custom = false }) => {
    if (!file || !existsSync(file)) return;
    const key = `${id}:${normalizePathKey(file, platform)}`;
    if (seen.has(key)) return;
    seen.add(key);
    profiles.push({
      id,
      label,
      file,
      args,
      icon,
      custom,
      supportsIntegration: !custom && !!integrationKind(file),
    });
  };

  const override = String(env.PI_DESKTOP_TERMINAL_SHELL || "").trim();
  if (override && existsSync(override)) {
    const base = override.replace(/\\/g, "/").split("/").pop().replace(/\.exe$/i, "");
    add({ id: "custom", label: base || "自定义 Shell", file: override, args: [], icon: "shell", custom: true });
  }

  if (platform === "win32") {
    const root = env.SystemRoot || env.WINDIR || "C:\\Windows";
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA || "";

    const pwshCandidates = [
      findInPath("pwsh.exe", env, existsSync, platform),
      path.join(programFiles, "PowerShell", "7", "pwsh.exe"),
      path.join(programFiles, "PowerShell", "7-preview", "pwsh.exe"),
      localAppData ? path.join(localAppData, "Microsoft", "WindowsApps", "pwsh.exe") : "",
    ].filter(Boolean);
    const pwsh = pwshCandidates.find((file) => existsSync(file));
    if (pwsh) add({ id: "pwsh", label: "PowerShell 7", file: pwsh, args: ["-NoLogo"], icon: "powershell" });

    const winPs = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    add({ id: "powershell", label: "Windows PowerShell", file: winPs, args: ["-NoLogo"], icon: "powershell" });

    const gitBashCandidates = [
      path.join(programFiles, "Git", "bin", "bash.exe"),
      path.join(programFiles, "Git", "usr", "bin", "bash.exe"),
      path.join(programFilesX86, "Git", "bin", "bash.exe"),
      localAppData ? path.join(localAppData, "Programs", "Git", "bin", "bash.exe") : "",
      bundledBashPath || "",
    ].filter(Boolean);
    const gitBash = gitBashCandidates.find((file) => existsSync(file));
    if (gitBash) add({ id: "git-bash", label: "Git Bash", file: gitBash, args: [], icon: "bash" });

    const cmd = env.ComSpec || env.COMSPEC || path.join(root, "System32", "cmd.exe");
    add({ id: "cmd", label: "Command Prompt", file: cmd, args: [], icon: "cmd" });

    const wsl = path.join(root, "System32", "wsl.exe");
    add({ id: "wsl", label: "WSL", file: wsl, args: [], icon: "linux" });
  } else {
    const userShell = String(env.SHELL || "").trim();
    const userShellBase = userShell ? path.basename(userShell).replace(/\.exe$/i, "").toLowerCase() : "";
    const userShellKind = userShell ? integrationKind(userShell) : "";
    // Bash 使用 --init-file 注入 OSC 133 集成脚本；若前置 -l 会触发 GNU 长选项解析错误或跳过 --init-file。
    const userShellArgs = (userShellKind === "bash" || userShellBase === "sh") ? [] : ["-l"];
    const unixCandidates = [
      userShell ? { id: "default", label: path.basename(userShell), file: userShell, args: userShellArgs, icon: userShellKind || "shell" } : null,
      { id: "zsh", label: "Zsh", file: "/bin/zsh", args: ["-l"], icon: "zsh" },
      { id: "zsh-opt", label: "Zsh (Homebrew)", file: "/opt/homebrew/bin/zsh", args: ["-l"], icon: "zsh" },
      { id: "bash", label: "Bash", file: "/bin/bash", args: [], icon: "bash" },
      { id: "bash-usr", label: "Bash", file: "/usr/bin/bash", args: [], icon: "bash" },
      { id: "fish", label: "Fish", file: findInPath("fish", env, existsSync, platform) || "/opt/homebrew/bin/fish", args: ["-l"], icon: "shell" },
      { id: "sh", label: "sh", file: "/bin/sh", args: [], icon: "shell" },
    ].filter(Boolean);

    const seenFiles = new Set();
    for (const item of unixCandidates) {
      if (!item.file || !existsSync(item.file)) continue;
      const key = normalizePathKey(item.file, platform);
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      add(item);
    }
  }

  const defaultProfileId = profiles.length ? profiles[0].id : "";
  return {
    profiles: profiles.map((p, index) => ({ ...p, isDefault: index === 0 })),
    defaultProfileId,
  };
}

function resolveProfile(profiles, profileId) {
  if (!Array.isArray(profiles) || !profiles.length) return null;
  if (typeof profileId === "string" && profileId.trim()) {
    const exact = profiles.find((p) => p.id === profileId.trim());
    if (exact) return exact;
  }
  return profiles[0];
}

module.exports = {
  discoverProfiles,
  resolveProfile,
  findInPath,
};
