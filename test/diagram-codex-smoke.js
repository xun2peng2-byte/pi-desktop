"use strict";
const { CodexServer, resolveCodexBinary }=require("../src/main/codex-server");
const { DesktopTools } = require("../src/main/desktop-tools");
const { CodexAdapter }=require("../src/main/codex-adapter");
const { ArtifactStore }=require("../src/main/artifact-store");
const { ArtifactBridge }=require("../src/main/artifact-bridge");
const { createLayout,buildTaskEnvironment }=require("../src/main/extensions/test-runner-core");
const { spawn }=require("node:child_process");
const { setTimeout: delay }=require("node:timers/promises");
const assert=require("node:assert/strict");
const http=require("node:http");
const path=require("node:path");
const fs=require("node:fs");
async function smoke(legacy){
  const layout=createLayout();
  const env=buildTaskEnvironment(process.env,layout);
  const store=new ArtifactStore({root:path.join(layout.agentDir,"artifacts")});
  const bridge=new ArtifactBridge({store});
  let count=0;
  let legacyCall = 4;
  const requests=[];
  const service=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const data=Buffer.concat(chunks);
    if(!req.url.endsWith("/responses")){res.writeHead(404);res.end();return;}
    const body=JSON.parse(data);
    const num=++count;
    requests.push(body);
    if(!legacy) {
      for(const name of ["artifact","database","ssh_exec","browser","generate_image","memory"])assert.ok(body.tools.some(t=>t.name===name),name);
    } else if (num===3) {
      // 部分 app-server 直接列出会话工具，另一些版本先通过 tool_search 加载。
      const direct = body.tools.find(t=>t.type==="namespace" && t.name==="mcp__pi_desktop_session");
      if (direct) {
        assert.ok(direct.tools.some(t=>t.name==="artifact"));
        legacyCall = 3;
      } else assert.ok(body.tools.some(t=>t.type==="tool_search" && t.description.includes("pi_desktop_session")));
    } else if (num===4 && legacyCall===4) {
      const group=body.input.find(item=>item.type==="tool_search_output")?.tools?.find(t=>t.name==="mcp__pi_desktop_session");
      assert.ok(group?.tools.some(t=>t.name==="artifact"));
    }
    const drawing=body.tools?.find(t=>t.name==="draw_diagram");
    console.log(req.url,num,"tool",drawing?.type,drawing?.parameters?.properties?.action?.enum);
    res.writeHead(200,{"content-type":"text/event-stream"});
    function send(type,data){res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);}
    send("response.created",{response:{id:"res"+num,status:"in_progress",output:[]}});
    const args=JSON.stringify({action:"create",title:"架构图",nodes:[{id:"a",label:"Client"},{id:"b",label:"Gateway"}],edges:[{from:"a",to:"b"}]});
    const item=legacy && num===3 && legacyCall===4 ? {type:"tool_search_call",id:"tsc_3",call_id:"call_3",execution:"client",arguments:{query:"artifact"},status:"completed"}
    : legacy && num===legacyCall ? {type:"function_call",id:"fc_"+num,call_id:"call_"+num,namespace:"mcp__pi_desktop_session",name:"artifact",
      arguments:JSON.stringify({action:"create",title:"demo",type:"html",content:"demo"}),status:"completed"}
    : (num===1 || (!legacy && num===3)) && drawing ? {type:"function_call",id:"fc_"+num,call_id:"call_"+num,name:"draw_diagram",arguments:args,status:"completed"}
    : {type:"message",role:"assistant",id:"msg_"+num,status:"completed",content:[{type:"output_text",text:"已生成图解。",annotations:[]}]};
    send("response.output_item.added",{output_index:0,item:{...item,status:"in_progress",...(item.type==="function_call"?{arguments:""}:item.type==="message"?{content:[]}:{})}});
    send("response.output_item.done",{output_index:0,item});
    send("response.completed",{response:{id:"res"+num,status:"completed",output:[item]}});
    res.end();
  });
  await new Promise(r=>service.listen(0,"127.0.0.1",r));
  const base=`http://127.0.0.1:${service.address().port}/v1`;
  fs.writeFileSync(path.join(layout.codexHome,"config.toml"),`model_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="${base}"\nwire_api="responses"\nrequires_openai_auth=false\n`);
  const model={id:"gpt-5.4",name:"gpt-5.4",levels:["off"]};
  const kernel={
    accountKey:()=>"mock",snapshot:()=>({models:[model]}),verify:async()=>({linked:false}),status:async()=>({models:[model],connected:true}),
    serverFor:()=>{
      const srv=new CodexServer({binary:resolveCodexBinary(),cwd:layout.home,env,spawnFn:(file,args,opts)=>spawn(file,["app-server"],opts)});
      const call=srv.request.bind(srv);
      srv.request=async(m,p,t)=>{
        if(p?.modelProvider==="openai") p.modelProvider="fixture";
        const result=await call(m,p,t);
        if(result?.modelProvider==="fixture")result.modelProvider="openai";
        return result;
      };

      return srv;
    },
  };
  const desktop=new DesktopTools({services:{database:{},ssh:{},browser:{},image:{},memory:{handle:()=>({active:true,items:[{title:"test",text:"sample-project-fact"}]})}},
    artifactBridge:bridge,session:()=>({sessionFile:client.session.file,cwd:layout.home,running:true,busy:true,backend:"codex"})});
  const client=new CodexAdapter({desktop,sessionsRoot:layout.sessionDir,codexKernel:kernel,artifactBridge:bridge});
  let approvals=0;
  client.on("event",e=>{
    if(legacy && e.type==="extension_ui_request" && e.method==="confirm" && e.message.includes('"artifact"')) {
      approvals++;
      void client.command({type:"extension_ui_response",id:e.id,confirmed:true});
    }
  });
  client.on("stderr",s=>console.log(s));
  let timer;
  try {
    for(const i of [1,2]) {
      client.desktop=legacy && i===1 ? null : desktop;
      client.start({cwd:layout.home,initialModelId:model.id,resumeSessionFile:i===1?null:client.session.file});
      await client.ready;
      const finish=new Promise(resolve=>{
        function settled(event) {
          if(event.type!=="agent_settled")return;
          client.off("event",settled);
          resolve(event);
        }
        client.on("event",settled);
      });
      const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("Timed out")),18000)});
      const result=await Promise.race([client.prompt({message:legacy&&i===2?"生成页面":"画一张架构图"}).then(()=>finish),timeout]);
      assert.ok(!result.error,result.error);
      clearTimeout(timer);
      assert.equal(store.list().length,i);
      if(client.desktop)assert.ok(requests.some(body=>JSON.stringify(body.input).includes("sample-project-fact")), "memory reaches the model");
      assert.ok(!fs.readFileSync(client.session.file,"utf8").includes("sample-project-fact"), "injected context must not pollute chat history");
      const messages=fs.readFileSync(client.session.file,"utf8").trim().split("\n").map(line=>JSON.parse(line).message).filter(m=>m?.role==="toolResult");
      assert.equal(messages.at(-1).details?.type,legacy&&i===2?"html":"diagram");
      client.disconnect();
      await delay(450);
    }
    assert.equal(approvals,legacy?1:0);
    console.log(legacy?"Codex legacy MCP resume and single approval passed":"Codex dynamic tools and resume passed");
  }finally{
    clearTimeout(timer);
    client.stop();
    await desktop.shutdown();
    service.closeAllConnections();
    service.close();
    await fs.promises.rm(layout.root,{recursive:true,force:true,maxRetries:5,retryDelay:250});
  }
}
smoke(false).then(()=>smoke(true)).catch(e=>{console.error(e);process.exitCode=1});
