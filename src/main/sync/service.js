// 管理桌面端登录、设备授权及单次同步生命周期。账号切换只在应用重新启动后生效。
"use strict";

const { loginTarget, deviceList, tokenValue, validId } = require("./connection");
const { synchronize, importLocal } = require("./engine");

const LOGIN = new Set(["login", "key"]);
const EXIT = new Set(["disconnect", "logout"]);

/** 校验主进程接收的表单字段，保留密码原文。 */
function required(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error("请输入" + label);
  return value;
}

/** 将服务端设备身份关联到已确认的服务器。只向安全存储提交令牌。 */
async function authenticate(deps, request) {
  const target = loginTarget(request);
  const client = deps.connect(target);
  const identity = target.token ? await client.request("/me") : await client.request("/login", {
    username: required(request.username, "账号"), password: required(request.password, "密码"),
    device: required(request.device, "设备名称"),
  });
  const id = validId(identity.id);
  const username = required(identity.username, "账号");
  const device = target.token ? deviceList(identity, id).find(entry => entry.current).label : request.device.trim();
  const token = tokenValue(target.token || identity.token);
  const secret = deps.codec.encrypt(JSON.stringify({ server: target.server, id, token }));
  return { server: target.server, id, username, device, secret, auto: true };
}

/** 解密并核对服务地址和账号，指针被错误修改时不能把设备密钥发给其他站点。 */
function authorizedClient(deps, account) {
  if (!account) throw new Error("请先登录同步账号");
  const target = JSON.parse(deps.codec.decrypt(account.secret));
  if (account.server !== target.server || account.id !== target.id) throw new Error("设备凭据和服务器不匹配");
  return deps.connect(target);
}

/** 汇总实际提交数量和暂缓原因，不把未处理的冲突显示为同步成功。 */
function summary(counts) {
  const lines = [`上传 ${counts.sent} 项，接收 ${counts.received} 项`];
  if (counts.imported !== undefined) lines.push(`从本机导入 ${counts.imported} 个会话`);
  if (counts.conflicts) lines.push(`已保留 ${counts.conflicts} 份冲突副本`);
  if (counts.pending) lines.push(`${counts.pending} 项待处理，请切换正在使用的会话后重新同步`);
  return lines.join("。");
}

/** 单进程共享控制器，在同一账号内串行提交会话和切换操作。 */
class SyncService {
  /** 注入存储、网络及窗口生命周期，当前进程不重载账号目录。 */
  constructor(deps) {
    this.deps = deps;
    this.account = deps.profile.account;
    this.busy = false;
    this.restarting = false;
    this.notice = "";
    this.error = "";
  }

  /** 只返回可公开给可信窗口的字段。 */
  status() {
    const { deps, account, busy, restarting, notice, error } = this;
    return {
      ok: true, connected: !!account, server: account?.server ?? deps.server, device: account?.device ?? deps.device,
      username: account?.username, auto: account?.auto === true, lastSync: deps.ledger?.position().synced,
      busy, restarting, notice, error,
    };
  }

  /** 在同一时刻只允许一个改动账号或本地数据的操作，最终状态广播到全部窗口。 */
  async exclusive(task) {
    if (this.busy || this.restarting) throw new Error("正在同步或切换账号，请稍后重试");
    this.busy = true;
    this.deps.broadcast(this.status());
    try {
      return await task();
    } finally {
      this.busy = false;
      this.deps.broadcast(this.status());
    }
  }

  /** 只在任务结束后切换空间。注销成功或明确离线断开后清除本机指针。 */
  async switchAccount(request) {
    const { deps, account } = this;
    if (LOGIN.has(request.action) === !!account) throw new Error("账号状态已变化，请重新打开设置");
    if (deps.running()) throw new Error("请先结束正在运行或等待确认的任务，再切换账号");
    if (request.action === "logout") await authorizedClient(deps, account).request("/logout", {});
    const next = LOGIN.has(request.action) ? await authenticate(deps, request) : null;
    deps.profile.save(next);
    this.restarting = true;
    deps.restart();
  }

  /** 在登录的账号内同步，所有失败都向设置页报告，部分落盘也刷新视图。 */
  async run(importing) {
    const { deps, account } = this;
    this.error = "";
    this.notice = "";
    try {
      const context = { ...deps, client: authorizedClient(deps, account) };
      const counts = importing ? await importLocal(context, deps.localSource()) : await synchronize(context);
      this.notice = summary(counts);
      if (counts.received || importing) deps.refresh();
    } catch (cause) {
      this.error = cause.message;
      deps.refresh();
      throw cause;
    }
  }

  /** 只有发起创建请求的窗口拿到一次性连接码。列表刷新失败仍返回已签发的密钥并给出错误。 */
  async manage(request) {
    const { deps, account } = this;
    const client = authorizedClient(deps, account);
    let code;
    if (request.action === "createKey") {
      const result = await client.request("/devices", {
        device: required(request.device, "设备名称"), password: required(request.password, "账号密码"),
      });
      code = account.server + "#" + tokenValue(result.token);
    }
    if (request.action === "revoke") {
      await client.request("/revoke", { id: validId(request.id), password: required(request.password, "账号密码") });
    }
    try {
      return { devices: deviceList(await client.request("/me"), account.id), code };
    } catch (cause) {
      if (!code) throw cause;
      return { code, error: "设备已创建，但列表刷新失败。" + cause.message };
    }
  }

  /** 只为当前账号更改定时同步开关，落盘成功后再通知窗口。 */
  setAuto(enabled) {
    if (typeof enabled !== "boolean") throw new Error("自动同步状态无效");
    const next = { ...this.account, auto: enabled };
    this.deps.profile.save(next);
    this.account = next;
    this.deps.broadcast(this.status());
  }

  /** 验证 IPC 动作，设备读取和关闭自动同步不必等网络任务结束。 */
  async dispatch(request) {
    const action = request?.action;
    if (this.restarting) throw new Error("正在切换账号");
    if (LOGIN.has(action) || EXIT.has(action)) return this.exclusive(() => this.switchAccount(request));
    if (!this.account) throw new Error("尚未登录同步账号");
    if (["run", "import"].includes(action)) return this.exclusive(() => this.run(action === "import"));
    if (["devices", "createKey", "revoke"].includes(action)) return this.manage(request);
    if (action === "auto") return this.setAuto(request.enabled);
    throw new Error("同步操作无效");
  }

  /** 将人工操作结果返回 IPC，自动同步的错误同时记录到主进程日志。 */
  async action(request) {
    try {
      const result = await this.dispatch(request);
      return { ...this.status(), ...result };
    } catch (cause) {
      return { ok: false, error: cause.message };
    }
  }

  /** 在空闲且用户允许时启动自动同步，调用者负责安排下一次触发。 */
  async tick() {
    if (!this.account?.auto || this.busy || this.restarting) return;
    const result = await this.action({ action: "run" });
    if (!result.ok) this.deps.log(result.error);
  }
}

module.exports = { SyncService };
