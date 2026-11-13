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

## 规格

### DeepSeek wire 契约（deepseek-harness spec/01、04 的 pi-desktop 落地版）

1. **reasoning_content 生命周期**（MUST）：同一 tool-loop 内 assistant 消息必须携带原 `reasoning_content` 回传；**新 user turn 到达后应剥离**——服务端不再要求，且该字段采样时非确定，保留会破坏前缀字节相等性。落地：`tools/pi-ai-reasoning-patch.js` 改写 pi-ai 的 messages 转换循环（跨轮清空字段，`requiresReasoningContentOnAssistantMessages` 兜底补确定性空串，不触发 400）。
2. **前缀缓存**（钱）：命中价约为未命中的 1/50；缓存按 256-token 块、前缀从 0 匹配，任意字节变化使该块及之后全部失效。pi-desktop 落地：
   - compaction_start 时估算会话最近 5 轮缓存命中率与每轮成本，随 `compaction_cache_stats` 事件提示「本次压缩将丢弃约 X% 缓存命中」，并提供「跳过本次压缩」（`abort_compaction` RPC，`tools/pi-abort-compaction-patch.js`）；
   - 用量面板请求日志对同会话相邻请求命中率骤降（prev ≥ 0.4 且 cur < prev×0.5）标「骤降」徽标（`usage-records.markCacheDrops`）。
3. **usage 字段名**（MUST 兼容）：DeepSeek 返回 `prompt_cache_hit_tokens`，OpenAI 是 `prompt_tokens_details.cached_tokens`——pi-ai 两者都读（openai-completions.js 已原生支持，无需补丁）。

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
