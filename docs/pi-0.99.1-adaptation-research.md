# PI Desktop 跟进新版 pi：适配调研与改进建议

调研日期：2026-09-30。目标：上游最新稳定版 `@earendil-works/pi-coding-agent@0.99.1`。

## 一、结论

**可以跟进，且不需要重写 Electron 桌面端。推荐先完成稳定 RPC 接口的语义适配，再采用原生 MCP、工具编排和模型运行时；不建议把实验性 client/server 协议直接换成生产后端。**

当前不是“还没升级内核”，而是“内核已自动升级，桌面端的功能与兼容性基线尚未完全同步”：

| 核查项 | 实际情况 |
| --- | --- |
| 上游 npm `latest` | `0.99.1`，与 GitHub 最新 Release 一致 |
| 最新 Release | `v0.99.1`，2026-09-29 发布 |
| 本地 `vendor/pi/package.json` | 已是 `0.99.1` |
| 应用工作区 `package.json` | `1.5.21`；调研时 HEAD 为 `b78489b` |
| 离线资产 | 实际存在 `assets/pi-runtime-v0.87.1-win32-x64.tar.gz`；README 仍写 `0.86.1` |
| 当前 Pi 接入 | `PiAdapter` 启动子进程，通过 stdin/stdout JSONL RPC 接入 |
| 多内核边界 | 已有 `createAgentAdapter()`，同时接入 Pi、Codex、DeepSeek Harness |
| Node 要求 | 上游要求 `>=22.19.0`；项目便携 Node 默认 `24.11.0`，本次测试 Node 为 `22.20.0` |

调研未修改应用实现、用户配置或实际 `vendor/pi`。原有 `package.json`、`release-notes.js` 未提交改动保留。

## 二、架构大更新应拆成三条线理解

### 1. 稳定应用接口：SDK 与 RPC 仍然有效

`AgentSessionRuntime` 负责新建、切换、fork、导入时替换活动 `AgentSession` 并重建 cwd 相关服务。直接用 SDK 的应用必须重绑订阅，不能继续使用旧 session/context。

本项目通过 RPC 调用 `new_session`、`switch_session`、`fork`，这些内部重建由 pi 负责。因此，**上游拆分 session/runtime 不等于桌面端必须改成 SDK，也不等于要废弃进程池。**

`0.80.8` 起 `ModelRuntime` 成为模型与认证的统一 SDK 入口；扩展侧仍保留同步 `ctx.modelRegistry` 兼容接口。本项目 `codex-account.js` 已使用 `ModelRuntime.create()`，不是完全停留在旧架构。

### 2. 新持久化 Harness：不能与 CLI 会话格式混为一谈

`0.84.0` 引入 pi-agent-core 的 v4 lane-based `Session` / `SessionStorage` / `SessionRepo`，支持持久操作记录、全局事实、共享序号和按树划分的 lane。

但 `0.99.1` 的 coding-agent SDK/RPC 仍使用 `SessionManager`；官方 CLI 会话格式文档仍定义 **v3 JSONL + id/parentId 树**。

所以不应把当前所有 `.jsonl` 文件强行转换为 Harness v4，更不应仅因“新架构”重写 `sessions.js`、搜索、分页、归档和手机会话索引。

### 3. 新 client/server：有方向价值，但不是本次生产迁移目标

上游 `pi-client` / `pi-server` 的服务路由、Chord 状态订阅、多 presentation attachment，以及 `{ serverId, sessionId, attachmentId }` 地址机制，有助于未来多窗口和多个客户端共享一个后台会话。

不过官方仍标注 experimental。`0.85.1` 的修复明确把 coding-agent 的实验 `client` / `experimental/plugin` 子路径及 server/client 命令限制为源码方式使用；当前 npm 包 exports 也只有这些子路径的 `source` 条件，没有普通运行时 `import` 入口。

**npm 包中出现名称或源码说明，不代表普通 Electron 产品可以稳定依赖它。** 现有手机 E2EE、中继、重连和后台挂载不应因此重写。新 Unix 传输也不负责实现认证策略，不会自动替代本项目的安全措施。

## 三、本次实际验证与边界

通过 `test_run` 在隔离 HOME、Pi 配置、会话和临时目录中执行，未使用真实模型密钥、未发送付费提示词。

1. 以下 7 个测试文件共 **55 项通过**：

   ```text
   test/pi-rpc-smoke.test.js
   test/context-meter-extension.test.js
   test/desktop-tools-extension.test.js
   test/session-history.test.js
   test/usage-store.test.js
   test/usage-records.test.js
   test/rpc-lifecycle.test.js
   ```

   其中真实子进程 `get_state` 冒烟通过，但该测试关闭了扩展。

