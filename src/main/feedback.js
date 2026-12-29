"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { registerResultHandler } = require("./ipc-result");
const { piPackageRoot } = require("./pi-path");

const DEFAULT_FEEDBACK_ENDPOINT = require("./site-endpoints").baseUrl + "/api/v1/feedback";
const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_ITEMS = 50;
const SUBMIT_TIMEOUT_MS = 20000;
const LIST_TIMEOUT_MS = 10000;

const VALID_TYPES = new Set(["bug", "feature"]);
const MIME_BY_EXT = Object.freeze({
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
});
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/;

function resolveFeedbackEndpoint(env = process.env) {
  const custom = env && typeof env.PI_DESKTOP_FEEDBACK_URL === "string" ? env.PI_DESKTOP_FEEDBACK_URL.trim() : "";
  const candidate = custom || DEFAULT_FEEDBACK_ENDPOINT;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return DEFAULT_FEEDBACK_ENDPOINT;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return DEFAULT_FEEDBACK_ENDPOINT;
  }
}

function readPiVersion(cliPath) {
  if (!cliPath) return null;
  try {
    const root = piPackageRoot(cliPath) || path.join(path.dirname(cliPath), "..");
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    return pkg.version || null;
  } catch {
    return null;
  }
}

function piSourceLabel(cliPath) {
  if (!cliPath) return null;
  return /\/(?:vendor|runtime)\/pi\//.test(String(cliPath).replace(/\\/g, "/")) ? "内置" : "自定义";
}

function collectEnvironment({ app, resolvePiCli, osModule = os, versions = process.versions, platform = process.platform, arch = process.arch } = {}) {
  const cliPath = typeof resolvePiCli === "function" ? resolvePiCli() : null;
  const env = {
    appVersion: app && typeof app.getVersion === "function" ? String(app.getVersion()) : "",
    electron: versions && versions.electron ? String(versions.electron) : "",
    node: versions && versions.node ? String(versions.node) : "",
    chrome: versions && versions.chrome ? String(versions.chrome) : "",
    platform: String(platform || ""),
    arch: String(arch || ""),
    osRelease: osModule && typeof osModule.release === "function" ? String(osModule.release()) : "",
  };
  if (cliPath) {
    const piVersion = readPiVersion(cliPath);
    const piSource = piSourceLabel(cliPath);
    if (piVersion) env.piVersion = piVersion;
    if (piSource) env.piSource = piSource;
  }
  return env;
}

function normalizeAttachments(attachments) {
  if (attachments == null) return [];
  if (!Array.isArray(attachments)) throw new Error("截图附件格式无效");
  if (attachments.length > MAX_ATTACHMENTS) throw new Error(`最多上传 ${MAX_ATTACHMENTS} 张截图`);
  return attachments.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`第 ${index + 1} 张截图无效`);
    const dataUrl = String(item.dataUrl || "").trim();
    const match = DATA_URL_RE.exec(dataUrl);
    if (!match) throw new Error(`第 ${index + 1} 张图片格式不受支持（仅支持 PNG/JPG/WEBP/GIF）`);
    const raw = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
    if (!raw.length || raw.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`第 ${index + 1} 张截图超过 4MB 大小限制`);
    }
    const name = String(item.name || `screenshot-${index + 1}.png`).trim().slice(0, 120);
    return {
      name,
      mimeType: match[1],
      size: raw.length,
      dataUrl: `data:${match[1]};base64,${raw.toString("base64")}`,
    };
  });
}

function normalizeFeedbackPayload(payload) {
  const input = payload && typeof payload === "object" ? payload : {};
  const type = String(input.type || "").trim().toLowerCase();
  if (!VALID_TYPES.has(type)) throw new Error("请选择反馈类型（Bug 反馈或新功能建议）");
  const title = String(input.title || "").trim();
  if (title.length < 2 || title.length > 120) throw new Error("标题长度需在 2 到 120 个字符之间");
  const description = String(input.description || "").trim();
  if (description.length < 5 || description.length > 5000) throw new Error("详细描述需在 5 到 5000 个字符之间");
  const contact = String(input.contact || "").trim().slice(0, 120);
  const includeEnvironment = input.includeEnvironment !== false;
  const attachments = normalizeAttachments(input.attachments);
  return { type, title, description, contact, includeEnvironment, attachments };
}

