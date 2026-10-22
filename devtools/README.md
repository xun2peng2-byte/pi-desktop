# 开发者工作台（源码开发版专属）

启动 `pnpm workbench`，点击右上角 **DEV**（或 `Ctrl+Shift+F12`）会打开独立工作台窗口。重复点击会聚焦已有窗口。该模式不监听源码、不自动刷新/重启，也不自动打开 Chromium DevTools。`pnpm start` 不提供入口；`pnpm dev` 也提供工作台，但会保留原有热重载行为。
生产打包不复制 `devtools/`，并移除主进程入口、preload 桥和 renderer 加载代码；完整包与增量包共用此路径，打包校验发现残留会失败。

## 已实现的闭环

1. 填写需求、明确列出允许读取/修改的 1–12 个源码路径（新文件也要列出）。刷新并选择已有供应商模型。
2. 点击“生成研发提案”，确认把列出的源码发给该模型。独立 Node sidecar 复用 Pi `ModelRuntime`，不启动 Pi 会话，不加载扩展，不持有 shell/文件写入工具。
3. 审阅完整修改前后内容，点击“批准并执行”。原生确认框列出文件与检查步骤；Agent 不能替你批准。
4. 预检原文件 SHA-256 → 备份 → 写入 → ESLint → 单元测试 → 生产 renderer 构建 → 可选完整 ZIP 打包。任一步失败，停止后续步骤，保留现场，不自动重试修复。
5. 查看步骤日志、完整日志/构建产物路径及 SQLite 任务记录；“条件恢复源码”只恢复仍与本次写入完全一致的文件，拒绝覆盖后续编辑。新建文件恢复时移除。

也可点“仅验证代码”，不调用模型；经批准后使用同一条流水线。
不会自动 git commit/push、发布站点或上传产物，不修改现有聊天会话。

## Seep-Reverse-Lab 接入

