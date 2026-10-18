"use strict";

const { registerNotificationIpc } = require("./notification-ipc");
const { registerResultHandler } = require("./ipc-result");

function registerInitIpc({ ipcMain, app, getStartupRecoveryResult, getStartupWarnings, loadConfig, resolvePiCli, getProjectState, appearanceStore, emptyProjectCwd, resolveStartupCwd, getAgentKernel, getAgentKernelStatus, sessionStorageResult, getSystemProxyEnabled, getSystemProxyUrl }) {
  ipcMain.handle("app:init", async () => {
    // 中断会话恢复完成前也要立即返回：结果带 pending 标记，完成后由 __restart_recovery__ 事件补发。
    const config = loadConfig();
    const cliPath = resolvePiCli();
    const projectState = getProjectState();
    const startupWarnings = typeof getStartupWarnings === "function" ? getStartupWarnings() : [];
    return {
      piFound: !!cliPath,
      ...(typeof getAgentKernel === "function" ? { agentKernel: getAgentKernel() } : {}),
      ...(typeof getAgentKernelStatus === "function" ? { agentKernelStatus: getAgentKernelStatus() } : {}),
      cliPath,
      cwd: resolveStartupCwd(),
      emptyProjectCwd,
      recentCwds: config.recentCwds || [],
      projects: projectState.projects,
      pinnedProjects: projectState.pinnedProjects,
      appearance: appearanceStore.getState({ includeImageData: false }),
      home: app.getPath("home"),
      versions: { electron: process.versions.electron, node: process.versions.node },
      restartRecovery: getStartupRecoveryResult(),
      systemProxyEnabled: typeof getSystemProxyEnabled === "function" && getSystemProxyEnabled(),
      systemProxyUrl: typeof getSystemProxyUrl === "function" ? getSystemProxyUrl() : null,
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
      return { ok: false, error: String(error && error.message ? error.message : error) };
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

function registerWindowIpc({ ipcMain, BrowserWindow, getWindow }) {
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
}

function registerProjectIpc({ ipcMain, configStore, getProjects, getProjectState }) {
  ipcMain.handle("projects:list", () => getProjects());
  ipcMain.handle("projects:state", () => getProjectState());
  ipcMain.handle("projects:add", (_event, project) => configStore.addProject(project));
  ipcMain.handle("projects:remove", (_event, project) => configStore.removeProject(project));
  ipcMain.handle("projects:setPinned", (_event, project, pinned) => configStore.setProjectPinned(project, !!pinned));
  ipcMain.handle("projects:reorder", (_event, projects) => configStore.reorderProjects(projects));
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

function registerKernelIpc({ ipcMain, getAgentKernel, saveAgentKernel, saveAgentPermissionMode, validateAgentKernel, channelManager }) {
  ipcMain.handle("agentKernel:get", () => getAgentKernel());
  ipcMain.handle("agentKernel:set", async (_event, config) => {
    try {
      const next = typeof validateAgentKernel === "function" ? validateAgentKernel(config) : config;
      const switched = await channelManager.switchKernel(next, { commit: () => saveAgentKernel(next) });
      if (switched?.cancelled) return { ok: true, cancelled: true, kernel: getAgentKernel() };
      return { ok: true, kernel: next, bundle: switched.bundle };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error), ...(error.stale ? { stale: true } : {}) };
    }
  });
  // 权限档位切换不重启内核：热下发给在跑的适配器并持久化。
  ipcMain.handle("agentKernel:setPermission", async (_event, value) => {
    if (typeof saveAgentPermissionMode !== "function") return { ok: false, error: "当前版本不支持权限档位设置" };
    try {
      return { ok: true, kernel: saveAgentPermissionMode(value) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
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

function registerDshIpc({ ipcMain, getDshStatus, saveDshPath, openDshWeb }) {
  ipcMain.handle("dsh:status", async () => {
    if (typeof getDshStatus !== "function") return { ok: false, error: "当前版本不支持 DeepSeek Harness" };
    try {
      return { ok: true, ...(await getDshStatus()) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
  ipcMain.handle("dsh:setPath", (_event, value) => {
    if (typeof saveDshPath !== "function") return { ok: false, error: "当前版本不支持 DeepSeek Harness" };
    try {
      return { ok: true, ...saveDshPath(value) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
  ipcMain.handle("dsh:openWeb", async () => {
    if (typeof openDshWeb !== "function") return { ok: false, error: "当前版本不支持 DeepSeek Harness" };
    try {
      return { ok: true, ...(await openDshWeb()) };
    } catch (error) {
      return { ok: false, error: String(error && error.message ? error.message : error) };
    }
  });
}

function registerAppIpc(deps) {
  registerInitIpc(deps);
  registerSystemProxyIpc(deps);
  registerFolderIpc(deps);
  registerWindowIpc(deps);
  registerProjectIpc(deps);
  registerClipboardIpc(deps);
  registerImageIpc(deps);
  registerKernelIpc(deps);
  registerDshIpc(deps);
  registerNotificationIpc(deps);
}

module.exports = { registerAppIpc };
