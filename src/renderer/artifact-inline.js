"use strict";

// 主进程与渲染层共用的正文呈现规则；预览只允许这段自有脚本，模型脚本仍被 CSP 拦截。
(function init(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.ArtifactInline = api;
})(typeof window !== "undefined" ? window : null, function createInline() {
  const style = `
html.pi-inline,html.pi-inline body{margin:0!important;padding:0!important;width:100%!important;max-width:none!important;min-height:0!important;height:auto!important;background:transparent!important;overflow-x:hidden}
html.pi-inline body{color:var(--pi-fg,#1d1d1f)!important;font-family:var(--pi-font,system-ui)!important;font-size:var(--pi-size,14px)!important;line-height:var(--pi-leading,1.76)!important}
html.pi-inline body>main{margin:0!important;padding:0!important;width:100%!important;max-width:none!important;min-height:0!important;height:auto!important;border:0!important;box-shadow:none!important;background:transparent!important}
html.pi-inline :is(input,button,select,textarea){font-family:inherit}
html.pi-inline :is(input:not([type=range]):not([type=checkbox]):not([type=radio]),select,textarea){background:var(--pi-bg)!important;color:var(--pi-fg)!important;border-color:var(--pi-line)!important}
html.pi-inline :is(input[type=range],input[type=checkbox],input[type=radio]){accent-color:var(--pi-accent)}
html.pi-inline img,html.pi-inline canvas,html.pi-inline svg{max-width:100%}
html.pi-inline body>svg{max-height:none!important}
`;

  function runtime(preview) {
    const root = document.documentElement;
    root.classList.add("pi-inline");
    let queued = false;
    let painted = false;
    const height = () => Math.ceil(Math.max(document.body.scrollHeight, document.body.getBoundingClientRect().height));
    const send = (type) => parent.postMessage({ type, height: height() }, "*");
    const resize = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; send("pi-artifact:resize"); });
    };
    addEventListener("message", (event) => {
      if (event.source !== parent || !event.data) return;
      const data = event.data;
      if (data.type !== "pi-artifact:presentation" && !(preview && data.type === "pi-artifact:preview")) return;
      if (preview && typeof data.html === "string") {
        const template = document.createElement("template");
        template.innerHTML = data.html;
        document.body.replaceChildren(template.content);
      }
      const theme = data.theme || {};
      for (const key of ["fg", "bg", "muted", "line", "soft", "accent", "font", "size", "leading"]) {
        if (typeof theme[key] === "string" && theme[key].length < 300) root.style.setProperty(`--pi-${key}`, theme[key]);
      }
      for (const [name, key] of Object.entries({ "--fg": "fg", "--ink": "fg", "--text": "fg", "--bg": "bg", "--muted": "muted", "--line": "line", "--soft": "soft", "--accent": "accent" })) {
        if (typeof theme[key] === "string" && theme[key].length < 300) root.style.setProperty(name, theme[key], "important");
      }
      if (theme.scheme === "dark" || theme.scheme === "light") root.style.setProperty("color-scheme", theme.scheme, "important");
      if (!painted) {
        painted = true;
        requestAnimationFrame(() => send("pi-artifact:rendered"));
      }
      resize();
    });
    addEventListener("DOMContentLoaded", () => {
      new ResizeObserver(resize).observe(document.body);
      send("pi-artifact:ready");
    });
  }

  const script = (preview = false) => `(${runtime.toString()})(${preview});`;
  return { style, script };
});