工作台的 **Seep 工具 → 连接设置** 可从 [Seep-Reverse-Lab](https://github.com/angusdevgo/Seep-Reverse-Lab) 获取项目，默认放到应用 `userData/dev-workbench/seep-reverse-lab/`；也可选择已有的本地仓库。获取时只执行 `git clone --depth 1`，不会运行仓库内的安装脚本，也不会修改全局 Pi 提示词、扩展和 MCP 配置。

- **知识库**：切换到“知识库”，输入关键词后按 Enter。搜索结果与文档分栏显示，默认按 Markdown 阅读，也可切换源码、复制全文或代码块，无需 Python。
- **MCP 工具**：已配置的项目进入工具页时自动读取工具定义，也可手动刷新。参数根据工具定义生成表单，支持切换 JSON 和选择本地样本文件。按 Ctrl+Enter 或点击“运行工具”后才会调用；每次调用结束即关闭服务进程。输出可以复制或展开查看。
- **操作习惯**：Ctrl+K 聚焦当前工具筛选或知识库搜索，Alt+1–4 切换模块。窗口会记住上次模块，研发表单草稿保存在本机；Seep 参数和结果只在当前窗口保留。
- **依赖**：MCP 服务需要 Python 3.11+ 和 `mcp>=1.20,<1.29`。可在自己管理的 Python 环境执行 `python -m pip install "mcp>=1.20,<1.29"`，再在工作台选择该 Python。Radare2、JADX、Apktool 等依赖由 Seep 项目自身提供，实际可用性以其 `seep_status` 返回为准。
- **交给模型（全自动分析）**：设置 → 模型与连接 → “Seep 交给模型（开发）”开启后，pi 会话把同一个 Seep MCP 注册为 `seep` 服务（工具按需加载），模型按用户需求自主选择并调用工具，不再逐次确认。工具控制台的手动调用保留。
- **边界**：Seep 工具包括会执行外部程序或写入文件的能力；交给模型后由模型决定何时调用，直接在本机执行、没有沙箱，分析来路不明的样本请放到虚拟机里。不自动运行上游的全局安装流程，也不写全局 `mcp.json`。上游文档和提示词作为项目数据呈现，不作为 PI Desktop 的运行指令。

## metis-reverse 接入

设置 → 模型与连接 → “metis-reverse 逆向 MCP（开发）”。[Wholiver/metis-reverse](https://github.com/Wholiver/metis-reverse) 把 ELF/PE/Mach-O/APK/Electron/.NET 目标还原成可重新编译的源码树，提供 31 个 MCP 工具。与破限开关一样，只在源码运行期存在，打包时随 `devtools/` 与 `DEV_WORKBENCH` 段一起剥离。

- **获取**：“安装”执行 `git clone --depth 1` 到 `userData/dev-workbench/metis-reverse/`，再 `uv sync --frozen --no-dev`（首次约 1.5 分钟，`.venv` 约 700 MB；需要 git 与 uv，Python 3.12 由 uv 准备）。“目录…”可指向已有仓库。已有仓库只重新 sync、不 pull；要跟进上游，自己在仓库里 `git pull` 后点“重新同步”。
- **运行**：开启后每个 pi 会话经 `pi.registerMcpServer` 注册 `metis-reverse`，直接启动 `.venv` 里的 `metis-reverse mcp`（不经 uv/npx，冷启动不联网），工具按需加载（deferred，经 tool_search）。不写 `mcp.json`，打包版与普通 pi 看不到它；不要再对 pi 运行上游的 `metis-reverse-cli setup`，那会写进共用的 `mcp.json`。
- **技能**：“技能：开”时附带上游 SKILL.md。上游 frontmatter 没加引号，pi 的 YAML 解析会拒收；扩展在系统临时目录生成补好引号的副本（连同 `references/`），不改仓库。破限 strict 模式会丢掉技能列表，工具不受影响。
- **全自动**：31 个工具全部交给模型，包括会真实运行目标的 `run_differential_test` 与 `trace_function`（Frida），同样在本机执行、没有沙箱。
- **前提**：原生 MCP 与内置 tool-search 未停用（开启时检查）。Ghidra、JADX、ILSpy、clang 装了会自动用上。WSL 内核需要在 WSL 里对同一目录再 `uv sync` 一次（`.venv` 布局不同）。

## 与示意架构的对应及边界

| 层 | 本次实现 |
| --- | --- |
| 控制台 / Agent Host | 复用 Electron 界面，独立 Node 模型提案 sidecar；不再引入 Vue/FastAPI/LangGraph |
| 统一业务与策略网关 | `core.js`、`workspace.js`：固定工作区、文件白名单、结构化校验、审批、上下文上限、30 分钟租约 |
| 执行器 / 独立验证 | 固定 lint/test/build/pack；测试执行器隔离 HOME、凭据、会话、临时目录；生产构建检查入口裁剪 |
| 修改事务 | 原始内容及哈希留存，写入失败尝试条件恢复；验证失败不擅自恢复源码 |
| 证据 / Profile | SQLite 元数据 + 每任务 JSON/原文件备份 + 独立执行器产物目录；重启后活跃任务标为 interrupted，不自动续跑 |
| Watchdog | 取消、任务租约、各步骤超时、执行器进程树清理；活跃工作台任务阻止开发热重载 |
| 离线游戏静态研究 | 用户文件选择器授权 EXE/DLL；本地 SHA-256、PE machine/节表，哈希作为版本身份；仅元数据可加入 AI 上下文 |
| **尚未实现** | 内置 CDB/DbgEng、Win32 内存扫描/指针解析、游戏修改器生成/注入、行为与重启验证；Seep 与 metis-reverse 的 MCP 工具由上游仓库提供（Capstone/angr/Ghidra 反编译来自 metis-reverse），独立于本工作台的 PE 指纹 Worker |

**这不是完整的游戏外挂研发平台。** 离线 Profile 一律标记 `fingerprint-only` / `behaviorVerified: false`，不能当作已验证地址或修改器使用；不照搬图片中未经核实的命令。

## 执行与数据边界

- 当前仅操作本 PI Desktop 源码仓库，不支持任意项目或自定义命令。文件范围为 `src/`、`tools/`、`test/`、`docs/`、`devtools/` 与少量根目录文本；拒绝隐藏文件、越界、设备路径、ADS、链接与二进制。
- 每文件 256 KiB，合计 768 KiB，最多 12 个变更；单次模型输出最多 16K tokens、模型请求约 3 分钟；大需求需拆小。
- **不是 OS 安全沙箱**：批准后的测试和构建运行仓库代码，可访问本机资源。只在可信源码上执行，尤其要审阅测试及构建脚本。不要在文件树被不可信本地进程并发替换的环境使用。
- 单工作台任务串行，审批前要求聊天会话空闲；不锁住外部编辑器。哈希校验负责检测文件变化，不覆盖已有未提交工作。
- Windows/macOS 完整包沿用现有运行时准备逻辑，首次可能联网准备运行时。输出落到该步骤独立的 `PI_TEST_ARTIFACT_DIR/release`，不会覆盖仓库 `release/`；运行时缓存仍由现有打包器共享，因此不要另起并行打包。
- SQLite/备份位于应用 userData 的 `dev-workbench/`。日志和备份可能包含私有源码，不自动清理、不上传。可在任务结束且退出应用后手动归档/删除。硬退出后仅恢复记录，部分写入须按 `transaction.json` 人工核对。
- API Key/登录信息沿用供应商配置，仅后端使用，不经工作台 UI 传输。真实模型请求只由用户确认后触发。

## 验证

```sh
pnpm test:devtools
# 在 test_run 内执行（会启动隐藏的隔离 Electron；动态 CDP_PORT）
node test/dev-workbench-ui.js
# 无头 Chrome 交互验证（使用 fixture 工具，不运行真实分析）
node test/dev-workbench-ui-interactions.js
# 在 test_run 内执行生产渲染构建
node devtools/check.js build
```

单元测试使用 mock completion，UI 测试不发送模型请求、不批准源码写入或打包。它们不证明真实供应商和游戏行为已经端到端验证。
