// 按依赖顺序加载共享作用域的渲染脚本，打包工具使用同一清单。
"use strict";

globalThis.PiRendererScriptManifest = Object.freeze([
  "platform.js",
  "shortcuts.js",
  "ui-a11y.js",
  "ui-tooltip.js",
  "ui-select.js",
  "ui-menu.js",
  "provider-cost.js",
  "markdown.js",
  "module-links.js",
  "markdown-stream.js",
  "chat-sources.js",
  "tool-icons.js",
  "thinking-filter.js",
  "assistant-stream.js",
  "artifact-doc.js",
  "artifact-inline.js",
  "genui-segments.js",
  "memory-cache.js",
  "message-errors.js",
  "database-reference.js",
  "chat-reference.js",
  "turn-summary.js",
  "run-metrics.js",
  "transcript-view.js",
  "notification-classify.js",
  "notification-history.js",
  "app.js",
  "chat-images.js",
  "notifications.js",
  "db-agent-approval.js",
  "chat-blocks.js",
  "tool-visibility.js",
  "tool-activity.js",
  "session-inspector.js",
  "chat-history.js",
  "chat-turn-navigation.js",
  "chat-events.js",
  "run-runtime.js",
  "composer-drafts.js",
  "composer.js",
  "session-controls.js",
  "workspace-sidebar.js",
  "project-switcher.js",
  "extension-ui.js",
  "appearance.js",
  "app-update-view.js",
  "app-updates.js",
  "app-release-notes.js",
  "app-about.js",
  "sidebar-layout.js",
  "chat-actions.js",
  "connection.js",
  "lazy-panels.js",
  "tabs-view.js",
  "tabs.js",
  "intelligent-ui.js",
  "visual-answers.js",
  "side-chat.js",
  "artifact-dock.js",
  "plan-mode.js",
  "worktrees.js",
  "acp-orchestrator.js",
  "bootstrap.js",
]);

if (typeof document !== "undefined" && document.body) {
  const fragment = document.createDocumentFragment();
  for (const src of globalThis.PiRendererScriptManifest) {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    fragment.appendChild(script);
  }
  document.body.appendChild(fragment);
}
