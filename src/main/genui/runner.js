"use strict";

// pi-genui://runner/ —— 智能界面的沙箱 iframe 文档。
//   - iframe 带 sandbox="allow-scripts"（无 allow-same-origin），拿到 opaque origin，读不到宿主的任何东西；
//   - CSP default-src 'none' 且不放行 connect/img/font：页面与其中的 Worker 都无法联网；
//   - script-src 只认启动脚本的 sha256，外加 'unsafe-eval'（Worker 必须执行编译后的程序）；
//   - Worker 源码放在惰性的 <template> 里，由启动脚本读出后以 blob:（失败时 data:）地址创建。

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SCHEME = "pi-genui";
const RUNNER_URL = `${SCHEME}://runner/`;

function readSource(name) {
  return fs.readFileSync(path.join(__dirname, "sandbox", name), "utf8");
}

function escapeHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildCsp(script) {
  const hash = crypto.createHash("sha256").update(script, "utf8").digest("base64");
  return [
    "default-src 'none'",
    `script-src 'sha256-${hash}' 'unsafe-eval'`,
    "worker-src blob: data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "object-src 'none'",
  ].join("; ");
}

let cached = null;

/** 运行页的 HTML 与 CSP；源码只在首次请求时读取。 */
function buildRunnerPage() {
  if (cached) return cached;
  // HTML 解析器会归一化换行，CSP 和实际执行的脚本必须使用同一份文本。
  const script = readSource("frame.js").replace(/\r\n?/g, "\n");
  if (/<\/script/i.test(script)) throw new Error("沙箱启动脚本不能包含 </script>");
  const csp = buildCsp(script);
  const html = "<!doctype html><html><head><meta charset=\"utf-8\">" +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<title>GenUI Runner</title><script>${script}</script></head><body>` +
    `<template id="genui-worker-source">${escapeHtml(readSource("worker.js"))}</template></body></html>`;
  cached = { html, csp };
  return cached;
}

function createRunnerProtocolHandler() {
  return async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      url = null;
    }
    if (!url || url.protocol !== `${SCHEME}:` || url.hostname !== "runner" || (url.pathname !== "/" && url.pathname !== "")) {
      return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const { html, csp } = buildRunnerPage();
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": csp,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    });
  };
}

/**
 * 协议特权声明：必须在 app ready 之前与 pi-artifact 一起登记（registerSchemesAsPrivileged 只能调用一次），
 * 标准安全协议的 iframe 才能按独立来源加载并创建 Worker。
 */
const RUNNER_SCHEME_PRIVILEGE = Object.freeze({ scheme: SCHEME, privileges: { standard: true, secure: true } });

module.exports = { SCHEME, RUNNER_URL, RUNNER_SCHEME_PRIVILEGE, buildRunnerPage, createRunnerProtocolHandler };
