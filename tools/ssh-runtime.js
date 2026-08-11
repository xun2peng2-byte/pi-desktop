"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const SSHPASS_VERSION = "1.10.0";
const OPENSSH_VERSION = "10.0.0.0p2-Preview";
const SSHPASS_ZIP_SHA256 = "5f3913ca790b1311a8c08ee1802c4c6eac2a3062a662288a63ac49dda04eef3f";
const SSHPASS_SOURCE_SHA256 = "f58cba4f3e8003d9efd69177106224791e6743778994abcb90e2842774c4fa52";
const SSHPASS_EXE_SHA256 = "910c2644ad88b01d81f42044485b4b0fff826648671b4fe48282a6f29cdfe87b";
const OPENSSH_ZIP_SHA256 = "23f50f3458c4c5d0b12217c6a5ddfde0137210a30fa870e98b29827f7b43aba5";
const OPENSSH_EXE_SHA256 = "6890c128c86cc2c38aad9fcb32a82b851ff3d38c714a1f656b8e445d7cd5e1c6";
const SFTP_EXE_SHA256 = "97271ea46fa2eeb5e9e22cd5e919931727a2a11f79993c1ef151b4f618d9fd22";
const SSHPASS_ZIP_URL = `https://github.com/sharpninja/sshpass-win64/releases/download/v${SSHPASS_VERSION}/sshpass-win64-${SSHPASS_VERSION}.zip`;
const SSHPASS_SOURCE_URL = `https://codeload.github.com/sharpninja/sshpass-win64/tar.gz/refs/tags/v${SSHPASS_VERSION}`;
const OPENSSH_ZIP_URL = `https://github.com/PowerShell/Win32-OpenSSH/releases/download/${OPENSSH_VERSION}/OpenSSH-Win64.zip`;

function platformDirName() {
  return `${process.platform}-${process.arch}`;
}

function vendorDir() {
  return path.join(ROOT, "vendor", "ssh", platformDirName());
}

function executablePath() {
  return path.join(vendorDir(), process.platform === "win32" ? "sshpass.exe" : "sshpass");
}

function sshPath() {
  return path.join(vendorDir(), process.platform === "win32" ? "ssh.exe" : "ssh");
}

function sftpPath() {
  return path.join(vendorDir(), process.platform === "win32" ? "sftp.exe" : "sftp");
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function findExecutable(name) {
  const explicit = name === "sshpass"
    ? process.env.PI_DESKTOP_SSHPASS_PATH
    : name === "sftp" ? process.env.PI_DESKTOP_SFTP_PATH : process.env.PI_DESKTOP_SSH_PATH;
  const candidates = [explicit, `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`];
  for (const dir of String(process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, name));
  }
  return candidates.find((file) => file && fs.existsSync(file)) || null;
}

function commandVersion(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  const text = `${result.stdout || ""}\n${result.stderr || ""}`;
  return /(?:sshpass\s+)?([0-9]+(?:\.[0-9]+)+)/i.exec(text)?.[1] || "system";
}

function getOnce(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { "user-agent": "pi-desktop-ssh-runtime" } }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && redirects > 0) {
        response.resume();
        resolve(getOnce(new URL(response.headers.location, url).toString(), redirects - 1));
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`download failed: HTTP ${response.statusCode} ${url}`));
        return;
      }
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve(Buffer.concat(chunks)));
      response.on("error", reject);
    }).on("error", reject);
  });
}

async function get(url, attempts = 4) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await getOnce(url);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
  throw lastError;
}

function extractArchive(archive, destination) {
  if (process.platform !== "win32") throw new Error("bundled SSH runtime currently supports win32-x64 only");
  fs.mkdirSync(destination, { recursive: true });
  execFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), [
    "-xf", archive, "-C", destination,
  ], { stdio: "ignore" });
}

function verified() {
  const sshpass = executablePath();
  const ssh = sshPath();
  const sftp = sftpPath();
  return fs.existsSync(sshpass) && fs.existsSync(ssh) && fs.existsSync(sftp) &&
    sha256(sshpass) === SSHPASS_EXE_SHA256 && sha256(ssh) === OPENSSH_EXE_SHA256 &&
    sha256(sftp) === SFTP_EXE_SHA256;
}

function ensureDarwinSshpass() {
  const destination = vendorDir();
  const bundled = executablePath();
  const systemSsh = findExecutable("ssh");
  const systemSftp = findExecutable("sftp");
  if (fs.existsSync(bundled) && systemSsh && systemSftp) {
    return {
      available: true,
      path: bundled,
      sshPath: systemSsh,
      sftpPath: systemSftp,
      version: commandVersion(bundled, ["-V"]),
      openSshVersion: commandVersion(systemSsh, ["-V"]),
      downloaded: false,
    };
  }
  const source = findExecutable("sshpass");
  if (!source || !systemSsh || !systemSftp) {
    return { available: false, reason: "macOS 打包需要 sshpass 和系统 OpenSSH；请先安装 sshpass" };
  }
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });
  const realSource = fs.realpathSync(source);
  fs.copyFileSync(realSource, bundled);
  fs.chmodSync(bundled, 0o755);
  const license = [
    path.join(path.dirname(path.dirname(realSource)), "COPYING"),
    path.join(path.dirname(path.dirname(path.dirname(realSource))), "COPYING"),
  ].find((file) => fs.existsSync(file));
  if (license) fs.copyFileSync(license, path.join(destination, "SSHPASS-COPYING"));
  fs.writeFileSync(path.join(destination, "SOURCE.json"), JSON.stringify({
    sshpass: { source: realSource, version: commandVersion(realSource, ["-V"]), sha256: sha256(bundled) },
    openSsh: { source: systemSsh, bundled: false },
  }, null, 2) + "\n");
  return {
    available: true,
    path: bundled,
    sshPath: systemSsh,
    sftpPath: systemSftp,
    version: commandVersion(bundled, ["-V"]),
    openSshVersion: commandVersion(systemSsh, ["-V"]),
    downloaded: false,
  };
}

