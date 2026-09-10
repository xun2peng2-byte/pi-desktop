// 峰谷定价配置端到端检查：供应商管理 UI → models.json。
// 覆盖开关行为（默认不启用、勾选后显示字段、取消勾选会清除峰谷配置）与输入校验。
// 前提：隔离的隐藏实例（由 test_run ui=true 注入 CDP_PORT / PI_CODING_AGENT_DIR）。
// 手动运行示例：
//   PI_CODING_AGENT_DIR=/tmp/pi-cost-e2e/agent CDP_PORT=<devtools port> node test/cdp-provider-cost-check.js
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.CDP_PORT);
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const ARTIFACT_DIR = process.env.PI_TEST_ARTIFACT_DIR || os.tmpdir();
const PEAK_HOURS = "Mon-Fri 01:00-04:00,06:00-10:00";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`OK ${name}`);
  else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
  }
}

const SET_FIELDS = `const set = (id, value) => { const el = document.getElementById(id); el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); };`;

async function main() {
  if (!PORT) throw new Error("CDP_PORT 未设置：请通过 test_run(ui=true) 或手动指定 CDP 端口运行");
  if (!AGENT_DIR) throw new Error("PI_CODING_AGENT_DIR 未设置：拒绝在用户真实配置上运行");

  const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then((response) => response.json());
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html page not found");

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  const { send, evaluate } = createCdpClient(ws);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  await send("Runtime.enable");
  await send("Page.enable");

  async function waitFor(expression, timeoutMs = 30000) {
    const started = Date.now();
    while (!(await evaluate(expression))) {
      if (Date.now() - started > timeoutMs) throw new Error(`waitFor 超时: ${expression}`);
      await sleep(180);
    }
  }

  function savedModel() {
    const saved = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, "models.json"), "utf8"));
    return saved.providers["peak-cost-e2e"].models[0];
  }

  try {
    await send("Page.reload", { ignoreCache: true });
    await waitFor(`!!document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden") && typeof openProviderManager === "function"`);
    await evaluate(`document.querySelectorAll(".modal-overlay").forEach((o) => o.classList.add("hidden")); document.getElementById("toasts").innerHTML = ""; openProviderManager()`);
    await waitFor(`!!document.getElementById("pv-add")`);

    await evaluate(`document.getElementById("pv-add").click()`);
    await waitFor(`!!document.getElementById("pv-id")`);
    await evaluate(`(() => {
      ${SET_FIELDS}
      set("pv-id", "peak-cost-e2e");
      set("pv-name", "峰谷测试");
      set("pv-baseurl", "https://example.com/v1");
      const key = document.querySelector(".pv-key-value");
      key.value = "sk-e2e-test";
      key.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("pm-add").click();
    })()`);
    await waitFor(`!!document.getElementById("pm-id")`);

    const initial = await evaluate(`({
      toggle: !!document.getElementById("pm-cost-peak-enabled"),
      checked: document.getElementById("pm-cost-peak-enabled").checked,
      fieldsHidden: document.getElementById("pm-cost-peak-fields").style.display === "none",
    })`);
    check("新模型默认不启用分时定价且低谷字段隐藏", initial.toggle && !initial.checked && initial.fieldsHidden, initial);

    await evaluate(`(() => { const t = document.getElementById("pm-cost-peak-enabled"); t.checked = true; t.dispatchEvent(new Event("change")); })()`);
    check("勾选后显示低谷价与时段字段", await evaluate(`document.getElementById("pm-cost-peak-fields").style.display !== "none"`));

    // 负例：已开启但峰谷字段全空 → 拒绝
    await evaluate(`(() => {
      ${SET_FIELDS}
      set("pm-id", "deepseek-flash");
      set("pm-cost-input", "0.3");
      set("pm-cost-output", "1.2");
      set("pm-cost-cacheread", "0.006");
      document.getElementById("pm-done").click();
    })()`);
    await sleep(150);
    check("开启分时定价但未填写时被拒绝", await evaluate(
      `document.getElementById("toasts").textContent.includes("已开启分时定价")`
    ));

    // 负例：只有低谷价、缺高峰时段 → 拒绝
    await evaluate(`(() => { ${SET_FIELDS} set("pm-cost-offpeak-input", "0.15"); document.getElementById("pm-done").click(); })()`);
    await sleep(150);
    check("低谷价缺高峰时段时保存被拒绝", await evaluate(
      `document.getElementById("toasts").textContent.includes("低谷价与高峰时段需同时配置")`
    ));

    // 负例：高峰时段格式非法 → 拒绝
    await evaluate(`(() => {
      ${SET_FIELDS}
      set("pm-cost-offpeak-output", "0.6");
      set("pm-cost-offpeak-cacheread", "0.003");
      set("pm-cost-peakhours", "每天早上9点");
      document.getElementById("pm-done").click();
    })()`);
    await sleep(150);
    check("非法高峰时段格式被拒绝", await evaluate(
      `document.getElementById("toasts").textContent.includes("高峰时段格式无效")`
    ));

    // 正例：完整峰谷配置
    await evaluate(`(() => {
      ${SET_FIELDS}
      set("pm-cost-peakhours", ${JSON.stringify(PEAK_HOURS)});
      set("pm-cost-tz", "UTC");
      document.getElementById("pm-done").click();
    })()`);
    await waitFor(`!!document.getElementById("pm-add") && document.querySelectorAll(".pm-row").length === 1`);
    const summary = await evaluate(`document.querySelector(".pm-row").textContent`);
    check("模型列表摘要显示低谷与高峰时段", summary.includes("低谷") && summary.includes("高峰"), summary);

    await evaluate(`document.getElementById("pv-save").click()`);
    await waitFor(`document.getElementById("toasts").textContent.includes("已保存供应商")`);
    const model = savedModel();
    check("models.json 写入完整峰谷 cost", model.cost && model.cost.input === 0.3 && model.cost.cacheRead === 0.006
      && model.cost.offPeak && model.cost.offPeak.input === 0.15 && model.cost.offPeak.output === 0.6 && model.cost.offPeak.cacheRead === 0.003
      && model.cost.peakHours === PEAK_HOURS && model.cost.tz === "UTC", model.cost);

    // 重新打开编辑，验证开关与字段回显
    await evaluate(`document.querySelector('.pv-edit[data-id="peak-cost-e2e"]').click()`);
    await waitFor(`!!document.querySelector(".pm-edit")`);
    await evaluate(`document.querySelector(".pm-edit").click()`);
    await waitFor(`!!document.getElementById("pm-cost-offpeak-input")`);
    const echoed = await evaluate(`({
      checked: document.getElementById("pm-cost-peak-enabled").checked,
      fieldsVisible: document.getElementById("pm-cost-peak-fields").style.display !== "none",
      input: document.getElementById("pm-cost-input").value,
      offInput: document.getElementById("pm-cost-offpeak-input").value,
      offOutput: document.getElementById("pm-cost-offpeak-output").value,
      offRead: document.getElementById("pm-cost-offpeak-cacheread").value,
      peakHours: document.getElementById("pm-cost-peakhours").value,
      tz: document.getElementById("pm-cost-tz").value,
    })`);
    check("节点回显：开关勾选、字段可见且值正确", echoed.checked && echoed.fieldsVisible && echoed.input === "0.3"
      && echoed.offInput === "0.15" && echoed.offOutput === "0.6" && echoed.offRead === "0.003"
      && echoed.peakHours === PEAK_HOURS && echoed.tz === "UTC", echoed);

    // 取消勾选 → 保存 → 峰谷配置被清除、主价格保留
    await evaluate(`(() => { const t = document.getElementById("pm-cost-peak-enabled"); t.checked = false; t.dispatchEvent(new Event("change")); })()`);
    check("取消勾选后隐藏低谷价与时段字段", await evaluate(`document.getElementById("pm-cost-peak-fields").style.display === "none"`));
    await evaluate(`document.getElementById("pm-done").click()`);
    await waitFor(`!!document.getElementById("pm-add") && document.querySelectorAll(".pm-row").length === 1`);
    const summaryAfter = await evaluate(`document.querySelector(".pm-row").textContent`);
    check("取消勾选后摘要不再显示低谷/高峰", !summaryAfter.includes("低谷") && !summaryAfter.includes("高峰"), summaryAfter);

    await evaluate(`document.getElementById("toasts").innerHTML = ""; document.getElementById("pv-save").click()`);
    await waitFor(`document.getElementById("toasts").textContent.includes("已保存供应商")`);
    const cleared = savedModel();
    check("取消勾选保存后 models.json 删除峰谷字段并保留主价格",
      cleared.cost && cleared.cost.input === 0.3 && cleared.cost.output === 1.2
      && cleared.cost.offPeak === undefined && cleared.cost.peakHours === undefined && cleared.cost.tz === undefined,
      cleared.cost);

    // 重新打开编辑：开关仍未勾选
    await evaluate(`document.querySelector('.pv-edit[data-id="peak-cost-e2e"]').click()`);
    await waitFor(`!!document.querySelector(".pm-edit")`);
    await evaluate(`document.querySelector(".pm-edit").click()`);
    await waitFor(`!!document.getElementById("pm-cost-peak-enabled")`);
    const afterReopen = await evaluate(`({
      checked: document.getElementById("pm-cost-peak-enabled").checked,
      fieldsHidden: document.getElementById("pm-cost-peak-fields").style.display === "none",
    })`);
    check("重新打开时开关保持关闭且字段隐藏", !afterReopen.checked && afterReopen.fieldsHidden, afterReopen);

    await send("Page.bringToFront");
    await sleep(120);
    const response = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const shot = path.join(ARTIFACT_DIR, "pi-desktop-provider-cost.png");
    fs.writeFileSync(shot, Buffer.from(response.data, "base64"));
    check("截图非空白", fs.statSync(shot).size > 15000, { shot });
    console.log(`截图: ${shot}`);
    console.log(failures ? `${failures} 项检查失败` : "全部检查通过");
    process.exitCode = failures ? 1 : 0;
  } finally {
    ws.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
