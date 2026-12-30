import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { openUi } from "../scripts/panel-vm.js";
import { installCreationFixture, sampleCard } from "../scripts/creation-fixture.js";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginCodePath = path.resolve(rootDir, "dist/code.js");
const ONE_PIXEL_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";

test("mini and expanded modes resize the plugin frame even without saved preferences", async () => {
  const {figma,messages} = createPluginContext();
  const sizes = [];
  figma.ui.resize = (width,height) => sizes.push([width,height]);
  figma.ui.onmessage({type:"load-pairing"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(messages.some(m=>m.type==="preferences"));
  for (const active of [true,false]) figma.ui.onmessage({type:"mini",active});
  assert.deepEqual(sizes,[[320,112],[420,680]]);
});

test("overlay recipe extracts child labels, cleans clones and rejects conflicting sources", async () => {
  const { context, figma } = createPluginContext();
  const page = figma.root.children[0], root = page.children[0];
  page.type = "PAGE";
  root.parent = page;
  root.clipsContent = true;
  root.fills = [{ type:"SOLID" }];
  const item = (id,type) => ({id,type,opacity:1,absoluteBoundingBox:root.absoluteBoundingBox,exportAsync:root.exportAsync});
  const label = {...item("label","TEXT"),characters:"A"};
  const panel = {...item("panel","GROUP"),children:[item("body","RECTANGLE"),label]};
  root.children = [item("bg","RECTANGLE"), panel];
  let removed = 0;
  figma.currentPage.appendChild = () => {};
  for (const n of [root, panel]) n.clone = () => ({
    children:n.children.map(c => ({...c})), remove() { removed++; },
    async exportAsync() {
      if (n === root) {
        assert.equal(this.fills.length,0);
        assert.equal(this.children[0].opacity,0);
      } else assert.equal(this.children[1].opacity,0);
      return root.exportAsync();
    },
  });
  const layers = [{nodeId:"panel",role:"button"},{nodeId:"label",role:"image",bindingKey:"title"}];
  panel.parent = root;
  panel.constraints = {horizontal:"MAX",vertical:"MIN"};
  layers[1].anchorX = "STRETCH";
  const recipe = {responsive:true,exclude:["bg"],layers};
  const run = () => context.exportRootNode(root,{recipe},()=>{});
  const {design:manifest} = await run();
  assert.equal(manifest.layers.length,2);
  assert.equal(manifest.recipeVersion,1);
  assert.equal(manifest.responsive,true);
  assert.equal(manifest.layers[0].anchorX,"MAX");
  assert.equal(manifest.layers[0].anchorY,"MIN");
  assert.equal(manifest.layers[1].anchorX,"STRETCH");
  assert.equal(manifest.layers[1].anchorY,"CENTER");
  assert.equal(manifest.layers[1].ui.parentId,"panel");
  assert.equal(manifest.layers[1].ui.bindingKey,"title");
  assert.equal(manifest.layers[1].ui.role,"image");
  layers[1].percentOf = "missing";
  await assert.rejects(run(),/Invalid text binding/);
  delete layers[1].percentOf;
  assert.equal(root.children[0].opacity,1);
  assert.equal(root.fills.length,1);
  assert.equal(removed,2);
  layers[0].sourceId = "1:3";
  await assert.rejects(run(),/extracted/);
  layers.pop();
  layers[0].sourceId = root.id;
  await assert.rejects(run(),/Invalid source|matching screen/);
  // 规则冲突在生成任何副本前即被拒绝。
  assert.equal(removed,2);
});

function createPluginContext() {
  const pngBytes = new Uint8Array(Buffer.from(ONE_PIXEL_PNG, "base64"));
  const nodes = {};

  const homeText = {
    id: "1:2",
    name: "Title",
    type: "TEXT",
    characters: "Home",
    fontName: { family: "Inter", style: "Bold" },
    absoluteBoundingBox: { x: 10, y: 10, width: 100, height: 20 },
    children: [],
  };
  const home = {
    id: "1:1",
    name: "Home",
    type: "FRAME",
    visible: true,
    absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
    children: [homeText],
    exportAsync: async () => pngBytes,
  };
  const settingsText = {
    id: "1:4",
    name: "Title",
    type: "TEXT",
    characters: "Settings",
    fontName: { family: "Inter", style: "Regular" },
    absoluteBoundingBox: { x: 10, y: 10, width: 120, height: 20 },
    children: [],
  };
  const settings = {
    id: "1:3",
    name: "Settings",
    type: "FRAME",
    visible: true,
    absoluteBoundingBox: { x: 0, y: 900, width: 375, height: 812 },
    children: [settingsText],
    exportAsync: async () => pngBytes,
  };
  const section = {
    id: "2:1",
    name: "Flow",
    type: "SECTION",
    visible: true,
    absoluteBoundingBox: { x: 0, y: 900, width: 375, height: 812 },
    children: [settings],
  };
  const page = {
    id: "0:1",
    name: "Screens",
    type: "PAGE",
    visible: true,
    children: [home, section],
  };

  home.parent = page;
  section.parent = page;
  settings.parent = section;
  nodes[home.id] = home;
  nodes[settings.id] = settings;
  nodes[homeText.id] = homeText;
  nodes[settingsText.id] = settingsText;

  const messages = [];
  const figma = {
    fileKey: "file-key",
    mixed: Symbol("mixed"),
    root: { name: "Test Design", children: [page] },
    currentPage: { selection: [] },
    showUI() {},
    events:{},
    on(name,handler) {this.events[name]=handler;},
    loadAllPagesAsync: async () => {},
    getNodeByIdAsync: async (id) => nodes[id] || null,
    ui: {
      postMessage(message) {
        messages.push(message);
      },
      onmessage: null,
    },
  };

  const context = vm.createContext({
    figma,
    __html__: "",
    console,
    Date,
    Math,
    JSON,
    Buffer,
    Uint8Array,
    setTimeout,
    clearTimeout,
  });
  const code = fs.readFileSync(pluginCodePath, "utf8");
  vm.runInContext(code, context, { filename: "FigmaPlugin/code.js" });
  return { context, figma, messages };
}

import { sourceId, parseSource, locate } from "../src/ids.js";
import { resolveDocument } from "../src/document.js";

test("wide frames page by direct child and reject cross-session or moved cursors",async t=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0];
  root.children=Array.from({length:9999},(_,i)=>({name:"Tile",type:"RECTANGLE",id:"3:"+i,parent:root}));
  const hidden={type:"FRAME",id:"hidden",visible:false,children:[{id:"excluded"}]};
  root.children.splice(499,0,hidden);
  const details=options=>context.agentGetScreenDetails({nodeId:root.id,maxNodes:500,depth:1,...options});
  const start=performance.now();
  const ids=new Set();
  let pages=0,childCursor,first;
  do {
    const page=await details({childCursor});
    page.nodes.slice(1).forEach(item=>ids.add(item.nodeId));
    assert.ok(page.nodes.length<=500);
    childCursor=page.nextChildCursor;
    if (!pages++) first=childCursor;
  } while(childCursor && pages<30);
  assert.equal(ids.size,9999);
  assert.equal(pages,21);
  assert.ok(!ids.has("hidden"));
  t.diagnostic("9999 children in "+pages+" pages: "+Math.round(performance.now()-start)+" ms");
  await assert.rejects(details({childCursor:first,includeHidden:true}),/cursor/);
  await assert.rejects(details({childCursor:first,depth:2}),/cursor/);
  await assert.rejects(createPluginContext().context.agentGetScreenDetails({nodeId:root.id,depth:1,childCursor:first}),/cursor/);
  root.children.splice(1,1);
  await assert.rejects(details({childCursor:first}),/cursor/);
});

test("manual cancellation waits for native render, rejects stale stops and releases the slot",async()=>{
  const {context,figma,page,frame,messages}=editorContext();
  page.selection=[frame];
  const bytes=await frame.exportAsync();
  let finish, encoded=0;
  frame.exportAsync=()=>new Promise(resolve=>{finish=resolve;});
  figma.base64Encode=data=>{encoded++;return Buffer.from(data).toString("base64");};
  const start=requestId=>figma.ui.onmessage({type:"export-package",mode:"referenceOnly",requestId,nodeId:frame.id});
  const stop=(requestId,agent=false)=>figma.ui.onmessage({type:"cancel-export",requestId,agent});
  start("first");
  stop("other");
  stop("first",true);
  figma.ui.onmessage({type:"reset-access"});
  assert.equal(context.activeExport.cancelled,false);
  stop("first");
  start("conflict");
  assert.match(messages.at(-1).message,/running/);
  assert.equal(context.manualBusy,true);
  finish(bytes);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(messages.at(-1).cancelled,true);
  assert.equal(encoded,0);
  assert.equal(context.manualBusy,false);
  assert.ok(!messages.some(m=>m.type==="done"));
  start("retry");
  stop("first");
  finish(bytes);
  await new Promise(resolve=>setImmediate(resolve));
  const progress=messages.filter(m=>m.type==="progress").at(-1);
  assert.equal(progress.requestId,"retry");
  assert.equal(progress.pngBytes,bytes.length);
  assert.equal(progress.assets,1);
  assert.equal(encoded,1);
  assert.equal(messages.at(-1).package.assets[0].dataBase64,ONE_PIXEL_PNG);
});

test("one local report identifies the original slice, even for equal names, copies and tied timings",async()=>{
  const {context,figma,page,frame,layer,messages}=editorContext();
  const focused=[];
  figma.viewport={center:{x:0,y:0},zoom:1,scrollAndZoomIntoView([node]){focused.push(node);}};
  const bytes=await frame.exportAsync();
  let now=0, removed=0;
  context.Date=class extends Date {static now(){return now;}};
  page.selection=[frame];
  page.appendChild=()=>{};
  frame.exportAsync=async()=>{now+=5;return bytes;};
  const name="A".repeat(78)+"🌟".repeat(6);
  Object.assign(layer,{name,type:"RECTANGLE",blendMode:"MULTIPLY",exportAsync:frame.exportAsync});
  delete layer.characters;
  layer.clone=()=>({id:"temporary",name:"temporary",exportAsync:async()=>{now+=35;return bytes;},
    remove(){removed++;}});
  frame.children.push({...layer,id:"same",blendMode:"NORMAL",exportAsync:async()=>{now+=35;return bytes;}});
  const start=async(mode,renderTiming=true)=>{
    figma.ui.onmessage({type:"export-package",requestId:mode,mode,nodeId:frame.id,renderTiming});
    await new Promise(resolve=>setImmediate(resolve));
    const reply=messages.at(-1);
    assert.equal(reply.type,"done",reply.message);
    assert.ok(!Object.hasOwn(reply.package,"slowest"));
    return reply.slowest;
  };
  const first=await start("markedThenAuto");
  assert.equal(first.kind,"slice");
  assert.equal(first.index,2);
  assert.equal(first.ms,35);
  assert.equal(first.owner.id,layer.id);
  assert.equal(first.owner.name,"A".repeat(78)+"…");
  assert.ok(!JSON.stringify(first).includes("temporary"));
  assert.equal(removed,1);
  const show={type:"render-view",viewId:first.viewId,action:"owner",turn:1,nodeId:"same"};
  figma.ui.onmessage(show);
  assert.deepEqual(focused,[layer]);
  const ref=await start("referenceOnly");
  assert.equal(ref.kind,"reference");
  assert.equal(ref.owner.id,frame.id);
  assert.equal(ref.index,1);
  assert.notEqual(ref.viewId,first.viewId);
  figma.ui.onmessage({...show,turn:2});
  assert.equal(messages.at(-1).error,"expired");
  figma.ui.onmessage({...show,viewId:ref.viewId});
  assert.deepEqual(focused,[layer,frame]);
  assert.deepEqual(page.selection,[frame]);
  assert.equal(await start("referenceOnly",false),undefined);
  assert.equal(context.renderView,null);
  assert.ok(!messages.some(m=>m.type==="export-wait"));
});

test("AI reports distinguish the target, replacement and selected state with a temporary badge",async()=>{
  const {context,figma,page,frame,layer,messages}=editorContext();
  const png=await frame.exportAsync(), source=page.children[1].children[0];
  let now=0, removed=0, stateMs=7;
  context.Date=class extends Date {static now(){return now;}};
  Object.assign(layer,{type:"RECTANGLE",absoluteBoundingBox:frame.absoluteBoundingBox,exportAsync:frame.exportAsync});
  delete layer.characters;
  const group={id:"group",name:"Panel",type:"GROUP",parent:frame,children:[layer],absoluteBoundingBox:frame.absoluteBoundingBox};
  layer.parent=group;
  frame.children=[group];
  source.exportAsync=async()=>{now+=23;return png;};
  const state={...source,id:"selected",name:"Active",children:[],parent:page};
  state.clone=()=>({id:"tmp",name:"copy",appendChild(n){n.parent=this;},remove(){removed++;},
    exportAsync:async()=>{now+=stateMs;return png;}});
  source.clone=()=>({id:"tmp-mark"});
  page.children.push(state);
  const find=figma.getNodeByIdAsync;
  figma.getNodeByIdAsync=async id=>id===state.id?state:find(id);
  const recipe={layers:[{nodeId:layer.id,name:"Override",role:"toggle",sourceId:source.id,
    stateId:state.id,badge:{sourceId:source.id,x:0,y:0}}]};
  // AI 指向的画板不要求已被用户选中，显示路径时不能误用当前页名称。
  figma.currentPage={type:"PAGE",id:"other",name:"Current",selection:[]};
  figma.viewport={scrollAndZoomIntoView(){assert.fail("another page");}};
  figma.ui.onmessage({type:"allow-export",enabled:true});
  for (const kind of ["replacement","state"]) {
    await context.handleAgentCommand(kind,{type:"export-screen",renderTiming:true,
      payload:{nodeId:frame.id,pageId:page.id,options:{recipe,mode:"noReference"}}});
    const {ok,error,result,slowest}=messages.at(-1);
    assert.ok(ok,error);
    assert.equal(slowest.kind,kind);
    assert.equal(slowest.index,kind==="state"?2:1);
    assert.deepEqual({...slowest.owner},{name:layer.name,id:layer.id});
    assert.deepEqual([...slowest.parents],["Panel"]);
    assert.equal(slowest.source.id,kind==="state"?state.id:source.id);
    assert.equal(slowest.rootId,frame.id);
    assert.equal(slowest.pageName,page.name);
    assert.equal(slowest.viewId,undefined);
    assert.ok(!JSON.stringify(result).includes("slowest"));
    stateMs=39;
  }
  assert.equal(removed,2);
});

/** AI 只指定导出根。保留用户的多选，用同名节点验证定位不依赖展示文本。 */
async function renderViewContext() {
  const ctx=editorContext();
  const {figma,context,page,frame,layer,messages}=ctx, source=page.children[1].children[0];
  Object.assign(layer,{name:source.name,type:"RECTANGLE",absoluteBoundingBox:frame.absoluteBoundingBox,exportAsync:frame.exportAsync});
  delete layer.characters;
  const parent={id:"parent",name:"x".repeat(100),type:"GROUP",parent:frame,children:[layer],absoluteBoundingBox:frame.absoluteBoundingBox};
  frame.children=[parent];
  layer.parent=parent;
  const original=page.selection=[layer,source];
  const focused=[],center={x:-124,y:39};
  figma.viewport={zoom:.65,center,scrollAndZoomIntoView([node]){
    focused.push(node);this.zoom=2;this.center={x:focused.length,y:1};
  }};
  figma.ui.onmessage({type:"allow-export",enabled:true});
  const recipe={layers:[{nodeId:layer.id,sourceId:source.id,role:"image"}]};
  await context.handleAgentCommand("test",{type:"export-screen",renderTiming:true,
    payload:{nodeId:frame.id,pageId:page.id,options:{recipe,mode:"noReference"}}});
  const {ok,error,slowest}=messages.at(-1);
  assert.ok(ok,error);
  assert.equal(slowest.kind,"replacement");
  assert.ok(Number.isInteger(slowest.viewId));
  assert.ok(!JSON.stringify(slowest).includes(parent.name));
  let turn=0;
  const move=(action,extra={})=>{
    figma.ui.onmessage({type:"render-view",viewId:slowest.viewId,turn:++turn,action,...extra});
    return messages.at(-1);
  };
  return {...ctx,source,parent,focused,center,original,move};
}

test("result buttons only focus the recorded owner and source, keeping the first viewport and AI selection",async()=>{
  const {context,figma,page,layer,source,move,focused,center,original}=await renderViewContext();
  assert.equal(move("owner",{nodeId:source.id}).canRestore,true);
  move("owner",{turn:1});
  context.agentBusy=true;
  assert.equal(move("source").error,"busy");
  context.agentBusy=false;
  assert.equal(move("source").canRestore,true);
  assert.deepEqual(focused,[layer,source]);
  assert.equal(move("restore").canRestore,false);
  assert.equal(figma.viewport.zoom,.65);
  assert.deepEqual(figma.viewport.center,center);
  assert.equal(page.selection,original);
  figma.viewport.scrollAndZoomIntoView=()=>{throw Error("host busy");};
  assert.equal(move("owner").error,"unavailable");
  assert.equal(move("restore").canRestore,false);
});

test("stale paths refuse to move the viewport but still allow restoring the original camera",async()=>{
  for (const change of ["rename","regroup","removed","source","above"]) {
    const {figma,layer,frame,parent,source,page,move,focused,center}=await renderViewContext();
    move("owner");
    if (change==="rename") parent.name+="!";
    if (change==="regroup") layer.parent={...parent,id:"other"};
    if (change==="removed") layer.removed=true;
    if (change==="source") source.parent={...source.parent,id:"new"};
    if (change==="above") frame.parent={type:"GROUP",id:"outer",name:"new group",parent:page};
    const reply=move("source");
    assert.equal(reply.error,change==="source"?"source":"owner",change);
    assert.equal(reply.canRestore,true);
    assert.deepEqual(focused,[layer]);
    assert.equal(move("restore").canRestore,false);
    assert.deepEqual(figma.viewport.center,center);
  }
});

test("selection, page and file changes invalidate both result actions and the old viewport",async()=>{
  for (const change of ["event","selection","page","document"]) {
    const {figma,page,move,focused}=await renderViewContext();
    move("source");
    if (change==="event") figma.events.selectionchange();
    if (change==="selection") page.selection=[];
    if (change==="page") figma.currentPage={id:"other",selection:page.selection};
    if (change==="document") figma.fileKey="other";
    assert.equal(move("restore").error,"expired");
    assert.equal(move("owner").error,"expired");
    assert.equal(focused.length,1);
    assert.equal(figma.viewport.zoom,2);
  }
});

test("an intervening selection change cannot re-enable locating a delayed export on reselect",async()=>{
  const {figma,page,frame,layer,messages,context}=editorContext();
  const png=await frame.exportAsync();
  let finish;
  frame.exportAsync=()=>new Promise(resolve=>{finish=resolve;});
  figma.viewport={scrollAndZoomIntoView(){assert.fail("old selection");}};
  page.selection=[frame];
  figma.ui.onmessage({type:"export-package",mode:"referenceOnly",nodeId:frame.id,requestId:"first",renderTiming:true});
  for (const node of [layer,frame]) {
    page.selection=[node];
    figma.events.selectionchange();
  }
  finish(png);
  await new Promise(resolve=>setImmediate(resolve));
  const done=messages.at(-1);
  assert.equal(done.type,"done");
  assert.equal(done.slowest.viewId,undefined);
  assert.equal(context.renderView,null);
});

test("a moved or inaccessible original drops only the optional render report",async()=>{
  const {context,page,frame,layer}=editorContext();
  const job=context.beginExport("report",false,0,{renderTiming:true});
  context.setRenderTarget(job,frame,"slice",layer);
  await context.exportNodePng(frame,1);
  assert.equal(context.slowestRenderReport(job).owner.id,layer.id);
  layer.parent=page;
  assert.equal(context.slowestRenderReport(job),undefined);
  layer.parent=frame;
  Object.defineProperty(layer,"name",{get(){throw Error("removed");}});
  assert.equal(context.slowestRenderReport(job),undefined);
});

test("render timing ignores quick PNGs, expired alarms and old panels without restarting native work",async()=>{
  const {context,figma,frame,messages}=editorContext();
  const bytes=await frame.exportAsync(), alarms=new Set();
  let finish, calls=0;
  context.setTimeout=(fn,ms)=>{assert.equal(ms,600);alarms.add(fn);return fn;};
  context.clearTimeout=fn=>alarms.delete(fn);
  const waits=()=>messages.filter(m=>m.type==="export-wait");
  const panel={renderTiming:true};
  context.beginExport("old",false,0,{panelReady:true});
  await context.exportNodePng(frame,1);
  assert.equal(alarms.size,0);
  const job=context.beginExport("manual",false,0,panel);
  frame.exportAsync=()=>new Promise(resolve=>{calls++;finish=resolve;});
  const fast=context.exportNodePng(frame,1), [expired]=alarms;
  finish(bytes);
  await fast;
  assert.equal(alarms.size,0);
  const slow=context.exportNodePng(frame,1), [alarm]=alarms;
  // 旧回调可能已经进入执行队列，即使清掉定时器也不能把它算成下一张图。
  expired();
  assert.equal(waits().length,0);
  alarm();
  alarm();
  assert.equal(waits().length,1);
  assert.equal(waits()[0].startedAt,job.wait.startedAt);
  assert.equal(waits()[0].index,1);
  figma.events.currentpagechange();
  context.cancelExportJob(job);
  finish(bytes);
  await assert.rejects(slow,/cancel/i);
  await assert.rejects(context.exportNodePng(frame,1),/cancel/i);
  assert.equal(calls,2);
  assert.equal(alarms.size,0);
  context.beginExport("retry",false,0,panel);
  alarm();
  assert.deepEqual(waits().map(m=>[m.sequence,m.phase,m.cancelled]),[
    [1,"render",false],[2,"render",true],[3,"end",true]]);
  frame.exportAsync=async()=>{throw Error("render failed");};
  await assert.rejects(context.exportNodePng(frame,1),/render failed/);
  assert.equal(alarms.size,0);
  assert.equal(context.activeExport.wait,null);
});

test("a blocked desktop drains a queued stop before PNG encoding, including a slow small image",async()=>{
  for (const large of [true,false]) {
    const {context,figma,page,frame,messages}=editorContext();
    page.selection=[frame];
    const bytes=await frame.exportAsync();
    let calls=0, encoded=0, now=10000;
    context.Date=class extends Date {static now(){return now;}};
    frame.width=frame.height=large?512:16;
    frame.exportAsync=async()=>{
      calls++;
      if (large) assert.equal(messages.at(-1).phase,"render");
      // 模拟宿主连续占用主线程，沙箱的 600 ms 回调一次都未执行。
      now+=3120;
      return bytes;
    };
    figma.base64Encode=()=>{encoded++;return ONE_PIXEL_PNG;};
    figma.ui.onmessage({type:"export-package",mode:"referenceOnly",scale:2,nodeId:frame.id,
      requestId:"blocked",panelReady:true,renderTiming:true});
    await new Promise(resolve=>setImmediate(resolve));
    const check=messages.at(-1);
    assert.equal(check.type,"export-checkpoint");
    assert.equal(messages.at(-2).phase,"render");
    now+=150;
    figma.ui.onmessage({type:"cancel-export",requestId:"blocked",agent:false});
    figma.ui.onmessage({...check,type:"continue-export"});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,1);
    assert.equal(encoded,0);
    assert.equal(messages.at(-2).phase,"end");
    assert.equal(messages.at(-2).renderMs,3120);
    assert.ok(messages.at(-1).cancelled && !context.activeExport);
    assert.equal(messages.at(-1).slowest.ms,3120);
    assert.equal(messages.at(-1).slowest.owner.id,frame.id);
  }
});

