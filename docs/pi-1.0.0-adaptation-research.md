# PI Desktop 跟进 Pi 1.0.0：更新内容与适配建议

调研日期：2026-10-02。目标：`@earendil-works/pi-coding-agent@1.0.0`（2026-10-01 发布）。当前验收基线 `0.99.1`，中间还有 `0.99.2`（2026-09-30）。

## 一、结论

**1.0.0 是一次"稳定化"发版，不是架构重写；桌面端可以低成本跟进。** RPC 协议文档（`docs/rpc.md`）与 0.99.1 逐字相同，`SessionManager` 源码未变，SDK 无破坏性 API 变化。真正需要处理的是：

1. 验收基线与离线资产从 `0.99.1` 改为 `1.0.0`；
2. 一个按版本号字面量判断的补丁在 1.0.0 上会误打；
3. 0.99.2 起 MCP 工具名 `-` → `_` 规范化、exposure 语义调整；
4. 1.0.0 会迁移 `mcp-auth.json` 的键，回退到旧内核会丢失 MCP 登录。

TUI 全屏默认、`quietStartup: "header"` 等只影响交互式 TUI，桌面端走 RPC，不受影响。

### 实施状态（2026-10-02）

| 项 | 状态 | 改动 |
| --- | --- | --- |
| P0-1 验收基线 | 已完成 | `tools/pi-compatibility.js`、测试、README；本地 `vendor/pi` 经安装器升级为 1.0.0 并通过自检 |
| P0-1 离线资产 | **待办** | 需在 Windows 上执行 `pnpm run build:pi-offline-asset` 生成 `assets/pi-runtime-v1.0.0-win32-x64.tar.gz` |
| P0-2 补丁判断 | 已完成 | `tools/pi-session-persist-patch.js` 按 `_hasConversation()` 特征识别原生修复 |
| P0-3 冒烟测试 | 已完成 | `test/pi-rpc-smoke.test.js` 支持 `PI_CLI_PATH` |
| P0-4 MCP 凭据 | 已完成 | `src/main/mcp-auth-compat.js`：新内核首次运行前备份为 `mcp-auth.json.pre-1.0.0`；退回旧内核时把键搬回 URL。启动时与内核更新维护窗口内调用 |
| P1-5/7 MCP 校验 | 已完成 | `validateMcp()` 按命名空间判冲突（含另一范围）、`auth` 仅全局且需 https/本机、新字段类型校验 |
| P1-6 MCP 页面 | 已完成 | exposure 中文标签（标注旧别名）、工具前缀、`description`、direct 提示 |
| P1-8 登录 | 不做 | 见第 8 节 |
| P2-9 生图下沉扩展 | 未做 | 现有路径可用，属优化 |
| P2-10 工具结果图片 | 已完成 | 工具块显示结果中的图片（png/jpeg/gif/webp，最多 4 张，校验 base64），实时、历史、懒加载三处一致 |

## 二、上游更新内容（0.99.1 → 1.0.0）

### 0.99.2

| 类别 | 内容 |
| --- | --- |
| MCP 暴露 | 默认 `codemode` 暴露的服务不再列入 `codemode` 描述、不再阻塞首个 prompt；改在系统提示 `mcp_servers` 段列出，脚本用 `searchTools()` / `describeNamespace()` 查找。`codemode-deferred` 变为 `codemode` 的别名 |
| MCP 命名 | **工具名与命名空间中的 `-` 统一替换为 `_`**（`mcp__my-server__x` → `mcp__my_server__x`）；仅 `-`/`_` 不同的服务名直接拒绝；同服务内冲突的工具名加哈希后缀 |
| MCP 配置 | 新增 `description`（`pi mcp add --description`）、`oauth.clientName`、`"auth": { "provider": "<provider>" }`（用 `/login` 凭据做 bearer，仅全局 `mcp.json` 和扩展可用，非 loopback 必须 https） |
| 认证 | Anthropic 工作负载身份联合（`ANTHROPIC_FEDERATION_RULE_ID` 等环境变量） |
| 工具 | `/reload` 会启用 `defaultTools` 中新增的工具 |
| 修复 | 扩展原生 provider 默认模型偶发失效；codemode `image()` 接受非法 base64 导致后续请求全部 400；长会话提交变慢；Anthropic strict tool schema（`minimum`/`maximum`）请求失败；`Retry-After` 无法解析时立即重试等 |

### 1.0.0

