import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { validateDesign } from "../src/protocol.js";
import { BUILD_VERSION } from "../src/build-info.js";
import { installCreationFixture, sampleCard } from "../scripts/creation-fixture.js";
import { installAdjustments } from "../scripts/adjustment-fixture.js";
import { ASSET_TRANSFER, assetTransferHeader, assetTransferParts } from "../src/package-json.js";

// 测试端口的服务可能在检查连接文件与启动停止命令之间自动退出。仍在线或报其他错误时要让测试失败。
function stopTestService(infoPath, stop) {
  if (!fs.existsSync(infoPath)) return;
  try {
    stop();
  } catch (error) {
    if (error.status !== 1 || error.stderr?.toString().trim() !== "[figmabridge-mcp] Service offline." ||
        fs.existsSync(infoPath)) throw error;
  }
}

test("test cleanup accepts only an expired host with no connection file", t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"figmabridge-cleanup-"));
  const infoPath=path.join(dir,"bridge.json");
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  const failure=message=>Object.assign(new Error(message),{status:1,stderr:Buffer.from("[figmabridge-mcp] "+message+"\n")});
  const offline=failure("Service offline.");
  fs.writeFileSync(infoPath,"{}");
  assert.throws(()=>stopTestService(infoPath,()=>{ throw offline; }),offline);
  assert.throws(()=>stopTestService(infoPath,()=>{
    fs.unlinkSync(infoPath);
    throw failure("Service in use.");
  }),/Service in use/);
  fs.writeFileSync(infoPath,"{}");
  stopTestService(infoPath,()=>{ fs.unlinkSync(infoPath); throw offline; });
  stopTestService(infoPath,()=>assert.fail("no host to stop"));
});