2. 单独通过 Pi loader 加载桌面端 **11 个内置扩展，11/11 成功，无加载错误**。
3. 把补丁涉及的目标文件复制到 `PI_TEST_ARTIFACT_DIR`，在副本上检查 **5 个补丁均返回 `ok: true, applied: false`**，说明当前运行时已有相应幂等标记。
4. 核查到 `ModelRuntime`、`SessionManager`、`createAgentSessionRuntime`、`createCodemodeExtension`、`createMcpExtension`、`createToolSearchExtension`、`RpcClient` 均存在公开导出。

复跑测试命令：

```bash
node --test test/pi-rpc-smoke.test.js test/context-meter-extension.test.js test/desktop-tools-extension.test.js test/session-history.test.js test/usage-store.test.js test/usage-records.test.js test/rpc-lifecycle.test.js
```

**这些结果证明基础接入可用，不等于全功能适配完成。** 未做完整 UI、WSL/macOS、真实 OAuth、供应商多轮对话、生图或 MCP 服务端验收；补丁标记检查不等于补丁行为验证，也不证明补丁能应用到下一份干净上游包。

## 四、P0：发布下一版前应处理

### 1. 将“无条件追 latest”改成“验证后更新”

涉及：`tools/pi-runtime.js`、`tools/pi-runtime-worker.js`、`src/main/runtime-ipc.js`。

当前后台更新直接追 npm `latest`，健康检查主要是 `--version`。`swapPiDir()` 换入候选后会删除备份，补丁不匹配只记录 skipped，不阻止候选进入生产。

建议复用已有暂存目录、更新锁与原子替换，不另建复杂更新系统：

- 产品发布固定经过验收的 Pi 精确版本；未验证版本只提示，不自动替换。
- 在暂存候选上完成 Node engines、RPC `get_state`、11 个扩展加载、关键补丁行为检查后再切换。
- 区分“上游已原生解决、不再需要补丁”和“必要补丁失效”，后者应阻止更新。
- 候选通过最终启动验证后再删除旧版；在线失败不应无提示降级到更旧的离线种子。
- 等全部相关频道空闲后切换目录，避免旧进程后续懒加载新版本文件；确实需要边运行边升级时，再采用版本目录保留机制。
- 设置面板显示应用版本、Pi 版本、Node 版本、更新来源与兼容检查状态。

这是最重要的改进：**让内核更新速度服从产品兼容性，而不是让用户替我们验收上游 breaking changes。**

### 2. 正确消费新版 `data.disposition`

涉及：`src/main/channel-manager.js`、`src/renderer/composer.js`、`src/renderer/chat-events.js`。

`0.99.0` 后 `prompt` 成功响应区分 `started`、`queued`、`handled`。`steer` / `follow_up` 区分 `queued`、`handled`。扩展消化了输入时，不能假设随后一定有 `agent_start` / `agent_settled`。

目前 `executeChannelCommand()` 对 prompt 先设置 `promptPending`，成功后没有按 disposition 收尾，主要依靠事件或 10 秒超时。普通本地扩展命令因此有可能显示多余的启动态；扩展自行启动的独立工作则应继续以真实事件为准。

建议：

- `handled`：若未观察到真实 run，及时清理该次输入的 pending/checkpoint，不等待不存在的完成事件。
- `queued`：显示已排队，不当成新 run 已开始。
- `started`：等待真实生命周期；保留响应与快速事件先后竞态保护。
- 缺少 disposition 的旧 Pi/Codex/DSH 响应保持兼容，不强制套用 Pi 新字段。

### 3. 审核远程压缩补丁的上下文来源

涉及：`tools/pi-codex-compaction-patch.js`、`src/main/extensions/codex-remote-compaction.ts`。

`0.87.0` 起 `SessionManager` 是模型上下文的权威来源。每次请求前通过 session projection 重建上下文，直接赋值 `session.agent.state.messages` 不再替换未来请求历史。

现有补丁仍注入 `_reloadRemoteCompactionContext()`，并直接赋值 `agent.state.messages`。该刷新路径应移除或改用公开 `refreshContext()`；真正的上下文变化应持久化在 SessionManager 中，并保留 projection 的 `context_edit` 语义。

这里是**已确认的旧调用方式与新契约不一致**，不是本次已经证实“远程压缩整体失效”：当前补丁也改了 `buildContextEntries()`，不能仅凭赋值语句宣布整条功能坏了。

