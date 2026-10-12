# Oracle 旧版客户端自动切换

本机兼容运行时已安装在 `/Users/mac/Library/Application Support/pi-desktop/db-drivers/oracle-legacy`。主进程代码更新后需要重启应用；无需更换应用架构或修改已保存密码。

## 使用与关闭

数据源默认启用「版本不兼容时自动使用已安装的旧版客户端」。优先使用原有 Thin / 手动 Thick 配置；仅遇到 `NJS-138`、`NJS-116`、`NJS-118`、`DPI-1047`、`DPI-1072` 或 `ORA-03134` 时切换。日志记录原错误码及切换行为。密码、权限、网络错误不触发兼容切换；兼容连接失败会显示原错误码和新错误。

在数据源设置中取消这个选项即可关闭（`oracleAutoLegacy: false`）。没有安装兼容运行时的机器仍报告原错误，不会偷偷下载，也不会改变其他数据源的客户端版本。

## 本机安装内容

| 组件 | 版本 | 来源及校验 |
| --- | --- | --- |
| Oracle Instant Client Basic x64 | 19.16.0.0.0 | [Oracle 官方 DMG](https://download.oracle.com/otn_software/mac/instantclient/1916000/instantclient-basic-macos.x64-19.16.0.0.0dbru.dmg)，POSIX cksum `3492761507`，85,282,660 字节；通过 `hdiutil verify` |
| Node.js macOS x64 | 22.23.3 | [Node 官方压缩包](https://nodejs.org/dist/v22.23.3/node-v22.23.3-darwin-x64.tar.gz)，SHA-256 `8a677b0219178efd6eb0e475457c4afb452b521a92f6e67845a73bd85727f2a8` |
| node-oracledb | 6.10.0 | npm 官方包，独立安装目录及 lockfile；包含 macOS x64 Thick 二进制 |

Apple Silicon 上使用本机已安装的 Rosetta 运行 x64 Node。Client 23 只能连接 Oracle 19+，Client 19 支持 Oracle 11.2+；node-oracledb 7 起不再附带 macOS x64 Thick 二进制，因此兼容进程单独使用 6.10，不降级主应用驱动。[官方兼容说明](https://node-oracledb.readthedocs.io/en/v6.10.0/user_guide/installation.html)

## 安装发现与隔离

应用读取 `<userData>/db-drivers/oracle-legacy/runtime.json`，其中 `node`、`driver`、`libDir` 分别是 Node 可执行文件、oracledb 模块目录、Instant Client 目录的绝对路径。三个路径必须存在；配置损坏会显式报错。

每个兼容连接拥有一个独立后台进程，不在主进程切换 OCI 版本。数据库凭据通过父子进程 IPC 传输，不进入命令行、环境变量或日志。SSH 隧道仍由主进程维护。兼容进程支持执行、提交、回滚、取消和关闭，保留日期、NUMBER 精度及中文 LOB；退出后不留下孤儿进程。

自动切换仅发生在建立连接阶段，不会为执行失败的 SQL 更换客户端并重放。取消勾选自动兼容或移走 `runtime.json` 可停用运行时，已打开的连接需断开后生效。

## 验证范围

初次 71 项回归未覆盖 Electron 与兼容 Node 的 V8 差异。随后已用真实 Electron 43.2.0（V8 15）到 x64 Node 22 的进程链复现：`advanced` IPC 在子进程报 `Unable to deserialize cloned data due to invalid or unsupported version` 后退出。

IPC 已改为跨版本 JSON，显式编码日期、Buffer、大整数和 undefined，业务对象不会与类型标签冲突。子进程退出错误同时附带 stderr 尾部，不再只显示退出码。新增 `test/oracle-legacy-electron-check.js` 专门验证真实 Electron → 指定 Node 的双向类型传输（数据库端为测试替身，不代表蓝山实连）。

修复后真实 Electron → x64 Node 的进程回归、72 项数据库相关测试及 ESLint 均通过。需要完整重启主应用，让父进程也加载新的 JSON 协议；只重新连接不会更新父进程内已缓存的模块。

真实连接检查脚本为 `test/oracle-legacy-live-check.js`，必须通过 `test_run` 运行并提供 `PI_ORACLE_CONFIG`（保存配置路径）、`PI_ORACLE_SOURCE`（数据源 ID）；可用 `PI_ORACLE_ELECTRON` 指定应用实际使用的 Electron。脚本只读版本、schema 和 DUAL 合成测试值，不写业务数据，不输出密码。`PI_ORACLE_MODE=thin` 验证 Thin 不兼容切换；`PI_ORACLE_MODE=high` 配合 `PI_ORACLE_HIGH_CLIENT` 验证高版本客户端不兼容切换。

本次真实登录检查停在隔离 Electron 的「系统凭据服务不可用」，没有绕过系统凭据保护或改写用户密码。蓝山实际连通性仍需在主应用重启加载新代码后验证。
