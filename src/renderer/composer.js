"use strict";

// ---------------------------------------------------------------------------
// 附件：图片（base64 直发）+ 文件（路径引用，pi 用工具读取）
// ---------------------------------------------------------------------------

let attachSeq = 0;

const IMAGE_MIME_BY_EXT = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", bmp: "image/bmp", avif: "image/avif",
};

// 文件类型 → 中文标签 + 徽标配色（Excel/Word/PDF 等一目了然）
const FILE_KINDS = [
  { exts: ["xls", "xlsx", "xlsm", "csv", "tsv", "ods"], label: "表格", cls: "excel" },
  { exts: ["doc", "docx", "odt", "rtf", "pages"], label: "文档", cls: "word" },
  { exts: ["ppt", "pptx", "key"], label: "演示", cls: "ppt" },
  { exts: ["pdf"], label: "PDF", cls: "pdf" },
  { exts: ["zip", "rar", "7z", "tar", "gz", "bz2"], label: "压缩包", cls: "archive" },
  { exts: ["mp3", "wav", "flac", "aac", "ogg", "m4a"], label: "音频", cls: "media" },
  { exts: ["mp4", "mov", "avi", "mkv", "webm"], label: "视频", cls: "media" },
  { exts: ["txt", "md", "markdown", "log"], label: "文本", cls: "text" },
];

function extOf(name) {
  const i = String(name || "").lastIndexOf(".");
  return i >= 0 ? String(name).slice(i + 1).toLowerCase() : "";
}

function fileKind(ext) {
  for (const k of FILE_KINDS) if (k.exts.includes(ext)) return k;
  return { label: "文件", cls: "generic" };
}

function fmtSize(bytes) {
  if (bytes == null || isNaN(bytes)) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function baseName(p) {
  return String(p || "").split(/[\\/]/).pop() || p;
}

function timestampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function currentModelSupportsImages() {
  const m = state.session && state.session.model;
  if (!m || !Array.isArray(m.input)) return true; // 信息缺失时不阻止
  return m.input.includes("image");
}

const MAX_IMAGE_DIM = 1568; // 模型视觉输入推荐的最大边长
const MAX_IMAGE_B64 = 10 * 1024 * 1024; // base64 字符数上限（约 7.5MB 原始数据）

function loadImageEl(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/** 缩放过大图片；体积仍过大时转 JPEG。返回 { data, mimeType, dataUrl } */
async function normalizeImage(dataUrl) {
  try {
    const img = await loadImageEl(dataUrl);
    let mime = dataUrl.slice(5, dataUrl.indexOf(";")) || "image/png";
    let outUrl = dataUrl;
    const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(img.naturalWidth, img.naturalHeight));
    if (scale < 1 || dataUrl.length > MAX_IMAGE_B64) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      outUrl = canvas.toDataURL("image/png");
      mime = "image/png";
      if (outUrl.length > MAX_IMAGE_B64) {
        outUrl = canvas.toDataURL("image/jpeg", 0.85);
        mime = "image/jpeg";
      }
    }
    return { data: outUrl.slice(outUrl.indexOf(",") + 1), mimeType: mime, dataUrl: outUrl };
  } catch {
    return null;
  }
}

async function addImageAttachment(dataUrl, name) {
  const norm = await normalizeImage(dataUrl);
  if (!norm) {
    toast("图片读取失败", "error");
    return;
  }
  if (norm.data.length > MAX_IMAGE_B64) {
    toast("图片过大，无法附加", "warning");
    return;
  }
  if (!currentModelSupportsImages()) toast("当前模型可能不支持图片输入", "warning", 3500);
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "image",
    name: name || `图片-${timestampName()}.png`,
    size: Math.round((norm.data.length * 3) / 4),
    data: norm.data,
    mimeType: norm.mimeType,
    previewUrl: norm.dataUrl,
  });
  renderAttachTray();
}

/** 按路径添加附件：图片文件转 base64（模型直接看图），其余文件以路径引用 */
async function addPathAttachment(p) {
  const name = baseName(p);
  const ext = extOf(name);
  const stat = await api.fileStat(p);
  if (!stat) {
    toast(`文件不存在：${name}`, "error");
    return;
  }
  if (IMAGE_MIME_BY_EXT[ext]) {
    const res = await api.readFileBase64(p);
    if (res && res.ok) {
      await addImageAttachment(`data:${IMAGE_MIME_BY_EXT[ext]};base64,${res.data}`, name);
      return;
    }
    // 读取失败（如超过 30MB）→ 退化为路径引用
  }
  if (state.pendingAttachments.some((a) => a.kind === "file" && a.path === p)) return;
  const kind = fileKind(ext);
  state.pendingAttachments.push({
    id: ++attachSeq,
    kind: "file",
    name,
    path: p,
    size: stat.size,
    ext,
    typeLabel: kind.label,
    kindCls: kind.cls,
  });
  renderAttachTray();
}