test("a queued stop after a native font error prevents retrying the unaligned original",async()=>{
  const {context,figma,page,frame,layer,messages}=editorContext();
  page.selection=[frame];
  let renders=0, retries=0, removed=0;
  layer.hasMissingFont=true;
  layer.absoluteRenderBounds={x:10.25,y:10.25,width:1024,height:1024};
  layer.absoluteTransform=[[1,0,10.25],[0,1,10.25]];
  layer.clone=()=>({});
  layer.exportAsync=async()=>{retries++;return frame.exportAsync();};
  figma.createFrame=()=>({
    resize(w,h){this.width=w;this.height=h;},appendChild(n){n.parent=this;},
    async exportAsync(){renders++;throw Error("missing font");},remove(){removed++;}
  });
  figma.ui.onmessage({type:"export-package",mode:"noReference",scale:1,nodeId:frame.id,
    requestId:"font",panelReady:true,renderTiming:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(messages.at(-1).type,"export-checkpoint");
  figma.ui.onmessage({type:"cancel-export",requestId:"font",agent:false});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(renders,1);
  assert.equal(retries,0);
  assert.equal(removed,1);
  assert.ok(messages.at(-1).cancelled && !context.activeExport);
});

test("AI stop, revocation and disconnect clean up the current clone without rendering the next layer", async()=>{
  for (const reason of ["cancel-export","allow-export","reset-access"]) {
    const {context,figma,page,frame,layer,messages}=editorContext();
    const bytes=await frame.exportAsync();
    let finish, removed=0, next=0;
    // 第一个混合图层需要临时副本，模拟原生渲染挂起期间撤销。
    page.appendChild=()=>{};
    layer.blendMode="MULTIPLY";
    layer.exportAsync=frame.exportAsync;
    layer.clone=()=>({exportAsync:()=>new Promise(resolve=>{finish=resolve;}),remove(){removed++;}});
    frame.children.push({...layer,id:"second",blendMode:"NORMAL",exportAsync:async()=>{next++;return bytes;}});
    figma.ui.onmessage({type:"allow-export",enabled:true});
    const task=context.handleAgentCommand("agent",{type:"export-screen",payload:{
      pageId:page.id,nodeId:frame.id,options:{mode:"noReference"}}});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(typeof finish,"function");
    const cancel=requestId=>context.handleAgentCommand("stop",{type:"cancel-export",payload:{requestId}});
    await cancel("stale");
    assert.equal(context.activeExport.cancelled,false);
    if (reason==="cancel-export") await cancel("agent");
    else figma.ui.onmessage({type:reason,enabled:false});
    assert.equal(context.activeExport.cancelled,true);
    assert.equal(context.agentBusy,true);
    assert.equal(removed,0);
    finish(bytes);
    await task;
    assert.equal(context.agentBusy,false);
    assert.equal(removed,1);
    assert.equal(next,0);
    const replies=messages.filter(m=>m.type==="agent-result");
    assert.equal(replies.length,1);
    assert.equal(replies[0].ok,false);
    assert.equal(replies[0].cancelled,true);
    assert.equal(replies[0].result,undefined);
  }
});

test("only the matching panel checkpoint continues a batch, cancellation wakes it and timeout falls back once",async()=>{
  const {context,figma,messages}=editorContext();
  const timers=new Map();
  context.setTimeout=(fn,delay)=>{timers.set(fn,delay);return fn;};
  context.clearTimeout=id=>timers.delete(id);
  const job=context.beginExport("batch",true,0,{panelReady:true});
  const send=message=>figma.ui.onmessage({...message,type:"continue-export"});
  const first=context.yieldExport(job);
  const marker=messages.at(-1);
  assert.equal(marker.type,"export-checkpoint");
  send({...marker,requestId:"old"});
  send({...marker,agent:false});
  send({...marker,turn:0});
  assert.equal(timers.size,1);
  send(marker);
  await first;
  assert.equal(timers.size,0);
  const second=context.yieldExport(job);
  send(marker);
  assert.equal(timers.size,1);
  figma.ui.onmessage({type:"allow-export",enabled:false});
  await assert.rejects(second,/cancelled/);
  assert.equal(timers.size,0);
  const retry=context.beginExport("new",false,0,{panelReady:true});
  const waiting=context.yieldExport(retry);
  const [timeout]=timers.keys();
  assert.equal(timers.get(timeout),250);
  timeout();
  await waiting;
  assert.equal(retry.panelReady,false);
  const fallback=context.yieldExport(retry);
  const [tick]=timers.keys();
  assert.equal(timers.get(tick),0);
  tick();
  await fallback;
  assert.equal(retry.turn,1);
});

test("image batches require a byte receipt and abort on timeout, revocation or page changes",async()=>{
  for (const reason of ["timeout","mismatch","revoke","page","invalid"]) {
    const {figma,context,frame,messages}=editorContext();
    let timer;
    context.setTimeout=(fn,ms)=>{assert.equal(ms,10000);return timer=fn;};
    context.clearTimeout=()=>{timer=null;};
    // 缩小分片以便直接使用一像素参考图。
    context.IMAGE_BATCH_BYTES=32;
    if (reason==="invalid") figma.base64Encode=()=> "x".repeat(96);
    figma.ui.onmessage({type:"allow-export",enabled:true});
    const run=context.handleAgentCommand("transfer",{type:"export-screen",imageBatches:true,
      payload:{nodeId:frame.id,options:{mode:"referenceOnly"}}});
    await new Promise(resolve=>setImmediate(resolve));
    if (reason!=="invalid") {
      const batch=messages.at(-1);
      assert.equal(batch.type,"export-images");
      assert.equal(batch.offset,0);
      assert.equal(batch.data.length,32);
      const receipt={requestId:batch.requestId,agent:true,turn:batch.turn,type:"accept-images",received:32};
      for (const changes of [{requestId:"old"},{turn:0},{agent:false},{type:"continue-export"}])
        figma.ui.onmessage({...receipt,...changes});
      assert.ok(timer);
      if (reason==="timeout") timer();
      if (reason==="mismatch") figma.ui.onmessage({...receipt,received:31});
      if (reason==="revoke") figma.ui.onmessage({type:"allow-export",enabled:false});
      if (reason==="page") figma.events.currentpagechange();
    }
    await run;
    const result=messages.at(-1);
    assert.equal(result.type,"agent-result");
    assert.ok(!result.ok && !result.result && !timer && !context.activeExport);
    if (reason==="invalid") assert.match(result.error,/PNG asset/);
    else if (["timeout","mismatch"].includes(reason)) assert.match(result.error,/transfer failed/);
    else assert.equal(result.cancelled,true);
  }
});

test("metadata needs a matching receipt and final source check before releasing an AI package",async()=>{
  for (const reason of ["timeout","mismatch","revoke","page","move"]) {
    const {figma,context,frame,messages}=editorContext();
    // 参考图模式下只有 nodes 达到两行，精确控制最后一个清单回执。
    context.exportRowBatch=2;
    let timer;
    context.setTimeout=(fn,ms)=>{assert.equal(ms,10000);return timer=fn;};
    context.clearTimeout=()=>{timer=null;};
    figma.ui.onmessage({type:"allow-export",enabled:true});
    const run=context.handleAgentCommand("rows",{type:"export-screen",rowBatches:true,
      payload:{nodeId:frame.id,options:{mode:"referenceOnly"}}});
    await new Promise(resolve=>setImmediate(resolve));
    const batch=messages.at(-1);
    assert.equal(batch.type,"export-rows");
    assert.equal(batch.field,"nodes");
    assert.equal(JSON.parse(batch.json).length,2);
    const receipt={requestId:"rows",agent:true,type:"accept-rows",field:"nodes",turn:batch.turn,received:2};
    for (const changes of [{type:"accept-images"},{turn:0},{agent:false},{requestId:"other"}])
      figma.ui.onmessage({...receipt,...changes});
    assert.ok(timer);
    if (reason==="timeout") timer();
    if (reason==="mismatch") figma.ui.onmessage({...receipt,field:"assets"});
    if (reason==="revoke") figma.ui.onmessage({type:"allow-export",enabled:false});
    if (reason==="page") figma.events.currentpagechange();
    if (reason==="move") {
      frame.parent={type:"PAGE",id:"moved"};
      figma.ui.onmessage(receipt);
    }
    await run;
    const reply=messages.at(-1);
    assert.ok(!reply.ok && !reply.result && !timer && !context.activeExport && !context.agentBusy);
    if (reason==="move") assert.match(reply.error,/another page/);
    else if (["timeout","mismatch"].includes(reason)) assert.match(reply.error,/Metadata transfer failed/);
    else assert.equal(reply.cancelled,true);
  }
});

// 原生 Promise 立即返回时，取消仍需通过下一轮面板消息进入沙箱。
test("dense exports process queued panel stops during rendering and before reading the node tree",async()=>{
  for (const agent of [false,true]) for (const phase of ["first","middle","assemble","tree"]) {
    const {context,figma,frame,page}=editorContext();
    const png=await frame.exportAsync();
    let elapsed=0, renders=0, reads=0, queued=false, finish;
    context.Date=class extends Date {static now(){return 1000+elapsed;}};
    page.selection=[frame];
    figma.ui.onmessage({type:"allow-export",enabled:true});
    const requestId=phase+"-dense";
    function queueStop() {
      assert.ok(!queued);
      queued=true;
      elapsed+=50;
      setTimeout(()=>figma.ui.onmessage({type:"cancel-export",requestId,agent}),0);
    }
    frame.children=Array.from({length:128},(_,i)=>({id:"2:"+i,type:"RECTANGLE",name:"Item",parent:frame,
      absoluteBoundingBox:frame.absoluteBoundingBox,
      async exportAsync(){
        renders++;
        if ((phase==="first" && renders===1) || (phase==="middle" && renders===48)) queueStop();
        return png;
      },
      get constraints(){
        reads++;
        if (phase==="tree" && reads===23) queueStop();
        return undefined;
      }
    }));
    const finished=new Promise(resolve=>{finish=resolve;});
    figma.ui.postMessage=msg=>{
      if (phase==="assemble" && msg.value===0.95) queueStop();
      if (["error","done","agent-result"].includes(msg.type)) finish(msg);
    };
    const options={mode:"noReference"};
    if (agent) await context.handleAgentCommand(requestId,{type:"export-screen",payload:{nodeId:frame.id,options}});
    else figma.ui.onmessage({type:"export-package",requestId,nodeId:frame.id,...options});
    const reply=await finished;
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(queued && reply.cancelled && !reply.package && !reply.result,phase);
    assert.equal(renders,phase==="first"?1:phase==="middle"?48:128);
    assert.equal(reads,phase==="tree"?31:0);
    assert.ok(!context.activeExport && !context.agentBusy && !context.manualBusy);
  }
});

test("a stop queued by the first progress report wins before the next render, with or without a reference",async()=>{
  for (const mode of ["noReference","markedThenAuto"]) {
    const {context,figma,frame,messages}=editorContext();
    let renders=0;
    const png=await frame.exportAsync();
    frame.exportAsync=async()=>{renders++;return png;};
    frame.children=Array.from({length:96},(_,i)=>({type:"RECTANGLE",parent:frame,id:"3:"+i,
      absoluteBoundingBox:frame.absoluteBoundingBox,exportAsync:frame.exportAsync}));
    figma.ui.onmessage({type:"allow-export",enabled:true});
    figma.ui.postMessage=msg=>{
      messages.push(msg);
      if (msg.type==="agent-progress" && msg.assets===1)
        setImmediate(()=>figma.ui.onmessage({type:"cancel-export",agent:true,requestId:msg.requestId}));
      if (msg.type==="export-checkpoint")
        setImmediate(()=>figma.ui.onmessage({...msg,type:"continue-export"}));
    };
    await context.handleAgentCommand("queued",{type:"export-screen",panelReady:true,payload:{nodeId:frame.id,options:{mode}}});
    assert.equal(renders,1);
    assert.ok(messages.at(-1).cancelled);
    assert.equal(context.activeExport,null);
  }
});

test("fast batches stop at a bounded item count even when the clock does not advance",async()=>{
  for (const phase of ["render","components","styles"]) {
    const {context,figma,frame}=editorContext();
    const png=await frame.exportAsync();
    context.Date=class extends Date {static now(){return 1000;}};
    let reads=0;
    // 同一轮中途排队的取消应在下一批前到达，不能一直等到整包完成。
    function read() {
      if (++reads===319) setImmediate(()=>figma.ui.onmessage({type:"cancel-export",requestId:"fast",agent:true}));
    }
    frame.children=Array.from({length:700},(_,i)=>({
      id:"3:"+i,type:"RECTANGLE",parent:frame,absoluteBoundingBox:frame.absoluteBoundingBox,
      async exportAsync(){if (phase==="render") read();return png;},
      get componentPropertyReferences(){if (phase==="components") read();return undefined;},
      get fillStyleId(){if (phase==="styles") read();return undefined;}
    }));
    let reply;
    figma.ui.onmessage({type:"allow-export",enabled:true});
    figma.ui.postMessage=msg=>{
      if (msg.type==="agent-result") reply=msg;
      if (msg.type==="export-checkpoint")
        setImmediate(()=>figma.ui.onmessage({...msg,type:"continue-export"}));
    };
    const options={mode:"noReference",includeComponents:phase==="components",includeDesignSystem:phase==="styles"};
    await context.handleAgentCommand("fast",{type:"export-screen",panelReady:true,payload:{nodeId:frame.id,options}});
    assert.ok(reply.cancelled && !reply.result,phase);
    assert.equal(reads,phase==="render"?512:511);
    assert.equal(context.activeExport,null);
  }
});

test("one walk preserves parent order, layout, omitted hidden branches and visible effect diagnostics",async()=>{
  const {context,frame,page}=editorContext();
  const rect=frame.absoluteBoundingBox;
  const row={id:"2:1",type:"FRAME",name:"Row",layoutMode:"HORIZONTAL",absoluteBoundingBox:rect,parent:frame};
  let fills=0, effects=0;
  const tile={id:"2:2",type:"RECTANGLE",name:"Tile",layoutGrow:1,parent:row,absoluteBoundingBox:rect,
    get fills(){fills++;return [{type:"SOLID",blendMode:"SCREEN"}];},
    get effects(){effects++;return [{type:"LAYER_BLUR",radius:6},{type:"DROP_SHADOW",visible:false}];},
    strokes:[{blendMode:"MULTIPLY"},{blendMode:"SCREEN",visible:false}]};
  row.children=[tile,{id:"skip",visible:false,get children(){throw Error("hidden");}}];
  frame.children=[row,{id:"2:3",name:"Last",type:"RECTANGLE",parent:frame,absoluteBoundingBox:rect}];
  frame.blendMode="DARKEN";
  const pkg=await context.exportRootNode(frame,{mode:"referenceOnly"},()=>{});
  assert.deepEqual(Array.from(pkg.nodes,n=>n.id),[frame.id,"2:1","2:2","2:3"]);
  assert.equal(pkg.nodes[2].layoutItem.layoutGrow,1);
  const entries=pkg.design.effectDiagnostics;
  assert.deepEqual(Array.from(entries,e=>[e.nodeId,e.parentId]),[[frame.id,page.id],[tile.id,row.id]]);
  assert.deepEqual(Array.from(entries[1].effects,e=>e.type),["LAYER_BLUR"]);
  assert.deepEqual(Array.from(entries[1].fillBlendModes),["SCREEN"]);
  assert.deepEqual(Array.from(entries[1].strokeBlendModes),["MULTIPLY"]);
  assert.equal(fills,1);
  assert.equal(effects,1);
});

test("recent identical encodings still count toward limits and never replace different PNGs",()=>{
  const {context,figma}=createPluginContext();
  figma.base64Encode=bytes=>bytes.toString("base64");
  const job=context.beginExport("icons",true,0);
  const encode=bytes=>context.encodeExportAsset(bytes,job);
  const png=Buffer.from(ONE_PIXEL_PNG,"base64");
  for (let i=0;i<12;i++) assert.equal(encode(png),ONE_PIXEL_PNG);
  assert.equal(job.assets,12);
  assert.equal(job.pngBytes,12*png.length);
  assert.equal(job.encodedBytes,12*ONE_PIXEL_PNG.length);
  assert.equal(job.recentImages.length,1);
  for (let i=0;i<12;i++) {
    png[30]=i;
    assert.equal(encode(png),png.toString("base64"));
  }
  assert.equal(job.recentImages.length,8);
  const large=Buffer.alloc(256*1024,13);
  assert.equal(encode(large),large.toString("base64"));
  assert.ok(job.recentImages.every(text=>text.length<=256*1024));
  job.maxBytes=job.encodedBytes;
  assert.throws(()=>encode(png),/limit/);
  assert.equal(context.beginExport("next",false).recentImages.length,0);
});

test("raw segments preserve padded PNG boundaries, byte offsets and cumulative limits across adjacent assets",async()=>{
  // 缩小批次，用带 PNG 签名的模拟缓冲覆盖前图余量不足一个签名、恰好半批和超过半批。
  const {figma,context}=createPluginContext();
  context.IMAGE_BATCH_BYTES=256;
  context.IMAGE_SEGMENT_CHARS=128;
  const png=Buffer.from(ONE_PIXEL_PNG,"base64");
  const image=size=>{
    const storage=Buffer.alloc(size+27,255);
    const view=storage.subarray(11,11+size);
    png.copy(view);
    for (let i=png.length;i<size;i++) view[i]=(i*23+size)&255;
    return view;
  };
  for (const prefix of [93,96,99,189,192]) {
    const inputs=[prefix,193,194,195,287,288,289,86].map(image);
    const expected=inputs.map(b=>b.toString("base64"));
    const parts=[],assets=[],calls=[];
    const job=context.beginExport("mixed",true,expected.join("").length,{panelReady:true,imageBatches:true});
    figma.base64Encode=bytes=>{calls.push(bytes.length);return bytes.toString("base64");};
    figma.ui.postMessage=message=>{
      assert.equal(message.type,"export-images");
      assert.ok(message.data.length<=256);
      assert.equal(message.offset,parts.join("").length);
      parts.push(message.data);
      figma.ui.onmessage({type:"accept-images",requestId:job.requestId,agent:true,
        turn:message.turn,received:message.offset+message.data.length});
    };
    for (const [i,bytes] of inputs.entries())
      await context.addExportAsset(assets,"layers/"+i+".png",bytes,job);
    await context.sendExportImages(job,assets,true);
    assert.equal(parts.join(""),expected.join(""));
    assert.deepEqual(assets.map(a=>a.dataBase64),expected.map(s=>s.length));
    assert.equal(job.assets,inputs.length);
    assert.equal(job.sentBytes,job.maxBytes);
    assert.equal(job.pngBytes,inputs.reduce((n,input)=>n+input.length,0));
    assert.equal(calls.reduce((a,b)=>a+b,0),job.pngBytes);
    assert.ok(calls.slice(1,-1).every(size=>size<=96));
    const count=calls.length;
    assert.throws(()=>context.addExportAsset(assets,"extra",inputs[2],job),/limit/);
    assert.equal(calls.length,count);
  }
});

test("fallback encoding matches native Base64 near character blocks and raw segment limits",()=>{
  const {context}=createPluginContext();
  for (const size of [0,1,2,3,6143,6144,6145,393215,393216,393217]) {
    const bytes=Uint8Array.from({length:size},(_,i)=>(i*61+i%7)&255);
    assert.ok(context.bytesToBase64(bytes)===Buffer.from(bytes).toString("base64"),"size "+size);
  }
});

test("AI checks the cumulative encoded image size before allocating another Base64 string",async()=>{
  const {context,figma,frame,layer,messages}=editorContext();
  let calls=0;
  layer.exportAsync=frame.exportAsync;
  figma.base64Encode=()=>{calls++;return ONE_PIXEL_PNG;};
  figma.ui.onmessage({type:"allow-export",enabled:true});
  await context.handleAgentCommand("limited",{type:"export-screen",maxBodyBytes:ONE_PIXEL_PNG.length,
    payload:{nodeId:frame.id,options:{}}});
  assert.equal(calls,1);
  assert.equal(messages.at(-1).ok,false);
  assert.match(messages.at(-1).error,/limit|large/);
  assert.equal(context.activeExport,null);
});

// 从沙箱公开消息入口检查，范围固定为单选，不提供任意资源或图层查询。
function imageCheckContext() {
  const state=editorContext(), {figma,page,frame,messages}=state;
  page.selection=[frame];
  let id=0;
  function inspect(options={}) {
    const before=messages.length;
    figma.ui.onmessage({type:"inspect-images",nodeId:frame.id,requestId:++id,page:0,...options});
    if (before===messages.length) return;
    const reply=messages.at(-1);
    assert.equal(reply.type,"image-report");
    assert.equal(reply.requestId,id);
    return reply;
  }
  return {...state,inspect};
}

const imagePaint=imageHash=>({type:"IMAGE",imageHash});

test("image references check visible fills and strokes once per hash only on demand without reading image bytes",()=>{
  const {figma,frame,layer,context,page,inspect,messages}=imageCheckContext();
  let forbidden=0;
  const calls=[], deny=()=>{forbidden++;throw Error("private-denied");};
  const ok=imagePaint("private-good"), broken=imagePaint("private-lost"), unset=imagePaint(null);
  const off={visible:false,type:"IMAGE",get imageHash(){return deny();}};
  frame.fills=[ok,broken,{type:"SOLID"},off,{type:"VIDEO",videoHash:"private-video"}];
  frame.strokes=[broken,unset];
  frame.clone=frame.exportAsync=deny;
  layer.fills=[ok,ok,unset,unset];
  layer.strokes=[off,ok];
  frame.children.push({visible:false,get children(){return deny();},get fills(){return deny();}});
  Object.defineProperty(layer,"characters",{get:deny});
  layer.getStyledTextSegments=deny;
  figma.getImageByHash=hash=>{
    calls.push(hash);
    return hash===ok.imageHash ? {getBytesAsync:deny,getSizeAsync:deny,get hash(){return deny();}} : null;
  };
  figma.ui.onmessage({type:"preview-export",requestId:3,nodeId:frame.id,mode:"referenceOnly",imagePage:0});
  assert.ok(messages.at(-1).estimate && !messages.at(-1).images);
  assert.deepEqual(calls,[]);
  const response=inspect(), data=response.images;
  assert.deepEqual(calls,[ok.imageHash,broken.imageHash]);
  assert.deepEqual([data.nodes,data.fills,data.strokes,data.unique,data.affected],[2,6,3,2,2]);
  assert.deepEqual([data.unassigned,data.unresolved,data.unreadable],[3,2,0]);
  assert.equal(data.rows[0].isRoot,true);
  assert.deepEqual({...data.rows[0].strokes},{unresolved:1,unassigned:1});
  assert.deepEqual({...data.rows[1].fills},{unassigned:2});
  assert.equal(data.rows[1].strokes,null);
  assert.doesNotMatch(JSON.stringify(response),/private-|1:2|characters|imageHash|locator|lineage/);
  assert.ok(!context.exportAllowed && !context.editScope && !context.sliceView.origin);
  assert.equal(context.sliceView.kind,"images");
  assert.equal(context.sliceView.targets.length,2);
  assert.equal(page.selection[0],frame);
  assert.equal(forbidden,0);
  // 下次刷新必须重新解析，包括此前未能解析的引用。
  figma.getImageByHash=()=>({});
  assert.equal(inspect().images.unresolved,0);
});

test("image checks keep mixed text fills, unknown paint data and failed lookups distinct from absent images",()=>{
  const {figma,frame,layer,inspect}=imageCheckContext();
  let calls=0,body=0,fields;
  const fail=()=>{throw Error("private-failure");};
  const hidden={...imagePaint("private-hidden"),visible:false};
  Object.defineProperty(frame,"fills",{get:fail});
  frame.strokes=[imagePaint("private-bad"),imagePaint("private-bad"),imagePaint(null)];
  layer.fills=figma.mixed;
  layer.strokes=[{type:"IMAGE",get imageHash(){return fail();}},imagePaint("  "),imagePaint(undefined)];
  Object.defineProperty(layer,"characters",{get(){body++;return fail();}});
  layer.getStyledTextSegments=keys=>{
    fields=Array.from(keys);
    return [{fills:[hidden,imagePaint(null)],get characters(){body++;return fail();}},
      {get fills(){return fail();}},{fills:[imagePaint("private-bad"),imagePaint("private-lost")]}];
  };
  figma.getImageByHash=hash=>{calls++;return hash==="private-lost" ? null : fail();};
  const data=inspect().images;
  assert.deepEqual(fields,["fills"]);
  assert.equal(body,0);
  assert.equal(calls,2);
  assert.deepEqual([data.fills,data.strokes,data.unique,data.unassigned,data.unresolved,data.unreadable],[3,6,2,2,1,8]);
  assert.deepEqual({...data.rows[0].fills},{unreadable:1});
  assert.deepEqual({...data.rows[1].fills},{unassigned:1,unreadable:2,unresolved:1});
  assert.equal(data.rows[1].strokes.unreadable,3);
  assert.doesNotMatch(JSON.stringify(data),/private-|characters/);
  layer.getStyledTextSegments=fail;
  figma.getImageByHash=undefined;
  Object.defineProperty(layer,"name",{get:fail});
  const partial=inspect().images;
  assert.equal(partial.rows[1].fills.unreadable,1);
  assert.ok(partial.rows[1].pathUnavailable);
  assert.equal(partial.rows[0].strokes.unreadable,2);
  assert.equal(partial.unresolved,0);
});

test("image checks reject foreign, hidden, removed and busy scopes without touching paints or disclosing errors",()=>{
  const {figma,page,frame,layer,inspect,context}=imageCheckContext();
  let reads=0;
  Object.defineProperty(layer,"fills",{get(){reads++;return [imagePaint(null)];}});
  for (const options of [{page:-1},{page:0.3},{page:"0"},{nodeId:""}]) assert.equal(inspect(options),undefined);
  assert.equal(inspect({nodeId:layer.id}).error,"selection");
  page.selection=[frame,layer];
  assert.equal(inspect().error,"selection");
  page.selection=[layer];
  const selected=()=>inspect({nodeId:layer.id});
  context.agentBusy=true;
  assert.equal(selected().error,"busy");
  context.agentBusy=false;
  context.manualBusy=true;
  assert.equal(selected().error,"busy");
  context.manualBusy=false;
  layer.removed=true;
  assert.equal(selected().error,"selection");
  layer.removed=false;
  frame.visible=false;
  assert.equal(selected().images.nodes,0);
  frame.visible=true;
  layer.visible=false;
  assert.equal(selected().images.nodes,0);
  layer.visible=true;
  figma.currentPage={id:"other",type:"PAGE",selection:[layer]};
  assert.equal(selected().error,"selection");
  figma.currentPage=page;
  assert.equal(reads,0);
  assert.equal(selected().images.rows[0].isRoot,true);
  Object.defineProperty(layer,"children",{get(){throw Error("private-layer");}});
  const error=selected();
  assert.equal(error.error,"unavailable");
  assert.doesNotMatch(JSON.stringify(error),/private-layer/);
});

test("image checks cap node traversal before paints, bound row data and clamp pages after repairs",()=>{
  const {frame,figma,inspect}=imageCheckContext();
  let names=0,reads=0,calls=0;
  figma.getImageByHash=()=>{calls++;return null;};
  frame.children=Array.from({length:10000},(_,i)=>({
    type:"RECTANGLE",id:"private-"+i,parent:frame,
    get name(){names++;return "Layer "+i+"🧩".repeat(90);},
    get fills(){reads++;return [imagePaint("private-hash")];}
  }));
  assert.equal(inspect().error,"limit");
  assert.equal(reads,0);
  frame.children.pop();
  const data=inspect({page:500}).images;
  assert.deepEqual([data.nodes,data.affected,data.unique,data.pages,data.page,data.start,data.rows.length],
    [10000,9999,1,500,499,9980,19]);
  assert.ok(data.rows[0].name.startsWith("Layer 9980") && data.rows[0].name.isWellFormed());
  assert.ok(data.rows[0].name.length<=80);
  assert.deepEqual([reads,names,calls],[9999,19,1]);
  assert.doesNotMatch(JSON.stringify(data),/private-/);
  frame.children.length=3;
  const fewer=inspect({page:499}).images;
  assert.deepEqual([fewer.page,fewer.pages,fewer.affected],[0,1,3]);
});

/** 用可观测的画布核对定位目标、还原时机与过期消息。 */
function imageViewContext() {
  const state=imageCheckContext(), {figma,frame,messages}=state;
  const focused=[];
  figma.viewport={zoom:2,center:{x:42,y:24},scrollAndZoomIntoView([node]){
    focused.push(node);
    this.zoom=4;
    this.center={x:focused.length,y:1};
  }};
  let turn=0;
  function move(report,index,type="focus-image") {
    const n=messages.length;
    figma.ui.onmessage({type,nodeId:report.nodeId,requestId:report.requestId,index,turn:++turn});
    if (n===messages.length) return;
    const reply=messages.at(-1);
    assert.equal(reply.type,"image-view");
    assert.equal(reply.turn,turn);
    assert.doesNotMatch(JSON.stringify(reply),/private-|lineage|evidence|imageHash|locator/);
    return reply;
  }
  function restored() {
    assert.deepEqual(figma.viewport.center,{x:42,y:24});
    assert.equal(figma.viewport.zoom,2);
    assert.equal(figma.currentPage.selection[0],frame);
  }
  return {...state,move,restored,focused};
}

test("image filters preserve selection totals, count each matching layer once and keep other issues visible",()=>{
  const {figma,frame,layer,inspect}=imageCheckContext();
  const missing=imagePaint(null), lost=imagePaint("private-lost"), failed=imagePaint("private-failed");
  let reads=0;
  figma.getImageByHash=hash=>{
    reads++;
    if (hash===failed.imageHash) throw Error("private-error");
    return null;
  };
  // 同一层在混排填充和描边中重复出现三类问题。
  layer.fills=figma.mixed;
  layer.getStyledTextSegments=()=>[{fills:[lost,missing,missing]},{fills:[failed,lost]}];
  layer.strokes=[lost,failed];
  frame.children.push({...layer,id:"second",name:"Other",fills:[],strokes:[missing]},
    {...layer,id:"third",name:"Unreadable",fills:[failed],strokes:[]},
    {...layer,id:"hidden",visible:false});
  for (const [filter,names] of [[undefined,["Title","Other","Unreadable"]],["unassigned",["Title","Other"]],
      ["unresolved",["Title"]],["unreadable",["Title","Unreadable"]]]) {
    reads=0;
    const data=inspect({filter}).images;
    assert.equal(data.filter,filter);
    assert.deepEqual([data.nodes,data.fills,data.strokes,data.unique,data.affected],[4,6,3,2,3]);
    assert.deepEqual([data.unassigned,data.unresolved,data.unreadable],[3,3,3]);
    assert.equal(reads,2);
    assert.equal(data.matched,names.length);
    assert.deepEqual(Array.from(data.rows,row=>row.name),names);
    assert.deepEqual({...data.rows[0].fills},{unresolved:2,unassigned:2,unreadable:1});
    assert.deepEqual({...data.rows[0].strokes},{unresolved:1,unreadable:1});
    assert.doesNotMatch(JSON.stringify(data),/private-|imageHash|evidence|hidden/);
  }
});

test("image filters paginate matching rows, recheck the original target and preserve restore after the last match is fixed",()=>{
  const {figma,frame,layer,context,inspect,move,focused,restored}=imageViewContext();
  let repaired=false;
  figma.getImageByHash=()=>repaired ? {} : null;
  frame.children=Array.from({length:45},(_,i)=>({...layer,id:"private-"+i,
    fills:[imagePaint(null)],strokes:i%2 ? [imagePaint("private-ref")] : []}));
  const all=inspect({page:2}), first=inspect({filter:"unresolved"});
  assert.equal(first.images.affected,45);
  assert.equal(first.images.matched,22);
  assert.equal(first.images.rows.length,20);
  assert.equal(move(all,0),undefined);
  const second=inspect({filter:"unresolved",page:1});
  assert.deepEqual([second.images.start,second.images.pages,second.images.rows.length],[20,2,2]);
  assert.equal(context.sliceView.targets.length,2);
  assert.equal(move(first,0),undefined);
  const expected=frame.children[41];
  frame.children.reverse();
  assert.ok(move(second,0).canRestore);
  assert.equal(focused[0],expected);
  assert.equal(move(second,2).error,"stale");
  // 清除其余匹配项后翻页自动收缩，修复最后一个引用后保留空筛选。
  for (const node of frame.children) if (node!==expected) node.strokes=[];
  const fewer=inspect({filter:"unresolved",page:1});
  assert.deepEqual([fewer.images.page,fewer.images.matched,fewer.images.rows.length],[0,1,1]);
  repaired=true;
  assert.equal(move(fewer,0).error,"stale");
  const empty=inspect({filter:"unresolved"});
  assert.deepEqual([empty.images.affected,empty.images.matched,empty.images.rows.length],[45,0,0]);
  assert.equal(empty.images.filter,"unresolved");
  assert.equal(context.sliceView.targets.length,0);
  assert.equal(move(empty,0).error,"stale");
  const cleared=inspect({page:2});
  assert.equal(cleared.images.rows.length,5);
  assert.equal(cleared.images.matched,45);
  assert.equal(cleared.canRestore,true);
  assert.equal(focused.length,1);
  move(cleared,undefined,"close-images");
  restored();
});

test("image filters reject unknown keys before scanning, invalidate old targets and keep the viewport restorable",()=>{
  const {layer,inspect,move,restored}=imageViewContext();
  let reads=0;
  Object.defineProperty(layer,"fills",{get(){reads++;return [imagePaint(null)];}});
  const first=inspect({filter:"unassigned"});
  assert.ok(move(first,0).canRestore);
  const before=reads;
  let result;
  for(const filter of [null,false,1,"","constructor","toString","__proto__","private-value",["unassigned"]]) {
    result=inspect({filter});
    assert.ok(result.error==="filter" && result.canRestore && !result.images);
    assert.doesNotMatch(JSON.stringify(result),/private-value/);
    assert.equal(move(result,0).error,"stale");
  }
  assert.equal(reads,before);
  assert.equal(move(first,0),undefined);
  move(result,undefined,"restore-images");
  restored();
});

test("image filters scan large selections once and read names only for the requested matches",()=>{
  const {figma,frame,inspect,context}=imageCheckContext();
  let names=0,reads=0,queries=0;
  figma.getImageByHash=()=>{queries++;return null;};
  frame.children=Array.from({length:9999},(_,i)=>({
    type:"RECTANGLE",id:"private-"+i,parent:frame,
    get name(){names++;return String(i);},
    get fills(){reads++;return [imagePaint(i%100===0 ? "private-lost" : null)];}
  }));
  const data=inspect({filter:"unresolved",page:3}).images;
  assert.deepEqual([data.affected,data.matched,data.start,data.pages],[9999,100,60,5]);
  assert.deepEqual([reads,names,queries,context.sliceView.targets.length],[9999,20,1,20]);
  assert.equal(data.rows[0].name,"6000");
  assert.equal(data.rows.at(-1).name,"7900");
});

function imagePositionContext() {
  const state=imageViewContext(), {figma,messages}=state;
  let detailId=0;
  function positions(report,changes={}) {
    const count=messages.length;
    const request={type:"inspect-image-positions",nodeId:report.nodeId,requestId:report.requestId,
      index:0,page:0,detailId:++detailId,...changes};
    figma.ui.onmessage(request);
    if (messages.length===count) return;
    const result=messages.at(-1);
    assert.deepEqual([result.type,result.requestId,result.detailId,result.index],
      ["image-positions",request.requestId,request.detailId,request.index]);
    assert.doesNotMatch(JSON.stringify(result),/private-|imageHash|evidence|lineage|locator|characters/);
    if (result.error) assert.ok(!result.positions);
    return JSON.parse(JSON.stringify(result));
  }
  return {...state,positions};
}

test("image positions follow the sidebar within each text run and distinguish a whole unreadable field",()=>{
  const {figma,layer,frame,inspect,positions,restored}=imagePositionContext();
  const calls=[];
  let denied=0,otherReads=0;
  const deny=()=>{denied++;throw Error("private-content");};
  const good=imagePaint("private-good"),lost=imagePaint("private-lost");
  const off={type:"IMAGE",visible:false,get imageHash(){return deny();}};
  const solid={type:"SOLID"};
  figma.getImageByHash=hash=>{
    calls.push(hash);
    return hash===good.imageHash ? {getBytesAsync:deny,getSizeAsync:deny} : null;
  };
  layer.name="private-name";
  layer.fills=figma.mixed;
  const fields=[];
  layer.getStyledTextSegments=keys=>{
    fields.push(keys.join());
    return [{fills:[solid],get characters(){return deny();}},
      {fills:[solid,good,lost,imagePaint(null),off,solid]},
      {get fills(){throw Error("private-segment");}},{fills:[lost]}];
  };
  Object.defineProperty(layer,"characters",{get:deny});
  Object.defineProperty(layer,"strokes",{get(){throw Error("private-field");}});
  frame.children.push({id:"other",type:"RECTANGLE",get fills(){otherReads++;return [solid];}});
  const report=inspect({filter:"unresolved"});
  assert.doesNotMatch(JSON.stringify(report),/positions|segment|paint|private-lost/);
  calls.length=0;
  const data=positions(report).positions;
  assert.deepEqual(data,{count:5,page:0,pages:1,start:0,rows:[
    {field:"fills",segment:2,paint:3,reason:"unassigned"},
    {field:"fills",segment:2,paint:4,reason:"unresolved"},
    {field:"fills",segment:3,paint:null,reason:"unreadable"},
    {field:"fills",segment:4,paint:1,reason:"unresolved"},
    {field:"strokes",segment:null,paint:null,reason:"unreadable"}
  ]});
  assert.equal(otherReads,1);
  assert.deepEqual(calls,[good.imageHash,lost.imageHash]);
  assert.deepEqual(fields,["fills","fills"]);
  assert.equal(denied,0);
  restored();
});

test("image positions limit large lists, skip healthy paints and reject changes between detail pages",()=>{
  const {figma,frame,inspect,move,positions,context,focused,restored}=imagePositionContext();
  const bad=imagePaint("private-missing"),ok=imagePaint("private-good");
  const damaged={type:"IMAGE",get imageHash(){throw Error("private-ref");}};
  let queries=0,resolved=false;
  figma.getImageByHash=hash=>{queries++;return resolved || hash===ok.imageHash ? {} : null;};
  frame.fills=Array.from({length:20000},(_,i)=>i%2 ? bad : ok);
  frame.strokes=[damaged,{type:"SOLID"},imagePaint(null)];
  const report=inspect();
  assert.ok(move(report,0).canRestore);
  const origin=context.sliceView.origin;
  queries=0;
  const first=positions(report).positions;
  assert.deepEqual([first.count,first.pages,first.rows.length],[10002,2001,5]);
  assert.deepEqual(first.rows.map(r=>r.paint),[1,3,5,7,9]);
  const last=positions(report,{page:2000}).positions;
  assert.equal(last.start,10000);
  assert.deepEqual(last.rows,[
    {field:"strokes",segment:null,paint:1,reason:"unassigned"},
    {field:"strokes",segment:null,paint:3,reason:"unreadable"}
  ]);
  assert.equal(queries,4);
  // 在数组末端添加隐藏画笔会改变面板序号，即便其余下标和问题总数不变。
  frame.strokes.push({type:"SOLID",visible:false});
  assert.equal(positions(report,{page:2000}).error,"stale");
  frame.strokes.pop();
  // 即使最后一页看起来没变，前面已换图或修复也不能沿用原列表。
  frame.fills[1]=imagePaint("private-different");
  assert.equal(positions(report,{page:2000}).error,"stale");
  frame.fills[1]=bad;
  resolved=true;
  assert.equal(positions(report,{page:2000}).error,"stale");
  assert.equal(context.sliceView.origin,origin);
  assert.equal(focused.length,1);
  move(report,undefined,"restore-images");
  restored();
});

test("image positions respect active page, row, visibility, document, selection and busy state",()=>{
  const {figma,layer,page,frame,inspect,positions,context,focused,restored}=imagePositionContext();
  let reads=0;
  Object.defineProperty(layer,"fills",{get(){reads++;return [imagePaint(null)];}});
  const old=inspect();
  const current=inspect({filter:"unassigned"});
  assert.equal(positions(old),undefined);
  for (const change of [{page:-1},{page:Infinity},{page:1.5},{detailId:null},{detailId:0},{detailId:1.1},
    {index:"0"},{index:-1},{nodeId:"other"},{requestId:0}]) assert.equal(positions(current,change),undefined);
  assert.equal(positions(current,{index:1}).error,"stale");
  for (const busy of ["manualBusy","agentBusy"]) {
    context[busy]=true;
    assert.equal(positions(current).error,"busy");
    context[busy]=false;
  }
  for (const [node,key,value] of [[frame,"visible",false],[layer,"parent",page],[layer,"name","other"],
    [page,"selection",[]],[page,"selection",[layer]],[figma,"fileKey","other"],
    [figma,"currentPage",{id:"other",selection:[frame]}]]) {
    const original=node[key];
    node[key]=value;
    assert.equal(positions(current).error,"stale");
    node[key]=original;
  }
  assert.equal(reads,2);
  assert.equal(positions(current).positions.count,1);
  figma.ui.onmessage({type:"preview-export",nodeId:frame.id,requestId:current.requestId,includeSlices:true});
  assert.equal(positions(current),undefined);
  assert.equal(focused.length,0);
  assert.ok(!context.editScope && !context.exportAllowed);
  restored();
});

function imageCopyContext() {
  const state=imageViewContext(), {figma,messages}=state;
  let copyId=0;
  function copy(report,index=0) {
    const count=messages.length;
    figma.ui.onmessage({type:"copy-image-id",nodeId:report.nodeId,requestId:report.requestId,index,copyId:++copyId});
    if (messages.length===count) return;
    const result=messages.at(-1);
    assert.deepEqual([result.type,result.requestId,result.index,result.copyId],["image-locator",report.requestId,index,copyId]);
    assert.doesNotMatch(JSON.stringify(result),/private-|imageHash|evidence|lineage|turn|filter/);
    if (result.error) assert.ok(!("locator" in result));
    return result;
  }
  return {...state,copy};
}

test("image copy rechecks one original same-name layer on a filtered page without moving the view",()=>{
  const {figma,context,frame,layer,inspect,move,copy,focused,restored}=imageCopyContext();
  let reads=0,resolved=false;
  figma.getImageByHash=()=>{reads++;return resolved ? {} : null;};
  frame.children=Array.from({length:45},(_,i)=>({...layer,id:"I7:1;8:"+i,name:"private-tile",
    fills:[imagePaint(null)],strokes:i%2 ? [imagePaint("private-old")] : []}));
  const first=inspect(), expected=frame.children[41];
  assert.equal(copy(first,0).locator,sourceId(figma.fileKey,"N",frame.children[0].id));
  restored();
  move(first,1);
  const second=inspect({page:1,filter:"unresolved"}),origin=context.sliceView.origin;
  const center=figma.viewport.center;
  frame.children.reverse();
  reads=0;
  assert.equal(copy(first),undefined);
  assert.equal(copy({...second,nodeId:"wrong"}),undefined);
  for (const index of [null,-1,"0",0.5,2]) assert.equal(copy(second,index).error,"stale");
  const result=copy(second);
  assert.equal(parseSource(result.locator).nativeId,expected.id);
  assert.equal(reads,1);
  assert.ok(result.canRestore);
  assert.equal(context.sliceView.origin,origin);
  // 同一层仍有另一处异常，不能用相同的问题总数代替核对原始引用。
  expected.strokes=[imagePaint("private-changed")];
  assert.equal(copy(second).error,"stale");
  expected.strokes=[imagePaint("private-old")];
  resolved=true;
  assert.equal(copy(second).error,"stale");
  resolved=false;
  expected.name="Renamed";
  assert.equal(copy(second).error,"stale");
  assert.equal(figma.viewport.center,center);
  assert.equal(focused.length,1);
  move(second,undefined,"restore-images");
  restored();
  move(second,undefined,"close-images");
  assert.equal(copy(second),undefined);
});

test("image copy fails closed for missing identity, busy state, changed selection and other reports",()=>{
  const {figma,context,frame,layer,page,inspect,copy,focused,restored}=imageCopyContext();
  let saved="",writes=0;
  figma.fileKey="";
  figma.root.getPluginData=()=>saved;
  figma.root.setPluginData=()=>writes++;
  frame.fills=[imagePaint(null)];
  const first=inspect();
  assert.equal(copy(first).error,"identity");
  saved="f2u-"+"b".repeat(32);
  assert.equal(copy(first).error,"selection");
  const current=inspect();
  context.agentBusy=true;
  assert.equal(copy(current).error,"busy");
  context.agentBusy=false;
  assert.equal(copy(current).locator,sourceId(saved,"N",frame.id));
  page.selection=[layer];
  assert.equal(copy(current).error,"selection");
  page.selection=[frame];
  assert.equal(copy(current),undefined);
  figma.ui.onmessage({type:"preview-export",nodeId:frame.id,requestId:current.requestId,includeSlices:true});
  assert.equal(copy(current),undefined);
  assert.ok(!context.editScope && !context.exportAllowed);
  assert.equal(writes,0);
  assert.equal(focused.length,0);
  restored();
});

test("image location follows the original same-name layer across pages and keeps the first viewport through refresh",()=>{
  const {figma,context,frame,page,layer,inspect,move,focused,restored}=imageViewContext();
  let lookups=0;
  figma.getImageByHash=()=>{lookups++;return null;};
  frame.children=Array.from({length:41},(_,i)=>({...layer,id:"private-"+i,
    fills:[imagePaint("private-"+i)],strokes:[imagePaint("private-"+i)]}));
  const first=inspect(), firstTarget=frame.children[2], lastTarget=frame.children[40];
  assert.equal(context.sliceView.targets.length,20);
  assert.equal(first.canRestore,false);
  assert.doesNotMatch(JSON.stringify(first),/private-|evidence|targets|lineage/);
  for (const type of ["focus-font","focus-slice","copy-slice-id","copy-font-id","close-fonts","restore-slices"])
    assert.equal(move(first,0,type),undefined);
  for (const index of [null,-1,0.1,"0",20]) assert.equal(move(first,index).error,"stale");
  assert.equal(move({...first,nodeId:layer.id},0),undefined);
  restored();
  assert.equal(lookups,41);
  assert.ok(move(first,2).canRestore);
  assert.equal(lookups,42);
  // 切换语言的首页刷新不能覆盖独立请求号和首次视图。
  figma.ui.onmessage({type:"preview-export",nodeId:frame.id,requestId:999,mode:"referenceOnly"});
  const last=inspect({page:2});
  assert.equal(last.canRestore,true);
  assert.equal(context.sliceView.targets.length,1);
  assert.equal(move(first,0),undefined);
  assert.equal(move(first,0,"close-images"),undefined);
  frame.children.reverse();
  assert.ok(move(last,0).canRestore);
  assert.deepEqual(focused,[firstTarget,lastTarget]);
  assert.equal(page.selection[0],frame);
  context.manualBusy=true;
  assert.equal(move(last,0).error,"busy");
  const failed=inspect();
  assert.ok(failed.canRestore && failed.error==="busy");
  context.manualBusy=false;
  assert.equal(move(failed,0).error,"stale");
  assert.equal(move(failed,undefined,"restore-images").canRestore,false);
  restored();
  const next=inspect({page:1});
  assert.equal(next.images.rows.length,20);
  assert.ok(move(next,0).canRestore);
  assert.equal(focused.at(-1),frame.children[20]);
  figma.getImageByHash=()=>({});
  const fixed=inspect({page:1});
  assert.ok(fixed.canRestore && !fixed.images.affected);
  move(fixed,undefined,"close-images");
  restored();
  assert.equal(context.sliceView,null);
  assert.equal(move(next,0),undefined);
});

test("image location rechecks reference identity, paint positions, mixed segments and native lookup status",()=>{
  const {figma,layer,frame,inspect,move,focused,restored}=imageViewContext();
  const a=imagePaint("private-a"), b=imagePaint("private-b"), empty=imagePaint(null);
  let resolved=false;
  figma.getImageByHash=()=>resolved ? {} : null;
  layer.fills=[a,b];
  layer.strokes=[empty];
  const report=inspect();
  for(const fills of [[b,a],[a,a],[a,{...b,visible:false}],[a,empty],[{type:"SOLID"},a,b]]) {
    layer.fills=fills;
    assert.equal(move(report,0).error,"stale");
  }
  layer.fills=[a,b];
  layer.strokes=[];
  assert.equal(move(report,0).error,"stale");
  layer.strokes=[empty];
  resolved=true;
  assert.equal(move(report,0).error,"stale");
  resolved=false;
  layer.fills=figma.mixed;
  let segments=[{fills:[a]},{fills:[]}];
  layer.getStyledTextSegments=()=>segments;
  const mixed=inspect();
  segments.reverse();
  assert.equal(move(mixed,0).error,"stale");
  segments.reverse();
  figma.getImageByHash=()=>{throw Error("private-error");};
  assert.equal(move(mixed,0).error,"stale");
  assert.equal(focused.length,0);
  restored();
  const unreadable=inspect();
  assert.ok(move(unreadable,0).canRestore);
  assert.equal(focused[0],layer);
  move(unreadable,undefined,"close-images");
  frame.fills=[empty];
  const root=inspect();
  assert.ok(move(root,0).canRestore);
  assert.equal(focused.at(-1),frame);
  move(root,undefined,"close-images");
  restored();
});

test("image location refuses hidden ancestors, changed paths, unreadable names and a changed selection or document",()=>{
  const {figma,page,frame,layer,context,inspect,move,focused,restored}=imageViewContext();
  let outsideReads=0;
  const parent={type:"GROUP",id:"outer",parent:page,children:[frame],
    get name(){outsideReads++;throw Error("private-ancestor");}};
  frame.parent=parent;
  layer.fills=[imagePaint(null)];
  const report=inspect();
  for (const [node,key,value] of [[parent,"visible",false],[frame,"visible",false],[layer,"visible",false],
      [frame,"name","Other"],[layer,"name","Other"],[layer,"removed",true],[layer,"parent",parent],
      [frame,"parent",page],[frame,"children",[{...layer,id:"new"}]]]) {
    const original=node[key];
    node[key]=value;
    assert.equal(move(report,0).error,"stale");
    node[key]=original;
  }
  assert.equal(focused.length,0);
  restored();
  assert.ok(move(report,0).canRestore);
  page.selection=[layer];
  assert.equal(move(report,undefined,"restore-images").error,"selection");
  assert.equal(context.sliceView,null);
  assert.equal(figma.viewport.zoom,4);
  page.selection=[frame];
  const later=inspect();
  figma.fileKey="other";
  assert.equal(move(later,0).error,"selection");
  assert.equal(context.sliceView,null);
  Object.defineProperty(layer,"name",{get(){throw Error("private-error");}});
  const bad=inspect();
  assert.equal(bad.images.rows[0].pathUnavailable,true);
  assert.equal(move(bad,0).error,"stale");
  figma.events.selectionchange();
  assert.equal(move(bad,0),undefined);
  assert.equal(focused.length,1);
  assert.equal(outsideReads,0);
});

test("font preflight separates mixed, missing and unreadable layers without loading fonts or reading text",()=>{
  const {figma,frame,page,layer,messages,context}=editorContext();
  page.selection=[frame];
  frame.clipsContent=true;
  let forbidden=0;
  const fail=()=>{forbidden++;throw new Error("private error");};
  figma.loadFontAsync=figma.listAvailableFontsAsync=frame.exportAsync=frame.clone=fail;
  const item=(name,attrs={})=>({...layer,id:"private-"+name,name,hasMissingFont:false,...attrs});
  const unavailable=()=>{throw new Error("confidential");};
  const group={type:"FRAME",name:"<Card>",id:"private-group",parent:frame};
  const missing=item("Mixed title",{parent:group,hasMissingFont:true,fontName:figma.mixed});
  group.children=[missing];
  const flag=item("No flag"), face=item("No name"), both=item("Missing");
  Object.defineProperty(flag,"hasMissingFont",{get:unavailable});
  Object.defineProperty(face,"fontName",{get:unavailable});
  Object.defineProperty(face,"name",{get:unavailable});
  Object.defineProperty(both,"fontName",{get:unavailable});
  both.hasMissingFont=true;
  const hidden=item("Hidden",{visible:false});
  Object.defineProperty(hidden,"hasMissingFont",{get:fail});
  frame.children=[item("Healthy"),item("Mixed",{fontName:figma.mixed}),flag,group,face,both,
    item("Single",{hasMissingFont:true}),item("Invalid",{fontName:{}}),
    item("Absent",{fontName:figma.mixed,hasMissingFont:undefined}),hidden,
    {type:"FRAME",visible:false,get children(){return fail();}}];
  for(const node of [missing,...frame.children.filter(n=>n.type==="TEXT")]) {
    Object.defineProperty(node,"characters",{get:fail});
    node.getStyledTextSegments=node.getRangeFontName=fail;
  }
  const preview=fontPage=>{
    figma.ui.onmessage({type:"preview-export",nodeId:frame.id,requestId:7,mode:"referenceOnly",fontPage});
    return messages.at(-1);
  };
  const first=preview();
  assert.ok(!first.error,first.error);
  assert.deepEqual({...first.fonts},{total:9,missing:3,unknown:4,mixed:3});
  assert.doesNotMatch(JSON.stringify(first),/private-|Card|Mixed title|Inter|confidential/);
  for (const page of [-1,0.5,"0",null]) assert.equal(preview(page).fonts.rows,undefined);
  assert.equal(context.sliceView,null);
  const details=preview(0);
  assert.deepEqual(first.estimate,details.estimate);
  assert.ok(!("fonts" in details.estimate));
  assert.equal(context.sliceView.targets.length,7);
  assert.equal(context.sliceView.targets[4],null);
  const rows=details.fonts.rows;
  assert.deepEqual(Array.from(rows,r=>r.name),["Mixed title","Missing","Single","No flag","","Invalid","Absent"]);
  assert.deepEqual([...rows[0].parents],["<Card>"]);
  assert.ok(rows[0].mixed && rows[0].missing && !rows[0].family);
  assert.ok(rows[1].missing && !rows[1].family);
  assert.equal(rows[2].family,"Inter");
  assert.equal(rows[2].style,"Bold");
  assert.ok(!rows[3].missing && rows[4].pathUnavailable);
  assert.doesNotMatch(JSON.stringify(details),/private-|confidential|Healthy|Hidden/);
  assert.equal(forbidden,0);
});

test("font preflight rechecks visibility, selection and a text root without changing other export paths",()=>{
  const {figma,frame,page,layer,messages,context}=editorContext();
  let reads=0;
  Object.defineProperty(layer,"hasMissingFont",{get(){reads++;return true;}});
  const preview=node=>{
    figma.ui.onmessage({type:"preview-export",nodeId:node.id,requestId:8,mode:"referenceOnly",fontPage:0});
    return messages.at(-1);
  };
  const options={mode:"referenceOnly"};
  context.estimateExport(frame,context.exportScope(frame,options),options);
  assert.equal(reads,0);
  assert.ok(preview(layer).fonts.rows[0].isRoot);
  page.selection=[frame];
  const stale=preview(layer);
  assert.ok(stale.error && !stale.fonts);
  layer.visible=false;
  assert.equal(preview(frame).fonts,undefined);
  layer.visible=true;
  frame.visible=false;
  assert.equal(preview(frame).fonts,undefined);
  assert.equal(reads,1);
  frame.visible=true;
  assert.equal(preview(frame).fonts.missing,1);
  assert.equal(reads,2);
  assert.equal(page.selection[0],frame);
});

test("font preflight pages 9999 issues, bounds strings and skips font reads beyond the node limit",()=>{
  const {figma,frame,page,messages}=editorContext();
  page.selection=[frame];
  frame.clipsContent=true;
  let reads=0, labels=0;
  frame.children=Array.from({length:9999},(_,i)=>({
    type:"TEXT",id:"private-"+i,parent:frame,
    get name(){labels++;return i===0 ? "x".repeat(78)+"🌟🌟" : "Issue "+i;},
    get hasMissingFont(){reads++;return true;},
    fontName:{family:"f".repeat(1000),style:"s".repeat(1000)}
  }));
  const preview=fontPage=>{
    figma.ui.onmessage({type:"preview-export",nodeId:frame.id,requestId:9,mode:"referenceOnly",fontPage});
    return messages.at(-1);
  };
  const summary=preview();
  assert.equal(summary.fonts.missing,9999);
  assert.ok(JSON.stringify(summary).length<640);
  assert.equal(labels,0);
  assert.equal(reads,9999);
  const first=preview(0).fonts;
  assert.equal(first.pages,500);
  assert.equal(first.rows.length,20);
  assert.equal(first.rows[0].name,"x".repeat(78)+"…");
  assert.equal(first.rows[0].family.length,64);
  assert.equal(first.rows[0].style.length,48);
  assert.equal(labels,20);
  const last=preview(499).fonts;
  assert.equal(last.start,9980);
  assert.equal(last.rows.length,19);
  assert.equal(last.rows.at(-1).name,"Issue 9998");
  assert.equal(labels,39);
  frame.children.push({type:"TEXT"});
  reads=0;
  const tooMany=preview(0);
  assert.ok(tooMany.error && !tooMany.fonts);
  assert.equal(reads,0);
  frame.children.length=1;
  assert.equal(preview(499).fonts.page,0);
});

test("font groups count exact faces and keep mixed, unnamed and indeterminate layers separate",()=>{
  const {figma,frame,page,layer,messages,context}=editorContext();
  page.selection=[frame];
  frame.clipsContent=true;
  const make=(name,fontName,hasMissingFont=true)=>({...layer,id:"private-"+name,name,fontName,hasMissingFont});
  const regular={family:"A",style:"Regular"}, bold={family:"A",style:"Bold"};
  frame.children=[make("First",regular),make("Bold",bold),make("Second",regular),
    make("Separator1",{family:"A · B",style:"C"}),make("Separator2",{family:"A",style:"B · C"}),
    make("Mixed",figma.mixed),make("Healthy mixed",figma.mixed,false),make("Unknown",regular,null),
    make("Missing",null),make("Readable",bold,false),{...make("Hidden",regular),visible:false}];
  let seq=0;
  const preview=options=>{
    figma.ui.onmessage({type:"preview-export",nodeId:frame.id,requestId:++seq,mode:"referenceOnly",...options});
    return messages.at(-1);
  };
  const summary=preview({fontGroups:true});
  assert.deepEqual({...summary.fonts},{total:10,missing:7,mixed:2,unknown:1});
  assert.equal(context.sliceView,null);
  const list=()=>preview({fontPage:0,fontGroups:true});
  const report=list();
  assert.deepEqual(report.estimate,summary.estimate);
  assert.equal(report.fonts.faceCount,4);
  assert.equal(report.fonts.groupCount,7);
  assert.equal(report.fonts.rows,undefined);
  assert.equal(context.sliceView.targets.length,0);
  assert.doesNotMatch(JSON.stringify(report),/private-|Healthy|First|Unknown|Separator|lineage/);
  const groups=report.fonts.groups;
  assert.deepEqual(Array.from(groups,g=>[g.kind,g.family,g.style,g.count]),[
    ["face","A","Regular",2],["face","A","Bold",1],["face","A · B","C",1],["face","A","B · C",1],
    ["mixed",undefined,undefined,1],["unknown",undefined,undefined,1],["unnamed",undefined,undefined,1]]);
  assert.equal(groups.reduce((sum,g)=>sum+g.count,0),summary.fonts.missing+summary.fonts.unknown);
  for(const [i,expected] of [[0,["First","Second"]],[4,["Mixed"]],[5,["Unknown"]],[6,["Missing"]]]) {
    const group=list().fonts.groups[i];
    const result=preview({fontPage:0,fontFilter:group.token}).fonts;
    assert.equal(result.filter.count,expected.length);
    assert.equal(result.missing,7);
    assert.deepEqual(Array.from(result.rows,row=>row.name),expected);
  }
  const expired=preview({fontPage:0,fontFilter:groups[0].token});
  assert.ok(expired.error && !expired.fonts && !expired.estimate);
  assert.equal(context.sliceView.targets.length,0);
  const other=list().fonts.groups[0];
  assert.ok(preview({fontPage:0,fontFilter:other.token,fontGroups:true}).error);
  page.selection=[layer];
  figma.ui.onmessage({type:"preview-export",nodeId:layer.id,requestId:++seq,mode:"referenceOnly",fontPage:0,fontFilter:other.token});
  assert.ok(messages.at(-1).error && !messages.at(-1).fonts);
});

test("font filters survive reordering and shrinking results without matching a different truncated name",()=>{
  const {figma,frame,page,layer,messages,context}=editorContext();
  page.selection=[frame];
  frame.clipsContent=true;
  const focused=[];
  figma.viewport={zoom:1,center:{x:6,y:8},scrollAndZoomIntoView([node]){
    focused.push(node.id);this.zoom=4;this.center={x:0,y:0};
  }};
  const face=tag=>({family:"a".repeat(50)+"🌱"+tag+"b".repeat(40),style:"s".repeat(62)+"🌱"+"x".repeat(11)});
  const items=Array.from({length:24},(_,i)=>({...layer,id:"private-"+i,name:"Title",hasMissingFont:true,
    fontName:face(i<22?"secret-A":"secret-B")}));
  frame.children=items;
  let requestId=0;
  const send=(type,options={})=>{
    if(type==="preview-export")requestId++;
    figma.ui.onmessage({type,nodeId:frame.id,requestId,mode:"referenceOnly",...options});
    return messages.at(-1);
  };
  const groupPage=()=>send("preview-export",{fontPage:0,fontGroups:true});
  const group=groupPage();
  const [a,b]=group.fonts.groups;
  assert.equal(a.family,b.family);
  assert.notEqual(a.token,b.token);
  assert.ok(a.family.isWellFormed() && a.style.isWellFormed());
  assert.doesNotMatch(JSON.stringify(group),/secret-|private-/);
  // 在点击与重新读取间交换两组的排名，筛选仍指向用户选中的完整字体。
  for(const item of items.slice(0,20))item.fontName=face("secret-B");
  const select=fontPage=>send("preview-export",{fontPage,fontFilter:a.token});
  const filtered=select(0).fonts;
  assert.equal(filtered.filter.count,2);
  assert.equal(context.sliceView.fontChoices.length,1);
  assert.equal(send("focus-font",{index:1}).canRestore,true);
  assert.deepEqual(focused,["private-21"]);
  for(const item of items.slice(0,20))item.fontName=face("secret-A");
  const next=select(1);
  assert.ok(next.canRestore);
  assert.equal(next.fonts.filter.count,22);
  assert.equal(next.fonts.start,20);
  assert.equal(next.fonts.rows.length,2);
  assert.doesNotMatch(JSON.stringify(next),/secret-|private-/);
  send("focus-font",{index:0});
  assert.deepEqual(focused,["private-21","private-20"]);
  frame.children=items.slice(22);
  const gone=select(1).fonts;
  assert.equal(gone.filter.count,0);
  assert.equal(gone.missing,2);
  assert.equal(gone.page,0);
  assert.equal(gone.rows.length,0);
  assert.equal(send("focus-font",{index:0}).error,"stale");
  frame.children=[];
  assert.equal(select(0).fonts.filter.count,0);
  assert.ok(groupPage().canRestore);
  assert.equal(send("restore-fonts").canRestore,false);
  assert.deepEqual(figma.viewport.center,{x:6,y:8});
  assert.equal(figma.viewport.zoom,1);
});

test("font groups paginate 9999 distinct faces without reading layer names or retaining all choices",()=>{
  const {figma,frame,page,context,messages}=editorContext();
  page.selection=[frame];
  frame.clipsContent=true;
  let names=0;
  frame.children=Array.from({length:9999},(_,i)=>({
    type:"TEXT",id:"private-"+i,parent:frame,get name(){names++;return "Label "+i;},
    hasMissingFont:true,fontName:{family:"Inter",style:"Style "+i}
  }));
  const read=(requestId,fontPage,extra={fontGroups:true})=>{
    figma.ui.onmessage({type:"preview-export",nodeId:frame.id,mode:"referenceOnly",requestId,fontPage,...extra});
    return messages.at(-1).fonts;
  };
  const first=read(1,0);
  assert.equal(first.groups.length,20);
  assert.equal(first.faceCount,9999);
  assert.equal(first.pages,500);
  assert.ok(JSON.stringify(first).length<3000);
  const last=read(2,999);
  assert.equal(last.groups.length,19);
  assert.equal(last.groups[18].style,"Style 9998");
  assert.equal(names,0);
  assert.equal(context.sliceView.fontChoices.length,19);
  assert.equal(context.sliceView.targets.length,0);
  const chosen=read(3,0,{fontFilter:last.groups[18].token});
  assert.equal(chosen.rows[0].name,"Label 9998");
  assert.equal(names,1);
});

/** 从真实预检入口进入混排明细，避免直接构造沙箱内部的目标记录。 */
function mixedFontContext() {
  const state=editorContext(), {figma,layer,page,frame,messages}=state;
  page.selection=[frame];
  layer.hasMissingFont=true;
  layer.fontName=figma.mixed;
  let requestId=0,detailId=0;
  const preview=options=>{
    figma.ui.onmessage({type:"preview-export",nodeId:frame.id,mode:"referenceOnly",requestId:++requestId,
      fontPage:0,...options});
    return messages.at(-1);
  };
  const inspect=async options=>{
    const id=++detailId;
    await figma.ui.onmessage({type:"inspect-mixed-fonts",requestId,nodeId:frame.id,index:0,detailId:id,page:0,...options});
    return messages.find(m=>m.type==="mixed-fonts" && m.detailId===id);
  };
  return {...state,preview,inspect};
}

test("mixed fonts read the full text range on demand and match only exact, distinct family and style pairs",async()=>{
  const {figma,frame,layer,preview,inspect}=mixedFontContext();
  const body="private-body🧩".repeat(1000), calls=[];
  const a={family:"A/B",style:"C"}, b={family:"A",style:"B/C"}, c={family:"A",style:"Bold"};
  const long="家".repeat(51)+"🧩";
  const d={family:long+"X"+"尾".repeat(12),style:"Regular"}, e={...d,family:d.family.replace("X","Y")};
  const f={family:"Last",style:"长".repeat(100)};
  let names=[a,b,a,c,d,e,f,b], forbidden=0, lists=0;
  Object.defineProperty(layer,"characters",{get(){calls.push("length");return body;}});
  layer.getRangeAllFontNames=(start,end)=>{calls.push([start,end]);return names;};
  layer.getStyledTextSegments=figma.loadFontAsync=frame.exportAsync=()=>{forbidden++;throw Error("private-error");};
  figma.listAvailableFontsAsync=async()=>{
    lists++;
    return [a,{family:"a",style:"Bold"},e,{family:"private-catalogue",style:"Book"}].map(fontName=>({fontName}));
  };
  preview({fontPage:undefined});
  assert.equal(await inspect(),undefined);
  const groups=preview({fontGroups:true}).fonts.groups;
  assert.equal((await inspect()).error,"stale");
  preview({fontFilter:groups[0].token});
  for(const options of [{nodeId:layer.id},{requestId:1},{index:-1},{index:"0"},{page:-1},{page:0.5}])
    assert.equal(await inspect(options),undefined);
  assert.equal(lists,0);
  assert.deepEqual(calls,[]);
  const first=await inspect(), data=first.usage;
  assert.equal(first.nodeId,frame.id);
  assert.deepEqual(calls,["length",[0,body.length]]);
  assert.deepEqual([data.page,data.pages,data.count,data.faces.length],[0,2,6,5]);
  assert.deepEqual(Array.from(data.faces,x=>x.listed),[true,false,false,false,true]);
  assert.equal(data.faces[3].family,data.faces[4].family);
  assert.ok(data.faces[3].labelTruncated && data.faces[3].family.isWellFormed());
  assert.doesNotMatch(JSON.stringify(first),/private-|1:2|Last|characters|lineage/);
  const last=(await inspect({page:999})).usage;
  assert.equal(last.page,1);
  assert.equal(last.faces[0].family,"Last");
  assert.ok(last.faces[0].style.length<=48 && last.faces[0].labelTruncated);
  names=[a,c];
  const fewer=(await inspect({page:1})).usage;
  assert.deepEqual([fewer.count,fewer.page,fewer.pages],[2,0,1]);
  assert.equal(forbidden,0);
});

test("mixed fonts keep unreadable availability separate from unavailable usage and never forward native errors",async()=>{
  const {figma,layer,preview,inspect}=mixedFontContext();
  layer.hasMissingFont=undefined;
  assert.equal(preview().fonts.unknown,1);
  const fail=()=>{throw Error("private-error");}, face={family:"Name",style:"Regular"};
  layer.getRangeAllFontNames=()=>[face];
  for (const catalogue of [undefined,async()=>fail(),async()=>[{}],async()=>null]) {
    figma.listAvailableFontsAsync=catalogue;
    const result=await inspect();
    assert.equal(result.usage.faces[0].listed,null);
    assert.doesNotMatch(JSON.stringify(result),/private-/);
  }
  figma.listAvailableFontsAsync=async()=>[];
  for (const range of [fail,()=>[],()=>[face,null],()=>[face,figma.mixed],()=>[{...face,style:""}]]) {
    layer.getRangeAllFontNames=range;
    const result=await inspect();
    assert.ok(result.error==="unavailable" && !result.usage);
    assert.doesNotMatch(JSON.stringify(result),/private-|Name/);
  }
  let calls=0;
  layer.characters="";
  layer.getRangeAllFontNames=()=>{calls++;return [face];};
  assert.equal((await inspect()).error,"unavailable");
  assert.equal(calls,0);
  Object.defineProperty(layer,"characters",{get:fail});
  assert.equal((await inspect()).error,"unavailable");
});

test("mixed font requests recheck the row and view after waiting, even on an expired filter or a busy refresh",async()=>{
  const {figma,layer,frame,page,preview,inspect,context}=mixedFontContext();
  let resolve,lists=0,reads=0;
  figma.listAvailableFontsAsync=()=>new Promise(done=>{lists++;resolve=done;});
  layer.getRangeAllFontNames=()=>{reads++;return [{family:"Latest",style:"Regular"}];};
  frame.children.push({...layer,id:"other",fontName:{family:"Single",style:"Bold"}});
  preview();
  assert.equal((await inspect({index:1})).error,"stale");
  context.agentBusy=true;
  assert.equal((await inspect()).error,"busy");
  context.agentBusy=false;
  assert.equal(lists,0);
  for (const [target,key,value] of [[layer,"visible",false],[layer,"name","Changed"],[layer,"hasMissingFont",false],
      [layer,"fontName",null],[layer,"parent",page],[page,"selection",[layer]],[context,"manualBusy",true]]) {
    const original=target[key], pending=inspect();
    target[key]=value;
    resolve([]);
    assert.equal((await pending).error,key==="manualBusy"?"busy":"stale");
    target[key]=original;
  }
  const filtered=inspect();
  assert.ok(preview({fontFilter:"expired"}).error);
  resolve([]);
  assert.equal(await filtered,undefined);
  preview();
  const waiting=inspect();
  preview({fontGroups:true});
  resolve([]);
  assert.equal(await waiting,undefined);
  const detail=preview(), closing=inspect();
  figma.ui.onmessage({type:"close-fonts",requestId:detail.requestId,nodeId:frame.id});
  resolve([]);
  assert.equal(await closing,undefined);
  preview();
  const old=inspect(), finish=resolve, latest=inspect();
  finish([]);
  assert.equal(await old,undefined);
  assert.equal(reads,0);
  resolve([]);
  assert.equal((await latest).usage.faces[0].family,"Latest");
  assert.equal(reads,1);
});

test("font location follows the original same-name layer across pages and restores the first viewport",()=>{
  const {figma,frame,page,layer,messages,context}=editorContext();
  const focused=[];
  figma.viewport={zoom:2,center:{x:40,y:60},scrollAndZoomIntoView([n]){
    focused.push(n.id);this.zoom=5;this.center={x:focused.length,y:0};
  }};
  page.selection=[frame];
  frame.children=Array.from({length:21},(_,i)=>({...layer,id:"private-"+i,hasMissingFont:true}));
  const send=(type,requestId,options={})=>{
    const n=messages.length;
    figma.ui.onmessage({type,nodeId:frame.id,requestId,mode:"referenceOnly",...options});
    return messages.length>n ? messages.at(-1) : null;
  };
  const first=send("preview-export",1,{fontPage:0});
  assert.ok(!first.canRestore);
  assert.doesNotMatch(JSON.stringify(first),/private-|lineage|targets/);
  assert.equal(send("focus-slice",1,{index:0}),null);
  assert.equal(send("copy-slice-id",1,{index:0}),null);
  assert.equal(send("focus-font",1,{index:-1}).error,"stale");
  assert.equal(send("focus-font",1,{index:20}).error,"stale");
  assert.ok(send("focus-font",1,{index:3}).canRestore);
  assert.ok(send("preview-export",2,{fontPage:1}).canRestore);
  assert.equal(context.sliceView.targets.length,1);
  assert.equal(send("focus-font",1,{index:0}),null);
  assert.equal(send("close-fonts",1),null);
  // 同名项移到前面后仍只定位展开时看到的那一层。
  frame.children.reverse();
  assert.ok(send("focus-font",2,{index:0}).canRestore);
  assert.deepEqual(focused,["private-3","private-20"]);
  assert.equal(page.selection[0],frame);
  context.manualBusy=true;
  assert.equal(send("focus-font",2,{index:0}).error,"busy");
  const failed=send("preview-export",3,{fontPage:1});
  assert.ok(failed.error && failed.canRestore);
  context.manualBusy=false;
  assert.equal(send("focus-font",3,{index:0}).error,"stale");
  assert.equal(send("restore-fonts",3).canRestore,false);
  assert.deepEqual(figma.viewport.center,{x:40,y:60});
  assert.equal(figma.viewport.zoom,2);
  send("preview-export",4,{fontPage:0});
  send("focus-font",4,{index:0});
  frame.children=[];
  assert.ok(send("preview-export",5,{fontPage:0}).canRestore);
  assert.equal(send("close-fonts",5),null);
  assert.equal(context.sliceView,null);
  assert.deepEqual(figma.viewport.center,{x:40,y:60});
  assert.equal(figma.viewport.zoom,2);
});

test("font location refuses hidden, removed, renamed, moved or resolved targets and selection changes",()=>{
  const {figma,frame,page,layer,messages,context}=editorContext();
  const group={type:"FRAME",id:"group",name:"Card",children:[layer],parent:frame};
  frame.children=[group];
  layer.parent=group;
  layer.hasMissingFont=true;
  layer.fontName={family:"f".repeat(85)+"A",style:"Bold"};
  page.selection=[frame];
  let visits=0;
  figma.viewport={zoom:1,center:{x:0,y:0},scrollAndZoomIntoView([node]){assert.equal(node,layer);visits++;}};
  function send(type,nodeId=frame.id){
    figma.ui.onmessage({type,nodeId,mode:"referenceOnly",requestId:2,fontPage:0,index:0});
    return messages.at(-1);
  }
  send("preview-export");
  const changed=(object,key,value)=>{
    const old=object[key];
    object[key]=value;
    assert.equal(send("focus-font").error,"stale",key);
    object[key]=old;
  };
  changed(group,"visible",false);
  changed(layer,"visible",false);
  changed(layer,"removed",true);
  changed(layer,"name","Other");
  changed(group,"name","Other");
  changed(layer,"parent",frame);
  changed(group,"children",[{...layer,id:"other"}]);
  changed(layer,"fontName",{family:"f".repeat(85)+"B",style:"Bold"});
  changed(layer,"fontName",figma.mixed);
  changed(layer,"hasMissingFont",false);
  changed(layer,"hasMissingFont",undefined);
  assert.equal(visits,0);
  page.selection=[layer];
  assert.equal(send("focus-font").error,"selection");
  assert.equal(context.sliceView,null);
  layer.fontName=figma.mixed;
  assert.ok(send("preview-export",layer.id).fonts.rows[0].isRoot);
  assert.ok(send("focus-font",layer.id).canRestore);
  layer.hasMissingFont=undefined;
  assert.equal(send("focus-font",layer.id).error,"stale");
  assert.equal(send("preview-export",layer.id).fonts.unknown,1);
  assert.ok(send("focus-font",layer.id).canRestore);
  figma.currentPage={...page,id:"different"};
  assert.equal(send("focus-font",layer.id).error,"selection");
  assert.equal(visits,2);
});

function multiPreviewContext() {
  const state=editorContext(), {figma,frame,page,messages}=state;
  const screen=(i,props={})=>({...frame,type:"FRAME",parent:page,children:[],id:"6:"+i,name:"Screen",
    clipsContent:true,absoluteBoundingBox:{x:10,y:20,width:80,height:30},...props});
  const select=items=>{
    page.selection=items;
    figma.events.selectionchange();
    const message=messages.at(-1);
    assert.equal(message.type,"selection");
    assert.equal(message.count,items.length);
    return message.selectionVersion;
  };
  const preview=(selectionVersion,extra={})=>{
    const count=messages.length;
    figma.ui.onmessage({type:"preview-multiple",requestId:42,selectionVersion,offset:0,
      scale:2,mode:"referenceOnly",...extra});
    if (messages.length===count) return;
    const reply=messages.at(-1);
    assert.equal(reply.type,"multiple-preview");
    assert.equal(reply.selectionVersion,selectionVersion);
    return JSON.parse(JSON.stringify(reply));
  };
  const all=(version,options={})=>{
    const rows=[];
    while (rows.length<page.selection.length) {
      const response=preview(version,{...options,offset:rows.length});
      assert.ok(!response.error && response.offset===rows.length);
      assert.ok(response.rows.length>0 && response.rows.length<=20);
      rows.push(...response.rows);
    }
    return rows;
  };
  return {...state,screen,select,preview,all};
}

test("multi preflight shares single-screen estimates, preserves order and never renders or inspects metadata",()=>{
  const {figma,context,page,screen,select,all,messages}=multiPreviewContext();
  let denied=0;
  const forbid=()=>{denied++;throw Error("private-read");};
  figma.getImageByHash=figma.getNodeByIdAsync=forbid;
  const original=screen(1,{exportAsync:forbid,clone:forbid});
  const child=screen(2,{parent:original,type:"RECTANGLE",fills:[imagePaint("private-image")],
    exportAsync:forbid,clone:forbid,exportSettings:[{format:"PNG"}]});
  original.children=[child,screen(3,{parent:original,visible:false})];
  Object.defineProperty(child,"boundVariables",{get:forbid});
  const items=[original,screen(4,{type:"INSTANCE"}),screen(5,{type:"COMPONENT"})];
  const version=select(items);
  assert.equal(messages.at(-1).ok,false);
  assert.ok(!messages.some(m=>m.type==="multiple-preview"));
  const settings=[{mode:"referenceOnly"},{mode:"markedOnly"},{mode:"markedThenAuto",containerStrategy:"independent"},
    {mode:"autoOnly"},{mode:"noReference",containerStrategy:"expand",backdrop:"separate"}];
  for (const options of settings) {
    const rows=all(version,{...options,scale:1.25,recipe:{private:true},nodeId:"foreign",checkImageReferences:true});
    assert.deepEqual(rows.map(row=>row.id),items.map(item=>item.id));
    assert.deepEqual(rows.map(row=>row.name),["Screen","Screen","Screen"]);
    const opts={...options,scale:1.25};
    const expected=context.estimateExport(original,context.exportScope(original,opts),opts);
    const {nodes,layers,reference,rgbaBytes}=expected;
    assert.deepEqual(rows[0],{name:"Screen",nodeType:"FRAME",id:original.id,nodes,layers,reference,rgbaBytes});
    assert.equal(nodes,2);
    if (options.mode==="referenceOnly") assert.equal(rgbaBytes,100*38*4);
    assert.doesNotMatch(JSON.stringify(rows),/private-|fonts|imageHash|characters|recipe|documentId/);
  }
  assert.equal(page.selection,items);
  assert.equal(denied,0);
  assert.ok(!context.exportAllowed && !context.editScope && !context.sliceView);
  assert.throws(()=>context.selectedExportRoot({}),/Select/);
});

test("multi preflight skips nested, repeated, hidden and unsupported items without reading their subtrees",()=>{
  const {screen,select,all}=multiPreviewContext();
  let denied=0;
  const forbid=()=>{denied++;throw Error("private-read");};
  const outer=screen(1),group=screen(2,{type:"GROUP",parent:outer});
  const nested=screen(3,{parent:group}),hidden=screen(4,{visible:false});
  const text=screen(5,{type:"TEXT"}),container=screen(9,{type:"GROUP"}),underGroup=screen(6,{parent:container});
  container.children=[underGroup];
  const underHidden=screen(7,{parent:screen(8,{type:"SECTION",visible:false})});
  outer.children=[group];
  group.children=[nested];
  Object.defineProperty(text,"name",{get:forbid});
  for (const node of [hidden,text,underHidden]) Object.defineProperty(node,"children",{get:forbid});
  const rows=all(select([nested,outer,hidden,text,underGroup,underHidden,outer,container]));
  assert.deepEqual(rows.map(r=>r.skip),["nested",undefined,"hidden","unsupported",undefined,"hidden","duplicate","unsupported"]);
  assert.equal(rows[1].nodes,3);
  assert.deepEqual(rows[3],{nodeType:"TEXT",skip:"unsupported"});
  assert.equal(denied,0);
});

test("multi preflight isolates the 10000-node limit, missing bounds, empty images and private native errors",()=>{
  const {screen,select,all}=multiPreviewContext();
  const large=screen(1),broken=screen(2),empty=screen(3,{absoluteBoundingBox:null});
  large.children=Array.from({length:10000},()=>({type:"RECTANGLE"}));
  Object.defineProperty(broken,"children",{get(){throw Error("private-native");}});
  const good=screen(4,{name:"界".repeat(95),exportSettings:[{format:"PNG"}]});
  const rows=all(select([large,broken,empty,good]));
  assert.deepEqual(rows.map(r=>r.skip),["node-limit","unavailable","noBounds",undefined]);
  assert.equal(rows[3].rgbaBytes,80*30*16);
  assert.ok(rows[3].name.length<=80);
  assert.doesNotMatch(JSON.stringify(rows),/private-native/);
  large.children.pop();
  assert.equal(all(select([large,good]))[0].nodes,10000);
  const minimal=all(select([screen(5),good]),{mode:"noReference"});
  assert.equal(minimal[0].skip,"emptyExport");
  assert.equal(minimal[1].layers,1);
});

test("multi preflight yields between screens and rejects changed selections even with the same count",()=>{
  const {figma,page,context,screen,select,preview,all,messages}=multiPreviewContext();
  let reads=0,clock=0;
  context.Date={now:()=>clock};
  const items=Array.from({length:45},(_,i)=>screen(i));
  Object.defineProperty(items[0],"children",{get(){reads++;clock+=20;return [];}});
  const version=select(items);
  for (const offset of [null,-1,1.2,"1"]) assert.equal(preview(version,{offset}),undefined);
  for (const scale of [NaN,0,4.1,"1"]) assert.equal(preview(version,{scale}).error,"scale");
  for (const flag of ["manualBusy","agentBusy"]) {
    context[flag]=true;
    assert.equal(preview(version).error,"busy");
    context[flag]=false;
  }
  assert.equal(reads,0);
  assert.equal(preview(version).rows.length,1);
  assert.equal(preview(version,{offset:1}).rows.length,20);
  assert.equal(preview(version,{offset:41}).rows.length,4);
  assert.equal(preview(version,{offset:45}).error,"selection");
  figma.ui.onmessage({type:"set-language",language:"zh"});
  assert.equal(messages.at(-1).selectionVersion,version);
  page.selection=[...items].reverse();
  assert.equal(preview(version,{offset:1}).error,"selection");
  page.selection=items;
  figma.currentPage={...page,id:"other"};
  assert.equal(preview(version).error,"selection");
  figma.currentPage=page;
  figma.fileKey="other";
  assert.equal(preview(version).error,"selection");
  const next=select(items);
  assert.equal(preview(version).error,"selection");
  assert.deepEqual(all(next).map(r=>r.id),items.map(x=>x.id));
  page.selection=[items[0]];
  figma.events.selectionchange();
  assert.equal(preview(next).error,"selection");
});

test("multi preflight sends bounded batches through the compiled panel for 10000 screens",()=>{
  const {screen,select,figma,messages}=multiPreviewContext();
  const panel=openUi(()=>assert.fail("offline preflight")),el=panel.element;
  let reads=0,done=0,turns=0;
  const items=Array.from({length:10000},(_,i)=>{
    const node=screen(i);
    Object.defineProperty(node,"id",{get(){reads++;return "6:"+i;}});
    return node;
  });
  const deliver=()=>panel.window.onmessage({data:{pluginMessage:structuredClone(messages.at(-1))}});
  select(items);
  deliver();
  el("scale").value="1";
  el("mode").value="referenceOnly";
  el("previewExport").onclick();
  while (done<items.length) {
    const request=panel.messages.at(-1);
    assert.equal(request.type,"preview-multiple");
    assert.equal(request.offset,done);
    figma.ui.onmessage(structuredClone(request));
    const {rows}=messages.at(-1);
    assert.ok(rows.length>0 && rows.length<=20);
    done+=rows.length;
    turns++;
    deliver();
    assert.ok(el("multiList").children.length<=20);
  }
  // 宿主复用同一批节点对象时，每轮只读正在估算的 ID。
  assert.ok(reads<=items.length*5);
  assert.ok(turns>=500);
  assert.equal(el("multiOk").textContent,"10000");
  assert.equal(el("multiPage").textContent,"1 / 500");
  assert.equal(el("multiSize").textContent,"91.6 MiB");
  assert.equal(el("multiList").children.length,20);
  assert.ok(el("export").disabled);
});

test("preflight shares slice selection with export without reading styles, cloning or rendering",async()=>{
  const {context,figma,frame,page,layer,messages}=editorContext();
  page.selection=[frame];
  const png=await frame.exportAsync();
  let renders=0;
  frame.exportAsync=layer.exportAsync=async()=>{renders++;return png;};
  layer.exportSettings=[{format:"PNG"}];
  const extra={...layer,id:"extra",exportSettings:[],name:"Another label"};
  frame.children.push(extra,{id:"hidden",type:"FRAME",visible:false,children:[{...layer,id:"hidden-child"}]});
  const preview=options=>{
    const start=messages.length;
    figma.ui.onmessage({type:"preview-export",nodeId:frame.id,requestId:"local",...options});
    assert.equal(messages.length,start+1);
    const reply=messages.at(-1);
    assert.equal(reply.type,"export-preview");
    assert.equal(reply.requestId,"local");
    assert.equal(reply.nodeId,frame.id);
    assert.ok(!reply.error,reply.error);
    return reply.estimate;
  };
  for (const [mode,strategy,count] of [["markedThenAuto","auto",2],["markedOnly","auto",1],
    ["autoOnly","auto",2],["markedThenAuto","independent",2],["referenceOnly","auto",0],["noReference","auto",2]]) {
    const options={mode,containerStrategy:strategy,scale:2};
    const before=renders;
    const estimate=preview(options);
    assert.equal(estimate.nodes,3);
    assert.equal(estimate.layers,count);
    assert.equal(estimate.reference,mode!=="noReference");
    assert.equal(renders,before);
    const pkg=await context.exportRootNode(frame,options,()=>{});
    assert.equal(estimate.nodes,pkg.nodes.length);
    assert.equal(estimate.layers,pkg.design.layers.length);
    assert.equal(estimate.assets,pkg.assets.length);
    assert.equal(renders-before,estimate.assets);
  }
  // 连续刷新按最新结构计算，面板预检不读取可选元数据或外部素材。
  frame.children=[layer];
  layer.blendMode="MULTIPLY";
  let reads=0;
  figma.getNodeByIdAsync=figma.getStyleByIdAsync=layer.clone=()=>{reads++;};
  layer.fillStyleId="style";
  const before=renders;
  const fresh=preview({includeDesignSystem:true,recipe:{layers:[{nodeId:layer.id,sourceId:"other"}]}});
  assert.equal(fresh.layers,1);
  assert.equal(reads,0);
  assert.equal(renders,before);
  assert.equal(context.activeExport,null);
  assert.equal(context.exportAllowed,false);
  assert.ok(!JSON.stringify(fresh).includes(layer.characters));
});

test("a recipe can stop after the main PNG and retry with reference, replacement and state in order",async()=>{
  const {context,figma,frame,page,layer}=editorContext();
  const external=page.children[1].children[0];
  Object.assign(layer,{type:"RECTANGLE",absoluteBoundingBox:frame.absoluteBoundingBox,exportAsync:frame.exportAsync});
  delete layer.characters;
  const options={recipe:{layers:[{nodeId:layer.id,role:"button",sourceId:external.id,stateId:external.id}]}};
  let renders=0,reply,received="";
  const render=external.exportAsync;
  external.exportAsync=async()=>{renders++;return render();};
  figma.ui.onmessage({type:"allow-export",enabled:true});
  // 每张测试 PNG 恰好占一批，第二批是替换后的按钮主图。
  context.IMAGE_BATCH_BYTES=ONE_PIXEL_PNG.length;
  figma.ui.postMessage=message=>{
    if (message.type==="agent-result") reply=message;
    if (message.type!=="export-images") return;
    const {requestId,turn}=message;
    received+=message.data;
    if (requestId==="stop" && turn===2) figma.ui.onmessage({type:"cancel-export",requestId,agent:true});
    else figma.ui.onmessage({type:"accept-images",requestId,agent:true,turn,received:received.length});
  };
  const command={type:"export-screen",imageBatches:true,payload:{nodeId:frame.id,options}};
  await context.handleAgentCommand("stop",command);
  assert.equal(renders,1);
  assert.ok(reply.cancelled && !reply.result);
  received="";
  await context.handleAgentCommand("again",command);
  assert.equal(renders,3);
  assert.equal(reply.imageBytes,received.length);
  assert.equal(received,ONE_PIXEL_PNG.repeat(3));
  const pkg=reply.result.package,button=pkg.design.layers[0];
  assert.deepEqual(Array.from(pkg.assets,a=>a.path),[pkg.design.referenceImage,button.image,button.ui.stateImage]);
});

test("agent preflight counts replacement and state images, refuses foreign pages and rechecks the source",async()=>{
  const {context,figma,frame,page,layer,messages}=editorContext();
  const external=page.children[1].children[0];
  Object.assign(layer,{type:"RECTANGLE",absoluteBoundingBox:frame.absoluteBoundingBox,exportAsync:frame.exportAsync});
  delete layer.characters;
  // 替换图和控件状态来自同页的独立素材，画布溢出只计入对应的图片。
  external.absoluteRenderBounds={x:0,y:0,width:400,height:850};
  const options={scale:2,recipe:{layers:[{nodeId:layer.id,role:"button",sourceId:external.id,stateId:external.id}]}};
  const payload={fileKey:figma.fileKey,documentId:figma.fileKey,pageId:page.id,nodeId:frame.id,options};
  await context.handleAgentCommand("estimate",{type:"preflight-export",payload});
  const response=messages.at(-1);
  assert.equal(response.ok,true,response.error);
  const {estimate}=response.result;
  assert.equal(estimate.nodes,2);
  assert.equal(estimate.layers,1);
  assert.equal(estimate.states,1);
  assert.equal(estimate.assets,3);
  assert.equal(estimate.largest.width,800);
  assert.equal(estimate.rgbaBytes,16*(375*812+2*400*850));
  assert.equal(response.result.package,undefined);
  assert.equal(context.exportAllowed,false);
  const pkg=await context.exportRootNode(frame,options,()=>{});
  assert.equal(pkg.assets.length,estimate.assets);
  assert.equal(pkg.design.layers.length,estimate.layers);
  await assert.rejects(context.agentPreflightExport({...payload,pageId:"stale"}),/another page/);
  await assert.rejects(context.agentPreflightExport({...payload,documentId:"stale"}),/Document changed/);
  const other={type:"PAGE",id:"other"}, previous=external.parent;
  external.parent=other;
  await assert.rejects(context.agentPreflightExport(payload),/same page/);
  external.parent=previous;
  const lookup=figma.getNodeByIdAsync;
  // 解析状态图时，已找到的替换图被移出当前页。
  const state={...external,id:"state"};
  options.recipe.layers[0].stateId=state.id;
  figma.getNodeByIdAsync=async id=>{
    if(id===state.id){external.parent=other;return state;}
    return lookup(id);
  };
  await assert.rejects(context.agentPreflightExport(payload),/same page/);
  external.parent=previous;
  options.recipe.layers[0].stateId=external.id;
  figma.getNodeByIdAsync=async id=>{
    if(id===external.id) frame.parent=other;
    return lookup(id);
  };
  await assert.rejects(context.agentPreflightExport(payload),/another page/);
});

test("local slice ranking is opt-in, bounded and stable for equal areas without leaking source IDs",()=>{
  const {context,figma,frame,page,messages}=editorContext();
  page.selection=[frame];
  let rendered=0;
  frame.exportAsync=()=>{rendered++;};
  frame.children=Array.from({length:9999},(_,i)=>({
    id:"private-"+i,name:"Item "+i,type:"RECTANGLE",parent:frame,exportAsync:frame.exportAsync,
    absoluteBoundingBox:{x:0,y:0,width:i<9997?4:10,height:5}
  }));
  frame.children[9998].name="x".repeat(78)+"🌟".repeat(8);
  const preview=includeSlices=>{
    figma.ui.onmessage({type:"preview-export",requestId:5,nodeId:frame.id,scale:2,includeSlices});
    return messages.at(-1);
  };
  const initial=preview(false);
  assert.equal(initial.slices,undefined);
  assert.equal(context.sliceView,null);
  const data=preview(true);
  assert.deepEqual(data.estimate,initial.estimate);
  assert.equal(data.estimate.largest.kind,"reference");
  assert.equal(data.slices.length,10);
  assert.equal(data.slices[0].name,"Item 9997");
  assert.equal(data.slices[0].rgbaBytes,800);
  assert.equal(data.slices[1].name,"x".repeat(78)+"…");
  assert.equal(data.slices[2].name,"Item 0");
  assert.equal(data.slices[9].name,"Item 7");
  assert.ok(!JSON.stringify(data).includes("private-"));
  assert.equal(context.sliceView.targets.length,10);
  assert.equal(rendered,0);
});

test("only expanded rows show bounded parents inside the root and revalidate even identical paths",()=>{
  const {figma,frame,page,layer,messages}=editorContext();
  page.selection=[frame];
  frame.fills=[{type:"SOLID"}];
  layer.exportAsync=frame.exportAsync;
  // 同名同尺寸的图层交换父级时，旧列表仍须失效。
  const direct={...layer,id:"8:2"};
  frame.children=[direct];
  let parent=frame;
  for (const name of ["PrivateOuter","Card","x".repeat(34)+"🌟🌟","Body"]) {
    const group={...frame,id:"private-"+name,type:"FRAME",parent,name,children:[],fills:[]};
    parent.children.push(group);
    parent=group;
  }
  layer.parent=parent;
  parent.children=[layer];
  const focused=[];
  figma.viewport={zoom:1,center:{x:0,y:0},scrollAndZoomIntoView([node]){focused.push(node.id);}};
  const send=(type,includeSlices=true)=>{
    figma.ui.onmessage({type,nodeId:frame.id,requestId:1,includeSlices,index:2});
    return messages.at(-1);
  };
  assert.ok(!JSON.stringify(send("preview-export",false)).includes("Card"));
  const list=send("preview-export");
  assert.equal(list.slices.length,3);
  assert.equal(list.slices[0].isRoot,true);
  assert.equal(list.slices[1].isRoot,false);
  assert.equal(list.slices[1].parents.length,0);
  assert.equal(list.slices[2].moreParents,true);
  assert.deepEqual([...list.slices[2].parents],["Card","x".repeat(34)+"…","Body"]);
  assert.doesNotMatch(JSON.stringify(list),/PrivateOuter|private-|Screens|lineage|1:2/);
  send("focus-slice");
  assert.deepEqual(focused,[layer.id]);
  parent.id="new-parent";
  assert.equal(send("focus-slice").error,"stale");
  send("preview-export");
  parent.name="Other";
  assert.equal(send("focus-slice").error,"stale");
  send("preview-export");
  parent.parent.parent.parent.name="OtherOuter";
  assert.equal(send("focus-slice").error,"stale");
  assert.deepEqual(focused,[layer.id]);
  assert.deepEqual(page.selection,[frame]);
});

test("font IDs resolve a filtered page by row, without leaking locators or moving a focused view",async()=>{
  const {context,figma,frame,page,layer,messages}=editorContext();
  page.selection=[frame];
  const rows=Array.from({length:21},(_,i)=>({...layer,id:"2:"+(i+1),hasMissingFont:true}));
  const last=rows.at(-1);
  last.id="I2:21;7:3";
  frame.children=[{...layer,hasMissingFont:true,fontName:figma.mixed},...rows];
  const lookup=figma.getNodeByIdAsync;
  figma.getNodeByIdAsync=async id=>id===last.id?last:lookup(id);
  const moves=[];
  figma.viewport={zoom:2,center:{x:0,y:1},scrollAndZoomIntoView([node]){moves.push(node.id);}};
  const send=(type,requestId,options={})=>{
    const before=messages.length;
    figma.ui.onmessage({type,requestId,nodeId:frame.id,index:0,copyId:7,mode:"referenceOnly",...options});
    return before===messages.length ? null : messages.at(-1);
  };
  const list=send("preview-export",1,{fontPage:0,fontGroups:true});
  assert.equal(send("copy-font-id",1).error,"stale");
  const fontFilter=list.fonts.groups[0].token;
  send("preview-export",2,{fontPage:0,fontFilter});
  send("focus-font",2);
  const origin=context.sliceView.origin;
  const pageTwo=send("preview-export",3,{fontPage:1,fontFilter});
  assert.doesNotMatch(JSON.stringify(pageTwo),/F2U-|I2:21|7:3/);
  assert.equal(send("copy-font-id",2),null);
  assert.equal(send("copy-slice-id",3),null);
  assert.equal(send("copy-font-id",3,{index:1}).error,"stale");
  // 同名文字重排后仍核对原始节点身份，而非按新排名复制。
  frame.children.reverse();
  const reply=send("copy-font-id",3);
  assert.equal(reply.type,"font-locator");
  assert.equal(reply.copyId,7);
  assert.equal(reply.canRestore,true);
  assert.equal((await context.resolveSource(parseSource(reply.locator))).nodeId,last.id);
  assert.equal(context.sliceView.origin,origin);
  assert.deepEqual(moves,[rows[0].id]);
  assert.equal(page.selection[0],frame);
  last.fontName=figma.mixed;
  const changed=send("copy-font-id",3);
  assert.equal(changed.error,"stale");
  assert.equal(changed.locator,undefined);
  assert.ok(changed.canRestore);
  send("close-fonts",3);
  assert.equal(send("copy-font-id",3),null);
});

test("font copy rejects stale or unshareable targets without changing the document or permissions",()=>{
  for(const reason of ["identity","file","page","selection","busy","removed","renamed","hidden","resolved","unsupported"]) {
    const {figma,frame,page,layer,context,messages}=editorContext();
    page.selection=[frame];
    layer.hasMissingFont=true;
    if(reason==="identity")figma.fileKey="";
    if(reason==="unsupported")layer.id="unsupported";
    let writes=0;
    figma.root.setPluginData=()=>writes++;
    const args={requestId:4,nodeId:frame.id,mode:"referenceOnly",fontPage:0};
    figma.ui.onmessage({...args,type:"preview-export"});
    if(reason==="page")figma.currentPage={...page,id:"moved"};
    if(reason==="file")figma.fileKey="changed";
    if(reason==="selection")page.selection=[layer];
    if(reason==="busy")context.agentBusy=true;
    if(reason==="removed")layer.removed=true;
    if(reason==="renamed")frame.name="Other";
    if(reason==="hidden")layer.visible=false;
    if(reason==="resolved")layer.hasMissingFont=false;
    figma.ui.onmessage({...args,type:"copy-font-id",index:0,copyId:2});
    const reply=messages.at(-1);
    const expected={page:"selection",file:"selection",selection:"selection",identity:"identity",busy:"busy",unsupported:"unavailable"};
    assert.equal(reply.error,expected[reason] || "stale",reason);
    assert.equal(reply.locator,undefined);
    assert.equal(writes,0);
    assert.equal(context.exportAllowed,false);
    assert.equal(context.editScope,null);
  }
});

test("slice IDs resolve to the requested row without touching the viewport, selection or document",async()=>{
  const {figma,frame,layer,page,context,messages}=editorContext();
  const nested={...layer,id:"I9:1;8:2;7:3"};
  const local="f2u-"+"a".repeat(32);
  let saved="",writes=0,moves=0;
  figma.root.getPluginData=()=>saved;
  figma.root.setPluginData=()=>writes++;
  figma.viewport={zoom:0.5,center:{x:10,y:20},scrollAndZoomIntoView(){moves++;}};
  nested.exportAsync=layer.exportAsync=frame.exportAsync;
  frame.children.push(nested);
  page.selection=[frame];
  const send=(type,index=0)=>{
    figma.ui.onmessage({type,index,requestId:7,nodeId:frame.id,copyId:12,includeSlices:true});
    return messages.at(-1);
  };
  assert.doesNotMatch(JSON.stringify(send("preview-export")),/F2U-|1:2|I9:1/);
  const first=send("copy-slice-id");
  assert.equal(first.type,"slice-locator");
  assert.equal(first.copyId,12);
  assert.equal(first.canRestore,false);
  const ref=parseSource(first.locator);
  assert.equal(ref.kind,"N");
  assert.equal((await context.resolveSource(ref)).nodeId,layer.id);
  assert.equal(moves,0);
  send("focus-slice");
  const origin=context.sliceView.origin;
  const second=send("copy-slice-id",1);
  assert.equal(second.canRestore,true);
  assert.equal(parseSource(second.locator).nativeId,nested.id);
  assert.equal(context.sliceView.origin,origin);
  assert.equal(moves,1);
  send("close-slices");
  figma.fileKey="";
  send("preview-export");
  const unavailable=send("copy-slice-id");
  assert.equal(unavailable.error,"identity");
  assert.equal(unavailable.locator,undefined);
  saved=local;
  assert.equal(send("copy-slice-id").error,"selection");
  send("preview-export");
  assert.equal(send("copy-slice-id").locator,sourceId(local,"N",layer.id));
  assert.equal(writes,0);
  assert.equal(moves,1);
  assert.deepEqual(page.selection,[frame]);
  assert.equal(context.exportAllowed,false);
  assert.equal(context.editScope,null);
});

test("slice copy refuses stale and invalid rows without exposing native IDs",()=>{
  for (const reason of ["rank","hidden","renamed","regroup","removed","busy","selection","file","unsupported","fraction","outside"]) {
    const {figma,frame,layer,page,context,messages}=editorContext();
    page.selection=[frame];
    layer.exportAsync=frame.exportAsync;
    if (reason==="unsupported") layer.id="native-only";
    const group={...frame,name:"Card",id:"3:2",parent:frame,children:[layer]};
    layer.parent=group;
    frame.children=[group,{...layer,id:"1:9",parent:frame}];
    const request={requestId:5,nodeId:frame.id};
    figma.ui.onmessage({...request,type:"preview-export",includeSlices:true});
    assert.equal(messages.at(-1).slices.length,2);
    if (reason==="rank") frame.children.reverse();
    if (reason==="hidden") group.visible=false;
    if (reason==="renamed") group.name="Updated";
    if (reason==="regroup") group.id="3:7";
    if (reason==="removed") layer.removed=true;
    if (reason==="busy") context.manualBusy=true;
    if (reason==="selection") page.selection=[layer];
    if (reason==="file") figma.fileKey="other";
    const index=reason==="fraction" ? 0.1 : reason==="outside" ? 2 : 0;
    figma.ui.onmessage({...request,type:"copy-slice-id",index,copyId:3});
    const reply=messages.at(-1);
    assert.equal(reply.type,"slice-locator",reason);
    assert.ok(reply.error,reason);
    assert.equal(reply.locator,undefined,reason);
    assert.doesNotMatch(JSON.stringify(reply),/F2U-|1:2|native-only/);
  }
});

test("agent image checks are opt-in, match the local report and cannot expose the panel or image contents",async()=>{
  const {figma,frame,page,layer,context,inspect}=imageCheckContext();
  const payload={documentId:figma.fileKey,pageId:page.id,nodeId:frame.id};
  const preview=async options=>(await context.agentPreflightExport({...payload,options:{mode:"referenceOnly",...options}})).estimate;
  const ok=imagePaint("private-good"), lost=imagePaint("private-lost"), failed=imagePaint("private-fail");
  const queries=[];
  let forbidden=0,segments=0;
  const deny=()=>{forbidden++;throw Error("private-contents");};
  figma.getImageByHash=hash=>{
    queries.push(hash);
    if (hash===failed.imageHash) throw Error("private-lookup-error");
    return hash===ok.imageHash ? {getBytesAsync:deny,getSizeAsync:deny} : null;
  };
  frame.clone=frame.exportAsync=figma.loadFontAsync=deny;
  frame.clipsContent=true;
  frame.fills=[ok,ok,{...lost,visible:false}];
  frame.strokes=[lost];
  layer.fills=figma.mixed;
  layer.strokes=[ok,failed];
  layer.getStyledTextSegments=fields=>{
    segments++;
    if (fields.join()!=="fills") return deny();
    return [{fills:[lost,imagePaint(null)],get characters(){return deny();}},{fills:[failed]}];
  };
  Object.defineProperty(layer,"characters",{get:deny});
  frame.children.push({type:"RECTANGLE",name:"Secret",id:"private-other",parent:frame,
    get fills(){throw Error("private-paints");},strokes:[{type:"SOLID"}]},
    {type:"FRAME",visible:false,get fills(){return deny();},get children(){return deny();}});
  assert.equal((await preview({})).imageReferences,undefined);
  assert.equal((await preview({checkImageReferences:false})).imageReferences,undefined);
  for (const checkImageReferences of [0,1,null,"true",{},[]])
    await assert.rejects(preview({checkImageReferences}),/checkImageReferences/);
  assert.deepEqual(queries,[]);
  assert.equal(segments,0);
  const local=inspect({filter:"unresolved"}).images;
  const view=context.sliceView,target=view.targets[0];
  queries.length=0;
  Object.defineProperty(layer,"name",{get:deny});
  const data=await preview({checkImageReferences:true});
  assert.deepEqual({...data.imageReferences},{nodes:3,fills:5,strokes:3,unique:3,
    unassigned:1,unresolved:2,unreadable:3,affected:3});
  for (const [key,value] of Object.entries(data.imageReferences)) assert.equal(value,local[key]);
  assert.deepEqual(queries,[ok.imageHash,lost.imageHash,failed.imageHash]);
  assert.equal(segments,2);
  assert.doesNotMatch(JSON.stringify(data),/private-|Secret|imageHash|characters|nodeId|token|rows|evidence/);
  assert.equal(context.sliceView,view);
  assert.equal(context.sliceView.targets[0],target);
  assert.equal(page.selection[0],frame);
  assert.equal(forbidden,0);
  assert.ok(!context.exportAllowed && !context.editScope);
});

test("agent image checks respect the requested page and hidden ancestors without changing selection or tied font order",async()=>{
  const {figma,context,frame,page,layer}=editorContext();
  const other={type:"PAGE",id:"other",selection:[layer]};
  figma.currentPage=other;
  frame.clipsContent=true;
  let reads=0;
  const deny=()=>{throw Error("private name");};
  const parent={type:"GROUP",id:"group",parent:page,children:[frame],get name(){return deny();}};
  frame.parent=parent;
  const make=(id,family)=>({id,parent:frame,type:"TEXT",get name(){return deny();},hasMissingFont:true,
    fontName:{family,style:"Normal"},get fills(){reads++;return [imagePaint(null)];}});
  const group={id:"sub",type:"FRAME",parent:frame,children:[make("second","B"),make("third","C")]};
  for(const child of group.children)child.parent=group;
  frame.children=[make("first","A"),group,make("last","D")];
  const payload={nodeId:frame.id,documentId:figma.fileKey,pageId:page.id};
  const preview=async options=>(await context.agentPreflightExport({...payload,options:{mode:"referenceOnly",...options}})).estimate;
  const fonts=await preview({fontGroupLimit:4});
  assert.equal(reads,0);
  const both=await preview({checkImageReferences:true,fontGroupLimit:4,sliceLimit:2});
  assert.deepEqual(both.fonts,fonts.fonts);
  assert.deepEqual(Array.from(both.fonts.groups,g=>g.family),["A","B","C","D"]);
  assert.equal(both.topSlices.length,0);
  assert.equal(both.imageReferences.nodes,6);
  assert.equal(both.imageReferences.affected,4);
  assert.equal(reads,4);
  const empty={nodes:0,fills:0,strokes:0,unique:0,unassigned:0,unresolved:0,unreadable:0,affected:0};
  parent.visible=false;
  assert.deepEqual({...(await preview({checkImageReferences:true})).imageReferences},empty);
  parent.visible=true;
  frame.visible=false;
  assert.deepEqual({...(await preview({checkImageReferences:true})).imageReferences},empty);
  frame.visible=true;
  for (const change of [{pageId:other.id},{documentId:"wrong"}])
    await assert.rejects(context.agentPreflightExport({...payload,...change,options:{checkImageReferences:true}}),/another page|Document changed/);
  assert.equal(reads,4);
  assert.equal(figma.currentPage,other);
  assert.equal(other.selection[0],layer);
});

test("agent image checks collect only the target after asynchronous recipe lookups",async()=>{
  const {figma,context,frame,page,layer}=editorContext();
  const external=page.children[1].children[0],lookup=figma.getNodeByIdAsync;
  const target={...layer,type:"RECTANGLE",id:"target",absoluteBoundingBox:frame.absoluteBoundingBox,
    exportAsync:frame.exportAsync,fills:[{type:"SOLID"}]};
  const reads=[];
  figma.getImageByHash=hash=>{reads.push(hash);return {};};
  external.fills=[imagePaint("private-outside")];
  layer.fills=[imagePaint("private-before")];
  frame.children=[target,layer];
  const options={checkImageReferences:true,sliceLimit:2,recipe:{layers:[
    {nodeId:target.id,role:"button",sourceId:external.id,stateId:external.id}]}};
  const preview=()=>context.agentPreflightExport({nodeId:frame.id,pageId:page.id,options});
  let replace=true;
  figma.getNodeByIdAsync=async id=>{
    if (id===external.id && replace) {
      replace=false;
      layer.parent=external;
      external.children.push(layer);
      frame.children[1]={...target,id:"other",fills:[imagePaint("private-new")]};
    }
    return lookup(id);
  };
  const result=(await preview()).estimate;
  assert.deepEqual(reads,["private-new"]);
  assert.equal(result.imageReferences.fills,1);
  assert.equal(result.topSlices.length,2);
  assert.ok(result.topSlices.every(row=>row.imageNodeId===external.id));
  figma.getNodeByIdAsync=async id=>{
    if(id===external.id && frame.children.length>1)frame.children.pop();
    return lookup(id);
  };
  await assert.rejects(preview(),/node count changed/);
  assert.deepEqual(reads,["private-new"]);
});

test("agent image checks count repeated references on 10000 nodes and reject larger scopes before paint reads",async()=>{
  const {context,frame,figma}=editorContext();
  frame.clipsContent=true;
  let reads=0,queries=0,names=0;
  frame.children=Array.from({length:10000},(_,i)=>({id:"private-"+i,parent:frame,type:"RECTANGLE",
    get name(){names++;return "private";},get fills(){reads++;return [imagePaint("same"),imagePaint("same")];}}));
  figma.getImageByHash=()=>{queries++;return null;};
  const preview=()=>context.agentPreflightExport({nodeId:frame.id,options:{mode:"referenceOnly",checkImageReferences:true}});
  await assert.rejects(preview(),/10000/);
  assert.deepEqual([reads,queries,names],[0,0,0]);
  frame.children.pop();
  const data=(await preview()).estimate.imageReferences;
  assert.deepEqual({...data},{nodes:10000,fills:19998,strokes:0,unique:1,
    unassigned:0,unresolved:19998,unreadable:0,affected:9999});
  assert.deepEqual([reads,queries,names],[9999,1,0]);
});

test("agent font checks are opt-in, independent of the selection and omit private layer data",async()=>{
  const {context,figma,frame,page,layer,messages}=editorContext();
  const payload={documentId:figma.fileKey,pageId:page.id,nodeId:frame.id};
  const preview=async options=>(await context.agentPreflightExport({...payload,options:{mode:"referenceOnly",...options}})).estimate;
  layer.hasMissingFont=true;
  figma.ui.onmessage({type:"preview-export",nodeId:layer.id,mode:"referenceOnly",fontPage:0,fontGroups:true,requestId:1});
  const view=context.sliceView, choice=view.fontChoices[0];
  assert.equal(messages.at(-1).fonts.groups[0].count,1);
  let forbidden=0, reads=0;
  const deny=()=>{forbidden++;throw new Error("private access");};
  frame.exportAsync=frame.clone=figma.loadFontAsync=figma.listAvailableFontsAsync=deny;
  frame.clipsContent=true;
  const make=(face,flag=true)=>({id:"private-node",type:"TEXT",parent:frame,
    get characters(){return deny();},get name(){return deny();},getStyledTextSegments:deny,
    get hasMissingFont(){reads++;return flag;},fontName:face});
  const a={family:"First font",style:"Bold"}, b={family:"First font",style:"Regular"};
  const noName=make(null);
  Object.defineProperty(noName,"fontName",{get(){throw Error("private name");}});
  frame.children=[make(a),make(b),make(b),make(a),make(figma.mixed),make(figma.mixed,false),noName,
    make({family:"Maybe",style:"Bold"},null),make(a,false),
    {type:"FRAME",visible:false,get children(){return deny();}}];
  const regular=await preview({});
  assert.equal(regular.fonts,undefined);
  for(const fontGroupLimit of [true,null,-1,1.5,21,"1",Infinity])
    await assert.rejects(preview({fontGroupLimit}),/fontGroupLimit/);
  assert.equal(reads,0);
  const stats=await preview({fontGroupLimit:0});
  assert.deepEqual(JSON.parse(JSON.stringify(stats.fonts)),{
    total:9,missing:6,unknown:1,mixed:2,mixedMissing:1,unnamedMissing:1,faceCount:2,groupsTruncated:true,groups:[]
  });
  assert.equal(reads,9);
  assert.doesNotMatch(JSON.stringify(stats),/First font|Maybe|private/);
  const top=await preview({fontGroupLimit:1,sliceLimit:10});
  assert.equal(top.fonts.groups.length,1);
  assert.equal(top.fonts.groupsTruncated,true);
  assert.equal(top.fonts.groups[0].style,"Bold");
  assert.equal(top.topSlices.length,0);
  const full=await preview({fontGroupLimit:20});
  assert.deepEqual(JSON.parse(JSON.stringify(full.fonts.groups)),
    [a,b].map(face=>({...face,count:2,labelTruncated:false})));
  assert.equal(full.fonts.groupsTruncated,false);
  assert.doesNotMatch(JSON.stringify(full),/Maybe|private|token|nodeId|lineage|parents|characters/);
  frame.visible=false;
  assert.equal((await preview({fontGroupLimit:5})).fonts.total,0);
  assert.equal(reads,27);
  assert.equal(forbidden,0);
  assert.equal(context.sliceView,view);
  assert.equal(view.fontChoices[0],choice);
  assert.equal(page.selection[0],layer);
  assert.equal(context.exportAllowed,false);
});

test("agent font checks stay inside the visible target after asynchronous recipe lookups",async()=>{
  const {context,figma,frame,page,layer}=editorContext();
  const external=page.children[1].children[0], lookup=figma.getNodeByIdAsync;
  const target={...layer,type:"RECTANGLE",id:"target",absoluteBoundingBox:frame.absoluteBoundingBox,
    exportAsync:frame.exportAsync,fills:[{type:"SOLID"}]};
  let outsideReads=0;
  const text={...layer,id:"outside",get hasMissingFont(){outsideReads++;return true;}};
  external.children=[text];
  frame.children=[target,layer];
  layer.hasMissingFont=true;
  const options={fontGroupLimit:3,sliceLimit:1,recipe:{layers:[{nodeId:target.id,role:"button",sourceId:external.id}]}};
  const preview=()=>context.agentPreflightExport({nodeId:frame.id,documentId:figma.fileKey,pageId:page.id,options});
  const first=await preview();
  assert.equal(first.estimate.fonts.total,1);
  assert.equal(first.estimate.fonts.missing,1);
  assert.equal(first.estimate.topSlices[0].imageNodeId,external.id);
  // 查询替换素材时移动文字层并补上同数量的节点，不能沿用移动前的文字引用。
  figma.getNodeByIdAsync=async id=>{
    if(id===external.id){
      layer.parent=external;
      external.children.push(layer);
      frame.children[1]={...target,id:"other"};
    }
    return lookup(id);
  };
  assert.equal((await preview()).estimate.fonts.total,0);
  figma.getNodeByIdAsync=async id=>{
    if(id===external.id)frame.children.pop();
    return lookup(id);
  };
  await assert.rejects(preview(),/node count changed/);
  assert.equal(outsideReads,0);
});

test("agent font checks bound 9999 missing faces and distinguish clipped labels from omitted groups",async()=>{
  const {context,frame}=editorContext();
  frame.clipsContent=true;
  let reads=0;
  frame.children=Array.from({length:9999},(_,i)=>({type:"TEXT",id:"private-"+i,
    get hasMissingFont(){reads++;return true;},
    fontName:{family:"a".repeat(50)+"🌱"+i+"b".repeat(40),style:"s".repeat(50)+"🌱"+"x".repeat(11)}
  }));
  const preview=()=>context.agentPreflightExport({nodeId:frame.id,options:{mode:"referenceOnly",fontGroupLimit:20}});
  const {estimate:{fonts}}=await preview();
  assert.equal(fonts.faceCount,9999);
  assert.equal(fonts.groups.length,20);
  assert.equal(fonts.groupsTruncated,true);
  assert.ok(fonts.groups.every(g=>g.labelTruncated && g.family.isWellFormed() && g.style.isWellFormed()));
  assert.equal(fonts.groups[0].family,fonts.groups[1].family);
  assert.ok(JSON.stringify(fonts).length<4400);
  assert.equal(reads,9999);
  frame.children.push({type:"TEXT"});
  await assert.rejects(preview(),/10000|10,000/);
  assert.equal(reads,9999);
});

test("agent slice ranking keeps the open panel view independent and never sends names",async()=>{
  const {context,figma,frame,page,layer}=editorContext();
  page.selection=[frame];
  layer.exportAsync=frame.exportAsync;
  frame.children=Array.from({length:35},(_,i)=>({...layer,id:"row"+i,name:"Private "+i,
    absoluteBoundingBox:{x:0,y:0,width:100+i,height:10}}));
  figma.ui.onmessage({type:"preview-export",nodeId:frame.id,includeSlices:true,requestId:1});
  const view=context.sliceView;
  const ranked=sliceLimit=>context.agentPreflightExport({nodeId:frame.id,options:{scale:2,sliceLimit}});
  for (const limit of [true,-1,1.5,11,"5"]) await assert.rejects(ranked(limit),/sliceLimit/);
  const {estimate}=await ranked(10);
  assert.equal(estimate.layers,35);
  assert.equal(estimate.topSlices.length,10);
  assert.equal(estimate.topSlices[0].nodeId,"row34");
  assert.equal(estimate.topSlices[9].nodeId,"row25");
  assert.ok(!JSON.stringify(estimate).includes("Private"));
  assert.equal(context.sliceView,view);
  assert.equal(view.targets[0].details.width,134);
  assert.equal(estimate.topSlices[0].width,268);
});

test("locate keeps the export root and restores the first viewport after refresh, busy errors or back",()=>{
  const {context,figma,frame,page,layer,messages}=editorContext();
  page.selection=[frame];
  layer.exportAsync=frame.exportAsync;
  frame.children.push({...layer,id:"other",name:"smaller",absoluteBoundingBox:{x:0,y:0,width:20,height:5}});
  const focused=[], center={x:-100,y:30};
  figma.viewport={zoom:0.4,center,scrollAndZoomIntoView(nodes){
    focused.push(nodes[0]);this.zoom=2;this.center={x:4,y:0};
  }};
  const send=(type,index,requestId=1)=>{
    figma.ui.onmessage({type,nodeId:frame.id,requestId,index,includeSlices:true});
    return messages.at(-1);
  };
  send("preview-export");
  assert.equal(send("focus-slice",20).error,"stale");
  assert.equal(send("focus-slice",0).canRestore,true);
  assert.equal(send("focus-slice",1).canRestore,true);
  assert.deepEqual(focused,[layer,frame.children[1]]);
  assert.deepEqual(page.selection,[frame]);
  context.agentBusy=true;
  assert.equal(send("focus-slice",0).error,"busy");
  assert.equal(send("preview-export",undefined,2).canRestore,true);
  context.agentBusy=false;
  send("focus-slice",1,1);
  assert.equal(focused.length,2);
  assert.equal(send("restore-slices",undefined,2).canRestore,false);
  assert.deepEqual(figma.viewport.center,center);
  assert.equal(figma.viewport.zoom,0.4);
  send("preview-export",undefined,3);
  send("focus-slice",0,3);
  send("preview-export",undefined,4);
  send("close-slices",undefined,4);
  assert.deepEqual(figma.viewport.center,center);
  assert.equal(figma.viewport.zoom,0.4);
  assert.equal(context.sliceView,null);
  assert.equal(context.exportAllowed,false);
});

test("locate refuses stale shortcuts, deleted targets, page changes and arbitrary node IDs",()=>{
  for (const reason of ["id","selection","page","file","hidden","deleted","size","renamed","order"]) {
    const {figma,frame,layer,page,messages}=editorContext();
    page.selection=[frame];
    layer.exportAsync=frame.exportAsync;
    const other={...layer,id:"next"};
    frame.children.push(other);
    let moves=0;
    figma.viewport={zoom:1,center:{x:0,y:0},scrollAndZoomIntoView(){moves++;}};
    const request={nodeId:frame.id,requestId:1};
    figma.ui.onmessage({...request,type:"preview-export",includeSlices:true});
    if (reason==="id") request.nodeId=other.id;
    if (reason==="selection") page.selection=[layer];
    if (reason==="page") figma.currentPage={...page,id:"elsewhere"};
    if (reason==="file") figma.fileKey="other";
    if (reason==="hidden") layer.visible=false;
    if (reason==="deleted") frame.children.shift();
    if (reason==="size") layer.absoluteBoundingBox={...layer.absoluteBoundingBox,width:110};
    if (reason==="renamed") layer.name="Different";
    if (reason==="order") frame.children.reverse();
    figma.ui.onmessage({...request,type:"focus-slice",index:0});
    assert.equal(moves,0,reason);
    if (reason!=="id") assert.ok(messages.at(-1).error,reason);
  }
});

test("preflight measures overflow, hidden slice paths, scale and per-image rounding",()=>{
  const {context,frame,layer}=editorContext();
  frame.absoluteBoundingBox={x:0,y:0,width:100,height:80};
  frame.clipsContent=false;
  frame.fills=[{type:"SOLID"}];
  layer.absoluteRenderBounds={x:-10,y:5,width:40.1,height:20.25};
  layer.exportAsync=frame.exportAsync;
  const plan=options=>context.estimateExport(frame,context.exportScope(frame,options),options,null);
  const result=plan({scale:2});
  assert.equal(result.assets,3);
  assert.equal(result.largest.kind,"reference");
  assert.equal(result.largest.width,220);
  assert.equal(result.largest.height,160);
  assert.equal(result.rgbaBytes,4*(220*160+200*160+81*41));
  assert.equal(result.referenceRgbaBytes,4*220*160);
  const slices=plan({scale:2,mode:"noReference"});
  assert.equal(slices.referenceRgbaBytes,0);
  assert.equal(slices.rgbaBytes,result.rgbaBytes-result.referenceRgbaBytes);
  assert.equal(result.reduced.scale,1);
  assert.equal(result.reduced.rgbaBytes,plan({scale:1}).rgbaBytes);
  assert.equal(plan({scale:0.01}).reduced,null);
  frame.clipsContent=true;
  assert.equal(plan({mode:"referenceOnly"}).rgbaBytes,4*100*80);
  frame.fills=[];
  frame.children=[];
  assert.throws(()=>plan({mode:"noReference"}),/No exportable/);
  assert.throws(()=>plan({mode:"markedOnly",containerStrategy:"independent"}),/Independent/);
});

test("preflight rejects stale or busy selection and stops at the node limit before slicing",t=>{
  const {figma,context,page,frame,messages}=editorContext();
  const inspect=()=>{figma.ui.onmessage({type:"preview-export",requestId:42,nodeId:frame.id});return messages.at(-1);};
  assert.match(inspect().error,/Select/);
  page.selection=[frame];
  context.agentBusy=true;
  assert.match(inspect().error,/busy/);
  context.agentBusy=false;
  let reads=0;
  const item={type:"RECTANGLE",exportAsync:frame.exportAsync,absoluteBoundingBox:frame.absoluteBoundingBox};
  frame.children=Array.from({length:10000},(_,i)=>({...item,id:"layer"+i}));
  Object.defineProperty(frame.children[0],"absoluteRenderBounds",{get(){reads++;return null;}});
  assert.match(inspect().error,/10000/);
  assert.equal(reads,0);
  // 隐藏分支不再展开，避免实际代价取决于不可见层的大小。
  frame.children[0]={id:"hidden",visible:false,get children(){throw Error("hidden branch visited");}};
  const start=performance.now();
  const reply=inspect();
  assert.ok(!reply.error,reply.error);
  assert.equal(reply.estimate.nodes,10000);
  assert.equal(reply.estimate.layers,9999);
  assert.equal(reply.estimate.assets,10000);
  assert.ok(JSON.stringify(reply).length<512);
  t.diagnostic("10000 visible nodes, no rendering: "+Math.round(performance.now()-start)+" ms");
});

test("shared child paths read each parent once and refresh after reordering",()=>{
  const {context}=editorContext();
  let reads=0;
  const children=Array.from({length:2000},(_,i)=>({id:"n"+i}));
  const root={get children(){reads++;return children.slice();}};
  const paths=children.map((_,i)=>[i]);
  assert.equal(Object.keys(context.collectHiddenNodeIds(root,paths)).length,2000);
  assert.equal(reads,1);
  children.reverse();
  assert.ok(context.collectHiddenNodeIds(root,[[0]]).n1999);
  assert.equal(reads,2);
});

test("manual export checks 10000 visible nodes before rendering PNGs",async t=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0],render=root.exportAsync;
  let renders=0;
  root.exportAsync=async()=>{renders++;return render();};
  root.children=Array.from({length:10000},(_,i)=>({id:"2:"+i,type:"RECTANGLE",name:"Item"}));
  figma.currentPage.selection=[root];
  const run=()=>context.exportSelectedNode({mode:"referenceOnly"});
  await assert.rejects(run(),/10000/);
  assert.equal(renders,0);
  root.children[0].visible=false;
  const start=performance.now();
  const pkg=await run();
  assert.equal(pkg.nodes.length,10000);
  assert.equal(renders,1);
  t.diagnostic("10000 visible nodes, one mock PNG: "+Buffer.byteLength(JSON.stringify(pkg))+
    " bytes in "+Math.round(performance.now()-start)+" ms");
});

