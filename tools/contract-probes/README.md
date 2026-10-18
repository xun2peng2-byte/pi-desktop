# 契约探针（contract probes）

pi-desktop 与 DeepSeek/pi 的协议契约以「探针 + 规格」固化，防止 pi 更新后回归。
方法论来自 deepseek-harness（每个发现 = 可复现探针 + RFC 2119 规格 + 参考实现）。

## 离线探针（无外部依赖，CI / 发版前必跑）

| 探针 | 验证内容 | 命令 |
|---|---|---|
| probe-patches.js | 5 个 vendor 补丁均已应用且格式未漂移（发送即落盘 / reasoning_content 跨轮剥离 / abort_compaction 命令 / Codex 远程压缩 / reasoning.summary 降级重试） | `node tools/contract-probes/probe-patches.js` |
| probe-cache-drop.js | 缓存命中率骤降检测（markCacheDrops）7 个用例 | `node tools/contract-probes/probe-cache-drop.js` |

## Live 探针（需真实 DeepSeek API key，按需运行）

| 探针 | 验证内容 | 命令 |
|---|---|---|
| probe-reasoning-live.js | ①同轮 tool-loop 回传 `reasoning_content` 必须 200（缺了 400）；②跨轮剥离后必须 200 | `DEEPSEEK_API_KEY=... MODEL=deepseek-v4-pro node tools/contract-probes/probe-reasoning-live.js` |
| probe-dsh-acp-live.js | DeepSeek Harness ACP 契约：版本门槛 ≥ 0.1.5、`protocolVersion === 1`、`session/new` 的 configOptions 含 model/reasoning_effort、模型值形态、`set_config_option`/`list`/`close` 可用。本机没有 dsh 时退出码 2（跳过） | `node tools/contract-probes/probe-dsh-acp-live.js`（`DSH_PROBE_PROMPT=1 DSH_PROBE_MODEL=provider/model` 可加跑一轮真实提示词） |

## 规格

### DeepSeek wire 契约（deepseek-harness spec/01、04 的 pi-desktop 落地版）

1. **reasoning_content 生命周期**（MUST）：同一 tool-loop 内 assistant 消息必须携带原 `reasoning_content` 回传；**新 user turn 到达后应剥离**——服务端不再要求，且该字段采样时非确定，保留会破坏前缀字节相等性。落地：`tools/pi-ai-reasoning-patch.js` 改写 pi-ai 的 messages 转换循环（跨轮清空字段，`requiresReasoningContentOnAssistantMessages` 兜底补确定性空串，不触发 400）。
2. **前缀缓存**（钱）：命中价约为未命中的 1/50；缓存按 256-token 块、前缀从 0 匹配，任意字节变化使该块及之后全部失效。pi-desktop 落地：
   - compaction_start 时估算会话最近 5 轮缓存命中率与每轮成本，随 `compaction_cache_stats` 事件提示「本次压缩将丢弃约 X% 缓存命中」，并提供「跳过本次压缩」（`abort_compaction` RPC，`tools/pi-abort-compaction-patch.js`）；
   - 用量面板请求日志对同会话相邻请求命中率骤降（prev ≥ 0.4 且 cur < prev×0.5）标「骤降」徽标（`usage-records.markCacheDrops`）。
3. **usage 字段名**（MUST 兼容）：DeepSeek 返回 `prompt_cache_hit_tokens`，OpenAI 是 `prompt_tokens_details.cached_tokens`——pi-ai 两者都读（openai-completions.js 已原生支持，无需补丁）。

### DeepSeek Harness ACP 契约（dsh ≥ 0.1.5）

1. **版本与协议版本**（MUST）：`dsh --version` ≥ 0.1.5；`initialize` 的 `protocolVersion` 必须等于 1，否则桌面端拒绝启动（`src/main/dsh-adapter.js`）。dsh 仍是开发者预览，破坏性变更由本探针先暴露。
2. **建会话后必须显式下发模型**（MUST）：ACP profile **不读** `~/.dsh/settings.yaml` 的默认模型，`session/new` 默认落在 `deepseek-v4-flash`；桌面端在 `session/new` / `session/resume` 后一律调 `session/set_config_option`（`configId: "model"`，值形如 `["provider","model"]` 的 JSON 串），推理档位同理（`configId: "reasoning_effort"`，实测四档 off/low/high/max）。
3. **事件形状**（MUST 兼容）：只发「已提交」消息块（`agent_message_chunk` / `agent_thought_chunk` 整块到达，无逐 token 流式）；工具是 `tool_call` + `tool_call_update`（结果在 `content[].content.text`）；上下文用量只有 `usage_update {used, size}`，没有输入/输出拆分与费用。映射见 `src/main/dsh-adapter.js`，契约测试见 `test/dsh-adapter.test.js`（回放实测帧）。
4. **会话日志不可读**（限定）：dsh 的会话日志是私有压缩格式，桌面端历史只能自己镜像到 `userData/dsh-history/<sessionId>.jsonl`；dsh web 端建的会话没有镜像，列表里仍可继续对话但看不到历史。
5. **图片能力不能写死**（MUST）：启动覆盖层先同步 DSH desktop/web 的默认路由到 ACP 配置，再读取 `initialize.agentCapabilities.promptCapabilities.image`；支持时发送标准 ACP image block。不支持时显式提示并复用桌面端已配置的识图服务，把带来源的描述交给 DSH，保留原图历史；识图失败明确结束本轮，取消后不得补发迟到结果。原生图片链路检查见 `test/dsh-config-live-check.js`，使用本地拒绝端点，不调用外部模型。
6. **模型与工具状态**（MUST）：切模型后以返回的完整配置为准，不把旧模型不支持的推理档位发给新模型；ACP 空字符串档位显示为“默认”。工具增量不结算，只有终态生成结果，图片结果保留在事件与镜像中。ACP 未开放的原生 UI 插件、人机交互和逐 token 输出不承诺与 DSH 原生界面等价。

### pi RPC delta 契约

pi 的 RPC 将 `message_update` 序列化为 delta-only（`assistantMessageEvent` 无累计 `event.message`），renderer 必须从 delta 重建助手文本/思考，否则回复要到 `message_end` 才出现。此契约在 `src/renderer/assistant-stream.js` 实现。

## 补丁总览（vendor/ 被 git 忽略，一切改动走补丁模块）

| 补丁 | 目标文件 | 模块 | 挂载点 |
|---|---|---|---|
| 发送即落盘 | `dist/core/session-manager.js` | `tools/pi-session-persist-patch.js` | main.js 启动 + pi-runtime.js swapPiDir |
| reasoning_content 跨轮剥离 | `node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js` | `tools/pi-ai-reasoning-patch.js` | 同上 |
| abort_compaction 命令 | `dist/modes/rpc/rpc-mode.js` | `tools/pi-abort-compaction-patch.js` | 同上 |
| Codex 远程压缩路由与 provider-specific checkpoint | `dist/core/extensions/runner.js`, `dist/core/session-manager.js`, `dist/core/agent-session.js`, `node_modules/@earendil-works/pi-ai/dist/index.js` | `tools/pi-codex-compaction-patch.js` | 同上 |
| reasoning.summary 降级重试 | `node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js` | `tools/pi-responses-summary-patch.js` | 同上 |

所有补丁均为幂等文本替换；pi 每次安装/更新后由 pi-runtime.js 自动重打。
