"use strict";

// pi-ai 的 Responses 请求只要开了思考档位，就固定带上 `reasoning.summary: "auto"`
// （让服务端把思考过程摘要成 response.reasoning_summary_text.* 事件流回来）。
// 部分中转网关（Go 严格 JSON 解码 + 火山方舟上游）不认这个字段，直接 400：
//   {"message":"json: unknown field \"summary\" Request id: 0217…","code":"InvalidParameter"}
// 同一个网关在多条上游之间轮询，只有一部分上游严格，所以表现为「概率报错」。
//
// 补丁做两件事：
//   1. `compat.supportsReasoningSummary === false` 的模型一律不带该字段（配置在
//      models.json 里，pi-desktop 的 provider 编辑与目录同步都会保留 compat）；
//   2. 没配过的模型仍按原样发，一旦被以「未知字段 summary」拒掉，就去掉该字段
//      重发一次，并记住这个 baseUrl+model，本进程内后续请求不再带——被拒的那次
//      实测最慢要二十多秒（整包重传 + 网关转发），不能每轮都付。
// 实测被拒的上游（ai.ctaigw.cn → deepseek-v4.1-flash）在不带该字段时照样会流
// `response.reasoning_summary_text.delta`，思考内容不会丢。
//
// 补丁是幂等文本替换；pi-runtime.js 每次安装/更新后重新应用，主进程启动时
// 对已存在的运行时也补一次，避免背景更新覆盖后回退。

const fs = require("fs");
const path = require("path");

const OPENAI_RESPONSES_REL = path.join("node_modules", "@earendil-works", "pi-ai", "dist", "api", "openai-responses.js");

const HELPER_ANCHOR = "const OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16;";

// 「字段被拒」+「字段名是 summary」两个条件同时成立才降级，避免把别的 400 也吃掉。
const HELPER_PATCHED = [
  HELPER_ANCHOR,
  "const REASONING_SUMMARY_UNSUPPORTED = new Set();",
  "const REJECTED_FIELD_PATTERN = /(unknown|unrecognized|unsupported|not supported|unexpected|invalid|extra)\\s+(json\\s+)?(field|parameter|property|key)/i;",
  "function reasoningSummaryKey(model) {",
  "    return `${model.baseUrl}|${model.id}`;",
  "}",
  "function sendsReasoningSummary(model) {",
  "    if (model.compat?.supportsReasoningSummary === false)",
  "        return false;",
  "    return !REASONING_SUMMARY_UNSUPPORTED.has(reasoningSummaryKey(model));",
  "}",
  "function rejectsReasoningSummary(error) {",
  "    const status = error?.status ?? error?.statusCode ?? error?.response?.status;",
  "    if (status !== 400 && status !== 422)",
  "        return false;",
  "    const detail = error?.error;",
  '    const text = [error?.message, typeof detail === "string" ? detail : detail?.message]',
  '        .filter((part) => typeof part === "string")',
  '        .join(" ");',
  "    return REJECTED_FIELD_PATTERN.test(text) && /summary/i.test(text);",
  "}",
  "function withoutReasoningSummary(params) {",
  "    const reasoning = { ...params.reasoning };",
  "    delete reasoning.summary;",
  "    return { ...params, reasoning };",
  "}",
].join("\n");

const PARAMS_ANCHOR = [
  "            params.reasoning = {",
  "                effort: effort,",
  '                summary: options?.reasoningSummary || "auto",',
  "            };",
].join("\n");

const PARAMS_PATCHED = [
  "            params.reasoning = {",
  "                effort: effort,",
  "            };",
  "            if (sendsReasoningSummary(model))",
  '                params.reasoning.summary = options?.reasoningSummary || "auto";',
].join("\n");

function makeCallPatch(retryOptionsLines) {
  return {
    from: [
      "            const { data: openaiStream, response } = await retryProviderRequest(() => client.responses.create(params, requestOptions).withResponse(), {",
      ...retryOptionsLines,
      "            });",
    ].join("\n"),
    to: [
      "            const createResponsesStream = () => retryProviderRequest(() => client.responses.create(params, requestOptions).withResponse(), {",
      ...retryOptionsLines,
      "            });",
      "            let created;",
      "            try {",
      "                created = await createResponsesStream();",
      "            }",
      "            catch (error) {",
      "                // 网关不收 reasoning.summary：记住这个端点，去掉该字段重发一次。",
      "                if (params?.reasoning?.summary === undefined || !rejectsReasoningSummary(error))",
      "                    throw error;",
      "                REASONING_SUMMARY_UNSUPPORTED.add(reasoningSummaryKey(model));",
      "                params = withoutReasoningSummary(params);",
      "                created = await createResponsesStream();",
      "            }",
      "            const { data: openaiStream, response } = created;",
    ].join("\n"),
  };
}

const CALL_FORMS = [
  makeCallPatch([
    "                maxRetries: options?.maxRetries,",
    "                maxRetryDelayMs: options?.maxRetryDelayMs,",
    "                signal: options?.signal,",
    "                onErrorResponse: (errorResponse) => options?.onResponse?.(errorResponse, model),",
  ]),
  makeCallPatch([
    "                maxRetries: options?.maxRetries,",
    "                maxRetryDelayMs: options?.maxRetryDelayMs,",
    "                signal: options?.signal,",
  ]),
];

const MARKERS = [
  "function sendsReasoningSummary(model) {",
  "            if (sendsReasoningSummary(model))",
  "            const createResponsesStream = () => retryProviderRequest(",
];

/** 对指定 pi 目录应用「reasoning.summary 按端点降级」补丁；幂等。 */
function applyResponsesSummaryPatch(piDir) {
  if (typeof piDir !== "string" || !piDir) return { ok: false, reason: "bad dir" };
  const file = path.join(piDir, OPENAI_RESPONSES_REL);
  let source;
  try {
    source = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { ok: false, reason: error && error.code === "ENOENT" ? "missing" : "read-failed" };
  }
  const present = MARKERS.filter((marker) => source.includes(marker)).length;
  if (present > 0) {
    return present === MARKERS.length ? { ok: true, applied: false } : { ok: false, reason: "partial-format" };
  }
  const callForm = CALL_FORMS.find((form) => source.includes(form.from));
  if (!source.includes(HELPER_ANCHOR) || !source.includes(PARAMS_ANCHOR) || !callForm) {
    return { ok: false, reason: "unexpected-format" };
  }
  const patched = source
    .replace(HELPER_ANCHOR, HELPER_PATCHED)
    .replace(PARAMS_ANCHOR, PARAMS_PATCHED)
    .replace(callForm.from, callForm.to);
  if (patched === source) return { ok: false, reason: "replace-noop" };
  try {
    fs.writeFileSync(file, patched);
  } catch {
    return { ok: false, reason: "write-failed" };
  }
  return { ok: true, applied: true };
}

module.exports = { applyResponsesSummaryPatch };