必须补充跨供应商切换、压缩后恢复、retain-none 压缩、context edit、取消和重试的行为测试。`context` / `context_with_system` 也应分清职责，不能过滤掉新版 transcript 中的 prompt/tool system messages。

### 4. 为嵌套工具事件和新增 usage 留出正确展示与计费

涉及：`src/renderer/chat-events.js`、`src/main/session-history.js`、`src/main/usage.js`、`src/main/usage-records.js`、`native/`。

新 `ctx.executeTool()` / codemode 子调用带 `parentToolCallId`。当前工具事件处理没有父子关联，会按普通平级工具记录处理。上游子调用不产生独立 transcript tool-result，重启后只在父结果中保留有界 `nestedCalls`。

建议：

- 子调用归入父工具的折叠列表，保留并行执行状态，不让一个子调用结束就把整个频道错误地当成已无工具工作。
- 历史恢复使用 `nestedCalls` 的名称、参数、状态、耗时摘要；它不包含完整结果，且可能截断。除非确有需求，不另建全量输出日志。
- 父工具 `usage` 已聚合嵌套结果，不能再加一次子调用费用。
- `usage.js` 的持久化解析目前只统计 message、compaction、branch_summary，未消费新的 `type: "usage"`；应计入 `cache_warm` 等操作，容忍未知 `kind`。
- JS 与 Rust 原生解析器、缓存 schema 一起更新，避免大文件走 native 后统计口径变回旧版。

## 五、P1：最值得跟进的新能力

### 1. 原生 MCP + codemode，先做可切换迁移

`0.99.0` 内置 MCP、codemode、tool_search。配置来自全局或已信任项目的 `mcp.json`，支持 stdio、streamable HTTP、OAuth、工具动态变更及 exposure 控制。

建议扩展管理器增加“内置资源”和“MCP 服务”入口，支持 `builtin:*`、启停、连接状态、重连、登录、来源与工具暴露方式。现有管理器主要扫描文件，不能完整代表新版内置能力。

注意迁移边界：

- 当前运行环境的 `pi-mcp-adapter` 如果注册 `/mcp`，会替换内置 MCP。应让用户明确选择一种实现，不能默认两套同时连接。
- 原生 MCP **不支持旧 SSE 传输，也不渲染 MCP Apps**；已有相关需求的用户先保留旧适配器。
- 先做配置导入预览、备份和服务逐项验证，不直接删旧插件或改认证文件。
- RPC 下 `/mcp` 是文本状态/操作入口，不是自动出现完整 TUI 管理器；桌面管理页仍需自己提供。

### 2. 为桌面工具补充结构化结果和暴露策略

涉及：`src/main/extensions/*-tools.ts`。

为数据库 schema/query、目录、浏览器诊断等数据型工具提供 `outputSchema` + `structuredContent`。保留简洁 `content` 给模型展示，避免 codemode 脚本反复解析自然语言。

按真实使用频率配置 direct / deferred / codemode，减少默认工具定义占用。依赖人工确认或编排其他工具的工具可评估 `model-only`，但暴露方式不是权限控制。

顺便统一内置扩展的包名与类型来源：`vision-tools.ts` 仍使用 `@mariozechner/pi-coding-agent`、`@sinclair/typebox`。当前 loader 有兼容别名，所以本次仍能成功加载；应渐进改为 `@earendil-works/*` 和 `typebox`，并避免新代码依赖 pi-ai 的旧全局 compat API。无需为此重写已正常工作的扩展。

**安全不能靠“从 active tools 隐藏”实现**：codemode/deferred 工具可能仍可被程序化调用；禁用应走 hidden 或明确的 tool pipeline 守卫。嵌套调用也必须经过已有浏览器响应体/Trace 确认、数据库只读、SSH 文件访问等守卫。MCP annotations 是未验证提示，不能视为可信授权。

### 3. 模型管理使用公开运行时，减少内部目录依赖

涉及：`src/main/provider-automation.js`、`src/main/models-store.js`、`src/renderer/provider-manager.js`、`src/main/image-generation.js`、`src/main/codex-account.js`。

