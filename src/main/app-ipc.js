"use strict";

const { registerNotificationIpc } = require("./notification-ipc");
const { registerResultHandler } = require("./ipc-result");
const { applyBuiltinProviderNames, filterConfiguredModels } = require("./channel-bundle");
const { errorText } = require("./error-text");

function mergeUniqueModels(lists) {
  const merged = [];
  const seen = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const model of list) {
      if (!model || typeof model !== "object" || !model.provider || !model.id) continue;
      const key = `${model.provider}/${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(model);
    }
  }
  return merged;
}

function resolveInitialCapabilities(config, modelsStore, antigravityAcp) {
  const providers = modelsStore && typeof modelsStore.read === "function"
    ? (modelsStore.read().providers || {})
    : {};
  const providerNames = {};
  const providerMeta = {};
  const configuredModels = [];
  for (const [id, entry] of Object.entries(providers)) {
    const name = entry && typeof entry.name === "string" ? entry.name.trim() : "";
    const keyLabel = entry && typeof entry.keyLabel === "string" ? entry.keyLabel.trim() : "";
    const family = entry && typeof entry.family === "string" ? entry.family.trim() : "";
    if (name) providerNames[id] = name;
    providerMeta[id] = { family: family || id, keyLabel };
    if (entry && Array.isArray(entry.models)) {
      for (const item of entry.models) {
        if (!item || !item.id) continue;
        configuredModels.push({
          provider: id,
          id: String(item.id),
          name: String(item.name || item.id),
          ...(typeof (item.api || entry.api) === "string" && (item.api || entry.api) ? { api: item.api || entry.api } : {}),
          reasoning: item.reasoning === true,
          ...(Number.isFinite(item.contextWindow) ? { contextWindow: item.contextWindow } : {}),
          ...(Array.isArray(item.input) ? { input: item.input.filter((part) => typeof part === "string") } : {}),
        });
      }
    }
  }

  const cachedPiRaw = config && config.piModelsCache && Array.isArray(config.piModelsCache.models)
    ? config.piModelsCache.models
    : [];
  const cachedPiModels = filterConfiguredModels(cachedPiRaw, providers);
  const acpModels = antigravityAcp && typeof antigravityAcp.cachedModels === "function"
    ? antigravityAcp.cachedModels()
    : [];
  if (acpModels.length) {
    providerNames["antigravity-acp"] = (antigravityAcp && antigravityAcp.providerName) || "Google Antigravity (ACP)";
    providerMeta["antigravity-acp"] = { family: "antigravity-acp", keyLabel: "官方 ACP" };
  }

  const initialModels = mergeUniqueModels([cachedPiModels, configuredModels, acpModels]);
  applyBuiltinProviderNames(providerNames, initialModels);
  const remembered = config && config.lastSelectedModel;
  let initialModel = null;
  if (remembered && typeof remembered === "object") {
    const provider = typeof remembered.provider === "string" ? remembered.provider : "";
    const modelId = typeof remembered.modelId === "string" ? remembered.modelId : "";
    if (provider && modelId) {
      const match = initialModels.find((item) => item.provider === provider && item.id === modelId);
      initialModel = match ? { ...match } : { provider, id: modelId, name: modelId };
    }
  }
  const rememberedThinking = config && typeof config.lastSelectedThinkingLevel === "string" && config.lastSelectedThinkingLevel.trim()
    ? config.lastSelectedThinkingLevel.trim()
    : null;
  const initialThinkingLevel = initialModel && initialModel.reasoning
    ? (rememberedThinking || null)
    : null;
  const rawThinkingLevels = config && Array.isArray(config.lastThinkingLevels)
    ? config.lastThinkingLevels.filter((level) => typeof level === "string" && level.trim())
    : [];
  const initialThinkingLevels = initialModel && initialModel.reasoning
    ? (rawThinkingLevels.length ? rawThinkingLevels : (initialThinkingLevel ? ["off", initialThinkingLevel] : []))
    : [];

  return {
    initialModel,
    initialThinkingLevel,
    initialThinkingLevels,
    initialModels,
    providerNames,
    providerMeta,
  };
}

function registerInitIpc({ ipcMain, app, getStartupRecoveryResult, getStartupWarnings, loadConfig, configStore, resolvePiCli, getProjectState, appearanceStore, modelsStore, antigravityAcp, emptyProjectCwd, resolveStartupCwd, sessionStorageResult, getSystemProxyEnabled, getSystemProxyUrl }) {
  ipcMain.handle("app:init", async () => {
    // 中断会话恢复完成前也要立即返回：结果带 pending 标记，完成后由 __restart_recovery__ 事件补发。
    const config = configStore && typeof configStore.load === "function" ? configStore.load() : loadConfig();
    const cliPath = resolvePiCli();
    const projectState = getProjectState();
    const startupWarnings = typeof getStartupWarnings === "function" ? getStartupWarnings() : [];
    const {
      initialModel,
      initialThinkingLevel,
      initialThinkingLevels,
      initialModels,
      providerNames,
      providerMeta,
    } = resolveInitialCapabilities(config, modelsStore, antigravityAcp);
    return {
      piFound: !!cliPath,
      packaged: !!app.isPackaged,
      cliPath,
      cwd: resolveStartupCwd(),
      emptyProjectCwd,
      recentCwds: config.recentCwds || [],
      projects: projectState.projects,
      pinnedProjects: projectState.pinnedProjects,
      autoPin: config.autoPin === true,
      fullAccess: config.generalSettings?.fullAccess === true,
      intelligentUi: config.generalSettings?.intelligentUi || "rich",
      kernelMode: configStore?.getKernelMode?.() || "auto",
      appearance: appearanceStore.getState({ includeImageData: false }),
      home: app.getPath("home"),
      versions: { electron: process.versions.electron, node: process.versions.node },
      restartRecovery: getStartupRecoveryResult(),
      systemProxyEnabled: typeof getSystemProxyEnabled === "function" && getSystemProxyEnabled(),
      systemProxyUrl: typeof getSystemProxyUrl === "function" ? getSystemProxyUrl() : null,
      ...(initialModel ? { initialModel } : {}),
      ...(initialThinkingLevel ? { initialThinkingLevel } : {}),
      ...(initialThinkingLevels.length ? { initialThinkingLevels } : {}),
      ...(initialModels.length ? { initialModels } : {}),
      ...(Object.keys(providerNames).length ? { initialProviderNames: providerNames } : {}),
      ...(Object.keys(providerMeta).length ? { initialProviderMeta: providerMeta } : {}),
      ...(config.sessionStorageMigration ? { sessionStorageMigration: config.sessionStorageMigration } : {}),
      ...(sessionStorageResult ? { sessionStorageResult } : {}),
      ...(startupWarnings.length ? { startupWarnings: [...startupWarnings] } : {}),
    };
  });
}

function registerSystemProxyIpc({ ipcMain, setSystemProxy }) {
  ipcMain.handle("systemProxy:set", async (_event, enabled) => {
    try {
      return { ok: true, ...(await setSystemProxy(enabled === true)) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
}

function registerFolderIpc({ ipcMain, BrowserWindow, dialog, getWindow, app, channelManager, emptyProjectCwd }) {
  ipcMain.handle("folder:pick", async (event) => {
    const parent = BrowserWindow.fromWebContents(event.sender) || getWindow();
    const cwd = channelManager.getCurrentCwd();
    const result = await dialog.showOpenDialog(parent, {
      title: "选择项目文件夹",
      defaultPath: cwd && cwd !== emptyProjectCwd ? cwd : app.getPath("home"),
      properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
  });
}

function registerWindowIpc({ ipcMain, BrowserWindow, getWindow, applyUiZoom }) {
  // 多窗口：窗口控制作用于发起调用的窗口（小窗的最小化/关闭不再误操作主窗口）。
  const senderWindow = (event) => {
    try {
      const fromSender = event && event.sender && BrowserWindow && BrowserWindow.fromWebContents(event.sender);
      if (fromSender && !fromSender.isDestroyed()) return fromSender;
    } catch {
      /* 回落到主窗口 */
    }
    return getWindow();
  };
  ipcMain.handle("window:minimize", (event) => senderWindow(event)?.minimize());
  ipcMain.handle("window:maximize", (event) => {
    const window = senderWindow(event);
    if (!window) return;
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  });
  ipcMain.handle("window:close", (event) => senderWindow(event)?.close());
  ipcMain.handle("window:flash", (event) => {
    const window = senderWindow(event);
    if (window && !window.isDestroyed() && !window.isFocused()) window.flashFrame(true);
  });
  // 界面缩放：渲染层快捷键发 "in" / "out" / "reset"，倍率由主进程算好并持久化。
  ipcMain.handle("window:zoom", (event, action) => {
    const window = senderWindow(event);
    if (!window || typeof applyUiZoom !== "function") return null;
    return applyUiZoom(window.webContents, action === "reset" || action === "out" ? action : "in");
  });
}

function isInstallationProject(project, exe, realpath = require("node:fs").realpathSync.native) {
  const path = require("node:path");
  if (typeof project !== "string" || !path.isAbsolute(project)) return false;
  const inside = (root, candidate) => {
    const rel = path.relative(root, candidate);
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  };
  const root = path.dirname(exe);
  if (inside(root, project)) return true;
  try { return inside(realpath(root), realpath(project)); } catch { return false; }
}

function registerProjectIpc({ ipcMain, configStore, getProjects, getProjectState, app, BrowserWindow, dialog, getWindow, onProjectsChanged = null }) {
  ipcMain.handle("projects:list", () => getProjects());
  ipcMain.handle("projects:state", () => getProjectState());
  ipcMain.handle("projects:add", async (event, project) => {
    if (app?.isPackaged && process.platform === "win32" && isInstallationProject(project, app.getPath("exe"))) {
      const reply = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender) || getWindow(), {
        type: "warning", title: "确认项目位置", message: "该文件夹位于 PI Desktop 安装目录内",
        detail: project + "\n项目文件可能在软件升级时被覆盖，编辑应用文件也可能导致程序无法启动。",
        buttons: ["取消", "仍然添加"], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (reply.response !== 1) return null;
    }
    const added = configStore.addProject(project);
    if (typeof onProjectsChanged === "function") onProjectsChanged();
    return added;
  });
  ipcMain.handle("projects:remove", (_event, project) => {
    const removed = configStore.removeProject(project);
    if (typeof onProjectsChanged === "function") onProjectsChanged();
    return removed;
  });
  ipcMain.handle("projects:setPinned", (_event, project, pinned) => {
    const next = configStore.setProjectPinned(project, !!pinned);
    if (typeof onProjectsChanged === "function") onProjectsChanged();
    return next;
  });
  ipcMain.handle("projects:reorder", (_event, projects) => {
    const next = configStore.reorderProjects(projects);
    if (typeof onProjectsChanged === "function") onProjectsChanged();
    return next;
  });
}

function registerClipboardIpc({ ipcMain, clipboard, nativeImage }) {
  ipcMain.handle("clipboard:writeText", (_event, text) => {
    if (typeof text !== "string") return { ok: false };
    clipboard.writeText(text);
    return { ok: true };
  });
  ipcMain.handle("clipboard:readText", () => ({ ok: true, text: clipboard.readText() || "" }));
  registerResultHandler(ipcMain, "clipboard:writeMessage", (_event, payload) => {
    const { text, images, image } = payload || {};
    const imagePattern = /^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/]+={0,2}$/;
    if (typeof text !== "string" || !Array.isArray(images) || !images.length ||
        images.some((src) => typeof src !== "string" || !imagePattern.test(src))) {
      throw new Error("无效的图文消息");
    }
    const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>");
    const data = {
      text,
      html: `<div style="white-space:pre-wrap">${escaped}</div>` + images.map((src) => `<img src="${src}" alt="">`).join(""),
    };
    // HTML 保留全部原图；单图另写 PNG，供只接受图像的粘贴目标使用。
    if (image !== undefined) {
      if (images.length !== 1 || typeof image !== "string" || !image.startsWith("data:image/png;base64,") || !imagePattern.test(image)) {
        throw new Error("无效的剪贴板 PNG 图像");
      }
      data.image = nativeImage.createFromDataURL(image);
      if (data.image.isEmpty()) throw new Error("无法解码图像");
    }
    clipboard.write(data);
  });
}

function registerImageIpc({ ipcMain, clipboard, nativeImage, Menu, BrowserWindow, dialog, fs }) {
  registerResultHandler(ipcMain, "image:copy", (_event, dataUrl) => {
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,")) throw new Error("复制图像需要 PNG 数据");
    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) throw new Error("无法解码图像");
    clipboard.writeImage(image);
  });
  registerResultHandler(ipcMain, "image:save", async (event, dataUrl) => {
    const match = typeof dataUrl === "string" && /^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
    if (!match) throw new Error("无效或不支持的图像数据");
    const extension = match[1] === "jpeg" ? "jpg" : match[1];
    const result = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
      title: "图像另存为",
      defaultPath: `图像.${extension}`,
      filters: [{ name: "图像", extensions: [extension] }],
    });
    if (result.canceled) return { cancelled: true };
    await fs.promises.writeFile(result.filePath, Buffer.from(match[2], "base64"));
  });
  registerResultHandler(ipcMain, "image:contextMenu", (event) => new Promise((resolve) => {
    let action = null;
    const menu = Menu.buildFromTemplate([
      { label: "复制图像", click: () => { action = "copy"; } },
      { label: "图像另存为…", click: () => { action = "save"; } },
    ]);
    menu.popup({ window: BrowserWindow.fromWebContents(event.sender), callback: () => resolve({ action }) });
  }));
}

function registerAppIpc(deps) {
  registerInitIpc(deps);
  registerSystemProxyIpc(deps);
  registerFolderIpc(deps);
  registerWindowIpc(deps);
  registerProjectIpc(deps);
  registerClipboardIpc(deps);
  registerImageIpc(deps);
  registerNotificationIpc(deps);
}

module.exports = { registerAppIpc, resolveInitialCapabilities, isInstallationProject };
