"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { ArtifactStore } = require("../src/main/artifact-store");
const { ArtifactBridge } = require("../src/main/artifact-bridge");
const { registerArtifactIpc } = require("../src/main/artifacts-ipc");
const { buildArtifactPage } = require("../src/main/artifact-protocol");
const { layoutDiagram } = require("../src/main/diagram-layout");
const { exportDiagram } = require("../src/main/diagram-render");

const create = {
  action:"create", title:"登录 & 注册", layout:"TB",
  nodes:[{id:"a",label:"输入账号",shape:"terminal"},{id:"b",label:"有效？",shape:"decision"},{id:"c",label:"读取资料",shape:"database"}],
  edges:[{from:"a",to:"b"},{from:"b",to:"c",label:"是"},{from:"b",to:"a",label:"重试",dashed:true}],
};
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-graph-test-"));
  t.after(()=>fs.rmSync(root, {force:true,recursive:true}));
  const store = new ArtifactStore({root});
  const events = [];
  const bridge = new ArtifactBridge({store, onChange:event=>events.push(event)});
  const invoke = (args, sessionFile = "first.jsonl")=>bridge.handle({action:"draw_diagram", args, cwd:root, sessionFile});
  return {store,root,invoke,events};
}

test("create, read, update and remove with version and session isolation", t=>{
  const {invoke,store,events}=setup(t);
  const {id,version}=invoke(create).details;
  assert.equal(version,1);
  assert.throws(()=>invoke({action:"read", id},"second.jsonl"),/本会话/);
  assert.throws(()=>invoke({action:"update", id,nodes:[{id:"x",label:"X"}]},"other.jsonl"),/本会话/);
  assert.equal(invoke({action:"update",id,nodes:[{id:"b",label:"账号有效？"}],removeNodes:["c"]}).details.version,2);
  assert.equal(JSON.parse(store.read(id,1).content).nodes.length,3);
  const {graph}=invoke({action:"read",id});
  assert.equal(graph.nodes.length,2);
  assert.equal(graph.nodes[1].label,"账号有效？");
  assert.equal(graph.nodes[1].shape,"decision");
  assert.equal(graph.edges.length,2);
  assert.deepEqual(events.map(x=>x.action),["create","update"]);
});
test("rejected edits never overwrite a valid diagram or open another card", t=>{
  const {invoke,store,events}=setup(t);
  const {id}=invoke(create).details;
  assert.throws(()=>invoke({action:"update",id,edges:[{from:"a",to:"missing"}]}),/不存在/);
  assert.throws(()=>invoke({action:"update",id,removeNodes:["a","b","c"]}),/至少/);
  assert.throws(()=>invoke({...create,nodes:[...create.nodes,create.nodes[0]]}),/重复/);
  assert.throws(()=>invoke({...create,nodes:Array(61).fill(create.nodes[0])}),/60/);
  assert.throws(()=>invoke({...create,edges:Array(101).fill(create.edges[0])}),/100/);
  assert.throws(()=>store.save({id,baseVersion:1,content:"{}"}));
  assert.equal(store.get(id).version,1);
  assert.equal(events.length,1);
});
test("SVG, draw.io and sandbox escape labels, user IDs and markup", ()=>{
  const attack='"><script>alert(1)</script>';
  const content=JSON.stringify({nodes:[{id:"__proto__",label:attack},{id:"constructor",label:"a & b"}],edges:[{from:"__proto__",to:"constructor",label:attack}]});
  const page=buildArtifactPage({type:"diagram",title:attack,content,inline:true});
  const xml=exportDiagram(content,attack,"drawio");
  const svg=exportDiagram(content,attack,"svg");
  for (const text of [page,xml,svg]){
    assert.ok(!text.includes("<script>alert(1)"));
    assert.ok(!text.includes("__proto__"));
    assert.match(text,/&lt;script/);
    assert.match(text,/a &amp; b/);
  }
  assert.match(xml,/source="n0" target="n1"/);
  assert.match(page,/Content-Security-Policy/);
});
test("cycle, self-loop, parallel and sequence message geometry are finite", ()=>{
  for(const layout of ["TB","LR","sequence"]) {
    const content=JSON.stringify({...create,layout,edges:[...create.edges,{from:"a",to:"a",label:"回环"},{from:"a",to:"b",label:"请求"}]});
    const g=layoutDiagram(content);
    for(const e of g.edges) for(const p of e.points) assert.ok(p.x>=0&&p.x<=g.width&&p.y>=0&&p.y<=g.height);
    for(const format of ["svg","drawio"]) assert.doesNotMatch(exportDiagram(content,create.title,format),/NaN|undefined|Infinity/);
    if (layout==="sequence") {
      const rows=g.edges.map(e=>e.points[0].y);
      assert.deepEqual(rows,[...rows].sort((a,b)=>a-b));
    }
  }
});
test("export IPC uses chosen version and default draw.io or SVG",async t=>{
  const {invoke,store,root}=setup(t);
  const {id}=invoke(create).details;
  invoke({id,action:"update",nodes:[{id:"c",label:"新资料"}]});
  const handlers={};
  registerArtifactIpc({store,fs,ipcMain:{handle:(key,fn)=>{handlers[key]=fn;}},BrowserWindow:{fromWebContents:()=>({})},
    dialog:{showSaveDialog:async(_win,opts)=>({filePath:path.join(root,opts.defaultPath)})}});
  const file=async (version,format)=>{
    const r=await handlers["artifacts:export"]({sender:{}},{id,version,format});
    assert.ok(r.ok,r.error);
    assert.equal(path.extname(r.file),format?".svg":".drawio");
    return fs.readFileSync(r.file,"utf8");
  };
  assert.match(await file(1),/读取资料/);
  assert.match(await file(2,"svg"),/新资料/);
});