const ICON_X_SM = '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg>';

function renderAttachTray() {
  const atts = state.pendingAttachments;
  els.attachTray.classList.toggle("hidden", !atts.length);
  els.attachTray.innerHTML = "";
  for (const att of atts) {
    const chip = document.createElement("div");
    chip.className = `attach-chip ${att.kind}`;
    if (att.kind === "image") {
      chip.innerHTML =
        `<span class="attach-thumb"><img src="${att.previewUrl}" alt=""></span>` +
        `<span class="attach-meta"><span class="attach-name" title="${escapeHtml(att.name)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(fmtSize(att.size))}</span></span>`;
    } else {
      const badge = (att.ext || "file").slice(0, 4).toUpperCase();
      chip.innerHTML =
        `<span class="attach-badge ${att.kindCls}">${escapeHtml(badge)}</span>` +
        `<span class="attach-meta"><span class="attach-name" title="${escapeHtml(att.path)}">${escapeHtml(att.name)}</span>` +
        `<span class="attach-sub">${escapeHtml(att.typeLabel)} · ${escapeHtml(fmtSize(att.size))}</span></span>`;
    }
    const rm = document.createElement("button");
    rm.className = "attach-remove";
    rm.title = "移除附件";
    rm.innerHTML = ICON_X_SM;
    rm.addEventListener("click", () => {
      state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== att.id);
      renderAttachTray();
      els.input.focus();
    });
    chip.appendChild(rm);
    els.attachTray.appendChild(chip);
  }
}

function clearAttachments() {
  state.pendingAttachments = [];
  renderAttachTray();
}

// --- 粘贴：截图/复制的图片走 clipboardData；资源管理器复制的文件问主进程 ------

els.input.addEventListener("paste", (e) => {
  const cd = e.clipboardData;
  if (!cd) return;
  const fileItems = [...(cd.items || [])].filter((i) => i.kind === "file");
  if (fileItems.length) {
    e.preventDefault();
    for (const item of fileItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const osPath = api.getPathForFile(file);
      if (osPath) {
        addPathAttachment(osPath);
        continue;
      }
      if (item.type.startsWith("image/")) {
        const reader = new FileReader();
        reader.onload = () => addImageAttachment(reader.result, `截图-${timestampName()}.png`);
        reader.readAsDataURL(file);
      }
    }
    return;
  }
  // 剪贴板没有文本也没有文件项 → 可能是资源管理器里复制的文件（CF_HDROP）
  if (!cd.getData("text")) {
    e.preventDefault();
    (async () => {
      const paths = await api.readClipboardFiles();
      if (paths && paths.length) {
        for (const p of paths) await addPathAttachment(p);
        return;
      }
      // 兜底：某些截图工具只写图像数据，渲染进程 paste 事件拿不到
      const dataUrl = await api.readClipboardImage();
      if (dataUrl) addImageAttachment(dataUrl, `截图-${timestampName()}.png`);
    })();
  }
});

// --- 拖拽：全窗口放置，虚线遮罩提示 --------------------------------------------

let dragDepth = 0;

function eventHasFiles(e) {
  return e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
}

