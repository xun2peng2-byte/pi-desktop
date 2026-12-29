export function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// Only pass static SVG constants from the application icon set.
const icons = new Map();
export function staticIcon(svg) {
  if (!icons.has(svg)) {
    const icon = new DOMParser().parseFromString(svg, "text/html").body.firstElementChild;
    if (icon?.localName !== "svg") throw new Error("图标格式无效");
    icons.set(svg, icon);
  }
  return icons.get(svg).cloneNode(true);
}

export function button(text, action, variant) {
  const node = el("button", text, variant);
  node.type = "button";
  node.addEventListener("click", async event => {
    if (node.disabled) return;
    node.disabled = true;
    try { await action(event); }
    catch (error) {
      const status = node.closest("dialog")?.querySelector(".wb-status");
      if (status) status.textContent = error.message;
      else window.dispatchEvent(new CustomEvent("wb-error", { detail: error.message }));
    } finally { node.disabled = false; }
  });
  return node;
}

export function field(label, value = "", type = "text") {
  const node = el("input");
  node.type = type;
  node.placeholder = label;
  node.setAttribute("aria-label", label);
  node.value = value;
  return node;
}

export function select(entries, value) {
  const node = el("select");
  for (const item of entries) {
    const [id, title] = Array.isArray(item) ? item : [item, item];
    node.append(new Option(title, id, false, id === value));
  }
  return node;
}

export function box(className, ...children) {
  const node = el("div", null, className);
  node.append(...children);
  return node;
}

export function panel(title) {
  const dialog = el("dialog", null, "wb-dialog");
  dialog.setAttribute("aria-label", title);
  const body = box("wb-body");
  const status = el("span", "", "wb-status");
  status.setAttribute("role", "status");
  const bar = box("wb-bar", status);
  dialog.append(box("wb-head", el("strong", title), button("关闭", () => dialog.close())), body, bar);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, body, status, bar };
}

export function confirmAction(message, label = "继续") {
  const dialog = el("dialog", null, "wb-dialog wb-confirm");
  dialog.setAttribute("aria-label", "确认操作");
  const cancel = button("取消", () => dialog.close("cancel"));
  const accept = button(label, () => dialog.close("yes"), "wb-primary");
  dialog.append(box("wb-head", el("strong", "确认操作")), box("wb-body", el("p", message)),
    box("wb-bar", cancel, accept));
  return new Promise(resolve => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue === "yes");
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
    cancel.focus();
  });
}

export async function checked(promise) {
  const result = await promise;
  if (!result || result.ok === false) throw new Error(result?.error || "操作未完成");
  return result;
}

export function diffView(text) {
  const pre = el("pre", null, "wb-code");
  const fragment = document.createDocumentFragment();
  for (const line of text.split("\n").slice(0, 6000)) {
    fragment.append(el("span", line + "\n", line.startsWith("+") ? "wb-plus" : line.startsWith("-") ? "wb-minus" : ""));
  }
  pre.append(fragment);
  return pre;
}
