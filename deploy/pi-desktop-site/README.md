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

远程控制由桌面端主动连到 `/remote-ws`，手机通过桌面端显示的一次性二维码进入 `/remote/`。配对信息只放在 URL fragment（`#pair=...`）中，不会发送到服务器访问日志或 Referer；微信扫一扫会在微信内置网页中直接打开。中继只按随机会话 ID 转发 AES-GCM 密文，不保存消息、项目内容或配对密钥。桌面端只接受手机发送的提示、停止和当前 Pi 交互请求的响应，不会把手机页面变成通用终端。

生产环境必须在 HTTPS 反向代理之后使用：手机页面需要 HTTPS 才能使用 Web Crypto，桌面配置中的中继地址必须是 `wss://`，手机页面地址必须是 `https://`。当前 `compose.yaml` 暴露的 Nginx 仍监听 80，部署时应由现有 TLS 入口终结证书并转发到该容器；未配置 TLS 时远程控制会明确拒绝启动。

已有 Caddy 网关的服务器使用 `compose.caddy-gateway.yaml`，并设置 `PI_DESKTOP_CADDY_NETWORK` 为 Caddy 已加入的 Docker 网络。该清单不会监听宿主机端口；将 `caddy-remote-routes.caddyfile` 的 HTTPS 路由置于原站点的兜底 `handle` 之前即可发布 `/remote/` 和 `/remote-ws`。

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
