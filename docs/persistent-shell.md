# 持久 Shell + 内置 Bash 运行时 设计与实施

状态：已实施并通过端到端验证（Windows / win32-x64）。

---

## 1. 问题与实测基线

Windows 上每条命令的固定开销（本机实测，Git for Windows + PowerShell 5.1）：

| 执行方式 | 单条命令固定开销 |
| --- | --- |
| `powershell.exe -NoProfile -Command` | ~140 ms |
| `cmd.exe /c` | ~23 ms |
| 系统 Git Bash `bash.exe -c` | ~30 ms |
| macOS/Linux 原生 `sh` | 个位数 ms（参照） |

两个根因：

1. **PowerShell 每条命令要加载一次 CLR**。pi 内核已固定走 Git Bash，但只有在用户装了
   Git for Windows 时才成立。
2. **每条工具调用都 spawn 一个新 shell 进程**
   （`vendor/pi/dist/core/tools/bash.js:50`：`spawn(shell, [...args, command])`），
   开销按命令条数线性累加。

另有一处硬伤：`desktop-tools.ts` 检测不到 Git Bash 时**直接禁用 bash 工具**，
没有 Git 的机器等于废掉一半能力。

两条线对应两个改动，都已完成：

- **内置 bash 运行时** —— 打包官方 PortableGit，拆封即用，同时作为持久 shell 的确定基座
- **持久 shell** —— 常驻 bash 复用，消除每条命令的进程启动

---

## 2. 架构

```
┌─ Electron 主进程 ──────────────────────────────────────────┐
│  src/main/bash-runtime.js                                  │
│    解析 <appRoot>/runtime/bash/<plat>（打包）              │
│      或 <appRoot>/vendor/bash/<plat>（开发）               │
│    getRpcEnvironment() 注入 PI_DESKTOP_BASH_* + PATH 前置  │
└──────────────────────────────────┬─────────────────────────┘
                                   │ env
┌─ pi CLI 进程（每个对话一个）──────▼─────────────────────────┐
│  desktop-tools.ts（extension）                             │
│    resolveBashPath()  → 内置优先，其次系统 Git for Windows  │
│    启动自检通过 → 持久 shell；失败 → 明确通知 + 独立 shell  │
│    createBashToolDefinition(cwd, { shellPath,              │
│        commandPrefix, operations })                        │
│  persistent-shell-core.js                                  │
│    ShellPool（2 槽位，懒创建，空闲 5 分钟回收）            │
│    PersistentShell（长驻 `bash -s` + stdout 哨兵协议）      │
└────────────────────────────────────────────────────────────┘
```

隔离边界：**一个 channel = 一个 pi CLI 进程 = 一个 ShellPool**。多对话之间零共享。

---

## 3. 内置 bash 运行时

### 3.1 选型

选 **PortableGit**（Git for Windows 官方便携版），不用 MinGit：

| 方案 | 下载 / 解压 | 结论 |
| --- | --- | --- |
| MinGit | 39 MB / 91 MB | 实测缺 `chmod` `tee` `which` `sleep` `tar` `gzip` `sha256sum` 等；补齐要再拉 117 MB 的 `Git-<ver>-64-bit.tar.bz2`，bz2 解压**超过 5 分钟**（bsdtar 实测），无法进构建流程 |
| MinGit BusyBox | ~25 MB | shell 是 ash，非 bash，agent 生成的 bash 语法会挂 |
| **PortableGit** | **59 MB / 351 MB → 裁到 247 MB** | 7z 自解压数秒完成，`usr/bin` 自带 248 个工具，含 `usr/bin/bash.exe` 与 git 2.55 |

PortableGit 是 7z SFX，命令行 `-o<相对目录> -y` 静默解压（已实测）。构建脚本把 `cwd`
设到父目录、只用相对路径，避开安装路径含空格时 7z 参数解析的不确定性。

### 3.2 裁剪

解压后删除非交互 agent shell 用不到的内容，351 MB → **247 MB**：

```
usr/share/vim, usr/share/mintty          (交互式编辑器/终端)
usr/bin/{vim,view,rvim,rview,ex}.exe     (同上)
mingw64/share/doc                        (文档)
mingw64/bin|libexec/{libSkiaSharp,av_libglesv2}.dll, scalar.exe   (GUI / 大仓库工具)
```

刻意**保留** perl（git 的部分子命令依赖）与 git-lfs。

删掉 vim 是有意的：`git commit` 不带 `-m` 时，缺 vim 会立刻报错，
比在非交互 shell 里挂起等输入更好。

### 3.3 `tools/bash-runtime.js`