test("prototype actions respect query boundaries, preserve order and never fetch destinations",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0], child=root.children[0];
  const lookup=figma.getNodeByIdAsync;
  figma.getNodeByIdAsync=async id=>{assert.equal(id,root.id);return lookup(id);};
  const navigate=(destinationId,navigation="NAVIGATE")=>({type:"NODE",destinationId,navigation,transition:null});
  root.reactions=[{trigger:{type:"ON_CLICK"},action:{type:"BACK"},actions:[
    navigate(child.id,"SCROLL_TO"),{type:"URL",url:"https://private.invalid/"},
    {type:"SET_VARIABLE",variableId:"v",variableValue:{value:"private"}},
    {type:"CONDITIONAL",conditionalBlocks:[
      {condition:{value:"private"},actions:[{...navigate("external","OVERLAY"),overlayRelativePosition:{x:0,y:-3},
        transition:{type:"MOVE_IN",duration:0.15,direction:"BOTTOM",matchLayers:false,easing:{type:"LINEAR"}}}]},
      {actions:[navigate(null)]}]}
  ]}];
  child.reactions=[{trigger:{type:"AFTER_TIMEOUT",timeout:120},action:{type:"CLOSE"}},
    {trigger:null,actions:[{type:"UPDATE_MEDIA_RUNTIME",mediaAction:"PLAY"}]}];
  const opt={includePrototype:true};
  const read=options=>context.agentGetScreenDetails({nodeId:root.id,...options});
  assert.equal((await read({})).prototype,undefined);
  const partial=await read({...opt,depth:0});
  assert.equal(partial.prototype.reactions.length,1);
  assert.equal(partial.prototype.reactions[0].actions[0].targetScope,"outside");
  const pkg=await context.exportRootNode(root,{...opt,mode:"referenceOnly"},()=>{});
  const output=JSON.stringify(pkg.prototype);
  assert.equal(output,JSON.stringify((await read(opt)).prototype));
  assert.ok(!output.includes("private"));
  const [first,second,third]=JSON.parse(output).reactions;
  assert.deepEqual(first.actions.map(a=>a.type),["NODE","URL","SET_VARIABLE","CONDITIONAL"]);
  assert.equal(first.actions[0].targetScope,"inside");
  assert.equal(first.actions[1].typeOnly,true);
  const branches=first.actions[3].branches;
  assert.ok(branches[0].hasCondition && !branches[1].hasCondition);
  assert.equal(branches[0].actions[0].targetScope,"outside");
  assert.equal(branches[0].actions[0].transition.direction,"BOTTOM");
  assert.equal(branches[0].actions[0].overlayRelativePosition.y,-3);
  assert.equal(branches[1].actions[0].targetScope,"missing");
  assert.equal(second.trigger.timeout,120);
  assert.equal(second.actions[0].type,"CLOSE");
  assert.equal(third.actions[0].targetScope,"self");
});

