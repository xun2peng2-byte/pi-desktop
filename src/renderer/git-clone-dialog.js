// 克隆仓库对话框（PyCharm「克隆仓库…」）：URL（带最近使用记录）、目标目录、浅层克隆；
// 克隆过程显示阶段与进度，可随时取消。成功后返回克隆出的目录，由 Git 面板加入工作区并打开。
"use strict";

/* global escapeHtml */

window.GitCloneDialog = (() => {
  const URLS_KEY = "piDesktop.gitCloneUrls";
  const PARENT_KEY = "piDesktop.gitCloneParent";
  const MAX_URLS = 10;
  const CARET_ICON = '<svg viewBox="0 0 16 16"><path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const FOLDER_ICON = '<svg viewBox="0 0 16 16"><path d="M2.5 4.6A1.6 1.6 0 014.1 3h2l1.4 1.9h4.4a1.6 1.6 0 011.6 1.6v4.9a1.6 1.6 0 01-1.6 1.6H4.1a1.6 1.6 0 01-1.6-1.6V4.6z" stroke-linejoin="round"/></svg>';
  const KIND_HINTS = {
    auth: "认证失败：私有仓库需要先配置凭据（SSH 密钥、访问令牌或系统钥匙串中的凭据助手）",
    timeout: "克隆超时，请检查网络后重试",
    noGit: "未找到 git 可执行文件，请确认已安装 Git 并加入 PATH",
  };

  function readJson(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(key));
      return value == null ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // 存不下历史不影响克隆
    }
  }

  function recentUrls() {
    const list = readJson(URLS_KEY, []);
    return Array.isArray(list) ? list.filter((u) => typeof u === "string" && u) : [];
  }

  function rememberUrl(url) {
    writeJson(URLS_KEY, [url, ...recentUrls().filter((u) => u !== url)].slice(0, MAX_URLS));
  }

  /** 与主进程 git-clone.validateUrl 同一规则（主进程仍会再校验一次） */
  function urlError(url) {
    const value = url.trim();
    if (!value) return "";
    if (value.startsWith("-") || /[\0\r\n]/.test(value)) return "仓库 URL 不合法";
    if (/^(https?|ssh|git|file):\/\/\S+$/i.test(value)) return "";
    if (/^[\w.-]+@[\w.-]+:\S+$/.test(value)) return "";
    if (/^\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)) return "";
    return "URL 格式不正确，例如 https://github.com/owner/repo.git 或 git@github.com:owner/repo.git";
  }

  function repoName(url) {
    const value = url.trim().replace(/[\\/]+$/, "").replace(/\.git$/i, "");
    return (value.split(/[\\/:]/).pop() || "").replace(/[<>:"|?*\x00-\x1f]/g, "-").replace(/^\.+$/, "");
  }

  function joinPath(parent, name, sep) {
    if (!name) return parent;
    if (!parent) return name;
    return /[\\/]$/.test(parent) ? parent + name : parent + sep + name;
  }

  function dirnameOf(p) {
    const trimmed = p.replace(/[\\/]+$/, "");
    const i = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
    if (i < 0) return p;
    if (i === 0) return trimmed[0];
    // Windows 盘符根目录（C:\）保留分隔符
    return /^[A-Za-z]:$/.test(trimmed.slice(0, i)) ? trimmed.slice(0, i + 1) : trimmed.slice(0, i);
  }

  function markup({ dir, urls }) {
    return (
      `<h3>克隆仓库</h3>` +
      `<div class="gp-clone">` +
      // 最近使用的 URL：自绘下拉（全应用不使用原生 select / datalist）
      `<div class="gp-clone-field"><label for="gp-clone-url">URL</label>` +
      `<div class="gp-clone-combo"><input type="text" id="gp-clone-url" spellcheck="false" autocomplete="off" ` +
      `placeholder="https://github.com/owner/repo.git 或 git@github.com:owner/repo.git" />` +
      `<button type="button" class="gp-clone-caret" id="gp-clone-history-btn" aria-label="最近使用的仓库" aria-expanded="false" ` +
      `data-tip="最近使用的仓库"${urls.length ? "" : " disabled"}>${CARET_ICON}</button>` +
      `<div class="gp-clone-history hidden" id="gp-clone-history" role="listbox">` +
      urls.map((u) => `<button type="button" class="gp-clone-history-item" role="option" data-url="${escapeHtml(u)}">${escapeHtml(u)}</button>`).join("") +
      `</div></div></div>` +
      `<div class="gp-clone-field"><label for="gp-clone-dir">目录</label>` +
      `<div class="gp-clone-dir"><input type="text" id="gp-clone-dir" spellcheck="false" autocomplete="off" value="${escapeHtml(dir)}" />` +
      `<button type="button" class="icon-btn" id="gp-clone-browse" data-tip="选择目录" aria-label="选择目录">${FOLDER_ICON}</button></div></div>` +
      `<label class="gp-clone-shallow"><input type="checkbox" id="gp-clone-shallow" /> 浅层克隆，历史记录截断为` +
      `<input type="number" id="gp-clone-depth" min="1" step="1" value="1" disabled aria-label="保留的提交数" /> 个提交</label>` +
      `<div class="gp-clone-msg" id="gp-clone-msg" role="status"></div>` +
      `<div class="gp-clone-progress hidden" id="gp-clone-progress">` +
      `<div class="gp-clone-bar"><span id="gp-clone-bar"></span></div>` +
      `<div class="gp-clone-stage" id="gp-clone-stage"></div></div>` +
      `</div>` +
      `<div class="modal-buttons"><button class="btn" id="gp-clone-cancel">取消</button>` +
      `<button class="btn btn-send" id="gp-clone-ok" disabled>克隆</button></div>`
    );
  }

  /** 打开对话框；克隆成功时 resolve 克隆出的目录，取消时 resolve null */
  async function open(ctx, { hintCwd = "" } = {}) {
    const defaults = await ctx.api.gitProjCloneDefaults(hintCwd).catch(() => null);
    const sep = (defaults && defaults.separator) || "/";
    let parent = readJson(PARENT_KEY, "") || (defaults && defaults.parent) || "";
    const modal = ctx.els.appModal;
    const overlay = ctx.els.appModalOverlay;
    modal.innerHTML = markup({ dir: parent, urls: recentUrls() });
    modal.classList.add("gp-clone-modal");
    const $ = (id) => modal.querySelector(`#${id}`);
    const urlInput = $("gp-clone-url");
    const dirInput = $("gp-clone-dir");
    const shallow = $("gp-clone-shallow");
    const depthInput = $("gp-clone-depth");
    const okBtn = $("gp-clone-ok");
    const cancelBtn = $("gp-clone-cancel");
    const msg = $("gp-clone-msg");
    let dirTouched = false;
    let target = { state: "invalid" };
    let inspectSeq = 0;
    let inspectTimer = null;
    let cloning = false;
    let cloneId = "";
    let failure = null;

    return new Promise((resolve) => {
      const off = ctx.api.onGitCloneEvent((event) => {
        if (!cloning || !event || event.id !== cloneId) return;
        const stage = $("gp-clone-stage");
        if (typeof event.percent === "number") {
          $("gp-clone-bar").style.width = `${event.percent}%`;
          stage.textContent = `${event.remote ? "远端" : ""}${event.stage} ${event.percent}%`;
        } else if (event.line) {
          stage.textContent = event.line;
        }
      });

      const close = (value) => {
        clearTimeout(inspectTimer);
        off();
        modal.classList.remove("gp-clone-modal");
        modal.onkeydown = null;
        overlay.onclick = null;
        overlay.classList.add("hidden");
        resolve(value);
      };

      const depthValue = () => {
        const n = Number(depthInput.value);
        return Number.isInteger(n) && n >= 1 ? n : 0;
      };

      function showMessage(text, tone = "info", detail = "") {
        msg.className = `gp-clone-msg${text ? ` ${tone}` : ""}`;
        msg.innerHTML = text
          ? escapeHtml(text) + (detail ? `<details><summary>Git 输出</summary><pre>${escapeHtml(detail)}</pre></details>` : "")
          : "";
      }

      const historyBox = $("gp-clone-history");
      const historyBtn = $("gp-clone-history-btn");
      const historyOpen = () => !historyBox.classList.contains("hidden");
      function toggleHistory(show = !historyOpen()) {
        if (show && (!historyBox.children.length || cloning)) return;
        historyBox.classList.toggle("hidden", !show);
        historyBtn.setAttribute("aria-expanded", String(show));
      }
      historyBtn.addEventListener("click", () => toggleHistory());
      historyBox.addEventListener("click", (e) => {
        const item = e.target.closest("[data-url]");
        if (!item) return;
        urlInput.value = item.dataset.url;
        toggleHistory(false);
        urlInput.dispatchEvent(new Event("input"));
        urlInput.focus();
      });
      historyBox.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const items = [...historyBox.querySelectorAll("[data-url]")];
        const i = items.indexOf(document.activeElement);
        if (e.key === "ArrowUp" && i <= 0) return urlInput.focus();
        items[Math.min(Math.max(i + (e.key === "ArrowDown" ? 1 : -1), 0), items.length - 1)].focus();
      });
      modal.addEventListener("click", (e) => {
        if (historyOpen() && !e.target.closest(".gp-clone-combo")) toggleHistory(false);
      });

      function refresh() {
        const url = urlInput.value.trim();
        const error = urlError(url);
        let blocked = !url || !!error || (shallow.checked && !depthValue());
        if (target.state === "nonEmpty" || target.state === "file" || target.state === "invalid") blocked = true;
        okBtn.disabled = cloning || blocked;
        if (cloning) return;
        if (failure) return showMessage(failure.text, "error", failure.detail);
        if (url && error) return showMessage(error, "error");
        // 还没填 URL 时目录只是父目录（必然非空），此时报错只会干扰；按钮已因缺 URL 禁用
        if (!url && !dirTouched) return showMessage("");
        if (target.state === "nonEmpty") return showMessage("目标目录已存在且不为空，请换一个目录", "error");
        if (target.state === "file") return showMessage("目标路径是一个文件", "error");
        if (target.state === "invalid" && dirInput.value.trim()) return showMessage("请填写目标目录的绝对路径", "error");
        if (target.state === "empty") return showMessage("目标目录已存在（空目录），将克隆到其中");
        showMessage("");
      }

      function scheduleInspect() {
        clearTimeout(inspectTimer);
        const seq = ++inspectSeq;
        inspectTimer = setTimeout(async () => {
          const r = await ctx.api.gitProjCloneInspect(dirInput.value.trim()).catch(() => null);
          if (seq !== inspectSeq) return;
          target = r && r.ok ? r : { state: "invalid" };
          refresh();
        }, 180);
      }

      /** 未手动改过目录时，目录跟随 URL：父目录 + 仓库名 */
      function syncDir() {
        if (dirTouched) return;
        dirInput.value = joinPath(parent, repoName(urlInput.value), sep);
        scheduleInspect();
      }

      function setBusy(busy) {
        cloning = busy;
        for (const el of [urlInput, dirInput, shallow, $("gp-clone-browse")]) el.disabled = busy;
        historyBtn.disabled = busy || !historyBox.children.length;
        if (busy) toggleHistory(false);
        depthInput.disabled = busy || !shallow.checked;
        $("gp-clone-progress").classList.toggle("hidden", !busy);
        okBtn.textContent = busy ? "正在克隆…" : "克隆";
        cancelBtn.textContent = busy ? "取消克隆" : "取消";
        cancelBtn.disabled = false;
      }

      async function startClone() {
        if (okBtn.disabled || cloning) return;
        const url = urlInput.value.trim();
        const dir = dirInput.value.trim();
        failure = null;
        cloneId = `clone-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        $("gp-clone-bar").style.width = "0%";
        $("gp-clone-stage").textContent = "正在连接远端…";
        showMessage("");
        setBusy(true);
        okBtn.disabled = true;
        let r;
        try {
          r = await ctx.api.gitProjClone({ id: cloneId, url, target: dir, depth: shallow.checked ? depthValue() : undefined });
        } catch (error) {
          r = { ok: false, error: error.message || String(error) };
        }
        setBusy(false);
        if (r && r.ok) {
          rememberUrl(url);
          writeJson(PARENT_KEY, dirnameOf(r.path));
          close(r.path);
          return;
        }
        if (r && r.cancelled) {
          showMessage("已取消克隆，未保留任何文件");
        } else {
          const hint = (r && (r.hint || KIND_HINTS[r.errorKind])) || "";
          const error = (r && r.error) || "克隆失败";
          failure = { text: hint ? `克隆失败：${hint}` : `克隆失败：${error}`, detail: (r && r.detail) || (hint ? error : "") };
        }
        scheduleInspect();
        refresh();
      }

      urlInput.addEventListener("input", () => {
        failure = null;
        syncDir();
        refresh();
      });
      urlInput.addEventListener("keydown", (e) => {
        if (e.isComposing) return;
        if (e.key === "Enter") {
          e.preventDefault();
          toggleHistory(false);
          startClone();
        } else if (e.key === "ArrowDown" && historyBox.children.length) {
          e.preventDefault();
          toggleHistory(true);
          historyBox.querySelector("[data-url]").focus();
        }
      });
      dirInput.addEventListener("input", () => {
        dirTouched = true;
        failure = null;
        scheduleInspect();
        refresh();
      });
      shallow.addEventListener("change", () => {
        depthInput.disabled = !shallow.checked;
        if (shallow.checked) depthInput.focus();
        refresh();
      });
      depthInput.addEventListener("input", refresh);
      $("gp-clone-browse").addEventListener("click", async () => {
        const base = dirTouched ? dirnameOf(dirInput.value.trim()) || parent : parent;
        const r = await ctx.api.gitProjPickCloneDir(base).catch(() => null);
        if (!r || !r.ok || !r.path) return;
        parent = r.path;
        dirTouched = false;
        syncDir();
        refresh();
      });
      okBtn.addEventListener("click", startClone);
      cancelBtn.addEventListener("click", async () => {
        if (!cloning) return close(null);
        cancelBtn.disabled = true;
        cancelBtn.textContent = "正在取消…";
        await ctx.api.gitProjCloneCancel(cloneId).catch(() => {});
      });
      modal.onkeydown = (event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.stopPropagation();
        if (historyOpen()) {
          toggleHistory(false);
          urlInput.focus();
          return;
        }
        if (!cloning) close(null);
      };
      // 克隆进行中点遮罩不关闭，避免后台克隆失去取消入口
      overlay.onclick = (event) => {
        if (event.target === overlay && !cloning) close(null);
      };
      overlay.classList.remove("hidden");
      scheduleInspect();
      refresh();
      urlInput.focus();
    });
  }

  return { open, _test: { urlError, repoName, joinPath, dirnameOf } };
})();
