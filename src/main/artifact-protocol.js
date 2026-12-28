"use strict";

// pi-artifact:// 协议：把 Artifact 包装成可在沙箱 iframe 里运行的页面。
//   pi-artifact://<id>/v<N>    指定版本（latest 为最新版）
//   pi-artifact://<id>/thumb   画廊缩略图（首次请求时离屏截图生成）
// 生成内容一律按不可信处理：CSP 只放行内联脚本与少数 CDN，禁止任何其他网络请求；
// 链接与弹窗由注入脚本转交宿主页面确认后用系统浏览器打开。

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ArtifactDoc = require("../renderer/artifact-doc");
const ArtifactInline = require("../renderer/artifact-inline");
const { errorText } = require("./error-text");

const SCHEME = "pi-artifact";
const CDN_SOURCES = ["https://cdnjs.cloudflare.com", "https://cdn.jsdelivr.net", "https://unpkg.com"];
const CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' ${CDN_SOURCES.join(" ")}`,
  `style-src 'unsafe-inline' ${CDN_SOURCES.join(" ")} https://fonts.googleapis.com`,
  `font-src data: ${CDN_SOURCES.join(" ")} https://fonts.gstatic.com`,
  "img-src data: blob:",
  "media-src data: blob:",
  "worker-src blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

const LINK_BRIDGE =
  "<script>(()=>{const send=(url)=>{try{parent.postMessage({type:\"pi-artifact:open-link\",url:String(url)},\"*\")}catch(e){}};" +
  "document.addEventListener(\"click\",(event)=>{const link=event.target&&event.target.closest?event.target.closest(\"a[href]\"):null;" +
  "if(!link)return;const raw=link.getAttribute(\"href\")||\"\";if(raw.startsWith(\"#\")||/^javascript:/i.test(raw))return;" +
  "event.preventDefault();send(link.href)},true);window.open=(url)=>{send(url);return null};" +
  "addEventListener('DOMContentLoaded',()=>{let queued=false;const resize=()=>{if(queued)return;queued=true;requestAnimationFrame(()=>{queued=false;" +
  "parent.postMessage({type:'pi-artifact:resize',height:Math.max(document.body.scrollHeight,Math.ceil(document.body.getBoundingClientRect().height))},'*')})};" +
  "new ResizeObserver(resize).observe(document.body);resize()})})();</script>";

const HEAD_PREFIX = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">${LINK_BRIDGE}`;

const DOCUMENT_STYLE = `
:root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #ffffff; --line: #d1d9e0; --soft: #f6f8fa; --accent: #0969da; }
@media (prefers-color-scheme: dark) { :root { --fg: #e6edf3; --muted: #9198a1; --bg: #16181d; --line: #3d444d; --soft: #22262e; --accent: #4493f8; } }
html { background: var(--bg); }
body { margin: 0 auto; max-width: 860px; padding: 32px 28px 64px; color: var(--fg); background: var(--bg);
  font: 15px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
h1, h2, h3, h4 { line-height: 1.3; margin: 1.6em 0 0.6em; }
h1 { font-size: 1.9em; margin-top: 0.4em; } h2 { font-size: 1.45em; border-bottom: 1px solid var(--line); padding-bottom: 0.3em; }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
code { font: 0.88em ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--soft); border: 1px solid var(--line); border-radius: 5px; padding: 0.1em 0.35em; }
pre { background: var(--soft); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; overflow-x: auto; }
pre code { background: none; border: 0; padding: 0; }
.code-header { display: none; }
blockquote { margin: 1em 0; padding: 0.2em 1em; border-left: 3px solid var(--line); color: var(--muted); }
table { border-collapse: collapse; margin: 1em 0; display: block; overflow-x: auto; }
th, td { border: 1px solid var(--line); padding: 6px 12px; } th { background: var(--soft); }
hr { border: 0; border-top: 1px solid var(--line); margin: 2em 0; }
img { max-width: 100%; }
.pending { margin: 1.2em 0; padding: 14px 16px; border: 1px dashed var(--line); border-radius: 10px; color: var(--muted); font-size: 0.92em; }
`;

function escapeHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 在页面最前面插入 CSP 与链接桥：meta CSP 与响应头叠加生效，页面自带的 CSP 只能更严。 */
function injectHead(html, inline = false) {
  const prefix = HEAD_PREFIX + (inline ? `<style>${ArtifactInline.style}</style><script>${ArtifactInline.script()}</script>` : "");
  const head = html.match(/<head\b[^>]*>/i);
  if (head) return html.slice(0, head.index + head[0].length) + prefix + html.slice(head.index + head[0].length);
  const root = html.match(/<html\b[^>]*>/i);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${prefix}</head>` + html.slice(root.index + root[0].length);
  const doctype = html.match(/^\s*<!doctype[^>]*>/i);
  if (doctype) return doctype[0] + `<head>${prefix}</head>` + html.slice(doctype[0].length);
  return `<!doctype html><head>${prefix}</head>${html}`;
}

function buildArtifactPage({ type, title, content, inline = false }, renderMarkdown) {
  if (type === "diagram") return injectHead(require("./diagram-page").diagramPage(content, title, inline), inline);
  if (type === "html") return injectHead(content, inline);
  if (type === "svg") {
    const page = `<!doctype html><html><head><title>${escapeHtml(title)}</title><style>` +
      "html,body{margin:0;height:100%}body{display:grid;place-items:center;background:transparent}" +
      "svg{max-width:100vw;max-height:100vh;height:auto}</style></head><body>" + content + "</body></html>";
    return injectHead(page, inline);
  }
  // 大纲占位按块渲染成「待写」卡片，其余文本照常交给安全的 Markdown 渲染器。
  const body = ArtifactDoc.splitBlocks(content)
    .map((block) => block.kind === "pending"
      ? `<div class="pending">待写 · ${escapeHtml(block.intent || block.key)}</div>`
      : renderMarkdown(block.source))
    .join("\n");
  return `<!doctype html><html><head>${HEAD_PREFIX}<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(title)}</title><style>${DOCUMENT_STYLE}</style></head><body>${body}</body></html>`;
}

/** 复用聊天区的安全 Markdown 渲染器（源码中的 HTML 一律转义）。 */
function loadMarkdownRenderer(file = path.join(__dirname, "..", "renderer", "markdown.js")) {
  let markdown = null;
  return (source) => {
    if (!markdown) {
      const context = { URL, window: {} };
      vm.runInNewContext(fs.readFileSync(file, "utf8"), context, { filename: file });
      markdown = context.window.Markdown;
    }
    return markdown.render(source);
  };
}

function response(body, status, contentType) {
  return new Response(body, {
    status,
    headers: {
      "content-type": contentType,
      "content-security-policy": CSP,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

function parseArtifactUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== `${SCHEME}:`) return null;
  const id = url.hostname;
  const segment = url.pathname.replace(/^\/+|\/+$/g, "");
  if (segment === "thumb") return { id, thumb: true };
  if (segment === "latest" || segment === "") return { id, version: "latest" };
  const match = segment.match(/^v(\d{1,6})$/);
  return match ? { id, version: Number(match[1]) } : null;
}

function createArtifactProtocolHandler({ store, renderMarkdown = loadMarkdownRenderer(), thumbnails = null }) {
  return async (request) => {
    const target = parseArtifactUrl(request.url);
    if (!target) return response("Not found", 404, "text/plain; charset=utf-8");
    try {
      if (target.thumb) {
        const file = thumbnails ? await thumbnails.get(target.id) : null;
        return file ? response(fs.readFileSync(file), 200, "image/png") : response("Not found", 404, "text/plain; charset=utf-8");
      }
      const { artifact, content } = store.read(target.id, target.version);
      const inline = new URL(request.url).searchParams.get("inline") === "1";
      return response(buildArtifactPage({ type: artifact.type, title: artifact.title, content, inline }, renderMarkdown), 200, "text/html; charset=utf-8");
    } catch (error) {
      return response(escapeHtml(errorText(error)), 404, "text/plain; charset=utf-8");
    }
  };
}

/** 画廊缩略图：隐藏的沙箱窗口加载页面、等待渲染稳定后截图，逐个排队避免同时开多个窗口。 */
class ArtifactThumbnails {
  constructor({ BrowserWindow, store, width = 1200, height = 800, outputWidth = 600, settleMs = 900, timeoutMs = 12000 }) {
    this.BrowserWindow = BrowserWindow;
    this.store = store;
    this.width = width;
    this.height = height;
    this.outputWidth = outputWidth;
    this.settleMs = settleMs;
    this.timeoutMs = timeoutMs;
    this.queue = Promise.resolve();
    this.pending = new Map();
  }

  get(id) {
    const artifact = this.store.get(id);
    const file = this.store.thumbnailFile(id, artifact.version);
    if (fs.existsSync(file)) return Promise.resolve(file);
    const key = `${id}:${artifact.version}`;
    if (this.pending.has(key)) return this.pending.get(key);
    const job = this.queue.then(() => this.capture(id, artifact.version, file)).finally(() => this.pending.delete(key));
    this.queue = job.catch(() => {});
    this.pending.set(key, job);
    return job;
  }

  async capture(id, version, file) {
    const window = new this.BrowserWindow({
      show: false,
      width: this.width,
      height: this.height,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false },
    });
    const { webContents } = window;
    webContents.setAudioMuted(true);
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    webContents.on("will-navigate", (event) => event.preventDefault());
    let timer;
    try {
      await Promise.race([
        webContents.loadURL(`${SCHEME}://${id}/v${version}`),
        new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error("缩略图加载超时")), this.timeoutMs); }),
      ]);
      await new Promise((resolve) => setTimeout(resolve, this.settleMs));
      const image = await webContents.capturePage();
      if (image.isEmpty()) throw new Error("缩略图为空");
      fs.writeFileSync(file, image.resize({ width: this.outputWidth, quality: "good" }).toPNG());
      for (const name of fs.readdirSync(path.dirname(file))) {
        if (/^thumb-v\d+\.png$/.test(name) && name !== path.basename(file)) fs.rmSync(path.join(path.dirname(file), name), { force: true });
      }
      return file;
    } finally {
      clearTimeout(timer);
      if (!window.isDestroyed()) window.destroy();
    }
  }
}

/** registerSchemesAsPrivileged 只能调用一次：其他沙箱协议（如 pi-genui）随这里一起登记。 */
function registerArtifactScheme(protocol, extraSchemes = []) {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true } }, ...extraSchemes]);
}

/** 生成页面的 iframe 只能在 pi-artifact:// 内部跳转；外链交给宿主确认，不在框内打开。 */
function isBlockedArtifactNavigation(details) {
  if (!details || details.isMainFrame) return false;
  const current = details.frame && typeof details.frame.url === "string" ? details.frame.url : "";
  return current.startsWith(`${SCHEME}:`) && !String(details.url || "").startsWith(`${SCHEME}:`);
}

module.exports = {
  ArtifactThumbnails,
  CSP,
  SCHEME,
  buildArtifactPage,
  createArtifactProtocolHandler,
  injectHead,
  isBlockedArtifactNavigation,
  loadMarkdownRenderer,
  parseArtifactUrl,
  registerArtifactScheme,
};
