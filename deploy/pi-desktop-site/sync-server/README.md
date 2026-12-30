# PI Desktop 同步服务

服务端使用 Python 3.10+ 标准库，要求 `hashlib.scrypt` 可用。服务进程和管理员命令须使用同一系统用户和同一 `PI_SYNC_DATA`。该目录保存独立的 `sync.sqlite3`，不与墨阅共享账号或数据库。

## 运行与建号

将 `app.py`、`accounts.py`、`database.py` 放在同一目录。在该目录中，以服务用户运行以下命令。示例数据目录应位于网站静态文件目录之外，由服务用户独占读写。

```sh
export PI_SYNC_DATA=/var/lib/pi-desktop-sync
python3 app.py create-user
python3 app.py create-key
python3 app.py serve
```

- 账号只能在服务器执行 `create-user` 创建。账号名支持 2 至 32 个汉字、英文字母、数字、下划线或短横线，英文字母忽略大小写。交互输入密码长度为 15 至 128 个字符。
- 无人值守时，`create-user --generate-password` 从标准输入读取一行用户名，向标准输出写入一次性展示的随机密码。将输出直接送入私密存储，避免写入任务日志。命令退出码非零时创建失败。
- `create-key` 交互读取账号、密码和设备名，生成单台设备的登录密钥。也可在已登录的客户端通过密码创建、撤销其他设备密钥。退出登录撤销当前设备。密钥可被同一账号的多台设备复用，撤销会让所有使用该密钥的设备同时失去访问权限。
- `serve` 可省略。服务仅监听 `127.0.0.1`，默认端口 3456，通过 `PI_SYNC_PORT` 调整。HTTPS 反向代理应移除路径前缀，覆盖 `X-Real-IP` 为真实来源地址，转发 `Authorization`、`Content-Type`、`Content-Encoding` 和请求长度。

## 个人服务器

站点使用 [systemd 单元](../pi-desktop-sync.service) 和 [Nginx 片段](../nginx-personal-download.conf) 中的 `/pi-desktop/sync/` 路由。三个 Python 模块安装在 `/opt/pi-desktop-sync/`，由 root 管理。系统用户 `pi-desktop-sync` 无登录 shell，systemd 为它创建权限 0700 的 `/var/lib/pi-desktop-sync`。更新前备份数据库和当前文件，替换代码后重启同步单元。改动 Nginx 时先用 `nginx -t` 验证再重载。

管理员通过 SSH 进入服务器后执行以下命令。前两条为交互式建号和单独签发设备密钥，按需运行。

```sh
cd /opt/pi-desktop-sync
runuser -u pi-desktop-sync -- env PI_SYNC_DATA=/var/lib/pi-desktop-sync python3 -B app.py create-user
runuser -u pi-desktop-sync -- env PI_SYNC_DATA=/var/lib/pi-desktop-sync python3 -B app.py create-key
systemctl is-active pi-desktop-sync
curl --fail https://sub.superlower.bond/pi-desktop/sync/health
```

## 数据与运行限制

- 每台设备使用独立随机令牌，数据库仅存令牌摘要和带盐的 scrypt 口令派生值。同步正文以 gzip 压缩后存储，具备服务器文件读取权限的人可以查看正文。备份需使用 SQLite 在线备份接口或停服后完整备份数据目录。恢复过旧备份可能使已撤销的令牌恢复有效。
- 条目请求体在传输及解压后默认均不得超过 64 MiB，用 `PI_SYNC_ITEM_MIB` 调整，并同步调整 HTTPS 代理的正文上限。账号操作请求体上限为 4096 字节。请求过大返回 413，客户端保留未同步内容。
- 密码校验最多同时执行两次。五分钟内每个来源地址限 25 次、每个账号限 12 次验证尝试，包含登录和使用密码管理设备。超过限制返回 429。对应参数位于 `accounts.py` 的 `HASH_WORKERS`、`WINDOW_SECONDS`、`IP_ATTEMPTS` 和 `USER_ATTEMPTS`。
- 每个账号按版本递增，更新时以单条记录的旧版本做条件写入。版本冲突返回 409。删除记录后保留删除标记，以便长期离线的端识别删除。服务端不保存历史正文供回滚。

## 验证

从服务目录运行测试，仅使用临时目录、随机口令和回环地址。健康检查 `GET /health` 应返回 `{"ok":true,"registration":false}`。

```sh
python3 -c 'import subprocess, sys; subprocess.run([sys.executable, "-m", "unittest", "discover", "-v"], check=True, timeout=60)'
```


在仓库根目录执行 `timeout 60s node --test test/sync-*.test.js`，验证客户端和真实服务的增量同步、冲突、离线副本和设备撤销。使用安装了 Electron 运行时、系统安全存储可用的开发机运行 `pnpm smoke:sync` 可测试两个独立桌面客户端的登录、重启、导入和退出。macOS 测试需要当前用户的登录钥匙串，测试会话和 PI Desktop 配置均放在临时目录。
