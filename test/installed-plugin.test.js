import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PNG } from "pngjs";
import { openUi } from "../scripts/panel-vm.js";
import { validateDesign } from "../src/protocol.js";

// 同时运行构建出的面板和沙箱。模拟 Figma 提供的文档、像素和存储，保留真实消息、HTTP 与 stdio 路径。
function openInstalledPlugin(info) {
  const sample=JSON.parse(fs.readFileSync("examples/sample.figdesign.json","utf8"));
  const png=Buffer.from(sample.assets[0].dataBase64,"base64");
  const page={id:"0:1",type:"PAGE",name:"Demo",children:[],selection:[]};
  const frame={id:"1:1",type:"FRAME",name:"Demo",parent:page,absoluteBoundingBox:sample.design.rootBounds,
    children:[],visible:true,exportAsync:async()=>png};
  frame.children.push({id:"1:2",type:"RECTANGLE",name:"Tile",parent:frame,visible:true,opacity:1,
    fills:[{type:"SOLID"}],absoluteBoundingBox:sample.design.layers[0].bounds,exportAsync:async()=>png});
  page.children.push(frame);
  page.selection=[frame];
  const key="figmabridge.bridge";
  const storage=new Map([[key,{port:45814,token:"expired-test-pairing"}]]);
  const ui=openUi((url,options)=>{
    const desktop="http://localhost:45814";
    assert.ok(url.startsWith(desktop+"/plugin/"));
    // 仅替换测试服务的动态端口，不访问用户的桌面服务。
    return fetch("http://127.0.0.1:"+info.port+url.slice(desktop.length),options);
  });
  const figma={fileKey:"demo-source",root:{name:"Demo",children:[page]},currentPage:page,mixed:Symbol("mixed"),
    clientStorage:{async getAsync(k){return storage.get(k);},async setAsync(k,v){storage.set(k,v);}},
    ui:{postMessage(message){
      const pluginMessage=structuredClone(message);
      queueMicrotask(()=>ui.window.onmessage({data:{pluginMessage}}));
    },resize(){}},
    showUI(){},on(){},getNodeByIdAsync:async id=>[frame,page,...frame.children].find(n=>n.id===id),
    loadAllPagesAsync:async()=>{},base64Encode:b=>Buffer.from(b).toString("base64")};
  const deliver=message=>{
    const copy=structuredClone(message);
    queueMicrotask(()=>figma.ui.onmessage(copy));
  };
  // 让分批打包按真实事件循环推进，关闭插件后计时器不能阻止测试退出。
  const timer=(fn,ms)=>setTimeout(fn,ms).unref();
  Object.assign(ui.context,{setTimeout:timer,clearTimeout,TextEncoder,TextDecoder,URL,btoa,atob});
  ui.context.parent.postMessage=({pluginMessage})=>deliver(pluginMessage);
  vm.runInNewContext(fs.readFileSync("dist/code.js","utf8"),{figma,__html__:"",Buffer,setTimeout:timer,clearTimeout});
  for (const message of ui.messages.splice(0)) deliver(message);
  return {el:ui.element,paired:()=>storage.get(key).token===info.token};
}

async function until(check) {
  const end=Date.now()+5000;
  do {
    if (await check()) return;
    await delay(30);
  } while (Date.now()<end);
  assert.fail("等待面板或服务状态变化超时");
}

test("installed panel recovers from rejected pairing, exports v1 and reconnects without granting access", {timeout:40000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"Bridge 安装 "));
  const env={...process.env,FIGMABRIDGE_DATA_DIR:dir,FIGMABRIDGE_PORT:"0"};
  const cli=command=>execFileSync(process.execPath,["src/cli.js",command],
    {encoding:"utf8",env,stdio:"pipe",windowsHide:true,timeout:12000});
  const client=new Client({name:"installed-panel",version:"1"});
  const infoPath=path.join(dir,"bridge.json");
  let panel;
  try {
    const config=JSON.parse(cli("config")).mcpServers.figmabridge;
    await client.connect(new StdioClientTransport({...config,env,stderr:"pipe"}));
    const info=JSON.parse(fs.readFileSync(infoPath,"utf8"));
    const call=(name,args={})=>client.callTool({name:"figma_"+name,arguments:args},undefined,{timeout:8000});
    const result=async(name,args)=>{
      const reply=await call(name,args);
      assert.ok(!reply.isError,name);
      return JSON.parse(reply.content[0].text);
    };
    const online=async count=>until(async()=>{
      const status=await result("status");
      return status.figmaClients.length===count && status.pendingCommands===0;
    });
    panel=openInstalledPlugin(info);
    const {el}=panel;
    await until(()=>el("bridgeLog").textContent.includes("Copy fresh pairing"));
    assert.equal(panel.paired(),false);
    await online(0);
    el("bridgeToken").value=info.token;
    el("bridgeConnect").click();
    await online(1);
    await until(panel.paired);
    assert.equal(el("bridgeVersionNote").hidden,true);
    const status=await result("status");
    assert.equal(status.figmaClients[0].versionMatch,true);
    const index=await result("list_pages");
    const args={clientId:status.figmaClients[0].clientId,documentId:index.documentId,
      pageId:index.currentPageId,nodeId:"1:1",scale:2};
    const before=await result("get_selection");
    assert.equal(before.nodes[0].id,args.nodeId);
    assert.equal(before.access.exportAllowed,false);
    const preview=await result("preflight_export",args);
    assert.equal(preview.estimate.layers,1);
    assert.ok((await call("export_design",args)).isError);
    assert.equal(fs.existsSync(path.join(dir,"outbox")),false);
    for (const id of ["allowExport","allowEdit"]) {
      el(id).checked=true;
      el(id).onchange();
    }
    const grant=(await result("get_selection")).access;
    assert.equal(grant.exportAllowed,true);
    assert.equal(grant.editNodeId,args.nodeId);
    const out=await result("export_design",args);
    assert.ok(path.resolve(out.path).startsWith(path.join(dir,"outbox")+path.sep));
    const pkg=validateDesign(JSON.parse(fs.readFileSync(out.path,"utf8")));
    assert.equal(pkg.version,1);
    assert.equal(pkg.nodes.length,2);
    assert.equal(pkg.assets.length,2);
    for (const asset of pkg.assets) PNG.sync.read(Buffer.from(asset.dataBase64,"base64"));
    el("bridgeDisconnect").click();
    await online(0);
    el("bridgeConnect").click();
    await online(1);
    const access=(await result("get_selection")).access;
    assert.ok(!access.exportAllowed && !access.editNodeId);
    assert.equal(el("allowExport").checked,false);
    assert.equal(el("allowEdit").checked,false);
    el("bridgeDisconnect").click();
    await online(0);
  } finally {
    if (panel && !panel.el("bridgeDisconnect").disabled) panel.el("bridgeDisconnect").click();
    await client.close();
    try {
      if (fs.existsSync(infoPath)) cli("stop");
    } catch(error) {
      if (fs.existsSync(infoPath) || !error.stderr?.includes("Service offline")) throw error;
    } finally {
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
    }
  }
});