test("prototype nesting and action count fail explicitly instead of emitting partial graphs",()=>{
  const {context}=createPluginContext();
  const read=actions=>context.readPrototype([{id:"1",reactions:[{actions}]}]);
  let actions=[{type:"BACK"}];
  for(let i=0;i<8;i++) actions=[{type:"CONDITIONAL",conditionalBlocks:[{actions}]}];
  assert.equal(read(actions).reactions.length,1);
  assert.throws(()=>read([{type:"CONDITIONAL",conditionalBlocks:[{actions}]}]),/nesting/);
  assert.throws(()=>read(Array(20001).fill({type:"BACK"})),/Too many/);
});

test("nested layouts retain sizing, wrap, negative space, zero and unconstrained dimensions",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0], child=root.children[0];
  Object.assign(root,{layoutMode:"HORIZONTAL",layoutWrap:"WRAP",itemSpacing:-4,
    paddingLeft:0,paddingTop:12,primaryAxisSizingMode:"FIXED",counterAxisSizingMode:"AUTO",
    primaryAxisAlignItems:"SPACE_BETWEEN",counterAxisAlignItems:"BASELINE",counterAxisAlignContent:"AUTO",
    counterAxisSpacing:null,strokesIncludedInLayout:false,itemReverseZIndex:true});
  const row={type:"FRAME",name:"row",id:"1:8",children:[child],parent:root,
    layoutMode:"VERTICAL",itemSpacing:0,layoutGrow:1,layoutAlign:"STRETCH",layoutPositioning:"AUTO",
    layoutSizingHorizontal:"FILL",layoutSizingVertical:"HUG",minWidth:0,maxWidth:null};
  root.children=[row];
  Object.assign(child,{parent:row,layoutSizingHorizontal:"FIXED",layoutPositioning:"ABSOLUTE",
    constraints:{horizontal:"MAX",vertical:"CENTER"}});
  Object.defineProperty(child,"layoutGrow",{get(){throw new Error("absolute children do not grow");}});
  const details=await context.agentGetScreenDetails({nodeId:root.id});
  const pkg=await context.exportRootNode(root,{mode:"referenceOnly"},()=>{});
  const layouts=nodes=>JSON.parse(JSON.stringify(nodes.map(({layout,layoutItem,constraints})=>({layout,layoutItem,constraints}))));
  assert.deepEqual(layouts(pkg.nodes),layouts(details.nodes));
  const [a,b,c]=layouts(pkg.nodes);
  assert.equal(details.nodes[0].itemSpacing,-4);
  assert.equal(a.layout.gap,-4);
  assert.equal(a.layout.left,0);
  assert.equal(a.layout.layoutWrap,"WRAP");
  assert.equal(a.layout.itemReverseZIndex,true);
  assert.equal(a.layout.counterAxisSpacing,null);
  assert.equal(a.layout.strokesIncludedInLayout,false);
  assert.equal(b.layout.mode,"VERTICAL");
  assert.equal(b.layout.gap,0);
  assert.deepEqual(b.layoutItem,{layoutSizingHorizontal:"FILL",layoutSizingVertical:"HUG",
    minWidth:0,maxWidth:null,layoutPositioning:"AUTO",layoutGrow:1,layoutAlign:"STRETCH"});
  assert.deepEqual(c.layoutItem,{layoutSizingHorizontal:"FIXED",layoutPositioning:"ABSOLUTE"});
  assert.deepEqual(c.constraints,child.constraints);
  // 单独查询子树也保留根项在其原始父容器中的定位。
  const leaf=await context.agentGetScreenDetails({nodeId:child.id});
  assert.equal(leaf.nodes[0].layoutItem.layoutPositioning,"ABSOLUTE");
});

