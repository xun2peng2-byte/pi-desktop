"use strict";

const crypto = require("node:crypto");
const {
  collectToolChanges,
  errorMessage,
  json,
  projectPath,
  readBody,
  safeToolArgs,
  safeToolOutput,
  samePath,
  validProjectRoot,
} = require("./ide-bridge-protocol");

async function startReview(bridge, req, res) {
  const payload = await readBody(req);
  const projectRoot = validProjectRoot(payload.projectRoot);
  if (payload.filePath || payload.path) projectPath(projectRoot, payload.filePath || payload.path);
  if (typeof payload.prompt !== "string" || !payload.prompt.trim()) throw new Error("审查问题不能为空");
  const activeRequestId = bridge.projectReviews.get(projectRoot);
  if (activeRequestId && bridge.reviews.has(activeRequestId)) throw new Error("该项目已有审查正在运行");
  const requestId = crypto.randomUUID();
  const submissionId = typeof payload.submissionId === "string" && payload.submissionId.trim()
    ? payload.submissionId
    : null;
  const review = { requestId, submissionId, projectRoot, sessionFile: null, cancelled: false, tools: new Map() };
  bridge.reviews.set(requestId, review);
  bridge.projectReviews.set(projectRoot, requestId);
  bridge.publish({ type: "review.accepted", ...reviewBase(review) });
  Promise.resolve()
    .then(() => bridge.onReview({ ...payload, projectRoot, requestId }))
    .then(async (result) => {
      if (!result || !result.sessionFile) throw new Error("review channel 未返回会话");
      if (review.cancelled || !bridge.reviews.has(requestId)) {
        await bridge.onCancel({ requestId, sessionFile: result.sessionFile, projectRoot });
        return;
      }
      review.sessionFile = result.sessionFile;
      bindSession(bridge, requestId, result.sessionFile);
      bridge.publish({ type: "review.started", ...reviewBase(review), sessionFile: result.sessionFile });
      if (typeof result.start === "function") await result.start();
    })
    .catch((error) => failReview(bridge, requestId, error));
  json(res, 202, { ok: true, requestId, ...(submissionId ? { submissionId } : {}) });
}

async function cancelReview(bridge, req, res, requestId) {
  const payload = await readBody(req);
  const projectRoot = validProjectRoot(payload.projectRoot);
  const review = bridge.reviews.get(requestId);
  if (!review || !samePath(review.projectRoot, projectRoot, bridge.fs)) {
    return json(res, 404, { ok: false, error: "审查请求不存在或不属于当前项目" });
  }
  if (review.canceling) return json(res, 409, { ok: false, error: "审查正在停止" });
  review.canceling = true;
  try {
    await bridge.onCancel({ requestId, sessionFile: review.sessionFile, projectRoot: review.projectRoot });
  } catch (error) {
    review.canceling = false;
    return json(res, 502, { ok: false, error: errorMessage(error) });
  }
  review.cancelled = true;
  unbindSession(bridge, requestId, review.sessionFile);
  bridge.reviews.delete(requestId);
  if (bridge.projectReviews.get(review.projectRoot) === requestId) bridge.projectReviews.delete(review.projectRoot);
  bridge.publish({ type: "review.cancelled", ...reviewBase(review) });
  json(res, 200, { ok: true });
}

function failReview(bridge, requestId, error) {
  const review = bridge.reviews.get(requestId);
  if (!review) return;
  if (!review.cancelled) {
    bridge.publish({ type: "review.error", ...reviewBase(review), error: errorMessage(error) });
  }
  unbindSession(bridge, requestId, review.sessionFile);
  bridge.reviews.delete(requestId);
  if (bridge.projectReviews.get(review.projectRoot) === requestId) bridge.projectReviews.delete(review.projectRoot);
}

function bindSession(bridge, requestId, sessionFile) {
  const set = bridge.sessionReviews.get(sessionFile) || new Set();
  set.add(requestId);
  bridge.sessionReviews.set(sessionFile, set);
}

function unbindSession(bridge, requestId, sessionFile) {
  if (!sessionFile) return;
  const set = bridge.sessionReviews.get(sessionFile);
  if (!set) return;
  set.delete(requestId);
  if (!set.size) bridge.sessionReviews.delete(sessionFile);
}

function reviewBase(review) {
  return {
    requestId: review.requestId,
    projectRoot: review.projectRoot,
    ...(review.submissionId ? { submissionId: review.submissionId } : {}),
  };
}

function forwardReviewEvent(bridge, requestId, event) {
  const review = bridge.reviews.get(requestId);
  if (!review || review.cancelled || !event) return;
  const base = reviewBase(review);
  if (event.type === "message_update") return publishDelta(bridge, base, event);
  if (event.type === "message_start" && event.message && event.message.role === "assistant") {
    return bridge.publish({ type: "review.assistant_start", ...base });
  }
  if (event.type === "tool_execution_start") {
    review.tools.set(event.toolCallId, { name: event.toolName, args: event.args || {} });
    return bridge.publish({
      type: "review.tool_start",
      ...base,
      toolCallId: event.toolCallId,
      name: event.toolName,
      args: safeToolArgs(event.args),
    });
  }
  if (event.type === "tool_execution_end") return publishToolEnd(bridge, review, base, event);
  if (event.type === "agent_end") return bridge.publish({ type: "review.agent_end", ...base });
  if (event.type !== "agent_settled" || event.autoRetryPending) return;
  bridge.publish({ type: "review.completed", ...base });
  unbindSession(bridge, requestId, review.sessionFile);
  bridge.reviews.delete(requestId);
  if (bridge.projectReviews.get(review.projectRoot) === requestId) bridge.projectReviews.delete(review.projectRoot);
}

function publishDelta(bridge, base, event) {
  const delta = event.assistantMessageEvent;
  if (!delta || typeof delta.delta !== "string") return;
  const kind = delta.type === "thinking_delta" ? "thinking" : delta.type === "text_delta" ? "text" : "";
  if (kind) bridge.publish({ type: "review.delta", ...base, kind, delta: delta.delta, contentIndex: delta.contentIndex });
}

function publishToolEnd(bridge, review, base, event) {
  const start = review.tools.get(event.toolCallId) || { name: event.toolName, args: {} };
  review.tools.delete(event.toolCallId);
  const files = collectToolChanges(event, start);
  if (files.length) bridge.publish({ type: "review.change", ...base, files });
  bridge.publish({
    type: "review.tool_end",
    ...base,
    toolCallId: event.toolCallId,
    name: start.name || event.toolName,
    args: safeToolArgs(start.args),
    output: safeToolOutput(event.result || event.output),
    error: !!event.isError,
  });
}

module.exports = { cancelReview, failReview, forwardReviewEvent, startReview };
