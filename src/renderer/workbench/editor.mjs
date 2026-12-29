import { confirmAction, panel, box, el, field, button, checked } from "./ui.mjs";

export async function searchProject({ root, api, open, dirty = () => false, afterReplace }) {
  const { dialog, body, bar, status } = panel("项目全文搜索与替换");
  const query = field("搜索文字"), replacement = field("替换为（留空删除）"), exact = field("区分大小写", "", "checkbox");
  const list = box("wb-list"), selected = new Map();
  const toggles = box("wb-row");
  let previous, sequence = 0;
  const run = async () => {
    const version = ++sequence;
    selected.clear();
    list.replaceChildren();
    previous = null;
    const params = { root, query: query.value, matchCase: exact.checked };
    status.textContent = "搜索中…";
    const data = await checked(api.projectFiles({ action: "search", ...params }));
    if (version !== sequence || !dialog.open) return;
    previous = params;
    status.textContent = data.total + " 处 · " + data.matches.length + " 个文件 · 跳过 " + data.skipped +
      " 个二进制、大文件或不可读文件" + (data.truncated ? " · 列表已截断" : "");
    for (const entry of data.matches) {
      const check = field("替换 " + entry.file, "", "checkbox");
      check.disabled = dirty(entry.file);
      const name = el("strong", entry.file + " · " + entry.count + (check.disabled ? " · 请先保存" : ""));
      check.onchange = () => {
        if (check.checked) selected.set(entry.file, { file: entry.file, revision: entry.revision });
        else selected.delete(entry.file);
      };
      list.append(box("wb-row", check, name));
      for (const line of entry.lines) list.append(button(line.line + ":" + line.column + "   " + line.text, async () => {
        dialog.close();
        await open({ path: entry.file, line: line.line, column: line.column, cwd: root });
      }));
      if (entry.lines.length < entry.count) list.append(el("small", "仅预览前 25 处。勾选会替换此文件的全部匹配。"));
    }
  };
  const search = button("搜索", run, "wb-primary");
  const all = button("全选 / 清空", () => {
    const boxes = [...list.querySelectorAll("input:not(:disabled)")];
    const value = !boxes.every(item => item.checked);
    for (const item of boxes) { item.checked = value; item.onchange(); }
  });
  const apply = button("替换所选文件", async () => {
    if (!previous || query.value !== previous.query || previous.matchCase !== exact.checked) throw new Error("请先重新搜索");
    const files = [...selected.values()];
    if (!files.length) throw new Error("请先勾选文件");
    if (files.some(f => dirty(f.file))) throw new Error("文件含有未保存的修改");
    if (!await confirmAction("将 " + files.length + " 个文件中的全部「" + previous.query + "」替换为「" + replacement.value + "」？")) return;
    const result = await checked(api.projectFiles({ action: "replace", ...previous, files, replacement: replacement.value }));
    await afterReplace?.(files);
    await run();
    status.textContent = "已替换 " + result.count + " 处 · " + status.textContent;
  });
  query.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) search.click(); };
  toggles.append(query, exact, "区分大小写", search, replacement, all);
  body.append(toggles, list);
  bar.append(apply);
  query.focus();
}

export async function language({ api, tab, root, open, jump }) {
  const { body, dialog, status } = panel("JavaScript / TypeScript · 定义与诊断");
  status.textContent = "正在分析项目中的源文件…";
  const view = tab.view;
  try {
    const result = await checked(api.projectFiles({ root, action: "language", file: tab.resolved,
      text: view.state.doc.toString(), offset: view.state.selection.main.head }));
    if (!dialog.open) return;
    const go = item => {
      dialog.close();
      return open({ ...item, cwd: root });
    };
    if (jump && result.definitions.length === 1) return go(result.definitions[0]);
    status.textContent = "本地语言服务 · 分析 " + result.files + " 个文件，最多显示 100 条诊断";
    const entries = box("wb-list");
    for (const [name, items] of [["光标处定义", result.definitions], ["当前文件诊断", result.diagnostics]]) {
      entries.append(el("strong", name + " · " + items.length));
      for (const item of items) entries.append(button(item.path + ":" + item.line + ":" + item.column + "\n" + item.text, () => go(item)));
    }
    body.append(entries);
  } catch (error) { status.textContent = error.message; }
}

export function aiSelection({ tab, api, model, compose }) {
  const view = tab.view;
  const { from, to } = view.state.selection.main;
  const original = view.state.sliceDoc(from, to);
  if (!original) throw new Error("请先选中要处理的代码");
  if (original.length > 12000) throw new Error("选区请控制在 12000 字内");
  const { body, dialog, bar, status } = panel("选区 AI · " + tab.name);
  const instructions = field("描述修改或要问的问题");
  const output = el("textarea");
  output.spellcheck = false;
  output.placeholder = "行内修改建议会显示在这里。确认后写入编辑器，可用 Ctrl+Z 撤销。";
  const selection = tab.resolved + " · 第 " + view.state.doc.lineAt(from).number + " 行\n" + original;
  let id;
  dialog.addEventListener("close", () => { if (id) api.sideChatStop(id); });
  const apply = button("应用到选区", () => {
    if (view !== tab.view || view.state.sliceDoc(from, to) !== original || tab.truncated) throw new Error("原选区已变化或只读，请重新选择");
    view.dispatch({ changes: { from, to, insert: output.value }, selection: { anchor: from, head: from + output.value.length } });
    dialog.close();
    view.focus();
  }, "wb-primary");
  apply.hidden = true;
  const ask = button("生成行内修改", async () => {
    if (!instructions.value.trim()) throw new Error("请描述需要修改的内容");
    apply.hidden = true;
    status.textContent = "正在生成建议…";
    id = crypto.randomUUID();
    try {
      const result = await checked(api.sideChatAsk({ id, model, selection: original,
        question: "只返回完整替换代码，保留原有缩进，不要 Markdown 围栏或说明。文件 " + tab.name + "\n" + instructions.value }));
      const text = result.text.replace(/^```[^\n]*\n([\s\S]*?)\n```\s*$/, "$1");
      const indent = original.match(/^[\t ]*/)[0];
      output.value = (indent && !text.startsWith(indent) ? indent : "") + text + (original.endsWith("\n") && !text.endsWith("\n") ? "\n" : "");
      status.textContent = "确认左右差异后应用。文件尚未保存。";
      apply.hidden = false;
    } finally { id = null; }
  });
  const send = side => {
    dialog.close();
    compose(selection, instructions.value, side);
  };
  body.append(instructions, box("wb-columns", el("pre", original, "wb-code"), output));
  bar.append(button("发到主对话", () => send(false)), button("侧边聊天", () => send(true)), ask, apply);
  instructions.focus();
}