function sortByCreatedDesc(items) {
  return [...items].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
}

function sanitizeHistoryItem(item) {
  if (!item || typeof item !== "object" || !item.id) return null;
  return {
    id: String(item.id),
    type: item.type === "feature" ? "feature" : "bug",
    title: String(item.title || ""),
    description: String(item.description || ""),
    contact: String(item.contact || ""),
    status: String(item.status || "open"),
    reply: String(item.reply || ""),
    environment: item.environment && typeof item.environment === "object" ? item.environment : {},
    attachments: Array.isArray(item.attachments) ? item.attachments : [],
    createdAt: String(item.createdAt || ""),
    updatedAt: String(item.updatedAt || item.createdAt || ""),
  };
}

class FeedbackService {
  constructor({
    configStore,
    historyFile,
    app,
    resolvePiCli,
    endpoint = resolveFeedbackEndpoint(),
    fetchImpl = globalThis.fetch,
    dialog,
    fsModule = fs,
  }) {
    this.configStore = configStore;
    this.historyFile = historyFile;
    this.app = app;
    this.resolvePiCli = resolvePiCli;
    this.endpoint = String(endpoint || DEFAULT_FEEDBACK_ENDPOINT).replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.dialog = dialog;
    this.fs = fsModule;
  }

  getClientId() {
    const existing = this.configStore && typeof this.configStore.load === "function"
      ? this.configStore.load().feedbackClientId
      : "";
    if (typeof existing === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(existing)) return existing;
    const generated = `pi-${crypto.randomUUID().replace(/-/g, "")}`;
    if (this.configStore && typeof this.configStore.update === "function") {
      this.configStore.update((config) => {
        if (!config.feedbackClientId) config.feedbackClientId = generated;
      }, { strict: false });
      return this.configStore.load().feedbackClientId || generated;
    }
    return generated;
  }

