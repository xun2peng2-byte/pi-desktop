"use strict";

function createCdpClient(socket) {
  const REQUEST_TIMEOUT_MS = 20000;
  let requestId = 0;
  const pending = new Map();

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error) request.reject(new Error(message.error.message));
    else request.resolve(message.result || {});
  });

  socket.addEventListener("close", () => {
    for (const [id, request] of pending) {
      clearTimeout(request.timer);
      request.reject(new Error(`CDP connection closed while waiting for request ${id}`));
    }
    pending.clear();
  });

  // sessionId 用于 Target.attachToTarget({ flatten: true }) 附着的子目标（如进程外 iframe）。
  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP request timed out after ${REQUEST_TIMEOUT_MS}ms: ${method}`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  async function evaluate(expression) {
    const response = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (response.exceptionDetails) {
      throw new Error(`${JSON.stringify(response.exceptionDetails).slice(0, 1200)}\nExpression: ${expression.slice(0, 400)}`);
    }
    return response.result ? response.result.value : undefined;
  }

  return { send, evaluate };
}

module.exports = { createCdpClient };
