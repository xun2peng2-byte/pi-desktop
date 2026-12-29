"use strict";
const fs = require("node:fs");
/* global document, state, sendTextPrompt, api, createBlocksFromMessages, openCheckpointTimeline */
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { runIsolatedTest } = require("../src/main/extensions/test-runner-core");

const example = {
  action: "create", title: "订单支付流程",
  nodes: [
    { id: "start", label: "提交订单", shape: "terminal" },
    { id: "pay", label: "支付成功？", shape: "decision" },
    { id: "ok", label: "扣减库存" },
    { id: "no", label: "取消订单", color: "red" },
    { id: "db", label: "订单库", shape: "database" }
  ],
  edges: [
    { from: "start", to: "pay" }, { from: "pay", to: "ok", label: "是" },
    { from: "pay", to: "no", label: "否" }, { from: "ok", to: "db" }, { from: "no", to: "db", dashed: true }
  ]
};

async function serve() {
  let calls = 0;
  let isolatedProject;
  const server = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const hasTool = body.tools?.some(t=>t.function.name === "draw_diagram");
    const last = body.messages.at(-1);
    const guide = body.messages.some(m=>m.role==="system" && JSON.stringify(m).includes("draw_diagram"));
    console.log("mock", ++calls, req.url, hasTool,guide, last.role, String(last.content).slice(0,180));
    const message = body.messages.filter(m=>m.role==="user").at(-1);
    const update = JSON.stringify(message).includes("缓存");
    if (update && last.role === "user") {
      // Stand in for the model editing two files during this specific turn.
      for (const name of ["first.txt", "second.txt"]) {
        const file = path.join(isolatedProject, name);
        assert.equal(fs.readFileSync(file, "utf8"), "before");
        fs.writeFileSync(file, "after");
      }
    }
    const id = JSON.stringify(body.messages).match(/id: ([a-f0-9]{12})/)?.[1];
    const args = update ? { action: "update", id, nodes: [{ id:"cache", label:"写入缓存", color:"violet" }], edges:[...example.edges, {from:"db",to:"cache"}] } : example;
    const tool = last.role==="user" && hasTool && guide && calls<6 && JSON.stringify(message).includes("订单");
    res.writeHead(200,{"content-type":"text/event-stream"});
    const send=(delta,finish_reason=null)=>res.write("data: "+JSON.stringify({id:"chatcmpl_mock_"+calls,object:"chat.completion.chunk",model:"fixture",created:1,choices:[{index:0,delta,finish_reason}]})+"\n\n");
    send({role:"assistant"});
    if (tool) {
      send({tool_calls:[{index:0,id:"call_"+calls,type:"function",function:{name:"draw_diagram",arguments:""}}]});
      for (const part of JSON.stringify(args).match(/.{1,55}/g)) send({tool_calls:[{index:0,function:{arguments:part}}]});
      send({},"tool_calls");
    } else {
      send({content:update?"已补充缓存。":"已绘制订单流程。"});
      send({},"stop");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const modelsFile = "test/diagram-smoke-provider-"+process.pid+".json";
  fs.writeFileSync(modelsFile,JSON.stringify({providers:{fixture:{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,api:"openai-completions",apiKey:"test",models:[{id:"fixture",name:"Fixture",input:["text"]}]}}}));
  process.env.PI_DESKTOP_SMOKE_PROMPT="画一张订单支付流程图，区分成功与失败";
  try {
    const run=await runIsolatedTest({cwd:process.cwd(),ui:true,modelsFile,onReady: ({isolation}) => { isolatedProject = path.join(isolation.userData, "empty-project"); },nodePath:process.env.DIAGRAM_TEST_APP,command:"node test/diagram-app-smoke.js child",timeoutMs:90000});
    console.log(run.artifactDir,run.output);
    assert.equal(run.exitCode,0);
  }finally{
    server.closeAllConnections();server.close();fs.unlinkSync(modelsFile);
  }
}
async function child() {
  const browser=await chromium.connectOverCDP("http://127.0.0.1:"+process.env.CDP_PORT);
  const context=browser.contexts()[0];
  let page;
  try{
    for(let i=0;i<150&&!page;i++){
      page=context.pages().find(p=>p.url().includes("index.html"));
      if(!page)await new Promise(r=>setTimeout(r,100));
    }
    assert.ok(page,context.pages().map(p=>p.url()).join(", "));
    page.on("pageerror", e=>console.error(e));
    page.on("console",m=>{if(m.type()==="error"||m.text().startsWith("frames"))console.log("console",m.text().slice(0,210))});
    const stage=page.locator(".chat-interactive .av-frame:not(.av-frame-pending)");
    page.setDefaultTimeout(10000);
    const waitFrame=async n=>{
      await page.waitForFunction(count => document.querySelectorAll(".chat-interactive .av-frame:not(.av-frame-pending)").length >= count,
        n, { timeout: 25000, polling: 125 });
      await page.waitForFunction(()=>!state.isStreaming,null,{timeout:8000});
      const info=await page.evaluate(()=>state.blocks.filter(b=>b.kind==="interactive").map(b=>b.info));
      console.log("diagrams",info);
      assert.equal(info.length,n);assert.equal(info.at(-1).version,n);
      assert.equal(await page.locator(".has-artifact-dock").count(),0);
      const url = await stage.nth(n - 1).getAttribute("src");
      console.log("loaded diagram", url, page.frames().map(f => f.url().split("?")[0].slice(0, 90)));
      const frame = page.frames().find(f => f.url() === url);
      assert.ok(frame, "Diagram frame URL does not match");
      // The iframe can have its final URL before its ResizeObserver and
      // sandbox controls have run. Measure only after it has a real layout.
      await stage.nth(n - 1).evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
      let layout;
      for (let attempt = 0; attempt < 100; attempt++) {
        layout = await frame.evaluate(() => ({
          width: document.querySelector(".viewport")?.clientWidth,
          svg: document.querySelector(".viewport svg")?.getBoundingClientRect().width,
          fit: document.querySelector('[aria-label="适应画布"]')?.textContent,
          ready: typeof document.querySelector('[aria-label="放大"]')?.onclick === "function",
        }));
        if (layout.width > 0 && layout.svg > 0 && layout.ready && layout.fit?.endsWith("%")) break;
        await new Promise(resolve => setTimeout(resolve, 80));
      }
      assert.ok(layout.width > 0 && layout.ready, "Diagram not laid out " + JSON.stringify(layout));
      const result = await frame.evaluate(() => {
        const svg = document.querySelector(".viewport svg");
        const fit = document.querySelector('[aria-label="适应画布"]');
        const zoom = document.querySelector('[aria-label="放大"]');
        fit.click();
        const width = svg.getBoundingClientRect().width;
        zoom.click();
        const after = svg.getBoundingClientRect().width;
        fit.click();
        return { text: svg.textContent, width, after };
      });
      assert.match(result.text, /订单库/);
      if (n === 2) assert.match(result.text, /写入缓存/);
      console.log("zoom", n, result.width, result.after);
      assert.ok(result.width > 0 && result.after > result.width, "Zoom should enlarge the SVG");
    };
    await waitFrame(1);
    await page.evaluate(() => api.checkpoint({ action: "list", sessionFile: state.activeFile }));
    const project = path.join(process.env.PI_TEST_ROOT, "user-data", "empty-project");
    const cwd = await page.evaluate(() => state.cwd);
    assert.equal(fs.realpathSync(cwd), fs.realpathSync(project));
    const first = path.join(project, "first.txt"), second = path.join(project, "second.txt");
    fs.writeFileSync(first, "before", {flag:"wx"});
    fs.writeFileSync(second, "before", {flag:"wx"});
    await page.evaluate(()=>sendTextPrompt("在订单库后面加一个写入缓存的步骤"));
    await waitFrame(2);
    const replay=await page.evaluate(async()=>{
      const data=await api.loadInitialHistory(state.activeFile);
      const built=createBlocksFromMessages(data.page.messages,data.page);
      return built.blocks.filter(b=>b.kind==="interactive").map(b=>b.info);
    });
    console.log("history",replay);
    assert.deepEqual(replay.map(i=>i.version),[1,2]);
    assert.equal(replay[0].id,replay[1].id);
    const timeline = await page.evaluate(() => api.checkpoint({ action: "list", sessionFile: state.activeFile }));
    assert.ok(timeline.ok, timeline.error);
    assert.deepEqual(timeline.records[0].files.slice().sort(), ["first.txt", "second.txt"]);
    await page.evaluate(() => { void openCheckpointTimeline(); });
    await page.waitForFunction(() => document.querySelector(".wb-checkpoints .wb-preview")?.textContent.includes("before"), null, {polling: 80});
    await page.evaluate(() => {
      document.querySelector('.wb-checkpoints input[aria-label="选择 second.txt"]').click();
      document.querySelector("dialog.wb-dialog .wb-bar button.wb-primary").click();
    });
    await page.waitForFunction(() => document.querySelector("dialog.wb-dialog .wb-status")?.textContent.includes("已回退"), null, {polling: 80});
    assert.equal(fs.readFileSync(first, "utf8"), "before");
    assert.equal(fs.readFileSync(second, "utf8"), "after");
    await page.evaluate(() => document.querySelector("dialog.wb-dialog .wb-bar button").click());
    await page.waitForFunction(() => document.querySelector("dialog.wb-dialog .wb-status")?.textContent.includes("已撤销"), null, {polling: 80});
    assert.equal(fs.readFileSync(first, "utf8"), "after");
    assert.equal(fs.readFileSync(second, "utf8"), "after");
    console.log("checkpoint timeline, selective restore and undo passed");
  }catch(err){
    console.error(err);
    if (page) console.log("Remaining frames", page.frames().map(f => f.url().slice(0, 90)));
    throw err;
  }finally{await browser.close()}
}
(process.argv.includes("child")?child():serve()).catch(e=>{console.error(e);process.exitCode=1});
