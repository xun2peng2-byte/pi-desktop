# PI Desktop 下载与更新站

该目录提供一个独立的 Nginx 静态服务，包含：

- 产品介绍与 Windows、macOS 下载页面
- `GET /api/v1/release` 官网版本信息
- `GET /update/<平台-架构>/latest.json` 平台自动更新清单
- `/downloads/*` Windows 安装/绿色包与 macOS DMG/App ZIP
- `/update/*` Windows 增量更新包与 macOS 完整 App 更新包
- `GET /healthz` 容器健康检查
- `/remote/` 手机端远程控制页面，以及 `/remote-ws` 的无状态 WebSocket 中继

正式发布站现在由体检中心服务器（`175.16.7.116`）的 1panel 静态站点托管，发布流程见「一键发布」；
下面的容器、Nginx 与中继说明只用于自建 Nginx 部署和手机远程控制。

## 手机远程控制

桌面端主动连到 `/remote-ws`，手机通过桌面端显示的二维码进入 `/remote/`。配对信息只放在 URL fragment
（`#pair=...`）中，不会进入服务器访问日志或 Referer；微信扫一扫会在微信内置网页中直接打开。
中继只按随机会话 ID 转发 AES-GCM 密文，不保存消息、项目内容或配对密钥。

### 协议要点

- **会话清单**：桌面把所有频道（不只当前会话）的状态汇总成 `session_index` 下发，手机首屏据此渲染
  「待你确认 / 运行中 / 全部会话」。手机打开某个会话时发 `subscribe`，桌面**无头挂载**该会话并回
  `session_snapshot`，全程不改变桌面正在显示的会话。
- **增量与补齐**：桌面每条载荷带单调递增 `seq`，并保留最近 200 条 outbox。全量载荷（清单、快照）
  任何时候都能直接应用；增量（`events`、`command_result`）必须序号连续，出现空洞时手机发
  `resync {lastSeq}` 让桌面从最后一个连续序号补发。补发会重新加密，所以去重靠 `seq` 而不是信封 id。
- **命令白名单**：手机只能发 `prompt` / `abort` / `extension_ui_response` / `set_model` /
  `set_thinking_level`，且必须带目标会话文件，由桌面定向路由到对应频道。手机页面不是通用终端。
- **设备与撤销**：手机首次连接时上报设备标识并被登记，桌面弹窗可随时撤销；被撤销的设备命令立即被拒
  并收到 `revoked` 通知。需要彻底清场时重新配对，根密钥轮换后所有旧链接一次失效。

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

发布服务器是 `175.16.7.116` 上由 1panel 托管的静态站点，站点根目录默认为
`/opt/1panel/www/sites/175.16.7.116/index`（可用 `PI_SITE_REMOTE_ROOT` 指定其他站点目录）。
建站后用 1panel 终端执行一次授权，之后发布都走 SFTP 免密写入：

```bash
chown -R ubuntu:ubuntu /opt/1panel/www/sites/<站点目录>/index
```

在 PI Desktop 源码仓库的 Git 页面中，点击绿色“发布”主按钮会使用已保存的发布网站和 SSH 服务器配置，自动读取线上版本、提升本地 `package.json` 补丁版本，并立即运行构建和上传流程。未配置时主按钮只会打开发布设置，不会启动任务。旁边的下拉箭头可配置网站地址、SSH 连接、版本和更新说明；目标配置必须先保存。发布进度、脚本输出和最终结果会持续显示在应用内；同一时间全局只允许一个发布任务。

GUI 可选择任意已保存的 SSH 私钥或 SSH Agent 连接，密码认证连接不会出现在发布目标列表中。默认目标是 `http://175.16.7.116` 与 `ubuntu@175.16.7.116:1022`，已有对应连接时自动写入发布配置；旧版固定的 `http://154.217.241.240` 与 `root@154.217.241.240:22` 只用于迁移历史配置。私钥口令只在主进程解密，并通过发布子进程环境传递，不会发送到渲染页面、命令参数或日志。GUI 会复用应用内置的 Node、sshpass 和 OpenSSH 运行时，目标机器不需要全局 Node 或 SSH 工具。

主按钮固定以 `--update-only` 推送：只上传 `update/<平台-架构>/app-<版本>.zip`、平台 `latest.json` 和合并后的 `release.json`（同时写 `api/v1/release`），安装包与页面保留线上版本，不必每次重传整站。

命令行入口需要先在 `package.json` 提升当前平台版本，然后在对应构建机执行：

```bash
export PI_SITE_SSH_KEY="$HOME/.ssh/体检中心服务器.key"
pnpm publish:site -- --notes="本次更新说明" --update-only   # 只推更新包（与 GUI 相同，最快）
pnpm publish:site -- --notes="本次更新说明"                # 首次建站或更换安装包：整站上传
```

默认目标为 `http://175.16.7.116` 与 `ubuntu@175.16.7.116:1022`，可用 `PI_SITE_BASE_URL`、`PI_SITE_SSH_HOST`、
`PI_SITE_SSH_PORT`、`PI_SITE_SSH_USER`、`PI_SITE_SSH_KEY`、`PI_SITE_KNOWN_HOSTS`、`PI_SITE_REMOTE_ROOT`
覆盖；`PI_SITE_SSH_AUTH=key` 表示使用已加载密钥的 SSH Agent。不要把私钥或口令写进 `package.json`、命令参数或 `release.config.json`。

更新清单由 Ed25519 私钥签名。生产私钥默认读取
`~/.pi-desktop/update-signing-private.pem`，可通过 `PI_UPDATE_SIGNING_KEY` 指定安全挂载的同一私钥文件。
该私钥必须做离线加密备份并注入所有发布机，不能进入仓库、发布归档或日志；工具会验证它与客户端内置公钥匹配，不匹配时拒绝构建。

脚本会按顺序完成：

1. 运行全部 `test/*.test.js` 单元测试。
2. 生成当前平台的自包含应用和更新包。
3. Windows 使用 Inno Setup 生成安装程序；macOS 生成 DMG 并按环境配置签名、公证。
4. 生成官网发布目录、SHA-256 和更新清单。
5. SFTP 上传：`--update-only` 只传更新包与清单，否则整站上传（页面、安装包、更新包）。
6. 从公网校验 `api/v1/release`、`update/<平台-架构>/latest.json`。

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

默认发布目录为 `release/site/`，包含：

- Windows：Setup EXE、绿色 ZIP、应用文件更新 ZIP
- macOS：DMG、App ZIP、完整签名 App 更新 ZIP
- 平台清单：`update/<平台-架构>/latest.json`

## 服务器目录

1panel 静态站点根目录（默认 `/opt/1panel/www/sites/175.16.7.116/index`）：

```text
index.html  styles.css  app.js  release-notes.js
assets/
api/v1/release          # 页面读取的官网版本信息（release.json 的静态副本）
release.json
SHA256SUMS.txt
downloads/              # pi-desktop-setup-*.exe、pi-desktop-portable-*.zip、*.dmg、App ZIP
update/<平台-架构>/     # latest.json + app-<版本>.zip
```

站点由 1panel 的 OpenResty 直接托管静态文件，发布过程不重建容器、不改 Nginx 配置；上传先写 `.part` 再原子改名，
`--update-only` 不影响页面与安装包。


已有 Caddy 网关的独立远程控制部署目录为：

```text
/opt/pi-desktop-remote/
  compose.caddy-gateway.yaml
  nginx-remote.conf
  caddy-remote-routes.caddyfile
  remote-relay/
  site/remote/
```