  readHistory() {
    if (!this.historyFile) return [];
    try {
      const parsed = JSON.parse(this.fs.readFileSync(this.historyFile, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return sortByCreatedDesc(parsed.map(sanitizeHistoryItem).filter(Boolean)).slice(0, MAX_HISTORY_ITEMS);
    } catch {
      return [];
    }
  }

  writeHistory(items) {
    if (!this.historyFile) return;
    const cleaned = sortByCreatedDesc(items.map(sanitizeHistoryItem).filter(Boolean)).slice(0, MAX_HISTORY_ITEMS);
    const dir = path.dirname(this.historyFile);
    const temporary = `${this.historyFile}.${process.pid}.tmp`;
    try {
      this.fs.mkdirSync(dir, { recursive: true });
      this.fs.writeFileSync(temporary, JSON.stringify(cleaned, null, 2), "utf8");
      this.fs.renameSync(temporary, this.historyFile);
    } catch {
      try { this.fs.rmSync(temporary, { force: true }); } catch { /* ignore */ }
    }
  }

  mergeHistory(incomingItems) {
    const map = new Map();
    for (const item of this.readHistory()) map.set(item.id, item);
    for (const raw of incomingItems || []) {
      const item = sanitizeHistoryItem(raw);
      if (item) map.set(item.id, item);
    }
    const merged = sortByCreatedDesc([...map.values()]).slice(0, MAX_HISTORY_ITEMS);
    this.writeHistory(merged);
    return merged;
  }

  getContext() {
    return {
      endpoint: this.endpoint,
      environment: collectEnvironment({ app: this.app, resolvePiCli: this.resolvePiCli }),
      maxAttachments: MAX_ATTACHMENTS,
      maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
    };
  }

  async submit(payload) {
    if (typeof this.fetchImpl !== "function") throw new Error("当前运行环境不支持网络请求");
    const normalized = normalizeFeedbackPayload(payload);
    const body = {
      type: normalized.type,
      title: normalized.title,
      description: normalized.description,
      contact: normalized.contact,
      clientId: this.getClientId(),
      environment: normalized.includeEnvironment
        ? collectEnvironment({ app: this.app, resolvePiCli: this.resolvePiCli })
        : {},
      attachments: normalized.attachments.map(({ name, dataUrl }) => ({ name, dataUrl })),
    };

    let response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(SUBMIT_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(`无法连接反馈服务器：${error && error.message ? error.message : String(error)}`);
    }

    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.ok || !data.item) {
      throw new Error((data && data.error) || `提交失败（HTTP ${response.status}）`);
    }
    const item = sanitizeHistoryItem(data.item);
    this.mergeHistory([item]);
    return { item };
  }

  async listMine() {
    const localItems = this.readHistory();
    if (typeof this.fetchImpl !== "function") {
      return { items: localItems, synced: false, error: "当前运行环境不支持网络请求" };
    }
    const clientId = this.getClientId();
    const url = `${this.endpoint}/mine?clientId=${encodeURIComponent(clientId)}`;
    try {
      const response = await this.fetchImpl(url, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || !data.ok || !Array.isArray(data.items)) {
        throw new Error((data && data.error) || `同步失败（HTTP ${response.status}）`);
      }
      const remoteItems = data.items.map(sanitizeHistoryItem).filter(Boolean);
      this.writeHistory(remoteItems);
      return { items: remoteItems, synced: true };
    } catch (error) {
      return {
        items: localItems,
        synced: false,
        error: error && error.message ? error.message : String(error),
      };
    }
  }

  async pickImages(parentWindow, options = {}) {
    if (!this.dialog || typeof this.dialog.showOpenDialog !== "function") {
      throw new Error("文件选择对话框不可用");
    }
    const remaining = Math.max(0, Math.min(MAX_ATTACHMENTS, Number(options.remaining ?? MAX_ATTACHMENTS) || MAX_ATTACHMENTS));
    if (remaining <= 0) return { canceled: true, images: [], skipped: [] };
    const result = await this.dialog.showOpenDialog(parentWindow || undefined, {
      title: "选择截图附件",
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "图片文件", extensions: ["png", "jpg", "jpeg", "webp", "gif"] }],
    });
    if (result.canceled || !Array.isArray(result.filePaths) || !result.filePaths.length) {
      return { canceled: true, images: [], skipped: [] };
    }
    const images = [];
    const skipped = [];
    for (const filePath of result.filePaths) {
      if (images.length >= remaining) {
        skipped.push(`${path.basename(filePath)}（超出最多 ${MAX_ATTACHMENTS} 张限制）`);
        continue;
      }
      const ext = path.extname(filePath).toLowerCase();
      const mimeType = MIME_BY_EXT[ext];
      if (!mimeType) {
        skipped.push(`${path.basename(filePath)}（不支持的格式）`);
        continue;
      }
      try {
        const stat = this.fs.statSync(filePath);
        if (stat.size <= 0 || stat.size > MAX_ATTACHMENT_BYTES) {
          skipped.push(`${path.basename(filePath)}（超过 4MB）`);
          continue;
        }
        const raw = this.fs.readFileSync(filePath);
        images.push({
          name: path.basename(filePath).slice(0, 120),
          mimeType,
          size: raw.length,
          dataUrl: `data:${mimeType};base64,${raw.toString("base64")}`,
        });
      } catch {
        skipped.push(`${path.basename(filePath)}（读取失败）`);
      }
    }
    return { canceled: false, images, skipped };
  }
}

function registerFeedbackIpc({ ipcMain, service, BrowserWindow, getWindow }) {
  registerResultHandler(ipcMain, "feedback:context", () => service.getContext());
  registerResultHandler(ipcMain, "feedback:submit", (_event, payload) => service.submit(payload));
  registerResultHandler(ipcMain, "feedback:list", () => service.listMine());
  registerResultHandler(ipcMain, "feedback:pickImages", (event, options) => {
    const parent = (BrowserWindow && event && event.sender && BrowserWindow.fromWebContents(event.sender))
      || (typeof getWindow === "function" ? getWindow() : null);
    return service.pickImages(parent, options || {});
  });
}

module.exports = {
  DEFAULT_FEEDBACK_ENDPOINT,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  FeedbackService,
  collectEnvironment,
  normalizeFeedbackPayload,
  registerFeedbackIpc,
  resolveFeedbackEndpoint,
};