- 模型目录不要长期依赖 `pi-ai/dist/models.generated.js` 内部路径；静态目录用 `providers/all` 的公开读取，实际已配置目录用 `ModelRuntime`。
- 区分 chat / image / classifier。同一个 provider/id 可以对应多种 operation，编辑查重不能永远只按 id。
- 图形表单保留并逐步暴露 `inputLimits.images.resize`、`promptCache`、sampling 和兼容字段；继续保留未展示字段。
- 增加 OpenAI “Sign in with ChatGPT” 登录方式，保留 `openai-codex` legacy 与历史凭据；不要混淆 Pi 内的 provider 和独立 Codex 内核。
- 为已经支持的生图供应商接入 `ModelRuntime.generateImages()`，统一认证和 headers。

**不能直接删除现有 `/images/generations` 实现**：本次版本的 pi-ai README 明确内置生图目前只支持 OpenRouter；项目现有 OpenAI Images 兼容端点仍需要保留，或注册对应 image provider 后再迁移。还应检查返回的 `stopReason: "error"`，不能只靠 Promise rejection 判断失败。

### 4. 把项目信任状态真正显示在桌面端

RPC 无内置交互信任提示，默认 ask 在没有决定时会跳过受保护项目资源，包括 `.pi/mcp.json`。不要为了“能加载项目插件”全局加 `--approve`。

建议在项目入口显示资源与信任状态，通过桌面确认保存 trust 决定，再加载项目扩展、设置、MCP。说明 project trust 只是资源加载门槛，不是工具沙箱；codemode 的 JavaScript 沙箱也不限制被调用工具的操作系统权限。

## 六、P2：可选改进，不要挡住基础适配

- **虚拟模型**：先兼容已安装 router 扩展；UI 区分“选定虚拟模型”和“实际回复模型”，成本与上下文限额按实际模型。暂不默认自动切模型，避免额外分类请求和缓存失效。
- **分支/历史**：利用 `get_entries` 的稳定 entry cursor、`leafId` 与 `get_tree`，先做轻量分支浏览。保留已有 40 条分页和懒加载，不用全量 RPC 替换大会话读取。
- **原始记录与模型上下文分离**：`context_edit` 只改未来请求，不改原始历史、导出、费用。UI 可以不展示结构条目，但不能把它们的语义丢掉，也不要把 system message 算成可见聊天分页条数。
- **上下文占用**：保留官方总量；系统/工具分段标为估算。codemode 的 loadout/隐藏声明会让“所有 active schemas”不再精确等于实际发送声明，不能把字符数/4 描述为精确 token。
- **诊断**：接入 opt-in provider stream 诊断，用 `responseId` 与扩展错误定位问题；默认不记录完整 payload、密钥或原始响应。
- **性能**：先测冷启动、常驻频道 RSS、模型目录刷新、长会话切换。原生编排能减少轮次的收益要实测，不预先宣称固定提速或省 token 百分比。

## 七、建议架构与实施顺序

继续保持：

```text
Electron renderer / 手机客户端
              ↓
现有 IPC、频道管理与内核适配边界
              ↓
PiAdapter → 独立 pi RPC 子进程
              ↓
上游 session/runtime/model 服务 + 桌面扩展
```

数据库、浏览器、SSH 等产品资源继续由主进程管理，经已有带认证的桥接提供服务。**不要把 SDK、扩展和模型密钥直接放到 renderer，也不要仅为赶上架构名词把整个 agent 塞入 Electron 主线程。**

| 阶段 | 交付内容 | 验收要求 |
| --- | --- | --- |
| A：稳定适配版本 | 锁定/门控 `0.99.1`，处理 disposition、上下文刷新、usage、嵌套事件；同步离线包与 README | 原功能不退化；候选失败不替换旧版；普通命令不假等待 |
| B：新版能力版本 | 原生 MCP 可切换迁移、结构化工具结果、模型目录/登录/生图渐进改造 | 旧配置与历史保留；确认与只读守卫不能绕过；无双重 MCP 连接 |
| C：按需求试验 | 虚拟模型、分支浏览；实验 client/server 独立 PoC | 有明确产品需求和测量收益；失败可回到 RPC |

如果 RPC 缺失的某项必要能力确实无法通过扩展实现，再在现有 PiAdapter 后面评估独立 SDK worker。此时必须使用 `AgentSessionRuntime`、替换后重绑订阅，并显式加载 MCP/codemode/tool-search 工厂；SDK 默认不会像 CLI 一样加载这些内置扩展。

## 八、补丁与入口的收敛建议