// 真实 stdio、本机 HTTP 和插件脚本。只模拟 Figma 提供的节点和像素。
test("standalone CLI, MCP, plugin and design package", {timeout:30000}, async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"figmabridge-"));
  const env={...process.env,FIGMABRIDGE_PORT:"0",FIGMABRIDGE_DATA_DIR:dir};
  const config=JSON.parse(execFileSync(process.execPath,["src/cli.js","config"],{env}));
  const client=new Client({name:"demo",version:"1"});
  const infoPath=path.join(dir,"bridge.json");
  t.after(async()=>{
    await client.close();
    stopTestService(infoPath,()=>execFileSync(process.execPath,["src/server.js","--stop"],{env,stdio:"pipe"}));
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  });
  await client.connect(new StdioClientTransport({...config.mcpServers.figmabridge,env,stderr:"pipe"}));
  const call=(name,args={})=>client.callTool({name:"figma_"+name,arguments:args});
  function parse(reply) {
    assert.ok(!reply.isError,reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }
  const tools=(await client.listTools()).tools;
  // 两种语言的入口文档都应覆盖实际服务，防止升级后继续展示旧命令。
  for (const file of ["README.md","README.zh-CN.md"]) {
    const readme=fs.readFileSync(file,"utf8");
    const documented=new Set(readme.match(/\bfigma_[a-z_]+\b/g));
    assert.deepEqual([...documented].sort(),tools.map(tool=>tool.name).sort(),file);
  }
  assert.equal(tools.find(tool=>tool.name==="figma_preflight_export").annotations.readOnlyHint,true);
  const preflightInputs=tools.find(tool=>tool.name==="figma_preflight_export").inputSchema;
  assert.ok(preflightInputs.properties.fontGroupLimit && !preflightInputs.required.includes("fontGroupLimit"));
  assert.equal(tools.find(tool=>tool.name==="figma_export_design").inputSchema.properties.fontGroupLimit,undefined);
  assert.equal(preflightInputs.properties.checkImageReferences.type,"boolean");
  assert.ok(!preflightInputs.required.includes("checkImageReferences"));
  assert.equal(tools.find(tool=>tool.name==="figma_export_design").inputSchema.properties.checkImageReferences,undefined);
  const {token,port}=JSON.parse(fs.readFileSync(infoPath));
  const base="http://127.0.0.1:"+port;
  assert.equal((await fetch(base+"/status")).status,401);
  assert.equal(JSON.stringify(parse(await call("status"))).includes(token),false);
  const clientId="test";
  const auth={authorization:"Bearer "+token};
  const post=(endpoint,body)=>fetch(base+"/plugin/"+endpoint,{method:"POST",headers:auth,
    body:JSON.stringify({clientId,...body})});
  const source=JSON.parse(fs.readFileSync("examples/sample.figdesign.json","utf8"));
  const png=Buffer.from(source.assets[0].dataBase64,"base64");
  const page={id:"0:1",name:"Demo",type:"PAGE",children:[],selection:[]};
  const frame={id:"1:1",name:"Demo",type:"FRAME",parent:page,absoluteBoundingBox:source.design.rootBounds,
    children:[],exportAsync:async()=>png};
  frame.children.push({id:"I1:2;2:3",name:"Tile",type:"RECTANGLE",parent:frame,opacity:1,
    fills:[{type:"SOLID"}],absoluteBoundingBox:source.design.layers[0].bounds,exportAsync:async()=>png});
  page.children.push(frame);
  page.selection=[frame];
  let reply;
  const figma={fileKey:"demo-source",root:{children:[page]},currentPage:page,mixed:Symbol("mixed"),
    ui:{postMessage(m){ if(m.type==="agent-result") reply=m; }},showUI(){},on(){},
    getNodeByIdAsync:async id=>[frame,page,...frame.children].find(n=>n.id===id),loadAllPagesAsync:async()=>{}};
  const plugin=vm.createContext({figma,__html__:"",Buffer,console});
  vm.runInContext(fs.readFileSync("dist/code.js","utf8"),plugin);
  const registration=await post("register",{fileKey:figma.fileKey});
  assert.equal(registration.status,200);
  assert.equal((await registration.json()).serviceVersion,BUILD_VERSION);
  const status=()=>call("status").then(parse);
  assert.equal((await status()).bridge.version,BUILD_VERSION);
  assert.equal((await status()).figmaClients[0].versionMatch,null);
  await post("info",{pluginVersion:"0.1.0"});
  assert.equal((await status()).figmaClients[0].versionMatch,false);
  await post("info",{pluginVersion:BUILD_VERSION});
  assert.equal((await status()).figmaClients[0].versionMatch,true);
  async function take(type) {
    const poll=await fetch(base+"/plugin/poll?clientId=test&wait=3000",{headers:auth});
    assert.equal(poll.status,200,type);
    const {command}=await poll.json();
    if(type) assert.equal(command.type,type);
    return command;
  }
  async function request(name,args,count=1){
    const result=call(name,args);
    for (let i=0;i<count;i++) {
      const command=await take();
      reply=null;
      await plugin.handleAgentCommand(command.requestId,command);
      assert.ok(reply);
      await post("result",reply);
    }
    return result;
  }
  const index=parse(await request("list_pages"));
  const ref=parse(await request("resolve_id",{id:index.pages[0].sourceId}));
  assert.equal(ref.pageId,page.id);
  const selected=parse(await request("get_selection"));
  assert.equal(selected.nodes[0].id,frame.id);
  const args={clientId,documentId:index.documentId,pageId:page.id,nodeId:frame.id,scale:2};
  await t.test("creation is previewed and committed over MCP then read by root ID",async()=>{
    const target={...frame,id:"55:1",children:[]};
    page.children.push(target);
    const previous={...figma};
    const {created}=installCreationFixture(figma,page,target);
    try {
      const spec={clientId,documentId:index.documentId,pageId:page.id,nodeId:target.id,layers:sampleCard()};
      assert.ok((await call("preview_create",{...spec,layers:[spec.layers[1]]})).isError);
      const {planId,layers}=parse(await request("preview_create",spec));
      assert.equal(layers.length,5);
      assert.ok((await request("apply_create",{clientId,planId})).isError);
      assert.equal(created.length,0);
      figma.ui.onmessage({type:"review-create",planId,approved:true});
      assert.ok((await call("apply_create",{clientId,planId,layers:[]})).isError);
      const applied=parse(await request("apply_create",{clientId,planId}));
      const tree=parse(await request("get_screen_details",{clientId,nodeId:applied.rootId,depth:4}));
      assert.deepEqual(tree.nodes.map(n=>n.nodeId),applied.layers.map(n=>n.nodeId));
      assert.equal(tree.nodes[4].parentId,tree.nodes[2].nodeId);
      assert.equal(tree.nodes[4].text,"Open");
      assert.ok((await request("apply_create",{clientId,planId})).isError);
      assert.equal(created.length,5);
    } finally {
      page.selection=[frame];
      page.children=page.children.filter(n=>n!==target);
      for (const key of Object.keys(figma)) if (!(key in previous)) delete figma[key];
      Object.assign(figma,previous);
    }
  });
  await t.test("resource search and the three one-shot adjustments cross stdio and HTTP",async()=>{
    const previous={...figma}, state={...page,children:page.children.slice()};
    const c=installAdjustments(figma,page);
    try {
      const scope={clientId,pageId:page.id,documentId:index.documentId};
      const lookup=kind=>request("list_resources",{...scope,kind}).then(parse);
      const list=await lookup("component"), styles=await lookup("paintStyle");
      assert.equal(list.items.length,1);
      assert.equal(styles.items.length,2);
      for (const change of [{kind:"layout"},{kind:"layout",top:2,width:1},
        {kind:"instance",sourceId:"a",url:"test"},{kind:"paintStyle",sourceId:"a",x:1}])
        assert.ok((await call("preview_adjust",{...scope,nodeId:c.root.id,change})).isError);
      for(const [target,change] of [[c.flow,{kind:"layout",left:14,gap:8}],
        [c.root,{kind:"instance",sourceId:list.items[0].id,x:10,y:200}],
        [c.rect,{kind:"paintStyle",sourceId:styles.items[1].id}]]) {
        c.select(target);
        const preview={...scope,nodeId:target.id,change};
        assert.ok((await request("preview_adjust",{...preview,pageId:"wrong"})).isError);
        const plan=parse(await request("preview_adjust",preview));
        const submit={clientId,planId:plan.planId};
        assert.ok((await request("apply_adjust",submit)).isError);
        figma.ui.onmessage({type:"review-adjust",planId:plan.planId,approved:true});
        assert.ok((await call("apply_adjust",{...submit,change})).isError);
        const receipt=parse(await request("apply_adjust",submit));
        assert.equal(receipt.applied,true);
        assert.equal(receipt.nodeId,target.id);
        assert.equal(receipt.kind,change.kind);
        assert.ok((await request("apply_adjust",submit)).isError);
      }
      assert.equal(c.flow.itemSpacing,8);
      assert.equal(c.flow.paddingLeft,14);
      assert.equal(c.root.children[1].type,"INSTANCE");
      assert.equal(c.rect.fillStyleId,styles.items[1].id);
    } finally {
      for(const [obj,initial] of [[figma,previous],[page,state]]) {
        for(const key of Object.keys(obj)) if (!(key in initial)) delete obj[key];
        Object.assign(obj,initial);
      }
    }
  });
  frame.gridStyleId="grid";
  Object.assign(frame,{layoutMode:"HORIZONTAL",itemSpacing:-2,layoutWrap:"WRAP"});
  Object.assign(frame.children[0],{layoutSizingHorizontal:"FILL",layoutGrow:1});
  figma.getStyleByIdAsync=async id=>({id,name:"Grid",type:"GRID",layoutGrids:[{pattern:"GRID",sectionSize:8}]});
  frame.children[0].componentPropertyReferences={visible:"Show#2:3"};
  frame.children[0].reactions=[{trigger:{type:"ON_HOVER"},actions:[{type:"NODE",navigation:"CHANGE_TO",destinationId:"other"}]}];
  const metadata={includeDesignSystem:true,includeComponents:true,includePrototype:true};
  const details=parse(await request("get_screen_details",{clientId,nodeId:frame.id,...metadata}));
  assert.equal(details.prototype.reactions[0].actions[0].targetScope,"outside");
  assert.equal(details.components.references[0].name,"Show#2:3");
  assert.equal(details.designSystem.styles[0].layoutGrids[0].sectionSize,8);
  await t.test("read-only preflight needs no grant, render, metadata lookup or output directory",async()=>{
    const original=frame.exportAsync, readStyle=figma.getStyleByIdAsync;
    let calls=0;
    frame.exportAsync=frame.children[0].exportAsync=figma.getStyleByIdAsync=()=>{calls++;throw Error("unexpected render or read");};
    try {
      assert.ok((await request("preflight_export",{...args,documentId:"other"})).isError);
      assert.ok((await request("preflight_export",{...args,pageId:"other"})).isError);
      const data=parse(await request("preflight_export",{...args,...metadata},2));
      assert.deepEqual(data.source,source.source);
      assert.equal(data.estimate.nodes,2);
      assert.equal(data.estimate.assets,2);
      assert.equal(data.estimate.layers,1);
      assert.equal(data.estimate.reduced.scale,1);
      assert.ok(data.estimate.rgbaBytes>data.estimate.reduced.rgbaBytes);
      assert.deepEqual(Object.keys(data).sort(),["estimate","source"]);
      assert.equal(data.estimate.largest.kind,"reference");
      assert.ok(!("topSlices" in data.estimate));
      assert.ok(!("fonts" in data.estimate));
      assert.ok(!("imageReferences" in data.estimate));
      const slices=parse(await request("preflight_export",{...args,mode:"noReference"},2)).estimate;
      const ref=parse(await request("preflight_export",{...args,mode:"referenceOnly"},2)).estimate;
      assert.equal(ref.rgbaBytes,data.estimate.referenceRgbaBytes);
      assert.equal(slices.referenceRgbaBytes,0);
      assert.equal(slices.rgbaBytes+ref.rgbaBytes,data.estimate.rgbaBytes);
      assert.equal(slices.assets,1);
      assert.equal(slices.layers,1);
      assert.equal(calls,0);
      assert.equal(plugin.exportAllowed,false);
      assert.ok(!fs.existsSync(path.join(dir,"outbox")));
      assert.ok(!fs.existsSync(path.join(dir,"screenshots")));
    } finally {
      frame.exportAsync=frame.children[0].exportAsync=original;
      figma.getStyleByIdAsync=readStyle;
    }
  });
  await t.test("font preflight sends counts or bounded missing faces without export access",async()=>{
    const before=frame.children, original=plugin.agentPreflightExport;
    const preview=async options=>parse(await request("preflight_export",{...args,mode:"referenceOnly",...options},2)).estimate;
    const make=(id,fontName,hasMissingFont=true)=>({type:"TEXT",name:"Secret layer",characters:"Secret text",id,
      parent:frame,hasMissingFont,fontName,absoluteBoundingBox:frame.absoluteBoundingBox});
    const a={family:"Test",style:"Bold"},b={family:"Test",style:"Italic"};
    try {
      for(const fontGroupLimit of [-1,1.5,21,true,null,"1"])
        assert.ok((await call("preflight_export",{...args,fontGroupLimit})).isError);
      const empty=await preview({mode:"markedThenAuto",fontGroupLimit:20,sliceLimit:1});
      assert.equal(empty.fonts.total,0);
      assert.deepEqual(empty.fonts.groups,[]);
      assert.equal(empty.fonts.groupsTruncated,false);
      assert.equal(empty.topSlices.length,1);
      frame.children=[make("private-1",a),make("private-2",b),make("private-3",a),
        make("private-4",figma.mixed),make("private-5",figma.mixed,false),make("private-6",null),
        make("private-7",{family:"Uncertain",style:"Bold"},null),{...make("private-8",a),visible:false}];
      const counts={total:7,missing:5,unknown:1,mixed:2,mixedMissing:1,unnamedMissing:1,faceCount:2};
      const rows=[{...a,count:2,labelTruncated:false},{...b,count:1,labelTruncated:false}];
      assert.deepEqual((await preview({fontGroupLimit:0})).fonts,{...counts,groups:[],groupsTruncated:true});
      assert.deepEqual((await preview({fontGroupLimit:1})).fonts,{...counts,groups:rows.slice(0,1),groupsTruncated:true});
      const full=await preview({fontGroupLimit:20,...metadata});
      assert.deepEqual(full.fonts,{...counts,groups:rows,groupsTruncated:false});
      assert.doesNotMatch(JSON.stringify(full),/private-|Secret|Uncertain|characters|token|lineage/);
      // 两个原名只在被截短的中段不同，不能按传输标签去重。
      frame.children=["A","B"].map(id=>make(id,{family:"f".repeat(50)+"🌱"+id+"z".repeat(30),
        style:"x".repeat(50)+"🌱"+"b".repeat(11)}));
      const long=(await preview({fontGroupLimit:2})).fonts;
      assert.equal(long.groups.length,2);
      assert.deepEqual(long.groups[0],long.groups[1]);
      assert.equal(long.groups[0].labelTruncated,true);
      assert.equal(long.groupsTruncated,false);
      // 旧请求没有开启检查，服务端也要剔除插件意外附带的字体数据。
      plugin.agentPreflightExport=async payload=>{
        const result=await original(payload);
        if(!result.estimate.fonts)result.estimate.fonts=full.fonts;
        result.estimate.fonts.private="Unexpected";
        result.estimate.fonts.groups[0].token="Unexpected";
        return result;
      };
      assert.equal((await preview({})).fonts,undefined);
      assert.deepEqual((await preview({fontGroupLimit:2})).fonts,long);
      assert.equal(plugin.exportAllowed,false);
      assert.ok((await request("export_design",args,2)).isError);
      assert.ok(!fs.existsSync(path.join(dir,"outbox")));
    } finally {
      plugin.agentPreflightExport=original;
      frame.children=before;
    }
  });
  await t.test("font preflight refuses unsupported plugins, impossible totals and invalid group lists",async()=>{
    const before=frame.children, original=plugin.agentPreflightExport;
    frame.children=Array.from({length:6},(_,i)=>({type:"TEXT",id:"t"+i,parent:frame,hasMissingFont:true,
      fontName:{family:"Test",style:i<3?"A":i<5?"B":"C"},absoluteBoundingBox:frame.absoluteBoundingBox}));
    try {
      const faults={
        old:result=>{delete result.fonts;},
        excess:({fonts:f})=>f.total=8,
        overlap:({fonts:f})=>f.unknown=1,
        mixed:({fonts:f})=>f.mixed=1,
        missing:({fonts:f})=>f.mixedMissing=1,
        unnamed:({fonts:f})=>f.unnamedMissing=5,
        count:({fonts:f})=>f.faceCount=0,
        partial:({fonts:f})=>f.groups.pop(),
        overLimit:({fonts:f})=>f.groups.push({...f.groups[1],count:1,style:"C"}),
        flag:({fonts:f})=>f.groupsTruncated=false,
        duplicate:({fonts:f})=>f.groups[1].style="A",
        order:({fonts:f})=>f.groups.reverse(),
        tooFew:({fonts:f})=>f.groups[1].count=1,
        tooMany:({fonts:f})=>f.groups[1].count=3,
        name:({fonts:f})=>f.groups[0].family="x".repeat(65),
        invalid:({fonts:f})=>f.groups[0].style="\ud800",
        fakeTruncation:({fonts:f})=>f.groups[0].labelTruncated=true
      };
      for(const [fault,inject] of Object.entries(faults)) {
        plugin.agentPreflightExport=async payload=>{
          const result=await original(payload);
          inject(result.estimate);
          return result;
        };
        const response=await request("preflight_export",{...args,mode:"referenceOnly",fontGroupLimit:2},2);
        assert.ok(response.isError,fault);
        if(fault==="old")assert.match(response.content[0].text,/updated plugin/);
      }
      assert.ok(!fs.existsSync(path.join(dir,"outbox")));
    } finally {
      plugin.agentPreflightExport=original;
      frame.children=before;
    }
  });
  await t.test("image reference preflight crosses stdio and HTTP with counts only and no export permission",async()=>{
    const before=frame.children,original=plugin.agentPreflightExport,lookup=figma.getImageByHash;
    const paint=imageHash=>({type:"IMAGE",imageHash});
    const ok=paint("private-ok"),lost=paint("private-lost"),failed=paint("private-error");
    const preview=async options=>parse(await request("preflight_export",{...args,...options},2)).estimate;
    let calls=0,forbidden=0;
    const deny=()=>{forbidden++;throw Error("private-read");};
    try {
      figma.getImageByHash=hash=>{
        calls++;
        if (hash===failed.imageHash) throw Error("private-failed");
        return hash===ok.imageHash ? {getBytesAsync:deny,getSizeAsync:deny} : null;
      };
      frame.children=[{...before[0],name:"private-child",fills:[ok,lost,paint(null)],strokes:[lost,ok],exportAsync:deny}];
      for (const checkImageReferences of [0,1,null,"true",[],{}])
        assert.ok((await call("preflight_export",{...args,checkImageReferences})).isError);
      const old=await preview({});
      assert.deepEqual(await preview({checkImageReferences:false}),old);
      assert.equal(calls,0);
      const full=await preview({...metadata,checkImageReferences:true,fontGroupLimit:0,sliceLimit:1});
      assert.equal(full.topSlices.length,1);
      assert.equal(full.fonts.total,0);
      assert.deepEqual(full.imageReferences,{nodes:2,fills:3,strokes:2,unique:2,
        unassigned:1,unresolved:2,unreadable:0,affected:1});
      assert.equal(full.assets,old.assets);
      assert.equal(calls,2);
      assert.doesNotMatch(JSON.stringify(full),/private-|imageHash|rows|evidence/);
      // 画笔本身无法读取时，异常数可以高于已确认的图片数。
      frame.children=[{...before[0],get fills(){throw Error("private-paints");},strokes:[failed]}];
      const partial=await preview({mode:"referenceOnly",checkImageReferences:true});
      assert.deepEqual(partial.imageReferences,{nodes:2,fills:0,strokes:1,unique:1,
        unassigned:0,unresolved:0,unreadable:2,affected:1});
      // 模拟插件意外附带面板明细，旧请求与显式关闭都不能收到它。
      plugin.agentPreflightExport=async payload=>{
        const result=await original(payload);
        result.estimate.imageReferences={...partial.imageReferences,rows:[{hash:"private-ref"}],imageHash:"private-hash"};
        return result;
      };
      for (const options of [{},{checkImageReferences:false},{checkImageReferences:true}]) {
        const data=await preview({mode:"referenceOnly",...options});
        assert.deepEqual(data.imageReferences,options.checkImageReferences ? partial.imageReferences : undefined);
        assert.doesNotMatch(JSON.stringify(data),/private-|imageHash|rows/);
      }
      assert.equal(forbidden,0);
      assert.equal(plugin.exportAllowed,false);
      assert.ok((await request("export_design",args,2)).isError);
      assert.ok(!fs.existsSync(path.join(dir,"outbox")) && !fs.existsSync(path.join(dir,"screenshots")));
    } finally {
      plugin.agentPreflightExport=original;
      figma.getImageByHash=lookup;
      frame.children=before;
    }
  });
  await t.test("image reference preflight rejects old plugins and inconsistent or unsafe counts",async()=>{
    const original=plugin.agentPreflightExport;
    const valid={nodes:2,fills:3,strokes:0,unique:2,unassigned:1,unresolved:1,unreadable:0,affected:2};
    const faults={
      old:null,partial:{strokes:undefined},negative:{fills:-1},fractional:{strokes:1.5},text:{unique:"private-value"},
      overflow:{fills:Number.MAX_SAFE_INTEGER,strokes:1},unsafe:{unreadable:Number.MAX_SAFE_INTEGER},
      subset:{nodes:1,affected:1},empty:{nodes:0,affected:0,unassigned:0,unresolved:0},
      tooManyLayers:{unassigned:0,unresolved:3,affected:3},tooFewIssues:{unassigned:0},
      noLayers:{affected:0},tooManyIssues:{unresolved:3},tooManyDistinct:{unique:3},
      conflictingLookup:{unique:1},unresolvedWithoutHash:{unique:0,unresolved:2}
    };
    try {
      for (const [name,change] of Object.entries(faults)) {
        plugin.agentPreflightExport=async payload=>{
          const result=await original(payload);
          if (!change) delete result.estimate.imageReferences;
          else result.estimate.imageReferences={...valid,...change};
          return result;
        };
        const result=await request("preflight_export",{...args,checkImageReferences:true},2);
        assert.ok(result.isError,name);
        assert.doesNotMatch(result.content[0].text,/private-value/);
        if (name==="old") assert.match(result.content[0].text,/updated plugin/);
      }
      assert.ok(!fs.existsSync(path.join(dir,"outbox")));
    } finally {plugin.agentPreflightExport=original;}
  });
  await t.test("optional slice ranking distinguishes the target, rendered replacement and state image",async()=>{
    const target=frame.children[0], original=figma.getNodeByIdAsync;
    const sprite=(id,width)=>({id,name:"Secret material",type:"FRAME",children:[],parent:page,
      absoluteBoundingBox:target.absoluteBoundingBox,absoluteRenderBounds:{x:0,y:0,width,height:40}});
    const replacement=sprite("2:1",150), state=sprite("2:2",250);
    figma.getNodeByIdAsync=async id=>[replacement,state].find(n=>n.id===id)||original(id);
    const recipe={layers:[{nodeId:target.id,role:"button",sourceId:replacement.id,stateId:state.id}]};
    const preview=async options=>parse(await request("preflight_export",{...args,...options},2)).estimate;
    try {
      for(const limit of [-1,1.5,11]) assert.ok((await call("preflight_export",{...args,sliceLimit:limit})).isError);
      assert.deepEqual((await preview({mode:"referenceOnly",sliceLimit:10})).topSlices,[]);
      const plain=await preview({sliceLimit:2});
      assert.equal(plain.topSlices.length,1);
      assert.equal(plain.topSlices[0].imageNodeId,target.id);
      const full=await preview({recipe,sliceLimit:10});
      assert.deepEqual(full.topSlices,[
        {nodeId:target.id,imageNodeId:state.id,kind:"state",width:500,height:80,rgbaBytes:160000},
        {nodeId:target.id,imageNodeId:replacement.id,kind:"slice",width:300,height:80,rgbaBytes:96000}
      ]);
      assert.deepEqual((await preview({recipe,sliceLimit:1,mode:"noReference"})).topSlices,[full.topSlices[0]]);
      assert.equal((await preview({recipe,sliceLimit:0})).topSlices,undefined);
      assert.equal(full.rgbaBytes-full.referenceRgbaBytes,256000);
      assert.equal(plugin.sliceView,null);
      assert.equal(plugin.exportAllowed,false);
      assert.ok(!fs.existsSync(path.join(dir,"outbox")));
    } finally {
      figma.getNodeByIdAsync=original;
    }
  });
  await t.test("slice ranking checks order, source, duplicates, totals and strips unrequested data",async()=>{
    const original=plugin.agentPreflightExport;
    // 样例根在负坐标，保持两个不同面积的图层都与根相交。
    frame.children.push({...frame.children[0],id:"other",absoluteBoundingBox:{...frame.absoluteBoundingBox,width:1,height:1}});
    try {
      const valid=parse(await request("preflight_export",{...args,sliceLimit:2},2));
      assert.deepEqual(valid.estimate.topSlices.map(r=>r.rgbaBytes),[64,16]);
      for (const fault of ["missing","count","wrong-source","order","duplicate","size","partial","extra"]) {
        plugin.agentPreflightExport=async payload=>{
          const result=await original(payload);
          const rows=result.estimate.topSlices;
          if(fault==="missing") delete result.estimate.topSlices;
          if(fault==="count") rows.pop();
          if(fault==="wrong-source") rows[0].imageNodeId="foreign";
          if(fault==="order") rows.reverse();
          if(fault==="duplicate") rows[1]={...rows[0]};
          if(fault==="size") rows[0].width++;
          if(fault==="partial") result.estimate.rgbaBytes+=4;
          if(fault==="extra") rows[0].characters="Private text";
          return result;
        };
        const response=await request("preflight_export",{...args,sliceLimit:2},2);
        if(fault==="extra") assert.ok(!JSON.stringify(parse(response)).includes("Private text"));
        else assert.ok(response.isError,fault);
      }
      assert.ok(!fs.existsSync(path.join(dir,"outbox")));
    } finally {
      plugin.agentPreflightExport=original;
      frame.children.pop();
    }
  });
  await t.test("preflight rejects a moved source, a mismatched estimate and an old plugin response",async()=>{
    const original=plugin.agentPreflightExport;
    try {
      for (const defect of ["source","count","reference","missing"]) {
        plugin.agentPreflightExport=async payload=>{
          const result=await original(payload);
          if (defect==="source") result.source.nodeId="other";
          if (defect==="count") result.estimate.assets++;
          if (defect==="reference") result.estimate.referenceRgbaBytes=0;
          if (defect==="missing") delete result.estimate;
          return result;
        };
        assert.ok((await request("preflight_export",args,2)).isError,defect);
      }
      assert.ok(!fs.existsSync(path.join(dir,"outbox")));
    } finally {
      plugin.agentPreflightExport=original;
    }
  });
  assert.ok((await request("export_design",{...args,documentId:"stale"})).isError);
  assert.ok((await request("export_design",{...args,pageId:"other"})).isError);
  assert.ok((await request("export_design",args,2)).isError);
  figma.ui.onmessage({type:"allow-export",enabled:true});
  await t.test("frame reference requires plugin confirmation and matching frame and texture bounds",async()=>{
    const pre=plugin.agentPreflightExport, run=plugin.agentExportScreen;
    const before=frame.absoluteBoundingBox, render=frame.exportAsync;
    const {width,height}=PNG.sync.read(png);
    const options={...args,scale:1,frameReference:true,mode:"referenceOnly"};
    try {
      frame.absoluteBoundingBox={...before,width,height};
      frame.exportAsync=async settings=>{assert.equal(settings.useAbsoluteBounds,true);return png;};
      assert.ok((await call("preflight_export",{...options,mode:"noReference"})).isError);
      const checked=parse(await request("preflight_export",options,2));
      assert.equal(checked.estimate.frameReference,true);
      plugin.agentPreflightExport=async payload=>{
        const result=await pre(payload);
        delete result.estimate.frameReference;
        return result;
      };
      assert.ok((await request("preflight_export",options,2)).isError);
      for(const fault of [r=>delete r.frameReference,
        r=>r.package.design.rootExportBounds={...before,x:before.x+1},r=>r.package.design.referenceTextureHeight++]) {
        plugin.agentExportScreen=async payload=>{
          const result=await run(payload);fault(result);return result;
        };
        assert.ok((await request("export_design",options,2)).isError);
        assert.ok(!fs.existsSync(path.join(dir,"outbox")));
      }
      plugin.agentExportScreen=run;
      const saved=parse(await request("export_design",options,2));
      assert.equal(saved.frameReference,true);
      assert.equal(JSON.parse(fs.readFileSync(saved.path)).design.referenceTextureWidth,width);
    } finally {
      frame.absoluteBoundingBox=before;
      frame.exportAsync=render;
      plugin.agentPreflightExport=pre;
      plugin.agentExportScreen=run;
    }
  });
  await t.test("analysis finds a deep state pair in a large frame and the reviewed recipe exports both assets",async()=>{
    const lookup=figma.getNodeByIdAsync, registry=new Map();
    // 控件位于第 13 层，内部还有 510 个子层。以两张不同的真实 PNG 模拟常态和选中态。
    function sprite(value) {
      const bitmap=new PNG({width:8,height:8});
      for (let i=0;i<bitmap.data.length;i+=4) bitmap.data.set([value,20,80,255],i);
      return PNG.sync.write(bitmap);
    }
    const off=sprite(20),on=sprite(240);
    function add(parent,name,size,type="FRAME",bytes=off) {
      const id="86:"+(registry.size+1);
      const node={parent,id,name,type,children:[],absoluteBoundingBox:{x:0,y:0,width:size,height:size},
        exportAsync:async()=>bytes};
      registry.set(id,node);
      parent.children.push(node);
      return node;
    }
    const root=add(page,"Interface",320), section=add(page,"Assets",400,"SECTION");
    const normal=add(section,"Choice-default",8), selected=add(section,"Choice-selected",8,"FRAME",on);
    let parent=root;
    for (let i=0;i<12;i++) parent=add(parent,"Container",80);
    const target=add(parent,"Choice",8,"FRAME",on);
    for (let i=0;i<510;i++) add(target,"Shape",1,"RECTANGLE");
    figma.getNodeByIdAsync=async id=>registry.get(id) || lookup(id);
    try {
      const scope={clientId,pageId:page.id,nodeId:root.id};
      const small=parse(await request("get_screen_details",{clientId,nodeId:root.id,depth:10,maxNodes:500}));
      assert.ok(small.truncated);
      const analysis=parse(await request("analyze_screen",{...scope,assetSectionId:section.id},3));
      assert.equal(analysis.coverage.nodes,524);
      assert.equal(analysis.coverage.deepest,14);
      assert.equal(analysis.coverage.rendered,3);
      assert.deepEqual(analysis.coverage.missingIds,[]);
      const {recipe}=analysis;
      assert.equal(recipe.layers.length,1);
      assert.equal(recipe.layers[0].nodeId,target.id);
      assert.equal(recipe.layers[0].selected,true);
      const saved=parse(await request("export_design",{...scope,documentId:index.documentId,recipe},2));
      const pkg=JSON.parse(fs.readFileSync(saved.path,"utf8"));
      validateDesign(pkg);
      const layer=pkg.design.layers.find(n=>n.nodeId===target.id);
      assert.equal(layer.ui.role,"toggle");
      assert.equal(layer.ui.sourceId,normal.id);
      assert.equal(layer.ui.stateId,selected.id);
      assert.equal(layer.ui.selected,true);
      assert.ok(pkg.assets.some(a=>a.dataBase64===off.toString("base64")));
      assert.ok(pkg.assets.some(a=>a.dataBase64===on.toString("base64")));
      selected.exportAsync=async()=>{throw Error("missing");};
      const missing=parse(await request("analyze_screen",{...scope,assetSectionId:section.id},3));
      assert.deepEqual(missing.coverage.missingIds,[selected.id]);
      assert.equal(missing.recipe.layers.length,0);
      assert.equal(missing.review[0].reason,"missing-thumbnail");
    } finally {
      page.children=page.children.filter(n=>!registry.has(n.id));
      figma.getNodeByIdAsync=lookup;
    }
  });
  const files=[];
  const preflight=parse(await request("preflight_export",args,2));
  for(let n=0;n<2;n++) {
    const saved=parse(await request("export_design",n?{...args,...metadata}:args,2));
    assert.ok(saved.path.startsWith(path.join(dir,"outbox")+path.sep));
    const data=validateDesign(JSON.parse(fs.readFileSync(saved.path)));
    assert.deepEqual(data.designSystem,n?details.designSystem:undefined);
    assert.deepEqual(data.components,n?details.components:undefined);
    assert.deepEqual(data.prototype,n?details.prototype:undefined);
    assert.equal(saved.reactions,n?1:undefined);
    assert.deepEqual(data.nodes[0].layout,details.nodes[0].layout);
    assert.equal(data.nodes[0].layout.gap,-2);
    assert.equal(data.nodes[1].layoutItem.layoutSizingHorizontal,"FILL");
    assert.equal(saved.designSystem?.styles,n?1:undefined);
    assert.equal(data.design.layers.length,1);
    for (const key of ["nodes","layers","assets"]) assert.equal(saved[key],preflight.estimate[key]);
    assert.deepEqual(data.source,source.source);
    assert.equal(data.nodes.length,2);
    files.push(saved.path);
  }
  assert.notEqual(files[0],files[1]);
  await t.test("offline package comparison reads only the service outbox and honors optional metadata",async()=>{
    const args={beforePath:files[0],afterPath:files[1]};
    const diff=parse(await call("compare_designs",{...args,limit:1}));
    assert.equal(diff.unchanged,false);
    assert.ok(diff.packageChanges.includes("designSystem"));
    assert.ok(diff.packageChanges.includes("prototype"));
    assert.equal(diff.changes.length,0);
    assert.deepEqual(diff.missingMetadata,["designSystem","components","prototype"]);
    assert.equal(diff.assets.needed,0);
    const same=parse(await call("compare_designs",{...args,afterPath:files[0]}));
    assert.equal(same.unchanged,true);
    assert.equal(same.total,0);
    for (const opt of [{beforePath:infoPath},{afterPath:path.resolve("examples/sample.figdesign.json")},
      {afterPath:"relative.figdesign.json"},{offset:-1},{limit:501}]) {
      const answer=await call("compare_designs",{...args,...opt});
      assert.ok(answer.isError);
      assert.ok(!JSON.stringify(answer).includes(token));
    }
  });
  await t.test("MCP creates an independent delta and restores v1 only from the exact original baseline",async()=>{
    const [beforePath,afterPath]=files;
    const delta=parse(await call("create_delta",{beforePath,afterPath}));
    assert.ok(delta.path.endsWith(".figdelta.json"));
    assert.equal(delta.needed,0);
    assert.equal(delta.bytes,fs.statSync(delta.path).size);
    const args={beforePath,deltaPath:delta.path};
    const initial=fs.readdirSync(path.join(dir,"outbox"));
    for(const bad of [{...args,beforePath:afterPath},{...args,deltaPath:afterPath},
      {...args,beforePath:infoPath},{...args,outputPath:afterPath}])
      assert.ok((await call("restore_delta",bad)).isError);
    assert.deepEqual(fs.readdirSync(path.join(dir,"outbox")),initial);
    const restored=parse(await call("restore_delta",args));
    assert.ok(restored.path.endsWith(".figdesign.json"));
    assert.notEqual(restored.path,afterPath);
    assert.ok(fs.readFileSync(restored.path).equals(fs.readFileSync(afterPath)));
    assert.equal(parse(await call("compare_designs",{beforePath:restored.path,afterPath})).unchanged,true);
  });
  await t.test("split upload preserves the exported package bytes and the decoded PNG pixels",async()=>{
    // 固定种子的像素让 PNG 压缩后也能稳定触发分离传输，无需读取真实设计。
    const bitmap=new PNG({width:512,height:512});
    let seed=52;
    for (let i=0;i<bitmap.data.length;i++) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      bitmap.data[i]=seed>>>24;
    }
    const image=PNG.sync.write(bitmap);
    const previous=frame.exportAsync, bounds=frame.absoluteBoundingBox;
    frame.exportAsync=async()=>image;
    frame.absoluteBoundingBox={...bounds,width:256,height:256};
    figma.base64Encode=bytes=>Buffer.from(bytes).toString("base64");
    try {
      const pending=call("export_design",{...args,mode:"referenceOnly"});
      const list=await take("list-pages");
      await plugin.handleAgentCommand(list.requestId,list);
      assert.equal((await post("result",reply)).status,200);
      const render=await take("export-screen");
      await plugin.handleAgentCommand(render.requestId,render);
      const {requestId,ok,result}=reply;
      assert.ok(ok,reply.error);
      const header=assetTransferHeader({clientId,requestId,ok,result},256*1024*1024);
      assert.ok(header);
      const body=new Blob([header,...assetTransferParts(result.package)],{type:ASSET_TRANSFER});
      const response=await fetch(base+"/plugin/result?clientId="+clientId+"&requestId="+requestId,
        {method:"POST",headers:auth,body});
      assert.equal(response.status,200);
      const saved=parse(await pending);
      const file=fs.readFileSync(saved.path);
      assert.equal(saved.bytes,file.length);
      assert.ok(file.equals(Buffer.from(JSON.stringify(result.package))));
      const pkg=validateDesign(JSON.parse(file));
      const received=Buffer.from(pkg.assets[0].dataBase64,"base64");
      assert.ok(received.equals(image));
      assert.ok(PNG.sync.read(received).data.equals(bitmap.data));
    } finally {
      frame.exportAsync=previous;
      frame.absoluteBoundingBox=bounds;
      delete figma.base64Encode;
    }
  });
  await t.test("MCP cancellation reaches the running export and discards late success",async()=>{
    const outbox=path.join(dir,"outbox");
    const original=fs.readdirSync(outbox,{recursive:true}).sort();
    // 使用真实 stdio 通知，在插件已开始原生渲染的时间点取消。
    const controller=new AbortController();
    const cancelled=assert.rejects(client.callTool({name:"figma_export_design",arguments:args},
      undefined,{signal:controller.signal,timeout:8000}),/cancel|abort/i);
    const indexCommand=await take("list-pages");
    await plugin.handleAgentCommand(indexCommand.requestId,indexCommand);
    await post("result",reply);
    const render=await take("export-screen");
    const previous=frame.exportAsync;
    let resume;
    frame.exportAsync=()=>new Promise(resolve=>{resume=resolve;});
    try {
      const running=plugin.handleAgentCommand(render.requestId,render);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(typeof resume,"function");
      controller.abort();
      await cancelled;
      const stop=await take("cancel-export");
      assert.equal(stop.payload.requestId,render.requestId);
      await plugin.handleAgentCommand(stop.requestId,stop);
      resume(png);
      await running;
      assert.equal(reply.requestId,render.requestId);
      assert.equal(reply.cancelled,true);
      assert.equal(reply.result,undefined);
      assert.equal((await post("result",reply)).status,200);
    } finally {
      frame.exportAsync=previous;
    }
    const late={requestId:render.requestId,ok:true,result:{package:JSON.parse(fs.readFileSync(files[0]))}};
    assert.equal((await post("result",late)).status,409);
    assert.equal(parse(await call("status")).pendingCommands,0);
    assert.deepEqual(fs.readdirSync(outbox,{recursive:true}).sort(),original);
    const retry=parse(await request("export_design",args,2));
    assert.ok(!files.includes(retry.path));
    assert.deepEqual(validateDesign(JSON.parse(fs.readFileSync(retry.path))).source,source.source);
  });
  await t.test("closing one MCP connection cancels its export and leaves the other connection usable",async()=>{
    const leaving=new Client({name:"leaving",version:"1"});
    await leaving.connect(new StdioClientTransport({...config.mcpServers.figmabridge,env,stderr:"pipe"}));
    try {
      const waiting=assert.rejects(leaving.callTool({name:"figma_export_design",arguments:args}));
      const pages=await take("list-pages");
      await plugin.handleAgentCommand(pages.requestId,pages);
      await post("result",reply);
      const render=await take("export-screen");
      await leaving.close();
      await waiting;
      const stop=await take("cancel-export");
      assert.equal(stop.payload.requestId,render.requestId);
      const late={requestId:render.requestId,ok:true,result:{package:JSON.parse(fs.readFileSync(files[0]))}};
      assert.equal((await post("result",late)).status,409);
      assert.equal(parse(await request("list_pages")).documentId,index.documentId);
    } finally {
      await leaving.close();
    }
  });
  // 旧插件可能忽略可选参数。显式请求时不能把缺少元数据的响应当作成功。
  const readSystem=plugin.readDesignSystem;
  plugin.readDesignSystem=async()=>undefined;
  assert.ok((await request("get_screen_details",{clientId,nodeId:frame.id,includeDesignSystem:true})).isError);
  assert.ok((await request("export_design",{...args,includeDesignSystem:true},2)).isError);
  plugin.readDesignSystem=readSystem;
  // 分段详情与保存到磁盘的元数据一致，回执只返回计数。
  frame.children.push({id:"T",name:"Rich",type:"TEXT",parent:frame,characters:"aBc",
    getStyledTextSegments:()=>[{start:0,end:1},{start:1,end:3,fontWeight:700}],
    absoluteBoundingBox:source.design.layers[0].bounds});
  const rich=parse(await request("get_screen_details",{clientId,nodeId:frame.id,...metadata}));
  const savedRich=parse(await request("export_design",{...args,...metadata,mode:"referenceOnly"},2));
  assert.equal(savedRich.layers,0);
  assert.equal(savedRich.designSystem.textRuns,2);
  assert.equal(savedRich.designSystem.unavailableTextNodes,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(savedRich.path)).designSystem,rich.designSystem);
  frame.children.pop();
  const edit={clientId,documentId:index.documentId,pageId:page.id,nodeId:frame.id,field:"name",value:"Renamed"};
  assert.ok((await request("preview_edit",edit)).isError);
  figma.ui.onmessage({type:"allow-edit",enabled:true});
  const {planId}=parse(await request("preview_edit",edit));
  assert.ok(parse(await request("apply_edit",{clientId,planId})).applied);
  assert.equal(frame.name,"Renamed");
  assert.ok((await request("apply_edit",{clientId,planId})).isError);
  const another={...frame.children[0],id:"1:9",name:"Other"};
  frame.children.push(another);
  const paging={clientId,nodeId:frame.id,depth:1,maxNodes:2};
  const firstPage=parse(await request("get_screen_details",paging));
  const lastPage=parse(await request("get_screen_details",{...paging,childCursor:firstPage.nextChildCursor}));
  assert.equal(firstPage.nodes[1].nodeId,frame.children[0].id);
  assert.equal(lastPage.nodes[1].nodeId,another.id);
  assert.equal(lastPage.nextChildCursor,null);
  page.selection=[frame.children[0],another];
  const batchArgs={clientId,documentId:index.documentId,pageId:page.id,changes:page.selection.map((n,i)=>
    ({nodeId:n.id,field:"name",value:"Row "+i}))};
  const preview=parse(await request("preview_batch_edit",batchArgs));
  const approval={clientId,planId:preview.planId};
  assert.ok((await request("apply_batch_edit",approval)).isError);
  figma.ui.onmessage({type:"review-batch",planId:approval.planId,approved:true});
  assert.equal(parse(await request("apply_batch_edit",approval)).applied,true);
  assert.equal(another.name,"Row 1");
  assert.ok((await request("apply_batch_edit",approval)).isError);
  await post("disconnect",{});
});
