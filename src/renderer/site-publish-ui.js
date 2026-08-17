"use strict";

/* global escapeHtml */

window.SitePublishUi = {
  create(env) {
    const PHASE_LABELS = {
      starting: "正在启动",
      testing: "正在运行测试",
      building: "正在构建应用",
      installer: "正在生成安装包",
      packaging: "正在整理发布文件",
      uploading: "正在上传",
      deploying: "正在切换线上版本",
      verifying: "正在验证公网发布",
      cancelling: "正在停止",
      completed: "发布完成",
    };
    const OUTPUT_LIMIT = 256 * 1024;
    let activeJob = null;
    let modalJobId = null;
    let launching = false;
    let refreshSeq = 0;

    function gp() {
      return env.gp;
    }

    function modalElements() {
      return { overlay: env.ctx.els.appModalOverlay, modal: env.ctx.els.appModal };
    }

    function closeModal() {
      const { overlay, modal } = modalElements();
      overlay.classList.add("hidden");
      modal.classList.remove("gp-publish-modal");
      modalJobId = null;
    }

    function setModal(content) {
      const { overlay, modal } = modalElements();
      modal.classList.add("gp-publish-modal");
      modal.innerHTML = content;
      overlay.classList.remove("hidden");
      return { overlay, modal };
    }

    function matchingCurrent(job) {
      const currentCwd = gp().cwd || (gp().sitePublish && gp().sitePublish.cwd);
      return !!(job && job.cwd && currentCwd && job.cwd === currentCwd);
    }

    function runningJob() {
      if (activeJob && activeJob.state === "running") return activeJob;
      const status = gp().sitePublish;
      return status && status.active && status.active.state === "running" ? status.active : null;
    }

    function buttonHtml() {
      const status = gp().sitePublish;
      if (!status || !status.eligible) return "";
      const job = runningJob();
      const running = matchingCurrent(job);
      const busy = launching || running;
      const label = launching ? "准备中" : running ? "发布中" : "发布";
      return (
        `<div class="gp-publish-actions">` +
        `<button class="btn gp-op gp-publish-btn${busy ? " running" : ""}" id="gp-site-publish" ` +
        `data-tip="${running ? "查看 PI Desktop 发布进度" : "一键构建并发布 PI Desktop"}">` +
        (busy
          ? `<span class="spinner"></span>`
          : `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 10.8V2.7M4.8 5.9L8 2.7l3.2 3.2M3 9.8v2.7c0 .55.45 1 1 1h8c.55 0 1-.45 1-1V9.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`) +
        `<span>${label}</span></button>` +
        `<button class="btn gp-publish-options" id="gp-site-publish-options" data-tip="发布设置" aria-label="发布设置" ${busy ? "disabled" : ""}>` +
        `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` +
        `</div>`
      );
    }

    async function refreshStatus() {
      const cwd = gp().cwd;
      const seq = ++refreshSeq;
      const response = await env.ctx.api.gitSitePublishStatus();
      if (seq !== refreshSeq || cwd !== gp().cwd) return null;
      gp().sitePublish = response && response.ok
        ? response
        : { eligible: false, reason: (response && response.error) || "发布状态读取失败" };
      if (response && response.ok && response.active) activeJob = response.active;
      env.renderHeader();
      return gp().sitePublish;
    }

    function dirtyCount() {
      const status = gp().status || {};
      return (status.staged || []).length + (status.unstaged || []).length + (status.untracked || []).length;
    }

    function formHtml(status) {
      const version = status.suggestedVersion || status.localVersion || "";
      const connections = (status.connections || []).filter((connection) => connection.hasCredential !== false);
      const configuration = status.configuration || {};
      const selected = connections.find((connection) => connection.id === configuration.connectionId) || connections[0] || null;
      const connectionOptions = connections.map((connection) => {
        const active = selected && connection.id === selected.id;
        const label = `${connection.name} · ${connection.username}@${connection.host}:${connection.port}`;
        return `<button type="button" tabindex="-1" class="pv-select-option${active ? " active" : ""}" ` +
          `data-publish-connection="${escapeHtml(connection.id)}" role="option" aria-selected="${active}">` +
          `<span data-tip="${escapeHtml(label)}">${escapeHtml(label)}</span>` +
          `<span class="pv-select-check"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.2l2.8 2.8 6.2-6.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span></button>`;
      }).join("");
      const selectedLabel = selected
        ? `${selected.name} · ${selected.username}@${selected.host}:${selected.port}`
        : "未找到可用的密钥 SSH 连接";
      const target = selected || status.target || {};
      const changes = dirtyCount();
      return (
        `<h3>发布 PI Desktop</h3>` +
        `<div class="gp-publish-version-row">` +
        `<span>线上 <b>${status.publicVersion ? `v${escapeHtml(status.publicVersion)}` : "不可用"}</b></span>` +
        `<svg viewBox="0 0 16 16"><path d="M3 8h10M9.5 4.5L13 8l-3.5 3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>` +
        `<span>本次 <b>v${escapeHtml(version)}</b></span>` +
        `</div>` +
        (status.publicError ? `<div class="gp-publish-alert error">${escapeHtml(status.publicError)}</div>` : "") +
        (status.configError ? `<div class="gp-publish-alert error">${escapeHtml(status.configError)}</div>` : "") +
        (!status.configured ? `<div class="gp-publish-alert">直接发布前，请先保存发布网站和服务器配置。</div>` : "") +
        (changes ? `<div class="gp-publish-alert">将包含当前工作区的 ${changes} 项未提交改动</div>` : "") +
        `<div class="gp-publish-config-title">发布目标</div>` +
        `<label class="gp-publish-field"><span>网站地址</span><input id="gp-publish-base-url" type="text" inputmode="url" value="${escapeHtml(configuration.baseUrl || "")}" placeholder="https://download.example.com" spellcheck="false" autocomplete="off" /></label>` +
        `<div class="gp-publish-field"><span id="gp-publish-connection-label">发布服务器</span>` +
        `<div class="pv-select gp-publish-connection-select">` +
        `<button type="button" class="pv-select-trigger" id="gp-publish-connection" data-value="${escapeHtml(selected ? selected.id : "")}" ` +
        `aria-haspopup="listbox" aria-expanded="false" aria-controls="gp-publish-connection-menu" aria-labelledby="gp-publish-connection-label gp-publish-connection-value" ${selected ? "" : "disabled"}>` +
        `<span class="pv-select-value" id="gp-publish-connection-value" data-tip="${escapeHtml(selectedLabel)}">${escapeHtml(selectedLabel)}</span>` +
        `<span class="pv-select-caret"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span></button>` +
        `<div class="pv-select-menu hidden" id="gp-publish-connection-menu" role="listbox" aria-labelledby="gp-publish-connection-label">${connectionOptions}</div>` +
        `</div></div>` +
        `<div class="gp-publish-target mono" id="gp-publish-target">${target.host ? `${escapeHtml(target.username)}@${escapeHtml(target.host)}:${target.port}` : "请先在 SSH 管理中添加密钥连接"}</div>` +
        `<div class="gp-publish-config-title">版本信息</div>` +
        `<label class="gp-publish-field"><span>版本</span><input id="gp-publish-version" type="text" value="${escapeHtml(version)}" spellcheck="false" autocomplete="off" /></label>` +
        `<label class="gp-publish-field"><span>更新说明</span><textarea id="gp-publish-notes" rows="4" maxlength="4000" spellcheck="false">${escapeHtml(`PI Desktop v${version} 更新`)}</textarea></label>` +
        `<div class="gp-publish-inline-error hidden" id="gp-publish-form-error"></div>` +
        `<div class="modal-buttons"><button class="btn" id="gp-publish-cancel">取消</button>` +
        `<button class="btn" id="gp-publish-save-config" ${connections.length ? "" : "disabled"}>保存设置</button>` +
        `<button class="btn btn-send" id="gp-publish-start" ${status.configured && !status.publicError ? "" : "disabled"}>开始发布</button></div>`
      );
    }

    function showFormError(message) {
      const error = document.getElementById("gp-publish-form-error");
      if (!error) return;
      error.textContent = message;
      error.classList.remove("hidden");
    }

    function applyStartResponse(status, response) {
      const observed = activeJob && activeJob.id === response.job.id ? activeJob : response.job;
      activeJob = observed;
      gp().sitePublish = {
        ...status,
        active: observed.state === "running" ? observed : null,
        last: observed.state === "running" ? status.last : observed,
      };
      env.renderHeader();
      showProgress(observed);
    }

    async function quickStart() {
      const job = runningJob();
      if (job && matchingCurrent(job)) {
        showProgress(job);
        return;
      }
      if (launching) return;
      launching = true;
      env.renderHeader();
      try {
        const status = await refreshStatus();
        if (!status || !status.eligible || status.publicError || !status.configured) {
          launching = false;
          env.renderHeader();
          if (status && status.eligible) await open();
          else env.ctx.toast((status && status.reason) || "当前仓库不能发布", "warning", 4000);
          return;
        }
        const version = status.suggestedVersion || status.localVersion;
        const response = await env.ctx.api.gitSitePublishStart({
          version,
          notes: `PI Desktop v${version} 更新`,
        });
        launching = false;
        if (!response || !response.ok) {
          env.renderHeader();
          env.ctx.showErrorToast("PI Desktop 发布启动失败", (response && response.error) || "未知错误");
          return;
        }
        applyStartResponse(status, response);
      } catch (error) {
        launching = false;
        env.renderHeader();
        env.ctx.showErrorToast("PI Desktop 发布启动失败", String(error && error.message ? error.message : error));
      }
    }

    function showForm(status) {
      const { overlay, modal } = setModal(formHtml(status));
      modalJobId = null;
      const baseUrlInput = modal.querySelector("#gp-publish-base-url");
      const versionInput = modal.querySelector("#gp-publish-version");
      const notesInput = modal.querySelector("#gp-publish-notes");
      const connectionSelect = modal.querySelector("#gp-publish-connection");
      const connectionRoot = connectionSelect.closest(".pv-select");
      const connectionMenu = connectionRoot.querySelector(".pv-select-menu");
      const target = modal.querySelector("#gp-publish-target");
      const saveButton = modal.querySelector("#gp-publish-save-config");
      const startButton = modal.querySelector("#gp-publish-start");
      const close = () => closeModal();
      const closeConnectionMenu = (restoreFocus = false) => {
        if (connectionSelect.getAttribute("aria-expanded") !== "true") return;
        connectionSelect.setAttribute("aria-expanded", "false");
        connectionMenu.classList.add("hidden");
        if (restoreFocus) connectionSelect.focus();
      };
      const openConnectionMenu = (focusTarget = "selected") => {
        if (connectionSelect.disabled) return;
        connectionSelect.setAttribute("aria-expanded", "true");
        connectionMenu.classList.remove("hidden");
        const options = [...connectionMenu.querySelectorAll(".pv-select-option")];
        const option = focusTarget === "last"
          ? options.at(-1)
          : connectionMenu.querySelector(".pv-select-option.active") || options[0];
        if (option) option.focus();
      };
      const markConfigurationDirty = () => {
        startButton.disabled = true;
        PiTooltip.setText(startButton, "请先保存发布设置");
      };
      const selectConnection = (option) => {
        const connection = (status.connections || []).find((item) => item.id === option.dataset.publishConnection);
        if (!connection) return;
        const label = `${connection.name} · ${connection.username}@${connection.host}:${connection.port}`;
        connectionSelect.dataset.value = connection.id;
        const value = connectionSelect.querySelector(".pv-select-value");
        value.textContent = label;
        PiTooltip.setText(value, label);
        target.textContent = `${connection.username}@${connection.host}:${connection.port}`;
        connectionMenu.querySelectorAll(".pv-select-option").forEach((item) => {
          const active = item === option;
          item.classList.toggle("active", active);
          item.setAttribute("aria-selected", String(active));
        });
        markConfigurationDirty();
        closeConnectionMenu(true);
      };
      modal.querySelector("#gp-publish-cancel").addEventListener("click", close);
      overlay.onclick = (event) => { if (event.target === overlay) close(); };
      baseUrlInput.addEventListener("input", markConfigurationDirty);
      connectionSelect.addEventListener("click", () => {
        if (connectionSelect.getAttribute("aria-expanded") === "true") closeConnectionMenu();
        else openConnectionMenu();
      });
      connectionRoot.addEventListener("click", (event) => {
        const option = event.target.closest("[data-publish-connection]");
        if (option) selectConnection(option);
      });
      connectionRoot.addEventListener("keydown", (event) => {
        const option = event.target.closest("[data-publish-connection]");
        if (!option) {
          if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            if (connectionSelect.getAttribute("aria-expanded") === "true") closeConnectionMenu();
            else openConnectionMenu(event.key === "ArrowUp" ? "last" : "selected");
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            closeConnectionMenu(true);
          }
          return;
        }
        const options = [...connectionMenu.querySelectorAll(".pv-select-option")];
        const index = options.indexOf(option);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          options[(index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length].focus();
        } else if (event.key === "Home" || event.key === "End") {
          event.preventDefault();
          options[event.key === "Home" ? 0 : options.length - 1].focus();
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          selectConnection(option);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeConnectionMenu(true);
        } else if (event.key === "Tab") {
          closeConnectionMenu();
        }
      });
      modal.addEventListener("pointerdown", (event) => {
        if (!event.target.closest(".gp-publish-connection-select")) closeConnectionMenu();
      });
      saveButton.addEventListener("click", async () => {
        const baseUrl = baseUrlInput.value.trim();
        const connectionId = connectionSelect.dataset.value || "";
        if (!baseUrl) {
          showFormError("请填写发布网站地址");
          baseUrlInput.focus();
          return;
        }
        if (!connectionId) {
          showFormError("请选择发布服务器");
          connectionSelect.focus();
          return;
        }
        saveButton.disabled = true;
        saveButton.textContent = "正在保存…";
        const response = await env.ctx.api.gitSitePublishConfigure({ baseUrl, connectionId });
        if (!response || !response.ok) {
          saveButton.disabled = false;
          saveButton.textContent = "保存设置";
          showFormError((response && response.error) || "发布设置保存失败");
          return;
        }
        gp().sitePublish = response;
        env.renderHeader();
        env.ctx.toast("发布设置已保存", "success", 1800);
        showForm(response);
      });
      startButton.addEventListener("click", async () => {
        const version = versionInput.value.trim();
        const notes = notesInput.value.trim();
        if (!/^\d+\.\d+\.\d+$/.test(version)) {
          showFormError("版本号必须是 x.y.z 格式");
          versionInput.focus();
          return;
        }
        if (!notes) {
          showFormError("请填写更新说明");
          notesInput.focus();
          return;
        }
        startButton.disabled = true;
        startButton.textContent = "正在启动…";
        const response = await env.ctx.api.gitSitePublishStart({
          version,
          notes,
        });
        if (!response || !response.ok) {
          startButton.disabled = false;
          startButton.textContent = "开始发布";
          showFormError((response && response.error) || "发布任务启动失败");
          return;
        }
        applyStartResponse(status, response);
      });
      notesInput.select();
    }

    async function open() {
      const job = runningJob();
      if (job && matchingCurrent(job)) {
        showProgress(job);
        return;
      }
      const status = await refreshStatus();
      if (!status || !status.eligible) {
        env.ctx.toast((status && status.reason) || "当前仓库不能发布", "warning", 4000);
        return;
      }
      showForm(status);
    }

    function phaseLabel(job) {
      if (!job) return "准备中";
      if (job.state === "succeeded") return "发布完成";
      if (job.state === "failed") return "发布失败";
      if (job.state === "cancelled") return "已取消";
      return PHASE_LABELS[job.phase] || "正在发布";
    }

    function normalizedOutput(output) {
      return String(output || "").replace(/\r(?!\n)/g, "\n");
    }

    function progressHtml(job) {
      const running = job && job.state === "running";
      const stateClass = job ? job.state : "running";
      return (
        `<div class="gp-publish-progress-head"><div><h3>发布 PI Desktop v${escapeHtml(job.version || "")}</h3>` +
        `<div class="gp-publish-phase ${stateClass}" id="gp-publish-phase"><span class="${running ? "spinner" : "gp-publish-state-dot"}"></span>${escapeHtml(phaseLabel(job))}</div></div>` +
        `<span class="gp-publish-elapsed" id="gp-publish-elapsed"></span></div>` +
        (job.error ? `<div class="gp-publish-alert error">${escapeHtml(job.error)}</div>` : "") +
        `<pre class="gp-publish-log" id="gp-publish-log"></pre>` +
        `<div class="modal-buttons">` +
        (running ? `<button class="btn btn-stop" id="gp-publish-stop">停止</button><button class="btn btn-send" id="gp-publish-background">后台运行</button>`
          : `<button class="btn" id="gp-publish-copy">复制日志</button><button class="btn btn-send" id="gp-publish-done">关闭</button>`) +
        `</div>`
      );
    }

    function updateElapsed(job) {
      const element = document.getElementById("gp-publish-elapsed");
      if (!element || modalJobId !== job.id) return;
      const end = job.finishedAt || Date.now();
      const seconds = Math.max(0, Math.floor((end - job.startedAt) / 1000));
      element.textContent = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    }

    function showProgress(job) {
      if (!job) return;
      activeJob = job;
      modalJobId = job.id;
      const { overlay, modal } = setModal(progressHtml(job));
      const log = modal.querySelector("#gp-publish-log");
      log.textContent = normalizedOutput(job.output);
      log.scrollTop = log.scrollHeight;
      updateElapsed(job);
      if (job.state === "running") {
        modal.querySelector("#gp-publish-background").addEventListener("click", closeModal);
        modal.querySelector("#gp-publish-stop").addEventListener("click", async () => {
          const confirmed = await env.ctx.confirmDialog({
            title: "停止发布？",
            message: "当前构建或上传进程将被终止；服务端切换阶段会自动回滚。",
            okText: "停止",
            danger: true,
          });
          if (!confirmed) {
            showProgress(activeJob);
            return;
          }
          const response = await env.ctx.api.gitSitePublishCancel(job.id);
          if (!response || !response.ok) env.ctx.showErrorToast("停止发布失败", (response && response.error) || "未知错误");
          if (response && response.job) {
            activeJob = response.job;
            showProgress(activeJob);
          }
        });
        overlay.onclick = (event) => { if (event.target === overlay) closeModal(); };
      } else {
        modal.querySelector("#gp-publish-copy").addEventListener("click", () => {
          navigator.clipboard.writeText(job.output || "");
          env.ctx.toast("发布日志已复制", "info", 1600);
        });
        modal.querySelector("#gp-publish-done").addEventListener("click", closeModal);
        overlay.onclick = (event) => { if (event.target === overlay) closeModal(); };
      }
    }

    function appendProgressOutput(event) {
      if (!activeJob || activeJob.id !== event.id) {
        activeJob = {
          id: event.id,
          cwd: event.cwd,
          state: "running",
          phase: event.phase,
          output: "",
          startedAt: Date.now(),
          version: "",
        };
      }
      activeJob.output = (String(activeJob.output || "") + String(event.chunk || "")).slice(-OUTPUT_LIMIT);
      activeJob.phase = event.phase || activeJob.phase;
      if (modalJobId !== event.id) return;
      const log = document.getElementById("gp-publish-log");
      const phase = document.getElementById("gp-publish-phase");
      if (log) {
        const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
        log.textContent = normalizedOutput(activeJob.output);
        if (nearBottom) log.scrollTop = log.scrollHeight;
      }
      if (phase) phase.lastChild.textContent = phaseLabel(activeJob);
      updateElapsed(activeJob);
    }

    function onEvent(event) {
      if (!event || typeof event !== "object") return;
      if (event.type === "started" && event.job) {
        launching = false;
        activeJob = event.job;
        if (matchingCurrent(event.job)) {
          gp().sitePublish = { ...(gp().sitePublish || {}), eligible: true, active: event.job };
          env.renderHeader();
        }
        return;
      }
      if (event.type === "output") {
        appendProgressOutput(event);
        return;
      }
      if (event.type === "cancelling" && event.job) {
        activeJob = event.job;
        if (modalJobId === event.job.id) showProgress(event.job);
        env.renderHeader();
        return;
      }
      if (event.type === "finished" && event.job) {
        activeJob = event.job;
        if (matchingCurrent(event.job)) {
          gp().sitePublish = { ...(gp().sitePublish || {}), active: null, last: event.job };
          env.renderHeader();
          env.refreshAll();
        }
        if (modalJobId === event.job.id) showProgress(event.job);
        if (event.job.state === "succeeded") env.ctx.toast(`PI Desktop v${event.job.version} 发布完成`, "success", 7000);
        else if (event.job.state === "failed") env.ctx.showErrorToast("PI Desktop 发布失败", event.job.output || event.job.error);
      }
    }

    return { buttonHtml, onEvent, open, quickStart, refreshStatus, showProgress };
  },
};