test("grid tracks and spanning items stay independent of absolute overlays",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0], child=root.children[0];
  Object.assign(root,{layoutMode:"GRID",gridRowCount:1,gridColumnCount:3,gridRowGap:0,gridColumnGap:6,
    gridRowSizes:[{type:"HUG"}],gridColumnSizes:[{type:"FIXED",value:30},{type:"FLEX",value:2},{type:"FLEX"}],
    gridItemsPositioning:"MANUAL",gridAutoTracks:"NONE"});
  Object.assign(child,{parent:root,layoutPositioning:"AUTO",gridRowAnchorIndex:0,gridColumnAnchorIndex:1,
    gridRowSpan:1,gridColumnSpan:2,gridChildHorizontalAlign:"CENTER",gridChildVerticalAlign:"MAX"});
  const overlay={id:"1:9",name:"Overlay",type:"RECTANGLE",parent:root,layoutPositioning:"ABSOLUTE",
    get gridRowAnchorIndex(){throw new Error("not placed");}};
  root.children.push(overlay);
  const pkg=await context.exportRootNode(root,{mode:"referenceOnly"},()=>{});
  const details=await context.agentGetScreenDetails({nodeId:root.id});
  for (const {nodes} of [pkg,details]) {
    assert.deepEqual(nodes[0].layout.gridColumnSizes,root.gridColumnSizes);
    assert.equal(nodes[0].layout.gridItemsPositioning,"MANUAL");
    assert.equal(nodes[1].layoutItem.gridRowAnchorIndex,0);
    assert.equal(nodes[1].layoutItem.gridColumnSpan,2);
    assert.equal(nodes[1].layoutItem.gridChildVerticalAlign,"MAX");
    assert.equal(nodes[2].layoutItem.gridRowAnchorIndex,undefined);
  }
});