| 现有处理 | 建议 |
| --- | --- |
| `pi-session-persist-patch.js` | 上游 `0.99.0` 已原生修复首个用户输入落盘。对干净候选验收后移除；不能只凭版本说明立刻删除旧版兼容 |
| `pi-ai-reasoning-patch.js` | 保留真实 DeepSeek 同轮/跨轮契约测试；限制适用 provider，优先上游 API/config，避免泛化改写其他供应商 |
| `pi-abort-compaction-patch.js` | 当前正式 RPC 命令表未列该命令，先保留；评估公开扩展命令或上游贡献，不牺牲现有取消功能 |
| `pi-codex-compaction-patch.js` | 优先修正 canonical context 和旧赋值路径；逐步减少对 runner、session-manager、AI 内部转换器的文本改写 |
| `pi-responses-summary-patch.js` | 保留已验证的端点降级；尽量用公开请求 hook/provider 包装器与明确 compat 配置替代核心重写 |
| `pi-missing-deps.js` | `0.85.1` 已修复实验代码误发布；旧补装逻辑可按版本收窄，不能成为依赖实验 server 的理由 |
| CLI 与 SDK 入口 | 上游 `bin.pi` 已指向 `dist/bundle/cli.js`；本项目仍用 `dist/cli.js` 并在那里依赖补丁。不能盲换 bundle 而绕过补丁。先收敛必要补丁，再选择入口并测试 |

入口解析还需要分别表达 CLI 和 SDK 包根：当前 `codex-account.js` 从 CLI dirname 推导 `index.js`。本次版本的 bundle 目录确实也有 SDK `index.js`，不能据此断言改 CLI 就必然找不到模块；问题在于隐式依赖发布目录布局，而且可能切换到另一份未应用补丁的 bundled 实现。建议明确选择公开 SDK 入口并验证与 CLI 的行为一致，复用现有路径解析即可，不必增加通用插件框架。

## 九、适配验收清单

至少覆盖：

- 干净上游候选包、补丁后的候选包、打包版种子与离线恢复；失败时回滚。
- 普通 prompt、扩展命令 consumed、queued、取消、拒绝、快速完成与重试后 settled。
- 多项目后台运行、手机后台挂载、频道复用、fork 后模型和 cwd 一致。
- context edit、system/tool checkpoint、retain-none 压缩、恢复和跨供应商切换。
- codemode 并行/嵌套工具、失败与取消、摘要历史恢复；工具总费用不重复。
- `usage` entry、cache warming、JS/native、实时/落盘去重一致。
- MCP stdio/HTTP/OAuth、项目 trust、重复插件替换、断线与工具撤回。
- 图片模型切换、resize limits、原生与 OpenAI 兼容生图路径并存。
- Windows 原生、macOS、WSL 三类实际运行环境；Node 精确最低版本而非只比较 major。

优先扩充现有测试，不新建另一套测试框架。UI 检查使用隔离 `test_run(ui=true)` 的实际 CDP 端口与 `PI_TEST_ROOT` / `PI_TEST_ARTIFACT_DIR`，不写固定仓库输出或固定 C:/tmp。

## 十、一手资料

1. [最新稳定发布 v0.99.1](https://github.com/earendil-works/pi/releases/tag/v0.99.1)
2. [v0.99.0 发布说明：原生 MCP、codemode、新输入契约与模型能力](https://github.com/earendil-works/pi/releases/tag/v0.99.0)
3. [v0.84.0：新 Harness/session 架构及实验远程协议](https://github.com/earendil-works/pi/releases/tag/v0.84.0)
4. [v0.99.1 coding-agent CHANGELOG：0.80.8、0.85.1、0.87.0 迁移说明](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/CHANGELOG.md)
5. [稳定 SDK](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/docs/sdk.md) · [RPC](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/docs/rpc.md) · [RPC 命令](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/docs/rpc-commands.md)
6. [会话格式](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/docs/session-format.md) · [扩展契约](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/docs/extensions.md)
7. [原生 MCP](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/docs/mcp.md) · [项目安全与信任](https://github.com/earendil-works/pi/blob/v0.99.1/packages/coding-agent/docs/security.md)
8. [pi-ai：provider 集合、模型分类、生图限制与旧 API 迁移](https://github.com/earendil-works/pi/blob/v0.99.1/packages/ai/README.md)
9. [实验 pi-server](https://github.com/earendil-works/pi/blob/main/packages/server/README.md) · [实验 pi-client](https://github.com/earendil-works/pi/blob/main/packages/client/README.md)（main 是滚动开发分支，不作为生产兼容性承诺）

最终建议：**先把最新稳定内核变成“可验证、可回滚、语义正确”的产品依赖，再用新版能力减少自维护代码；不做没有产品收益的全栈重构。**
