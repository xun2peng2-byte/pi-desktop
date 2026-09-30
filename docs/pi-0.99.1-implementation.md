# Pi 0.99.1 适配交付说明

本次按 P0 → P1 → P2 在现有 Electron / RPC 架构上实现，保留工作区原有 Codex Fast 改动。没有提交、发布、登录用户账户或执行外部 MCP 服务。

## 已实现

### P0

- 验收基线固定为 `0.99.1`；后台只检查，不覆盖运行目录。
- 更新前要求所有频道空闲，维护期间阻止新频道；候选先检查，再原子替换，最终检查失败回滚。
- 候选检查：精确 Node 最低版本、必要补丁、12 个桌面扩展、真实 RPC、首次用户输入落盘、context edit。
- 首个用户输入落盘采用上游原生修复；旧版本补丁保留兼容。发布包裁剪 `.d.ts` 不再导致运行时补丁失败。
- CLI 与 SDK 包根分开解析，继续使用可应用补丁的 unbundled CLI。
- `started / queued / handled` 分别处理，扩展即时处理不再假等待；排队不清掉已有运行状态。
- 远程压缩使用 `refreshContext()` 与 normalized transcript，保留 SessionManager 权威上下文。
- DeepSeek reasoning 补丁限制于已识别的 DeepSeek，保留最新用户轮次内 reasoning，不剥离其他供应商。
- 并行工具保持真实运行阶段；嵌套工具归入父调用，历史恢复有界摘要而不是伪造完整输出。
- `usage` / cache warming 计入费用；嵌套费用不重复计数，原生生图携带用量。混合嵌套模型费用保留 SDK 总价，不用聊天模型价格重算。
- JS/Rust 用量协议升级到 2；旧二进制协议不匹配会回退 JS，构建器识别协议版本。
- 开发离线包已替换为 `assets/pi-runtime-v0.99.1-win32-x64.tar.gz` 并验证内容。

### P1

- 扩展管理器新增「内置与信任」「MCP」页面。
- 支持 builtin 开关、codemode 模式/预算、工具暴露策略；hidden 在工具调用管线中再次阻断，包含嵌套调用。
- 项目资源信任由公开 `ProjectTrustStore` 管理；WSL 信任操作和 MCP 命令在所选 Linux 环境执行，避免错误的 Windows 路径信任。
- MCP 全局/项目配置可预览、备份保存、启停、检测连接与工具、OAuth 登录/登出、重连。
- 原生与旧适配器切换不删除包/配置/凭据；保留并恢复原包扩展筛选。
- MCP 调用需用户确认，不信任服务端 `readOnlyHint` 作为授权。旧 SSE / MCP Apps 需要保留旧适配器。
- 浏览器、数据库、SSH 结果提供结构化内容和工具注解，沿用原有确认、只读及文件访问守卫。
- 模型目录通过公开 API 读取，区分 chat / image / classifier，同名 operation 分开显示。
- 模型编辑可保真编辑图片限制、缓存寿命、采样和兼容 JSON。配置损坏时不覆盖原文件。
- 新增 OpenAI “Sign in with ChatGPT” 登录/取消/登出，不强行迁移 legacy Codex。
- OpenRouter 生图使用 ModelRuntime 认证与错误契约；OpenAI Images 兼容实现继续保留。
- 图片附件缩放读取当前模型 profile，保留尺寸、体积与 JPEG 质量配置。

### P2

- 虚拟模型保留在模型列表，显示「选择模型 → 实际模型」；不默认开启付费分类路由。
- 导出菜单新增轻量分支浏览，每页 40 个元数据条目；切换不调用模型生成摘要、不删除历史、不自动回退文件。
- system message 不占可见聊天分页；context edit 不改写原始 UI 历史和费用。
- 上下文构成明确标为估算，官方总量保留。
- 可选 provider 诊断只记录事件类型计数和 responseId，不保存完整 payload/凭据；产物位于项目 `.pi/diagnostics/`，有界滚动。
- 增加性能探针与独立实验协议握手 PoC，不替换生产 RPC。