test("scoped styles share definitions, preserve aliases and resolve each consumer separately", async () => {
  const {context,figma} = createPluginContext();
  const frame=figma.root.children[0].children[0], label=frame.children[0];
  const alias=id=>({type:"VARIABLE_ALIAS",id});
  const queried=[];
  const white={r:1,g:1,b:1,a:1}, black={r:0,g:0,b:0,a:1};
  frame.fillStyleId=label.fillStyleId="surface";
  frame.strokeStyleId="surface";
  frame.resolvedVariableModes={theme:"day",unrelated:"private"};
  label.resolvedVariableModes={theme:"night"};
  label.textStyleId="title";
  label.boundVariables={fontSize:[alias("size")],componentProperties:{Active:alias("enabled")},characters:alias("copy")};
  frame.children.push({id:"hidden",type:"TEXT",visible:false,textStyleId:"private"});
  const styles={
    surface:{type:"PAINT",name:"Surface",paints:[{type:"SOLID",color:black}],boundVariables:{paints:[alias("fg")]}},
    title:{type:"TEXT",name:"Title",fontSize:18,fontName:label.fontName}
  };
  figma.getStyleByIdAsync=async id=>{queried.push(id);return {id,...styles[id]};};
  const variables={
    fg:["COLOR",alias("base"),white],base:["COLOR",black,white],size:["FLOAT",16,0],
    enabled:["BOOLEAN",true,false],copy:["STRING","OK",""]
  };
  figma.variables={
    async getVariableByIdAsync(id) {
      queried.push(id);
      const [resolvedType,day,night]=variables[id];
      return {id,name:id,resolvedType,variableCollectionId:"theme",valuesByMode:{day,night},
        resolveForConsumer:n=>({value:n===label?night:id==="fg"?black:day})};
    },
    async getVariableCollectionByIdAsync(id) {
      queried.push(id);
      return {id,name:"Theme",defaultModeId:"day",modes:[{modeId:"day",name:"Day"},{modeId:"night",name:"Night"}]};
    }
  };
  const details=options=>context.agentGetScreenDetails({nodeId:frame.id,...options});
  const run=options=>context.exportRootNode(frame,{mode:"referenceOnly",...options},()=>{});
  assert.equal((await run()).designSystem,undefined);
  assert.equal((await details()).designSystem,undefined);
  assert.deepEqual(queried,[]);
  const opt={includeDesignSystem:true};
  const short=await details({...opt,maxNodes:1});
  assert.ok(short.truncated);
  assert.equal(short.designSystem.usages.length,1);
  assert.deepEqual(queried,["surface","fg","theme","base"]);
  queried.length=0;
  const pkg=await run(opt), ds=JSON.parse(JSON.stringify(pkg.designSystem));
  assert.deepEqual(queried.sort(),["surface","title","fg","base","size","enabled","copy","theme"].sort());
  assert.deepEqual(JSON.parse(JSON.stringify((await details(opt)).designSystem)),ds);
  assert.deepEqual(ds.variables[0].valuesByMode.day,alias("base"));
  assert.equal(ds.styles[1].fontName.family,"Inter");
  assert.deepEqual(ds.usages[0].bindings[0].value,black);
  assert.equal(ds.usages[0].styles.length,2);
  assert.equal(ds.usages[0].bindings.length,1);
  assert.equal(ds.usages[1].bindings.find(b=>b.id==="fg").modeId,"night");
  assert.deepEqual(Object.fromEntries(ds.usages[1].bindings.map(b=>[b.id,b.value])),{fg:white,copy:"",enabled:false,size:0});
  assert.ok(!JSON.stringify(ds).includes("private"));
});

test("styled ranges retain run bindings, private links stay hidden and shared styles resolve once",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0], label=root.children[0];
  const color={r:0.3,g:0.2,b:1}, alias=id=>({id,type:"VARIABLE_ALIAS"});
  const read=[], resolved=[];
  Object.assign(label,{characters:"A🌟B",textStyleId:figma.mixed,fillStyleId:figma.mixed,
    resolvedVariableModes:{theme:"day"},getStyledTextSegments(fields,start,end){
      read.push("segments");
      assert.ok(fields.includes("boundVariables"));
      assert.deepEqual([start,end],[0,4]);
      const common={fontName:this.fontName,fontSize:12,letterSpacing:{value:-1,unit:"PIXELS"},
        textStyleId:"title",boundVariables:{fontSize:alias("size")}};
      return [{...common,start:0,end:1,characters:"A",fillStyleId:"ink",fills:[
        {type:"SOLID",color,opacity:0,boundVariables:{color:alias("fg")}}]},
        {...common,start:1,end:3,characters:"🌟",textDecoration:"UNDERLINE",hyperlink:{type:"URL",value:"private"}},
        {start:3,end:4,textStyleId:"restricted",fills:[{type:"IMAGE",imageHash:"private"}]}];
    }});
  figma.getStyleByIdAsync=async id=>{
    read.push(id);
    if (id==="restricted") throw Error("private");
    return {id,name:"same",remote:true,type:id==="ink"?"PAINT":"TEXT",
      boundVariables:id==="title"?{fontSize:alias("size")}:{}};
  };
  figma.variables={
    getVariableByIdAsync:async id=>({id,name:id,resolvedType:id==="fg"?"COLOR":"FLOAT",
      variableCollectionId:"theme",valuesByMode:{day:id==="fg"?color:12},
      resolveForConsumer(node){assert.equal(node,label);resolved.push(id);return {value:this.valuesByMode.day};}}),
    getVariableCollectionByIdAsync:async id=>({id,name:"Theme",defaultModeId:"day",modes:[{modeId:"day",name:"Day"}]})
  };
  const inspect=opt=>context.agentGetScreenDetails({nodeId:root.id,...opt});
  const options={includeDesignSystem:true,mode:"referenceOnly"};
  await inspect({});
  await inspect({...options,maxNodes:1});
  assert.deepEqual(read,[]);
  const pkg=await context.exportRootNode(root,options,()=>{});
  const ds=JSON.parse(JSON.stringify(pkg.designSystem)), usage=ds.usages[0];
  assert.equal(pkg.nodes[1].text.hasMixedStyles,true);
  assert.deepEqual(read,["segments","title","ink","restricted"]);
  assert.deepEqual(resolved.sort(),["fg","size"]);
  assert.equal(ds.styles[2].unresolved,true);
  assert.equal(usage.textRuns[0].fills[0].opacity,0);
  assert.equal(usage.textRuns[1].hasLink,true);
  assert.equal(usage.textRuns[1].textDecoration,"UNDERLINE");
  assert.deepEqual(usage.bindings.map(b=>[b.runIndex,b.value]),[[0,12],[0,color],[1,12],[undefined,12]]);
  assert.ok(!JSON.stringify(ds).includes("private"));
  assert.deepEqual(JSON.parse(JSON.stringify((await inspect(options)).designSystem)),ds);
});

test("text preview and ranges stop before a split surrogate, failing APIs never invent a run",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0], label=root.children[0];
  label.characters="a".repeat(249)+"🌟tail";
  label.getStyledTextSegments=(_,start,end)=>[{start,end}];
  const opts={includeDesignSystem:true,mode:"referenceOnly"};
  const query=await context.agentGetScreenDetails({nodeId:root.id,...opts});
  const usage=query.designSystem.usages[0];
  assert.equal(query.nodes[1].text,"a".repeat(249));
  assert.equal(usage.textRuns[0].end,249);
  assert.equal(usage.textRunsTruncated,true);
  const run=async()=>(await context.exportRootNode(root,opts,()=>{})).designSystem.usages[0];
  const full=await run();
  assert.equal(full.textRuns[0].end,label.characters.length);
  assert.equal(full.textRunsTruncated,undefined);
  for (const invalid of [null,()=>{throw Error("offline");},()=>[{start:2,end:5}]]) {
    label.getStyledTextSegments=invalid;
    const missed=await run();
    assert.ok(missed.textRunsUnavailable && !missed.textRuns);
  }
  label.characters="x".repeat(20001);
  label.getStyledTextSegments=()=>Array.from(label.characters,(_,i)=>({start:i,end:i+1}));
  await assert.rejects(run(),/20000 maximum/);
});

test("mixed, missing, inaccessible and circular resources remain explicit and bounded", async()=>{
  const {context,figma}=createPluginContext();
  const frame=figma.root.children[0].children[0];
  const alias=id=>({type:"VARIABLE_ALIAS",id});
  frame.fillStyleId=figma.mixed;
  frame.effectStyleId="gone";
  frame.boundVariables={opacity:alias("self"),width:alias("missing")};
  let reads=0;
  figma.getStyleByIdAsync=async()=>{throw new Error("private");};
  figma.variables={
    getVariableByIdAsync:async id=>{
      reads++;
      return id==="missing"?null:{id,name:"Loop",variableCollectionId:"library",resolvedType:"FLOAT",
        valuesByMode:{normal:alias(id)},resolveForConsumer(){throw new Error("unresolved");}};
    },
    getVariableCollectionByIdAsync:async()=>null
  };
  const run=()=>context.exportRootNode(frame,{mode:"referenceOnly",includeDesignSystem:true},()=>{});
  const ds=(await run()).designSystem;
  assert.equal(reads,2);
  assert.ok(ds.collections[0].unresolved && ds.styles[0].unresolved && ds.variables[1].unresolved);
  assert.ok(ds.usages[0].styles[0].mixed && ds.usages[0].bindings.every(b=>b.unresolved));
  assert.ok(!JSON.stringify(ds).includes("private"));
  frame.boundVariables={fills:Array.from({length:513},(_,i)=>alias("id"+i))};
  await assert.rejects(run(),/512 maximum/);
});

test("source IDs survive rename, isolate copies, and locate live nested nodes without a scan", async () => {
  const {context,figma} = createPluginContext();
  const page = figma.root.children[0], frame = page.children[0], label = frame.children[0];
  page.type = "PAGE";
  frame.parent = page;
  label.parent = frame;
  figma.loadAllPagesAsync = () => assert.fail("full scan");
  const key = figma.fileKey;
  const id = context.agentListPages().pages[0].sourceId;
  assert.equal(id,sourceId(key,"P",page.id));
  assert.notEqual(id,sourceId(key,"P","0:2"));
  assert.notEqual(id,sourceId("copy","P",page.id));
  page.name = "Renamed";
  const clients = [{connected:true,clientId:"a",fileKey:key},{connected:true,clientId:"b",fileKey:"other"}];
  const bridge = {
    getStatus:()=>({figmaClients:clients}),requirePlugin:clientId=>({id:clientId,fileKey:key}),
    sendPluginCommand:(_,command)=>context.resolveSource(command.payload),
  };
  const lookup = value => locate(bridge,parseSource(value));
  assert.equal((await lookup(id.toLowerCase())).pageName,"Renamed");
  assert.equal((await lookup(sourceId(key,"F"))).clientId,"a");
  for (const n of [frame,label]) {
    const found = await lookup(context.sourceId(key,"N",n.id));
    assert.equal(found.pageId,page.id);
    assert.equal(found.canExportScreen,n === frame);
  }
  assert.equal(parseSource(context.sourceId(key,"N","I1:2;3:4;5:6")).nativeId,"I1:2;3:4;5:6");
  assert.throws(()=>parseSource(id.replace("0A1","0A2")),/Invalid/);
  assert.throws(()=>parseSource("https://example.com/"),/Invalid/);
  await assert.rejects(lookup(sourceId(key,"P","0:2")),/expired/);
  await assert.rejects(lookup(sourceId(key,"N","0:99")),/expired/);
  clients[1].fileKey=key;
  await assert.rejects(lookup(id),/Duplicate/);
  clients.length=0;
  await assert.rejects(lookup(id),/offline/);

});

test("local file identity needs explicit enable, survives reload and allows rotating a copy", () => {
  let stored;
  function open() {
    const {context,figma} = createPluginContext();
    delete figma.fileKey;
    figma.root.getPluginData = () => stored;
    figma.root.setPluginData = (_,value) => {stored=value;};
    return context;
  }
  const first = open();
  assert.equal(first.agentListPages().fileId,"");
  first.enableIdentity("figma-local-file");
  const old = first.agentListPages();
  assert.equal(open().agentListPages().fileId, old.fileId);
  assert.equal(resolveDocument({},stored).identity,"plugin");
  assert.equal(resolveDocument({},"figma-local-file","session-demo").documentId,"session-demo");
  open().enableIdentity(stored);
  assert.notEqual(stored,old.fileKey);
  assert.throws(()=>open().enableIdentity(old.fileKey));
});

test("plugin restores pairing in a new UI without exposing it in file metadata", async () => {
  const { figma, messages } = createPluginContext();
  const storage = new Map();
  figma.clientStorage = {
    setAsync: async (key, value) => storage.set(key, value),
    getAsync: async (key) => storage.get(key),
  };
  figma.ui.onmessage({ type: "save-pairing", port: 45814, token: "local-test" });
  figma.ui.onmessage({ type: "refresh-selection" });
  assert.equal(JSON.stringify(messages).includes("local-test"), false);
  figma.ui.onmessage({ type: "load-pairing" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(messages.find(m=>m.type==="pairing-loaded").saved.token, "local-test");
  assert.equal(JSON.stringify(messages.filter(m=>m.type!=="pairing-loaded")).includes("local-test"),false);
});

test("plugin scans pages, sections, text digest, and fonts", async () => {
  const { context } = createPluginContext();
  const result = await context.agentListScreens({
    includeTextDigest: true,
    maxScreens: 100,
  });

  assert.equal(result.fileKey, "file-key");
  assert.equal(result.fileName, "Test Design");
  assert.equal(result.totalScreens, 2);

  const screens = result.pages[0].screens;
  const home = screens.find((screen) => screen.nodeId === "1:1");
  assert.equal(home.name, "Home");
  // VM 上下文里的数组原型与宿主不同，转成普通数组再比较。
  assert.deepEqual(Array.from(home.textDigest), ["Home"]);
  assert.deepEqual(Array.from(home.fontFamilies), ["Inter"]);
  assert.equal(home.bounds.width, 375);

  const settings = screens.find((screen) => screen.nodeId === "1:3");
  assert.equal(settings.sectionId, "2:1");
  assert.equal(settings.sectionName, "Flow");
  assert.deepEqual(Array.from(settings.textDigest), ["Settings"]);
});

test("plugin renders a node through exportAsync", async () => {
  const { context } = createPluginContext();
  const result = await context.agentRenderScreens({
    nodeIds: ["1:1"],
    scale: 0.25,
  });

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].nodeId, "1:1");
  assert.equal(result.items[0].width, 1);
  assert.equal(result.items[0].height, 1);
  assert.equal(result.items[0].pngBase64, ONE_PIXEL_PNG);
});

test("page index is lazy and a filtered scan only loads the chosen page", async () => {
  const { context, figma } = createPluginContext();
  const loaded = [];
  figma.loadAllPagesAsync = async () => assert.fail("unexpected full scan");
  figma.root.children[0].loadAsync = async () => loaded.push("0:1");
  figma.root.children.push({ id: "0:2", name: "Other", loadAsync: async () => loaded.push("0:2"), children: [] });
  const index = context.agentListPages();
  assert.deepEqual(Array.from(index.pages, (item) => item.pageId), ["0:1", "0:2"]);
  assert.equal(loaded.length, 0);
  const result = await context.agentListScreens({ pageId: "0:1" });
  assert.deepEqual(loaded, ["0:1"]);
  assert.equal(result.totalScreens, 2);
  await assert.rejects(context.agentListScreens({ pageId: "missing" }), /page/i);
});

test("cursor paginates across pages, including more than 500 screens without omissions", async () => {
  const { context, figma } = createPluginContext();
  const first = figma.root.children[0];
  first.children = Array.from({ length: 501 }, (_, i) => ({ id: "4:" + i, type: "FRAME" }));
  figma.root.children.push({ id: "0:2", name: "Last", children: [{ id: "5:0", type: "FRAME" }] });
  const seen = new Set();
  let cursor;
  for (const count of [200, 200, 102]) {
    const result = await context.agentListScreens({ cursor });
    assert.equal(result.totalScreens, count);
    for (const page of result.pages) {
      for (const screen of page.screens) seen.add(screen.nodeId);
    }
    cursor = result.nextCursor;
    assert.equal(result.hasMore, !!cursor);
    assert.equal(result.complete, !cursor);
  }
  assert.equal(seen.size, 502);
  assert.ok(seen.has("5:0"));
  assert.equal(cursor, null);
  await assert.rejects(context.agentListScreens({ cursor: "deleted" }), /cursor/i);
});

test("nested sections and groups stop at screens and ignore hidden descendants", async () => {
  const { context, figma } = createPluginContext();
  const page = figma.root.children[0];
  const home = page.children[0];
  const hidden = { type: "GROUP", visible: false, children: [
    { type: "TEXT", characters: "Draft", fontName: { family: "HiddenFont" } },
  ] };
  home.children.push(hidden, { type: "FRAME", id: "button", name: "button" });
  page.children = [{ type: "SECTION", name: "Shop", id: "s1", children: [
    { type: "SECTION", name: "Final", id: "s2", children: [
      { type: "GROUP", name: "Flow", id: "g1", children: [home] },
    ] },
  ] }];
  const result = await context.agentListScreens({});
  assert.equal(result.totalScreens, 1);
  const screen = result.pages[0].screens[0];
  assert.equal(screen.sectionId, "s2");
  assert.deepEqual(Array.from(screen.ancestorPath), ["Shop", "Final", "Flow"]);
  assert.deepEqual(Array.from(screen.textDigest), ["Home"]);
  assert.deepEqual(Array.from(screen.fontFamilies), ["Inter"]);
  const details = await context.agentGetScreenDetails({ nodeId: home.id, maxNodes: 2, depth: 3 });
  assert.equal(details.truncated, true);
  assert.deepEqual(Array.from(details.nodes, (n) => n.nodeId), [home.id, "1:2"]);
  assert.equal(details.nodes[1].parentId, home.id);
});

test("a failed page is reported separately from empty pages", async () => {
  const { context, figma } = createPluginContext();
  figma.root.children.push({ id: "0:2", name: "Other", loadAsync: async () => { throw new Error("offline"); } });
  const result = await context.agentListScreens({});
  assert.equal(result.complete, false);
  assert.equal(result.hasMore, false);
  assert.equal(result.pageErrors[0].pageId, "0:2");
  assert.equal(result.pages.length, 1);
  assert.equal(result.totalScreens, 2);
});

test("auto slicing retains masks, blurred groups and icon shadows while text stays editable", async () => {
  const { context, figma } = createPluginContext();
  const root = figma.root.children[0].children[0];
  const rect = (id, type = "RECTANGLE") => ({ id, type, absoluteBoundingBox: root.absoluteBoundingBox });
  root.children = [
    { ...rect("group", "GROUP"), children: [{ ...rect("a"), isMask: true }, rect("b")] },
    { ...rect("blur", "GROUP"), effects: [{ type: "LAYER_BLUR" }], children: [rect("c")] },
    { ...rect("icon", "FRAME"), effects: [{ type: "DROP_SHADOW" }], children: [
      { ...rect("inner", "FRAME"), children: [rect("d", "VECTOR")] },
    ] },
    { ...rect("label", "FRAME"), effects: [{ type: "DROP_SHADOW" }], children: [rect("text", "TEXT")] },
  ];
  assert.deepEqual(Array.from(context.collectImportableNodes(root, "markedThenAuto", "auto"), x => x.id),
    ["group", "blur", "icon", "label", "text"]);
  const details = await context.agentGetScreenDetails({ nodeId: root.id });
  assert.equal(details.nodes.find(n => n.nodeId === "a").isMask, true);
  assert.equal(details.nodes.find(n => n.nodeId === "blur").effectTypes[0], "LAYER_BLUR");
  assert.equal(context.inferFontWeight("700W"), 700);
  assert.equal(context.inferFontWeight("65 Medium"), 500);
});