接口对齐已有的 `tools/ssh-runtime.js`：

```js
ensureBashRuntime()   // 下载 → 校验 sha256/大小 → 7z 解压 → 裁剪 → 写 SOURCE.json
                      //   → 原子 rename 到 vendor/bash/<platform>-<arch>/
bashPath()            // vendor/bash/<plat>/usr/bin/bash.exe
gitPath()             // vendor/bash/<plat>/mingw64/bin/git.exe
isReady() / pathEntries() / platformDirName() / vendorDir()
```

- 校验和不符直接抛错，不降级
- 只固化了 `win32-x64`；其他平台返回 `{ available: false, reason }`，由调用方决定
- `require.main === module` 时可直接 `node tools/bash-runtime.js` 生成

### 3.4 打包

`tools/pack.js` 新增 `copyBashRuntime(appDir)`（与 `copySshRuntime` 平行），
产物在 `resources/app/runtime/bash/<platform>-<arch>/`。
`vendor/` 已在 `.gitignore` 中，不入库。

### 3.5 路径下发

不在 extension 里猜 `__dirname`，走已有的集中注入点 `src/main/main.js` 的
`getRpcEnvironment()`：

```js
getRpcEnvironment: () => ({
  ...systemProxyEnvironment(),
  ...bashRuntime.environment({ appRoot: APP_ROOT }),   // 新增
  ...sshManager.bridgeEnvironment(),
  ...
})
```

`environment()` 返回 `PI_DESKTOP_BASH_PATH` / `_GIT` / `_ROOT`，并把内置的
`usr/bin`、`mingw64/bin`、`cmd` **前置到 RPC 进程的 PATH**，使 shell 里的
`git` 与 coreutils 来自内置运行时。PATH 的键名跟随 `process.env` 原有大小写
（Windows 上 `Path` 与 `PATH` 同时存在时行为不确定）。

### 3.6 许可

PortableGit 内含 GPL-2.0（Git for Windows）与 GPL-3.0（bash / MSYS2 / coreutils）。
以独立进程调用属聚合，不要求开源 pi-desktop 自身；分发时需附许可证文本与源码获取方式。
`ensureBashRuntime()` 会写出 `SOURCE.json`（版本、下载地址、校验和、裁剪清单、
源码仓库链接），构建产物中另有 Git for Windows 自带的 `LICENSE.txt` 与
`usr/share/licenses`。本项目为开源项目，不涉及商业分发。

---

## 4. 持久 shell

### 4.1 接入点

`createBashToolDefinition(cwd, options)` 的 `options.operations` 是官方扩展点
（`vendor/pi/dist/core/tools/bash.d.ts` 的 `BashToolOptions.operations`）。
**没有改动 `vendor/pi`。**

### 4.2 接口契约

```ts
interface BashOperations {
  exec(command: string, cwd: string, options: {
    onData: (data: Buffer) => void;
    signal?: AbortSignal;
    timeout?: number;              // 秒
    env?: NodeJS.ProcessEnv;
  }): Promise<{ exitCode: number | null }>;
}
```

两条错误消息约定必须逐字匹配，上层据此生成用户可见文案：

- `throw new Error("aborted")` → `Command aborted`
- `throw new Error(\`timeout:${timeout}\`)` → `Command timed out after N seconds`

### 4.3 进程模型

- 每个 pi CLI 进程一个池，槽位上限默认 2（`size` 可配）
- 懒创建；空闲 5 分钟后回收
- 池满且无空闲 → FIFO 排队
- 为什么是 2：pi 一轮可并发多个 tool call，单 shell 会让并发命令交错输出、互抢 cwd；
   2 个覆盖绝大多数并发场景，最坏进程数 = `MAX_POOL` channel × 2

### 4.4 命令协议（已实测验证）

```js
spawn(bashPath, ["--norc", "--noprofile", "-s"], {
  cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
});
```

写入 stdin 的每一批内容：

```bash
cd -- '<posix-cwd>' 2>/dev/null
<command>
__pi_rc=$?
printf '%s:%s:%d\n' '<nonce>' '<seq>' "$__pi_rc"
```

> **fd3 方案已被实测否决**：Windows + MSYS2 下额外 pipe 无法继承，`printf ... >&3`
> 直接报 `Bad file descriptor`。Cygwin/MSYS 的 fd 表只覆盖 0/1/2，node `spawn` 建立的
> 额外 pipe 不进入 MSYS 的 fd 映射。改用 stdout 哨兵 + 流式剥离。

**哨兵不带前导换行**，用「整行以 `<nonce>:<seq>:<rc>` 结尾」识别并拆分：

