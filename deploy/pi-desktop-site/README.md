# PI Desktop 下载与更新站

该目录提供一个独立的 Nginx 静态服务，包含：

- 产品介绍与 Windows 下载页面
- `GET /api/v1/release` 官网版本信息
- `GET /update/latest.json` PI Desktop 现有自动更新清单
- `/downloads/*` 完整安装包与绿色包
- `/update/*` 增量更新包
- `GET /healthz` 容器健康检查

## 一键发布

在 PI Desktop 源码仓库的 Git 页面中，点击绿色“发布”主按钮会自动读取线上版本、提升本地 `package.json` 补丁版本，并立即运行完整构建和上传流程。旁边的下拉箭头可在启动前修改版本、更新说明或 SSH 连接。发布进度、脚本输出和最终结果会持续显示在应用内；同一时间全局只允许一个发布任务。

GUI 只接受目标精确为 `root@154.217.241.240:22` 且已保存密码的 SSH 连接。密码只在主进程解密，并通过发布子进程环境传递，不会发送到渲染页面、命令参数或日志。GUI 会复用应用内置的 Node、sshpass 和 OpenSSH 运行时，目标机器不需要全局 Node 或 SSH 工具。

命令行入口需要先在 `package.json` 提升补丁版本，然后执行：

```powershell
pnpm publish:site -- --notes="本次更新说明"
```

脚本会按顺序完成：

1. 运行全部 `test/*.test.js` 单元测试。
2. 生成自包含绿色包和增量更新包。
3. 使用 Inno Setup 生成安装程序。
4. 生成官网发布目录、SHA-256 和更新清单。
5. 通过一条 SSH 连接把 tar 流直接传给服务器。
6. 在服务器候选目录校验版本、品牌、三份文件大小与 SHA-256，并运行 Nginx 配置检查。
7. 原子切换目录、重建容器并等待健康检查；失败时恢复上一版本。
8. 从公网验证版本 API、安装包 Range/PE 文件头和增量包 SHA-256。

没有配置密钥或环境变量时，脚本会在终端隐藏输入 SSH 密码。密码仅通过 `SSHPASS` 子进程环境传递，不写入参数、仓库、配置文件或日志。

也可以使用密钥认证：

```powershell
$env:PI_SITE_SSH_KEY = "$HOME\.ssh\pi-desktop-release"
pnpm publish:site -- --notes="本次更新说明"
```

无人值守环境可临时设置 `PI_SITE_SSH_PASSWORD`，进程结束后应删除该环境变量。不要把密码写进 `package.json`、命令参数或 `release.config.json`。

### 风控边界

每次部署只启动一个 SSH 进程，因此只有一次 TCP 连接和一次认证。脚本固定 `ConnectionAttempts=1`、`NumberOfPasswordPrompts=1`，认证或网络失败后立即退出，不会自动重试。发布前后的版本和文件验证走公网 HTTP，不会产生 SSH 登录日志，也不会计入 Fail2ban。

完整发布归档包含安装版和绿色版，当前约为 400 MB。本机测试、绿色包压缩和 Inno Setup 编译通常需要 4-6 分钟；上传耗时取决于本地上行带宽，例如 5 Mbps 约 11 分钟、10 Mbps 约 6 分钟。GUI 上传日志会显示实时 MiB/s 和 ETA；若数据连续 45 秒没有写入 SSH 管道，脚本会终止该连接并报告远端错误，不会无限停在某个百分比。服务端完成全部校验后会输出 `PI_DESKTOP_DEPLOY_OK`；若 Windows `sshpass` 此后仍不退出，发布器会在短暂宽限期后收敛包装进程并继续公网验收。

看到 `Permission denied` 后应先检查凭据，不要连续重跑。当前服务器规则是 10 分钟内累计 5 条认证失败日志会封禁 1 小时；一次错误连接可能记录 password 与 keyboard-interactive 两条失败日志。

### 分步执行

只构建、不连接服务器：

```powershell
pnpm publish:site -- --build-only --notes="本次更新说明"
```

构建成功但部署因网络中断失败时，修复网络或凭据后复用已有产物：

```powershell
pnpm publish:site -- --deploy-only
```

`--deploy-only` 仍然只建立一条 SSH 连接，并且不会在同一次运行中重试。其他配置可通过 `PI_SITE_BASE_URL`、`PI_SITE_SSH_HOST`、`PI_SITE_SSH_PORT`、`PI_SITE_SSH_USER` 和 `PI_SITE_KNOWN_HOSTS` 覆盖。

## 手动生成

需要排障时，可只生成本地产物：

```powershell
node tools/pack.js --update --update-url=http://154.217.241.240/update/latest.json --zip
node deploy/pi-desktop-site/prepare-release.js `
  --base-url=http://154.217.241.240 `
  --notes="本次更新说明"
```

默认发布目录为 `release/site/`，包含：

- `release/pi-desktop-win32-x64.zip`
- `release/installer/pi-desktop-setup-<version>.exe`
- `release/update/app-<version>.zip`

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
```

当前服务器使用 `xiaoixaoword-nginx:latest`（Nginx 1.27.5）。发布脚本通过 `flock` 防止并发部署，旧版本不可变文件会保留在 `downloads/` 和 `update/` 中；`release.json` 与 `latest.json` 只在候选目录全部校验通过后一起切换。