async function ensureSshpass() {
  if (process.platform === "darwin") return ensureDarwinSshpass();
  if (process.platform !== "win32" || process.arch !== "x64") {
    return { available: false, reason: `no bundled SSH runtime for ${platformDirName()}` };
  }
  if (verified()) {
    return {
      available: true,
      path: executablePath(),
      sshPath: sshPath(),
      sftpPath: sftpPath(),
      version: SSHPASS_VERSION,
      openSshVersion: OPENSSH_VERSION,
      downloaded: false,
    };
  }

  const destination = vendorDir();
  const tempRoot = path.join(ROOT, "vendor", "ssh", `.prepare-${process.pid}-${Date.now()}`);
  const sshpassZip = path.join(tempRoot, "sshpass.zip");
  const sshpassSource = path.join(tempRoot, "sshpass-source.tar.gz");
  const openSshZip = path.join(tempRoot, "openssh.zip");
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  try {
    const [sshpassBytes, sourceBytes, openSshBytes] = await Promise.all([
      get(SSHPASS_ZIP_URL), get(SSHPASS_SOURCE_URL), get(OPENSSH_ZIP_URL),
    ]);
    fs.writeFileSync(sshpassZip, sshpassBytes);
    fs.writeFileSync(sshpassSource, sourceBytes);
    fs.writeFileSync(openSshZip, openSshBytes);
    if (sha256(sshpassZip) !== SSHPASS_ZIP_SHA256) throw new Error("sshpass package checksum mismatch");
    if (sha256(sshpassSource) !== SSHPASS_SOURCE_SHA256) throw new Error("sshpass source checksum mismatch");
    if (sha256(openSshZip) !== OPENSSH_ZIP_SHA256) throw new Error("Win32-OpenSSH package checksum mismatch");

    const sshpassStage = path.join(tempRoot, "sshpass");
    const openSshStage = path.join(tempRoot, "openssh");
    extractArchive(sshpassZip, sshpassStage);
    extractArchive(openSshZip, openSshStage);
    const openSshRoot = path.join(openSshStage, "OpenSSH-Win64");
    if (sha256(path.join(sshpassStage, "sshpass.exe")) !== SSHPASS_EXE_SHA256) {
      throw new Error("sshpass executable checksum mismatch");
    }
    if (sha256(path.join(openSshRoot, "ssh.exe")) !== OPENSSH_EXE_SHA256) {
      throw new Error("Win32-OpenSSH executable checksum mismatch");
    }
    if (sha256(path.join(openSshRoot, "sftp.exe")) !== SFTP_EXE_SHA256) {
      throw new Error("Win32-OpenSSH SFTP executable checksum mismatch");
    }

    const stage = path.join(tempRoot, "stage");
    fs.mkdirSync(stage);
    fs.copyFileSync(path.join(sshpassStage, "sshpass.exe"), path.join(stage, "sshpass.exe"));
    fs.copyFileSync(path.join(sshpassStage, "COPYING"), path.join(stage, "SSHPASS-COPYING"));
    fs.copyFileSync(path.join(sshpassStage, "README.md"), path.join(stage, "SSHPASS-README.md"));
    fs.copyFileSync(path.join(sshpassStage, "sshpass.1"), path.join(stage, "sshpass.1"));
    fs.copyFileSync(sshpassSource, path.join(stage, `sshpass-win64-${SSHPASS_VERSION}-source.tar.gz`));
    for (const file of ["ssh.exe", "sftp.exe", "libcrypto.dll", "LICENSE.txt", "NOTICE.txt"]) {
      fs.copyFileSync(path.join(openSshRoot, file), path.join(stage, file));
    }
    fs.writeFileSync(path.join(stage, "SOURCE.json"), JSON.stringify({
      sshpass: {
        project: "sshpass-win64",
        version: SSHPASS_VERSION,
        packageUrl: SSHPASS_ZIP_URL,
        sourceUrl: SSHPASS_SOURCE_URL,
        packageSha256: SSHPASS_ZIP_SHA256,
        sourceSha256: SSHPASS_SOURCE_SHA256,
        executableSha256: SSHPASS_EXE_SHA256,
      },
      openSsh: {
        project: "PowerShell/Win32-OpenSSH",
        version: OPENSSH_VERSION,
        packageUrl: OPENSSH_ZIP_URL,
        packageSha256: OPENSSH_ZIP_SHA256,
        executableSha256: OPENSSH_EXE_SHA256,
        sftpExecutableSha256: SFTP_EXE_SHA256,
      },
    }, null, 2) + "\n");

    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.renameSync(stage, destination);
    return {
      available: true,
      path: executablePath(),
      sshPath: sshPath(),
      sftpPath: sftpPath(),
      version: SSHPASS_VERSION,
      openSshVersion: OPENSSH_VERSION,
      downloaded: true,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

module.exports = {
  OPENSSH_EXE_SHA256,
  OPENSSH_VERSION,
  SFTP_EXE_SHA256,
  SSHPASS_EXE_SHA256,
  SSHPASS_VERSION,
  ensureSshpass,
  executablePath,
  platformDirName,
  sftpPath,
  sshPath,
  vendorDir,
};

if (require.main === module) {
  ensureSshpass()
    .then((result) => process.stdout.write(JSON.stringify(result) + "\n"))
    .catch((error) => {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    });
}
