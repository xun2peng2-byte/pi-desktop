"use strict";

window.setFilePreview = function setFilePreview(payload) {
  const name = String(payload.name || "文件");
  const extension = String(payload.extension || "");
  const content = String(payload.content || "");
  document.title = `文件预览 · ${name}`;
  document.getElementById("name").textContent = name;
  document.getElementById("kind").textContent = extension;
  const root = document.getElementById("content");
  if (extension === ".md" || extension === ".markdown") {
    const article = document.createElement("article");
    article.innerHTML = window.Markdown.render(content);
    root.appendChild(article);
    return;
  }
  const pre = document.createElement("pre");
  pre.textContent = content;
  root.appendChild(pre);
};
