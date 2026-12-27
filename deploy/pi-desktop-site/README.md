# PI Desktop 下载与更新站

该目录提供一个独立的 Nginx 静态服务，包含：

- 产品介绍与 Windows、macOS 下载页面
- `GET /api/v1/release` 官网版本信息
- `GET /update/<平台-架构>/latest.json` 平台自动更新清单
- `/downloads/*` Windows 安装/绿色包与 macOS DMG/App ZIP
- `/update/*` Windows 增量更新包与 macOS 完整 App 更新包
- `GET /healthz` 容器健康检查
- `/remote/` 手机端远程控制页面，以及 `/remote-ws` 的无状态 WebSocket 中继

当前下载与自动更新由个人服务器提供，固定目标见 `tools/publish-targets.js`：

| 站点 | 地址 | SSH | 站点根目录 |
| --- | --- | --- | --- |
| 个人服务器 | `https://140.233.175.39/pi-desktop/` | `root@140.233.175.39:22` | `/var/www/pi-desktop`（现有 HTTPS Nginx） |

发布流程见「一键发布」；下面的容器、Nginx 与中继说明只用于自建 Nginx 部署和手机远程控制。

## 手机远程控制

个人服务器上的 [PI Remote 安卓版](https://140.233.175.39/pi-desktop/android/) 和网页端共用 PI Desktop 的配对入口。在「设置 → 模型与连接 → 远程连接 → PI 手机端」生成二维码，用安卓应用扫描或在手机浏览器中打开。配对信息位于 URL 片段中，网页读取后会清掉这个片段。请勿将二维码或完整链接发给他人。

Codex 官方连接独立使用本机 Codex CLI 的远程控制协议。官方配对、客户端管理和 SSH 入口不通过个人服务器。

### 个人站点

| 用途 | 地址或路径 |
| --- | --- |
| 安卓下载页 | `/pi-desktop/android/` |
| 安卓自动更新清单 | `/pi-desktop/android/latest.json` |
| 签名 APK 与校验文件 | `/pi-desktop/downloads/pi-remote-android-<版本>.apk` 和同名 `.sha256` |
| 手机网页 | `/pi-desktop/remote/` |
| 手机端与电脑的 WSS 连接 | `wss://140.233.175.39/pi-desktop/remote-ws` |
| 本机中继健康检查 | `http://127.0.0.1:18789/healthz` |

个人站点通过 `nginx-personal-download.conf` 将 WebSocket 请求转给仅监听回环地址的服务。服务单元见 `pi-desktop-remote-relay.service`。独立 Node.js 24 运行时和 `remote-relay/server.js` 分别部署在 `/opt/pi-desktop-remote/node`、`/opt/pi-desktop-remote/server.js`，服务由 systemd 的动态用户运行。更新服务后以 `systemctl is-active pi-desktop-remote-relay` 和本机健康检查确认结果。更新 Nginx 片段前先保存原件，运行 `nginx -t` 成功后再重载。

在 Windows 仓库根目录执行 `pnpm publish:android --notes="本次更新说明"` 发布安卓端。工具使用已保存的个人服务器密钥连接，依次校验 APK、校验文件和下载页，最后原子切换安卓更新清单。不会改动 `api/v1/release`、桌面自动更新清单或中继。桌面整站 SFTP 发布也会跳过安卓目录。签名、备份与分步发布见[安卓客户端说明](../../android/README.md)。网页端的静态资源放在 `site/remote/`，变更离线资源时同步增加 `sw.js` 中的缓存版本。

### 协议要点

- **电脑电源**。支持此功能的电脑会在加密的 `device_ready` 中携带 `screen`。手机通过 `screen_status` 读取状态，使用 `set_screen_mode`、布尔值 `enabled` 和最新的 `version` 修改设置。状态变动通过 `screen_state` 广播。模式跟随本次配对保存。只有 Windows 支持持续请求熄屏。键鼠或系统可短暂唤亮显示器，手机以 Windows 回报为准。
- **命令详情**。会话使用 `commands` 摘要和引用标识合并相邻操作。用户在对话内展开时，通过 `command_details` 传入本组 `refs`。仅允许已登记且已订阅该会话的手机请求。运行时更新摘要版本，已展开的条目按需刷新。临时响应携带目标设备 ID，不进入桌面补发队列或网页会话缓存。中继仍按常规缓存密文，同一配对共享密钥。网页和 APK 需配合新版电脑端使用，无需更新中继。
- **会话清单**：桌面把所有频道（不只当前会话）的状态汇总成 `session_index` 下发，手机首屏据此渲染
  「待你确认 / 运行中 / 全部会话」。手机打开某个会话时发 `subscribe`，桌面**无头挂载**该会话并回
  `session_snapshot`，全程不改变桌面正在显示的会话。
- **加密与增量**。中继按随机会话 ID 转发 AES-GCM 密文。每个会话在内存中保留不超过 200 条、4 MiB 的密文用于恢复传输。桌面端保留最多 200 条、12 MiB 的待补发数据。网页按 `epoch` 和 `seq` 请求补发，安卓端在断线后重新获取清单和快照。
- **命令范围**。手机可以向已知会话发送消息、补充指令、停止任务、处理交互、切换模型或思考强度、加载历史消息。项目选择、会话新建和项目内文件预览均经桌面校验。手机新建的会话不会改变桌面当前项目。
- **设备与撤销**。同一次配对的设备使用共享密钥。撤销、移除设备或停止远程控制时关闭当前配对，保留的其他设备也需要重新扫码。配对由桌面端的操作系统安全存储保护。无法保存加密密钥时只保留当前进程的配对。

### 推送

中继实现 RFC 8292 VAPID + RFC 8291 aes128gcm，纯 `node:crypto`，无第三方依赖。
桌面只发不含内容的唤醒信号（`approval` / `settled`），正文仍在端到端密文里。
配置方式：

```bash
VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_CONTACT=mailto:you@example.com docker compose up -d
```

未配置 VAPID 时降级为「页面在前台才有站内提醒」，功能不受影响。
推送订阅写入 `REMOTE_RELAY_STATE`（compose 中为命名卷 `remote-relay-state` 挂到 `/data`），
中继重启后手机仍能被唤醒；事件历史只在内存里，断线补齐由桌面 outbox 负责。

### 首屏与压缩

手机页在移动网络下的冷启动成本几乎全是脚本与样式的传输量，`nginx.conf` 已开启 gzip
（`text/css`、`application/javascript`、`application/manifest+json` 等）。自建反向代理替换该配置时
务必保留压缩，否则冷启动会明显变慢：本项目实测在四倍 CPU 降速与 4G 模拟下，开启压缩后
首次内容绘制从 380ms 降到 250ms 左右，清单可用时间从 880ms 降到 550ms 左右。

页面自身也按首屏裁剪：只有会话清单需要的脚本随首屏加载，Markdown 渲染与思考过滤在空闲时再取；
Service Worker 采用缓存优先加后台更新，二次打开约 40ms 就能看到内容。

### 部署要求

生产环境必须在 HTTPS 反向代理之后使用：手机页面需要 HTTPS 才能使用 Web Crypto、Service Worker
与推送，桌面配置中的中继地址必须是 `wss://`，手机页面地址必须是 `https://`。当前 `compose.yaml`
暴露的 Nginx 仍监听 80，部署时应由现有 TLS 入口终结证书并转发到该容器；未配置 TLS 时远程控制会明确拒绝启动。

已有 Caddy 网关的服务器使用 `compose.caddy-gateway.yaml`，并设置 `PI_DESKTOP_CADDY_NETWORK` 为 Caddy
已加入的 Docker 网络。该清单不会监听宿主机端口；将 `caddy-remote-routes.caddyfile` 的 HTTPS 路由置于
原站点的兜底 `handle` 之前即可发布 `/remote/` 和 `/remote-ws`。

## 一键发布

个人服务器的 HTTPS `server` 块包含 `nginx-personal-download.conf`，将 `/pi-desktop/` 映射到 `/var/www/pi-desktop`。
新安装包内置该站点的 `latest.json` 地址，更新包从同一站点下载。此前发行的安装包仍使用其构建时内置的地址。

在 PI Desktop 源码仓库的 Git 页面中，点击绿色“发布”主按钮会自动读取每个站点的线上版本、把本地 `package.json` 提升到高于所有站点的补丁版本，并立即构建、上传到选中的发布服务器。旁边的下拉箭头打开发布选项：每台服务器前有复选框，可以只发其中一台或两台都发，并显示地址、SSH 目标、线上版本和本次上传方式；也可以修改版本与更新说明。开始发布后，这次的勾选会保存为主按钮的默认选择（初始为全部服务器）。发布进度、脚本输出和最终结果会持续显示在应用内；同一时间全局只允许一个发布任务。

选中的服务器必须在 SSH 管理中有一条主机、端口、用户名完全一致的私钥或 SSH Agent 连接，没有连接的服务器不能勾选；密码认证连接不会被采用。只有选中服务器的线上版本读取失败才会阻止发布，发布版本必须高于选中服务器的线上版本。建议版本取所有服务器中的最高版本加一，只发一台时也不会和另一台出现同版本号、不同内容的包。私钥口令只在主进程解密，并通过发布子进程环境（`PI_SITE_TARGETS`）传递，不会发送到渲染页面、命令参数或日志。GUI 会复用应用内置的 Node、sshpass 和 OpenSSH 运行时，目标机器不需要全局 Node 或 SSH 工具。

主按钮固定以 `--update-only` 推送：已有当前平台安装包的站点只上传 `update/<平台-架构>/app-<版本>.zip`、平台 `latest.json` 和合并后的 `release.json`（同时写 `api/v1/release`），安装包与页面保留线上版本；线上还没有当前平台安装包的站点（新加入的发布服务器）会自动整站发布一次（页面、安装包、更新包），之后同样只推更新包。站点之间逐个上传，任一失败即停止；已成功的站点保持新版本，下次发布用更高的版本号补齐。

命令行入口需要先在 `package.json` 提升当前平台版本，然后在对应构建机执行：

```bash
pnpm publish:update --notes="本次更新说明" --target=personal # 只推更新包，当前平台首次发布时同时上传安装包
pnpm publish:site --notes="本次更新说明" --target=personal   # 更换安装包时整站发布
```

SSH 私钥默认取 `~/.ssh/个人服务器.key`。`PI_SITE_SSH_AUTH=key` 表示使用已加载密钥的 SSH Agent，`PI_SITE_KNOWN_HOSTS` 指定 known_hosts 文件。
旧的单站点变量 `PI_SITE_BASE_URL`、`PI_SITE_SSH_HOST`、`PI_SITE_SSH_PORT`、`PI_SITE_SSH_USER`、`PI_SITE_SSH_KEY`、`PI_SITE_REMOTE_ROOT`、`PI_SITE_VERIFY_URL`
（或对应的 `--base-url`、`--host` 等参数）任一出现时只发布一个站点，未指定的项沿用 `--target`（默认个人服务器）的配置。不要把私钥或口令写进 `package.json`、命令参数或 `release.config.json`。

更新清单由 Ed25519 私钥签名。生产私钥默认读取
`~/.pi-desktop/update-signing-private.pem`，可通过 `PI_UPDATE_SIGNING_KEY` 指定安全挂载的同一私钥文件。
该私钥必须做离线加密备份并注入所有发布机，不能进入仓库、发布归档或日志；工具会验证它与客户端内置公钥匹配，不匹配时拒绝构建。

脚本会按顺序完成：

1. 运行全部 `test/*.test.js` 单元测试。
2. 生成当前平台的自包含应用和更新包。
3. Windows 使用 Inno Setup 生成安装程序；macOS 生成 DMG 并按环境配置签名、公证。
4. 生成官网发布目录、SHA-256 和更新清单。
5. 按站点生成各自的 `release/site/<站点 id>/` 发布目录。
6. 逐个站点 SFTP 上传：`--update-only` 只传更新包与清单（没有安装包的站点整站），否则整站上传。
7. 从每个站点的公网地址校验 `api/v1/release`、`update/<平台-架构>/latest.json`。

### 风控边界

发布器同一时刻只启动一个 SSH 进程，固定 `ConnectionAttempts=1`、禁用密码和交互式认证，认证错误不会重试。
看到 `Permission denied (publickey)` 后应先检查私钥路径、文件权限和服务器授权，不要连续重跑。

历史归档发布（tar 写入服务器暂存区、由服务器脚本校验后切换目录并重建 Nginx 容器）保留在 `--archive-deploy` 下，
只用于旧服务器；该路径的断点续传、传输心跳与 `PI_DESKTOP_DEPLOY_OK` 验收规则不变。

### 分步执行

只构建、不连接服务器：

```bash
pnpm publish:site -- --build-only --notes="本次更新说明"
```

上传中断后可复用已有产物重跑同一条命令；`--deploy-only` 只适用于 `--archive-deploy` 的断点归档。

## 手动生成

需要排障时，可只生成本地产物：

```bash
node tools/pack.js --update \
  --update-url=http://175.16.7.116/update/darwin-arm64/latest.json \
  --zip --dmg
node deploy/pi-desktop-site/prepare-release.js \
  --base-url=http://175.16.7.116 \
  --notes="本次更新说明"
```

`prepare-release.js` 默认输出到 `release/site/`；发布脚本按站点输出到 `release/site/<站点 id>/`，包含：

- Windows：Setup EXE、绿色 ZIP、应用文件更新 ZIP
- macOS：DMG、App ZIP、完整签名 App 更新 ZIP
- 平台清单：`update/<平台-架构>/latest.json`

## 服务器目录

两个站点的根目录结构相同（体检中心 `/opt/1panel/www/sites/175.16.7.116/index`，阿里云 `/opt/pi-desktop-site/index`）：

```text
index.html  styles.css  app.js  release-notes.js
assets/
api/v1/release          # 页面读取的官网版本信息（release.json 的静态副本）
release.json
SHA256SUMS.txt
downloads/              # pi-desktop-setup-*.exe、pi-desktop-portable-*.zip、*.dmg、App ZIP
update/<平台-架构>/     # latest.json + app-<版本>.zip
```

体检中心由 1panel 的 OpenResty、阿里云由 `pi-desktop-download-site` 容器直接托管静态文件，发布过程不重建容器、不改 Nginx/Caddy 配置；
上传前用 SFTP 补齐缺失目录，文件先写 `.part` 再原子改名，`--update-only` 不影响页面与安装包。


已有 Caddy 网关的独立远程控制部署目录为：

```text
/opt/pi-desktop-remote/
  compose.caddy-gateway.yaml
  nginx-remote.conf
  caddy-remote-routes.caddyfile
  remote-relay/
  site/remote/
```