```js
const pattern = new RegExp(`^(.*?)${nonce}:(\\d+):(\\d+)$`);
// 命令 printf 'x' 没有尾随换行时，收到的一行是 "x<nonce>:1:0"
// m[1] === "x" 是真实输出，照常转发；m[2]/m[3] 是 seq/rc
```

命令自身的重定向不影响哨兵：`cmd > file` 只作用于 `cmd` 那一行，哨兵是紧随其后的
独立语句，走自己的 stdout。不需要把整批命令包起来。

协议用例（原型与正式实现均验证）：

| 场景 | 结果 |
| --- | --- |
| `echo x > /tmp/f && cat /tmp/f` | 哨兵可达，rc 正确 |
| `printf 'no-newline'` | 输出与哨兵正确拆分 |
| `echo err >&2` | stderr 分流，rc 正确 |
| `if true; then echo multi; fi` | 多行结构 |
| 输出含 `<8位串>:1:0` 样式文本 | 不误判 |
| `definitely_not_a_command_xyz` | rc=127 |
| 哨兵被切成多个 chunk | 正确重组 |

唯一未覆盖的破坏方式：命令执行 `exec > file` 改变整个 shell 的 stdout，
哨兵会写进文件，表现为超时。这是罕见写法。

### 4.5 cwd 与 env 同步

- **cwd**：每条命令前强制 `cd -- '<posix-cwd>'`，不依赖 shell 残留。
  路径转换：`D:\a\b` → `D:/a/b`，`\\srv\share` → `//srv/share`，单引号按 POSIX 规则断开。
- **env**：池在 `acquire` 时比较 env 的规范化键值串，不一致就丢弃该 shell 重建。
  会话内 env 实际不变，不值得做逐变量 diff。

### 4.6 超时与取消

超时 / abort 的处理顺序是 **先 settle 再销毁**：

```js
finish(new Error(`timeout:${timeout}`));
this.destroy();
```

顺序反了会被 destroy 的「已被回收」错误覆盖掉，违反 4.2 的契约。
销毁采用 `taskkill /F /T /PID`（非 Windows 用进程组 SIGKILL）。

不做「只杀当前命令、保住 shell」：MSYS2 里精确定位当前命令的进程组不可靠，
而超时/取消是罕见路径，重建一个 30 ms 的 shell 最省且不会出错。
代码中以 `ponytail:` 风格的取舍记录。

**shell 意外退出**（`set -e`、`exit`、崩溃）：所有 pending 以
`Error("shell 意外退出（code N）：<stderr tail>")` 拒绝，该 shell 出池，下次 `exec`
自然新建。不做静默重试。

### 4.7 状态语义

- cwd 每条命令强制重设 → 确定
- 变量 / alias / `set -e` 残留 → 接受，与 Claude API 官方文档、OpenHands、Codex 一致
- 不加子 shell 包裹：OpenHands 为 `set -e` 做了包裹（其 PR #10821），代价是每条命令
  多一次 fork；这里选择让失败暴露并由池重建兜底

### 4.8 生命周期与清理

| 时机 | 动作 |
| --- | --- |
| `session_start` | 解析 bash → 启动自检 → 决定持久或独立 |
| `session_shutdown` | `dispose()`：杀所有 shell |
| 空闲超时 | 回收该 shell |
| pi 进程被强杀 | stdin 关闭 → `bash -s` 读到 EOF 自行退出（设计自带兜底） |

### 4.9 启动自检与开关

自检跑一条真实命令 `printf pi-persistent-shell`，校验输出与退出码，覆盖
spawn → 哨兵解析 → 退出码全链路。

- 通过 → 使用持久 shell
- 失败 → `ctx.ui.notify` 明确告知原因，本次会话改用
  `createLocalBashOperations({ shellPath })`。**不静默降级**
- `PI_DESKTOP_DISABLE_PERSISTENT_SHELL=1` 强制关闭（排查用），也用于 A/B 基准

非 Windows 平台不启用（macOS 上收益只有几毫秒，不值得引入新失败面）。

---

## 5. 文件清单

新增：

| 文件 | 职责 |
| --- | --- |
| `tools/bash-runtime.js` | 下载 / 校验 / 解压 / 裁剪 / 生成内置运行时 |
| `src/main/bash-runtime.js` | 运行时路径解析 + `environment()` |
| `src/main/extensions/persistent-shell-protocol.js` | 哨兵编解码、路径转换（纯函数） |
| `src/main/extensions/persistent-shell-core.js` | 单 shell、池、BashOperations 适配 |
| `test/persistent-shell.test.js` | 协议单测 + 真实 shell 集成测（19 项） |
| `test/bash-runtime.test.js` | 路径解析与 PATH 注入（8 项） |
| `test/rpc-persistent-shell-check.js` | 端到端检查（真实 Pi RPC 进程） |
| `test/rpc-shell-benchmark.js` | A/B 基准，非 CI 测试 |

