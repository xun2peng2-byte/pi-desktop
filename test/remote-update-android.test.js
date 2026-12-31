"use strict";
const { test }=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const fs=require("node:fs");
const crypto=require("node:crypto");
const path=require("node:path");
const os=require("node:os");
const { RemoteControlManager,sessionCommand }=require("../src/main/remote-control");
const {RemoteUploads}=require("../src/main/remote-uploads");
const {releaseVersion,downloadPage}=require("../tools/publish-android");
const {remoteBundle}=require("../src/main/remote-view");
const deviceId="qa-device-001";
const file="phone.jsonl";
const metadata=bytes=>({name:"report.xlsx",size:bytes.length,sha256:crypto.createHash("sha256").update(bytes).digest("hex")});
const root=t=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),"android-updates-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:5}));return dir};
function create(t,extra={}){
 const directory=root(t);
 const config={};
 let now=1000000000;
 const sent=[],calls=[];
 class Socket extends EventEmitter{ close(){} }
 const opts={hostName:"Q",WebSocket:Socket,defaultWebUrl:"https://example.invalid/",defaultRelayUrl:"wss://example.invalid/ws",qrcode:{toDataURL:async()=>"test"},
 codec:{encrypt:s=>"encrypted:"+s,decrypt:s=>s.slice(10)},configStore:{read:()=>config,update:fn=>fn(config)},now:()=>now,
 attachmentRoot:directory,channelStates:()=>[{file,cwd:directory}],getNavigation:()=>({sessions:[{file,cwd:directory}]}),
 mountSession:()=>({state:{sessionFile:file}}),sendCommand:async command=>{calls.push(command);return {success:true}},...extra};
 const make=()=>{const m=new RemoteControlManager(opts);m.deliver=async p=>sent.push(p);t.after(()=>m.shutdown());return m;};
 return {directory,config,make,sent,calls,advance:days=>{now+=days*86400000;}};
}
test("legacy unexpired trust upgrades, survives years, and is destroyed by stop/revoke",async t=>{
 const {make,advance,config}=create(t);
 const m=make();const first=await m.startPairing();await m.handlePayload({type:"hello_device",deviceId});
 assert.equal(first.expiresAt,null);
 assert.ok(config.remoteControl.pairing.secretEncrypted);assert.equal(config.remoteControl.pairing.secret,undefined);
 m.shutdown();delete config.remoteControl.pairing.persistent;config.remoteControl.pairing.expiresAt=1000009000;
 const after=make();assert.equal((await after.resume()).pairUrl,first.pairUrl);
 assert.ok(config.remoteControl.pairing.persistent);
 after.shutdown();advance(3650);
 const next=make();assert.equal((await next.resume()).pairUrl,first.pairUrl);assert.ok(next.status().paired);
 next.deviceAction("revoke",deviceId);assert.equal(config.remoteControl.pairing,null);assert.equal((await make().resume()).active,false);
 const fresh=make();assert.notEqual((await fresh.startPairing()).pairUrl,first.pairUrl);
 fresh.stopPairing();assert.equal((await make().resume()).active,false);
});
test("expired trust and missing secure store cannot return", async t=>{
 const {make,config}=create(t);const m=make();await m.startPairing();m.shutdown();
 delete config.remoteControl.pairing.persistent;config.remoteControl.pairing.expiresAt=1;
 assert.equal((await make().resume()).active,false);
 const temp=create(t,{codec:null});assert.equal((await temp.make().startPairing()).sessionOnly,true);assert.equal(temp.config.remoteControl.pairing,null);
});
test("encrypted session protocol gates upload, delivers a checked batch only to its session once",async t=>{
 const {make,sent,calls,directory}=create(t),m=make();await m.startPairing();
 const send=async command=>{await m.handlePayload({type:"command",deviceId,file,localId:crypto.randomUUID(),command});return sent.at(-1).response;};
 const bytes=crypto.randomBytes(630100);
 const start={type:"upload_start",files:[metadata(bytes),metadata(Buffer.alloc(0))]};
 assert.equal((await send(start)).success,false);
 await m.handlePayload({type:"hello_device",deviceId});
 assert.equal((await send(start)).success,false);
 await m.subscribe(deviceId,file);
 assert.equal(sent.at(-1).fileUploads,true);
 const {uploadId,chunkSize}= (await send(start)).data;
 assert.equal(sent.at(-1).ephemeral,true);
 assert.equal((await send({type:"prompt",message:"read",uploadId})).success,false);
 assert.equal(calls.length,0);
 for(let offset=0;offset<bytes.length;offset+=chunkSize)
  assert.ok((await send({type:"upload_chunk",uploadId,index:0,offset,data:bytes.subarray(offset,offset+chunkSize).toString("base64")})).success);
 assert.ok((await send({type:"upload_chunk",uploadId,index:1,offset:0,data:""})).success);
 assert.ok((await send({type:"prompt",message:"read",uploadId})).success);
 assert.equal((await send({type:"prompt",message:"read",uploadId})).success,false);
 assert.equal(calls.length,1);assert.equal(calls[0].__sessionFile,file);assert.ok(calls[0].message.includes(path.join(directory,uploadId,"1-report.xlsx")));
 assert.ok(bytes.equals(fs.readFileSync(path.join(directory,uploadId,"1-report.xlsx"))));
 assert.equal(fs.statSync(path.join(directory,uploadId,"2-report.xlsx")).size,0);
});
test("invalid file metadata, offset, destination, digest and cross-device use are rejected",async t=>{
 const directory=root(t),u=new RemoteUploads(directory),bytes=Buffer.from("abc"),item=metadata(bytes);
 await assert.rejects(u.begin(deviceId,file,[{...item,size:67108865}]));
 await assert.rejects(u.begin(deviceId,file,Array(9).fill(item)));
 const {uploadId}=await u.begin(deviceId,file,[{...item,name:"../../bad\\path/CON:escape"}]);
 const req={uploadId,index:0,offset:0,data:bytes.toString("base64")};
 await assert.rejects(u.write(deviceId,"other",req));await assert.rejects(u.write("other",file,req));
 await assert.rejects(u.write(deviceId,file,{...req,offset:1}));await assert.rejects(u.write(deviceId,file,{...req,data:"ab"}));
 assert.equal((await u.write(deviceId,file,req)).offset,3);
 const text=await u.take(deviceId,file,uploadId);assert.equal(text.includes("../"),false);
 const next=await u.begin(deviceId,file,[item]);
 await assert.rejects(u.write(deviceId,file,{...req,uploadId:next.uploadId,data:Buffer.from("bad").toString("base64")}));
 assert.equal(u.pending.size,0);
});
test("Fast is a boolean capability, not an arbitrary wire tier",()=>{
 assert.throws(()=>sessionCommand({type:"set_fast_mode",enabled:"priority",modelId:"m"}));
 assert.deepEqual(sessionCommand({type:"set_fast_mode",enabled:false,modelId:"m",tier:"ultrafast"}),{type:"set_fast_mode",enabled:false,modelId:"m"});
 const {state}=remoteBundle({state:{model:{id:"m",provider:"codex-app-server",fastTier:"priority",headers:{token:"private"}},fastMode:true}});
 assert.equal(state.model.fastAvailable,true);assert.equal(state.fastMode,true);assert.equal(state.model.headers,undefined);
});
test("publisher increments version name and code and renders all page references",()=>{
 const source="versionName '1.0.5'\nversionCode 6";
 assert.equal(releaseVersion(source,null),source);
 assert.equal(releaseVersion(source,{packageName:"cn.pidesktop.remote",versionCode:9,versionName:"1.2.8"}),"versionName '1.2.9'\nversionCode 10");
 const page=downloadPage(fs.readFileSync(path.resolve(__dirname,"../deploy/pi-desktop-site/site/android/index.html"),"utf8"),{versionName:"1.1.23",size:1240,sha256:"e".repeat(64)});
 assert.equal(page.split("pi-remote-android-1.1.23.apk").length,4);
});