window.addEventListener("dragenter", (e) => {
  if (!eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  els.dropOverlay.classList.remove("hidden");
});
window.addEventListener("dragover", (e) => {
  if (eventHasFiles(e)) e.preventDefault();
});
window.addEventListener("dragleave", (e) => {
  if (!eventHasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) els.dropOverlay.classList.add("hidden");
});
window.addEventListener("drop", (e) => {
  if (!eventHasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.dropOverlay.classList.add("hidden");
  for (const file of [...(e.dataTransfer.files || [])]) {
    const osPath = api.getPathForFile(file);
    if (osPath) {
      addPathAttachment(osPath);
      continue;
    }
    if (file.type && file.type.startsWith("image/")) {
      const reader = new FileReader();
      reader.onload = () => addImageAttachment(reader.result, file.name || `图片-${timestampName()}.png`);
      reader.readAsDataURL(file);
    } else {
      toast(`无法获取文件路径：${file.name}`, "warning");
    }
  }
  els.input.focus();
});

// --- 回形针：系统文件选择器 -----------------------------------------------------

els.btnAttach.addEventListener("click", async () => {
  const paths = await api.pickFiles();
  for (const p of paths || []) await addPathAttachment(p);
  els.input.focus();
});

// ---------------------------------------------------------------------------
// 输入区
// ---------------------------------------------------------------------------

function autogrow() {
  els.input.style.height = "auto";
  els.input.style.height = Math.min(els.input.scrollHeight, 220) + "px";
}

async function sendCurrentInput() {
  if (!els.input.value.trim() && !state.pendingAttachments.length) return;
  if (!(await ensureProjectReady())) return;
  const text = els.input.value.trim();
  const atts = state.pendingAttachments.slice();
  if (!text && !atts.length) return;
  els.input.value = "";
  autogrow();
  hideSlashPopup();

  // 图片走 RPC images 字段；文件以路径引用拼进消息文本（pi 用 read/bash 等工具读取）
  const images = atts
    .filter((a) => a.kind === "image")
    .map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType }));
  const files = atts.filter((a) => a.kind === "file");
  clearAttachments();

  let message = text;
  if (files.length) {
    const lines = files.map((f) => `- "${f.path}"（${f.typeLabel}，${fmtSize(f.size)}）`);
    message += (message ? "\n\n" : "") + "我附加了以下文件（可用工具直接读取）：\n" + lines.join("\n");
  }
  if (!message && images.length) message = "[图片]";

  const item = { id: ++queueSeq, rawText: text, atts, message, images };

  // 运行中：默认进入本地队列等待（chip 上可「插队」立即中断插入，或「取回」回到输入框）
  if (state.isStreaming) {
    const qs = queueState();
    qs.items.push(item);
    qs.paused = false;
    renderQueueChips();
    toast("已加入队列，当前回复完成后自动发送", "info", 2600);
    return;
  }
  await sendQueueItem(item);
}

els.btnSend.addEventListener("click", sendCurrentInput);
els.btnStop.addEventListener("click", () => {
  abortRequested = true; // 主动中断不播放完成提示音
  api.command({ type: "abort" });
});

// --- 输入法（IME）组合保护 --------------------------------------------------
// 中文输入法里按 Enter 是「上屏候选」而不是「发送」：组合期间的按键要放给输入法。
let imeActive = false; // 组合进行中或刚结束（覆盖 compositionend 先于 Enter 的时序）
document.addEventListener("compositionstart", () => { imeActive = true; });
document.addEventListener("compositionend", () => {
  // 个别输入法 compositionend 先于 Enter 的 keydown 触发：延迟一个宏任务再解除，
  // 挡住紧随其后的那个 Enter
  setTimeout(() => { imeActive = false; }, 0);
});
function isImeKey(e) {
  return e.isComposing || e.keyCode === 229 || imeActive;
}

els.input.addEventListener("keydown", (e) => {
  if (isImeKey(e)) return; // 输入法组合中：Enter/方向键/Esc 均交给输入法处理
  if (slashVisible()) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveSlashSelection(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pickSlashSelection();
      return;
    }
    if (e.key === "Escape") {
      hideSlashPopup();
      return;
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendCurrentInput();
  } else if (e.key === "Escape" && state.isStreaming) {
    abortRequested = true;
    api.command({ type: "abort" });
  }
});

els.input.addEventListener("input", () => {
  autogrow();
  updateSlashPopup();
});

// --- 斜杠命令 ----------------------------------------------------------------

let slashItems = [];
let slashIndex = 0;

function slashVisible() {
  return !els.slashPopup.classList.contains("hidden");
}

function updateSlashPopup() {
  const value = els.input.value;
  const match = value.match(/^\/([^\s]*)$/);
  if (!match) {
    hideSlashPopup();
    return;
  }
  const query = match[1].toLowerCase();
  slashItems = state.commands
    .filter((c) => c.name && c.name.toLowerCase().includes(query))
    .slice(0, 12);
  slashIndex = 0;
  if (!slashItems.length) {
    hideSlashPopup();
    return;
  }
  renderSlashPopup();
}

function renderSlashPopup() {
  els.slashPopup.innerHTML = slashItems
    .map(
      (c, i) =>
        `<div class="slash-item ${i === slashIndex ? "selected" : ""}" data-idx="${i}">` +
        `<span class="slash-name">/${escapeHtml(c.name)}</span>` +
        `<span class="slash-desc">${escapeHtml(c.description || c.source || "")}</span></div>`
    )
    .join("");
  els.slashPopup.classList.remove("hidden");
  els.slashPopup.querySelectorAll(".slash-item").forEach((el) => {
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      slashIndex = Number(el.dataset.idx);
      pickSlashSelection();
    });
  });
}

function moveSlashSelection(delta) {
  slashIndex = (slashIndex + delta + slashItems.length) % slashItems.length;
  renderSlashPopup();
}

function pickSlashSelection() {
  const item = slashItems[slashIndex];
  if (!item) return;
  els.input.value = `/${item.name} `;
  autogrow();
  hideSlashPopup();
  els.input.focus();
}

function hideSlashPopup() {
  els.slashPopup.classList.add("hidden");
}
