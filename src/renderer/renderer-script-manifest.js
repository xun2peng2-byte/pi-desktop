"use strict";

globalThis.PiRendererScriptManifest = Object.freeze([
  "../../release-notes.js",
  "ui-tooltip.js",
  "markdown.js",
  "thinking-filter.js",
  "assistant-stream.js",
  "memory-cache.js",
  "message-errors.js",
  "database-reference.js",
  "chat-reference.js",
  "turn-summary.js",
  "app.js",
  "remote-control.js",
  "chat-blocks.js",
  "tool-activity.js",
  "session-inspector.js",
  "chat-history.js",
  "chat-turn-navigation.js",
  "chat-events.js",
  "run-runtime.js",
  "composer.js",
  "session-controls.js",
  "workspace-sidebar.js",
  "extension-ui.js",
  "appearance.js",
  "session-manager.js",
  "ssh-manager.js",
  "app-updates.js",
  "sidebar-layout.js",
  "chat-actions.js",
  "connection.js",
  "lazy-panels.js",
  "subagent-panel.js",
  "terminal-panel.js",
  "tabs-view.js",
  "tabs.js",
  "bootstrap.js",
]);

if (typeof document !== "undefined") {
  document.write(globalThis.PiRendererScriptManifest.map((src) => `<script src="${src}"><\/script>`).join(""));
}
