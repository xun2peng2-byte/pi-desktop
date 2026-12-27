"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

// Both helpers use the .NET Framework shipped with Windows. Build before
// launching Electron so agent processes never need to compile native bindings.
function buildWindowsUi(appDir = ROOT) {
  if (process.platform !== "win32") return;
  const framework = path.join(process.env.SystemRoot || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319");
  const destination = path.join(appDir, "runtime", "native", "windows-ui");
  fs.mkdirSync(destination, { recursive: true });
  for (const name of ["window-debug", "remote-display"]) {
    const source = path.join(ROOT, "native", "windows-ui", name + ".cs");
    const target = path.join(destination, name + ".exe");
    if (appDir === ROOT && fs.existsSync(target) &&
        fs.statSync(target).mtimeMs >= Math.max(fs.statSync(source).mtimeMs, fs.statSync(__filename).mtimeMs)) continue;
    const libraries = name === "remote-display" ? ["System.Windows.Forms"] :
      ["System.Drawing", "System.Web.Extensions", "WPF/UIAutomationClient", "WPF/UIAutomationTypes", "WPF/WindowsBase"];
    execFileSync(path.join(framework, "csc.exe"), [
      "/nologo", "/optimize+", "/target:exe", "/out:" + target,
      ...libraries.map(lib => "/reference:" + path.join(framework, lib + ".dll")), source,
    ], { windowsHide: true, stdio: "inherit" });
  }
}

if (require.main === module) buildWindowsUi();
module.exports = { buildWindowsUi };
