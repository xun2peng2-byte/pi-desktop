"use strict";

// Headless UI interaction checks; all tool responses are fixtures.
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright-core");

async function main() {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(() => {
      const tools = [
        { name: "seep_status", description: "检查本地工具链状态。", inputSchema: { type: "object", properties: {} } },
        { name: "seep_r2_strings", description: "读取二进制中的字符串。", inputSchema: { type: "object", required: ["file_path"], properties: {
          file_path: { type: "string", description: "本地文件的完整路径" }, limit: { type: "integer", default: 10, minimum: 1 },
          mode: { type: "string", enum: ["full", "summary"], default: "summary" }, enabled: { type: "boolean", default: false },
        } } },
        { name: "seep_r2_info", description: "查看文件架构。", inputSchema: { type: "object", properties: {} } },
        { name: "seep_kb_search", description: "检索资料。", inputSchema: { type: "object", properties: {} } },
      ];
      window.__workbenchFixture = { calls: [], copied: "" };
      window.piDevtools = {
        platform: "win32", subscribe: () => () => {},
        request: async (action, input) => {
          if (action === "status") return { root: "D:/Projects/pi-desktop", runs: [], profiles: [],
            seep: { installed: true, root: "D:/Seep-Reverse-Lab", revision: "b0783f4", python: "D:/seep/python.exe", kbAvailable: true, mcpAvailable: true } };
          if (action === "models") return [{ provider: "fixture", id: "model", name: "本地测试模型" }];
          if (action === "seep:tools") return tools;
          if (action === "seep:pick-file") return "D:/picked/sample.exe";
          if (action === "seep:call") {
            window.__workbenchFixture.calls.push(input);
            await new Promise((resolve) => setTimeout(resolve, 120));
            if (input.name === "seep_r2_info") return { isError: true, content: [{ type: "text", text: "样本文件不可读" }] };
            return { content: [{ type: "text", text: JSON.stringify({ sample: "fixture", ...input.args }) }] };
          }
          if (action === "seep:search") return [
            { title: "APK 分析记录", path: "apk/notes.md", excerpt: "APK 文件分析流程。" },
            { title: "Frida 参考", path: "frida.md", excerpt: "Frida 调试记录。" },
          ];
          if (action === "seep:read") return { path: input, content: "---\ntitle: metadata\n---\n# " + input + "\n文档正文\n<img src=x onerror='window.__unsafe=true'>", truncated: false };
          if (action === "copy") { window.__workbenchFixture.copied = input; return true; }
          throw new Error("Unexpected fixture action: " + action);
        },
      };
    });
    await page.goto(pathToFileURL(path.resolve(__dirname, "../devtools/window.html")).href);
    await page.locator("#dw-root").filter({ hasText: "pi-desktop" }).waitFor();
    await page.locator("#dw-prompt").fill("保留我的研发草稿");
    await page.locator("#dw-paths").fill("src/renderer/app.js");
    await page.locator('[data-view="seep"]').click();
    await page.locator('[data-tool="seep_r2_strings"]').click();
    await page.locator("#dw-tool-call").click();
    assert.match(await page.locator("#dw-tool-validation").innerText(), /必填/);
    assert.equal(await page.evaluate(() => window.__workbenchFixture.calls.length), 0);
    await page.getByRole("button", { name: "选择文件路径", exact: true }).click();
    assert.equal(await page.locator("#dw-field-file_path").inputValue(), "D:/picked/sample.exe");
    await page.locator("#dw-field-file_path").fill("D:/samples/demo.exe");
    await page.locator("#dw-field-limit").fill("5");
    await page.keyboard.press("Control+Enter");
    await page.locator("#dw-tool-result-state").filter({ hasText: "完成" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__workbenchFixture.calls[0].args),
      { file_path: "D:/samples/demo.exe", limit: 5, mode: "summary", enabled: false });
    await page.locator("#dw-tool-copy").click();
    assert.match(await page.evaluate(() => window.__workbenchFixture.copied), /fixture/);
    await page.locator("#dw-output-expand").click();
    assert.equal(await page.locator("#dw-tool-detail").isVisible(), false);
    await page.locator("#dw-output-expand").click();
    assert.equal(await page.locator("#dw-tool-detail").isVisible(), true);
    await page.locator('[data-arg-mode="json"]').click();
    assert.equal(JSON.parse(await page.locator("#dw-tool-arguments").inputValue()).limit, 5);
    await page.locator("#dw-tool-arguments").fill("{broken");
    await page.locator("#dw-tool-call").click();
    assert.match(await page.locator("#dw-tool-validation").innerText(), /JSON/);
    assert.equal(await page.evaluate(() => window.__workbenchFixture.calls.length), 1);
    await page.locator("#dw-tool-arguments").fill('{"file_path":"D:/new.exe","limit":7,"extra":"retained"}');
    await page.locator('[data-arg-mode="form"]').click();
    assert.equal(await page.locator("#dw-field-limit").inputValue(), "7");
    await page.locator('[data-tool="seep_status"]').click();
    await page.locator('[data-tool="seep_r2_strings"]').click();
    assert.equal(await page.locator("#dw-field-limit").inputValue(), "7");
    assert.match(await page.locator("#dw-tool-output").innerText(), /fixture/);
    await page.locator('[data-arg-mode="json"]').click();
    assert.equal(JSON.parse(await page.locator("#dw-tool-arguments").inputValue()).extra, "retained");
    await page.locator('[data-tool="seep_r2_info"]').click();
    await page.locator("#dw-tool-call").click();
    await page.locator("#dw-tool-result-state").filter({ hasText: "失败" }).waitFor();
    assert.match(await page.locator("#dw-tool-output").innerText(), /不可读/);
    await page.keyboard.press("Control+k");
    assert.equal(await page.locator("#dw-tool-filter").evaluate((el) => document.activeElement === el), true);
    await page.locator("#dw-tool-filter").fill("status");
    assert.equal(await page.locator("[data-tool]").count(), 1);
    await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter");
    assert.equal(await page.locator("#dw-tool-name").innerText(), "seep_status");
    await page.locator('[data-seep-tab="knowledge"]').click();
    await page.locator("#dw-kb-query").fill("APK");
    await page.locator("#dw-kb-query").press("Enter");
    await page.locator("#dw-kb-rendered h1").filter({ hasText: "apk/notes.md" }).waitFor();
    assert.equal(await page.locator("#dw-kb-rendered img").count(), 0);
    assert.equal(await page.evaluate(() => window.__unsafe), undefined);
    assert.doesNotMatch(await page.locator("#dw-kb-rendered").innerText(), /metadata/);
    assert.equal(await page.locator(".dw-kb-result").count(), 2);
    await page.locator(".dw-kb-result").nth(1).click();
    await page.locator("#dw-kb-rendered h1").filter({ hasText: "frida.md" }).waitFor();
    await page.locator("#dw-kb-source").click();
    assert.match(await page.locator("#dw-kb-content").innerText(), /metadata/);
    await page.locator("#dw-kb-source").click();
    assert.equal(await page.locator(".dw-kb-result").first().isVisible(), true);
    await page.locator("#dw-seep-settings-open").click();
    assert.equal(await page.locator("#dw-settings").isVisible(), true);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#dw-settings").isVisible(), false);
    await page.reload();
    await page.locator("#dw-root").filter({ hasText: "pi-desktop" }).waitFor();
    assert.equal(await page.locator("#dw-seep-knowledge-page").isVisible(), true);
    await page.keyboard.press("Alt+1");
    assert.equal(await page.locator("#dw-prompt").inputValue(), "保留我的研发草稿");
    assert.equal(await page.locator("#dw-paths").inputValue(), "src/renderer/app.js");
    for (const viewport of [{ width: 1380, height: 900 }, { width: 1000, height: 720 }, { width: 880, height: 620 }]) {
      await page.setViewportSize(viewport);
      for (const name of ["pipeline", "seep", "research", "history"]) {
        await page.locator('[data-view="' + name + '"]').click();
        assert.equal(await page.locator("#dev-workbench").evaluate((el) => el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1), false, name + " outer overflow");
      }
    }
    assert.deepEqual(errors, []);
    console.log("表单/JSON 切换、必填校验、运行和复制、工具草稿、知识库分栏、快捷键、草稿恢复与三种窗口尺寸通过。");
  } finally { await browser.close(); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