test("static background is opt-in, preserves foreground and removes its temporary clone", async () => {
  const { context, figma } = createPluginContext();
  const root = figma.root.children[0].children[0];
  const rect = id => ({ id, type: "RECTANGLE", opacity: 1, absoluteBoundingBox: root.absoluteBoundingBox, exportAsync: root.exportAsync });
  root.clipsContent = true;
  root.children = [rect("base"), rect("overlay"), { ...rect("label"), type: "TEXT", characters: "A" }];
  let removed = 0;
  figma.currentPage.appendChild = () => {};
  root.clone = () => {
    const children = root.children.map(n => ({ ...n }));
    return { children, remove() { removed++; }, async exportAsync() {
      assert.deepEqual(children.map(n => n.opacity), [1, 1, 0]);
      return root.exportAsync();
    } };
  };
  const run = bakeBackgroundThrough => context.exportRootNode(root, { bakeBackgroundThrough }, () => {});
  const preflight=await context.agentPreflightExport({nodeId:root.id,options:{bakeBackgroundThrough:"overlay"}});
  assert.equal(preflight.estimate.layers,2);
  assert.equal(preflight.estimate.assets,3);
  assert.equal(removed,0);
  assert.equal((await run()).design.layers.length, 3);
  const baked = await run("overlay");
  assert.equal(removed, 1);
  assert.equal(baked.design.bakedBackgroundThrough, "overlay");
  assert.deepEqual(Array.from(baked.design.layers, l => l.nodeId), [root.id, "label"]);
  assert.equal(root.children[2].opacity, 1);
  await assert.rejects(run("missing"), /direct child/);
  await assert.rejects(run("label"), /rectangles/);
  root.children[0].type = "VECTOR";
  root.opacity = .5;
  const originalClone = root.clone;
  let clone;
  root.clone = () => (clone = originalClone());
  const vector = await run("overlay");
  assert.equal(vector.applyRootOpacity,true);
  assert.equal(clone.opacity,1);
  assert.equal(root.opacity,.5);
  root.opacity = 0;
  assert.equal((await run()).applyRootOpacity, true);
  const zero = await run("overlay");
  assert.equal(zero.nodes[0].opacity, 0);
  assert.equal(zero.applyRootOpacity, true);
  assert.equal(clone.opacity, 1);
  root.children[0].reactions = [{}];
  await assert.rejects(run("overlay"),/rectangles/);
  root.children[0].reactions = [];
  root.children[0].isMask = true;
  await assert.rejects(run("overlay"), /rectangles/);
});

test("plan checks return only current screen identities without exporting", async () => {
  const { context, messages } = createPluginContext();
  await context.handleAgentCommand("check", { type: "check-screens", payload: { nodeIds: ["1:1", "1:2", "missing"] } });
  const reply = messages.find((message) => message.requestId === "check");
  assert.equal(reply.ok, true);
  assert.equal(reply.result.screens.length, 1);
  assert.equal(reply.result.screens[0].name, "Home");
});

test("noReference keeps slices, referenceOnly keeps the full PNG and an empty export fails", async () => {
  const { context, figma } = createPluginContext();
  const root = figma.root.children[0].children[0];
  root.children = [];
  root.fills = [{ type: "SOLID" }];
  const run = (mode) => context.exportRootNode(root, { mode }, () => {});
  const slices = await run("noReference");
  assert.equal(slices.design.referenceImage, "");
  assert.equal(slices.design.layers.length, 1);
  assert.deepEqual(Array.from(slices.assets, (item) => item.path), ["layers/1_1.png"]);
  const reference = await run("referenceOnly");
  assert.equal(reference.design.layers.length, 0);
  assert.equal(reference.assets[0].path, "reference.png");
  assert.equal((await run("markedThenAuto")).assets.length, 2);
  root.fills = [];
  await assert.rejects(run("noReference"), /no .*layer/i);
});

test("component sets list visible variants across pages without expanding screen internals", async () => {
  const {context, figma} = createPluginContext();
  const page = figma.root.children[0], [home, section] = page.children;
  const set = {type:"COMPONENT_SET", id:"3:0", name:"Buttons"};
  const variant = (id, state, visible) => ({...home, id, type:"COMPONENT", parent:set, visible,
    variantProperties:{State:state}, children:[home]});
  set.children = [variant("3:1","Default",true),variant("3:2","Hidden",false),variant("3:3","Hover",true)];
  section.children = [set];
  page.children = [section];
  const scan = args => context.agentListScreens({pageId:page.id,...args});
  const first = await scan({maxScreens:1});
  const a = first.pages[0].screens[0];
  assert.equal(a.nodeId,"3:1");
  assert.equal(a.sectionId,section.id);
  assert.deepEqual(Array.from(a.ancestorPath),[section.name,set.name]);
  assert.equal(a.componentSet.nodeId,set.id);
  assert.equal(a.componentSet.properties.State,"Default");
  assert.ok(first.nextCursor);
  const last = await scan({cursor:first.nextCursor,maxScreens:1});
  assert.equal(last.pages[0].screens[0].nodeId,"3:3");
  assert.equal(last.complete,true);
  assert.equal((await scan({includeHidden:true})).totalScreens,3);
  set.visible = false;
  assert.equal((await scan({})).totalScreens,0);
});

test("component sets preserve unique fields, current states and only in-scope direct overrides",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0], text=root.children[0];
  let reads=0,definitions=0;
  const set={id:"set",type:"COMPONENT_SET",name:"Card",remote:true,key:"library",
    get componentPropertyDefinitions(){
      definitions++;
      return {State:{type:"VARIANT",defaultValue:"Off",variantOptions:["Off","On"]},
        "Label#1:1":{type:"TEXT",defaultValue:"Default"},"Label#1:2":{type:"TEXT",defaultValue:""},
        "Show#2:1":{type:"BOOLEAN",defaultValue:true}};
    }};
  const main={id:"button",name:"Card",type:"COMPONENT",parent:set,
    get componentPropertyDefinitions(){throw new Error("use set");}};
  const child={id:"nested",parent:root,type:"INSTANCE",name:"Card",getMainComponentAsync:async()=>main,
    componentProperties:{State:{type:"VARIANT",value:"Off"}},overrides:[],exposedInstances:[]};
  Object.assign(root,{type:"INSTANCE",getMainComponentAsync:async()=>{reads++;return main;},
    componentProperties:{State:{type:"VARIANT",value:"On"},"Label#1:1":{type:"TEXT",value:"A".repeat(300)},
      "Label#1:2":{type:"TEXT",value:""},"Show#2:1":{type:"BOOLEAN",value:false}},
    overrides:[{id:text.id,overriddenFields:["characters"]},{id:"excluded",overriddenFields:["fills"]}],
    exposedInstances:[child]});
  text.componentPropertyReferences={characters:"Label#1:1"};
  root.children.push(child,{id:"excluded",type:"RECTANGLE",visible:false});
  const details=options=>context.agentGetScreenDetails({nodeId:root.id,...options});
  assert.equal((await details()).components,undefined);
  assert.equal(definitions,0);
  const opt={includeComponents:true}, shallow=await details({...opt,depth:0});
  assert.equal(shallow.components.usages[0].omittedOverrides,2);
  assert.equal(shallow.components.usages[0].exposedIds.length,0);
  assert.equal(shallow.components.references.length,0);
  const full=(await details(opt)).components;
  assert.equal(full.usages[0].properties[0].value.length,250);
  assert.ok(full.usages[0].properties[0].truncated);
  reads=definitions=0;
  const pkg=await context.exportRootNode(root,{mode:"referenceOnly",...opt},()=>{});
  assert.equal(reads,1);
  assert.equal(definitions,1);
  const data=JSON.parse(JSON.stringify(pkg.components)), usage=data.usages[0];
  assert.equal(data.definitions.length,1);
  assert.equal(data.definitions[0].properties.length,4);
  assert.equal(data.usages[1].definitionId,"set");
  assert.equal(usage.properties[0].value.length,300);
  assert.equal(usage.properties[1].value,"");
  assert.equal(usage.properties[2].value,false);
  assert.equal(usage.properties[3].value,"On");
  assert.deepEqual(usage.exposedIds,["nested"]);
  assert.deepEqual(usage.overrides,[{nodeId:text.id,fields:["characters"]}]);
  assert.equal(usage.omittedOverrides,1);
  assert.equal(data.references[0].name,"Label#1:1");
  assert.ok(!JSON.stringify(data).includes("excluded"));
});

test("unavailable sources retain instance values without borrowing a same-name component",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0];
  const make=id=>({id,name:"Same",type:"COMPONENT",parent:root,componentPropertyDefinitions:{}});
  const instance={id:"i",name:"Same",type:"INSTANCE",parent:root,
    getMainComponentAsync:async()=>{throw new Error("private");},
    componentProperties:{"Icon#2:3":{type:"INSTANCE_SWAP",value:"swap-id",preferredValues:[{type:"COMPONENT",key:"k"}]}},
    get overrides(){throw new Error("private");},exposedInstances:[]};
  root.children=[make("a"),make("b"),instance];
  const pkg=await context.exportRootNode(root,{mode:"referenceOnly",includeComponents:true},()=>{});
  assert.deepEqual(Array.from(pkg.components.definitions,d=>d.id),["a","b"]);
  const usage=pkg.components.usages[2];
  assert.ok(usage.unresolved && usage.overridesUnavailable);
  assert.equal(usage.definitionId,undefined);
  assert.equal(usage.properties[0].value,"swap-id");
  assert.equal(usage.properties[0].preferredValues[0].key,"k");
  assert.ok(!JSON.stringify(usage).includes("private"));
});

test("component origin follows the main component and preserves variant axes", async () => {
  const { context, figma } = createPluginContext();
  const root = figma.root.children[0].children[0];
  const set = { id:"set", key:"library", name:"Controls", type:"COMPONENT_SET" };
  root.type = "INSTANCE";
  root.children[0].exportAsync = root.exportAsync;
  root.getMainComponentAsync = async () => ({ id:"primary", name:"Primary", key:"button", parent:set });
  root.variantProperties = { State:"Disabled", Size:"Small" };
  const details = await context.agentGetScreenDetails({nodeId:root.id});
  const origin = details.nodes[0].origin;
  assert.equal(origin.setKey,"library");
  assert.equal(origin.componentKey,"button");
  assert.equal(origin.properties[0].value,"Small");
  const pkg = await context.exportRootNode(root,{},()=>{});
  assert.equal(pkg.design.origin.componentId,"primary");
  root.getMainComponentAsync = async () => { throw new Error("offline"); };
  assert.equal((await context.componentOrigin(root)).unresolved,true);
});

// 真实执行插件消息分发，覆盖预览、原值变化和字体等待期间的授权撤回。
function editorContext() {
  const {figma,context,messages}=createPluginContext();
  const page=figma.root.children[0];
  const frame=page.children[0], layer=frame.children[0];
  layer.getStyledTextSegments=function(){return [{start:0,end:this.characters.length}];};
  layer.parent=frame;
  figma.currentPage=page;
  page.selection=[layer];
  const grant=()=>figma.ui.onmessage({type:"allow-edit",enabled:true});
  const payload={documentId:figma.fileKey,pageId:page.id,nodeId:layer.id,field:"name",value:"Updated"};
  async function send(type,params={}) {
    await context.handleAgentCommand("edit",{type,payload:{...params}});
    return messages.filter(m=>m.type==="agent-result").at(-1);
  }
  return {figma,context,page,frame,layer,grant,send,payload,messages};
}

test("compact analysis reads only visible layers, enforces page and returns no partial tree on either limit",async()=>{
  const {context,frame,page,layer}=editorContext();
  const args={nodeId:frame.id,pageId:page.id,analysisOnly:true};
  await assert.rejects(context.agentGetScreenDetails({...args,pageId:"other"}),/requested page/);
  frame.children=Array.from({length:10000},(_,i)=>({...layer,id:"t"+i,visible:i!==1}));
  const full=await context.agentGetScreenDetails(args);
  assert.equal(full.nodes.length,10000);
  assert.equal(full.truncated,false);
  assert.equal(full.nodes[2].nodeId,"t2");
  assert.equal(full.nodes[1].origin,undefined);
  frame.children[1].visible=true;
  const tooMany=await context.agentGetScreenDetails(args);
  assert.equal(tooMany.coverage.reason,"node-limit");
  assert.equal(tooMany.nodes.length,0);
  let current=frame;
  for (let i=0;i<129;i++) {
    current.children=[{...layer,id:"deep"+i,parent:current}];
    current=current.children[0];
  }
  const deep=await context.agentGetScreenDetails(args);
  assert.equal(deep.coverage.reason,"depth-limit");
  assert.equal(deep.coverage.deepest,128);
  assert.equal(deep.nodes.length,0);
  const old=await context.agentGetScreenDetails({nodeId:frame.id,depth:10,maxNodes:500});
  assert.equal(old.nodes.length,11);
  assert.ok(old.truncated);
});

test("replacement PNG uses the source's full painted extent relative to the target layout",async()=>{
  const {context,figma,page,frame}=editorContext();
  const target={id:"88:1",type:"GROUP",parent:frame,name:"Icon",children:[],
    absoluteBoundingBox:{x:238,y:62,width:60,height:60},
    absoluteRenderBounds:{x:232,y:60,width:72,height:72}};
  const png=PNG.sync.write(new PNG({width:72,height:72}));
  const source={id:"88:2",type:"FRAME",name:"Icon source",parent:page,children:[],
    absoluteBoundingBox:{x:-1000,y:51,width:60,height:60},
    absoluteRenderBounds:{x:-1006,y:49,width:72,height:72},exportAsync:async()=>png};
  target.exportAsync=()=>assert.fail("must render the approved source");
  frame.children=[target];
  page.children.push(source);
  figma.getNodeByIdAsync=async id=>id===source.id?source:null;
  const pkg=await context.exportRootNode(frame,{recipe:{layers:[{nodeId:target.id,sourceId:source.id,role:"image"}]}},()=>{});
  const layer=pkg.design.layers[0];
  assert.deepEqual({...layer.layoutBounds},target.absoluteBoundingBox);
  assert.deepEqual({...layer.exportBounds},target.absoluteRenderBounds);
  assert.equal(layer.exportBoundsExact,true);
  assert.equal(layer.textureWidth,72);
  const scaled=context.replacementExportBounds(source,target,{width:144,height:144},2);
  assert.deepEqual({...scaled.bounds},target.absoluteRenderBounds);
  const estimate=context.replacementExportBounds(source,target,{width:80,height:72},1);
  assert.equal(estimate.exact,false);
  assert.equal(estimate.bounds.x,228);
});

function creationContext() {
  const ctx=editorContext(), {figma,frame,page}=ctx;
  const fixture=installCreationFixture(figma,page,frame);
  const input={documentId:figma.fileKey,pageId:page.id,nodeId:frame.id,layers:sampleCard()};
  const review=(planId,approved=true)=>figma.ui.onmessage({type:"review-create",planId,approved});
  return {...ctx,...fixture,input,review};
}

test("creation requires local approval and produces editable native children exactly once",async()=>{
  const {send,input,created,fonts,frame,layer,page,messages,review}=creationContext();
  const {result:plan}=await send("preview-create",input);
  assert.equal(plan.childCount,1);
  assert.equal(messages.find(m=>m.type==="create-review").plan.planId,plan.planId);
  assert.deepEqual(Array.from(plan.layers,n=>[n.x,n.y]),[[10,20],[12,12],[12,44],[8,8],[36,8]]);
  const {planId}=plan;
  input.layers[0].name="Changed after preview";
  assert.equal((await send("preview-create",input)).ok,false);
  assert.equal((await send("review-create",{planId,approved:true})).ok,false);
  review("stale");
  assert.equal((await send("apply-create",{planId})).ok,false);
  assert.equal(created.length+fonts.length,0);
  review(planId);
  const {access}=(await send("selection")).result;
  assert.ok(access.creationApproved && !access.exportAllowed && !access.editNodeId && !access.batchApproved);
  const result=await send("apply-create",{planId,layers:[]});
  assert.ok(result.ok,result.error);
  assert.equal(result.result.rootId,created[0].id);
  assert.equal(result.result.layers.length,5);
  assert.equal(fonts.length,1);
  assert.deepEqual(frame.children,[layer,created[0]]);
  assert.equal(created[0].name,"Card");
  assert.equal(created[4].parent,created[2]);
  assert.equal(created[4].characters,"Open");
  assert.equal(created[3].fills[0].color.g,0.8);
  assert.deepEqual(page.selection,[frame]);
  assert.equal(page.children.length,2);
  assert.equal((await send("selection")).result.access.creationApproved,false);
  assert.equal((await send("apply-create",{planId})).ok,false);
  assert.equal(created.length,5);
});

test("creation rejects protected targets, invalid trees, layout overflow and concurrent grants",async()=>{
  for (const change of [
    c=>c.input.documentId="other",c=>c.input.pageId="other",c=>c.input.nodeId="other",c=>c.grant(),
    c=>c.frame.locked=true,c=>c.frame.visible=false,c=>c.frame.layoutMode="VERTICAL",
    c=>c.frame.parent={type:"INSTANCE",parent:c.page},c=>c.page.selection.push(c.layer),
    c=>c.input.layers.length=0,c=>c.input.layers.push(...Array(20).fill(c.input.layers[1])),
    c=>c.input.layers[0].x=150,c=>c.input.layers[0].type="RECTANGLE",
    c=>c.input.layers[1].parent=2,c=>c.input.layers[2].parent=1,c=>c.input.layers[1].width=240,
    c=>c.input.layers[1].x=0,c=>c.input.layers[1].text="\u202e",c=>c.input.layers[1].fontStyle="",
    c=>c.input.layers[2].gap=200,c=>c.input.layers[3].fill="#FFF",c=>c.input.layers[3].nodeId=c.layer.id,
    c=>c.input.layers[4].radius=2,c=>c.input.layers[0].padding=1.5
  ]) {
    const c=creationContext();
    change(c);
    assert.equal((await c.send("preview-create",c.input)).ok,false,String(change));
    assert.equal(c.created.length+c.fonts.length,0);
    assert.ok(!c.messages.some(m=>m.type==="create-review"));
  }
});

test("creation revocation, expiry, target drift and font errors leave the page untouched",async()=>{
  for (const change of [
    (c,id)=>c.review(id,false),c=>c.figma.events.selectionchange(),c=>c.figma.ui.onmessage({type:"reset-access"}),
    c=>c.context.pendingCreation.plan.expiresAt=Date.now()-1,c=>c.frame.width++,c=>c.frame.name="Other",
    c=>c.layer.x=40,c=>c.frame.locked=true,c=>c.page.selection=[c.layer],
    c=>c.figma.loadFontAsync=async()=>{throw Error("missing font");},
    (c,id)=>c.figma.loadFontAsync=async()=>c.review(id,false),
    c=>c.figma.loadFontAsync=async()=>{c.frame.children.push({...c.layer,id:"other"});}
  ]) {
    const c=creationContext(), {planId}=(await c.send("preview-create",c.input)).result;
    c.review(planId);
    change(c,planId);
    assert.equal((await c.send("apply-create",{planId})).ok,false,String(change));
    assert.equal(c.created.length,0);
    assert.equal(c.context.pendingCreation,null);
  }
});

test("creation verifies geometry and cleans only new objects, reporting any unconfirmed IDs",async()=>{
  for (const failure of ["factory","setter","readback","remaining"]) {
    const {figma,send,created,input,frame,layer,review,page}=creationContext();
    const {planId}=(await send("preview-create",input)).result;
    review(planId);
    const factory=figma.createRectangle;
    figma.createRectangle=()=>{
      if (failure==="factory") throw Error("factory");
      const n=factory();
      if (failure==="setter") n.resize=()=>{throw Error("resize");};
      if (failure==="readback") n.resize=()=>{n.width=15;n.height=15;};
      if (failure==="remaining") {
        n.remove=()=>{throw Error("cannot remove");};
        n.resize=()=>{throw Error("resize");};
      }
      return n;
    };
    const reply=await send("apply-create",{planId});
    assert.equal(reply.ok,false);
    assert.equal(frame.children.length,1);
    assert.equal(frame.children[0],layer);
    if (failure==="remaining") {
      assert.match(reply.error,/unconfirmed.*77:4/);
      assert.equal(page.children.at(-1),created[3]);
    } else {
      assert.match(reply.error,/No new layers remain/);
      assert.ok(created.every(n=>n.removed));
      assert.equal(page.children.length,2);
    }
    assert.equal((await send("apply-create",{planId})).ok,false);
  }
});

function batchContext() {
  const ctx=editorContext(), {layer,page,frame,payload,figma}=ctx;
  const second={...layer,id:"second",name:"Body"}, third={...layer,id:"third",name:"Footer"};
  frame.children.push(second,third);
  page.selection=[layer,second,third];
  const input={pageId:payload.pageId,documentId:payload.documentId,changes:[
    {nodeId:layer.id,field:"name",value:"Label"},
    {nodeId:second.id,field:"characters",value:"正文"},
    {nodeId:third.id,field:"characters",value:"页脚"}]};
  function review(planId,approved=true) {figma.ui.onmessage({type:"review-batch",planId,approved});}
  return {...ctx,second,third,input,review};
}

test("local inspection shows current values, source layers and runs without rendering or changing access",async()=>{
  const {context,figma,page,frame,layer}=editorContext();
  const messages=[];
  figma.ui.postMessage=m=>messages.push(m);
  frame.exportAsync=()=>assert.fail("no rendering in inspection");
  page.selection=[frame];
  const alias=id=>({type:"VARIABLE_ALIAS",id});
  layer.boundVariables={fontSize:[alias("font"),alias("font")],visible:alias("off")};
  layer.resolvedVariableModes={theme:"day"};
  layer.textStyleId="style";
  layer.getStyledTextSegments=()=>[{start:0,end:4,hyperlink:{value:"private"},fontSize:12,textStyleId:"style"}];
  frame.children.push({type:"TEXT",id:"hidden",visible:false,textStyleId:"not-in-scope"});
  frame.strokeStyleId="lost";
  figma.getStyleByIdAsync=async id=>id==="style"?{id,name:"Title",fontSize:12,remote:true,type:"TEXT"}:null;
  figma.variables={
    getVariableByIdAsync:async id=>({id,name:id,resolvedType:id==="off"?"BOOLEAN":"FLOAT",variableCollectionId:"theme",
      valuesByMode:{day:id==="font"?alias("size"):id==="off"?false:12,night:"private"},
      resolveForConsumer(){return {value:id==="off"?false:12};}}),
    getVariableCollectionByIdAsync:async id=>({id,name:"Colors",defaultModeId:"day",modes:[{modeId:"day",name:"Day"}]})
  };
  figma.ui.onmessage({type:"inspect-selection",nodeId:frame.id,request:5});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(messages.length,1);
  const {type,report,request}=messages[0];
  assert.equal(type,"inspection");
  assert.equal(request,5);
  assert.equal(report.count,2);
  assert.equal(report.variables.length,2);
  assert.equal(report.variables[0].alias,"size");
  assert.equal(report.variables[0].mode,"Day");
  assert.equal(report.variables[1].value,false);
  assert.equal(report.styles.length,1);
  assert.equal(report.styles[0].remote,true);
  assert.equal(report.runs[0].text,"Home");
  assert.ok(report.runs[0].hasLink);
  assert.equal(report.issues.length,1);
  assert.equal(report.issues[0].detail,"lost");
  assert.ok(!JSON.stringify(report).includes("private"));
  assert.ok(Object.values(context.selectionSnapshot().access).every(value=>!value));
});

test("mode comparison preserves native overrides, follows same and cross-collection aliases per layer and releases the snapshot",async()=>{
  const {context,figma,page,frame,layer,messages}=editorContext();
  const alias=id=>({type:"VARIABLE_ALIAS",id});
  page.selection=[frame];
  frame.boundVariables=layer.boundVariables={opacity:alias("alpha")};
  frame.resolvedVariableModes={colors:"day",opacity:"soft",unused:"private"};
  layer.resolvedVariableModes={colors:"day",opacity:"bold"};
  let lookups=0;
  const all={
    alpha:["colors",{day:1,night:alias("next")}],
    next:["colors",{day:0.1,night:alias("base")}],
    base:["opacity",{soft:0,bold:0.8}]
  };
  figma.variables={
    async getVariableByIdAsync(id) {
      lookups++;
      return {id,name:"Alpha",remote:id==="base",resolvedType:"FLOAT",variableCollectionId:all[id][0],
        valuesByMode:all[id][1],resolveForConsumer:()=>({value:0.9})};
    },
    async getVariableCollectionByIdAsync(id) {
      const ids=id==="colors"?["day","night"]:["soft","bold"];
      return {id,name:id,defaultModeId:ids[0],modes:ids.map(modeId=>({modeId,name:modeId}))};
    }
  };
  await context.inspectSelection({nodeId:frame.id,request:1});
  const initial=messages.at(-1).report;
  assert.deepEqual(Array.from(initial.variables,v=>v.compareRow),[0,1]);
  assert.equal(initial.variables[0].collection,"colors");
  assert.ok(!JSON.stringify(initial).includes("private") && !JSON.stringify(initial).includes("night"));
  const compare=(row,request=1)=>{
    figma.ui.onmessage({type:"inspect-modes",request,nodeId:frame.id,row});
    return messages.at(-1);
  };
  const a=compare(0), b=compare(1);
  assert.equal(a.modes[0].current,true);
  assert.equal(a.modes[0].value,0.9);
  assert.equal(a.modes[1].value,0);
  assert.equal(b.modes[1].value,0.8);
  assert.deepEqual(Array.from(b.modes[1].path,s=>s.mode),["night","bold"]);
  assert.equal(b.modes[1].path[1].remote,true);
  assert.equal(lookups,3);
  assert.deepEqual(frame.resolvedVariableModes,{colors:"day",opacity:"soft",unused:"private"});
  for(const invalid of [-1,2,"0",0.5]) assert.equal(compare(invalid).error,"stale");
  assert.equal(compare(0,2).error,"stale");
  page.selection=[layer];
  assert.equal(compare(0).error,"stale");
  page.selection=[frame];
  figma.ui.onmessage({type:"close-inspection"});
  assert.equal(compare(0).error,"stale");
  assert.equal(context.inspectionSnapshot,null);
});

test("mode preview diagnoses cycles, broken references and missing modes without borrowing the default",()=>{
  const {context}=createPluginContext();
  const alias=id=>({type:"VARIABLE_ALIAS",id});
  const mode={name:"Alt",modeId:"a"};
  const source={id:"v",name:"test",collectionId:"x",resolvedType:"STRING",valuesByMode:{a:alias("next")}};
  const target={...source,id:"next",collectionId:"y",valuesByMode:{a:""}};
  const snapshot={variables:new Map([["v",source],["next",target]]),
    collections:new Map(["x","y"].map(id=>[id,{id,name:id,modes:[mode],defaultModeId:"a"}]))};
  const row={variable:source,binding:{modeId:"other"},modes:{}};
  const trace=()=>context.traceInspectionMode(snapshot,row,mode);
  assert.equal(trace().error,"mode");
  row.modes.y="a";
  assert.equal(trace().value,"");
  source.resolvedType=target.resolvedType="BOOLEAN";
  target.valuesByMode.a=false;
  assert.equal(trace().value,false);
  target.valuesByMode.a=alias("v");
  assert.equal(trace().error,"cycle");
  target.valuesByMode.a=alias("gone");
  assert.equal(trace().error,"alias");
  target.resolvedType="FLOAT";
  assert.equal(trace().error,"type");
  target.resolvedType="BOOLEAN";
  snapshot.collections.get("y").unresolved=true;
  assert.equal(trace().error,"collection");
  row.binding={modeId:"a",unresolved:true};
  source.valuesByMode.a=true;
  assert.equal(trace().error,"unresolved");
  assert.equal(trace().value,undefined);
});

test("local inspection is bounded and drops stale replies on switch, close or refresh",async()=>{
  const {context,figma,page,frame,messages,layer}=editorContext();
  const inspect=(node,request=1)=>context.inspectSelection({nodeId:node.id,request});
  const replies=()=>messages.filter(m=>m.type==="inspection");
  await inspect(frame);
  assert.equal(replies().at(-1).error,"selection");
  page.selection=[frame];
  frame.children.push(...Array.from({length:499},(_,i)=>({id:"n"+i,type:"RECTANGLE"})));
  frame.children.at(-1).fillStyleId="outside";
  await inspect(frame);
  assert.equal(replies().at(-1).report.count,500);
  assert.equal(replies().at(-1).report.truncated,true);
  assert.equal(replies().at(-1).report.issues.length,0);
  let finish;
  layer.textStyleId="deferred";
  figma.getStyleByIdAsync=()=>new Promise(resolve=>{finish=resolve;});
  const switched=inspect(frame,2);
  page.selection=[layer];
  finish(null);
  await switched;
  assert.equal(replies().at(-1).error,"selection");
  layer.effectStyleId="defer-second-resource";
  const closed=inspect(layer,3);
  let followed=false;
  figma.getStyleByIdAsync=async()=>{followed=true;return null;};
  figma.ui.onmessage({type:"close-inspection"});
  finish(null);
  await closed;
  assert.equal(followed,false);
  delete layer.effectStyleId;
  figma.getStyleByIdAsync=()=>new Promise(resolve=>{finish=resolve;});
  const first=inspect(layer,4);
  delete layer.textStyleId;
  await inspect(layer,5);
  finish(null);
  await first;
  assert.deepEqual(replies().map(m=>m.request),[1,1,2,5]);
  context.manualBusy=true;
  await inspect(layer,6);
  assert.equal(replies().at(-1).error,"busy");
});

