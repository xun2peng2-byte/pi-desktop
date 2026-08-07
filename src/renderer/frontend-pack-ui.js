"use strict";

/* global escapeHtml */

window.FrontendPackUi = {
  create(env) {
    const PHASE_LABELS = {
      building: "正在构建前端",
      packaging: "正在压缩 dist",
      cancelling: "正在停止",
      completed: "打包完成",
    };
    const OUTPUT_LIMIT = 256 * 1024;
    let activeJob = null;
    let modalJobId = null;
    let launchingCwd = null;
    let refreshSeq = 0;
    let elapsedTimer = null;

    function gp() {
      return env.gp;
    }

    function currentProjectCwd() {
      const status = gp().frontendPack;
      return (status && status.cwd) || gp().cwd;
    }

    function matchingCurrent(job) {
      return !!(job && job.cwd && currentProjectCwd() && job.cwd === currentProjectCwd());
    }

    function runningJob() {
      const status = gp().frontendPack;
      if (activeJob && activeJob.state === "running") return activeJob;
      return status && status.active && status.active.state === "running" ? status.active : null;
    }

    function stopElapsedTimer() {
      if (elapsedTimer) clearInterval(elapsedTimer);
      elapsedTimer = null;
    }

    function closeModal() {
      stopElapsedTimer();
      env.ctx.els.appModalOverlay.classList.add("hidden");
      env.ctx.els.appModal.classList.remove("gp-publish-modal", "gp-frontend-pack-modal");
      modalJobId = null;
    }

    function setModal(content) {
      const modal = env.ctx.els.appModal;
      modal.classList.add("gp-publish-modal", "gp-frontend-pack-modal");
      modal.innerHTML = content;
      env.ctx.els.appModalOverlay.classList.remove("hidden");
      return { overlay: env.ctx.els.appModalOverlay, modal };
    }

    function buttonHtml() {
      const status = gp().frontendPack;
      if (!status || !status.eligible) return "";
      const job = runningJob();
      const running = matchingCurrent(job);
      const launching = launchingCwd === currentProjectCwd();
      const busyElsewhere = !!(job && !running);
      const busy = launching || running;
      const label = launching ? "准备中" : running ? "打包中" : "打包";
      const title = busyElsewhere
        ? `${job.projectName || "另一个项目"}正在打包`
        : running
          ? "查看前端打包进度"
          : "执行 npm run build，并覆盖项目根目录 dist.zip";
      return (
        `<button class="btn gp-op gp-frontend-pack-btn${busy ? " running" : ""}" id="gp-frontend-pack" ` +
        `title="${escapeHtml(title)}" ${busyElsewhere ? "disabled" : ""}>` +
        (busy
          ? `<span class="spinner"></span>`
          : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7.5 4.27 9 5.15M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/></svg>`) +
        `<span>${label}</span></button>`
      );
    }

    async function refreshStatus() {
      const cwd = gp().cwd;
      const seq = ++refreshSeq;
      const response = await env.ctx.api.gitFrontendPackStatus();
      if (seq !== refreshSeq || cwd !== gp().cwd) return null;
      gp().frontendPack = response && response.ok
        ? response
        : { eligible: false, reason: (response && response.error) || "前端打包状态读取失败" };
      if (response && response.ok && response.active) activeJob = response.active;
      env.renderHeader();
      return gp().frontendPack;
    }

    async function quickStart() {
      const existing = runningJob();
      if (existing && matchingCurrent(existing)) {
        showProgress(existing);
        return;
      }
      if (launchingCwd) return;
      const cwd = gp().cwd;
      launchingCwd = currentProjectCwd() || cwd;
      env.renderHeader();
      try {
        const status = await refreshStatus();
        if (!status || !status.eligible) {
          env.ctx.toast((status && status.reason) || "当前项目不能执行前端打包", "warning", 4000);
          return;
        }
        if (status.active && !matchingCurrent(status.active)) {
          env.ctx.toast(`${status.active.projectName || "另一个项目"}正在打包`, "warning", 3500);
          return;
        }
        const response = await env.ctx.api.gitFrontendPackStart();
        if (!response || !response.ok) {
          env.ctx.showErrorToast("前端打包启动失败", (response && response.error) || "未知错误");
          return;
        }
        const observed = activeJob && activeJob.id === response.job.id ? activeJob : response.job;
        activeJob = observed;
        gp().frontendPack = { ...status, active: observed };
        if (cwd === gp().cwd) showProgress(observed);
      } catch (error) {
        env.ctx.showErrorToast("前端打包启动失败", String(error && error.message ? error.message : error));
      } finally {
        launchingCwd = null;
        env.renderHeader();
      }
    }

    function phaseLabel(job) {
      if (!job) return "准备中";
      if (job.state === "succeeded") return "打包完成";
      if (job.state === "failed") return "打包失败";
      if (job.state === "cancelled") return "已取消";
      return PHASE_LABELS[job.phase] || "正在打包";
    }

    function normalizedOutput(output) {
      return String(output || "").replace(/\r(?!\n)/g, "\n");
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes)) return "";
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
      return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
    }

    function progressHtml(job) {
      const running = job && job.state === "running";
      const stateClass = job ? job.state : "running";
      return (
        `<div class="gp-publish-progress-head"><div><h3>打包 ${escapeHtml(job.projectName || "前端项目")}</h3>` +
        `<div class="gp-publish-phase ${stateClass}" id="gp-frontend-pack-phase"><span class="${running ? "spinner" : "gp-publish-state-dot"}"></span>${escapeHtml(phaseLabel(job))}</div></div>` +
        `<span class="gp-publish-elapsed" id="gp-frontend-pack-elapsed"></span></div>` +
        (job.error ? `<div class="gp-publish-alert error">${escapeHtml(job.error)}</div>` : "") +
        (job.state === "succeeded" && job.artifact
          ? `<div class="gp-frontend-pack-artifact"><span class="mono">dist.zip</span><span>${escapeHtml(formatBytes(job.bytes))}</span></div>`
          : "") +
        `<pre class="gp-publish-log" id="gp-frontend-pack-log"></pre>` +
        `<div class="modal-buttons">` +
        (running
          ? `<button class="btn btn-stop" id="gp-frontend-pack-stop">停止</button><button class="btn btn-send" id="gp-frontend-pack-background">后台运行</button>`
          : `<button class="btn" id="gp-frontend-pack-copy">复制日志</button><button class="btn btn-send" id="gp-frontend-pack-done">关闭</button>`) +
        `</div>`
      );
    }

    function updateElapsed(job) {
      const element = document.getElementById("gp-frontend-pack-elapsed");
      if (!element || modalJobId !== job.id) return;
      const end = job.finishedAt || Date.now();
      const seconds = Math.max(0, Math.floor((end - job.startedAt) / 1000));
      element.textContent = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    }

    function showProgress(job) {
      if (!job) return;
      stopElapsedTimer();
      activeJob = job;
      modalJobId = job.id;
      const { overlay, modal } = setModal(progressHtml(job));
      const log = modal.querySelector("#gp-frontend-pack-log");
      log.textContent = normalizedOutput(job.output);
      log.scrollTop = log.scrollHeight;
      updateElapsed(job);
      if (job.state === "running") {
        elapsedTimer = setInterval(() => updateElapsed(activeJob), 1000);
        modal.querySelector("#gp-frontend-pack-background").addEventListener("click", closeModal);
        modal.querySelector("#gp-frontend-pack-stop").addEventListener("click", async () => {
          const confirmed = await env.ctx.confirmDialog({
            title: "停止打包？",
            message: "当前前端构建或压缩进程将被终止，已有 dist.zip 会保留。",
            okText: "停止",
            danger: true,
          });
          if (!confirmed) return showProgress(activeJob);
          const response = await env.ctx.api.gitFrontendPackCancel(job.id);
          if (!response || !response.ok) env.ctx.showErrorToast("停止打包失败", (response && response.error) || "未知错误");
          if (response && response.job) showProgress(response.job);
        });
      } else {
        modal.querySelector("#gp-frontend-pack-copy").addEventListener("click", () => {
          navigator.clipboard.writeText(job.output || "");
          env.ctx.toast("打包日志已复制", "info", 1600);
        });
        modal.querySelector("#gp-frontend-pack-done").addEventListener("click", closeModal);
      }
      overlay.onclick = (event) => { if (event.target === overlay) closeModal(); };
    }

    function appendProgressOutput(event) {
      if (!activeJob || activeJob.id !== event.id) {
        activeJob = {
          id: event.id,
          cwd: event.cwd,
          projectName: "前端项目",
          state: "running",
          phase: event.phase,
          output: "",
          startedAt: Date.now(),
        };
      }
      activeJob.output = (String(activeJob.output || "") + String(event.chunk || "")).slice(-OUTPUT_LIMIT);
      activeJob.phase = event.phase || activeJob.phase;
      if (modalJobId !== event.id) return;
      const log = document.getElementById("gp-frontend-pack-log");
      const phase = document.getElementById("gp-frontend-pack-phase");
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
        activeJob = event.job;
        if (matchingCurrent(event.job)) {
          gp().frontendPack = { ...(gp().frontendPack || {}), eligible: true, active: event.job };
          env.renderHeader();
        }
        return;
      }
      if (event.type === "output") return appendProgressOutput(event);
      if (event.type === "cancelling" && event.job) {
        activeJob = event.job;
        if (modalJobId === event.job.id) showProgress(event.job);
        env.renderHeader();
        return;
      }
      if (event.type === "finished" && event.job) {
        activeJob = event.job;
        if (matchingCurrent(event.job)) {
          gp().frontendPack = { ...(gp().frontendPack || {}), active: null, last: event.job };
          env.renderHeader();
          env.refreshAll();
        }
        if (modalJobId === event.job.id) showProgress(event.job);
        if (event.job.state === "succeeded") env.ctx.toast("前端打包完成，dist.zip 已覆盖", "success", 6000);
        else if (event.job.state === "failed") {
          env.ctx.showErrorToast("前端打包失败", [event.job.error, event.job.output].filter(Boolean).join("\n\n"));
        }
      }
    }

    return { buttonHtml, onEvent, quickStart, refreshStatus, showProgress };
  },
};
