"use strict";

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return "大小未知";
  const units = ["B", "KB", "MB", "GB"];
  let amount = bytes;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index += 1;
  }
  const digits = index >= 2 ? 1 : 0;
  return `${amount.toFixed(digits)} ${units[index]}`;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未知";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function versionLabel(value) {
  const version = String(value || "").trim().replace(/^v/i, "");
  return version ? `v${version}` : "版本未知";
}

function renderChangelog() {
  const container = document.querySelector("[data-changelog]");
  const catalog = window.PI_RELEASE_NOTES;
  if (!container || !catalog || !Array.isArray(catalog.releases)) return;
  container.replaceChildren();
  catalog.releases.forEach((release, index) => {
    const details = document.createElement("details");
    details.className = "changelog-entry";
    details.open = index === 0;

    const summary = document.createElement("summary");
    const version = document.createElement("span");
    version.className = "changelog-version";
    version.textContent = `v${release.version}`;
    const title = document.createElement("strong");
    title.textContent = release.title;
    const date = document.createElement("time");
    date.dateTime = release.date;
    date.textContent = formatDate(release.date);
    summary.append(version, title, date);

    const list = document.createElement("ul");
    for (const highlight of release.highlights) {
      const item = document.createElement("li");
      item.textContent = highlight;
      list.appendChild(item);
    }
    details.append(summary, list);
    container.appendChild(details);
  });
}

function applyRelease(release) {
  document.querySelectorAll("[data-version]").forEach((node) => {
    node.textContent = versionLabel(release.version);
  });

  const published = document.querySelector("[data-published]");
  if (published) published.textContent = formatDate(release.publishedAt);

  const notes = document.querySelector("[data-release-notes]");
  const catalogRelease = window.PI_RELEASE_NOTES && window.PI_RELEASE_NOTES.find(release.version);
  if (notes && (catalogRelease || release.notes)) notes.textContent = catalogRelease ? catalogRelease.title : release.notes;

  const downloads = Array.isArray(release.downloads) ? release.downloads : [];
  document.querySelectorAll("[data-download-kind]").forEach((card) => {
    const kind = card.dataset.downloadKind;
    const file = downloads.find((item) => item && item.kind === kind);
    if (!file || !file.url) return;

    const size = card.querySelector("[data-size]");
    const checksum = card.querySelector("[data-checksum]");
    const link = card.querySelector(".download-link");
    if (size) size.textContent = formatBytes(file.size);
    if (checksum) {
      checksum.textContent = file.sha256 ? `SHA-256 ${file.sha256}` : "SHA-256 未提供";
      checksum.title = file.sha256 || "";
    }
    if (link) {
      link.href = file.url;
      if (file.filename) link.setAttribute("download", file.filename);
      link.removeAttribute("aria-disabled");
      link.classList.remove("is-loading");
    }
  });
}

async function loadRelease() {
  try {
    const response = await fetch("/api/v1/release", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const release = await response.json();
    if (!release || !release.version) throw new Error("invalid release manifest");
    applyRelease(release);
    document.documentElement.dataset.releaseStatus = "ready";
  } catch (error) {
    document.documentElement.dataset.releaseStatus = "error";
    document.querySelectorAll("[data-size]").forEach((node) => {
      node.textContent = "暂不可用";
    });
    document.querySelectorAll("[data-checksum]").forEach((node) => {
      node.textContent = "发布信息读取失败，请稍后刷新";
    });
    console.error("Failed to load release manifest", error);
  }
}

document.addEventListener("click", (event) => {
  const disabledLink = event.target.closest('a[aria-disabled="true"]');
  if (disabledLink) event.preventDefault();
});

renderChangelog();
loadRelease();
