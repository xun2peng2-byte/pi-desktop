"use strict";

window.FeedbackDialog = (() => {
  const CONTACT_KEY = "piDesktop.feedbackContact";
  const MAX_ATTACHMENTS = 4;
  const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
  const ALLOWED_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

  const STATUS_META = Object.freeze({
    open: { label: "待处理", cls: "feedback-status-open" },
    planned: { label: "已规划", cls: "feedback-status-planned" },
    in_progress: { label: "处理中", cls: "feedback-status-in_progress" },
    resolved: { label: "已解决", cls: "feedback-status-resolved" },
    closed: { label: "已关闭", cls: "feedback-status-closed" },
  });

  const TYPE_COPY = Object.freeze({
    bug: {
      titlePlaceholder: "一句话概括遇到的问题（例如：切换项目后终端无法输入）",
      descPlaceholder: "请尽量说明：\n1. 复现步骤\n2. 预期行为\n3. 实际现象（可直接粘贴截图 Ctrl/Cmd+V）",
    },
    feature: {
      titlePlaceholder: "一句话概括你的功能想法（例如：支持导出指定范围的对话）",
      descPlaceholder: "请说明你的使用场景与期望效果：\n1. 希望解决什么痛点\n2. 理想的交互方式（可粘贴参考截图）",
    },
  });

  let overlay = null;
  let modal = null;
  let bound = false;
  let previousFocus = null;
  let activeTab = "submit"; // "submit" | "history"
  let formType = "bug"; // "bug" | "feature"
  let titleValue = "";
  let descriptionValue = "";
  let contactValue = "";
  let includeEnvironment = true;
  let envExpanded = false;
  let attachments = [];
  let contextInfo = null;
  let submitting = false;
  let formError = "";
  let historyItems = [];
  let historyLoading = false;
  let historyLoaded = false;
  let historySynced = true;
  let historyError = "";

  function loadSavedContact() {
    try {
      return localStorage.getItem(CONTACT_KEY) || "";
    } catch {
      return "";
    }
  }

  function saveContact(value) {
    try {
      const trimmed = String(value || "").trim();
      if (trimmed) localStorage.setItem(CONTACT_KEY, trimmed);
      else localStorage.removeItem(CONTACT_KEY);
    } catch {
      // ignore storage failure
    }
  }

  function statusMeta(status) {
    return STATUS_META[status] || { label: String(status || "待处理"), cls: "feedback-status-open" };
  }

  function formatEnvSummary(env) {
    if (!env || typeof env !== "object") return "正在读取应用环境…";
    const parts = [];
    if (env.appVersion) parts.push(`v${env.appVersion}`);
    if (env.platform) parts.push(`${env.platform}${env.arch ? `/${env.arch}` : ""}`);
    if (env.electron) parts.push(`Electron ${env.electron}`);
    if (env.piVersion) parts.push(`pi v${env.piVersion}`);
    return parts.join(" · ") || "应用环境信息";
  }

  function formatTime(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  }

  function validateForm(draft) {
    const type = draft && draft.type === "feature" ? "feature" : draft && draft.type === "bug" ? "bug" : "";
    if (!type) return "请选择反馈类型";
    const title = String((draft && draft.title) || "").trim();
    if (title.length < 2) return "请填写至少 2 个字的标题";
    if (title.length > 120) return "标题不能超过 120 个字符";
    const description = String((draft && draft.description) || "").trim();
    if (description.length < 5) return "请填写至少 5 个字的详细描述";
    if (description.length > 5000) return "详细描述不能超过 5000 个字符";
    return "";
  }

  function readBlobAsDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(blob);
    });
  }

  async function addImageFiles(fileList) {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const skipped = [];
    let added = 0;
    for (const file of files) {
      if (attachments.length >= MAX_ATTACHMENTS) {
        skipped.push(`最多上传 ${MAX_ATTACHMENTS} 张截图`);
        break;
      }
      const mimeType = String(file.type || "").toLowerCase();
      if (!ALLOWED_MIMES.has(mimeType)) {
        skipped.push(`${file.name || "文件"}（仅支持 PNG/JPG/WEBP/GIF）`);
        continue;
      }
      if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
        skipped.push(`${file.name || "图片"}（超过 4MB 限制）`);
        continue;
      }
      try {
        const dataUrl = await readBlobAsDataUrl(file);
        attachments.push({
          name: (file.name || `screenshot-${attachments.length + 1}.png`).slice(0, 120),
          mimeType,
          size: file.size,
          dataUrl,
        });
        added += 1;
      } catch {
        skipped.push(`${file.name || "图片"}（读取失败）`);
      }
    }
    if (added > 0) render();
    if (skipped.length) toast(`部分图片未添加：${skipped.join("；")}`, "info", 4200);
  }

  function showLightbox(src, alt) {
    if (!src) return;
    const box = document.createElement("div");
    box.className = "feedback-lightbox";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", "截图预览");
    const img = document.createElement("img");
    img.src = src;
    img.alt = alt || "截图预览";
    box.appendChild(img);
    const cleanup = () => {
      document.removeEventListener("keydown", onKey, true);
      box.remove();
    };
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        cleanup();
      }
    };
    box.addEventListener("click", cleanup);
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(box);
  }

  function isOpen() {
    return !!overlay && !overlay.classList.contains("hidden");
  }

  function ensureDom() {
    if (bound) return;
    overlay = els.feedbackOverlay || document.getElementById("feedback-overlay");
    modal = els.feedbackModal || document.getElementById("feedback-modal");
    if (!overlay || !modal) return;
    bound = true;

    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });

    document.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || !isOpen()) return;
      if (event.key === "Escape") {
        if (document.querySelector(".feedback-lightbox")) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    });

    modal.addEventListener("paste", (event) => {
      if (!isOpen() || activeTab !== "submit" || submitting) return;
      const items = [...((event.clipboardData && event.clipboardData.items) || [])];
      const images = items
        .filter((item) => item.kind === "file" && ALLOWED_MIMES.has(String(item.type || "").toLowerCase()))
        .map((item) => item.getAsFile())
        .filter(Boolean);
      if (!images.length) return;
      event.preventDefault();
      addImageFiles(images);
    });
  }

  function captureInputs() {
    if (!modal || activeTab !== "submit") return;
    const titleInput = modal.querySelector("#feedback-title-input");
    const descInput = modal.querySelector("#feedback-desc-input");
    const contactInput = modal.querySelector("#feedback-contact-input");
    if (titleInput) titleValue = titleInput.value;
    if (descInput) descriptionValue = descInput.value;
    if (contactInput) contactValue = contactInput.value;
  }

  async function refreshHistory({ silent = false } = {}) {
    if (historyLoading) return;
    historyLoading = true;
    if (!silent) render();
    try {
      const result = await api.feedbackList();
      if (result && result.ok) {
        historyItems = Array.isArray(result.items) ? result.items : [];
        historySynced = result.synced !== false;
        historyError = result.synced === false ? String(result.error || "暂无法连接反馈服务器") : "";
      } else {
        historySynced = false;
        historyError = (result && result.error) || "获取反馈记录失败";
      }
      historyLoaded = true;
    } catch (error) {
      historySynced = false;
      historyError = errorText(error);
    } finally {
      historyLoading = false;
      if (isOpen()) render();
    }
  }

  async function handlePickImages() {
    if (submitting) return;
    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) {
      toast(`最多上传 ${MAX_ATTACHMENTS} 张截图`, "info");
      return;
    }
    try {
      const result = await api.feedbackPickImages({ remaining });
      if (!result || !result.ok) throw new Error((result && result.error) || "选择图片失败");
      if (result.canceled) return;
      for (const image of result.images || []) {
        if (attachments.length < MAX_ATTACHMENTS) attachments.push(image);
      }
      if (result.skipped && result.skipped.length) {
        toast(`部分图片未添加：${result.skipped.join("；")}`, "info", 4200);
      }
      render();
    } catch (error) {
      showErrorToast("添加截图失败", errorText(error));
    }
  }

  async function handleSubmit() {
    if (submitting) return;
    captureInputs();
    const validationError = validateForm({ type: formType, title: titleValue, description: descriptionValue });
    if (validationError) {
      formError = validationError;
      render();
      return;
    }
    submitting = true;
    formError = "";
    saveContact(contactValue);
    render();
    try {
      const result = await api.feedbackSubmit({
        type: formType,
        title: titleValue.trim(),
        description: descriptionValue.trim(),
        contact: contactValue.trim(),
        includeEnvironment,
        attachments: attachments.map(({ name, dataUrl }) => ({ name, dataUrl })),
      });
      if (!result || !result.ok || !result.item) {
        throw new Error((result && result.error) || "提交反馈失败");
      }
      const created = result.item;
      historyItems = [created, ...historyItems.filter((item) => item.id !== created.id)];
      historyLoaded = true;
      historySynced = true;
      historyError = "";
      titleValue = "";
      descriptionValue = "";
      attachments = [];
      activeTab = "history";
      toast(`反馈已提交（编号 ${created.id}），感谢你的支持！`, "success", 5200);
    } catch (error) {
      formError = errorText(error);
    } finally {
      submitting = false;
      if (isOpen()) render();
    }
  }

  function renderSubmitTab() {
    const copy = TYPE_COPY[formType] || TYPE_COPY.bug;
    const env = contextInfo && contextInfo.environment ? contextInfo.environment : null;
    const envSummary = formatEnvSummary(env);
    const envJson = env ? JSON.stringify(env, null, 2) : "";
    const thumbsHtml = attachments.length
      ? `<div class="feedback-thumbs">${attachments.map((att, index) =>
          `<div class="feedback-thumb">` +
            `<img src="${escapeHtml(att.dataUrl)}" alt="${escapeHtml(att.name)}" data-preview-src="${escapeHtml(att.dataUrl)}" />` +
            `<button class="feedback-thumb-remove" type="button" data-remove-attach="${index}" aria-label="移除截图">×</button>` +
          `</div>`
        ).join("")}</div>`
      : "";

    return (
      `<div class="feedback-type-group" role="radiogroup" aria-label="反馈类型">` +
        `<button class="feedback-type-card" type="button" role="radio" data-feedback-type="bug" aria-checked="${formType === "bug"}">` +
          `<span class="feedback-type-icon" aria-hidden="true"><svg viewBox="0 0 16 16"><circle cx="8" cy="9" r="3.4"/><path d="M6.2 5.9V4.8a1.8 1.8 0 013.6 0v1.1M3 8.8h1.6M11.4 8.8H13M3.6 6.2l1.4.8M11 7l1.4-.8M3.6 11.6l1.4-.8M11 10.8l1.4.8" stroke-linecap="round"/></svg></span>` +
          `<span><div class="feedback-type-title">Bug 反馈</div><div class="feedback-type-desc">报告异常报错、界面错位或功能失效</div></span>` +
        `</button>` +
        `<button class="feedback-type-card" type="button" role="radio" data-feedback-type="feature" aria-checked="${formType === "feature"}">` +
          `<span class="feedback-type-icon" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M8 2.2a4 4 0 00-2.2 7.3c.5.3.8.8.8 1.4v.5h2.8v-.5c0-.6.3-1.1.8-1.4A4 4 0 008 2.2zM6.4 13.4h3.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>` +
          `<span><div class="feedback-type-title">新功能建议</div><div class="feedback-type-desc">提出新能力构想或体验优化建议</div></span>` +
        `</button>` +
      `</div>` +
      `<div class="feedback-field">` +
        `<div class="feedback-field-head"><label for="feedback-title-input">标题 *</label><span class="feedback-field-hint" id="feedback-title-count">${titleValue.trim().length}/120</span></div>` +
        `<input id="feedback-title-input" type="text" maxlength="120" placeholder="${escapeHtml(copy.titlePlaceholder)}" value="${escapeHtml(titleValue)}" ${submitting ? "disabled" : ""} />` +
      `</div>` +
      `<div class="feedback-field">` +
        `<div class="feedback-field-head"><label for="feedback-desc-input">详细描述 *</label><span class="feedback-field-hint" id="feedback-desc-count">${descriptionValue.trim().length}/5000</span></div>` +
        `<textarea id="feedback-desc-input" maxlength="5000" placeholder="${escapeHtml(copy.descPlaceholder)}" ${submitting ? "disabled" : ""}>${escapeHtml(descriptionValue)}</textarea>` +
      `</div>` +
      `<div class="feedback-field">` +
        `<div class="feedback-field-head"><label>截图附件（可选）</label><span class="feedback-field-hint">${attachments.length}/${MAX_ATTACHMENTS} 张 · 单张 ≤ 4MB</span></div>` +
        `<div class="feedback-dropzone" id="feedback-dropzone">` +
          `<div class="feedback-attach-bar">` +
            `<span class="feedback-attach-tip">支持直接粘贴截图（Ctrl/Cmd+V）、拖拽图片或手动选择</span>` +
            `<button class="btn" id="feedback-pick-images" type="button" ${submitting || attachments.length >= MAX_ATTACHMENTS ? "disabled" : ""}>选择截图</button>` +
          `</div>` +
          thumbsHtml +
        `</div>` +
      `</div>` +
      `<div class="feedback-field">` +
        `<div class="feedback-field-head"><label for="feedback-contact-input">联系方式或称呼（可选）</label><span class="feedback-field-hint">便于进一步沟通复现细节</span></div>` +
        `<input id="feedback-contact-input" type="text" maxlength="120" placeholder="例如：昵称 / 微信 / 邮箱" value="${escapeHtml(contactValue)}" ${submitting ? "disabled" : ""} />` +
      `</div>` +
      `<div class="feedback-env-box">` +
        `<div class="feedback-env-row">` +
          `<label class="feedback-env-check"><input id="feedback-env-checkbox" type="checkbox" ${includeEnvironment ? "checked" : ""} ${submitting ? "disabled" : ""} /><span>附带应用版本与系统环境信息（不含聊天内容与密钥）</span></label>` +
          `<button class="feedback-env-toggle" id="feedback-env-toggle" type="button">${envExpanded ? "收起详情" : "查看详情"}</button>` +
        `</div>` +
        `<div class="feedback-env-summary">${escapeHtml(envSummary)}</div>` +
        (envExpanded && envJson ? `<pre class="feedback-env-detail">${escapeHtml(envJson)}</pre>` : "") +
      `</div>` +
      (formError ? `<div class="feedback-error" role="alert">${escapeHtml(formError)}</div>` : "")
    );
  }

  function renderHistoryTab() {
    let html =
      `<div class="feedback-history-bar">` +
        `<span class="feedback-history-note">展示本设备提交的反馈及最新处理状态</span>` +
        `<button class="btn" id="feedback-refresh-history" type="button" ${historyLoading ? "disabled" : ""}>${historyLoading ? "同步中…" : "刷新状态"}</button>` +
      `</div>`;
    if (!historySynced && historyError) {
      html += `<div class="feedback-history-warn">暂无法同步服务器状态（${escapeHtml(historyError)}），当前展示本地缓存记录。</div>`;
    }
    if (historyLoading && !historyLoaded) {
      html += `<div class="feedback-history-empty">正在获取反馈记录…</div>`;
      return html;
    }
    if (!historyItems.length) {
      html +=
        `<div class="feedback-history-empty">` +
          `<div>还没有提交过反馈或建议</div>` +
          `<button class="btn btn-send" id="feedback-go-submit" type="button">去提交第一条</button>` +
        `</div>`;
      return html;
    }
    html += `<div class="feedback-history-list">${historyItems.map((item) => {
      const status = statusMeta(item.status);
      const isBug = item.type !== "feature";
      const thumbs = Array.isArray(item.attachments) && item.attachments.length
        ? `<div class="feedback-thumbs">${item.attachments.map((att) =>
            `<div class="feedback-thumb"><img src="${escapeHtml(att.url || att.dataUrl || "")}" alt="${escapeHtml(att.name || "截图")}" data-preview-src="${escapeHtml(att.url || att.dataUrl || "")}" /></div>`
          ).join("")}</div>`
        : "";
      const reply = item.reply
        ? `<div class="feedback-card-reply"><div class="feedback-card-reply-label">开发者回复</div><div>${escapeHtml(item.reply)}</div></div>`
        : "";
      return (
        `<article class="feedback-card">` +
          `<div class="feedback-card-head">` +
            `<span class="feedback-badge ${isBug ? "feedback-badge-bug" : "feedback-badge-feature"}">${isBug ? "Bug 反馈" : "新功能建议"}</span>` +
            `<span class="feedback-badge ${status.cls}">${escapeHtml(status.label)}</span>` +
            `<span class="feedback-card-id">${escapeHtml(item.id)}</span>` +
            `<span class="feedback-card-time">${escapeHtml(formatTime(item.createdAt))}</span>` +
          `</div>` +
          `<div class="feedback-card-title">${escapeHtml(item.title)}</div>` +
          `<div class="feedback-card-desc">${escapeHtml(item.description)}</div>` +
          thumbs +
          reply +
        `</article>`
      );
    }).join("")}</div>`;
    return html;
  }

  function render() {
    if (!modal) return;
    const countBadge = historyItems.length ? `<span class="feedback-tab-count">${historyItems.length}</span>` : "";
    const footerHtml = activeTab === "submit"
      ? `<div class="feedback-foot">` +
          `<span class="feedback-foot-note">提交后可在「我的反馈」中跟进处理进度与回复</span>` +
          `<div class="feedback-foot-actions">` +
            `<button class="btn" id="feedback-cancel" type="button" ${submitting ? "disabled" : ""}>取消</button>` +
            `<button class="btn btn-send" id="feedback-submit" type="button" ${submitting ? "disabled" : ""}>${submitting ? "提交中…" : "提交反馈"}</button>` +
          `</div>` +
        `</div>`
      : `<div class="feedback-foot">` +
          `<span class="feedback-foot-note">仅当前设备可见，不关联个人账号</span>` +
          `<div class="feedback-foot-actions">` +
            `<button class="btn btn-send" id="feedback-new-btn" type="button">写新反馈</button>` +
          `</div>` +
        `</div>`;

    modal.innerHTML =
      `<div class="feedback-head">` +
        `<div class="feedback-head-left">` +
          `<h3 id="feedback-title">反馈与建议</h3>` +
          `<div class="feedback-tabs" role="tablist" aria-label="反馈页面">` +
            `<button class="feedback-tab" type="button" role="tab" data-feedback-tab="submit" aria-selected="${activeTab === "submit"}">提交反馈</button>` +
            `<button class="feedback-tab" type="button" role="tab" data-feedback-tab="history" aria-selected="${activeTab === "history"}">我的反馈${countBadge}</button>` +
          `</div>` +
        `</div>` +
        `<button class="ui-dialog-close" id="feedback-close" type="button" aria-label="关闭反馈窗口"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>` +
      `</div>` +
      `<div class="feedback-body">${activeTab === "submit" ? renderSubmitTab() : renderHistoryTab()}</div>` +
      footerHtml;

    bindDynamicEvents();
  }

  function bindDynamicEvents() {
    modal.querySelector("#feedback-close")?.addEventListener("click", close);
    modal.querySelectorAll("[data-feedback-tab]").forEach((tab) => {
      tab.addEventListener("click", () => {
        if (submitting) return;
        captureInputs();
        activeTab = tab.dataset.feedbackTab;
        render();
        if (activeTab === "history") refreshHistory({ silent: historyLoaded });
      });
    });

    modal.querySelectorAll("[data-preview-src]").forEach((img) => {
      img.addEventListener("click", () => showLightbox(img.dataset.previewSrc, img.alt));
    });

    if (activeTab === "submit") {
      modal.querySelectorAll("[data-feedback-type]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (submitting) return;
          captureInputs();
          formType = btn.dataset.feedbackType;
          formError = "";
          render();
        });
      });

      const titleInput = modal.querySelector("#feedback-title-input");
      const titleCount = modal.querySelector("#feedback-title-count");
      titleInput?.addEventListener("input", () => {
        titleValue = titleInput.value;
        if (titleCount) titleCount.textContent = `${titleValue.trim().length}/120`;
      });

      const descInput = modal.querySelector("#feedback-desc-input");
      const descCount = modal.querySelector("#feedback-desc-count");
      descInput?.addEventListener("input", () => {
        descriptionValue = descInput.value;
        if (descCount) descCount.textContent = `${descriptionValue.trim().length}/5000`;
      });

      const contactInput = modal.querySelector("#feedback-contact-input");
      contactInput?.addEventListener("input", () => {
        contactValue = contactInput.value;
      });

      const envCheckbox = modal.querySelector("#feedback-env-checkbox");
      envCheckbox?.addEventListener("change", () => {
        includeEnvironment = envCheckbox.checked;
      });

      modal.querySelector("#feedback-env-toggle")?.addEventListener("click", () => {
        captureInputs();
        envExpanded = !envExpanded;
        render();
      });

      modal.querySelector("#feedback-pick-images")?.addEventListener("click", handlePickImages);
      modal.querySelectorAll("[data-remove-attach]").forEach((btn) => {
        btn.addEventListener("click", () => {
          captureInputs();
          attachments.splice(Number(btn.dataset.removeAttach), 1);
          render();
        });
      });

      const dropzone = modal.querySelector("#feedback-dropzone");
      if (dropzone) {
        dropzone.addEventListener("dragover", (event) => {
          event.preventDefault();
          dropzone.classList.add("is-dragover");
        });
        dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-dragover"));
        dropzone.addEventListener("drop", (event) => {
          event.preventDefault();
          dropzone.classList.remove("is-dragover");
          if (submitting) return;
          const files = event.dataTransfer && event.dataTransfer.files;
          if (files && files.length) addImageFiles(files);
        });
      }

      modal.querySelector("#feedback-cancel")?.addEventListener("click", close);
      modal.querySelector("#feedback-submit")?.addEventListener("click", handleSubmit);
    } else {
      modal.querySelector("#feedback-refresh-history")?.addEventListener("click", () => refreshHistory());
      modal.querySelector("#feedback-go-submit")?.addEventListener("click", () => {
        activeTab = "submit";
        render();
        modal.querySelector("#feedback-title-input")?.focus();
      });
      modal.querySelector("#feedback-new-btn")?.addEventListener("click", () => {
        activeTab = "submit";
        render();
        modal.querySelector("#feedback-title-input")?.focus();
      });
    }
  }

  async function open(options = {}) {
    ensureDom();
    if (!overlay || !modal) return;
    previousFocus = document.activeElement;
    if (options.type === "bug" || options.type === "feature") formType = options.type;
    if (options.tab === "history" || options.tab === "submit") activeTab = options.tab;
    if (!contactValue) contactValue = loadSavedContact();
    formError = "";
    overlay.classList.remove("hidden");
    render();
    if (activeTab === "submit") modal.querySelector("#feedback-title-input")?.focus();

    if (!contextInfo && typeof api.feedbackContext === "function") {
      api.feedbackContext().then((res) => {
        if (res && res.ok) {
          contextInfo = res;
          if (isOpen()) {
            captureInputs();
            render();
          }
        }
      }).catch(() => {});
    }
    refreshHistory({ silent: true });
  }

  function close() {
    if (submitting || !isOpen()) return;
    captureInputs();
    overlay.classList.add("hidden");
    if (previousFocus && document.contains(previousFocus)) previousFocus.focus();
    else els.input?.focus();
    previousFocus = null;
  }

  return {
    open,
    close,
    isOpen,
    validateForm,
    formatEnvSummary,
    statusMeta,
    formatTime,
  };
})();