test("inspection covers 10000 visible layers across batches without rescanning styles from earlier ones",async()=>{
  const {context,page,frame,figma,messages}=editorContext();
  page.selection=[frame];
  let reads=0;
  figma.getStyleByIdAsync=async id=>{reads++;return {id,name:id,type:"PAINT",paints:[]};};
  frame.children=Array.from({length:9999},(_,i)=>({type:"RECTANGLE",id:"r"+i,name:"Layer "+i,fillStyleId:"paint"+Math.floor((i+1)/500)}));
  frame.children.splice(499,0,{type:"GROUP",id:"hidden",visible:false,children:[{id:"hidden-child"}]});
  const seen=new Set(), start=Date.now();
  for(let i=0;i<20;i++) {
    await context.inspectSelection({nodeId:frame.id,request:i+1,...(i?{direction:1,previousRequest:i}:{})});
    const report=messages.at(-1).report;
    assert.equal(report.offset,i*500);
    assert.equal(report.count,500);
    assert.equal(report.truncated,i<19);
    assert.equal(report.styles[0].name,"paint"+i);
    for(const item of report.styles) seen.add(item.layer);
  }
  assert.equal(seen.size,9999);
  assert.equal(reads,20);
  assert.equal(context.inspectionSnapshot.order.length,10000);
  console.log("Synthetic inspection, 10000 layers in 20 batches:",Date.now()-start,"ms");
  await context.inspectSelection({nodeId:frame.id,request:21,previousRequest:20,direction:-1});
  assert.equal(messages.at(-1).report.offset,9000);
  assert.equal(messages.at(-1).report.styles.at(-1).layer,"Layer 9498");
  await context.inspectSelection({nodeId:frame.id,request:22,previousRequest:21,direction:1});
  assert.equal(messages.at(-1).report.styles.at(-1).layer,"Layer 9998");
  await context.inspectSelection({nodeId:frame.id,request:23,previousRequest:22,direction:1});
  assert.equal(messages.at(-1).error,"changed");
});

test("inspection detects stale prefixes, reparenting, order changes, stale requests and changes while awaiting resources",async()=>{
  for(const action of ["reparent","reorder","hide","remove","old","skip","async"]) {
    const {context,page,frame,figma,messages}=editorContext();
    page.selection=[frame];
    frame.children=Array.from({length:500},(_,i)=>({id:"child"+i,type:"FRAME",children:[]}));
    const inspect=extra=>context.inspectSelection({nodeId:frame.id,...extra});
    await inspect({request:10});
    if (action==="reparent") frame.children[0].children=[frame.children.splice(1,1)[0]];
    if (action==="reorder") [frame.children[0],frame.children[2]]=[frame.children[2],frame.children[0]];
    if (action==="hide") frame.children[0].visible=false;
    if (action==="remove") frame.children.pop();
    if (action==="async") {
      frame.children.at(-1).fillStyleId="wait";
      figma.getStyleByIdAsync=async()=>{frame.children.shift();return null;};
    }
    await inspect({request:11,previousRequest:action==="old"?9:10,direction:action==="skip"?2:1});
    assert.equal(messages.at(-1).error,"changed",action);
    assert.equal(context.inspectionSnapshot,null);
  }
});

test("deep inspection uses an explicit stack and loads text near a boundary only once",async()=>{
  const {context,page,frame,messages,layer}=editorContext();
  let calls=0;
  layer.getStyledTextSegments=()=>{calls++;return [{start:0,end:4}];};
  let child=layer;
  for(let i=0;i<499;i++) child={id:"deep"+i,type:"GROUP",children:[child]};
  frame.children=[child];page.selection=[frame];
  await context.inspectSelection({nodeId:frame.id,request:1});
  assert.equal(calls,0);
  await context.inspectSelection({nodeId:frame.id,request:2,previousRequest:1,direction:1});
  assert.equal(calls,1);
  const tail=messages.at(-1).report;
  assert.equal(tail.count,1);
  assert.equal(tail.runs[0].text,"Home");
  assert.equal(tail.truncated,false);
});

test("batch approval belongs to the exact panel preview and never permits replay",async()=>{
  const {figma,send,grant,input,review,layer,second,third}=batchContext();
  grant();
  const {planId,changes}=(await send("preview-batch",input)).result;
  assert.equal(changes[1].before,"Home");
  assert.equal((await send("apply-batch",{planId})).ok,false);
  assert.equal((await send("review-batch",{planId,approved:true})).ok,false);
  review("old");
  assert.equal((await send("apply-batch",{planId})).ok,false);
  assert.equal((await send("preview-batch",input)).ok,false);
  review(planId);
  assert.equal((await send("selection")).result.access.batchApproved,true);
  let loads=0;
  figma.loadFontAsync=async()=>{loads++; assert.equal(layer.name,"Title");};
  const reply=await send("apply-batch",{planId,changes:[]});
  assert.ok(reply.result.applied);
  assert.equal(loads,1);
  assert.deepEqual([layer.name,second.characters,third.characters],["Label","正文","页脚"]);
  assert.equal((await send("selection")).result.access.batchApproved,false);
  assert.equal((await send("apply-batch",{planId})).ok,false);
});

test("bad sources, subsets, duplicates, invalid fields and protected layers reject the whole preview",async()=>{
  for(const reason of ["file","page","subset","other","duplicate","field","locked","instance","bound","mixed","limit"]) {
    const {input,layer,frame,page,second,figma,send}=batchContext();
    if (reason==="file") input.documentId="elsewhere";
    if (reason==="page") input.pageId="other";
    if (reason==="subset") input.changes.pop();
    if (reason==="other") input.changes[0].nodeId="third-party";
    if (reason==="duplicate") input.changes[0].nodeId=second.id;
    if (reason==="field") input.changes[1].field="visible";
    if (reason==="locked") second.locked=true;
    if (reason==="instance") frame.type="INSTANCE";
    if (reason==="bound") second.boundVariables={characters:{id:"var"}};
    if (reason==="mixed") second.fontName=figma.mixed;
    if (reason==="limit") {input.changes.length=21;page.selection.length=21;}
    assert.equal((await send("preview-batch",input)).ok,false,reason);
    assert.equal(layer.name,"Title");
  }
});

test("batch rechecks every item after font loading and consumes failed plans",async()=>{
  for(const reason of ["expired","renamed","font","manual","moved","selected","revoked","reset","load"]) {
    const {context,figma,input,layer,page,third,send,review}=batchContext();
    const plan=(await send("preview-batch",input)).result;
    review(plan.planId);
    figma.loadFontAsync=async()=>{
      if (reason==="expired") context.pendingBatch.plan.expiresAt=0;
      if (reason==="renamed") third.name="New name";
      if (reason==="font") third.fontName={family:"Inter",style:"Italic"};
      if (reason==="manual") third.characters="Manual";
      if (reason==="moved") third.parent=page;
      if (reason==="selected") page.selection.pop();
      if (reason==="revoked") review(plan.planId,false);
      if (reason==="reset") figma.ui.onmessage({type:"reset-access"});
      if (reason==="load") throw new Error("missing font");
    };
    assert.equal((await send("apply-batch",plan)).ok,false,reason);
    assert.equal(layer.name,"Title");
    assert.equal(context.pendingBatch,null);
    assert.equal((await send("apply-batch",plan)).ok,false);
  }
});

test("a failed setter reports the applied prefix, uncertain item and untouched suffix",async()=>{
  const {figma,input,layer,second,third,send,review}=batchContext();
  Object.defineProperty(second,"characters",{get(){return "Home";},set(){throw new Error("changed");}});
  figma.loadFontAsync=async()=>{};
  const plan=(await send("preview-batch",input)).result;
  review(plan.planId);
  const {result}=await send("apply-batch",plan);
  assert.equal(result.applied,false);
  assert.deepEqual(Array.from(result.results,r=>r.state),["applied","unconfirmed","skipped"]);
  assert.equal(layer.name,"Label");
  assert.equal(third.characters,"Home");
  assert.equal((await send("apply-batch",plan)).ok,false);
});

test("one edit requires UI grant, exact source, review and cannot replay",async()=>{
  const {grant,send,payload,layer}=editorContext();
  assert.equal((await send("allow-edit")).ok,false);
  assert.equal((await send("preview-edit",payload)).ok,false);
  grant();
  for (const field of ["pageId","nodeId","documentId","field"])
    assert.equal((await send("preview-edit",{...payload,[field]:"invalid"})).ok,false);
  const plan=(await send("preview-edit",payload)).result;
  assert.equal(layer.name,"Title");
  assert.equal(plan.before,"Title");
  assert.equal((await send("apply-edit",{planId:plan.planId,value:"other"})).ok,true);
  assert.equal(layer.name,"Updated");
  assert.equal((await send("apply-edit",plan)).ok,false);
  assert.equal((await send("preview-edit",{...payload,value:"Next"})).ok,false);
});

test("concurrent rename, selection change, expiry and locked layers are rejected",async()=>{
  for (const reason of ["rename","move","expire","lock","instance","reset"]) {
    const {context,figma,grant,send,layer,frame,page,payload}=editorContext();
    grant();
    const plan=(await send("preview-edit",payload)).result;
    if (reason==="rename") layer.name="Manual";
    if (reason==="move") page.selection=[frame];
    if (reason==="expire") context.pendingEdit.expiresAt=0;
    if (reason==="lock") layer.locked=true;
    if (reason==="instance") frame.type="INSTANCE";
    if (reason==="reset") figma.ui.onmessage({type:"reset-access"});
    assert.equal((await send("apply-edit",plan)).ok,false,reason);
    assert.notEqual(layer.name,payload.value);
  }
});

test("plain replacements reject link targets, same-font mixed ranges and new formatting during font load",async()=>{
  for (const field of ["textCase","fontWeight","textStyleId","fillStyleId","textDecoration","hyperlink","missing","failed","runs"]) {
    const {layer,figma,grant,payload,send}=editorContext();
    if (field==="runs") layer.getStyledTextSegments=()=>[{start:0,end:2},{start:2,end:4}];
    else if (field==="missing") delete layer.getStyledTextSegments;
    else if (field==="failed") layer.getStyledTextSegments=()=>{throw Error("font");};
    else layer[field]=field==="hyperlink"?{type:"URL",value:"private"}:figma.mixed;
    grant();
    assert.equal((await send("preview-edit",{...payload,field:"characters"})).ok,false,field);
    assert.ok((await send("preview-edit",payload)).ok);
  }
  const {second,figma,input,layer,send,review}=batchContext();
  second.getStyledTextSegments=()=>[{start:0,end:4}];
  const {planId}=(await send("preview-batch",input)).result;
  review(planId);
  figma.loadFontAsync=async()=>{second.getStyledTextSegments=()=>[{start:0,end:2},{start:2,end:4}];};
  assert.equal((await send("apply-batch",{planId})).ok,false);
  assert.equal(layer.name,"Title");
  assert.equal(second.characters,"Home");
});

test("text checks fonts and revalidates the grant after async loads",async()=>{
  for (const reason of ["plain","mixed","revoked","changed"]) {
    const {figma,layer,grant,payload,send}=editorContext();
    grant();
    if (reason==="mixed") layer.fontName=figma.mixed;
    const preview=await send("preview-edit",{...payload,field:"characters",value:"新文案"});
    if (reason==="mixed") {
      assert.equal(preview.ok,false);
      continue;
    }
    figma.loadFontAsync=async()=>{
      if (reason==="revoked") figma.ui.onmessage({type:"allow-edit",enabled:false});
      if (reason==="changed") layer.characters="Manual";
    };
    assert.equal((await send("apply-edit",preview.result)).ok,reason==="plain");
    assert.equal(layer.characters,reason==="plain"?"新文案":reason==="changed"?"Manual":"Home");
  }
});

test("capture keeps original backdrop pixels while separate exports a clean layer and live blur parameters", async () => {
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0];
  const effects=[{type:"BACKGROUND_BLUR",visible:true,radius:20}];
  const shape={id:"glass",type:"VECTOR",opacity:1,absoluteBoundingBox:root.absoluteBoundingBox,effects,
    fills:[{type:"SOLID",opacity:.3}]};
  let direct=0, removed=0;
  figma.currentPage.appendChild=()=>{};
  shape.exportAsync=async()=>{ direct++; return root.exportAsync(); };
  shape.clone=()=>({...shape, remove(){removed++;}, async exportAsync(){
    assert.equal(this.effects[0].visible,false);
    return root.exportAsync();
  }});
  root.children=[shape,{...shape,id:"top",effects:[],exportAsync:root.exportAsync}];
  const run=options=>context.exportRootNode(root,options,()=>{});
  const layer=(await run({})).design.layers[0];
  assert.equal(layer.backdrop,"capture");
  assert.equal(layer.backgroundBlur,undefined);
  assert.equal(direct,1);
  const live=(await run({backdrop:"separate"})).design.layers[0];
  assert.equal(live.backdrop,"separate");
  assert.equal(live.backgroundBlur.radius,20);
  assert.equal(live.backgroundBlur.coverageAlpha,.3);
  assert.equal(effects[0].visible,true);
  assert.equal(removed,1);
  await assert.rejects(run({bakeBackgroundThrough:"glass"}),/original context/);
});

test("independent groups keep hierarchy, draw order and unsafe subtrees", async () => {
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0];
  const leaf=id=>({id,type:"RECTANGLE",opacity:1,absoluteBoundingBox:root.absoluteBoundingBox,exportAsync:root.exportAsync});
  const group=(id,children)=>({...leaf(id),type:"GROUP",opacity:.5,children});
  const inner=group("inner",[leaf("a"),leaf("b")]);
  inner.blendMode="SCREEN";
  const masked=group("merged",[{...leaf("mask"),isMask:true},leaf("c")]);
  root.children=[leaf("base"),group("outer",[leaf("fill"),inner,masked])];
  const options={containerStrategy:"independent"};
  const doc=await context.exportRootNode(root,options,()=>{});
  assert.deepEqual(Array.from(doc.design.layers,l=>[l.nodeId,...l.compositePath||[]]),[
    ["base"],["fill","outer"],["a","outer","inner"],["b","outer","inner"],["merged","outer"]]);
  assert.equal(doc.nodes.find(n=>n.id==="inner").blendMode,"SCREEN");
  assert.equal(inner.opacity,.5);
  await assert.rejects(context.exportRootNode(root,{...options,recipe:{}},()=>{}),/Independent/);
});

test("a frame fill is neutral inside its group, clipping overflow keeps the frame intact",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0];
  const box=root.absoluteBoundingBox;
  const child={id:"part",type:"RECTANGLE",opacity:1,absoluteBoundingBox:box,exportAsync:root.exportAsync};
  const panel={id:"panel",type:"FRAME",opacity:.6,blendMode:"MULTIPLY",absoluteBoundingBox:box,
    fills:[{type:"SOLID"}],children:[child],clipsContent:true,exportAsync:root.exportAsync};
  figma.currentPage.appendChild=()=>{};
  let clone;
  panel.clone=()=>clone={...panel,children:[{...child}],remove(){}};
  root.children=[panel];
  const run=()=>context.exportRootNode(root,{containerStrategy:"independent"},()=>{});
  const out=await run();
  assert.deepEqual(Array.from(out.design.layers,l=>[l.nodeId,...l.compositePath]),[["panel","panel"],["part","panel"]]);
  assert.equal(clone.opacity,1);
  assert.equal(clone.blendMode,"NORMAL");
  assert.equal(clone.children[0].opacity,0);
  assert.equal(out.design.layers[0].blendMode,undefined);
  assert.equal(panel.opacity,.6);
  assert.equal(child.opacity,1);
  child.absoluteRenderBounds={...box,x:box.x-10};
  const clipped=await run();
  assert.equal(clipped.design.layers.length,1);
  assert.equal(clipped.design.layers[0].blendMode,"MULTIPLY");
  assert.equal(clipped.design.layers[0].compositePath,undefined);
  assert.equal(clone.opacity,.6);
});

test("independent masks use temporary ordinary PNGs and keep following siblings editable",async()=>{
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0];
  const leaf=id=>({id,type:"RECTANGLE",opacity:1,absoluteBoundingBox:root.absoluteBoundingBox,exportAsync:root.exportAsync});
  figma.currentPage.appendChild=()=>{};
  for(const maskType of ["ALPHA","LUMINANCE","VECTOR"]){
    const source={...leaf("mask"),isMask:true,maskType,opacity:.35};
    let clone,removed=false;
    source.clone=()=>clone={...source,remove(){removed=true;}};
    const content=leaf("content");
    let unclipped=false;
    content.clone=()=>({...content,remove(){unclipped=true;}});
    root.children=[{...leaf("group"),type:"GROUP",blendMode:"PASS_THROUGH",children:[source,content]}];
    const doc=await context.exportRootNode(root,{containerStrategy:"independent"},()=>{});
    assert.equal(doc.design.layers.length,2);
    assert.equal(doc.design.layers[0].maskType,maskType);
    assert.equal(doc.design.layers[1].maskType,undefined);
    assert.equal(clone.isMask,false);
    assert.equal(unclipped,true);
    assert.equal(clone.opacity,maskType==="VECTOR"?1:.35);
    assert.equal(removed,true);
    assert.equal(source.isMask,true);
    assert.equal(source.opacity,.35);
  }
});

test("a blend group exports one neutral isolated bitmap without mutating the source", async () => {
  const {context,figma}=createPluginContext();
  const root=figma.root.children[0].children[0];
  const leaf=id=>({id,type:"RECTANGLE",opacity:1,absoluteBoundingBox:root.absoluteBoundingBox,exportAsync:root.exportAsync});
  const panel={...leaf("shade"),type:"GROUP",opacity:.6,blendMode:"MULTIPLY",children:[leaf("a"),leaf("b")]};
  let removed=0;
  figma.currentPage.appendChild=()=>{};
  panel.clone=()=>({...panel,remove(){removed++;},async exportAsync(){
    assert.equal(this.blendMode,"NORMAL");
    assert.equal(this.opacity,.6);
    return root.exportAsync();
  }});
  root.children=[leaf("base"),panel];
  const out=await context.exportRootNode(root,{},()=>{});
  assert.equal(out.design.layers.length,2);
  assert.equal(out.design.layers[1].blendMode,"MULTIPLY");
  assert.equal(out.nodes.find(n=>n.id==="shade").blendMode,"MULTIPLY");
  assert.equal(out.nodes.length,5);
  assert.equal(panel.blendMode,"MULTIPLY");
  assert.equal(removed,1);
  panel.children[0].reactions=[{trigger:{type:"ON_CLICK"}}];
  assert.equal(context.isAtomicContainerNode(panel),false);
  panel.children[0].reactions=[];
  panel.children[0].exportSettings=[{format:"PNG"}];
  assert.equal(context.isAtomicContainerNode(panel),false);
});

test("hidden and separately exported glass children do not give their parent a second blur",()=>{
  const {context}=createPluginContext();
  const child={id:"glass",effects:[{type:"BACKGROUND_BLUR",radius:10}]};
  const parent={children:[{...child,id:"off",visible:false},child]};
  assert.equal(context.findBackgroundBlurNode(parent),child);
  assert.equal(context.findBackgroundBlurNode(parent,{glass:true}),null);
});

test("detached copies and frames are both cleaned even if removal fails or a parent cannot be read",async()=>{
  const {context}=createPluginContext();
  for (const mode of ["orphan","both","unreadable","removed","attached","unchanged"]) {
    const calls=[];
    const child={id:"2:8",get parent(){
      if (mode==="unreadable") throw Error("unavailable");
      return mode==="attached"?{id:"2:7"}:null;
    },remove(){
      calls.push(this.id);
      if (mode==="orphan"||mode==="both") throw Error("private host diagnostic");
      this.removed=true;
    }};
    const frame={id:"2:7",appendChild(){throw Error("append failed");},remove(){
      calls.push(this.id);
      if (mode==="both") throw Error("private host diagnostic");
      this.removed=mode!=="unchanged";
      if (mode==="removed") throw Error("already removed");
    }};
    // appendChild 失败可能发生在挂接前或挂接后，宿主也可能为同一节点返回不同包装对象。
    const run=()=>context.exportStateWithBadge({clone:()=>frame},{clone:()=>child},{x:0,y:0},1);
    await assert.rejects(run(),error=>{
      const ids=mode==="both"?["2:7","2:8"]:mode==="orphan"?["2:8"]:mode==="unchanged"?["2:7"]:[];
      if (!ids.length) return error.message==="append failed";
      assert.deepEqual(Array.from(error.cleanupIds||[]).sort(),ids);
      assert.ok(ids.every(id=>error.message.includes(id)));
      assert.doesNotMatch(error.message,/private/);
      return true;
    });
    assert.deepEqual(calls.sort(),mode==="attached"?["2:7"]:["2:7","2:8"]);
  }
});

test("a failed clone cleanup survives manual and agent cancellation and the next export can run",async()=>{
  for (const agent of [false,true]) {
    const {context,figma,page,frame,layer,messages}=editorContext();
    page.selection=[frame];
    page.appendChild=()=>{};
    layer.blendMode="MULTIPLY";
    layer.exportAsync=frame.exportAsync;
    let finish;
    let atRemoval;
    layer.clone=()=>({id:"3:7",exportAsync:()=>new Promise(resolve=>{finish=resolve;}),
      remove(){atRemoval=messages.at(-1).phase;throw Error("host refused");}});
    figma.ui.onmessage({type:"allow-export",enabled:true});
    const start=(requestId,mode)=>agent?context.handleAgentCommand(requestId,{type:"export-screen",renderTiming:true,payload:{
      pageId:page.id,nodeId:frame.id,options:{mode}}}):figma.ui.onmessage({type:"export-package",renderTiming:true,requestId,nodeId:frame.id,mode});
    const pending=start("copy","noReference");
    await new Promise(resolve=>setImmediate(resolve));
    figma.ui.onmessage({type:"cancel-export",requestId:"copy",agent});
    finish(await frame.exportAsync());
    await pending;
    await new Promise(resolve=>setImmediate(resolve));
    const reply=messages.at(-1);
    assert.equal(reply.cancelled,true);
    assert.equal(atRemoval,"cleanup");
    assert.equal(reply.slowest,undefined);
    const waits=messages.filter(m=>m.type==="export-wait");
    assert.ok(waits.every(m=>m.agent===agent && m.requestId==="copy" && m.cancelled));
    assert.deepEqual(waits.map(m=>m.phase),["render","end","cleanup","end"]);
    assert.deepEqual(Array.from(reply.cleanupIds||[]),["3:7"]);
    assert.match(reply.error||reply.message,/3:7/);
    assert.ok(!reply.package && !reply.result && !context.activeExport);
    await start("retry","referenceOnly");
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(agent?messages.at(-1).ok:messages.at(-1).type==="done");
  }
});

test("original frame reference and fractional instance share the root pixel grid without moving the frame",async()=>{
  const {context,figma,frame,page}=editorContext();
  const png=(width,height)=>PNG.sync.write(new PNG({width,height}));
  const copies=[], canvases=[];
  function clone() {const copy={};copies.push(copy);return copy;}
  const rootBox={x:-200,y:33,width:100,height:80};
  Object.assign(frame,{clipsContent:false,absoluteTransform:[[1,0,-200],[0,1,33]],absoluteBoundingBox:rootBox,
    absoluteRenderBounds:{x:-202.6,y:31.25,width:105.3,height:85.25},clone});
  const row={id:"row",type:"INSTANCE",parent:frame,visible:true,name:"Data row",children:[],clone,
    absoluteRenderBounds:{x:-191,y:44.4,width:84,height:12.1},absoluteTransform:[[1,0,-191],[0,1,44.4]]};
  row.absoluteBoundingBox=row.absoluteRenderBounds;
  frame.children=[row];
  frame.exportAsync=async opts=>opts.useAbsoluteBounds ? png(100,80) : png(106,86);
  row.exportAsync=async()=>{throw Error("unexpected original rendering");};
  figma.createFrame=()=>{
    const box={resize(w,h){this.w=w;this.h=h;},appendChild(child){child.parent=this;},
      remove(){this.removed=true;},async exportAsync(opts){assert.ok(opts.useAbsoluteBounds);return png(this.w,this.h);}};
    canvases.push(box);
    return box;
  };
  const options={recipe:{layers:[{nodeId:row.id,role:"image"}]},scale:1,frameReference:true};
  const pre=(await context.agentPreflightExport({nodeId:frame.id,pageId:page.id,options})).estimate;
  assert.equal(pre.referenceRgbaBytes,100*80*4);
  assert.equal(pre.frameReference,true);
  assert.equal(copies.length,0);
  const pkg=await context.exportRootNode(frame,options,()=>{});
  assert.equal(pkg.design.rootExportBoundsExact,true);
  assert.deepEqual({...pkg.design.rootExportBounds},rootBox);
  assert.deepEqual({...pkg.design.layers[0].exportBounds},{x:-191,y:44,width:84,height:13});
  assert.ok(Math.abs(copies[0].relativeTransform[1][2]-.4)<1e-6);
  assert.equal(canvases.length,1);
  assert.ok(canvases.every(c=>c.removed));
  assert.deepEqual(frame.children,[row]);
  // 默认不裁外扩投影。旧宿主忽略画框参数时也不能标成精确。
  const original=await context.exportRootNode(frame,{mode:"referenceOnly",scale:1},()=>{});
  assert.equal(original.design.referenceTextureWidth,106);
  assert.notDeepEqual({...original.design.rootExportBounds},rootBox);
  for(const [root,opts] of [[row,options],[frame,{...options,mode:"noReference"}],
    [frame,{...options,recipe:{exclude:["background"]}}]]) {
    assert.throws(()=>context.exportScope(root,opts),{code:"frameReferenceScope"});
  }
  frame.exportAsync=async()=>png(101,80);
  await assert.rejects(context.exportRootNode(frame,options,()=>{}),{code:"frameReferenceSize"});
  figma.currentPage={type:"PAGE"};
  assert.equal(await context.exportAlignedLeaf(row,rootBox,1,{}),null);
});

test("an unavailable alignment copy falls back after cleanup and never swallows a cleanup failure",async()=>{
  const {context,figma,frame}=editorContext();
  let failed=false, removed=0;
  const row={type:"INSTANCE",parent:frame,absoluteRenderBounds:{x:0,y:0,width:10,height:12.1},
    absoluteTransform:[[1,0,0],[0,1,0]],clone(){throw Error("nested instance");}};
  figma.createFrame=()=>({id:"fixture",resize(){},remove(){removed++;if(failed)throw Error("busy");}});
  assert.equal(await context.exportAlignedLeaf(row,{x:0,y:0},1,{}),null);
  assert.equal(removed,1);
  failed=true;
  await assert.rejects(context.exportAlignedLeaf(row,{x:0,y:0},1,{}),e=>e.cleanupIds[0]==="fixture");
});

test("polygon and star use their rendered silhouette on the root grid at 2x",async()=>{
  const {context,figma}=createPluginContext();
  figma.currentPage.type="PAGE";
  let copy,removed=0;
  figma.createFrame=()=>({
    resize(w,h){assert.equal(w,.5);assert.equal(h,.5);},
    appendChild(n){n.parent=this;},remove(){removed++;},
    async exportAsync(options){
      assert.equal(options.constraint.value,2);
      assert.equal(options.useAbsoluteBounds,true);
      return Buffer.from(ONE_PIXEL_PNG,"base64");
    }});
  // 布局框大于可见轮廓，副本仍以原图形的变换矩阵定位。
  for(const type of ["POLYGON","STAR"]) {
    const node={type,parent:figma.currentPage,absoluteRenderBounds:{x:-1.125,y:6.3125,width:.25,height:.25},
      absoluteTransform:[[0,-1,-.5],[1,0,6]],clone(){return copy={};}};
    const info={},run=()=>context.exportAlignedLeaf(node,{x:.25,y:.25},2,info);
    assert.ok(await run());
    assert.deepEqual({...info.bounds},{x:-1.25,y:6.25,width:.5,height:.5});
    assert.deepEqual(Array.from(copy.relativeTransform,r=>Array.from(r)),[[0,-1,.75],[1,0,-.25]]);
    assert.equal(node.absoluteTransform[0][2],-.5);
    node.isMask=true;
    assert.equal(await run(),null);
    node.isMask=false;
    node.effects=[{visible:true,type:"DROP_SHADOW"}];
    assert.equal(await run(),null);
  }
  assert.equal(removed,2);
});

test("fractional leaf uses root pixel grid and removes temporary frame on failure", async () => {
  const {context,figma}=createPluginContext();
  let removed=0, copy, fail=false;
  const node={type:"VECTOR",parent:figma.currentPage,absoluteRenderBounds:{x:-3.75,y:10.25,width:.5,height:.5},
    absoluteTransform:[[1,0,-3.75],[0,1,10.25]],clone(){ return copy={}; }};
  figma.currentPage.type="PAGE";
  figma.createFrame=()=>({
    resize(w,h){assert.equal(w,1);assert.equal(h,1);},
    appendChild(n){n.parent=this;},remove(){removed++;},
    async exportAsync(options){
      assert.equal(options.useAbsoluteBounds,true);
      if(fail) throw Error("interrupted");
      return Buffer.from(ONE_PIXEL_PNG,"base64");
    }});
  const info={};
  const run=()=>context.exportAlignedLeaf(node,{x:-10,y:7},1,info);
  assert.ok(await run());
  assert.deepEqual({...info.bounds},{x:-4,y:10,width:1,height:1});
  assert.equal(copy.relativeTransform[0][2],.25);
  assert.equal(copy.relativeTransform[1][2],.25);
  fail=true;
  await assert.rejects(run(),/interrupted/);
  assert.equal(removed,2);
});
