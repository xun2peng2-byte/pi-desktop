"use strict";

const INITIAL_CHANGELOG_COUNT = 8;

let activeRelease = null;
let showingAllChangelog = false;

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) return "大小未知";
  const units = ["B", "KB", "MB", "GB"];
  let amount = bytes;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) { amount /= 1024; index += 1; }
  return `${amount.toFixed(index >= 2 ? 1 : 0)} ${units[index]}`;
}

function formatDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未知";
  return new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

function versionLabel(value) {
  const version = String(value || "").trim().replace(/^v/i, "");
  return version ? `v${version}` : "版本未知";
}

function createChevronSvg() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "changelog-chevron");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M6 3.5L10.5 8 6 12.5");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.6");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

function syncChangelogToggleText() {
  const toggle = document.querySelector("[data-changelog-toggle]");
  const entries = [...document.querySelectorAll(".changelog-entry:not([hidden])")];
  if (!toggle || !entries.length) return;
  const allOpen = entries.every((entry) => entry.open);
  toggle.textContent = allOpen ? "全部收起" : "展开全部";
}

function renderChangelog() {
  const container = document.querySelector("[data-changelog]");
  const summaryNote = document.querySelector("[data-changelog-summary]");
  const moreWrap = document.querySelector("[data-changelog-more-wrap]");
  const moreBtn = document.querySelector("[data-changelog-more]");
  const catalog = window.PI_RELEASE_NOTES;
  if (!container || !catalog || !Array.isArray(catalog.releases)) return;

  container.replaceChildren();
  const total = catalog.releases.length;
  if (summaryNote) summaryNote.textContent = `共 ${total} 个版本记录，默认展开最新更新`;

  catalog.releases.forEach((release, index) => {
    const details = document.createElement("details");
    details.className = index === 0 ? "changelog-entry is-latest" : "changelog-entry";
    details.open = index === 0;
    if (!showingAllChangelog && index >= INITIAL_CHANGELOG_COUNT) details.hidden = true;

    const summary = document.createElement("summary");
    const version = document.createElement("span");
    version.className = "changelog-version";
    version.textContent = `v${release.version}`;
    const title = document.createElement("strong");
    title.textContent = release.title;
    const date = document.createElement("time");
    date.dateTime = release.date;
    date.textContent = formatDate(release.date);

    summary.append(createChevronSvg(), version);
    if (index === 0) {
      const latestTag = document.createElement("span");
      latestTag.className = "changelog-latest-tag";
      latestTag.textContent = "最新";
      summary.append(latestTag);
    }
    summary.append(title, date);

    const list = document.createElement("ul");
    for (const highlight of release.highlights) {
      const item = document.createElement("li");
      item.textContent = highlight;
      list.appendChild(item);
    }
    details.append(summary, list);
    details.addEventListener("toggle", syncChangelogToggleText);
    container.appendChild(details);
  });

  if (moreWrap && moreBtn) {
    const hiddenCount = Math.max(0, total - INITIAL_CHANGELOG_COUNT);
    moreWrap.hidden = showingAllChangelog || hiddenCount === 0;
    if (hiddenCount > 0) moreBtn.textContent = `展开更早的 ${hiddenCount} 个版本`;
  }
  syncChangelogToggleText();
}

function normalizedPlatforms(release) {
  if (release && release.platforms) return release.platforms;
  if (release && release.schemaVersion === 1) return { "win32-x64": release };
  return {};
}

function preferredPlatform(platforms) {
  const mac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  const preferred = mac ? "darwin-arm64" : "win32-x64";
  return platforms[preferred] ? preferred : Object.keys(platforms)[0];
}

function applyFile(card, file) {
  if (!file || !file.url) {
    card.hidden = true;
    return false;
  }
  card.hidden = false;
  const size = card.querySelector("[data-size]");
  const checksum = card.querySelector("[data-checksum]");
  const checksumBtn = card.querySelector("[data-checksum-copy]");
  const link = card.querySelector(".download-link");
  if (size) size.textContent = formatBytes(file.size);
  if (checksum) {
    checksum.textContent = file.sha256 ? `SHA-256 ${file.sha256}` : "SHA-256 未提供";
    checksum.dataset.sha256 = file.sha256 || "";
  }
  if (checksumBtn) checksumBtn.dataset.sha256 = file.sha256 || "";
  if (link) {
    link.href = file.url;
    if (file.filename) link.setAttribute("download", file.filename);
    link.removeAttribute("aria-disabled");
    link.classList.remove("is-loading");
  }
  return true;
}

