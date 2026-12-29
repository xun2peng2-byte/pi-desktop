import { confirmAction, panel, box, button, el, checked, diffView } from "./ui.mjs";

export async function open({ api, root, file, refresh, explain }) {
  const { body, status, bar } = panel(file ? "文件历史与 Blame" : "Git 储藏");
  const list = box("wb-list"), preview = box("wb-preview");
  body.append(box("wb-columns", list, preview));
  let repo, version = 0, busy = false;
  const request = (action, extra = {}) => checked(api.gitInspect({ root, repo, action, file, ...extra }));
  async function detail(entry, stash) {
    const ticket = ++version;
    if (/^0+$/.test(entry.hash)) {
      preview.replaceChildren(el("strong", "本行尚未提交"));
      return;
    }
    const { patch } = await request(stash ? "preview" : "commit", { ref: entry.ref, hash: entry.hash });
    if (ticket !== version) return;
    const controls = box("wb-row");
    preview.replaceChildren(controls, diffView(patch || "没有文本差异"));
    if (stash) {
      for (const [action, text] of [["apply", "应用"], ["pop", "应用并移除"], ["drop", "删除"]]) {
        controls.append(button(text, async () => {
          if (busy || !await confirmAction(text + " " + entry.ref + "？\n" + entry.title)) return;
          busy = true;
          try {
            await request(action, { ref: entry.ref, hash: entry.hash });
            await load("stashes");
            status.textContent = "已完成 · " + text;
          } finally { busy = false; await refresh?.(); }
        }));
      }
    } else {
      controls.append(button("让 AI 解释提交", () => explain(entry.hash, patch), "wb-primary"));
    }
  }
  async function load(action) {
    const ticket = ++version;
    status.textContent = "读取中…";
    const result = await request(action);
    if (ticket !== version) return;
    repo = result.root;
    const entries = result.commits || result.lines || result.stashes;
    list.replaceChildren();
    preview.replaceChildren();
    status.textContent = (result.file || repo) + " · " + entries.length + (result.truncated ? " · 过长已截断" : "");
    if (!entries.length) { list.append(el("p", file ? "暂无提交" : "暂无储藏")); return; }
    for (const entry of entries) {
      const label = entry.ref ? entry.ref + " · " + entry.title + "\n" + new Date(entry.time).toLocaleString()
        : (entry.line ? entry.line + "   " : "") + entry.hash.slice(0, 8) + "  " + entry.author + "\n" + (entry.text ?? entry.subject);
      const row = button(label, async () => {
        list.querySelector(".is-current")?.classList.remove("is-current");
        row.classList.add("is-current");
        await detail(entry, !!entry.ref);
      });
      list.append(row);
    }
    list.firstElementChild.click();
  }
  if (file) bar.append(button("提交历史", () => load("history")), button("逐行归属", () => load("blame")));
  else bar.append(button("刷新", () => load("stashes")));
  try { await load(file ? "history" : "stashes"); } catch (error) { status.textContent = error.message; }
}
