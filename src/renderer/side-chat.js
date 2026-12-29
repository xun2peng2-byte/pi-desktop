"use strict";

// 标签和交互状态只在本窗口保留。离开会话时释放界面，后台答案按请求 ID 写回原标签。
window.SideChat = (() => {
  const panel = $("side-chat");
  const toggle = $("btn-side-chat");
  const input = $("side-input");
  const tabs = panel.querySelector(".side-tabs");
  const log = panel.querySelector(".side-log");
  const empty = panel.querySelector(".side-empty");
  const quote = panel.querySelector(".side-quote");
  const handle = panel.querySelector(".side-resizer");
  const button = (name) => panel.querySelector(`[data-side="${name}"]`);
  const groups = new Map();
  const pending = new Map();
  const tabElements = new WeakMap();
  let group = null;
  let shown = null;
  let width = 0;
  let expanded = false;
  let frame = 0;
  const icon = toggle.querySelector("svg").outerHTML;
  const closeIcon = button("remove").innerHTML;

  // The tools-free side chat is a separate Pi process. It must never try to
  // treat an official runtime's identifier as a Pi API provider.
  function sideModel() {
    const model = state.session?.model;
    if (!model) return null;
    if (model.provider === "codex-app-server" && !state.kernels?.codex?.sameAccount) return null;
    const provider = model.provider === "codex-app-server" ? "pi-chatgpt"
      : model.provider === "antigravity-acp" ? "google-ai-ultra" : model.provider;
    if (provider !== model.provider && !state.models.some(m => m.provider === provider && m.id === model.id)) return null;
    return provider + "/" + model.id;
  }

  function sync() {
    const next = groups.get(composerDraftKey()) || null;
    if (group !== next) {
      group = next;
      expanded = false;
      display();
    }
    const level = supportsThinking() ? LEVEL_LABELS[currentThinkingLevel()] : "";
    panel.querySelector(".side-model").textContent = !sideModel() ? "需连接对应的 Pi 模型"
      : ["Pi", currentModelLabel() || "默认模型", level].filter(Boolean).join(" · ");
  }

  function adopt(previousKey) {
    const next = composerDraftKey();
    if (!previousKey || previousKey === next || !groups.has(previousKey) || groups.has(next)) return;
    groups.set(next, groups.get(previousKey));
    groups.delete(previousKey);
  }

  function open(selection = "", draft = "", create = false, submit = false) {
    sync();
    if (!group) {
      group = { tabs: [], active: null, open: false };
      groups.set(composerDraftKey(), group);
    }
    let tab = group.active;
    if (!tab || create || ((selection || draft) && (tab.turns.length || tab.selection || tab.draft))) {
      tab = { selection: "", draft: "", turns: [], request: null };
      group.tabs.push(tab);
      group.active = tab;
    }
    if (selection) tab.selection = selection;
    if (draft) {
      tab.draft = draft;
      if (shown === tab) input.value = draft;
    }
    group.open = true;
    display();
    input.focus();
    if (submit && draft) void send(tab, draft, true);
  }

  function collapse() {
    if (!group?.open) return;
    group.open = false;
    expanded = false;
    display();
  }

  function closeTab(tab) {
    const index = group.tabs.indexOf(tab);
    if (tab.request) stop(tab);
    group.tabs.splice(index, 1);
    if (!group.tabs.length) {
      groups.delete(composerDraftKey());
      collapse();
      group = null;
      toggle.focus();
      return;
    }
    if (group.active === tab) group.active = group.tabs[Math.min(index, group.tabs.length - 1)];
    display();
    input.focus();
  }

  function renderTabs() {
    let cursor = tabs.firstElementChild;
    for (const tab of group.tabs) {
      let item = tabElements.get(tab);
      if (!item) {
        item = document.createElement("div");
        item.className = "side-tab";
        item.innerHTML = `<button type="button" class="side-tab-title">${icon}<span></span></button>` +
          `<button type="button" class="side-icon" aria-label="关闭此侧边聊天" data-tip="关闭并清除此侧边聊天">${closeIcon}</button>`;
        item.firstElementChild.onclick = () => {
          group.active = tab;
          display();
          input.focus();
        };
        item.lastElementChild.onclick = () => closeTab(tab);
        tabElements.set(tab, item);
      }
      const title = item.firstElementChild;
      const label = title.querySelector("span");
      const text = tab.turns[0]?.question || "侧边聊天";
      if (label.textContent !== text) label.textContent = text;
      title.setAttribute("aria-pressed", String(tab === group.active));
      item.classList.toggle("busy", !!tab.request);
      if (cursor === item) cursor = cursor.nextElementSibling;
      else tabs.insertBefore(item, cursor);
    }
    while (cursor) {
      const next = cursor.nextElementSibling;
      cursor.remove();
      cursor = next;
    }
    tabs.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function unmount() {
    if (!shown) return;
    shown.scroll = atBottom() ? null : log.scrollTop;
    for (const turn of shown.turns) {
      GenUI.disposePart(turn.rec);
      turn.rec = null;
    }
    log.replaceChildren();
    shown = null;
  }

  function display() {
    const next = group?.open ? group.active : null;
    if (shown !== next) unmount();
    panel.hidden = !next;
    toggle.setAttribute("aria-expanded", String(!!next));
    els.sessionWorkspace.classList.toggle("has-side-chat", !!next);
    if (!next) {
      input.value = "";
      quote.querySelector("span").textContent = "";
      tabs.replaceChildren();
      return;
    }
    if (state.inspectorOpen) setSessionInspectorOpen(false, false);
    window.ArtifactDock?.close();
    layout();
    renderTabs();
    if (!shown) {
      shown = next;
      input.value = shown.draft;
      button("quote").setAttribute("aria-expanded", "false");
      log.hidden = !shown.turns.length;
      for (const turn of shown.turns) mountTurn(turn);
      log.scrollTop = shown.scroll ?? log.scrollHeight;
    }
    quote.hidden = !shown.selection || !!shown.turns.length;
    quote.querySelector("span").textContent = shown.selection;
    updateComposer();
  }

  function updateComposer() {
    if (!shown) return;
    const busy = !!shown.request;
    log.hidden = !shown.turns.length;
    empty.hidden = !log.hidden;
    button("send").classList.toggle("busy", busy);
    button("send").disabled = !busy && !input.value.trim();
    const action = busy ? "停止侧边回答" : "发送侧边提问";
    button("send").setAttribute("aria-label", action);
    PiTooltip.setText(button("send"), action);
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  }

  function mountTurn(turn) {
    const article = document.createElement("article");
    article.innerHTML = '<div class="side-question"><blockquote></blockquote><div></div></div>' +
      '<div class="assistant-body"><div class="md"></div></div><div class="side-status" role="status"></div>' +
      '<div class="assistant-actions"></div>';
    const ref = article.querySelector("blockquote");
    ref.hidden = !!log.childElementCount || !shown.selection;
    if (!ref.hidden) ref.textContent = shown.selection;
    article.querySelector(".side-question div").textContent = turn.question;
    turn.rec = { el: article.querySelector(".md"), article };
    log.appendChild(article);
    renderTurn(turn);
  }

  const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 48;

  function renderTurn(turn) {
    if (!turn.rec) return;
    const { article, el } = turn.rec;
    const streaming = !!turn.busy;
    const text = streaming ? PiThinkingFilter.stripThinking(turn.answer) : turn.answer;
    const status = article.querySelector(".side-status");
    const message = turn.error || (streaming && !text ? "正在思考…" : "");
    if (status.textContent !== message) status.textContent = message;
    status.classList.toggle("error", !!turn.error && !turn.stopped);
    article.classList.toggle("is-streaming", streaming);
    const decorate = (node) => {
      node.querySelectorAll("[data-run-code]").forEach((btn) => btn.remove());
      decorateMarkdown(node, streaming);
    };
    if (!GenUI.renderPart(turn.rec, text, { streaming, message: turn, local: turn.local, decorate })) {
      Markdown.renderInto(el, text, { streaming, decorate });
    }
    const actions = article.querySelector(".assistant-actions");
    if (streaming || actions.childElementCount) return;
    if (text) {
      actions.innerHTML = `<button type="button" aria-label="复制回答" data-tip="复制回答">${ASSISTANT_COPY_ICON}</button>` +
        '<button type="button" aria-label="添加到主对话" data-tip="添加到主对话"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 5l-5 5 5 5M3 10h9q5 0 5 6"/></svg></button>';
      actions.firstElementChild.onclick = () => copyText(text);
      actions.lastElementChild.onclick = () => {
        if (panel.classList.contains("overlay")) collapse();
        ChatComposer.addQuote(GenuiSegments.plainText(text));
      };
    }
    if (turn.error) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "重试";
      retry.className = "side-retry";
      retry.onclick = () => send(shown, turn.question);
      actions.appendChild(retry);
    }
  }

  api.onSideChatDelta(({ id, delta }) => {
    const turn = pending.get(id);
    if (!turn) return;
    turn.answer += delta;
    if (frame || !turn.rec) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const bottom = atBottom();
      for (const running of pending.values()) if (running.rec) renderTurn(running);
      if (bottom) log.scrollTop = log.scrollHeight;
    });
  });

  function stop(tab) {
    if (!tab?.request) return;
    const id = tab.request;
    const turn = pending.get(id);
    api.sideChatStop(id).catch((error) => toast(errorText(error), "error"));
    finish(tab, id, turn, { cancelled: true });
  }

  function finish(tab, id, turn, result) {
    if (tab.request !== id) return;
    pending.delete(id);
    tab.request = null;
    turn.busy = false;
    turn.answer = result.ok ? result.text : PiThinkingFilter.stripThinking(turn.answer);
    turn.stopped = result.cancelled;
    if (!result.ok) turn.error = result.cancelled ? "已停止" : result.error || "发送失败";
    if (group?.open && group.tabs.includes(tab)) renderTabs();
    if (tab !== shown) return;
    const bottom = atBottom();
    renderTurn(turn);
    updateComposer();
    if (bottom) log.scrollTop = log.scrollHeight;
  }

  async function send(tab, question, fromInput = false) {
    if (!tab || shown !== tab || !question.trim()) return;
    if (tab.request) return toast("请等侧边回答完成后再提问", "info");
    const model = sideModel();
    if (!model) return toast("侧边聊天使用无工具的 Pi 会话，请先连接对应的 Pi 订阅模型。", "info");
    const id = crypto.randomUUID();
    const previous = tab.turns.filter((item) => !item.error).slice(-12);
    const history = previous.map((item) => ({ question: item.question, answer: item.answer.slice(0, 48000) }));
    const controls = previous.map((item) => item.local.values).filter((values) => Object.keys(values).length).slice(-3);
    const turn = {
      question: question.trim(), answer: "", busy: true, timestamp: Date.now(),
      local: { values: {}, send: (text) => send(tab, text) },
    };
    tab.turns.push(turn);
    tab.request = id;
    pending.set(id, turn);
    if (fromInput) {
      tab.draft = input.value = "";
      input.focus();
    }
    quote.hidden = true;
    renderTabs();
    updateComposer();
    mountTurn(turn);
    log.scrollTop = log.scrollHeight;
    try {
      const result = await api.sideChatAsk({
        id, model, thinking: state.session?.thinkingLevel,
        selection: tab.selection, history, controls: controls.length ? JSON.stringify(controls) : "",
        question: turn.question,
      });
      finish(tab, id, turn, result);
    } catch (error) {
      finish(tab, id, turn, { error: errorText(error) });
    }
  }

  function layout() {
    const available = els.sessionWorkspace.clientWidth;
    const narrow = available < 760;
    const overlay = narrow || expanded;
    const size = Math.round(Math.min(available - 376, Math.max(344, width || available * 0.54)));
    panel.style.width = overlay ? "100%" : `${size}px`;
    panel.classList.toggle("overlay", overlay);
    handle.hidden = overlay;
    if (!overlay) {
      handle.setAttribute("aria-valuemin", "344");
      handle.setAttribute("aria-valuemax", String(available - 376));
      handle.setAttribute("aria-valuenow", String(size));
    }
    button("expand").hidden = narrow;
    button("expand").setAttribute("aria-pressed", String(expanded));
    const label = expanded ? "还原侧边聊天" : "展开侧边聊天";
    button("expand").setAttribute("aria-label", label);
    PiTooltip.setText(button("expand"), label);
  }

  new ResizeObserver(() => { if (shown) layout(); }).observe(els.sessionWorkspace);
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    const right = panel.getBoundingClientRect().right;
    const resize = frameResizeHandler((move) => {
      width = right - move.clientX;
      layout();
    });
    handle.onpointermove = resize;
    handle.onlostpointercapture = () => { resize.flush(); handle.onpointermove = null; };
  });
  handle.ondblclick = () => { width = 0; layout(); };
  PiResizer.bind(handle, {
    axis: "x", label: "调整侧边聊天宽度", value: () => panel.offsetWidth,
    onStep: (delta) => { width = panel.offsetWidth - delta; layout(); },
    onReset: handle.ondblclick,
  });

  toggle.onclick = () => shown ? collapse() : open();
  button("new").onclick = () => open("", "", true);
  button("collapse").onclick = () => { collapse(); toggle.focus(); };
  button("expand").onclick = () => { expanded = !expanded; layout(); };
  button("quote").onclick = () => {
    const btn = button("quote");
    btn.setAttribute("aria-expanded", String(btn.getAttribute("aria-expanded") !== "true"));
  };
  button("remove").onclick = () => {
    shown.selection = "";
    quote.hidden = true;
    input.focus();
  };
  button("send").onclick = () => {
    if (shown.request) stop(shown);
    else send(shown, input.value, true);
  };
  input.addEventListener("input", () => {
    shown.draft = input.value;
    updateComposer();
  });
  input.addEventListener("keydown", (event) => {
    if (isImeKey(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!shown.request) send(shown, input.value, true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (shown.request) stop(shown);
      else button("collapse").click();
    }
  });
  return { open, collapse, sync, adopt, sideModel };
})();
