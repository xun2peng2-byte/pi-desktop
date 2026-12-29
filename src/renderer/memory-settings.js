"use strict";

const MemorySettings = (() => {
  let panel;
  let context;
  let data;
  let editing = null;
  let busy = false;
  let generation = 0;
  const field = (id) => panel.querySelector(`#memory-${id}`);

  async function request(payload) {
    const result = await api.memoryRequest({ ...payload, ...context });
    if (!result?.ok) throw new Error(result?.error || "记忆操作失败");
    return result;
  }

  function showError(error) {
    field("error").hidden = false;
    field("error").textContent = error.message || String(error);
  }

  function renderItems(items, search = false) {
    const target = field("list");
    target.replaceChildren();
    function create(tag, text, css) {
      const element = document.createElement(tag);
      if (text != null) element.textContent = text;
      if (css) element.className = css;
      return element;
    }
    if (!items.length) {
      target.append(create("p", search ? "没有相关记忆" : "暂无记忆。可手动添加偏好或项目决策。", "general-settings-note"));
      return;
    }
    let offset = 0;
    const more = create("button", "加载更多", "btn");
    more.type = "button";
    const append = () => {
      more.remove();
      const fragment = document.createDocumentFragment();
      const end = Math.min(items.length, offset + 50);
      while (offset < end) {
        const item = items[offset++];
        const card = create("article", null, "memory-item");
        const heading = create("div", null, "memory-item-head");
        const source = item.source === "history" ? "会话摘要" : item.source === "user" ? "手动" : "模型";
        heading.append(create("strong", item.title), create("span", (item.scope === "global" ? "全局" : "当前项目") + " · " + source));
        card.append(heading, create("p", item.text));
        if (item.id) {
          const actions = create("div", null, "memory-item-actions");
          for (const [name, title] of [["memoryEdit", "编辑"], ["memoryDelete", "删除"]]) {
            const action = create("button", title, "btn");
            action.type = "button";
            action.dataset[name] = item.id;
            action.setAttribute("aria-label", title + " " + item.title);
            actions.append(action);
          }
          card.append(actions);
        }
        fragment.append(card);
      }
      if (offset < items.length) fragment.append(more);
      target.append(fragment);
    };
    more.onclick = append;
    append();
  }

  async function refresh() {
    const current = ++generation;
    try {
      const result = await request({ action: "list" });
      if (current !== generation || busy) return;
      data = result;
      field("enabled").checked = data.enabled;
      field("history").checked = data.history;
      field("vectors").checked = data.vectors;
      field("automatic").checked = data.autoSave;
      field("automatic").disabled = !data.enabled;
      field("paused").checked = data.paused;
      field("paused").disabled = !context.sessionFile;
      field("status").textContent = !data.enabled ? "已关闭：不会读取或保存记忆。已有条目保留。" : data.paused ? "当前会话已暂停：不读取、不保存记忆。" : "已启用，三个内核都会按当前问题检索相关记忆。";
      field("storage").textContent = `本地文件：${data.file}`;
      const query = field("query").value.trim();
      field("clear").disabled = !data.items.length || !!query;
      if (query && data.active) {
        const matches = await request({ action: "search", query });
        if (current !== generation || busy) return;
        field("status").textContent = "预览模型会收到的相关条目，最多 8 条。会话摘要仅供查看。";
        renderItems(matches.items, true);
      } else {
        const rows = query ? data.items.filter(item => (item.title + " " + item.text).toLowerCase().includes(query.toLowerCase())) : data.items;
        renderItems(rows, !!query);
      }
    } catch (error) { if (current === generation) showError(error); }
  }

  async function operate(action) {
    if (busy) return;
    busy = true;
    const controls = [...panel.querySelectorAll("button, input, textarea")].filter((control) => !control.disabled);
    controls.forEach((control) => { control.disabled = true; });
    field("error").hidden = true;
    field("status").textContent = "正在保存…";
    try { await action(); }
    catch (error) { showError(error); }
    finally {
      busy = false;
      controls.forEach((control) => { control.disabled = false; });
      await refresh();
    }
  }

  function dirty() {
    if (!editing) return false;
    return field("title").value !== (editing.title || "") || field("text").value !== (editing.text || "") || field("scope").value !== (editing.scope || (data.project ? "project" : "global"));
  }

  async function canLeave() {
    if (busy) return false;
    if (dirty() && !await confirmDialog({ title: "未保存的记忆", message: "放弃正在编辑的记忆？", okText: "放弃修改", danger: true })) return false;
    editing = null;
    if (panel) field("form").hidden = true;
    return true;
  }

  async function edit(item) {
    if (!await canLeave()) return;
    editing = item || {};
    field("form").hidden = false;
    field("title").value = item?.title || "";
    field("text").value = item?.text || "";
    field("scope-control").innerHTML = UiSelect.markup({ inputId: "memory-scope", ariaLabel: "记忆范围", value: item?.scope || (data.project ? "project" : "global"), disabled: !!item,
      options: [{ value: "global", label: "全局偏好（所有项目）" }, ...(data.project ? [{ value: "project", label: "当前项目（不用于其他项目）" }] : [])] });
    field("title").focus();
  }

  async function open(target) {
    const next = { cwd: state.cwd || "", sessionFile: state.activeFile || "" };
    if (panel === target && context.cwd === next.cwd && context.sessionFile === next.sessionFile) { await refresh(); return; }
    if (panel && !await canLeave()) return;
    panel = target; context = next; editing = null; data = null;
    panel.innerHTML =
      '<div class="general-settings-rows"><div class="general-settings-row"><div><label for="memory-enabled">跨会话记忆</label><p>让新会话记住你的偏好和项目事实，默认关闭。Pi、Codex、Antigravity 将按当前问题检索，相关内容会随请求发给所选模型。</p></div><div class="general-settings-control"><input id="memory-enabled" type="checkbox"></div></div>' +
      '<div class="general-settings-row"><div><label for="memory-automatic">自动记住稳定信息</label><p>由当前对话中的模型通过 memory 工具保存，无额外后台模型请求。关闭后仅在你明确要求记住时保存。</p></div><div class="general-settings-control"><input id="memory-automatic" type="checkbox"></div></div>' +
      '<div class="general-settings-row"><div><label for="memory-history">检索项目历史摘要</label><p>仅从同项目最近 32 个会话中取摘要或最后回复片段，排除已暂停会话。历史引用可能包含旧信息。</p></div><input id="memory-history" type="checkbox"></div>' +
      '<div class="general-settings-row"><div><label for="memory-vectors">补充词向量召回</label><p>在本地全文检索基础上按稀疏词向量余弦相似度排序。</p></div><input id="memory-vectors" type="checkbox"></div>' +
      '<div class="general-settings-row"><div><label for="memory-paused">此会话不使用记忆</label><p>停止读取和保存；聊天记录仍会保留，不是无痕模式。已有对话或模型响应中的内容无法撤回。</p></div><div class="general-settings-control"><input id="memory-paused" type="checkbox"></div></div></div>' +
      '<p class="general-settings-note">条目只保存在本机，但启用后会作为上下文发送给你选择的模型供应商。请勿保存密码、令牌或敏感个人信息。项目记忆仅在相同工作目录使用；删除聊天不会删除记忆。</p>' +
      '<p id="memory-status" class="general-settings-status" role="status"></p><p id="memory-error" class="general-settings-error" role="alert" hidden></p>' +
      '<div class="memory-toolbar"><input type="search" id="memory-query" placeholder="输入问题，预览本地检索结果" aria-label="检索记忆"><button id="memory-add" class="btn" type="button">添加记忆</button><button id="memory-refresh" class="btn" type="button">刷新列表</button><button id="memory-clear" class="btn" type="button">清空当前范围</button></div>' +
      '<form id="memory-form" class="memory-editor" hidden><label for="memory-title">主题</label><input id="memory-title" type="text" maxlength="80" required placeholder="例如：回答偏好"><label id="memory-scope-label">范围</label><div id="memory-scope-control"></div><label for="memory-text">记忆内容</label><textarea id="memory-text" rows="4" maxlength="1000" required placeholder="记录长期有效的事实或偏好，不要复制整段聊天"></textarea><div class="memory-toolbar"><button id="memory-save" class="btn btn-send" type="submit">保存记忆</button><button id="memory-cancel" class="btn" type="button">取消</button></div></form>' +
      '<div id="memory-list" class="memory-list" aria-label="全局与当前项目记忆"></div><p id="memory-storage" class="general-settings-note memory-storage"></p>';
    // 外层 GeneralSettings 已绑定 UiSelect；嵌套绑定会让同一次点击开关两次。
    field("enabled").onchange = () => operate(() => request({ action: "configure", patch: { enabled: field("enabled").checked } }));
    for (const key of ["history", "vectors"]) field(key).onchange = () => operate(() => request({ action: "configure", patch: { [key]: field(key).checked } }));
    field("automatic").onchange = () => operate(() => request({ action: "configure", patch: { autoSave: field("automatic").checked } }));
    field("paused").onchange = () => operate(() => request({ action: "configure", patch: { paused: field("paused").checked } }));
    let searchTimer;
    field("query").oninput = () => {
      clearTimeout(searchTimer);
      generation++;
      searchTimer = setTimeout(refresh, 240);
    };
    field("add").onclick = () => data && edit();
    field("refresh").onclick = () => { field("error").hidden = true; refresh(); };
    field("cancel").onclick = () => canLeave();
    field("clear").onclick = async () => {
      if (data && await confirmDialog({ title: "清空记忆", message: "删除所有全局记忆和当前项目的记忆？其他项目的记忆不受影响，无法撤销。", okText: "清空", danger: true })) operate(async () => { await request({ action: "clear" }); editing = null; field("form").hidden = true; });
    };
    field("form").onsubmit = async (event) => {
      event.preventDefault();
      if (!editing) return;
      await operate(async () => {
        await request({ action: "save", id: editing.id, revision: editing.revision, scope: field("scope").value, title: field("title").value, text: field("text").value });
        editing = null; field("form").hidden = true;
      });
      if (!editing) field("add").focus();
    };
    field("list").onclick = async (event) => {
      const button = event.target.closest("button");
      if (!button || !data || busy) return;
      const item = data.items.find((entry) => entry.id === (button.dataset.memoryEdit || button.dataset.memoryDelete));
      if (!item) return;
      if (button.dataset.memoryEdit) await edit(item);
      else if (await confirmDialog({ title: "删除记忆", message: `删除“${item.title}”？后续请求将不再注入此条目，历史聊天中的文字仍会保留。`, okText: "删除", danger: true })) operate(() => request({ action: "delete", id: item.id, revision: item.revision }));
    };
    await refresh();
  }

  api.onMemoryChanged(() => {
    if (panel?.getClientRects().length && !busy) refresh();
  });
  return { open, canLeave };
})();
