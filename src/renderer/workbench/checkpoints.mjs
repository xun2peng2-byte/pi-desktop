import { el, box, button, panel, checked, diffView } from "./ui.mjs";

export async function open({ api, sessionFile, selector, notify }) {
  const call = (action, args) => checked(api.checkpoint({ action, sessionFile, ...args }));
  let result = await call("list", { selector });
  sessionFile = result.sessionFile;
  const { dialog, body, bar, status } = panel("工作区检查点");
  const timeline = box("wb-list"), files = box("wb-list"), preview = box("wb-preview");
  body.append(box("wb-columns wb-checkpoints", timeline, files, preview));
  let active, selection, revision = 0;
  function refreshCount() {
    status.textContent = "已选 " + selection.size + " 个文件 · 仅修改工作区，保留暂存区";
  }
  async function showDiff(file) {
    const version = ++revision;
    preview.replaceChildren(el("p", "正在读取差异…"));
    const data = await call("diff", { id: active.id, file });
    if (version !== revision) return;
    preview.replaceChildren(el("strong", file));
    if (data.patch != null) preview.append(diffView(data.patch));
    else preview.append(box("wb-columns", box("wb-preview", el("b", "回退目标"), el("pre", data.before, "wb-code")),
      box("wb-preview", el("b", "轮次结束"), el("pre", data.after, "wb-code"))));
  }
  async function choose(record) {
    revision++;
    active = record;
    selection = new Set(record.files);
    for (const row of timeline.children) row.classList.toggle("is-current", row.dataset.id === record.id);
    files.replaceChildren();
    preview.replaceChildren(el("p", "本轮没有文件变化"));
    if (record.local) files.append(el("small", "轻量备份 · 单文件上限 1 MiB，排除密钥、依赖和构建目录"));
    for (const file of record.files) {
      const check = el("input");
      check.type = "checkbox";
      check.checked = true;
      check.setAttribute("aria-label", "选择 " + file);
      check.onchange = () => { if (check.checked) selection.add(file); else selection.delete(file); refreshCount(); };
      files.append(box("wb-row", check, button(file, () => showDiff(file))));
    }
    refreshCount();
    if (record.files.length) await showDiff(record.files[0]);
  }
  async function render(id) {
    timeline.replaceChildren();
    for (const record of result.records) {
      const row = button(new Date(record.createdAt).toLocaleString() + " · " + record.files.length + " 个文件\n" +
        (record.title || "未命名轮次"), () => choose(record));
      row.dataset.id = record.id;
      timeline.append(row);
    }
    undo.hidden = !result.undo.length;
    undo.title = result.undo.join("\n");
    if (!result.records.length) { status.textContent = "此会话还没有检查点。完成一轮对话后再查看。"; return; }
    await choose(result.records.find(r => r.id === id) || result.records[0]);
  }
  let writing = false;
  async function apply(action) {
    if (writing || !active) return;
    const id = active.id;
    const selected = [...selection];
    if (action === "restore" && !selected.length) throw new Error("请勾选文件");
    writing = true;
    try {
      const outcome = await call(action, { id, selection: selected });
      result = await call("list");
      await render(id);
      status.textContent = (action === "undo" ? "已撤销回退" : "已回退") + " · " + outcome.count + " 个文件";
      notify?.(status.textContent);
    } finally { writing = false; }
  }
  const undo = button("撤销上次回退", () => apply("undo"));
  bar.append(undo, button("回退所选文件", () => apply("restore"), "wb-primary"));
  try { await render(result.focus); } catch (error) { status.textContent = error.message; }
  return new Promise(resolve => dialog.addEventListener("close", () => resolve(), { once: true }));
}

export function choose({ api, sessionFile, preview }) {
  const { dialog, body, status, bar } = panel("回到发送消息前 · 选择工作区文件");
  const files = box("wb-list"), diff = box("wb-preview");
  const blocked = new Set(preview.conflicts);
  const selection = new Set(preview.files.filter(file => !blocked.has(file)));
  const update = () => {
    status.textContent = "已选 " + selection.size + " 个文件" + (blocked.size ? " · 后续有修改的 " + blocked.size + " 个文件不可回退" : "");
  };
  let revision = 0;
  for (const file of preview.files) {
    const toggle = el("input");
    toggle.type = "checkbox";
    toggle.disabled = blocked.has(file);
    toggle.checked = !toggle.disabled;
    toggle.setAttribute("aria-label", "恢复 " + file);
    toggle.onchange = () => { if (toggle.checked) selection.add(file); else selection.delete(file); update(); };
    files.append(box("wb-row", toggle, button(file + (toggle.disabled ? " · 有冲突" : ""), async () => {
      const ticket = ++revision;
      const data = await checked(api.checkpoint({ sessionFile, id: preview.id, file, action: "diff", throughHead: true }));
      if (revision !== ticket) return;
      diff.replaceChildren(el("strong", file), data.patch != null ? diffView(data.patch || "内容未变化") :
        box("wb-columns", el("pre", data.before, "wb-code"), el("pre", data.after, "wb-code")));
    })));
  }
  body.append(el("p", "列出此消息及后续轮次的改动。回退只改勾选的文件，保留 Git 暂存区。"), box("wb-columns", files, diff));
  files.querySelector("button")?.click();
  update();
  return new Promise(resolve => {
    const finish = result => { resolve(result); dialog.close(); };
    dialog.addEventListener("close", () => resolve({ proceed: false }), { once: true });
    bar.append(button("仅处理会话", () => finish({ proceed: true, restore: false })),
      button("恢复所选文件并继续", () => {
        if (!selection.size) throw new Error("请选择文件或仅处理会话");
        finish({ proceed: true, restore: true, files: [...selection] });
      }, "wb-primary"));
  });
}