## 使用入口

- 常规设置 → 扩展 →「内置与信任」「MCP」。
- 常规设置 → 模型 → 新 ChatGPT 登录、原生模型目录、模型高级配置。
- 会话导出菜单 → 浏览会话分支。
- 关于窗口 → 验收基线、兼容状态、验证当前 Pi。

工具暴露策略示例（在内置页保存）：

```json
{
  "database": "deferred",
  "browser": "model-only",
  "ssh_transfer": "hidden"
}
```

hidden 是禁用；单纯 inactive 不代表禁止 codemode 调用。策略变化在空闲频道重启后应用，运行中的会话不打断。

## 验证

- 全量单元回归：980 项，973 通过、7 跳过、0 失败。
- ESLint 与覆盖率门槛通过：行 80.40%、分支 69.25%、函数 76.46%；补丁测试的可写运行时已改为每任务副本。
- 真实 RPC 验证 `/desktop-branches` 返回 `handled` 和有界元数据，不产生 `agent_start`。
- 隔离 UI 验证内置/信任、MCP 预览不落盘不启动服务、模型目录、模型高级配置。
- Windows 隐藏 Electron 的重复 GPU 截图存在超时，因此 UI 测试保留真实 DOM 的无脚本快照，再用浏览器验证布局；不宣称静态快照等于完整交互验收。
- 候选运行时、裁掉类型声明的发布包种子、0.99.1 离线包检查通过。

一次本机性能样本（Node 22.20.0 / Windows，非跨平台性能承诺）：

| 指标 | 样本 |
| --- | --- |
| RPC get_state 握手 | 约 490 ms |
| 2000 条消息首屏索引/读取 | 约 12.2 ms |
| 热缓存读取 | 约 0.48 ms |
| 模型目录初始化 | 约 441 ms |
| 单个 RPC 频道 RSS | 约 122 MiB |

复跑：

```bash
node --test test/*.test.js
node tools/pi-performance-probe.js
```

UI 脚本 `test/cdp-pi-adaptation-check.js` 必须通过隔离 `test_run(ui=true)` 执行，使用任务真实 `CDP_PORT`、`PI_TEST_ROOT`、`PI_TEST_ARTIFACT_DIR`。

## 实验协议入口与边界

```bash
node tools/pi-experimental-probe.mjs --source=/绝对路径/pi源码
node tools/pi-experimental-probe.mjs --source=/绝对路径/pi源码 --socket=/私有目录/pi.sock --server-id=准确的UUID
```

没有独立构建的源码时退出码 2（跳过）；Windows 原生不回退到未认证 TCP。Unix socket 需私有权限，握手校验 serverId。该入口只检查/连接显式提供的实验服务，不创建或迁移生产会话。

## 尚未完成真实环境验收的部分

- 当前机器没有 Rust Cargo：Rust 源码和协议已更新，但新二进制未编译；保持 JS 回退。发版应在有 Cargo 的构建机运行 `build:native-usage --force` 并验证 parity。
- 未使用用户真实凭据验证 OAuth、付费供应商、生图、MCP 外部服务；需要用户授权或专用测试账户。
- 未在 macOS / WSL 实机执行完整验收；WSL 路由已实现，但不能把 Windows 单测称为跨平台实测。
- 实验 client/server 是源码限定，尚未提供外部构建/服务做真实握手，不作为生产后端。
- 上游 `models.json` 当前只构造聊天模型；非 chat 自定义协议通过扩展 provider 注册。目录区分三类模型不等于把任意 image/classifier JSON 当成可运行模型。
- 原生生图保留供应商实际输出格式；不同供应商的尺寸/质量参数能力不保证与 OpenAI Images 完全等价。

重启应用后新内置扩展生效；已有任务不会被主动中断。数据库、浏览器、SSH 与手机 E2EE 桥接继续使用现有实现。
