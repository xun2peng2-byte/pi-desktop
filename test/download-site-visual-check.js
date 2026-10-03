"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");

const ROOT = path.join(__dirname, "..");
const SITE_ROOT = path.join(ROOT, "deploy", "pi-desktop-site", "site");
const RELEASE_ROOT = path.join(ROOT, "release", "site", process.env.PI_SITE_TARGET || "tjzx");
const OUTPUT_ROOT = path.join(ROOT, "release");

const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function safeFile(root, relative) {
  const file = path.resolve(root, relative.replace(/^[/\\]+/, ""));
  return file === root || file.startsWith(root + path.sep) ? file : null;
}

function serveFile(response, file) {
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404).end("not found");
    return;
  }
  response.writeHead(200, { "content-type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream" });
  fs.createReadStream(file).pipe(response);
}

function startServer() {
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    if (pathname === "/api/v1/release") return serveFile(response, path.join(RELEASE_ROOT, "release.json"));
    if (pathname.startsWith("/update/")) return serveFile(response, safeFile(path.join(RELEASE_ROOT, "update"), pathname.slice(8)));
    if (pathname.startsWith("/downloads/")) return serveFile(response, safeFile(path.join(RELEASE_ROOT, "downloads"), pathname.slice(11)));
    const relative = pathname === "/" ? "index.html" : pathname;
    return serveFile(response, safeFile(SITE_ROOT, relative));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function waitForPage(window) {
  await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      const ready = document.documentElement.dataset.releaseStatus === "ready";
      const heroImage = document.querySelector(".hero-media img");
      const heroReady = heroImage && heroImage.complete && heroImage.naturalWidth > 0;
      if (ready && heroReady) return resolve(true);
      if (Date.now() - started > 15000) return reject(new Error("page readiness timeout"));
      setTimeout(poll, 100);
    };
    poll();
  })`);
}

async function inspect(window) {
  return window.webContents.executeJavaScript(`(() => {
    const width = document.documentElement.clientWidth;
    const overflow = Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - width;
    const hero = document.querySelector(".hero").getBoundingClientRect();
    const next = document.querySelector(".signal-band").getBoundingClientRect();
    const downloadLinks = Array.from(document.querySelectorAll(".download-link"))
      .filter((link) => !link.closest("[hidden]"));
    return {
      width,
      overflow,
      heroBottom: Math.round(hero.bottom),
      nextTop: Math.round(next.top),
      viewportHeight: window.innerHeight,
      version: document.querySelector("[data-version]")?.textContent,
      selectedPlatform: document.querySelector('[data-platform-tab][aria-selected="true"]')?.dataset.platformTab,
      heroDownload: document.querySelector("[data-hero-download-label]")?.textContent,
      downloadsReady: downloadLinks.every((link) => link.getAttribute("aria-disabled") !== "true" && /^http:/.test(link.href)),
      textOutsideViewport: Array.from(document.querySelectorAll("h1,h2,h3,p,a,code"))
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          return rect.right > width + 1 || rect.left < -1;
        })
        .map((node) => node.textContent.trim().slice(0, 80)),
    };
  })()`);
}

async function capture(window, url, name, width, height) {
  window.setSize(width, height);
  await window.loadURL(url);
  await waitForPage(window);
  const report = await inspect(window);
  if (report.overflow > 1 || report.textOutsideViewport.length || !report.downloadsReady) {
    throw new Error(`${name} layout check failed: ${JSON.stringify(report)}`);
  }
  const image = await window.webContents.capturePage();
  const file = path.join(OUTPUT_ROOT, `pi-desktop-site-${name}.png`);
  fs.writeFileSync(file, image.toPNG());
  process.stdout.write(`${name}: ${JSON.stringify(report)}\n${file}\n`);
}

app.whenReady().then(async () => {
  const externalUrl = process.env.DOWNLOAD_SITE_URL;
  const server = externalUrl ? null : await startServer();
  const url = externalUrl || `http://127.0.0.1:${server.address().port}/`;
  const window = new BrowserWindow({
    show: false,
    width: 1440,
    height: 900,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  try {
    await capture(window, url, "desktop", 1440, 900);
    await capture(window, url, "mobile", 390, 844);
  } finally {
    window.destroy();
    if (server) server.close();
    app.quit();
  }
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
