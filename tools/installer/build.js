"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

function findIscc() {
  const candidates = [
    "C:/Program Files (x86)/Inno Setup 6/ISCC.exe",
    "C:/Program Files/Inno Setup 6/ISCC.exe",
    path.join(process.env.LOCALAPPDATA || "", "Programs", "Inno Setup 6", "ISCC.exe"),
  ];
  // 用户级安装的目录名由安装者决定（本机是 "Programs/Inno"），按前缀补全候选
  const programsDir = path.join(process.env.LOCALAPPDATA || "", "Programs");
  if (fs.existsSync(programsDir)) {
    for (const name of fs.readdirSync(programsDir)) {
      if (/^inno/i.test(name)) candidates.push(path.join(programsDir, name, "ISCC.exe"));
    }
  }
  const file = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (file) return file;
  const lookup = spawnSync("where.exe", ["iscc.exe"], { encoding: "utf8", windowsHide: true });
  if (lookup.status === 0) return lookup.stdout.split(/\r?\n/).find(Boolean);
  throw new Error("Inno Setup 6 was not found; install it with: winget install JRSoftware.InnoSetup");
}

function buildInstaller(version, packageName, {
  releaseDir = path.resolve(__dirname, "../../release"),
  output = path.join(releaseDir, "installer", `pi-desktop-setup-${version}.exe`),
} = {}) {
  const source = path.join(releaseDir, `${packageName}-${process.platform}-${process.arch}`);
  const pkg = JSON.parse(fs.readFileSync(path.join(source, "resources", "app", "package.json"), "utf8"));
  if (pkg.version !== version) throw new Error("安装包版本不匹配");
  const executable = path.join(source, packageName + ".exe");
  if (!fs.statSync(executable, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("安装包缺少主程序 " + executable);
  }
  const iscc = findIscc();
  fs.mkdirSync(path.dirname(output), { recursive: true });
  // 源路径已足够短且不含特殊字符时直接交由 Inno Setup 编译，省去 480MB robocopy 开销；
  // 否则复制到独立的短路径暂存目录，避免 Inno Setup 遇到过长的嵌套依赖路径。
  const useDirect = source.length < 60 && !/[&^%!;"'()]/.test(source);
  const staging = useDirect ? null : fs.mkdtempSync(path.join(os.tmpdir(), "pi-setup-"));
  const sourceDir = staging || source;
  try {
    if (staging) {
      const copied = spawnSync("robocopy", [source, staging, "/E", "/R:1", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
        { stdio: "inherit", windowsHide: true });
      if (copied.error) throw copied.error;
      if (copied.status === null || copied.status > 7) throw new Error(`robocopy failed with exit code ${copied.status}`);
    }
    execFileSync(iscc, [
      "/Q", `/DAppVersion=${version}`, `/DSourceDir=${sourceDir}`, "/O" + path.dirname(output),
      "/F" + path.basename(output, ".exe"), path.join(__dirname, "pi-desktop.iss"),
    ], { stdio: "inherit", windowsHide: true });
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
  if (!fs.statSync(output).size) throw new Error(`Installer was not created: ${output}`);
  return output;
}

module.exports = { buildInstaller };
