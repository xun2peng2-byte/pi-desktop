"use strict";

const http = require("node:http");

/**
 * 向本机桥发送 JSON。等待用户确认可能超过 5 分钟，而 fetch 固定在 300 秒后放弃，
 * 所以用没有响应时限的 http.request；取消由 signal 负责。
 */
function postBridge(url, { token, body, signal }) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const request = http.request(url, {
      method: "POST", signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": data.length },
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        const status = response.statusCode;
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return reject(new Error(`本机服务返回了无效响应（HTTP ${status}）`)); }
        return resolve({ ok: status === 200 && result?.ok === true, status, result });
      });
    });
    request.on("error", reject);
    request.end(data);
  });
}

module.exports = { postBridge };
