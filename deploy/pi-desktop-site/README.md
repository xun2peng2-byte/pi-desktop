# PI Desktop 下载与更新站

该目录提供一个独立的 Nginx 静态服务，包含：

- 产品介绍与 Windows、macOS 下载页面
- `GET /api/v1/release` 官网版本信息
- `GET /update/<平台-架构>/latest.json` 平台自动更新清单
- `/downloads/*` Windows 安装/绿色包与 macOS DMG/App ZIP
- `/update/*` Windows 增量更新包与 macOS 完整 App 更新包
- `GET /healthz` 容器健康检查
- `/remote/` 手机端远程控制页面，以及 `/remote-ws` 的无状态 WebSocket 中继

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

在 PI Desktop 源码仓库的 Git 页面中，点击绿色“发布”主按钮会使用已保存的发布网站和 SSH 服务器配置，自动读取线上版本、提升本地 `package.json` 补丁版本，并立即运行完整构建和上传流程。未配置时主按钮只会打开发布设置，不会启动任务。旁边的下拉箭头可配置网站地址、SSH 连接、版本和更新说明；目标配置必须先保存。发布进度、脚本输出和最终结果会持续显示在应用内；同一时间全局只允许一个发布任务。

GUI 可选择任意已保存的 SSH 私钥或 SSH Agent 连接，密码认证连接不会出现在发布目标列表中。旧版固定的 `http://154.217.241.240` 与 `root@154.217.241.240:22` 会在已有对应连接时自动迁移为已保存配置。私钥口令只在主进程解密，并通过发布子进程环境传递，不会发送到渲染页面、命令参数或日志。GUI 会复用应用内置的 Node、sshpass 和 OpenSSH 运行时，目标机器不需要全局 Node 或 SSH 工具。

命令行入口需要先在 `package.json` 提升当前平台版本，然后在对应构建机执行：

```powershell
pnpm publish:site -- --notes="本次更新说明"
```

更新清单由 Ed25519 私钥签名。生产私钥默认读取
`~/.pi-desktop/update-signing-private.pem`，可通过 `PI_UPDATE_SIGNING_KEY` 指定安全挂载的同一私钥文件。
该私钥必须做离线加密备份并注入所有发布机，不能进入仓库、发布归档或日志；工具会验证它与客户端内置公钥匹配，不匹配时拒绝构建。

脚本会按顺序完成：

1. 运行全部 `test/*.test.js` 单元测试。
2. 生成当前平台的自包含应用和更新包。
3. Windows 使用 Inno Setup 生成安装程序；macOS 生成 DMG 并按环境配置签名、公证。
4. 生成官网发布目录、SHA-256 和更新清单。
5. 通过 SSH 把 tar 归档写入服务器暂存区；连接中断时按服务端确认的字节偏移续传。
6. 在服务器候选目录合并现有平台、校验品牌及全部文件 SHA-256，并运行 Nginx 配置检查。
7. 原子切换目录、重建容器并等待健康检查；失败时恢复上一版本。
8. 从公网验证当前平台版本、安装包 Range 响应和更新包 SHA-256。

命令行发布必须使用密钥认证：

```powershell
$env:PI_SITE_SSH_KEY = "$HOME\.ssh\pi-desktop-release"
pnpm publish:site -- --notes="本次更新说明"
```

也可以设置 `PI_SITE_SSH_AUTH=key` 并使用已加载密钥的 SSH Agent。不要把私钥或口令写进 `package.json`、命令参数或 `release.config.json`。

### 风控边界

发布器同一时刻只启动一个 SSH 进程。每个进程固定 `ConnectionAttempts=1`、禁用密码和交互式认证；认证错误不会重试。已认证连接因超时或重置而中断时，发布器最多进行八次有限退避重连，每次都先读取服务端已校验的归档偏移再续传，不会从头重复发送，也不会并发占用 SSH 通道。发布前后的版本和文件验证走公网 HTTP。

完整发布归档包含安装版和绿色版，当前约为 400 MB。本机测试、绿色包压缩和 Inno Setup 编译通常需要 4-6 分钟；上传耗时取决于本地上行带宽，例如 5 Mbps 约 11 分钟、10 Mbps 约 6 分钟。GUI 上传日志会显示实时 MiB/s、ETA、重连次数和服务端确认的续传百分比；明确的 SSH 断线会立即进入恢复流程，单条连接连续 5 分钟无进展也会被收敛。服务端每 15 秒返回传输心跳，完整归档必须通过大小和 SHA-256 校验后才会解压。服务端完成全部校验后会输出 `PI_DESKTOP_DEPLOY_OK`；若 Windows `sshpass` 此后仍不退出，发布器会在短暂宽限期后收敛包装进程并继续公网验收。

看到 `Permission denied (publickey)` 后应先检查私钥路径、文件权限和服务器授权，不要连续重跑。发布器不会对认证失败自动重试。

### 分步执行

只构建、不连接服务器：

```powershell
pnpm publish:site -- --build-only --notes="本次更新说明"
```

构建成功但部署因网络中断失败时，可复用已有产物和服务器上相同 SHA-256 的断点归档：

```powershell
pnpm publish:site -- --deploy-only
```

`--deploy-only` 仍遵守有限密钥重连策略。其他配置可通过 `PI_SITE_BASE_URL`、`PI_SITE_SSH_HOST`、`PI_SITE_SSH_PORT`、`PI_SITE_SSH_USER` 和 `PI_SITE_KNOWN_HOSTS` 覆盖。

## 手动生成

需要排障时，可只生成本地产物：

```bash
node tools/pack.js --update \
  --update-url=http://154.217.241.240/update/darwin-arm64/latest.json \
  --zip --dmg
node deploy/pi-desktop-site/prepare-release.js \
  --base-url=http://154.217.241.240 \
  --notes="本次更新说明"
```

默认发布目录为 `release/site/`，包含：

- Windows：Setup EXE、绿色 ZIP、应用文件更新 ZIP
- macOS：DMG、App ZIP、完整签名 App 更新 ZIP
- 平台清单：`update/<平台-架构>/latest.json`

## 服务器目录

```text
/opt/pi-desktop-site/
  compose.yaml
  nginx.conf
  deploy-release.sh
  site/
  releases/
    release.json
    SHA256SUMS.txt
    downloads/
    update/
      win32-x64/latest.json
      darwin-arm64/latest.json
```

当前服务器使用 `xiaoixaoword-nginx:latest`（Nginx 1.27.5）。发布脚本通过 `flock` 防止并发部署；每次发布只替换当前平台片段并保留另一个平台，候选目录只保留各平台最近三个不可变安装包和更新包。`release.json` 与平台 `latest.json` 只在候选目录全部校验通过后一起切换。

已有 Caddy 网关的独立远程控制部署目录为：

```text
/opt/pi-desktop-remote/
  compose.caddy-gateway.yaml
  nginx-remote.conf
  caddy-remote-routes.caddyfile
  remote-relay/
  site/remote/
```