修改：

| 文件 | 改动 |
| --- | --- |
| `src/main/extensions/desktop-tools.ts` | 注入 `operations`、启动自检、禁用开关、内置优先 |
| `src/main/extensions/desktop-tools-core.js` | 新增 `resolveBashPath`（内置优先于系统 Git） |
| `src/main/main.js` | `getRpcEnvironment()` 并入 `bashRuntime.environment()` |
| `tools/pack.js` | 新增 `copyBashRuntime` |
| `tools/node-runtime.js` | 导出 `download` 供 bash-runtime 复用 |
| `test/desktop-tools-extension.test.js` | 内置优先与回退的 3 项测试 |

---

## 6. 验证方式与结果

### 6.1 自动化测试

```
node --test test/persistent-shell.test.js test/bash-runtime.test.js
node --test test/desktop-tools-extension.test.js
```

36 项全部通过（含 `desktop tools extension loads through Pi`，确认 extension
能被 pi 真正加载）。全量 `node --test test/*.test.js`：759 tests / 743 pass，
失败的 10 项为改动前已存在（离线 pi 资产版本落后、部分测试未适配 `PI_TEST_ROOT`
隔离路径等），已用 `git stash` 对照确认。

### 6.2 端到端检查

```
node test/rpc-persistent-shell-check.js
```

启动隔离的真实 Pi RPC 进程（同样的 `--extension` 集合与 env 注入），结果：

```
bash: 5.3.15(2)-release (…\vendor\bash\win32-x64\usr\bin\bash.exe)
git: git version 2.55.0.windows.5          ← 内置运行时被 PATH 注入命中
reused pid: 1067                            ← 连续两条命令复用同一 shell
exit 7 -> shell 意外退出（code 7）          ← 退出码透传
exit code passthrough + recovery ok         ← shell 退出后自动重建
PASS
```

### 6.3 端到端基准

```
node test/rpc-shell-benchmark.js 30
```

走完整 Pi RPC 链路（含 IPC 与输出处理开销），每档 30 条命令：

| 命令 | 独立 shell | 持久 shell | 提速 |
| --- | --- | --- | --- |
| `true`（bash 内建） | 25.7 ms | **1.1 ms** | 23.5x |
| `echo hi`（bash 内建） | 26.4 ms | **1.0 ms** | 27.1x |
| `ls`（MSYS 外部命令） | 31.0 ms | 10.2 ms | 3.0x |
| `git status --porcelain` | 45.4 ms | 24.2 ms | 1.9x |

---

## 7. 已知取舍与风险

1. **收益上限**：MSYS2 没有真 `fork`，外部命令仍要付模拟 fork 的代价。
   持久 shell 只省掉 shell 自身的启动。想继续压缩 `ls` 那 10 ms 只能换掉 MSYS 外部工具
   （如 busybox-w32），会改变命令语义，不在本次范围。
2. **变量残留**：与旧的「每命令干净 shell」语义不同。cwd 已被强制重设，变量/alias 会残留。
   这是主流做法（Claude API 文档、OpenHands、Codex 均如此）。
3. **`set -e` 自杀**：不加子 shell 包裹，靠池重建兜底；错误消息会显示「shell 意外退出」。
   若实测发现触发频繁，再引入子 shell 包裹。
4. **内置 git 优先于系统 git**：`environment()` 只前置内置三个目录，系统 PATH 完整保留在后面。
   这样行为可控、可复现，但用户若依赖某个特定版本的 git 会看到 2.55。
   已通过 `PI_DESKTOP_DISABLE_PERSISTENT_SHELL` 之外的方式覆盖？—— 没有；
   如需切换可设置 `PI_DESKTOP_BASH_PATH` 指向系统 Git Bash。
5. **体积**：`vendor/bash/win32-x64` 解压后 247 MB，压缩后安装包增量约 80~90 MB。
6. **杀软**：`runtime/bash/` 下大量 exe 会被实时扫描，安装后建议对该目录加 Defender 排除。
7. **未覆盖场景**：命令执行 `exec > file` 会改变 shell 的 stdout，导致哨兵丢失并表现为超时；
   `set -e` / `exit` 依赖重建而非会话内恢复。