function renderPlatform(key) {
  const platforms = normalizedPlatforms(activeRelease);
  const current = platforms[key];
  if (!current) return;

  document.querySelectorAll("[data-platform-tab]").forEach((button) => {
    const selected = button.dataset.platformTab === key;
    button.setAttribute("aria-selected", String(selected));
    button.tabIndex = selected ? 0 : -1;
  });

  document.querySelectorAll("[data-download-platform]").forEach((section) => {
    section.hidden = section.dataset.downloadPlatform !== key;
  });

  document.querySelectorAll("[data-version]").forEach((node) => {
    node.textContent = versionLabel(current.version);
  });

  const published = document.querySelector("[data-published]");
  if (published) published.textContent = formatDate(current.publishedAt);

  const mac = key.startsWith("darwin-");
  const platformLabel = document.querySelector("[data-platform-label]");
  if (platformLabel) platformLabel.textContent = current.platform || (mac ? "macOS Apple Silicon" : "Windows 10 / 11 x64");

  const mode = document.querySelector("[data-update-mode]");
  if (mode) mode.textContent = current.update ? (mac ? "支持应用内自动更新" : "支持增量自动更新") : "完整自包含离线包";

  const heroDownload = document.querySelector("[data-hero-download-label]");
  if (heroDownload) heroDownload.textContent = "下载 macOS DMG";
}

function applyRelease(release) {
  activeRelease = release;
  const platforms = normalizedPlatforms(release);

  document.querySelectorAll("[data-platform-tab]").forEach((button) => {
    const platform = platforms[button.dataset.platformTab];
    const hasFiles = !!(platform && Array.isArray(platform.downloads) && platform.downloads.length);
    button.disabled = !hasFiles;
  });

  for (const [key, platform] of Object.entries(platforms)) {
    const section = document.querySelector(`[data-download-platform="${key}"]`);
    if (!section) continue;
    const downloads = Array.isArray(platform.downloads) ? platform.downloads : [];
    let visibleCount = 0;
    let visibleCard = null;
    section.querySelectorAll("[data-download-kind]").forEach((card) => {
      const ok = applyFile(card, downloads.find((item) => item && item.kind === card.dataset.downloadKind));
      if (ok) {
        visibleCount += 1;
        visibleCard = card;
      }
    });
    section.classList.toggle("is-single", visibleCount === 1);
    if (visibleCount === 1 && visibleCard) {
      visibleCard.classList.add("is-primary");
      const btn = visibleCard.querySelector(".download-link");
      if (btn) {
        btn.classList.remove("btn-secondary");
        btn.classList.add("btn-primary");
      }
      const portableRec = visibleCard.querySelector("[data-portable-rec]");
      if (portableRec) portableRec.hidden = false;
    }
  }

  const errorBanner = document.querySelector("[data-release-error]");
  if (errorBanner) errorBanner.hidden = true;
  renderPlatform(preferredPlatform(platforms));
}

async function loadRelease() {
  try {
    const response = await fetch("api/v1/release", { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const release = await response.json();
    if (!release || !release.version) throw new Error("invalid release manifest");
    applyRelease(release);
    document.documentElement.dataset.releaseStatus = "ready";
  } catch (error) {
    document.documentElement.dataset.releaseStatus = "error";
    const errorBanner = document.querySelector("[data-release-error]");
    if (errorBanner) errorBanner.hidden = false;
    document.querySelectorAll("[data-size]").forEach((node) => { node.textContent = "暂不可用"; });
    document.querySelectorAll("[data-checksum]").forEach((node) => { node.textContent = "发布信息读取失败"; });
    console.error("Failed to load release manifest", error);
  }
}

document.addEventListener("click", (event) => {
  const tab = event.target.closest("[data-platform-tab]");
  if (tab && !tab.disabled) renderPlatform(tab.dataset.platformTab);

  const disabledLink = event.target.closest('a[aria-disabled="true"]');
  if (disabledLink) event.preventDefault();

  const copyBtn = event.target.closest("[data-checksum-copy]");
  if (copyBtn && copyBtn.dataset.sha256 && navigator.clipboard) {
    const code = copyBtn.querySelector("[data-checksum]");
    const sha = copyBtn.dataset.sha256;
    navigator.clipboard.writeText(sha).then(() => {
      if (!code) return;
      code.textContent = "已复制 SHA-256 校验值";
      clearTimeout(copyBtn._timer);
      copyBtn._timer = setTimeout(() => { code.textContent = `SHA-256 ${sha}`; }, 1600);
    }).catch(() => {});
  }

  if (event.target.closest("[data-changelog-toggle]")) {
    const entries = [...document.querySelectorAll(".changelog-entry:not([hidden])")];
    const shouldOpen = !entries.every((entry) => entry.open);
    entries.forEach((entry) => { entry.open = shouldOpen; });
    syncChangelogToggleText();
  }

  if (event.target.closest("[data-changelog-more]")) {
    showingAllChangelog = true;
    document.querySelectorAll(".changelog-entry[hidden]").forEach((entry) => { entry.hidden = false; });
    const moreWrap = document.querySelector("[data-changelog-more-wrap]");
    if (moreWrap) moreWrap.hidden = true;
    syncChangelogToggleText();
  }
});

renderChangelog();
loadRelease();