| 类别 | 内容 |
| --- | --- |
| TUI | 默认全屏（`tuiMode: "fullscreen"`）；`quietStartup` 支持 `"header"` |
| Codemode | 提示词 token 减少约 40%；错误信息给出恢复建议；`typeof tools.x` 探测须改为 `"x" in tools` |
| 生图 | codemode 新增 `models.generateImages()`；**扩展可调用 `ctx.modelRegistry.generateImages()`** |
| 登录 | `/login` 新增 Radius（顺带配置 Radius MCP）；Anthropic 新增 copy code 登录（浏览器在另一台机器时） |
| MCP OAuth | `oauth.authServerMetadataUrl`；RFC 9207 `iss` 校验；**凭据按"服务名 + URL"存储**，旧的仅按 URL 存的凭据迁移给第一个使用它的服务；`insufficient_scope` 补登录保留已授权 scope |
| CLI | `--provider` 不带 `--model` 改为报错（原来静默忽略） |
| 修复 | `tool_search` 加载的延迟 MCP 工具在 resume / `/reload` 后丢失；长消息内存占用降到约 1/5 等 |

依赖同步升到 `^1.0.0`（`pi-agent-core`、`pi-ai`、`pi-codemode`、`pi-mcp`、`pi-tui`、`chord`），Node 要求仍是 `>=22.19.0`，包 exports 未变（`client` / `experimental/plugin` 仍为 source-only）。

## 三、本次实际验证

在 scratchpad 中安装 1.0.0，隔离 HOME / agent 目录 / 会话目录，`PI_OFFLINE=1`，未使用真实凭据，未改动 `vendor/pi`。

| 检查 | 结果 |
| --- | --- |
| 5 个运行时补丁（`applyPiRuntimePatches`） | 全部 `ok: true, applied: true`；其中 session persist 属于误打，见 P0-2 |
| `tools/pi-candidate-check.mjs`（扩展加载、首条消息落盘、context edit、RPC `get_state`） | 通过：12/12 扩展、`rpc/persistence/contextEdit` 均为 true |
| 带全部桌面扩展的真实 RPC 子进程 | `get_state`、`get_commands` 成功，`desktop-branches` / `desktop-branch` 已注册，stderr 为空 |
| 11 个相关测试文件（`PI_CLI_PATH` 指向 1.0.0） | 69/69 通过 |

注意：`test/pi-rpc-smoke.test.js` 硬编码 `vendor/pi/dist/cli.js`，不读 `PI_CLI_PATH`，所以这一项实际仍在测 0.99.1。

未覆盖：真实模型多轮对话、OAuth 登录、MCP 服务端连接、生图、WSL/Windows 打包。

## 四、P0：切换到 1.0.0 前必须处理

### 1. 提升验收基线

- `tools/pi-compatibility.js:9`：`SUPPORTED_PI_VERSION = "1.0.0"`（`tools/pi-runtime.js` 的安装与离线资产文件名都从这里取）。
- 重新生成 `assets/pi-runtime-v1.0.0-win32-x64.tar.gz`（`pnpm run build:pi-offline-asset`）。
- 更新 `README.md:188`、`README.md:312` 的版本号。

### 2. 修正 session persist 补丁的"已原生修复"判断

`tools/pi-session-persist-patch.js:57` 只在 `version === "0.99.1"` 时跳过补丁。1.0.0 的 `_persist()` 已有原生 `_hasConversation()` 守卫，但因版本号不匹配，补丁走 `OLD_PATCHED_ANCHOR` 分支，在原生守卫前又插入一段等价的 `hasContent` 守卫。

当前行为等价、无害，但违反"已原生修复就不改上游"的原则，且下一版上游一旦调整 `_persist` 就可能产生冲突。建议改为特征检测：

```js
if (source.includes("_hasConversation()")) return { ok: true, applied: false, native: true };
```

这样也不需要每次发版都改版本号。其余 4 个补丁同样建议检查是否存在类似的版本字面量。

### 3. 冒烟测试支持候选内核

`test/pi-rpc-smoke.test.js:11` 改为优先使用 `PI_CLI_PATH`（与 `src/main/pi-path.js` 一致），否则升级验收时这一项永远测的是旧版本。

### 4. 保护 `mcp-auth.json`，避免回退后 MCP 掉登录

1.0.0 在服务首次加载时会把 `mcp-auth.json` 中的 `<url>` 键改为 `<namespace>|<url>`，并删除旧键（`dist/extensions/mcp/oauth.js:86-94`）。0.99.x 只按 URL 查找，所以 **1.0.0 运行过之后，再回退到 0.99.1（手动降级、离线种子兜底）会让所有 MCP OAuth 服务要求重新登录**。

`swapPiDir()` 的回滚只覆盖 `vendor/pi` 目录，不覆盖用户数据。建议：

