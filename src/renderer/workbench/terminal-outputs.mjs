import { staticIcon, el } from "./ui.mjs";

function previewImage(src, name, hidden = false) {
  const image = el("img", null, hidden ? "" : "tw-media-thumb");
  image.alt = name;
  image.crossOrigin = "anonymous";
  image.draggable = false;
  image.hidden = hidden;
  image.src = src;
  return image;
}

function mediaButton(className, label, icon) {
  const node = el("button", icon ? null : label, className);
  node.type = "button";
  node.title = label;
  if (icon) {
    node.setAttribute("aria-label", label);
    node.append(staticIcon(icon));
  }
  return node;
}

export function createTerminalOutputs({
  state, ICONS, TerminalBlocks, panes, panel, currentProjectCwd, activePane, gitFileStatusMeta, refreshGitStats,
  updatePaneFooter, scheduleFitAll, isShowingFilePreview, formatRelPath, renderRightDrawer,
}) {
  const MEDIA_SCAN_MS = 260;
  const MAX_DETECTED_IMAGES = 6;
  const MAX_DETECTED_OUTPUTS = 60;
  const MAX_MEDIA_CANDIDATES = 300;
  const gitImageThumbs = new Map(); // resolvedLower -> { url, token, mtimeMs, loading }

  // ---------------------------------------------------------------------------
  // 终端产物（图片/文件）自动收集与底部缩略条（适配反重力 CLI / Agent / 脚本）
  // ---------------------------------------------------------------------------

  const MEDIA_CANDIDATE_OK_TTL_MS = 5000;
  const MEDIA_CANDIDATE_MISS_TTL_MS = 20000;
  const MAX_MEDIA_CANDIDATES_PER_SCAN = 12;
  const GIT_THUMB_RETRY_MS = 5000;

  function normPathKey(value) {
    return String(value || "").replace(/\\/g, "/").toLowerCase();
  }

  function isTokenUsedByFilePreviewDock(token) {
    return !!(token && typeof window.FilePreviewDock !== "undefined" && window.FilePreviewDock && typeof window.FilePreviewDock.hasToken === "function" && window.FilePreviewDock.hasToken(token));
  }

  function isTokenUsedByAnyMediaStrip(token, excludePaneId = "") {
    if (!token) return false;
    for (const p of panes.values()) {
      if (p.id === excludePaneId) continue;
      if (Array.isArray(p.detectedOutputs) && p.detectedOutputs.some((item) => item.token === token)) {
        return true;
      }
      if (Array.isArray(p.detectedImages) && p.detectedImages.some((item) => item.token === token)) {
        return true;
      }
    }
    for (const thumb of gitImageThumbs.values()) {
      if (thumb.token === token) return true;
    }
    return false;
  }

  function releaseMediaTokenIfUnused(token, excludePaneId = "") {
    if (!token || !state.api || typeof state.api.previewRelease !== "function") return;
    if (state.filePreviewCtrl && state.filePreviewCtrl.hasToken(token)) return;
    if (isTokenUsedByFilePreviewDock(token)) return;
    if (isTokenUsedByAnyMediaStrip(token, excludePaneId)) return;
    state.api.previewRelease(token).catch(() => {});
  }

  function joinWorkspacePath(root, rel) {
    const base = String(root || "").replace(/[\\/]+$/, "");
    const child = String(rel || "").replace(/^[\\/]+/, "");
    if (!base) return child;
    if (/^[A-Za-z]:[\\/]/.test(child) || child.startsWith("/")) return child;
    const sep = base.includes("\\") ? "\\" : "/";
    return `${base}${sep}${child.replace(/[\\/]/g, sep)}`;
  }

  function syncPaneMediaStripFromOutputs(pane) {
    if (!pane) return;
    pane.detectedImages = (pane.detectedOutputs || [])
      .filter((item) => item.kind === "image" && item.url && !pane.mediaDismissedPaths.has(normPathKey(item.resolved)))
      .slice(0, MAX_DETECTED_IMAGES);
    renderPaneMediaStrip(pane);
  }

  function flushDeferredPaneMediaScan(pane) {
    if (!pane || pane.disposed || !pane.mediaScanDeferred || pane.kind === "ssh") return;
    pane.mediaScanDeferred = false;
    if (pane.mediaScanTimer) return;
    pane.mediaScanTimer = setTimeout(() => {
      pane.mediaScanTimer = 0;
      scanPaneMediaOutput(pane);
    }, MEDIA_SCAN_MS);
  }

  function schedulePaneMediaScan(pane, chunk) {
    if (!pane || pane.kind === "ssh" || !state.api || typeof state.api.previewFile !== "function") return;
    const extractor = TerminalBlocks.extractOutputPaths || TerminalBlocks.extractImagePaths;
    if (typeof extractor !== "function") return;
    pane.mediaScanBuf = ((pane.mediaScanBuf || "") + chunk).slice(-16384);
    if (!state.visible || document.hidden || activePane() !== pane) {
      pane.mediaScanDeferred = true;
      return;
    }
    pane.mediaScanDeferred = false;
    if (pane.mediaScanTimer) return;
    pane.mediaScanTimer = setTimeout(() => {
      pane.mediaScanTimer = 0;
      scanPaneMediaOutput(pane);
    }, MEDIA_SCAN_MS);
  }

  async function previewOutputCandidate(pane, candidate, baseCwd) {
    const key = `${normPathKey(baseCwd)}|${normPathKey(candidate)}`;
    const seen = pane.mediaSeenCandidates;
    const prev = seen.get(key);
    if (prev && Date.now() - prev.ts < (prev.ok ? MEDIA_CANDIDATE_OK_TTL_MS : MEDIA_CANDIDATE_MISS_TTL_MS)) return null;
    const record = { ts: Date.now(), ok: false };
    seen.delete(key);
    seen.set(key, record);
    if (seen.size > MAX_MEDIA_CANDIDATES) seen.delete(seen.keys().next().value);
    const meta = await state.api.previewFile(candidate, baseCwd, "").catch(() => null);
    if (pane.disposed || !meta?.ok || meta.isDir || !meta.resolved) {
      if (meta?.token) releaseMediaTokenIfUnused(meta.token);
      return null;
    }
    record.ok = true;
    return meta;
  }

  async function scanPaneMediaOutput(pane) {
    if (!pane || !panes.has(pane.id) || !state.api || typeof state.api.previewFile !== "function") return;
    const sample = pane.mediaScanBuf || "";
    // 保留尾部 2KB 以便跨分片的路径也能在下次输出时拼接命中
    pane.mediaScanBuf = sample.slice(-2048);
    if (!sample) return;
    const extractor = TerminalBlocks.extractOutputPaths || TerminalBlocks.extractImagePaths;
    const candidates = extractor(sample).slice(0, MAX_MEDIA_CANDIDATES_PER_SCAN);
    if (!candidates.length) return;
    const baseCwd = pane.stream?.cwd || currentProjectCwd();
    let changed = false;
    let imagesChanged = false;
    for (const candidate of candidates) {
      const meta = await previewOutputCandidate(pane, candidate, baseCwd);
      if (pane.disposed) return;
      if (!meta) continue;
      const isImage = meta.kind === "image" && !!meta.url;
      // 非图片文件仅记录元数据，不在后台长期占用预览令牌；用户点击时再打开实时预览
      if (!isImage && meta.token) {
        releaseMediaTokenIfUnused(meta.token, "");
      }
      const normKey = normPathKey(meta.resolved);
      pane.outputClearedPaths.delete(normKey);
      if (isImage) {
        pane.mediaDismissedPaths.delete(normKey);
      }
      const existingIdx = pane.detectedOutputs.findIndex((item) => normPathKey(item.resolved) === normKey);
      const entry = {
        resolved: meta.resolved,
        name: meta.name || meta.resolved.split(/[\\/]/).pop() || "file",
        relPath: formatRelPath(meta.resolved, baseCwd),
        kind: meta.kind || (isImage ? "image" : "text"),
        ext: meta.ext || "",
        url: isImage ? meta.url : "",
        token: isImage ? meta.token : "",
        size: meta.size || 0,
        mtimeMs: meta.mtimeMs || Date.now(),
        detectedAt: Date.now(),
        source: "terminal",
      };
      if (existingIdx >= 0) {
        const prev = pane.detectedOutputs[existingIdx];
        if (prev.kind === "image") imagesChanged = true;
        pane.detectedOutputs.splice(existingIdx, 1);
        if (prev.token && prev.token !== entry.token) releaseMediaTokenIfUnused(prev.token, pane.id);
      }
      pane.detectedOutputs.unshift(entry);
      while (pane.detectedOutputs.length > MAX_DETECTED_OUTPUTS) {
        const dropped = pane.detectedOutputs.pop();
        if (dropped.kind === "image") imagesChanged = true;
        if (dropped?.token) releaseMediaTokenIfUnused(dropped.token, pane.id);
      }
      changed = true;
      if (isImage) imagesChanged = true;
    }
    if (changed) {
      if (imagesChanged) syncPaneMediaStripFromOutputs(pane);
      updatePaneFooter(pane);
      if (activePane() === pane && state.rightDrawerTab === "outputs" && !isShowingFilePreview()) {
        renderRightDrawer();
      }
      if (imagesChanged) scheduleFitAll();
    }
  }

  function updateGitImageCardInPlace(resolvedKey, thumb) {
    const drawer = panel()?.querySelector("#tw-right-drawer");
    if (!drawer || state.rightDrawerTab !== "outputs" || isShowingFilePreview() || !thumb?.url) return false;
    let updated = false;
    for (const card of drawer.querySelectorAll(".tw-out-img-card[data-out-open]")) {
      if (normPathKey(card.dataset.outOpen) !== resolvedKey) continue;
      const src = /^data:/i.test(thumb.url)
        ? thumb.url
        : `${thumb.url}?v=${encodeURIComponent(String(thumb.mtimeMs || 0))}`;
      const name = card.querySelector(".tw-out-img-name")?.textContent || "image";
      const wrap = card.querySelector(".tw-out-img-wrap");
      if (wrap) {
        const placeholder = wrap.querySelector(".tw-out-card-placeholder");
        const existingImg = wrap.querySelector(".tw-out-card-img");
        if (existingImg) {
          existingImg.src = src;
        } else {
          const img = document.createElement("img");
          img.className = "tw-out-card-img";
          img.src = src;
          img.alt = name;
          img.crossOrigin = "anonymous";
          img.draggable = false;
          if (placeholder) placeholder.replaceWith(img);
          else wrap.prepend(img);
        }
      }
      const acts = card.querySelector(".tw-out-card-acts");
      if (acts && !acts.querySelector("[data-image-preview]")) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tw-out-icon-btn";
        btn.setAttribute("data-image-preview", "");
        btn.title = "全屏大图预览";
        btn.setAttribute("aria-label", "全屏大图预览");
        btn.append(staticIcon(ICONS.external), previewImage(src, name, true));
        acts.prepend(btn);
      }
      updated = true;
    }
    return updated;
  }

  function ensureGitImageThumb(resolvedPath) {
    const key = normPathKey(resolvedPath);
    if (!key || !state.api || typeof state.api.previewFile !== "function") return;
    const existing = gitImageThumbs.get(key);
    if (existing && (existing.loading || existing.url || (existing.failedAt && Date.now() - existing.failedAt < GIT_THUMB_RETRY_MS))) {
      return;
    }
    const pending = { url: "", token: "", mtimeMs: 0, loading: true, failedAt: 0 };
    gitImageThumbs.set(key, pending);
    state.api.previewFile(resolvedPath, activePane()?.stream?.cwd || currentProjectCwd(), "")
      .then((meta) => {
        if (gitImageThumbs.get(key) !== pending) {
          if (meta?.token) releaseMediaTokenIfUnused(meta.token);
          return;
        }
        if (meta && meta.ok && meta.kind === "image" && meta.url) {
          const thumb = { url: meta.url, token: meta.token || "", mtimeMs: meta.mtimeMs || 0, loading: false, failedAt: 0 };
          gitImageThumbs.set(key, thumb);
          if (state.rightDrawerTab === "outputs" && !isShowingFilePreview()) {
            if (!updateGitImageCardInPlace(key, thumb)) renderRightDrawer();
          }
        } else {
          if (meta && meta.token) releaseMediaTokenIfUnused(meta.token, "");
          gitImageThumbs.set(key, { url: "", token: "", mtimeMs: 0, loading: false, failedAt: Date.now() });
        }
      })
      .catch(() => {
        if (gitImageThumbs.get(key) !== pending) return;
        gitImageThumbs.set(key, { url: "", token: "", mtimeMs: 0, loading: false, failedAt: Date.now() });
      });
  }

  async function refreshPaneOutputs(pane) {
    if (!pane) return;
    pane.mediaSeenCandidates?.clear?.();
    const oldGitThumbs = [...gitImageThumbs.values()];
    gitImageThumbs.clear();
    for (const thumb of oldGitThumbs) {
      if (thumb?.token) releaseMediaTokenIfUnused(thumb.token, "");
    }
    if (state.api && typeof state.api.previewFile === "function" && Array.isArray(pane.detectedOutputs) && pane.detectedOutputs.length) {
      const baseCwd = pane.stream?.cwd || currentProjectCwd();
      const nextOutputs = [];
      for (const item of pane.detectedOutputs) {
        let meta = null;
        try {
          meta = await state.api.previewFile(item.resolved, baseCwd, "");
        } catch {
          meta = null;
        }
        if (pane.disposed) {
          if (meta?.token) releaseMediaTokenIfUnused(meta.token);
          for (const output of nextOutputs) releaseMediaTokenIfUnused(output.token);
          return;
        }
        if (!meta || !meta.ok || meta.isDir || !meta.resolved) {
          if (item.token) releaseMediaTokenIfUnused(item.token, pane.id);
          if (meta && meta.token) releaseMediaTokenIfUnused(meta.token, "");
          continue;
        }
        const isImage = meta.kind === "image" && !!meta.url;
        if (!isImage && meta.token) releaseMediaTokenIfUnused(meta.token, "");
        if (item.token && item.token !== (isImage ? meta.token : "")) {
          releaseMediaTokenIfUnused(item.token, pane.id);
        }
        nextOutputs.push({
          ...item,
          resolved: meta.resolved,
          name: meta.name || item.name,
          kind: meta.kind || item.kind,
          ext: meta.ext || item.ext,
          url: isImage ? meta.url : "",
          token: isImage ? meta.token : "",
          size: meta.size || 0,
          mtimeMs: meta.mtimeMs || item.mtimeMs,
        });
      }
      pane.detectedOutputs = nextOutputs;
      syncPaneMediaStripFromOutputs(pane);
      updatePaneFooter(pane);
    }
    await refreshGitStats(pane, { force: true });
  }

  /** 聚合当前窗格终端输出识别到的图片/文件，以及工作区 Git 新增/改动文件（去重，无需展开目录）。 */
  function collectPaneOutputs(pane, countOnly = false) {
    if (!pane) return countOnly ? 0 : [];
    const baseCwd = pane.stream?.cwd || currentProjectCwd();
    const merged = [];
    const seen = new Set();

    for (const item of pane.detectedOutputs || []) {
      const key = normPathKey(item.resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      if (countOnly) continue;
      merged.push({
        ...item,
        isImage: item.kind === "image",
        badge: "终端输出",
        badgeKind: "terminal",
      });
    }

    const gitStats = pane.gitStats;
    if (gitStats && gitStats.ok && Array.isArray(gitStats.files)) {
      const gitRoot = gitStats.root || baseCwd;
      for (const f of gitStats.files) {
        const statusMeta = gitFileStatusMeta(f);
        if (!f || !f.path || statusMeta.key === "deleted") continue;
        const resolved = joinWorkspacePath(gitRoot, f.path);
        const key = normPathKey(resolved);
        if (seen.has(key) || pane.outputClearedPaths?.has(key)) continue;
        seen.add(key);
        if (countOnly) continue;
        const name = f.path.split(/[\\/]/).pop() || f.path;
        const extMatch = name.match(/\.([A-Za-z0-9]{1,10})$/);
        const ext = extMatch ? extMatch[1].toLowerCase() : "";
        const isImage = typeof TerminalBlocks.isImageFilePath === "function" && TerminalBlocks.isImageFilePath(name);
        const thumb = isImage ? gitImageThumbs.get(key) : null;
        if (isImage && (!thumb || (!thumb.loading && !thumb.url)) && state.rightDrawerTab === "outputs") {
          ensureGitImageThumb(resolved);
        }
        const isNew = statusMeta.key === "untracked" || statusMeta.key === "added";
        merged.push({
          resolved,
          name,
          relPath: f.path,
          kind: isImage ? "image" : "text",
          isImage,
          ext,
          url: thumb?.url || "",
          token: thumb?.token || "",
          mtimeMs: thumb?.mtimeMs || 0,
          source: isNew ? "git-new" : "git-mod",
          badge: isNew ? "新增" : "已改",
          badgeKind: isNew ? "new" : "mod",
        });
      }
    }
    return countOnly ? seen.size : merged;
  }

  function renderPaneMediaStrip(pane) {
    const strip = pane?.el?.querySelector("[data-pane-media-strip]");
    if (!strip) return;
    if (!strip.dataset.imgErrBound) {
      strip.dataset.imgErrBound = "1";
      strip.addEventListener("error", (event) => {
        const img = event.target;
        if (!(img instanceof HTMLImageElement) || !img.classList.contains("tw-media-thumb")) return;
        const fallback = document.createElement("span");
        fallback.className = "tw-media-thumb-fallback";
        fallback.title = "缩略图加载失败，点击打开预览";
        fallback.append(staticIcon(ICONS.file));
        img.replaceWith(fallback);
      }, true);
    }
    const items = pane.detectedImages || [];
    if (!items.length) {
      strip.classList.add("hidden");
      strip.replaceChildren();
      return;
    }
    strip.classList.remove("hidden");
    const label = mediaButton("tw-media-label-btn", "图片产物");
    label.dataset.paneAction = "open-outputs-images";
    label.title = "在右侧产物面板查看全部图片与文件";
    const list = el("div", null, "tw-media-list");
    for (const item of items) {
      const src = /^data:/i.test(item.url) ? item.url : item.url + "?v=" + encodeURIComponent(String(item.mtimeMs || 0));
      const chip = el("div", null, "tw-media-chip");
      chip.dataset.mediaOpen = item.resolved;
      chip.title = "点击在侧栏预览图片：" + item.resolved;
      const preview = mediaButton("tw-media-btn", "全屏大图预览", ICONS.external);
      preview.dataset.imagePreview = "";
      preview.append(previewImage(src, item.name, true));
      const dismiss = mediaButton("tw-media-btn", "隐藏", ICONS.close);
      dismiss.dataset.mediaDismiss = item.resolved;
      chip.append(previewImage(src, item.name), el("span", item.name, "tw-media-name"), preview, dismiss);
      list.append(chip);
    }
    const clear = mediaButton("tw-media-clear", "收起全部", ICONS.close);
    clear.dataset.mediaDismiss = "__all__";
    strip.replaceChildren(label, list, clear);
  }

  return { normPathKey, isTokenUsedByFilePreviewDock, isTokenUsedByAnyMediaStrip, releaseMediaTokenIfUnused,
    flushDeferredPaneMediaScan, schedulePaneMediaScan, refreshPaneOutputs, collectPaneOutputs, renderPaneMediaStrip };
}
