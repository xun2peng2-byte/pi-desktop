"use strict";

const { isMainThread, parentPort, Worker, workerData } = require("node:worker_threads");

let pending;

function scanResources() {
  if (!pending) {
    pending = new Promise((resolve, reject) => {
      const worker = new Worker(__filename, { workerData: { scan: true } });
      const timer = setTimeout(() => { worker.terminate(); reject(new Error("扩展扫描超时")); }, 20000);
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => { clearTimeout(timer); reject(new Error("扩展扫描未完成")); });
    }).finally(() => { pending = null; });
  }
  return pending;
}

if (!isMainThread && workerData?.scan) parentPort.postMessage(require("./extensions").scanAll());

module.exports = { scanResources };