- 首次以 1.0.0 启动前，备份 `<agentDir>/mcp-auth.json`（如 `mcp-auth.json.pre-1.0.0`）；
- 内核降级到 `<1.0.0` 时，提示并可从备份恢复。

## 五、P1：功能适配

### 5. MCP 工具名规范化（0.99.2）

- `src/main/pi-services.js:29` 的 `validateMcp()` 现在接受 `my-server` 和 `my_server` 同时存在，但 Pi 会拒绝其中一个。应在预览阶段提前报错：

  ```js
  const seen = new Map();
  for (const name of Object.keys(config.mcpServers)) {
    const key = name.replace(/-/g, "_");
    if (seen.has(key)) throw new Error(`${seen.get(key)} 与 ${name} 仅 -/_ 不同，Pi 会拒绝`);
    seen.set(key, name);
  }
  ```

- `src/main/extensions/desktop-integration.ts:38` 用 `startsWith("mcp__")` 判断 MCP 调用，不受影响。
- 历史会话、用量统计中带 `-` 的 MCP 工具名会和新名字分成两条，属于展示问题，可选做名称归一。

### 6. MCP exposure 语义变化

- `codemode-deferred` 仍是合法值（`pi-services.js:12` 不用改），但 UI 应标为"旧别名，等同 codemode"。
- 默认 `codemode` 暴露的服务改为后台连接、模型需要 `searchTools()` 才能发现。扩展管理器 MCP 页（`src/renderer/extension-manager.js:349`）的说明应提示：**需要模型直接看到的工具设为 `direct`**。
- "连接检测"不能假设会话开始时 MCP 已连上。

### 7. MCP 新配置字段

`validateMcp()` 不拦截未知字段，所以 `description`、`oauth.clientName`、`oauth.authServerMetadataUrl` 已经可以透传。建议补充：

- 项目范围（`.pi/mcp.json`）出现 `auth.provider` 时直接报错（Pi 只允许在全局配置里使用）；非 loopback 的 `http://` 配 `auth.provider` 也报错。
- MCP 列表行显示 `description`。

### 8. 登录：不适配

Pi 的 "Anthropic (Claude Pro/Max)" 登录使用 Claude 订阅 OAuth，并在请求中冒充 Claude Code 身份（`pi-ai/dist/auth/oauth/anthropic.js`、`api/anthropic-messages.js`）。这不是 Anthropic 官方支持的第三方接入方式，1.0 新增的 copy code 只是它的无头变体，**桌面端不接入**。Anthropic 继续使用 API Key（`ANTHROPIC_API_KEY`）或工作负载身份联合。Radius 登录暂不做。

## 六、P2：可选优化

### 9. 生图走扩展原生接口

`src/main/image-generation.js:118` 的 OpenRouter 原生路径目前是"扩展 → bridge → 主进程 `ModelRuntime.generateImages()`"。1.0.0 起扩展可直接调用 `ctx.modelRegistry.generateImages()`，使用会话凭据。可以评估把原生路径下沉到 `image-tools.ts`，减少一次 IPC 跳转，OpenAI Images 兼容路径保留。需要先确认这种调用方式下用量是否计入会话费用。

### 10. codemode 生图结果展示

开启 codemode 后，模型可能自己在脚本里调用 `models.generateImages()`，图片以 image block 形式出现在 `codemode` 工具结果中，**不会落盘**。需要验证聊天界面是否渲染工具结果里的图片（`src/renderer/app.js:496` 的 `messageImages()` 目前看主要用于消息本体），以及用量解析 v2 是否正确统计 codemode 内的生图费用。

### 11. 无需改动、仅需知晓

- codemode 提示词变短，上下文构成估算会相应下降，属于正常现象。
- `--provider` 必须配合 `--model`：桌面端未使用 `--provider`（`git-ops.js:557` 只传 `--model`），无影响。
- TUI 全屏默认、`quietStartup: "header"`：RPC 模式不涉及。
- `typeof tools.x` 改为 `"x" in tools`：桌面端扩展与 agent guidance 中未使用。

## 七、建议执行顺序

1. P0-2、P0-3（改补丁判断与测试，不依赖版本切换）；
2. P0-1 提升基线 + 重建离线资产，跑完整 `pnpm test` 与候选自检；
3. P0-4 MCP 凭据备份；
4. P1-5 ~ P1-7 MCP 校验与 UI 文案；
5. 其余按需排期。

复现本次验证：

```bash
npm pack @earendil-works/pi-coding-agent@1.0.0
PI_CLI_PATH=<1.0.0>/dist/cli.js node --test test/pi-adaptation.test.js test/pi-integration-rpc.test.js test/pi-services.test.js test/rpc-lifecycle.test.js
```
